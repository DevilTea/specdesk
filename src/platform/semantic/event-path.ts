import { getEnabledEvents, getInitialState, transition, type Snapshot, type ValidDefinition } from '@deviltea/merifold'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic } from '../../domain/validation'
import type { ValidationLevel } from '../derived-index/index'
import { LIFECYCLE_NAME_PATTERN, LIFECYCLE_MEMBER_PATH_SEPARATOR, LIFECYCLE_STATE_KEY_SEPARATOR, lifecycleDigest, lifecycleNames } from './lifecycle'
import { defineLifecycleModel } from './lifecycle-check'

/**
 * 手寫 Scenario 的 `eventPath` 和重放（P1-21；11 §2、§6「經過檢查」、§7.5「手寫 Scenario」，21 §2、§4，D110、D231、D241、D250、
 * D256、D257）。
 *
 * **格式**（Scenario 選填，11 §2、§7.5「Lifecycle ID 和事件序列」；檔案是內部格式，D54，欄位名稱是實作的細節）：
 * `eventPath: { lifecycleId, events: [...] }`。`lifecycleId` 是 Lifecycle 的內部 ID（批次寫入可以寫同一批的 `tmp:` 代號，24 §1），
 * `events` 是公開事件名稱的序列（合成的 `events` 裡的名稱；單一 FSM 的轉換事件），可以重複。
 *
 * **寫入時拒絕**（11 §2：資源本身看得出來、和其他資源無關的錯誤），{@link validateEventPathField}：
 * - 不是 object、不認得的欄位、缺欄位；`lifecycleId` 不是 UUIDv7。
 * - `events` 不是陣列、是空的（有寫就至少一個事件，和選填關係「有寫就不能是空的」同一個寫法；空的路徑什麼都沒檢查，不該標「經過檢查」）、
 *   超過 {@link MAX_EVENT_PATH_EVENTS}。
 * - 事件名稱不是字串，或不是小寫開頭的 camelCase：所有事件名稱都是這種寫法（11 §7.2、20 §3），不合的名稱在任何模型裡都不可能存在，
 *   看這個資源本身就知道〔推得：11 §2、§7.2〕。
 *
 * **引用**（21 §2 的結構性引用、兩層解析；11 §2 的例外、§7.3「名稱被刪掉時」、D110）：Lifecycle 或事件名稱不存在不在寫入時拒絕，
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
 * **重放**（11 §7.5：從模型的初始狀態開始重放，走不通時產生診斷），{@link replayEventPath}：名稱都解析得到時，在帶預算、快取的
 * `defineLifecycleModel`（P1-17）的 genuine definition 上，從 `getInitialState` 開始逐步呼叫 merifold 的 `transition()`。結果：
 * - `walked`：每一步都走得通，`reached` 是走到的狀態（狀態 key：單一 FSM 是狀態名稱，合成是 `<member 路徑>=<state>`，巢狀合成以
 *   `.` 連接各層，D256）。
 * - `blocked`：第 `step` 步（從 0 開始）的事件在當時的狀態不能發生；附上當時的狀態和能發生的事件 → `event_path.blocked`。
 * - `unknown`：重放沒有做或沒有做完。`define()` 超過檢查預算、或重放本身會超過 {@link EVENT_PATH_REPLAY_MAX_WORK}（`reason:
 *   'budget'`，11 §7.2「檢查沒有完成」），或模型本身無效（`'invalid'`，只會出現在繞過服務的檔案，Lifecycle 自己另有 error）→
 *   `event_path.replay_incomplete`。
 * - `unresolved`：有名稱解析不到（上面的 D110 診斷），沒有重放。
 *
 * `event_path.blocked`、`event_path.replay_incomplete` 是 Lifecycle 的檢查結果，照 D241 只是建議性診斷（`advisory`）：不擋寫入和
 * merge，在交接範圍內列進 `readiness.advisory`〔推得：D241〕。
 *
 * **預算**（11 §7.2：`define()`、`verifyAssertions` 和整合層檢查都帶上限）：
 * - `define()` 用 P1-17 的上限（依 digest 快取，同一份模型只跑一次）。
 * - 重放本身：merifold 的 `transition()` 不接受上限，一步的成本是那條邊的 macrostep（上限是模型驗證時量到的最大值
 *   `statistics.maxMacrostepWork`，merifold 重算已驗證的邊時也用它當上限），加上在已驗證的索引裡找 snapshot（和 snapshot 的
 *   葉子數成正比）。很寬的合成（例如幾千個 member 都收同一個公開事件）`define()` 在預算內完成，但一步就要幾萬的工作量，1000 步
 *   會跑幾十秒。所以重放之前先估：步數 ×（`maxMacrostepWork` + 初始 snapshot 的葉子數），超過
 *   {@link EVENT_PATH_REPLAY_MAX_WORK} 就不重放，回 `unknown`（`reason: 'budget'`）。估計值是確定的計數，同一份資料在任何機器上
 *   得到同樣的結果；它是上限的估計，不是實際的工作量（實際走到的邊可能比最大的便宜）。
 * - 結果依（模型 digest、事件序列）快取最近的 {@link REPLAY_CACHE_SIZE} 筆：`validate` 和讀取反覆重放同一條路徑時不重算。
 *
 * **「經過檢查」**（11 §6〔共識：D250〕；11 §7.5〔推得：D110、D250〕）：`checked` 是重放 `walked`、Lifecycle 沒有軟刪除，而且
 * Scenario 本身沒有軟刪除。已軟刪除的 Lifecycle 照樣重放（和決策表照樣用已刪除 Lifecycle 的 domain 一致），但不標「經過檢查」。
 * 逐條 Rule、Clause 的標示從衍生索引算（`index-contributors.ts` 的 `checkedScenarioCells`，給 P1-15）。
 *
 * **接下來的工作項目接上的地方**：
 * - P1-15 覆蓋計算、P1-26 追溯矩陣：`checkedScenarioCells`。「經過檢查」不改變覆蓋算不算通過（11 §6）。
 * - P1-22 的 MCP 讀取工具（24 §1「在模型上重放一條 `eventPath`，回傳走到的狀態或走不通的位置」）：直接呼叫 {@link replayEventPath}。
 * - P1-23 改名：依 `renameConfig` 的 `changes` 改寫 `events` 裡的事件名稱（`kind: 'event'`、最上層）。
 * - P1-25 交接：`eventPath.lifecycleId` 是展開 Lifecycle 的來源。
 */

/** 一條 `eventPath` 最多幾個事件（實作的上限，也是重放步數的上限；不是規格）。 */
export const MAX_EVENT_PATH_EVENTS = 1000

export type EventPath = Readonly<{ lifecycleId: string; events: readonly string[] }>

/**
 * 重放一條 `eventPath` 的工作量上限（估計值，見上方「預算」）。開發機上約 0.1–0.4 秒，和 `define()` 的上限同一個量級
 * （`lifecycle-check.ts`）；實作的上限，不是規格。
 */
export const EVENT_PATH_REPLAY_MAX_WORK = 1_000_000

/** 重放結果快取幾筆。 */
const REPLAY_CACHE_SIZE = 256

/** 檢查結果的等級，和 `validate` 的用詞相同：D110 的目標不存在（`error`）和已軟刪除（`warning`），或 D241 的建議性診斷。 */
export type EventPathFindingLevel = ValidationLevel
export type EventPathFinding = Diagnostic & Readonly<{ level: EventPathFindingLevel }>

export type EventPathReplayStatus = 'walked' | 'blocked' | 'unknown' | 'unresolved'

export type EventPathReplay = Readonly<{
	lifecycleId: string
	status: EventPathReplayStatus
	/** Lifecycle 已軟刪除（D110：只警告；照樣重放，但不標「經過檢查」）。Lifecycle 不存在時沒有這個欄位。 */
	lifecycleDeleted?: true
	/** 重放成功、Lifecycle 和 Scenario 都沒有軟刪除：它 `demonstrates` 的 Rule、Clause 的 Scenario 格標「經過檢查」（11 §6、§7.5）。 */
	checked: boolean
	/** `walked`：走到的狀態 key（D256）。 */
	reached?: readonly string[]
	/** `blocked`：走不通的那一步（從 0 開始）、事件、當時的狀態 key 和能發生的公開事件。 */
	blocked?: Readonly<{ step: number; event: string; at: readonly string[]; enabled: readonly string[] }>
	/** `unknown`：`define()` 或重放超過預算，或模型本身無效。 */
	reason?: 'budget' | 'invalid'
	/** 位置是 Scenario 內容裡的 JSON pointer（`/eventPath/...`）。 */
	findings: readonly EventPathFinding[]
}>

/** 重放時看到的 Lifecycle：不存在時是 `undefined`（讀不懂的檔案也算，D110）。 */
export type EventPathLifecycle = Readonly<{ deleted: boolean; model: unknown }> | undefined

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
	else if (!Array.isArray(events)) issues.push({ code: 'semantic.invalid_value', path: eventsAt, message: 'eventPath.events is a list of public event names.' })
	else if (events.length === 0) issues.push({ code: 'semantic.required', path: eventsAt, message: 'eventPath.events needs at least one event; leave eventPath out instead.' })
	else if (events.length > MAX_EVENT_PATH_EVENTS) issues.push({ code: 'semantic.too_many_events', path: eventsAt, message: `eventPath.events has ${events.length} events; an eventPath has at most ${MAX_EVENT_PATH_EVENTS}.` })
	else {
		for (const [index, event] of events.entries()) {
			if (typeof event !== 'string' || !LIFECYCLE_NAME_PATTERN.test(event))
				issues.push({ code: 'semantic.invalid_value', path: jsonPointer(eventsAt, index), message: `${JSON.stringify(event)} is not an event name: event names are English identifiers in camelCase starting with a lowercase letter (11 §7.2, 20 §3).` })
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
	/** 重放的工作量上限（預設 {@link EVENT_PATH_REPLAY_MAX_WORK}；只給測試調整）。 */
	maxWork?: number
}>

/** 在模型上重放的結果（不含 Lifecycle ID 和診斷，可以快取）。 */
type Walk =
	| Readonly<{ status: 'walked'; reached: readonly string[] }>
	| Readonly<{ status: 'blocked'; blocked: NonNullable<EventPathReplay['blocked']> }>
	| Readonly<{ status: 'unknown'; reason: 'budget' | 'invalid'; estimate?: number }>

const walks = new Map<string, Walk>()

/**
 * 解析並重放一條 `eventPath`（純函式；`define()` 依 digest 快取，重放結果依模型 digest 和事件序列快取）。等級和「經過檢查」照
 * `options.scenarioDeleted` 套用 D257，讀取和驗證共用。
 */
export function replayEventPath(eventPath: EventPath, lifecycle: EventPathLifecycle, options: EventPathReplayOptions = {}): EventPathReplay {
	const at = options.at ?? '/eventPath'
	const { lifecycleId, events } = eventPath
	const scenarioDeleted = options.scenarioDeleted === true
	const findings: EventPathFinding[] = []
	const add = (level: EventPathFindingLevel, code: string, path: string, message: string) => {
		if (scenarioDeleted && level === 'advisory') return
		findings.push({ level: scenarioDeleted && level === 'error' ? 'warning' : level, code, path, message })
	}
	const base = { lifecycleId, checked: false } as const
	if (!lifecycle) {
		add('error', 'event_path.lifecycle_missing', jsonPointer(at, 'lifecycleId'), `eventPath names the Lifecycle ${lifecycleId}, which does not exist (D110).`)
		return { ...base, status: 'unresolved', findings }
	}
	const deleted = lifecycle.deleted ? { lifecycleDeleted: true as const } : {}
	const names = lifecycleNames(lifecycle.model)
	const missing = events.flatMap((event, index) => names.events.has(event) ? [] : [{ event, index }])
	if (lifecycle.deleted) {
		const absent = [...new Set(missing.map(item => item.event))]
		add('warning', 'event_path.lifecycle_deleted', jsonPointer(at, 'lifecycleId'), `eventPath names the Lifecycle ${lifecycleId}, which is deleted${absent.length > 0 ? ` (and has no public event ${absent.join(', ')})` : ''} (D110).`)
	}
	else {
		for (const { event, index } of missing)
			add('error', 'event_path.event_missing', jsonPointer(jsonPointer(at, 'events'), index), `${event} is not a public event of the Lifecycle ${lifecycleId}${names.kind === 'composition' ? ' (a key of its composition events; member events cannot be replayed)' : ''} (D110).`)
	}
	if (missing.length > 0) return { ...base, ...deleted, status: 'unresolved', findings }

	const walk = walkCached(lifecycle.model, events, options.maxWork ?? EVENT_PATH_REPLAY_MAX_WORK)
	switch (walk.status) {
		case 'unknown':
			add('advisory', 'event_path.replay_incomplete', at, walk.reason === 'invalid'
				? `The model of the Lifecycle ${lifecycleId} is not valid, so this eventPath was not replayed (11 §7.4).`
				: walk.estimate === undefined
					? `The Lifecycle ${lifecycleId} was not fully checked within the check budget, so this eventPath was not replayed (11 §7.2, D241).`
					: `Replaying ${events.length} event(s) on the Lifecycle ${lifecycleId} could take up to ${walk.estimate} units of work, more than the replay budget of ${options.maxWork ?? EVENT_PATH_REPLAY_MAX_WORK}, so this eventPath was not replayed; shorten it or make the model narrower (11 §7.2, D241).`)
			return { ...base, ...deleted, status: 'unknown', reason: walk.reason, findings }
		case 'blocked': {
			const { step, event, at: state, enabled } = walk.blocked
			add('advisory', 'event_path.blocked', jsonPointer(jsonPointer(at, 'events'), step), `The eventPath cannot be walked: after ${step} event(s) the Lifecycle ${lifecycleId} is at ${state.join(', ')}, where ${event} cannot happen${enabled.length > 0 ? ` (it can take ${enabled.join(', ')})` : ' (no event can happen there)'}; fix the Scenario or the model (11 §7.5, D241).`)
			return { ...base, ...deleted, status: 'blocked', blocked: walk.blocked, findings }
		}
		case 'walked':
			return { ...base, ...deleted, status: 'walked', checked: !lifecycle.deleted && !scenarioDeleted, reached: walk.reached, findings }
	}
}

/** {@link walk} 的結果依（模型 digest、上限、事件序列）快取最近的 {@link REPLAY_CACHE_SIZE} 筆。 */
function walkCached(model: unknown, events: readonly string[], maxWork: number): Walk {
	const key = `${lifecycleDigest(model)}\0${maxWork}\0${events.join(',')}`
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

/** 從初始狀態逐步重放（名稱都已經解析得到）；先估工作量，超過上限就不重放（見上方「預算」）。 */
function walk(model: unknown, events: readonly string[], maxWork: number): Walk {
	const definition = defineLifecycleModel(model)
	if (!definition.valid) return { status: 'unknown', reason: definition.diagnostics.some(item => item.severity === 'error') ? 'invalid' : 'budget' }
	let snapshot: Snapshot = getInitialState(definition)
	const estimate = events.length * (definition.statistics.maxMacrostepWork + leafCount(snapshot))
	if (estimate > maxWork) return { status: 'unknown', reason: 'budget', estimate }
	for (const [step, event] of events.entries()) {
		const result = transition(definition, snapshot, event)
		if (!result) return { status: 'blocked', blocked: { step, event, at: stateKeys(definition, snapshot), enabled: [...getEnabledEvents(definition, snapshot)].sort() } }
		snapshot = result.transition.target
	}
	return { status: 'walked', reached: stateKeys(definition, snapshot) }
}

/** snapshot 的葉子數（每個 FSM member 一個）。 */
function leafCount(snapshot: Snapshot): number {
	let count = 0
	for (const value of Object.values(snapshot)) count += typeof value === 'string' ? 1 : leafCount(value)
	return count
}

/** 測試用：清掉重放結果的快取。 */
export function clearEventPathReplayCache(): void {
	walks.clear()
}

/**
 * merifold 的 snapshot 換成 specdesk 的狀態 key（11 §7.2、D256）：單一 FSM 的 snapshot 是 `{ <根的 id>: <state> }`，換成狀態名稱；
 * 合成是 member → 狀態或下一層合成，換成 `<member 路徑>=<state>`，巢狀以 `.` 連接各層 member 名稱。
 */
function stateKeys(definition: ValidDefinition, snapshot: Snapshot): readonly string[] {
	const config = definition.data as Readonly<{ kind?: unknown }>
	if (config.kind === 'fsm') return Object.values(snapshot).filter((value): value is string => typeof value === 'string')
	const keys: string[] = []
	const walk = (node: Snapshot, prefix: string) => {
		for (const [member, value] of Object.entries(node)) {
			const path = prefix === '' ? member : `${prefix}${LIFECYCLE_MEMBER_PATH_SEPARATOR}${member}`
			if (typeof value === 'string') keys.push(`${path}${LIFECYCLE_STATE_KEY_SEPARATOR}${value}`)
			else walk(value, path)
		}
	}
	walk(snapshot, '')
	return keys
}
