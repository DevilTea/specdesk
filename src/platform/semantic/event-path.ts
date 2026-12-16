import { getInitialState, isFinalState, replayLifecycleEvents, transition, type ValidLifecycleDefinition } from 'bedrock/lifecycle'

import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic } from '../../domain/validation'
import type { ValidationLevel } from '../derived-index/index'
import { activeCheckLimits, activeEventPathReplayWork, activeLifecycleLimits, LIFECYCLE_WORK_LIMIT_VARIABLE } from './check-limits'
import { lifecycleDigest, snapshotStateKeys } from './lifecycle'
import { defineLifecycleModel } from './lifecycle-check'
import { lifecycleCompiledName, lifecycleElementIdOfName } from './lifecycle-elements'
import { elementRef, lifecycleModelOf, type LifecycleElementRef, type LifecycleModel, type LifecycleStateRef } from './lifecycle-model'

/**
 * 手寫 Scenario 的 `eventPath` 和重放（P1-21、F-04b；11 §2、§6「經過檢查」、§7.5「手寫 Scenario」，21 §2、§4，D110、D231、D241、D250、
 * D256、D257、D323、D337）。
 *
 * **格式**（Scenario 選填，11 §2、§7.5「Lifecycle ID 和事件序列」；檔案是內部格式，D54，欄位名稱是實作的細節）：
 * `eventPath: { lifecycleId, events: [...] }`。`lifecycleId` 是 Lifecycle 的內部 ID（批次寫入可以寫同一批的 `tmp:` 代號，24 §1），
 * `events` 是公開事件元素 ID 的序列（根的事件：合成的 `events`，根是 FSM 時是它的事件），可以重複（D323：引用存 ID；MCP 寫 `key`，
 * 由批次寫入換成 ID）。
 *
 * **寫入時拒絕**（11 §2：資源本身看得出來、和其他資源無關的錯誤），{@link validateEventPathField}：
 * - 不是 object、不認得的欄位、缺欄位；`lifecycleId` 不是 UUIDv7。
 * - `events` 不是陣列、是空的（有寫就至少一個事件，和選填關係「有寫就不能是空的」同一個寫法；空的路徑什麼都沒檢查，不該標「經過檢查」）、
 *   超過 {@link MAX_EVENT_PATH_EVENTS}。
 * - 事件不是元素 ID（小寫的 UUIDv7）：不是 ID 的值在任何 Lifecycle 裡都不可能存在，看這個資源本身就知道〔推得：11 §2、D323〕。
 *
 * **引用**（21 §2 的結構性引用、兩層解析；11 §2 的例外、§7.3「元素被刪掉時」、D110）：Lifecycle 或事件不存在不在寫入時拒絕，
 * 由衍生索引的檢查（`index-contributors.ts`）照 D110 回報：
 * - Lifecycle 不存在（包括讀不懂的檔案）→ `event_path.lifecycle_missing`（`error`：擋 merge）。
 * - Lifecycle 存在、事件不是它的公開事件 → `event_path.event_missing`（`error`），每個位置一筆。member 內部的事件不算公開事件。
 * - Lifecycle 已軟刪除 → `event_path.lifecycle_deleted`（`warning`：只警告）；裡面的事件不存在也只算「已軟刪除」
 *   （11 §7.4 的表〔推得：D110〕），不另外報 `event_missing`。
 * - Scenario 本身已軟刪除時（`scenarioDeleted`），`error` 降成 `warning`（21 §4〔共識：D257〕），建議性診斷不列（和決策表一致，
 *   D252），也不標「經過檢查」。
 * 等級直接用 `validate` 的用詞（`error`、`warning`、`advisory`，`derived-index/index.ts`），讀取（`reads.ts`）和驗證
 * （`index-contributors.ts`）拿到的是同一份結果。
 *
 * **重放**（11 §7.5：從模型的初始狀態開始重放，走不通時產生診斷），{@link replayEventPath}：事件都解析得到時，在 ID 名稱模式編譯的
 * Config（D337）、帶預算、快取的 `defineLifecycleModel`（P1-17）的 genuine definition 上，用 bedrock 的 `replayLifecycleEvents` 從初始
 * 狀態逐步重放（11 §7.4「搬進 `bedrock/lifecycle`」〔推得：D325〕）。D110 的引用解析、診斷的種類和「經過檢查」留在這裡。結果：
 * - `walked`：每一步都走得通，`reached` 是走到的狀態（顯示用的路徑字串：根是 FSM 時是狀態的 `key`，合成是 `<member 路徑>=<state>`，
 *   巢狀合成以 `.` 連接各層，D256）。
 * - `blocked`：第 `step` 步（從 0 開始）的事件在當時的狀態不能發生；附上當時的狀態和能發生的事件（`{ id, key }`）→ `event_path.blocked`。
 * - `unknown`：重放沒有做或沒有做完。`defineLifecycle()` 超過檢查預算、或重放用完 {@link eventPathReplayMaxWork} 的工作量（`reason:
 *   'budget'`，11 §7.2「檢查沒有完成」），或模型本身無效（`'invalid'`，只會出現在繞過服務的檔案，Lifecycle 自己另有 error）→
 *   `event_path.replay_incomplete`。
 * - `unresolved`：有事件解析不到（上面的 D110 診斷），沒有重放。Lifecycle 的內容不合法（繞過服務的修改）時是 `unknown`（`reason: 'invalid'`）。
 *
 * `event_path.blocked`、`event_path.replay_incomplete` 是 Lifecycle 的檢查結果，照 D241 只是建議性診斷（`advisory`）：不擋寫入和
 * merge。種類（`kind`，11 §7.5〔共識：D276〕）：走不通是已知矛盾（`knownContradiction`：手寫 Scenario 和模型兩份權威不一致，D261；在交接
 * 範圍內列進 `readiness.blocking`，擋正式交付、可以豁免），沒有重放完是檢查沒有完成（`checkIncomplete`，列進 `readiness.advisory`）。
 *
 * **預算**（11 §7.2：`defineLifecycle()`、`verifyLifecycleAssertions` 和整合層檢查都帶上限）：
 * - `defineLifecycle()` 用 P1-17 的上限（依 digest 快取，同一份模型只跑一次）。
 * - 重放本身：bedrock 的 `replayLifecycleEvents` 每一步扣共用的預算（在已驗證的索引裡找 snapshot，加上那條邊的 macrostep，上限是模型
 *   驗證時量到的最大值），用完時停下來回報停在第幾步。很寬的合成（例如幾千個 member 都收同一個公開事件）`defineLifecycle()` 在預算內
 *   完成，但一步就要幾萬的工作量，1000 步會跑幾十秒；上限 {@link eventPathReplayMaxWork} 讓它在用完時停下，回 `unknown`（`reason:
 *   'budget'`）。一般的模型用完上限約 0.1 秒；3000 個 member 的模型每一步要在索引裡找一個很大的快照，開發機上約 1.2 秒。工作量是
 *   確定的計數，同一份資料在任何機器上得到同樣的結果。F-05 之前這裡先估「步數 × 最大的 macrostep」再決定重放不重放，預算現在只剩
 *   bedrock 一套（11 §7.4〔推得：D325〕）：實際走到的邊比最大的便宜時，估計值超過、實際沒有超過的路徑現在會重放完成；估計值超過、
 *   實際也超過的路徑會先走到用完上限才停，所以比之前慢。
 * - 結果依（編譯出的 Config 的 digest、事件序列）快取最近的 {@link REPLAY_CACHE_SIZE} 筆：`validate` 和讀取反覆重放同一條路徑時不重算；
 *   改 `key` 不改變 Config（D337），照樣命中。
 *
 * **「經過檢查」**（11 §6〔共識：D250〕；11 §7.5〔推得：D110、D250〕）：`checked` 是重放 `walked`、Lifecycle 沒有軟刪除，而且
 * Scenario 本身沒有軟刪除。已軟刪除的 Lifecycle 照樣重放（和決策表照樣用已刪除 Lifecycle 的 domain 一致），但不標「經過檢查」。
 * 逐條 Rule 的標示從衍生索引算（`index-contributors.ts` 的 `checkedScenarioCells`，給 P1-15）。
 *
 * **接下來的工作項目接上的地方**：
 * - P1-15 覆蓋計算、P1-26 追溯矩陣：`checkedScenarioCells`。「經過檢查」不改變覆蓋算不算通過（11 §6）。
 * - P1-22 的 MCP 讀取工具（24 §1「在模型上重放一條 `eventPath`，回傳走到的狀態或走不通的位置」）：直接呼叫 {@link replayEventPath}。
 * - P1-25 交接：`eventPath.lifecycleId` 是展開 Lifecycle 的來源。
 */

/** 一條 `eventPath` 最多幾個事件（實作的上限，也是重放步數的上限；不是規格）。 */
export const MAX_EVENT_PATH_EVENTS = 1000

export type EventPath = Readonly<{ lifecycleId: string; events: readonly string[] }>

/**
 * 重放一條 `eventPath` 的工作量上限（bedrock 的計數，見上方「預算」）：平台設定 `SPECDESK_LIFECYCLE_WORK_LIMIT` 的 1/4（`check-limits.ts`，
 * D427），預設 1,000,000，和 D427 之前的固定值相同。一般的模型用完預設值在開發機上約 0.1 秒，和 `defineLifecycle()` 原本的固定上限同一個量級。
 */
export function eventPathReplayMaxWork(): number {
	return activeEventPathReplayWork()
}

/** 重放結果快取幾筆。 */
const REPLAY_CACHE_SIZE = 256

/** 檢查結果的等級，和 `validate` 的用詞相同：D110 的目標不存在（`error`）和已軟刪除（`warning`），或 D241 的建議性診斷。 */
export type EventPathFindingLevel = ValidationLevel
/** `kind` 是 readiness 診斷的種類（D265、D276），只有建議性診斷才有。 */
export type EventPathFinding = Diagnostic & Readonly<{ level: EventPathFindingLevel; kind?: DiagnosticKind }>

export type EventPathReplayStatus = 'walked' | 'blocked' | 'unknown' | 'unresolved'

export type EventPathReplay = Readonly<{
	lifecycleId: string
	status: EventPathReplayStatus
	/** Lifecycle 已軟刪除（D110：只警告；照樣重放，但不標「經過檢查」）。Lifecycle 不存在時沒有這個欄位。 */
	lifecycleDeleted?: true
	/** 重放成功、Lifecycle 和 Scenario 都沒有軟刪除：它 `demonstrates` 的 Rule 的 Scenario 格標「經過檢查」（11 §6、§7.5）。 */
	checked: boolean
	/** `walked`：走到的狀態（顯示用的路徑字串，D256）。 */
	reached?: readonly string[]
	/** `blocked`：走不通的那一步（從 0 開始）、事件、當時的狀態（顯示用的路徑字串）和能發生的公開事件。 */
	blocked?: Readonly<{ step: number; event: LifecycleElementRef; at: readonly string[]; enabled: readonly LifecycleElementRef[] }>
	/** `unknown`：`defineLifecycle()` 或重放超過預算，或模型本身無效。 */
	reason?: 'budget' | 'invalid'
	/** 位置是 Scenario 內容裡的 JSON pointer（`/eventPath/...`）。 */
	findings: readonly EventPathFinding[]
}>

/** 重放時看到的 Lifecycle：不存在時是 `undefined`（讀不懂的檔案也算，D110）；`data` 是存放的元素格式。 */
export type EventPathLifecycle = Readonly<{ deleted: boolean; data: unknown }> | undefined

const FIELDS = ['lifecycleId', 'events'] as const

/**
 * Scenario 選填的 `eventPath` 的格式（寫入時拒絕的錯誤，11 §2）。`holder` 是 Scenario 的內容，`path` 是它的位置。沒有寫
 * `eventPath` 時沒有診斷。
 */
export function validateEventPathField(holder: Readonly<Record<string, unknown>>, path = ''): readonly Diagnostic[] {
	if (!Object.hasOwn(holder, 'eventPath')) return []
	const at = jsonPointer(path, 'eventPath')
	const value = holder.eventPath
	const issues: Diagnostic[] = []
	if (!isRecord(value)) return [{ code: 'semantic.invalid_value', path: at, message: 'eventPath is an object { lifecycleId, events } (11 §7.5).' }]
	for (const key of Object.keys(value)) {
		if (!(FIELDS as readonly string[]).includes(key)) issues.push({ code: 'semantic.unknown_field', path: jsonPointer(at, key), message: `${key} is not a field of eventPath; it has lifecycleId and events (11 §7.5).` })
	}
	if (value.lifecycleId === undefined) issues.push({ code: 'semantic.required', path: jsonPointer(at, 'lifecycleId'), message: 'eventPath.lifecycleId names the Lifecycle the events are replayed on (11 §7.5).' })
	else if (!isUuidV7(value.lifecycleId)) issues.push({ code: 'semantic.invalid_id', path: jsonPointer(at, 'lifecycleId'), message: 'eventPath.lifecycleId is the lowercase UUIDv7 internal ID of a Lifecycle (D57).' })
	const events = value.events
	const eventsAt = jsonPointer(at, 'events')
	if (events === undefined) issues.push({ code: 'semantic.required', path: eventsAt, message: 'eventPath.events is the sequence of public events replayed from the initial state (11 §7.5).' })
	else if (!Array.isArray(events)) issues.push({ code: 'semantic.invalid_value', path: eventsAt, message: 'eventPath.events is a list of public event IDs.' })
	else if (events.length === 0) issues.push({ code: 'semantic.required', path: eventsAt, message: 'eventPath.events needs at least one event; leave eventPath out instead.' })
	else if (events.length > MAX_EVENT_PATH_EVENTS) issues.push({ code: 'semantic.too_many_events', path: eventsAt, message: `eventPath.events has ${events.length} events; an eventPath has at most ${MAX_EVENT_PATH_EVENTS}.` })
	else {
		for (const [index, event] of events.entries()) {
			if (!isUuidV7(event))
				issues.push({ code: 'semantic.invalid_id', path: jsonPointer(eventsAt, index), message: `${JSON.stringify(event)} is not an element ID: eventPath stores the public events' element IDs (D323); write_semantic_nodes also takes event keys and stores the IDs.` })
		}
	}
	return issues
}

/** 已經通過 {@link validateEventPathField} 的 Scenario 內容裡的 `eventPath`；沒有寫或不合法時是 `undefined`。 */
export function eventPathOf(holder: Readonly<Record<string, unknown>>): EventPath | undefined {
	if (!Object.hasOwn(holder, 'eventPath') || validateEventPathField(holder).length > 0) return undefined
	return holder.eventPath as EventPath
}

export type EventPathReplayOptions = Readonly<{
	/** Scenario 內容裡 `eventPath` 的位置（預設 `/eventPath`）。 */
	at?: string
	/** Scenario 本身已軟刪除：D110 的 `error` 降成 `warning`（D257），建議性診斷不列，不標「經過檢查」。 */
	scenarioDeleted?: boolean
	/** 重放的工作量上限（預設是目前生效的設定換算的 {@link eventPathReplayMaxWork}；只給測試調整）。 */
	maxWork?: number
}>

/** 在模型上重放的結果（不含 Lifecycle ID 和診斷，可以快取）。 */
type Walk =
	| Readonly<{ status: 'walked'; reached: readonly string[] }>
	| Readonly<{ status: 'blocked'; blocked: Readonly<{ step: number; event: string; at: readonly string[]; enabled: readonly string[] }> }>
	| Readonly<{ status: 'unknown'; reason: 'budget' | 'invalid'; step?: number }>

const walks = new Map<string, Walk>()

/**
 * 解析並重放一條 `eventPath`（純函式；`defineLifecycle()` 依 digest 快取，重放結果依模型 digest 和事件序列快取）。等級和「經過檢查」照
 * `options.scenarioDeleted` 套用 D257，讀取和驗證共用。
 */
export function replayEventPath(eventPath: EventPath, lifecycle: EventPathLifecycle, options: EventPathReplayOptions = {}): EventPathReplay {
	const at = options.at ?? '/eventPath'
	const { lifecycleId, events } = eventPath
	const scenarioDeleted = options.scenarioDeleted === true
	const findings: EventPathFinding[] = []
	const add = (level: EventPathFindingLevel, code: string, path: string, message: string, kind?: DiagnosticKind) => {
		if (scenarioDeleted && level === 'advisory') return
		findings.push({ level: scenarioDeleted && level === 'error' ? 'warning' : level, code, path, message, ...(kind === undefined ? {} : { kind }) })
	}
	const base = { lifecycleId, checked: false } as const
	if (!lifecycle) {
		add('error', 'event_path.lifecycle_missing', jsonPointer(at, 'lifecycleId'), `eventPath names the Lifecycle ${lifecycleId}, which does not exist (D110).`)
		return { ...base, status: 'unresolved', findings }
	}
	const deleted = lifecycle.deleted ? { lifecycleDeleted: true as const } : {}
	const model = lifecycleModelOf(lifecycle.data)
	if (!model) {
		add('advisory', 'event_path.replay_incomplete', at, `The content of the Lifecycle ${lifecycleId} is not valid, so this eventPath was not replayed (11 §7.4).`, 'checkIncomplete')
		return { ...base, ...deleted, status: 'unknown', reason: 'invalid', findings }
	}
	const missing = events.flatMap((event, index) => model.publicEvents.has(event) ? [] : [{ event, index }])
	if (lifecycle.deleted) {
		const absent = [...new Set(missing.map(item => item.event))]
		add('warning', 'event_path.lifecycle_deleted', jsonPointer(at, 'lifecycleId'), `eventPath names the Lifecycle ${lifecycleId}, which is deleted${absent.length > 0 ? ` (and has no public event ${absent.join(', ')})` : ''} (D110).`)
	}
	else {
		for (const { event, index } of missing)
			add('error', 'event_path.event_missing', jsonPointer(jsonPointer(at, 'events'), index), `${model.keyOf(event) === undefined ? event : `${model.keyOf(event)} (${event})`} is not a public event of the Lifecycle ${lifecycleId}${model.rootKind === 'composition' ? ' (only the root composition\'s events can be replayed; member events cannot)' : ''} (D110).`)
	}
	if (missing.length > 0) return { ...base, ...deleted, status: 'unresolved', findings }

	const walk = walkCached(model.compiled.config, events.map(lifecycleCompiledName), options.maxWork ?? eventPathReplayMaxWork())
	switch (walk.status) {
		case 'unknown':
			add('advisory', 'event_path.replay_incomplete', at, walk.reason === 'invalid'
				? `The model of the Lifecycle ${lifecycleId} is not valid, so this eventPath was not replayed (11 §7.4).`
				: walk.step === undefined
					? `The Lifecycle ${lifecycleId} was not fully checked within the check budget, so this eventPath was not replayed (11 §7.2, D241).`
					: `Replaying ${events.length} event(s) on the Lifecycle ${lifecycleId} used up the replay budget of ${options.maxWork ?? eventPathReplayMaxWork()} units of work after ${walk.step} event(s), so this eventPath was not fully replayed; shorten it or make the model narrower${options.maxWork === undefined ? `, or raise ${LIFECYCLE_WORK_LIMIT_VARIABLE} (now ${activeCheckLimits().lifecycleWork}; the replay gets a quarter of it)` : ''} (11 §7.2, D241, D427).`, 'checkIncomplete')
			return { ...base, ...deleted, status: 'unknown', reason: walk.reason, findings }
		case 'blocked': {
			const blocked = displayBlocked(model, walk.blocked)
			const { step, event, at: state, enabled } = blocked
			add('advisory', 'event_path.blocked', jsonPointer(jsonPointer(at, 'events'), step), `The eventPath cannot be walked: after ${step} event(s) the Lifecycle ${lifecycleId} is at ${state.join(', ')}, where ${event.key ?? event.id} cannot happen${enabled.length > 0 ? ` (it can take ${enabled.map(item => item.key ?? item.id).join(', ')})` : ' (no event can happen there)'}; fix the Scenario or the model (11 §7.5, D241).`, 'knownContradiction')
			return { ...base, ...deleted, status: 'blocked', blocked, findings }
		}
		case 'walked':
			return { ...base, ...deleted, status: 'walked', checked: !lifecycle.deleted && !scenarioDeleted, reached: [...walk.reached].sort(compareText).map(model.displayCompiledState), findings }
	}
}

/**
 * 重放結果（編譯名稱）換成輸出：事件是 `{ id, key }`，狀態是顯示用的路徑字串。先後照編譯名稱（元素 ID 衍生）排序，不照 `key`：改 `key` 不改變
 * 輸出的順序（D337、D351「ID 命名下改 `key` 不改變任何輸出」）。
 */
function displayBlocked(model: LifecycleModel, blocked: Readonly<{ step: number; event: string; at: readonly string[]; enabled: readonly string[] }>): NonNullable<EventPathReplay['blocked']> {
	const ref = (name: string) => elementRef(model, lifecycleElementIdOfName(name) ?? name)
	const enabled = [...blocked.enabled].sort(compareText).map(ref)
	return { step: blocked.step, event: ref(blocked.event), at: [...blocked.at].sort(compareText).map(model.displayCompiledState), enabled }
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}

/** {@link walk} 的結果依（Config 的 digest、上限、事件序列）快取最近的 {@link REPLAY_CACHE_SIZE} 筆。 */
function walkCached(model: unknown, events: readonly string[], maxWork: number): Walk {
	// `defineLifecycleModel` 完不完成看 Lifecycle 的上限（D421），所以它也是鍵。
	const key = `${lifecycleDigest(model)}\0${maxWork}\0${activeLifecycleLimits().maxWork}\0${events.join(',')}`
	const hit = walks.get(key)
	if (hit) {
		walks.delete(key)
		walks.set(key, hit)
		return hit
	}
	const result = walk(model, events, maxWork)
	walks.set(key, result)
	while (walks.size > REPLAY_CACHE_SIZE) walks.delete(walks.keys().next().value!)
	return result
}

/** 用 bedrock 的 `replayLifecycleEvents` 從初始狀態逐步重放（事件都已經解析得到，名稱是編譯名稱），工作量上限是 `maxWork`（見上方「預算」）。 */
function walk(model: unknown, events: readonly string[], maxWork: number): Walk {
	const definition = defineLifecycleModel(model)
	if (!definition.valid) return { status: 'unknown', reason: definition.diagnostics.some(item => item.severity === 'error') ? 'invalid' : 'budget' }
	const replay = replayLifecycleEvents(definition, events, { analysis: { maxWork } })
	switch (replay.status) {
		case 'walked':
			return { status: 'walked', reached: stateKeys(definition, replay.snapshot) }
		case 'blocked':
			return { status: 'blocked', blocked: { step: replay.step, event: replay.event, at: stateKeys(definition, replay.snapshot), enabled: [...replay.enabled].sort() } }
		case 'incomplete':
			return { status: 'unknown', reason: 'budget', step: replay.step }
	}
}

/**
 * 重放事件序列的前幾步、回傳走到的快照（W-03f 的例子表：路徑上每個條件事件發生前的快照、走完的快照，11 §7.4〔推得〕）。`events` 是公開事件的元素 ID，
 * 可以是空的（初始狀態）。走得通時 `states` 是每個 member 的狀態（狀態引用），結果和 {@link replayEventPath} 共用快取。模型不合法、事件不是公開事件、
 * 走不通或超過預算時沒有快照。
 */
export function replaySnapshot(model: LifecycleModel, events: readonly string[], maxWork = eventPathReplayMaxWork()): Readonly<{ status: 'walked'; states: readonly LifecycleStateRef[] }> | Readonly<{ status: 'blocked' | 'unknown' }> {
	if (events.some(event => !model.publicEvents.has(event))) return { status: 'unknown' }
	const walked = walkCached(model.compiled.config, events.map(lifecycleCompiledName), maxWork)
	if (walked.status !== 'walked') return { status: walked.status }
	return { status: 'walked', states: walked.reached.flatMap(key => model.leafOfCompiledKey(key) ?? []) }
}

const traces = new Map<string, ReadonlySet<string> | undefined>()

/**
 * 事件序列重放經過的每個快照（W-03g1：「落在錨定處」看列經過的每個快照，11 §6〔共識：D355〕）：初始狀態和每一步之後的狀態，換成狀態 key 的集合
 * （編譯名稱，和 {@link LifecycleModel.compiledStateKey} 比對）。先照 {@link replaySnapshot} 用同一份上限確認整條路徑走得通，再用 bedrock 的
 * `transition` 一步一步走，所以工作量和路徑長度成正比（每一步一次 macrostep），不是每個前綴各重放一次。走不通、超過預算或模型不合法時是 `undefined`。
 * 結果依（Config 的 digest、事件序列）快取。
 */
export function replayVisitedStates(model: LifecycleModel, events: readonly string[], maxWork = eventPathReplayMaxWork()): ReadonlySet<string> | undefined {
	if (events.some(event => !model.publicEvents.has(event))) return undefined
	const names = events.map(lifecycleCompiledName)
	const key = `${lifecycleDigest(model.compiled.config)}\0${maxWork}\0${activeLifecycleLimits().maxWork}\0${names.join(',')}`
	if (traces.has(key)) {
		const hit = traces.get(key)
		traces.delete(key)
		traces.set(key, hit)
		return hit
	}
	let visited: Set<string> | undefined
	if (walkCached(model.compiled.config, names, maxWork).status === 'walked') {
		const definition = defineLifecycleModel(model.compiled.config)
		if (definition.valid) {
			try {
				let snapshot: unknown = getInitialState(definition)
				visited = new Set(stateKeys(definition, snapshot))
				for (const name of names) {
					const step = transition(definition, snapshot, name)
					if (!step) {
						visited = undefined
						break
					}
					snapshot = step.transition.target
					for (const state of stateKeys(definition, snapshot)) visited.add(state)
				}
			}
			catch {
				visited = undefined
			}
		}
	}
	traces.set(key, visited)
	while (traces.size > REPLAY_CACHE_SIZE) traces.delete(traces.keys().next().value!)
	return visited
}

/** {@link replayStatePath} 的結果：`snapshots` 是初始狀態和每一步之後的狀態（狀態引用），`final` 是最後的快照是不是 final。 */
export type StatePathReplay = Readonly<{ status: 'walked'; snapshots: readonly (readonly LifecycleStateRef[])[]; final: boolean }> | Readonly<{ status: 'blocked' | 'unknown' }>

/**
 * 事件序列重放經過的每個快照，照順序（閱讀檢視的狀態圖路徑，11 §6〔共識：D435〕；主情境的後備要「走到 final」，D436、D439 (5)）。
 * 和 {@link replayVisitedStates} 一樣先用 {@link replaySnapshot} 的上限確認整條路徑走得通，再一步一步走；`final` 用 bedrock 的
 * `isFinalState`（合成的 `finalMembers` 也照 bedrock 的判斷）。走不通是 `blocked`；模型不合法、事件不是公開事件或超過預算是 `unknown`。
 */
export function replayStatePath(model: LifecycleModel, events: readonly string[], maxWork = eventPathReplayMaxWork()): StatePathReplay {
	if (events.some(event => !model.publicEvents.has(event))) return { status: 'unknown' }
	const names = events.map(lifecycleCompiledName)
	const walked = walkCached(model.compiled.config, names, maxWork)
	if (walked.status !== 'walked') return { status: walked.status }
	const definition = defineLifecycleModel(model.compiled.config)
	if (!definition.valid) return { status: 'unknown' }
	const leaves = (snapshot: unknown) => stateKeys(definition, snapshot).flatMap(key => model.leafOfCompiledKey(key) ?? [])
	try {
		let snapshot: unknown = getInitialState(definition)
		const snapshots = [leaves(snapshot)]
		for (const name of names) {
			const step = transition(definition, snapshot, name)
			if (!step) return { status: 'blocked' }
			snapshot = step.transition.target
			snapshots.push(leaves(snapshot))
		}
		return { status: 'walked', snapshots, final: isFinalState(definition, snapshot) }
	}
	catch {
		return { status: 'unknown' }
	}
}

/** 測試用：清掉重放結果的快取。 */
export function clearEventPathReplayCache(): void {
	walks.clear()
	traces.clear()
}

/**
 * bedrock 的 snapshot 換成 specdesk 的狀態 key（11 §7.2、D256）：單一 FSM 的 snapshot 是 `{ <根的 id>: <state> }`，換成狀態名稱；
 * 合成是 member → 狀態或下一層合成，換成 `<member 路徑>=<state>`，巢狀以 `.` 連接各層 member 名稱。寫法共用 `lifecycle.ts` 的
 * {@link snapshotStateKeys}。
 */
function stateKeys(definition: ValidLifecycleDefinition, snapshot: unknown): readonly string[] {
	return snapshotStateKeys(snapshot, (definition.data as Readonly<{ kind?: unknown }>).kind === 'fsm')
}
