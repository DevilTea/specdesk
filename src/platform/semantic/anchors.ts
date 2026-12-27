import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import type { DerivedIndex, IndexedResource, ValidationDiagnostic, ValidationLevel } from '../derived-index/index'
import { storedPredicateIssues, storedPredicateReferences, type ExpressionReference } from './expression-format'
import { LIFECYCLE_MEMBER_PATH_SEPARATOR, LIFECYCLE_STATE_KEY_SEPARATOR, memberPathProblem } from './lifecycle'
import { lifecycleModelOf, publicEventPointer } from './lifecycle-model'
import { NOT_SUPPORTED_YET } from './noun-state'
import { operationOutcomes } from './operation'
import { tableDecidesOutcome } from './operation-table'

/**
 * Rule 的錨點（P1-18、F-04b；11 §7.3、§7.4、§8，21 §2、§4、§5，D95、D110、D231、D232、D235、D241、D242、D248、D250、D257、D323）。
 *
 * **格式**（Rule 選填，11 §7.3「寫法」〔推得：D323〕；檔案是內部格式，D54）：`anchors: [{ lifecycleId, event, kind }
 * | { lifecycleId, state, member?, kind }, …]`，引用一律存元素的內部 ID（D323）：
 * - `lifecycleId` 是 Lifecycle 的內部 ID（批次寫入可以寫同一批的 `tmp:` 代號，24 §1）。
 * - `event` 是公開事件的元素 ID（根的事件：根是合成時是合成的 `events`，根是 FSM 時是它的事件）；member 內部的事件不能錨定。
 * - `state` 是狀態的元素 ID，`member` 是 member 路徑（從根往下到那台 FSM 的 member ID 陣列）；根是 FSM 時省略 `member`，根是合成時
 *   一定要寫（11 §7.2）。
 * - MCP 的輸入每個位置可以寫 `key`、ID 或讀到的 `{ id, key }`（`id` 優先），由批次寫入換成 ID（`batch.ts`）；讀取時輸出帶 `{ id, key }`
 *   和顯示用的路徑字串（`reads.ts`，11 §7.3〔推得：D323〕）。
 * - `kind` 和允許的目標（11 §7.3 的表）：`condition`、`data`、`permission` 只能是 `event`；`invariant` 是 `event` 或 `state`。
 * - 一條 Rule 可以錨定多個事件（11 §7.3〔共識：D250〕），所以是陣列；順序沒有意義（Impact 當成集合比對，`workspace-impact.ts`）。
 *
 * **寫入時拒絕**（11 §2：資源本身看得出來、和其他資源無關的錯誤），{@link validateAnchorsField}：
 * - 不是陣列、有寫但是空的（和選填關係「有寫就不能是空的」同一個寫法）、超過 {@link MAX_ANCHORS}。
 * - 一筆不是 object、不認得的欄位、缺 `lifecycleId` 或 `kind`、`lifecycleId` 不是 UUIDv7、`kind` 不是四種之一。
 * - `event` 和 `state` 兩個都寫或都沒寫（一筆錨點只有一個目標，11 §7.3）；`member` 只跟著 `state`。
 * - `event`、`state` 不是元素 ID（小寫的 UUIDv7），`member` 不是不空的元素 ID 陣列或超過深度上限：這樣的值在任何 Lifecycle 裡都不可能
 *   存在，看這個資源本身就知道〔推得：11 §2、D323〕。名稱寫法的檢查（camelCase）不再需要，因為存的是 ID（11 §7.3〔推得：D323〕）。
 * - 種類和目標的組合不允許（`semantic.anchor_kind_target`，11 §2、§7.3）：例如 condition 錨定在 `state`。
 * - 同一條 Rule 裡重複的錨點（Lifecycle、目標（包括 member 路徑）和種類都相同，`semantic.duplicate_anchor`）〔推得：11 §2、D250〕。
 * - 決策表的 `guards[].event` 不是這條 Rule 的 condition 錨點的事件（`semantic.decision_table_guard_unanchored`，{@link validateGuardAnchors}）：
 *   11 §8「condition Rule 的錨點指向條件事件，決策表另外寫 `guards[]`」，guard 的 Lifecycle 就是那個錨點的 Lifecycle；兩者在同一個節點裡，
 *   照 11 §2 是寫入時拒絕的錯誤〔推得：11 §2、§8〕。guard 存事件元素的 ID，元素 ID 在 Lifecycle 裡不重複，所以 D274 的同名歧義不再存在，
 *   拒絕拿掉（D323）。
 *
 * **引用**（21 §2 的結構性引用、兩層解析；11 §2 的例外、§7.3「元素被刪掉時」、§7.4，D110），{@link resolveAnchors}：
 * - Lifecycle 不存在（包括讀不懂的檔案）→ `anchor.lifecycle_missing`（`error`：擋 merge）。
 * - Lifecycle 存在，元素不存在：`event` 不是它的公開事件 → `anchor.event_missing`；`state` 的 member 路徑或狀態不存在 →
 *   `anchor.state_missing`（`error`，21 §2：算「目標根本不存在」）。Lifecycle 的內容不合法（繞過服務的修改）時目標也解析不到。
 * - condition 錨定的事件存在、但沒有標成條件事件（事件元素的 `condition`）→ `anchor.not_condition_event`（`error`）：11 §7.3 的表要求
 *   「而且是條件事件」，這要看 Lifecycle 才知道，照 21 §4「寫入成功，validate 回報 error 擋 merge」〔推得：D110、D250〕。
 * - Lifecycle 已軟刪除 → `anchor.lifecycle_deleted`（`warning`：只警告）；裡面的元素不存在、事件不是條件事件也只算「已軟刪除」
 *   （11 §7.4〔推得：D110〕），訊息裡列出來。
 * - Rule 本身已軟刪除（或所屬的 Feature 已軟刪除）時，`error` 降成 `warning`（21 §4〔共識：D257〕〔推得：D257〕）。
 * 訊息裡的元素顯示 `key`（狀態寫成 D256 的 `outer.inner=state`），解析不到時顯示 ID。
 *
 * **連到的 Predicate**（W-03g1；11 §7.3「invariant 錨點可以連到 Predicate」〔共識：D312〕、寫法〔推得：D110、D250、D312、D324〕）：invariant 錨點可以加選填的
 * `predicate`，存 Predicate 的 ID（MCP 寫名稱，`batch.ts` 換成 ID；讀取輸出名稱，`reads.ts`）；一筆錨點最多一個。寫在別種錨點上
 * （`semantic.anchor_predicate_kind`）、ID 格式不對時寫入拒絕；Predicate 不存在或不是 Predicate 是 validate 的 error（{@link resolveAnchorPredicates}）。
 * 重複錨點的判斷不看 `predicate`：同一個地方、同一種錨點只能寫一筆（D250 的「Lifecycle、目標和種類都相同」照舊），所以一條 Rule 在一個地方最多連一個
 * Predicate。錨點的 `assume`（D368）在 W-03g2。算不算驗證依據在 `coverage.ts`（11 §6「invariant 錨點連到 Predicate 時」）。
 *
 * **條件事件沒有 condition Rule**（11 §7.3「每個條件事件都要連到一條 condition Rule」、§7.4，D232），{@link conditionEventFindings}：
 * 沒有軟刪除的 Lifecycle 裡，標成條件事件的每個公開事件，要有至少一條沒有軟刪除的 Rule 用 `condition` 錨定它；沒有的產生
 * `lifecycle.condition_event_unanchored`（D241 的建議性診斷，未完成，D276）。
 *
 * **接下來的工作項目接上的地方**：
 * - P1-15 覆蓋計算（D264、D279，`coverage.ts`）：{@link isDerivableAnchor} 判斷哪些錨點有衍生路徑的標示。
 * - P1-25 交接的 `lifecycles[].anchors`（18 §2.1：每個轉換、狀態錨定的 Rule 和種類）：{@link lifecycleAnchorTable}。
 * - P1-24 行為差異（`lifecycle-impact.ts`）：`compareBehavior` 的結果裡落在有變化的事件、狀態上的錨點，從 {@link anchorsOnLifecycle} 找；元素 ID
 *   對齊，分得出改名和刪除加新增（11 §7.6〔共識：D323〕）。
 */

// `data` 只用在沒有操作觸發的事件（D536）；由操作觸發的事件用操作的 `effect`（D463），錨在那種事件上是 `anchor.event_triggered_by_operation`（B 級，`index-contributors.ts`）。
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

/** 錨在 Lifecycle 的事件或狀態上的錨點（11 §7.3 的表）。 */
export type LifecycleAnchor = Readonly<{ lifecycleId: string; operationId?: never; outcome?: never; kind: AnchorKind; predicate?: string; assume?: unknown } & ({ event: string; state?: never; member?: never } | { state: string; member?: readonly string[]; event?: never })>

/** 錨在操作上的錨點的種類（11 §7.3「錨在操作上」〔共識：D463〕）：`data` 拆成 `condition` 和 `effect`；`choice` 是系統自己挑的值要符合什麼（D464、D490 (2)、D524）。 */
export const OPERATION_ANCHOR_KINDS = Object.freeze(['condition', 'permission', 'effect', 'invariant', 'choice'] as const)
export type OperationAnchorKind = typeof OPERATION_ANCHOR_KINDS[number]
/** 「系統保證會去做」的錨點（17 §3）；還沒有做到檢查，寫了就拒絕（17 §9.1〔共識：D563〕）。 */
const MUST_RUN_KIND = 'mustRun'

/**
 * 錨在操作上的錨點（D463 (2)、D489 (1)）：`{ operationId, kind, outcome?, predicate? }`。`outcome` 存結果的元素 ID；`predicate` 和 invariant 錨點
 * 的寫法相同（存 Predicate 的 ID）。不收 `assume`（D491 (1)）。
 */
export type OperationAnchor = Readonly<{ operationId: string; lifecycleId?: never; event?: never; state?: never; member?: never; kind: OperationAnchorKind; outcome?: string; predicate?: string; assume?: never }>

/** 錨在名詞的欄位上的錨點（11 §7.3「錨在名詞上」，`shape-anchors.ts`）：`{ nounId, kind: "shape", fields }`，`fields` 是欄位 ID 的路徑。 */
export type NounAnchor = Readonly<{ nounId: string; kind: 'shape'; fields: readonly (readonly string[])[]; operationId?: never; lifecycleId?: never; event?: never; state?: never; member?: never; outcome?: never; predicate?: never; assume?: never }>

export type Anchor = LifecycleAnchor | OperationAnchor | NounAnchor

/** 錨在名詞上的錨點。 */
export function isNounAnchor(anchor: Anchor): anchor is NounAnchor {
	return typeof (anchor as Readonly<{ nounId?: unknown }>).nounId === 'string'
}

/** 錨在 Lifecycle 上的錨點（不是錨在操作上）。 */
export function isLifecycleAnchor(anchor: Anchor): anchor is LifecycleAnchor {
	return typeof anchor.lifecycleId === 'string'
}

/** 錨在操作上的錨點。 */
export function isOperationAnchor(anchor: Anchor): anchor is OperationAnchor {
	return typeof anchor.operationId === 'string'
}

/** 一條 Rule 最多幾個錨點（實作的上限，和關係目標的上限相同的量級；不是規格）。 */
export const MAX_ANCHORS = 1000

/** 結構性引用的名稱（衍生索引、Impact）。 */
export const ANCHOR_RELATION = 'anchors.lifecycle'

const FIELDS = ['lifecycleId', 'operationId', 'kind', 'event', 'state', 'member', 'outcome', 'predicate', 'assume', 'nounId', 'fields'] as const

/** 錨在名詞上的錨點的結構性引用：錨點 → 名詞；存在、種類和軟刪除照一般規則，欄位在 `shape-anchors.ts`。 */
export const ANCHOR_NOUN_RELATION = 'anchors.noun'

/** 錨在操作上的錨點的結構性引用（D463、21 §2「建模擴充新增的結構性引用」）：錨點 → 操作；兩層解析（操作和它的結果）在 {@link resolveOperationAnchors}。 */
export const ANCHOR_OPERATION_RELATION = 'anchors.operation'

/** Rule 的決策表有結果的輸出時，`condition`、`permission` 錨點寫了 `predicate` 或 `outcome`（D489 (1)，A 級）。 */
export const ANCHOR_DECIDED_BY_TABLE = 'semantic.anchor_decided_by_table'

/** `assume` 寫在不能寫的錨點上（不是 invariant，或沒有連到 Predicate）。 */
export const ANCHOR_ASSUME_MISPLACED = 'semantic.anchor_assume_misplaced'
/** `assume` 不是合法的 Predicate 運算式（形狀不對、引用不是 ID、巢狀太深）。 */
export const ANCHOR_ASSUME_INVALID = 'semantic.anchor_assume_invalid'

/** 錨點連到的 Predicate 的結構性引用（W-03g1；11 §7.3〔推得：D110、D250、D312、D324〕）：衍生索引、Impact 和只看幾個資源的驗證沿它讀 Predicate 的閉包。 */
export const ANCHOR_PREDICATE_RELATION = 'anchors.predicate'

/** 狀態錨點的識別（{@link lifecycleAnchorTable} 的 key）：`<member ID 以 . 連接>=<狀態 ID>`，沒有 member 路徑時只有狀態 ID。 */
export function stateAnchorKey(anchor: Readonly<{ state: string; member?: readonly string[] }>): string {
	return anchor.member === undefined || anchor.member.length === 0 ? anchor.state : `${anchor.member.join(LIFECYCLE_MEMBER_PATH_SEPARATOR)}${LIFECYCLE_STATE_KEY_SEPARATOR}${anchor.state}`
}

function anchorKey(anchor: Readonly<Record<string, unknown>>): string {
	// 錨在操作上的錨點（D489 (1)）：操作、種類和結果都相同才算重複。
	if (Object.hasOwn(anchor, 'operationId')) return JSON.stringify(['operation', anchor.operationId, anchor.kind, anchor.outcome ?? null])
	// 錨在名詞上：同一條 Rule 對一個名詞寫一筆，要的欄位都寫在 `fields`。
	if (Object.hasOwn(anchor, 'nounId')) return JSON.stringify(['noun', anchor.nounId, anchor.kind])
	return JSON.stringify([anchor.lifecycleId, anchor.kind, typeof anchor.event === 'string' ? 'event' : 'state', anchor.event ?? anchor.state, anchor.member ?? null])
}

/**
 * Rule 選填的 `anchors` 的格式（寫入時拒絕的錯誤，11 §2、§7.3）。`holder` 是 Rule 的內容，`path` 是它的位置。`decidesOutcome` 是決策表有沒有結果的輸出
 * （批次寫入的表還沒放回內容時由呼叫端給，沒給時看 `holder.decisionTable`）。
 * 沒有寫 `anchors` 時沒有診斷。
 */
export function validateAnchorsField(holder: Readonly<Record<string, unknown>>, path = '', decidesOutcome?: boolean): readonly Diagnostic[] {
	if (!Object.hasOwn(holder, 'anchors')) return []
	const at = jsonPointer(path, 'anchors')
	const list = holder.anchors
	if (!Array.isArray(list)) return [{ code: 'semantic.invalid_value', path: at, message: 'anchors is a list of { lifecycleId, event, kind } or { lifecycleId, state, member?, kind } (11 §7.3).' }]
	if (list.length === 0) return [{ code: 'semantic.required', path: at, message: 'anchors needs at least one anchor; leave it out instead.' }]
	if (list.length > MAX_ANCHORS) return [{ code: 'semantic.too_many_anchors', path: at, message: `anchors has ${list.length} entries; a Rule has at most ${MAX_ANCHORS}.` }]
	const issues: Diagnostic[] = []
	const seen = new Set<string>()
	// 決策表有結果的輸出時，`condition`、`permission` 錨點由那張表決定結果（D489 (1)）。
	const decided = decidesOutcome ?? tableDecidesOutcome(holder)
	for (const [index, item] of list.entries()) {
		const itemAt = jsonPointer(at, index)
		const add = (code: string, field: string, message: string) => issues.push({ code, path: field === '' ? itemAt : jsonPointer(itemAt, field), message })
		if (!isRecord(item)) {
			add('semantic.invalid_value', '', 'An anchor is an object { lifecycleId, event, kind } or { lifecycleId, state, member?, kind }; an invariant anchor may add predicate (11 §7.3).')
			continue
		}
		const before = issues.length
		// 系統保證（17 §3）：還沒有做到檢查，欄位不看。
		if (item.kind === MUST_RUN_KIND && Object.hasOwn(item, 'operationId')) {
			add(NOT_SUPPORTED_YET, 'kind', 'An anchor with kind: "mustRun" cannot be written yet: this version of specdesk does not use it, and it does not store a guarantee nobody looks at. Remove the anchor, and say in the statement that the system does this on its own (17 §9.1).')
			continue
		}
		for (const key of Object.keys(item)) {
			if (!(FIELDS as readonly string[]).includes(key)) add('semantic.unknown_field', key, `${key} is not a field of an anchor; it has lifecycleId, kind and either event or state (with member, the member path), and an invariant anchor may link a predicate; an anchor on an operation has operationId, kind, outcome and predicate; an anchor on a noun has nounId, kind: "shape" and fields (11 §7.3, D489).`)
		}
		if (Object.hasOwn(item, 'nounId') || item.kind === 'shape') {
			nounAnchorIssues(item, add)
			if (issues.length > before) continue
			const key = anchorKey(item)
			if (seen.has(key)) add('semantic.duplicate_anchor', '', `This Rule already has a shape anchor on the noun ${String(item.nounId)}; write every field it is about in the fields of one anchor (D250).`)
			seen.add(key)
			continue
		}
		if (Object.hasOwn(item, 'fields')) add('semantic.unknown_field', 'fields', 'fields belongs to a shape anchor on a noun: { nounId, kind: "shape", fields } (11 §7.3).')
		if (Object.hasOwn(item, 'operationId')) {
			operationAnchorIssues(item, add, decided)
			if (issues.length > before) continue
			const key = anchorKey(item)
			if (seen.has(key)) add('semantic.duplicate_anchor', '', `This anchor (${String(item.kind)} on the operation ${String(item.operationId)}${item.outcome === undefined ? '' : ` with the outcome ${String(item.outcome)}`}) is listed more than once (D250, D489).`)
			seen.add(key)
			continue
		}
		if (Object.hasOwn(item, 'outcome')) add('semantic.unknown_field', 'outcome', 'outcome belongs to an anchor on an operation ({ operationId, kind, outcome }); an anchor on a Lifecycle has none (11 §7.3, D489).')
		if (item.lifecycleId === undefined) add('semantic.required', 'lifecycleId', 'An anchor names the Lifecycle it anchors to with lifecycleId, the operation it anchors to with operationId, or the noun whose shape it is about with nounId (11 §7.3, D463).')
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
			if (!isUuidV7(item.event)) add('semantic.invalid_id', 'event', `${JSON.stringify(item.event)} is not an element ID: an anchor stores the public event's element ID (D323); write_semantic_nodes also takes the event key and stores the ID.`)
			if (Object.hasOwn(item, 'member')) add('semantic.invalid_value', 'member', 'member is the member path of a state; an event anchor names a public event, which needs no path (11 §7.2).')
		}
		else {
			target = 'state'
			if (!isUuidV7(item.state)) add('semantic.invalid_id', 'state', `${JSON.stringify(item.state)} is not an element ID: an anchor stores the state's element ID (D323); write_semantic_nodes also takes the state key and stores the ID.`)
			const problem = Object.hasOwn(item, 'member') ? memberPathProblem(item.member) : undefined
			if (problem !== undefined) add('semantic.invalid_value', 'member', problem)
		}
		// 連到的 Predicate（W-03g1；11 §7.3〔推得：D110、D250、D312、D324〕）：只有 invariant 錨點能寫，存 Predicate 的 ID；ID 格式不對、或寫在別種錨點上
		// 是這個資源本身看得出來的錯誤，寫入時拒絕。Predicate 不存在或不是 Predicate 要看別的資源，是 validate 的 error（{@link resolveAnchorPredicates}）。
		if (Object.hasOwn(item, 'predicate')) {
			if (knownKind && kind !== 'invariant') add('semantic.anchor_predicate_kind', 'predicate', `Only an invariant anchor links a Predicate; this ${String(kind)} anchor cannot have predicate (11 §7.3, D312).`)
			else if (!isUuidV7(item.predicate)) add('semantic.invalid_id', 'predicate', `${JSON.stringify(item.predicate)} is not an element ID: an anchor stores the ID of the Predicate it links (D324); write_semantic_nodes also takes the Predicate's name and stores the ID.`)
		}
		// 抽樣的前提（W-03g2；11 §6「invariant 錨點連到 Predicate 時」、§7.3，D368）：一個 Predicate 運算式，引用存 ID，和公式、Predicate 的運算式同一個
		// 格式。只有連到 Predicate 的 invariant 錨點能寫；寫在別種錨點、或沒有 `predicate` 的錨點上時寫入拒絕。引用的目標不存在要看別的資源，是 validate 的 error。
		if (Object.hasOwn(item, 'assume')) {
			if (knownKind && kind !== 'invariant') add(ANCHOR_ASSUME_MISPLACED, 'assume', `Only an invariant anchor that links a Predicate takes assume; this ${String(kind)} anchor cannot have it (11 §6, D368).`)
			else if (!Object.hasOwn(item, 'predicate')) add(ANCHOR_ASSUME_MISPLACED, 'assume', 'assume is the sampling precondition of the linked Predicate; this anchor has no predicate, so it cannot have assume (11 §6, D368).')
			else issues.push(...storedPredicateIssues(item.assume, jsonPointer(itemAt, 'assume'), ANCHOR_ASSUME_INVALID))
		}
		if (knownKind && target !== undefined && !ANCHOR_TARGETS[kind as AnchorKind].includes(target)) {
			add('semantic.anchor_kind_target', target, kind === 'invariant'
				? 'An invariant anchor targets an event or a state (11 §7.3).'
				: `A ${String(kind)} anchor targets an event only${kind === 'condition' ? ' (a condition event)' : ''}, not a state (11 §7.3).`)
		}
		if (issues.length > before) continue
		const key = anchorKey(item)
		if (seen.has(key)) add('semantic.duplicate_anchor', '', `This anchor (${String(item.kind)} on ${hasEvent ? `event ${String(item.event)}` : `state ${stateAnchorKey(item as { state: string; member?: string[] })}`} of ${String(item.lifecycleId)}) is listed more than once (D250)${item.kind === 'invariant' ? '; the predicate does not make it another anchor: one place holds one invariant anchor, so combine several conditions in one Predicate with all, or split the Rule (D386)' : ''}.`)
		seen.add(key)
	}
	return issues
}

/**
 * 錨在操作上的一筆錨點的格式（寫入時拒絕，A 級；11 §7.3「錨在操作上」〔共識：D463〕，D489 (1)）：
 * - `operationId` 是操作的內部 ID；不能同時寫 `lifecycleId`、`event`、`state`、`member`。
 * - `kind` 是 `condition`、`permission`、`effect`、`invariant`、`choice`；`data` 在操作上拆成 `condition` 和 `effect`。
 * - `outcome` 存結果的元素 ID。`effect`、`invariant`、`choice` 一定要寫；`condition`、`permission` 寫 Predicate 或只有文字時一定要寫（不通過時回的失敗結果）。Rule 的決策表
 *   有結果的輸出（`decided`，`operation-table.ts`）時，`condition`、`permission` 的 `predicate` 和 `outcome` 都不寫，結果由那張表決定（`semantic.anchor_decided_by_table`）。
 * - `predicate` 存 Predicate 的 ID，`condition`、`permission`、`invariant` 可以寫，`choice` 一定要寫（`semantic.anchor_choice_predicate`，D524：只有文字的限制什麼都擋不住，也不能當證明的前提），`effect` 不行（它的內文是 `expression.effects`）；不收 `assume`（D491 (1)）。
 * 結果是不是這個操作的、`condition`／`permission` 的結果是不是失敗的結果，要讀操作才知道，是 validate 的 B 級（{@link resolveOperationAnchors}）。
 */
function operationAnchorIssues(item: Readonly<Record<string, unknown>>, add: (code: string, field: string, message: string) => void, decided: boolean): void {
	for (const field of ['lifecycleId', 'event', 'state', 'member']) {
		if (Object.hasOwn(item, field)) add('semantic.invalid_value', field, `An anchor names either an operation (operationId) or a Lifecycle (lifecycleId with event or state), not both; ${field} belongs to an anchor on a Lifecycle (11 §7.3, D463).`)
	}
	if (!isUuidV7(item.operationId)) add('semantic.invalid_id', 'operationId', 'operationId is the lowercase UUIDv7 internal ID of an operation (D57); write_semantic_nodes also takes the operation\'s key or a tmp: alias and stores the ID.')
	const kind = item.kind
	const known = (OPERATION_ANCHOR_KINDS as readonly unknown[]).includes(kind)
	if (kind === undefined) add('semantic.required', 'kind', `An anchor on an operation has a kind: ${OPERATION_ANCHOR_KINDS.join(', ')} (11 §7.3, D463).`)
	else if (!known) add(kind === 'data' ? 'semantic.anchor_kind_target' : 'semantic.invalid_value', 'kind', kind === 'data'
		? 'On an operation, data is split in two: whether the data is allowed is a condition, and what the outcome changes is an effect (11 §7.3, D463).'
		: `kind is one of ${OPERATION_ANCHOR_KINDS.join(', ')} on an operation (11 §7.3, D463).`)
	if (Object.hasOwn(item, 'outcome') && !isUuidV7(item.outcome)) add('semantic.invalid_id', 'outcome', `${JSON.stringify(item.outcome)} is not an element ID: an anchor stores the ID of the operation's outcome (D489); write_semantic_nodes also takes the outcome's key and stores the ID.`)
	const byTable = decided && (kind === 'condition' || kind === 'permission')
	if (byTable) {
		for (const field of ['outcome', 'predicate']) {
			if (Object.hasOwn(item, field)) add(ANCHOR_DECIDED_BY_TABLE, field, `This Rule's decision table has an output of operation outcomes ({ outcome: true }), which decides the outcome of its ${String(kind)} anchors; such an anchor is { operationId, kind } without predicate or outcome (11 §7.3, D489).`)
		}
	}
	else if (known && !Object.hasOwn(item, 'outcome')) {
		add('semantic.anchor_outcome_required', 'outcome', kind === 'effect' || kind === 'invariant' || kind === 'choice'
			? `A ${String(kind)} anchor on an operation names the outcome it is about: { operationId, kind: "${String(kind)}", outcome${kind === 'choice' ? ', predicate' : ''} } (11 §7.3, D489).`
			: `A ${String(kind)} anchor on an operation names the failure outcome the operation returns when the Rule does not pass: { operationId, kind: "${String(kind)}", outcome, predicate? } (11 §7.3, D489).`)
	}
	if (kind === 'choice' && !Object.hasOwn(item, 'predicate')) add('semantic.anchor_choice_predicate', 'predicate', 'A choice anchor links the Predicate the picked values must meet: { operationId, kind: "choice", outcome, predicate }; it reads the nouns that outcome lists in choices (11 §7.3, D524).')
	if (Object.hasOwn(item, 'predicate') && !byTable) {
		if (kind === 'effect') add('semantic.anchor_predicate_kind', 'predicate', 'An effect anchor links no Predicate: what the outcome changes is written in expression.effects (11 §7.3, D489).')
		else if (!isUuidV7(item.predicate)) add('semantic.invalid_id', 'predicate', `${JSON.stringify(item.predicate)} is not an element ID: an anchor stores the ID of the Predicate it links (D324); write_semantic_nodes also takes the Predicate's name and stores the ID.`)
	}
	// 操作上的錨點都不收 `assume`（D491 (1)）：D368 的抽樣只用在錨在 Lifecycle 狀態上的 invariant，操作上的 invariant 的證據來自例子列。
	if (Object.hasOwn(item, 'assume')) add(ANCHOR_ASSUME_MISPLACED, 'assume', `An anchor on an operation takes no assume: sampling under assume (D368) is only for invariants anchored on a Lifecycle state; the evidence for an invariant anchored on an operation comes from the example rows that test the operation (11 §6, D491).`)
}

/**
 * 錨在名詞上的一筆錨點的格式（寫入時拒絕，A 級；11 §7.3「錨在名詞上」）：`nounId` 是名詞的內部 ID，`kind` 是 `shape`，`fields` 是不空、不重複的欄位路徑，每一條是不空的欄位 ID 陣列；
 * 沒有其他欄位。欄位存不存在要讀名詞才知道，是 validate 的 B 級（`shape-anchors.ts`）。
 */
function nounAnchorIssues(item: Readonly<Record<string, unknown>>, add: (code: string, field: string, message: string) => void): void {
	for (const field of ['lifecycleId', 'operationId', 'event', 'state', 'member', 'outcome', 'predicate', 'assume']) {
		if (Object.hasOwn(item, field)) add('semantic.invalid_value', field, `A shape anchor is about the fields of a noun, { nounId, kind: "shape", fields }; ${field} does not belong to it (11 §7.3).`)
	}
	if (!Object.hasOwn(item, 'nounId')) add('semantic.required', 'nounId', 'A shape anchor names the noun whose shape the Rule is about with nounId (11 §7.3).')
	else if (!isUuidV7(item.nounId)) add('semantic.invalid_id', 'nounId', 'nounId is the lowercase UUIDv7 internal ID of a noun (D57); write_semantic_nodes also takes the noun\'s key or a tmp: alias and stores the ID.')
	if (item.kind === undefined) add('semantic.required', 'kind', 'An anchor on a noun has kind: "shape" (11 §7.3).')
	else if (item.kind !== 'shape') add('semantic.anchor_kind_target', 'kind', 'An anchor on a noun has kind: "shape"; the other kinds anchor to a Lifecycle or an operation (11 §7.3).')
	const fields = item.fields
	if (!Array.isArray(fields) || fields.length === 0) {
		add('semantic.required', 'fields', 'A shape anchor lists the fields the Rule is about: fields: ["field", "record.field", …], at least one (11 §7.3).')
		return
	}
	const seen = new Set<string>()
	for (const [index, path] of fields.entries()) {
		if (!Array.isArray(path) || path.length === 0 || !path.every(isUuidV7)) {
			add('semantic.invalid_value', 'fields', `fields/${index} is not a field path: an anchor stores the IDs of the fields from the noun down (D323); write_semantic_nodes takes keys joined with dots, such as "infeasible.why".`)
			continue
		}
		const key = path.join('.')
		if (seen.has(key)) add('semantic.invalid_value', 'fields', `fields lists the same field twice (${key}).`)
		seen.add(key)
	}
}

/** 一條 Rule 的 condition 錨點的事件元素 ID（格式不合法的筆略過）。 */
function conditionAnchorEvents(anchors: unknown): ReadonlySet<string> {
	const events = new Set<string>()
	for (const item of Array.isArray(anchors) ? anchors : []) {
		if (isRecord(item) && item.kind === 'condition' && typeof item.event === 'string') events.add(item.event)
	}
	return events
}

/**
 * 決策表的 `guards[].event` 要是同一條 Rule 的 condition 錨點的事件（11 §8；寫入時拒絕〔推得：11 §2、§8〕）。`holder` 是
 * Rule 的內容。決策表本身的格式在 `decision-table.ts` 檢查，這裡只看格式上像 guard 的筆。沒有對應的 condition 錨點 →
 * `semantic.decision_table_guard_unanchored`。guard 存事件元素的 ID，不會有 D274 的同名歧義（D323）。
 */
export function validateGuardAnchors(holder: Readonly<Record<string, unknown>>, path = ''): readonly Diagnostic[] {
	const table = holder.decisionTable
	if (!isRecord(table) || !Array.isArray(table.guards)) return []
	const anchored = conditionAnchorEvents(holder.anchors)
	const issues: Diagnostic[] = []
	for (const [index, guard] of table.guards.entries()) {
		if (!isRecord(guard) || typeof guard.event !== 'string' || guard.event.trim() === '') continue
		if (anchored.has(guard.event)) continue
		issues.push({
			code: 'semantic.decision_table_guard_unanchored',
			path: jsonPointer(jsonPointer(jsonPointer(jsonPointer(path, 'decisionTable'), 'guards'), index), 'event'),
			message: `The guard produces the condition event ${guard.event}, but this ${anchored.size === 0 ? 'Rule has no condition anchor' : `Rule's condition anchors name the events ${[...anchored].join(', ')}`}; add an anchor { lifecycleId, event: ${JSON.stringify(guard.event)}, kind: "condition" } so the guard knows its Lifecycle (11 §8).`,
		})
	}
	return issues
}

/** 錨點的 `assume` 裡的引用（W-03g2，D368）：位置是 `/anchors/<index>/assume/...`，`definition` 是錨點連到的 Predicate。格式不對的筆略過。 */
export function anchorAssumeReferences(anchors: unknown): readonly ExpressionReference[] {
	const references: ExpressionReference[] = []
	for (const [index, anchor] of (Array.isArray(anchors) ? anchors : []).entries()) {
		if (!isRecord(anchor) || !Object.hasOwn(anchor, 'assume') || anchor.kind !== 'invariant' || !isUuidV7(anchor.predicate)) continue
		references.push(...storedPredicateReferences(anchor.assume, `/anchors/${index}/assume`, anchor.predicate))
	}
	return references
}

/** 已經通過 {@link validateAnchorsField} 的內容裡的錨點；沒有寫或不合法時是空的。 */
export function anchorsOf(holder: Readonly<Record<string, unknown>>): readonly Anchor[] {
	if (!Array.isArray(holder.anchors) || validateAnchorsField(holder).length > 0) return []
	return holder.anchors as readonly Anchor[]
}

// ---- 兩層解析 ----

/** 解析時看到的 Lifecycle：不存在時是 `undefined`（讀不懂的檔案也算，D110）。`data` 是存放的元素格式。 */
export type AnchorLifecycle = Readonly<{ deleted: boolean; data: JsonObject }> | undefined

export type AnchorFinding = Diagnostic & Readonly<{ level: ValidationLevel }>

/** 元素在一個存在的 Lifecycle 裡解析不到時的問題（不存在的事件、狀態，或 condition 錨定的事件不是條件事件）。 */
function targetProblem(anchor: LifecycleAnchor, data: JsonObject): Readonly<{ code: string; field: AnchorTargetType | 'member'; message: string; brief: string }> | undefined {
	const model = lifecycleModelOf(data)
	if (typeof anchor.event === 'string') {
		const event = model?.publicEvents.get(anchor.event)
		if (!model || !event) {
			const isInner = model !== undefined && model.keyOf(anchor.event) !== undefined
			return { code: 'anchor.event_missing', field: 'event', brief: `has no public event ${anchor.event}`, message: !model
				? `The event ${anchor.event} cannot be resolved: the content of the Lifecycle ${anchor.lifecycleId} is not valid (validate reports it) (D110).`
				: `${isInner ? `${model.keyOf(anchor.event)} (${anchor.event})` : anchor.event} is not a public event of the Lifecycle ${anchor.lifecycleId}${isInner ? '; it belongs to a member or is not an event, and only the root\'s public events can be anchored' : ''} (11 §7.3, D110).` }
		}
		if (anchor.kind === 'condition' && event.condition !== true)
			return { code: 'anchor.not_condition_event', field: 'event', brief: `${event.key} is not a condition event`, message: `A condition anchor targets a condition event, but ${event.key} (${anchor.event}) of the Lifecycle ${anchor.lifecycleId} is not marked as one (condition on the event); mark it, or use another kind of anchor (11 §7.3, D232).` }
		return undefined
	}
	const ref = { state: anchor.state!, ...(anchor.member ? { member: anchor.member } : {}) }
	if (!model) return { code: 'anchor.state_missing', field: 'state', brief: `has no state ${stateAnchorKey(ref)}`, message: `The state ${stateAnchorKey(ref)} cannot be resolved: the content of the Lifecycle ${anchor.lifecycleId} is not valid (validate reports it) (D110).` }
	const resolved = model.resolveState(ref)
	if (resolved.ok) return undefined
	const shown = model.displayState(ref)
	return { code: 'anchor.state_missing', field: resolved.missing === 'member' && anchor.member !== undefined ? 'member' : 'state', brief: `has no state ${shown}`, message: `${shown} is not a state of the Lifecycle ${anchor.lifecycleId}: ${resolved.reason} (11 §7.3, D110).` }
}

export type AnchorResolveOptions = Readonly<{
	/** Rule 內容裡 `anchors` 的位置（預設 `/anchors`）。 */
	at?: string
	/** Rule 實際上已軟刪除（本身或所屬的 Feature）：`error` 降成 `warning`（D257）。 */
	sourceDeleted?: boolean
}>

/** 兩層解析一組（已經通過格式檢查的）錨點，回傳 D110 的診斷（純函式；讀取和驗證共用）。 */
export function resolveAnchors(anchors: readonly Anchor[], lifecycleOf: (id: string) => AnchorLifecycle, options: AnchorResolveOptions = {}): readonly AnchorFinding[] {
	const at = options.at ?? '/anchors'
	const findings: AnchorFinding[] = []
	const add = (level: ValidationLevel, code: string, path: string, message: string) => findings.push({ level: options.sourceDeleted === true && level === 'error' ? 'warning' : level, code, path, message })
	for (const [index, anchor] of anchors.entries()) {
		if (!isLifecycleAnchor(anchor)) continue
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

/** 錨點連到的 ID 在 Workspace 裡是什麼：Predicate（`deleted` 是所在的 Rule 實際上已刪除），或其他種類（顯示用的名稱），或不存在。 */
export type AnchorPredicateTarget = Readonly<{ kind: 'predicate'; deleted: boolean; rule: string }> | Readonly<{ kind: string }> | undefined

/**
 * 錨點的 `predicate` 的兩層解析（W-03g1；11 §7.3「Predicate 不存在或不是 Predicate 是 validate 的 error」〔推得：D110、D250、D312、D324〕，21 §4）：
 * - 不存在 → `anchor.predicate_missing`（`error`：擋 merge）；
 * - 存在、但不是 Predicate（公式、名詞或別的元素） → `anchor.predicate_kind`（`error`）；
 * - Predicate 所在的 Rule 實際上已刪除 → `anchor.predicate_deleted`（`warning`，D110）。
 * Rule 本身實際上已刪除時 `error` 降成 `warning`（D257）。純函式；`targetOf` 由呼叫端從衍生索引或 Workspace 查。
 */
export function resolveAnchorPredicates(anchors: readonly Anchor[], targetOf: (id: string) => AnchorPredicateTarget, options: AnchorResolveOptions = {}): readonly AnchorFinding[] {
	const at = options.at ?? '/anchors'
	const findings: AnchorFinding[] = []
	const add = (level: ValidationLevel, code: string, path: string, message: string) => findings.push({ level: options.sourceDeleted === true && level === 'error' ? 'warning' : level, code, path, message })
	for (const [index, anchor] of anchors.entries()) {
		if (anchor.predicate === undefined) continue
		const path = jsonPointer(jsonPointer(at, index), 'predicate')
		const target = targetOf(anchor.predicate)
		if (!target) add('error', 'anchor.predicate_missing', path, `The ${anchor.kind} anchor links the Predicate ${anchor.predicate}, which does not exist (11 §7.3, D110).`)
		else if (target.kind !== 'predicate') add('error', 'anchor.predicate_kind', path, `The ${anchor.kind} anchor links ${anchor.predicate}, which is a ${target.kind}, not a Predicate (11 §7.3, D110).`)
		else if ((target as Readonly<{ deleted: boolean }>).deleted) add('warning', 'anchor.predicate_deleted', path, `The ${anchor.kind} anchor links the Predicate ${anchor.predicate} of the Rule ${(target as Readonly<{ rule: string }>).rule}, which is deleted (D110).`)
	}
	return findings
}

/** 錨點指到的 ID 在 Workspace 裡是什麼：操作（內容和是否已刪除），或其他種類，或不存在。 */
export type AnchorOperationTarget = Readonly<{ kind: 'operation'; deleted: boolean; data: JsonObject }> | Readonly<{ kind: string; deleted?: boolean; data?: never }> | undefined

/**
 * 錨在操作上的錨點的兩層解析（D463 (2)、D489 (1)；21 §2「建模擴充新增的結構性引用」、§4「問題的分級」〔共識：D472〕）：
 * - 操作不存在 → `anchor.operation_missing`；不是操作 → `anchor.operation_kind`（error：B 級，擋 merge 和 G2）；
 * - 操作已軟刪除 → `anchor.operation_deleted`（warning，D110；在交接範圍內擋 G2）；
 * - `outcome` 不是這個操作的結果 → `anchor.outcome_missing`；`condition`、`permission` 的 `outcome` 是成功的結果 → `anchor.outcome_kind`（error，D489 (1)）。
 * Rule 本身實際上已刪除時 error 降成 warning（D257）。純函式；`operationOf` 由呼叫端從衍生索引或 Workspace 查。
 */
export function resolveOperationAnchors(anchors: readonly Anchor[], operationOf: (id: string) => AnchorOperationTarget, options: AnchorResolveOptions = {}): readonly AnchorFinding[] {
	const at = options.at ?? '/anchors'
	const findings: AnchorFinding[] = []
	const add = (level: ValidationLevel, code: string, path: string, message: string) => findings.push({ level: options.sourceDeleted === true && level === 'error' ? 'warning' : level, code, path, message })
	for (const [index, anchor] of anchors.entries()) {
		if (!isOperationAnchor(anchor)) continue
		const itemAt = jsonPointer(at, index)
		const target = operationOf(anchor.operationId)
		if (!target) {
			add('error', 'anchor.operation_missing', jsonPointer(itemAt, 'operationId'), `The anchor names the operation ${anchor.operationId}, which does not exist (D110, D463).`)
			continue
		}
		if (target.kind !== 'operation' || !target.data) {
			add('error', 'anchor.operation_kind', jsonPointer(itemAt, 'operationId'), `The anchor names ${anchor.operationId}, which is a ${target.kind}, not an operation (D110, D463).`)
			continue
		}
		const outcome = anchor.outcome === undefined ? undefined : operationOutcomes(target.data).find(item => item.id === anchor.outcome)
		const key = typeof target.data.key === 'string' ? target.data.key : anchor.operationId
		const outcomeProblem = anchor.outcome === undefined
			? undefined
			: !outcome
				? { code: 'anchor.outcome_missing', message: `${anchor.outcome} is not an outcome of the operation ${key} (${anchor.operationId}); name one of its outcomes (11 §7.3, D489).` }
				: (anchor.kind === 'condition' || anchor.kind === 'permission') && outcome.kind !== 'failure'
						? { code: 'anchor.outcome_kind', message: `A ${anchor.kind} anchor names the failure outcome returned when the Rule does not pass, but ${outcome.key} of ${key} is a ${outcome.kind} outcome (11 §7.3, D489).` }
						: undefined
		if (target.deleted) add('warning', 'anchor.operation_deleted', jsonPointer(itemAt, 'operationId'), `The anchor names the operation ${key} (${anchor.operationId}), which is deleted${outcomeProblem ? ` (and ${outcomeProblem.message.charAt(0).toLowerCase()}${outcomeProblem.message.slice(1, -1)})` : ''} (D110).`)
		else if (outcomeProblem) add('error', outcomeProblem.code, jsonPointer(itemAt, 'outcome'), outcomeProblem.message)
	}
	return findings
}

// ---- 衍生索引 ----

/** 一個錨點和持有它的 Rule（{@link anchoredNodes}）。 */
export type AnchoredNode = Readonly<{
	nodeId: string
	nodeKind: 'rule'
	file: string
	/** 錨點在 Rule 檔案裡的位置（`/anchors/0`）。 */
	path: string
	/** Rule 實際上已軟刪除（自己的刪除標記，或所屬的 Feature 已軟刪除，11 §2〔推得：D58、D321〕）。 */
	deleted: boolean
	anchor: LifecycleAnchor
}>

const anchoredCache = new WeakMap<DerivedIndex, ReadonlyMap<string, readonly AnchoredNode[]>>()

/**
 * 衍生索引裡所有的錨點，依 Lifecycle ID 分組（包括已軟刪除的 Rule，標 `deleted`；格式不合法的錨點不列）。每份索引算一次。
 * 依檔案、位置排序。
 */
export function anchoredNodes(index: DerivedIndex): ReadonlyMap<string, readonly AnchoredNode[]> {
	let found = anchoredCache.get(index)
	if (found) return found
	const map = new Map<string, AnchoredNode[]>()
	for (const resource of index.resources) {
		if (resource.kind !== 'rule' || !isUuidV7(resource.id)) continue
		const deleted = resourceDeleted(index, resource)
		for (const [position, anchor] of anchorsOf(resource.data).entries()) {
			if (!isLifecycleAnchor(anchor)) continue
			const entry: AnchoredNode = { nodeId: resource.id, nodeKind: 'rule', file: resource.file, path: `/anchors/${position}`, deleted, anchor }
			const list = map.get(anchor.lifecycleId)
			if (list) list.push(entry)
			else map.set(anchor.lifecycleId, [entry])
		}
	}
	anchoredCache.set(index, found = map)
	return found
}

/** 資源實際上已軟刪除（衍生索引的節點狀態：Rule 包括所屬的 Feature 已軟刪除，11 §2〔推得：D58、D321〕）。 */
export function resourceDeleted(index: DerivedIndex, resource: IndexedResource): boolean {
	return resource.deleted || index.resolve(resource.id).some(node => node.file === resource.file && node.deleted)
}

/** 錨定在一個 Lifecycle 上的 Rule（包括已軟刪除的）。 */
export function anchorsOnLifecycle(index: DerivedIndex, lifecycleId: string): readonly AnchoredNode[] {
	return anchoredNodes(index).get(lifecycleId) ?? []
}

/**
 * 錨點在追溯矩陣的 Lifecycle 欄有沒有衍生路徑的標示（11 §6，D264 修訂 D242、D248）：`event` 錨點的 permission、invariant，和 `state`
 * 錨點的 invariant。invariant 照 D279 的三個條件算「衍生路徑的證據」（驗證依據），permission 只顯示「事件可達」、不算覆蓋；
 * condition、data 錨點沒有這種標示。判斷在 `coverage.ts`（P1-15）。
 */
export function isDerivableAnchor(anchor: LifecycleAnchor): boolean {
	return typeof anchor.event === 'string' ? anchor.kind === 'permission' || anchor.kind === 'invariant' : anchor.kind === 'invariant'
}

export type LifecycleAnchorEntry = Readonly<{ nodeId: string; nodeKind: 'rule'; kind: AnchorKind }>

/**
 * 一個 Lifecycle 的錨點對照（18 §2.1 的 `anchors: { [event|state]: ruleRef[] }`、24 §1 讀取工具的「錨點對照」）：每個事件、狀態錨定的
 * Rule 和種類。key 是元素 ID：事件是事件 ID，狀態是 {@link stateAnchorKey}（member 路徑和狀態 ID）；改 `key` 不改變對照（D323）。只列
 * 沒有軟刪除的 Rule（讀取、交接預設排除已刪除的節點）；key 依字典序，每個 key 底下依檔案、位置排列。元素解析不到的錨點照樣列出
 * （D110 的診斷另外報）。回傳的兩個物件沒有 prototype。
 */
export function lifecycleAnchorTable(index: DerivedIndex, lifecycleId: string): Readonly<{ events: Readonly<Record<string, readonly LifecycleAnchorEntry[]>>; states: Readonly<Record<string, readonly LifecycleAnchorEntry[]>> }> {
	const events = new Map<string, LifecycleAnchorEntry[]>()
	const states = new Map<string, LifecycleAnchorEntry[]>()
	for (const entry of anchorsOnLifecycle(index, lifecycleId)) {
		if (entry.deleted) continue
		const into = typeof entry.anchor.event === 'string' ? events : states
		const key = typeof entry.anchor.event === 'string' ? entry.anchor.event : stateAnchorKey({ state: entry.anchor.state!, ...(entry.anchor.member ? { member: entry.anchor.member } : {}) })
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

/** 索引裡一個 ID 是什麼（錨點的 `operationId`）：操作時帶內容；內嵌元素的 ID 也找得到種類。 */
export function indexedOperation(index: DerivedIndex, id: string): AnchorOperationTarget {
	const node = index.resolve(id)[0]
	if (!node) {
		const element = index.elements.get(id)?.[0]
		return element ? { kind: element.kind } : undefined
	}
	if (node.kind !== 'operation') return { kind: node.kind, deleted: node.deleted }
	let files = operationFileCache.get(index)
	if (!files) operationFileCache.set(index, files = new Map(index.resources.filter(item => item.kind === 'operation').map(item => [`${item.id}\u0000${item.file}`, item])))
	const resource = files.get(`${id}\u0000${node.file}`)
	return resource ? { kind: 'operation', deleted: node.deleted, data: resource.data } : { kind: node.kind, deleted: node.deleted }
}
const operationFileCache = new WeakMap<DerivedIndex, ReadonlyMap<string, IndexedResource>>()

/** 錨在一個操作上的 Rule（包括已軟刪除的，標 `deleted`）：依操作 ID 分組，每份索引算一次。依檔案、位置排序。 */
export type OperationAnchoredNode = Readonly<{ nodeId: string; file: string; path: string; deleted: boolean; anchor: OperationAnchor }>

const operationAnchoredCache = new WeakMap<DerivedIndex, ReadonlyMap<string, readonly OperationAnchoredNode[]>>()

export function operationAnchoredNodes(index: DerivedIndex): ReadonlyMap<string, readonly OperationAnchoredNode[]> {
	let found = operationAnchoredCache.get(index)
	if (found) return found
	const map = new Map<string, OperationAnchoredNode[]>()
	for (const resource of index.resources) {
		if (resource.kind !== 'rule' || !isUuidV7(resource.id)) continue
		const deleted = resourceDeleted(index, resource)
		for (const [position, anchor] of anchorsOf(resource.data).entries()) {
			if (!isOperationAnchor(anchor)) continue
			const entry: OperationAnchoredNode = { nodeId: resource.id, file: resource.file, path: `/anchors/${position}`, deleted, anchor }
			const list = map.get(anchor.operationId)
			if (list) list.push(entry)
			else map.set(anchor.operationId, [entry])
		}
	}
	operationAnchoredCache.set(index, found = map)
	return found
}

/**
 * 一條 Rule 的錨點在這份索引上的 D110 診斷（`validate` 用，`index-contributors.ts`）。格式不合法的已經在 schema 診斷裡，不重複解析。
 * Rule 實際上已軟刪除時 `error` 降成 `warning`（D257）。
 */
export function anchorFindingsIn(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	const anchors = anchorsOf(resource.data)
	if (anchors.length === 0) return []
	const sourceDeleted = resourceDeleted(index, resource)
	const findings = [...resolveAnchors(anchors, id => indexedLifecycle(index, id), { sourceDeleted }), ...resolveOperationAnchors(anchors, id => indexedOperation(index, id), { sourceDeleted })]
	return findings.map((finding) => {
		const anchor = anchors[Number(finding.path.split('/')[2])]
		const target = anchor ? anchor.lifecycleId ?? anchor.operationId : undefined
		return { ...finding, file: resource.file, node: resource.id, ...(target ? { target } : {}) }
	})
}

/**
 * 沒有軟刪除的 Lifecycle 裡，沒有 condition Rule 的條件事件（11 §7.3、§7.4，D232；D241 的建議性診斷）：標成條件事件的每個公開事件，
 * 要有至少一條沒有軟刪除的 Rule 用 `condition` 錨定它。內容不合法的 Lifecycle（只會出現在繞過服務的檔案，本身另有 schema error）不檢查。
 * 由操作觸發的事件（D463 (4)）：觸發它的操作的 `condition`、`permission` Rule 也算（`triggers` 回答觸發它的操作，和其中有沒有這種 Rule）。
 */
export function conditionEventFindings(resource: IndexedResource, index: DerivedIndex, triggers: (event: string) => Readonly<{ operations: readonly string[]; anchored: boolean }> = () => ({ operations: [], anchored: false })): readonly ValidationDiagnostic[] {
	if (resource.deleted) return []
	const model = lifecycleModelOf(resource.data)
	if (!model) return []
	const anchored = new Set<string>()
	for (const entry of anchorsOnLifecycle(index, resource.id)) {
		if (!entry.deleted && entry.anchor.kind === 'condition' && typeof entry.anchor.event === 'string') anchored.add(entry.anchor.event)
	}
	const found: ValidationDiagnostic[] = []
	for (const [event, element] of [...model.publicEvents].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
		if (element.condition !== true || anchored.has(event)) continue
		const triggered = triggers(event)
		if (triggered.anchored) continue
		found.push({
			level: 'advisory',
			// 未完成（D276）。
			kind: 'unfinished',
			code: 'lifecycle.condition_event_unanchored',
			path: jsonPointer(publicEventPointer(model, event), 'condition'),
			file: resource.file,
			node: resource.id,
			message: triggered.operations.length > 0
				? `The condition event ${element.key} is triggered by the operation${triggered.operations.length === 1 ? '' : 's'} ${triggered.operations.join(', ')}, and no condition or permission Rule is anchored on ${triggered.operations.length === 1 ? 'it' : 'them'}: anchor one on the operation with { operationId, kind: "condition" } (11 §7.3, D232, D463).`
				: `The condition event ${element.key} has no condition Rule: anchor a Rule to it with { lifecycleId: "${resource.id}", event: "${element.key}", kind: "condition" } (11 §7.3, D232).`,
		})
	}
	return found
}
