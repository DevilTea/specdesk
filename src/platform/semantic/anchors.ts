import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import type { DerivedIndex, IndexedResource, ValidationDiagnostic, ValidationLevel } from '../derived-index/index'
import { LIFECYCLE_MEMBER_PATH_SEPARATOR, LIFECYCLE_NAME_PATTERN, LIFECYCLE_STATE_KEY_SEPARATOR, MAX_LIFECYCLE_MEMBER_PATH_DEPTH, lifecycleNames, resolveLifecycleStateKey, type LifecycleNames } from './lifecycle'

/**
 * Rule、Clause 的錨點（P1-18；11 §7.3、§7.4、§8，21 §2、§4、§5，D95、D110、D231、D232、D235、D241、D242、D248、D250、D256、D257）。
 *
 * **格式**（Rule、Clause 選填，11 §7.3「寫法」；檔案是內部格式，D54）：`anchors: [{ lifecycleId, event, kind }
 * | { lifecycleId, state, kind }, …]`。
 * - `lifecycleId` 是 Lifecycle 的內部 ID（批次寫入可以寫同一批的 `tmp:` 代號，24 §1）。
 * - `event` 是公開事件名稱（合成的 `events` 裡的名稱；單一 FSM 的轉換事件）；member 內部的事件不能錨定。
 * - `state` 是狀態 key：單一 FSM 直接寫狀態名稱，合成寫 `<member 路徑>=<state>`（巢狀合成以 `.` 連接各層 member，D256）。
 * - `kind` 和允許的目標（11 §7.3 的表）：`condition`、`data`、`permission` 只能是 `event`；`invariant` 是 `event` 或 `state`。
 * - 一條 Rule 可以錨定多個事件（11 §7.3〔共識：D250〕），所以是陣列；順序沒有意義（Impact 當成集合比對，`workspace-impact.ts`）。
 *
 * **寫入時拒絕**（11 §2：資源本身看得出來、和其他資源無關的錯誤），{@link validateAnchorsField}：
 * - 不是陣列、有寫但是空的（和選填關係「有寫就不能是空的」同一個寫法）、超過 {@link MAX_ANCHORS}。
 * - 一筆不是 object、不認得的欄位、缺 `lifecycleId` 或 `kind`、`lifecycleId` 不是 UUIDv7、`kind` 不是四種之一。
 * - `event` 和 `state` 兩個都寫或都沒寫（一筆錨點只有一個目標，11 §7.3）。
 * - 種類和目標的組合不允許（`semantic.anchor_kind_target`，11 §2、§7.3）：例如 condition 錨定在 `state`。
 * - 名稱的寫法：事件名稱、狀態名稱、member 名稱不是小寫開頭的 camelCase，`state` 不是 `<state>` 或 `<member 路徑>=<state>`，或
 *   member 路徑超過 merifold 的深度上限 {@link MAX_LIFECYCLE_MEMBER_PATH_DEPTH}：這樣的名稱在任何模型裡都不可能存在（11 §7.2、20 §3），
 *   看這個資源本身就知道〔推得：11 §2、§7.2〕。單一 FSM 和合成的寫法要看 Lifecycle 才知道該用哪一種，所以兩種寫法都接受，寫錯的
 *   照 D110 算目標不存在。
 * - 同一條 Rule 裡重複的錨點（Lifecycle、目標和種類都相同，`semantic.duplicate_anchor`）：和同一個關係重複同一個目標一樣拒絕
 *   〔推得：11 §2、D250〕。同一個目標不同種類（例如同一個事件的 permission 和 invariant）不算重複。
 * - 決策表的 `guards[].event` 不是這條 Rule 的 condition 錨點的事件（`semantic.decision_table_guard_unanchored`，{@link validateGuardAnchors}）：
 *   11 §8「condition Rule 的錨點指向條件事件，決策表另外寫 `guards[]`」，guard 只寫事件名稱，它屬於哪個 Lifecycle 要從同一條 Rule
 *   的 condition 錨點找；兩者在同一個節點裡，照 11 §2 是寫入時拒絕的錯誤〔推得：11 §2、§8〕。同一個事件名稱有兩個以上 Lifecycle 的
 *   condition 錨點時，guard 分不出指的是哪一個，同樣拒絕（`semantic.decision_table_guard_ambiguous`）。
 *
 * **引用**（21 §2 的結構性引用、兩層解析；11 §2 的例外、§7.3「名稱被刪掉時」、§7.4，D110），{@link resolveAnchors}：
 * - Lifecycle 不存在（包括讀不懂的檔案）→ `anchor.lifecycle_missing`（`error`：擋 merge）。
 * - Lifecycle 存在，名稱不存在：`event` 不是它的公開事件 → `anchor.event_missing`；`state` 的 member 路徑或狀態不存在 →
 *   `anchor.state_missing`（`error`，21 §2：算「目標根本不存在」）。
 * - condition 錨定的事件存在、但外殼沒有標成條件事件（`events[e].condition`）→ `anchor.not_condition_event`（`error`）：11 §7.3 的表
 *   要求「而且是條件事件」，這要看 Lifecycle 才知道，所以不在寫入時拒絕；它是結構性引用的目標種類不對，照 21 §4「寫入成功，validate
 *   回報 error 擋 merge」〔推得：D110、D250〕。
 * - Lifecycle 已軟刪除 → `anchor.lifecycle_deleted`（`warning`：只警告）；裡面的名稱不存在、事件不是條件事件也只算「已軟刪除」
 *   （11 §7.4〔推得：D110〕），訊息裡列出來。
 * - Rule、Clause 本身已軟刪除（或所在的 Feature、Contract 已軟刪除）時，`error` 降成 `warning`（21 §4〔共識：D257〕〔推得：D257〕）。
 *
 * **條件事件沒有 condition Rule**（11 §7.3「每個條件事件都要連到一條 condition Rule」、§7.4，D232），{@link conditionEventFindings}：
 * 沒有軟刪除的 Lifecycle 裡，外殼標成條件事件的每個公開事件，要有至少一條沒有軟刪除的 Rule 或 Clause 用 `condition` 錨定它；沒有的
 * 產生 `lifecycle.condition_event_unanchored`。照 D241 是建議性診斷（`advisory`）：不擋寫入和 merge，在交接範圍內列進
 * `readiness.advisory`（18 §2.1）。帶 `guards[]` 的決策表一定伴隨同一個事件的 condition 錨點（上面的寫入檢查），所以不另外算。
 *
 * **接下來的工作項目接上的地方**：
 * - P1-15 覆蓋計算（D264、D279，`coverage.ts`）：{@link isDerivableAnchor} 判斷哪些錨點有衍生路徑的標示（invariant 的「衍生路徑的
 *   證據」、permission 的「事件可達」）；那個事件、狀態在不在衍生路徑上由 `derived-paths.ts`（P1-22）算。
 * - P1-22 讀取工具的「錨點對照」、P1-25 交接的 `lifecycles[].anchors`（18 §2.1：每個轉換、狀態錨定的 Rule 和種類）：
 *   {@link lifecycleAnchorTable}。
 * - P1-23 改名：依 `renameConfig` 的 `changes` 改寫 `event`（`kind: 'event'`，最上層）和 `state`（member 路徑、狀態名稱）。
 * - P1-24 行為差異：`compareBehavior` 的結果裡落在有變化的事件、狀態上的錨點，從 {@link anchoredNodes} 找。
 * - P1-25 交接：`anchors[].lifecycleId` 是展開 Lifecycle 的來源（18 §2.1）。
 */

export const ANCHOR_KINDS = Object.freeze(['condition', 'data', 'permission', 'invariant'] as const)
export type AnchorKind = typeof ANCHOR_KINDS[number]
export type AnchorTargetType = 'event' | 'state'

/** 每種錨點允許的目標（11 §7.3 的表）。 */
export const ANCHOR_TARGETS: Readonly<Record<AnchorKind, readonly AnchorTargetType[]>> = Object.freeze({
	condition: Object.freeze(['event'] as const),
	data: Object.freeze(['event'] as const),
	permission: Object.freeze(['event'] as const),
	invariant: Object.freeze(['event', 'state'] as const),
})

export type Anchor = Readonly<{ lifecycleId: string; kind: AnchorKind } & ({ event: string; state?: never } | { state: string; event?: never })>

/** 一條 Rule、Clause 最多幾個錨點（實作的上限，和關係目標的上限相同的量級；不是規格）。 */
export const MAX_ANCHORS = 1000

/** 結構性引用的名稱（衍生索引、Impact）。 */
export const ANCHOR_RELATION = 'anchors.lifecycle'

const FIELDS = ['lifecycleId', 'kind', 'event', 'state'] as const

/** 狀態 key 的寫法（不看 Lifecycle）：`<state>` 或 `<member 路徑>=<state>`，名稱都是 camelCase，member 路徑不超過深度上限。 */
function stateKeyProblem(key: string): string | undefined {
	const at = key.indexOf(LIFECYCLE_STATE_KEY_SEPARATOR)
	const state = at < 0 ? key : key.slice(at + 1)
	if (!LIFECYCLE_NAME_PATTERN.test(state)) return `${JSON.stringify(state)} is not a state name: state names are English identifiers in camelCase starting with a lowercase letter (11 §7.2, 20 §3).`
	if (at < 0) return undefined
	const segments = key.slice(0, at).split(LIFECYCLE_MEMBER_PATH_SEPARATOR)
	if (segments.length > MAX_LIFECYCLE_MEMBER_PATH_DEPTH) return `The member path has ${segments.length} levels; a model nests at most ${MAX_LIFECYCLE_MEMBER_PATH_DEPTH}.`
	const bad = segments.find(segment => !LIFECYCLE_NAME_PATTERN.test(segment))
	if (bad !== undefined) return `${JSON.stringify(bad)} is not a member name: a state of a composition is <member path>=<state>, member names in camelCase joined by . (11 §7.3, D256).`
	return undefined
}

function anchorKey(anchor: Readonly<Record<string, unknown>>): string {
	return JSON.stringify([anchor.lifecycleId, anchor.kind, typeof anchor.event === 'string' ? 'event' : 'state', anchor.event ?? anchor.state])
}

/**
 * Rule、Clause 選填的 `anchors` 的格式（寫入時拒絕的錯誤，11 §2、§7.3）。`holder` 是 Rule 或 Clause 的內容，`path` 是它的位置。
 * 沒有寫 `anchors` 時沒有診斷。
 */
export function validateAnchorsField(holder: Readonly<Record<string, unknown>>, path = ''): readonly Diagnostic[] {
	if (!Object.hasOwn(holder, 'anchors')) return []
	const at = jsonPointer(path, 'anchors')
	const list = holder.anchors
	if (!Array.isArray(list)) return [{ code: 'semantic.invalid_value', path: at, message: 'anchors is a list of { lifecycleId, event, kind } or { lifecycleId, state, kind } (11 §7.3).' }]
	if (list.length === 0) return [{ code: 'semantic.required', path: at, message: 'anchors needs at least one anchor; leave it out instead.' }]
	if (list.length > MAX_ANCHORS) return [{ code: 'semantic.too_many_anchors', path: at, message: `anchors has ${list.length} entries; a Rule or Clause has at most ${MAX_ANCHORS}.` }]
	const issues: Diagnostic[] = []
	const seen = new Set<string>()
	for (const [index, item] of list.entries()) {
		const itemAt = jsonPointer(at, index)
		const add = (code: string, field: string, message: string) => issues.push({ code, path: field === '' ? itemAt : jsonPointer(itemAt, field), message })
		if (!isRecord(item)) {
			add('semantic.invalid_value', '', 'An anchor is an object { lifecycleId, event, kind } or { lifecycleId, state, kind } (11 §7.3).')
			continue
		}
		const before = issues.length
		for (const key of Object.keys(item)) {
			if (!(FIELDS as readonly string[]).includes(key)) add('semantic.unknown_field', key, `${key} is not a field of an anchor; it has lifecycleId, kind and either event or state (11 §7.3).`)
		}
		if (item.lifecycleId === undefined) add('semantic.required', 'lifecycleId', 'An anchor names the Lifecycle it anchors to with lifecycleId (11 §7.3).')
		else if (!isUuidV7(item.lifecycleId)) add('semantic.invalid_id', 'lifecycleId', 'lifecycleId is the lowercase UUIDv7 internal ID of a Lifecycle (D57).')
		const kind = item.kind
		const knownKind = (ANCHOR_KINDS as readonly unknown[]).includes(kind)
		if (kind === undefined) add('semantic.required', 'kind', `An anchor has a kind: ${ANCHOR_KINDS.join(', ')} (11 §7.3).`)
		else if (!knownKind) add('semantic.invalid_value', 'kind', `kind is one of ${ANCHOR_KINDS.join(', ')} (11 §7.3).`)
		const hasEvent = Object.hasOwn(item, 'event')
		const hasState = Object.hasOwn(item, 'state')
		let target: AnchorTargetType | undefined
		if (hasEvent && hasState) add('semantic.invalid_value', 'state', 'An anchor targets either an event or a state, not both; write one anchor for each (11 §7.3).')
		else if (!hasEvent && !hasState) add('semantic.required', '', 'An anchor targets a public event (event) or a state (state) of the Lifecycle (11 §7.3).')
		else if (hasEvent) {
			target = 'event'
			if (typeof item.event !== 'string' || !LIFECYCLE_NAME_PATTERN.test(item.event))
				add('semantic.invalid_value', 'event', `${JSON.stringify(item.event)} is not an event name: event names are English identifiers in camelCase starting with a lowercase letter (11 §7.2, 20 §3).`)
		}
		else {
			target = 'state'
			const problem = typeof item.state === 'string' ? stateKeyProblem(item.state) : 'state is a state name, or <member path>=<state> in a composition (11 §7.3, D256).'
			if (problem !== undefined) add('semantic.invalid_value', 'state', problem)
		}
		if (knownKind && target !== undefined && !ANCHOR_TARGETS[kind as AnchorKind].includes(target)) {
			add('semantic.anchor_kind_target', target, kind === 'invariant'
				? 'An invariant anchor targets an event or a state (11 §7.3).'
				: `A ${String(kind)} anchor targets an event only${kind === 'condition' ? ' (a condition event)' : ''}, not a state (11 §7.3).`)
		}
		if (issues.length > before) continue
		const key = anchorKey(item)
		if (seen.has(key)) add('semantic.duplicate_anchor', '', `This anchor (${String(item.kind)} on ${hasEvent ? `event ${String(item.event)}` : `state ${String(item.state)}`} of ${String(item.lifecycleId)}) is listed more than once (D250).`)
		seen.add(key)
	}
	return issues
}

/** 一條 Rule、Clause 的 condition 錨點：事件名稱 → 錨定的 Lifecycle ID（格式不合法的筆略過；用 `Map`，事件名稱可以是 `constructor` 這類名稱）。 */
function conditionAnchorEvents(anchors: unknown): ReadonlyMap<string, ReadonlySet<string>> {
	const events = new Map<string, Set<string>>()
	for (const item of Array.isArray(anchors) ? anchors : []) {
		if (!isRecord(item) || item.kind !== 'condition' || typeof item.event !== 'string') continue
		let lifecycles = events.get(item.event)
		if (!lifecycles) events.set(item.event, lifecycles = new Set())
		lifecycles.add(String(item.lifecycleId))
	}
	return events
}

/**
 * 決策表的 `guards[].event` 要是同一條 Rule、Clause 的 condition 錨點的事件（11 §8；寫入時拒絕〔推得：11 §2、§8〕）。`holder` 是
 * Rule 或 Clause 的內容。決策表本身的格式在 `decision-table.ts` 檢查，這裡只看格式上像 guard 的筆。
 * - 沒有對應的 condition 錨點 → `semantic.decision_table_guard_unanchored`。
 * - 同一個事件名稱有兩個以上 Lifecycle 的 condition 錨點 → `semantic.decision_table_guard_ambiguous`：guard 只寫事件名稱，分不出指的是
 *   哪一個 Lifecycle 的條件事件；同一個節點本身的不一致，和沒有錨點同樣在寫入時拒絕〔推得：11 §2、§8〕。
 */
export function validateGuardAnchors(holder: Readonly<Record<string, unknown>>, path = ''): readonly Diagnostic[] {
	const table = holder.decisionTable
	if (!isRecord(table) || !Array.isArray(table.guards)) return []
	const anchored = conditionAnchorEvents(holder.anchors)
	const issues: Diagnostic[] = []
	for (const [index, guard] of table.guards.entries()) {
		if (!isRecord(guard) || typeof guard.event !== 'string' || guard.event.trim() === '') continue
		const at = jsonPointer(jsonPointer(jsonPointer(jsonPointer(path, 'decisionTable'), 'guards'), index), 'event')
		const lifecycles = anchored.get(guard.event)
		if (!lifecycles) {
			issues.push({
				code: 'semantic.decision_table_guard_unanchored',
				path: at,
				message: `The guard produces the condition event ${guard.event}, but this ${anchored.size === 0 ? 'Rule has no condition anchor' : `Rule's condition anchors name ${[...anchored.keys()].join(', ')}`}; add an anchor { lifecycleId, event: ${JSON.stringify(guard.event)}, kind: "condition" } so the guard knows its Lifecycle (11 §8).`,
			})
		}
		else if (lifecycles.size > 1) {
			issues.push({
				code: 'semantic.decision_table_guard_ambiguous',
				path: at,
				message: `The guard produces the condition event ${guard.event}, but this Rule anchors ${guard.event} as a condition on ${lifecycles.size} Lifecycles (${[...lifecycles].sort().join(', ')}), so the guard cannot tell which one it means; keep one of those condition anchors, or split the Rule (11 §8).`,
			})
		}
	}
	return issues
}

/** 已經通過 {@link validateAnchorsField} 的內容裡的錨點；沒有寫或不合法時是空的。 */
export function anchorsOf(holder: Readonly<Record<string, unknown>>): readonly Anchor[] {
	if (!Array.isArray(holder.anchors) || validateAnchorsField(holder).length > 0) return []
	return holder.anchors as readonly Anchor[]
}

// ---- 兩層解析 ----

/** 解析時看到的 Lifecycle：不存在時是 `undefined`（讀不懂的檔案也算，D110）。`data` 是整份內容（模型和外殼）。 */
export type AnchorLifecycle = Readonly<{ deleted: boolean; data: JsonObject }> | undefined

export type AnchorFinding = Diagnostic & Readonly<{ level: ValidationLevel }>

/** 模型的名稱依模型物件快取（同一份索引裡的同一個 Lifecycle 只讀一次結構）。 */
const namesCache = new WeakMap<object, LifecycleNames>()

function namesOf(data: JsonObject): LifecycleNames {
	const model = data.model
	if (!isRecord(model)) return lifecycleNames(model)
	let names = namesCache.get(model)
	if (!names) namesCache.set(model, names = lifecycleNames(model))
	return names
}

function isConditionEvent(data: JsonObject, event: string): boolean {
	const events = data.events
	if (!isRecord(events) || !Object.hasOwn(events, event)) return false
	const entry = events[event]
	return isRecord(entry) && entry.condition === true
}

/** 名稱在一個存在的 Lifecycle 裡解析不到時的問題（不存在的事件、狀態，或 condition 錨定的事件不是條件事件）。 */
function targetProblem(anchor: Anchor, data: JsonObject): Readonly<{ code: string; field: AnchorTargetType; message: string; brief: string }> | undefined {
	const names = namesOf(data)
	if (typeof anchor.event === 'string') {
		if (!names.events.has(anchor.event)) {
			return { code: 'anchor.event_missing', field: 'event', brief: `has no public event ${anchor.event}`, message: `${anchor.event} is not a public event of the Lifecycle ${anchor.lifecycleId}${names.kind === 'composition' ? ' (a key of its composition events; member events cannot be anchored)' : ''} (11 §7.3, D110).` }
		}
		if (anchor.kind === 'condition' && !isConditionEvent(data, anchor.event))
			return { code: 'anchor.not_condition_event', field: 'event', brief: `${anchor.event} is not a condition event`, message: `A condition anchor targets a condition event, but ${anchor.event} of the Lifecycle ${anchor.lifecycleId} is not marked as one (events.${anchor.event}.condition); mark it, or use another kind of anchor (11 §7.3, D232).` }
		return undefined
	}
	const resolved = resolveLifecycleStateKey(names, anchor.state!)
	if (resolved.ok) return undefined
	const brief = `has no state ${anchor.state}`
	if (names.kind !== 'composition') return { code: 'anchor.state_missing', field: 'state', brief, message: `${anchor.state} is not a state of the Lifecycle ${anchor.lifecycleId}${anchor.state!.includes(LIFECYCLE_STATE_KEY_SEPARATOR) ? ', a single FSM whose states are written without a member' : ''} (11 §7.3, D110).` }
	if (resolved.missing === 'member') {
		return {
			code: 'anchor.state_missing',
			field: 'state',
			brief,
			message: resolved.member === undefined
				? `${anchor.state} names no member; a state of the composition ${anchor.lifecycleId} is <member path>=<state> (11 §7.3, D256, D110).`
				: names.member(resolved.member) === null
					? `The member ${resolved.member} of the Lifecycle ${anchor.lifecycleId} is a composition; continue the member path down to an FSM member (D256, D110).`
					: `${resolved.member} is not a member path of the Lifecycle ${anchor.lifecycleId} (D256, D110).`,
		}
	}
	return { code: 'anchor.state_missing', field: 'state', brief, message: `${anchor.state!.slice(anchor.state!.indexOf(LIFECYCLE_STATE_KEY_SEPARATOR) + 1)} is not a state of the member ${resolved.member} of the Lifecycle ${anchor.lifecycleId} (11 §7.3, D110).` }
}

export type AnchorResolveOptions = Readonly<{
	/** Rule、Clause 內容裡 `anchors` 的位置（預設 `/anchors`）。 */
	at?: string
	/** Rule、Clause 本身（或所在的資源）已軟刪除：`error` 降成 `warning`（D257）。 */
	sourceDeleted?: boolean
}>

/** 兩層解析一組（已經通過格式檢查的）錨點，回傳 D110 的診斷（純函式；讀取和驗證共用）。 */
export function resolveAnchors(anchors: readonly Anchor[], lifecycleOf: (id: string) => AnchorLifecycle, options: AnchorResolveOptions = {}): readonly AnchorFinding[] {
	const at = options.at ?? '/anchors'
	const findings: AnchorFinding[] = []
	const add = (level: ValidationLevel, code: string, path: string, message: string) => findings.push({ level: options.sourceDeleted === true && level === 'error' ? 'warning' : level, code, path, message })
	for (const [index, anchor] of anchors.entries()) {
		const itemAt = jsonPointer(at, index)
		const lifecycle = lifecycleOf(anchor.lifecycleId)
		if (!lifecycle) {
			add('error', 'anchor.lifecycle_missing', jsonPointer(itemAt, 'lifecycleId'), `The anchor names the Lifecycle ${anchor.lifecycleId}, which does not exist (D110).`)
			continue
		}
		const problem = targetProblem(anchor, lifecycle.data)
		if (lifecycle.deleted)
			add('warning', 'anchor.lifecycle_deleted', jsonPointer(itemAt, 'lifecycleId'), `The anchor names the Lifecycle ${anchor.lifecycleId}, which is deleted${problem ? ` (and ${problem.brief})` : ''} (D110).`)
		else if (problem) add('error', problem.code, jsonPointer(itemAt, problem.field), problem.message)
	}
	return findings
}

// ---- 衍生索引 ----

/** 一個錨點和持有它的 Rule、Clause（{@link anchoredNodes}）。 */
export type AnchoredNode = Readonly<{
	nodeId: string
	nodeKind: 'rule' | 'clause'
	/** 所在的 Feature、Contract。 */
	owner: string
	file: string
	/** 錨點在檔案裡的位置（`/rules/2/anchors/0`）。 */
	path: string
	/** Rule、Clause 實際上已軟刪除（自己的刪除標記，或所在的資源已軟刪除）。 */
	deleted: boolean
	anchor: Anchor
}>

const anchoredCache = new WeakMap<DerivedIndex, ReadonlyMap<string, readonly AnchoredNode[]>>()

/**
 * 衍生索引裡所有的錨點，依 Lifecycle ID 分組（包括已軟刪除的 Rule、Clause，標 `deleted`；格式不合法的錨點不列）。每份索引算一次。
 * 依檔案、位置排序。
 */
export function anchoredNodes(index: DerivedIndex): ReadonlyMap<string, readonly AnchoredNode[]> {
	let found = anchoredCache.get(index)
	if (found) return found
	const map = new Map<string, AnchoredNode[]>()
	for (const resource of index.resources) {
		const field = resource.kind === 'feature' ? 'rules' : resource.kind === 'contract' ? 'clauses' : undefined
		if (!field || !Array.isArray(resource.data[field])) continue
		for (const [position, item] of (resource.data[field] as unknown[]).entries()) {
			if (!isRecord(item) || !isUuidV7(item.id)) continue
			for (const [index, anchor] of anchorsOf(item).entries()) {
				const entry: AnchoredNode = { nodeId: item.id, nodeKind: field === 'rules' ? 'rule' : 'clause', owner: resource.id, file: resource.file, path: `/${field}/${position}/anchors/${index}`, deleted: resource.deleted || item.deleted === true, anchor }
				const list = map.get(anchor.lifecycleId)
				if (list) list.push(entry)
				else map.set(anchor.lifecycleId, [entry])
			}
		}
	}
	anchoredCache.set(index, found = map)
	return found
}

/** 錨定在一個 Lifecycle 上的 Rule、Clause（包括已軟刪除的）。 */
export function anchorsOnLifecycle(index: DerivedIndex, lifecycleId: string): readonly AnchoredNode[] {
	return anchoredNodes(index).get(lifecycleId) ?? []
}

/**
 * 錨點在追溯矩陣的 Lifecycle 欄有沒有衍生路徑的標示（11 §6，D264 修訂 D242、D248）：`event` 錨點的 permission、invariant，和 `state`
 * 錨點的 invariant。invariant 照 D279 的三個條件算「衍生路徑的證據」（驗證依據），permission 只顯示「事件可達」、不算覆蓋；
 * condition、data 錨點沒有這種標示。判斷在 `coverage.ts`（P1-15）。
 */
export function isDerivableAnchor(anchor: Anchor): boolean {
	return typeof anchor.event === 'string' ? anchor.kind === 'permission' || anchor.kind === 'invariant' : anchor.kind === 'invariant'
}

export type LifecycleAnchorEntry = Readonly<{ nodeId: string; nodeKind: 'rule' | 'clause'; kind: AnchorKind }>

/**
 * 一個 Lifecycle 的錨點對照（18 §2.1 的 `anchors: { [event|state]: ruleRef[] }`、24 §1 讀取工具的「錨點對照」）：每個事件、狀態錨定的
 * Rule、Clause 和種類。只列沒有軟刪除的 Rule、Clause（讀取、交接預設排除已刪除的節點，D252）；key 依字典序，每個 key 底下依檔案、
 * 位置排列。名稱解析不到的錨點照樣列出（D110 的診斷另外報）。
 *
 * 事件、狀態名稱可以是 `constructor`、`toString` 這類 `Object.prototype` 上也有的名稱（camelCase、merifold 也接受），所以先用 `Map`
 * 累積，回傳的兩個物件沒有 prototype：沒有錨點的名稱查到的是 `undefined`，不是繼承來的函式。
 */
export function lifecycleAnchorTable(index: DerivedIndex, lifecycleId: string): Readonly<{ events: Readonly<Record<string, readonly LifecycleAnchorEntry[]>>; states: Readonly<Record<string, readonly LifecycleAnchorEntry[]>> }> {
	const events = new Map<string, LifecycleAnchorEntry[]>()
	const states = new Map<string, LifecycleAnchorEntry[]>()
	for (const entry of anchorsOnLifecycle(index, lifecycleId)) {
		if (entry.deleted) continue
		const into = typeof entry.anchor.event === 'string' ? events : states
		const key = entry.anchor.event ?? entry.anchor.state!
		let list = into.get(key)
		if (!list) into.set(key, list = [])
		list.push({ nodeId: entry.nodeId, nodeKind: entry.nodeKind, kind: entry.anchor.kind })
	}
	const sorted = (map: ReadonlyMap<string, LifecycleAnchorEntry[]>): Record<string, readonly LifecycleAnchorEntry[]> => {
		const record = Object.create(null) as Record<string, readonly LifecycleAnchorEntry[]>
		for (const key of [...map.keys()].sort()) record[key] = map.get(key)!
		return record
	}
	return { events: sorted(events), states: sorted(states) }
}

const lifecycleCache = new WeakMap<DerivedIndex, ReadonlyMap<string, IndexedResource>>()

/** 索引裡的 Lifecycle（讀不懂的檔案不在 `resources` 裡，算不存在，D110）。 */
function indexedLifecycle(index: DerivedIndex, id: string): AnchorLifecycle {
	let map = lifecycleCache.get(index)
	if (!map) lifecycleCache.set(index, map = new Map(index.resources.filter(resource => resource.kind === 'lifecycle').map(resource => [resource.id, resource])))
	const found = map.get(id)
	return found ? { deleted: found.deleted, data: found.data } : undefined
}

/**
 * 一個 Feature、Contract 裡每條 Rule、Clause 的錨點在這份索引上的 D110 診斷（`validate` 用，`index-contributors.ts`）。格式不合法的
 * 已經在 schema 診斷裡，不重複解析。
 */
export function anchorFindingsIn(resource: IndexedResource, field: 'rules' | 'clauses', index: DerivedIndex): readonly ValidationDiagnostic[] {
	const list = resource.data[field]
	if (!Array.isArray(list)) return []
	const found: ValidationDiagnostic[] = []
	for (const [position, item] of list.entries()) {
		if (!isRecord(item)) continue
		const anchors = anchorsOf(item)
		if (anchors.length === 0) continue
		const findings = resolveAnchors(anchors, id => indexedLifecycle(index, id), { at: `/${field}/${position}/anchors`, sourceDeleted: resource.deleted || item.deleted === true })
		for (const finding of findings) {
			const anchor = anchors[Number(finding.path.split('/')[4])]
			found.push({ ...finding, file: resource.file, ...(typeof item.id === 'string' ? { node: item.id } : {}), ...(anchor ? { target: anchor.lifecycleId } : {}) })
		}
	}
	return found
}

/**
 * 沒有軟刪除的 Lifecycle 裡，沒有 condition Rule 的條件事件（11 §7.3、§7.4，D232；D241 的建議性診斷）。外殼標成條件事件、但不是
 * 模型公開事件的條目（只會出現在繞過服務的檔案，本身另有 schema error）不檢查。
 */
export function conditionEventFindings(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	if (resource.deleted || !isRecord(resource.data.events)) return []
	const names = namesOf(resource.data)
	const anchored = new Set<string>()
	for (const entry of anchorsOnLifecycle(index, resource.id)) {
		if (!entry.deleted && entry.anchor.kind === 'condition' && typeof entry.anchor.event === 'string') anchored.add(entry.anchor.event)
	}
	const found: ValidationDiagnostic[] = []
	for (const event of Object.keys(resource.data.events).sort()) {
		if (!names.events.has(event) || !isConditionEvent(resource.data, event) || anchored.has(event)) continue
		found.push({
			level: 'advisory',
			// 未完成（D276）。
			kind: 'unfinished',
			code: 'lifecycle.condition_event_unanchored',
			path: jsonPointer(jsonPointer('/events', event), 'condition'),
			file: resource.file,
			node: resource.id,
			message: `The condition event ${event} has no condition Rule: anchor a Rule or Clause to it with { lifecycleId: "${resource.id}", event: "${event}", kind: "condition" } (11 §7.3, D232).`,
		})
	}
	return found
}
