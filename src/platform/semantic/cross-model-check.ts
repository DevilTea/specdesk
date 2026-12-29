import { getLifecycleReachableProjections } from 'bedrock/lifecycle'

import { activeLifecycleLimits, LIFECYCLE_WORK_LIMIT_VARIABLE } from './check-limits'
import type { DecisionTableAnalysisView, Existence, ResolvedColumn } from './decision-table-check'
import type { StoredDecisionTable } from './decision-table'
import type { StoredBox, StoredRegion } from './decision-table-compile'
import { defineLifecycleModel } from './lifecycle-check'
import { LIFECYCLE_STATE_KEY_SEPARATOR } from './lifecycle'
import { lifecycleCompiledName, lifecycleElementIdOfName } from './lifecycle-elements'
import type { LifecycleModel } from './lifecycle-model'

/**
 * 跨模型的 guard 檢查（P1-33；11 §7.4、§8〔共識：D263、D282〕，種類照 D276）：條件引用 Lifecycle 的決策表，把「可達快照到不了的狀態組合」
 * 當成額外排除的區域，交給同一個決策表分析（`analyzeDecisionTable` 的 `exclude`）再算一次。
 *
 * - **缺口**只回報可達的組合：排除的區域是每一份 Lifecycle「宣告的狀態組合扣掉可達快照的投影」。同一份 Lifecycle 的幾個 member 一起投影
 *   （它們的關聯算進去）；兩份不同的 Lifecycle 各自排除，等於各自可達狀態的直積，不推論兩者的關聯（D282：可能多報，不會漏報）。
 *   已軟刪除的 Lifecycle 不排除，表上宣告的狀態全部算〔共識：D579 (2)〕；只有缺口這樣，下面的 guard 照舊看可達的快照。
 * - **guard**：每個 guard 在「可達、而且它的條件事件可以發生」的快照上再評估一次。guard 是哪一份 Lifecycle 的條件事件，看持有這張表的 Rule 的
 *   condition 錨點（和 guard 抽象同一個來源，`examples-check.ts` 的 `tableIndex`）；那一份 Lifecycle 的投影只取事件可以發生的快照，表讀的
 *   其他 Lifecycle 取全部可達的快照。條件事件的 Lifecycle 不在表的欄裡時，只限定表讀的 Lifecycle 的可達組合。事件在任何可達快照上都不能
 *   發生時不評估（那是 Lifecycle 自己的診斷）。
 * - **檢查沒有完成**（11 §7.2）：Lifecycle 的可達快照列不完（超過 Lifecycle 的檢查上限，D421）、Lifecycle 本身編譯不過，或加上排除的區域之後
 *   決策表的分析超過預算時，整個跨模型檢查不做，照宣告的狀態算的結果照舊。
 *
 * 這裡只算資料（{@link CrossModelView}）；診斷在 `decision-table-check.ts` 的 `analysisFindings`。和 specdesk 概念無關的兩半（可達快照的
 * 投影、分析接受額外排除的區域）在 bedrock（D325）。不做 data-aware 的 model checking：其他欄（名詞、公式、Predicate）照舊各自獨立取值。
 */

/** 一個 guard 在可達、而且條件事件可以發生的快照上的結果。`lifecycle` 是條件事件所在、表也讀它的 Lifecycle；表沒有讀時沒有。 */
export type CrossModelGuardResult = Readonly<{
	index: number
	lifecycle?: string
	/** 這一段值域裡沒有缺口也沒有矛盾（D388 的讀法：有的時候 guard 的結果還會變）。 */
	settled: boolean
	occurs: StoredRegion
	absent: StoredRegion
}>

export type CrossModelView = Readonly<{
	status: 'complete' | 'incomplete'
	/** 表讀的 Lifecycle（ID，照欄的順序）。 */
	lifecycles: readonly string[]
	/** `incomplete` 時的原因（訊息用）。 */
	reason?: string
	/** 可達快照到不了、所以不算缺口的狀態組合（欄 ID 的寫法）；已軟刪除的 Lifecycle 的不在裡面（D579 (2)）。 */
	unreachable?: StoredRegion
	/** 宣告的狀態全部算進去時的缺口；`complete` 時分析結果的 `gap`、`gaps` 已經換成只算可達組合的。 */
	declared?: Readonly<{ gap: Existence; gaps?: StoredRegion }>
	guards?: readonly CrossModelGuardResult[]
}>

/** 一份 Lifecycle 在表裡的欄。 */
type LifecycleColumns = Readonly<{ lifecycleId: string; model: LifecycleModel; deleted: boolean; columns: readonly Readonly<{ id: string; member: readonly string[]; states: readonly string[] }>[] }>

export type CrossModelInput = Readonly<{
	table: StoredDecisionTable
	columns: readonly ResolvedColumn[]
	/** Lifecycle 欄的模型（解析器有給時）；沒有模型的 Lifecycle 欄不限定。 */
	models: ReadonlyMap<string, LifecycleModel>
	/** 每個 guard（`guards` 裡的位置）是哪些 Lifecycle 的條件事件（Rule 的 condition 錨點）。 */
	guardLifecycles: (index: number) => readonly string[]
	analysis: DecisionTableAnalysisView
	/** 加上額外排除的區域再分析一次；分析失敗時是 `undefined`。 */
	analyze: (exclude: StoredRegion) => DecisionTableAnalysisView | undefined
}>

type Unreachable = Readonly<{ status: 'complete'; region: StoredRegion; reachable: number }> | Readonly<{ status: 'incomplete'; reason: string }>

/**
 * 一份 Lifecycle 的欄上到不了的狀態組合：宣告的狀態組合扣掉可達快照的投影（`whenEnabled` 有給時只看那個事件可以發生的快照）。
 * 寫成互不相交的方塊：依欄的順序，每個可達的前綴底下，下一欄接不下去的狀態合成一個方塊，所以方塊數不超過「投影數 × 欄數」。
 */
function unreachableOf(lifecycle: LifecycleColumns, whenEnabled?: string): Unreachable {
	const { model, columns } = lifecycle
	const definition = defineLifecycleModel(model.compiled.config)
	if (!definition.valid) return { status: 'incomplete', reason: `the Lifecycle ${lifecycle.lifecycleId} does not compile within the check limits (validate reports why)` }
	const result = getLifecycleReachableProjections(definition, { members: columns.map(column => column.member.map(lifecycleCompiledName)), ...(whenEnabled === undefined ? {} : { whenEnabled: lifecycleCompiledName(whenEnabled) }) }, { analysis: activeLifecycleLimits() })
	if (result.status !== 'complete') return { status: 'incomplete', reason: `listing the reachable snapshots of the Lifecycle ${lifecycle.lifecycleId} went over the check budget (${LIFECYCLE_WORK_LIMIT_VARIABLE}=${activeLifecycleLimits().maxWork})` }
	// 投影裡的狀態是那台 FSM 的狀態名稱（編譯名稱）；key 帶 member 路徑的寫法也接受，取分隔符號後面。
	const projections: string[][] = []
	for (const projection of result.projections) {
		const states = projection.map((key) => {
			const at = key.lastIndexOf(LIFECYCLE_STATE_KEY_SEPARATOR)
			return lifecycleElementIdOfName(at < 0 ? key : key.slice(at + 1))
		})
		if (states.some((state, at) => state === undefined || !columns[at]!.states.includes(state))) return { status: 'incomplete', reason: `a reachable snapshot of the Lifecycle ${lifecycle.lifecycleId} does not map back to the states the columns read` }
		projections.push(states as string[])
	}
	const region: StoredBox[] = []
	const walk = (rows: readonly string[][], depth: number, prefix: Readonly<Record<string, string>>) => {
		const column = columns[depth]!
		const next = new Map<string, string[][]>()
		for (const row of rows) next.set(row[depth]!, [...(next.get(row[depth]!) ?? []), row])
		const missing = column.states.filter(state => !next.has(state))
		if (missing.length > 0) region.push({ ...prefix, [column.id]: missing.length === 1 ? missing[0]! : missing })
		if (depth + 1 < columns.length) for (const [state, group] of next) walk(group, depth + 1, { ...prefix, [column.id]: state })
	}
	walk(projections, 0, {})
	return { status: 'complete', region, reachable: projections.length }
}

/** 跨模型檢查的結果；`restricted` 是 `complete`、而且重新分析過時，只算可達組合的缺口（呼叫端換進分析結果）。 */
export type CrossModelResult = Readonly<{ view: CrossModelView; restricted?: Readonly<{ gap: Existence; gaps?: StoredRegion }> }>

/** 表有 Lifecycle 欄、而且解析器有給模型時才有結果。 */
export function crossModelCheck(input: CrossModelInput): CrossModelResult | undefined {
	const sources = new Map(input.table.inputs.map(column => [column.id, column.source as Readonly<{ member?: readonly string[] }>]))
	const byLifecycle = new Map<string, { lifecycleId: string; model: LifecycleModel; deleted: boolean; columns: { id: string; member: readonly string[]; states: readonly string[] }[] }>()
	for (const column of input.columns) {
		if (column.kind !== 'lifecycle' || column.type.type !== 'states') continue
		const model = input.models.get(column.target)
		if (!model) continue
		let found = byLifecycle.get(column.target)
		if (!found) byLifecycle.set(column.target, found = { lifecycleId: column.target, model, deleted: column.deleted, columns: [] })
		found.columns.push({ id: column.id, member: sources.get(column.id)?.member ?? [], states: column.type.states })
	}
	if (byLifecycle.size === 0) return undefined
	const lifecycles = [...byLifecycle.keys()]
	const incomplete = (reason: string): CrossModelResult => ({ view: { status: 'incomplete', lifecycles, reason } })

	const declared = { gap: input.analysis.gap, ...(input.analysis.gaps ? { gaps: input.analysis.gaps } : {}) }
	const guardCount = input.analysis.guards?.length ?? 0
	// 宣告的狀態全部算進去都沒有缺口時，可達的組合也沒有：沒有 guard 就不必列可達快照，Lifecycle 超過預算也不影響結果。
	if (input.analysis.gap.exists === false && guardCount === 0) return { view: { status: 'complete', lifecycles, declared } }
	if (input.analysis.status === 'incomplete') return incomplete('the decision table analysis over the declared states did not finish')

	// 每一份 Lifecycle 到不了的組合；事件可以發生的快照另外算（同一份 Lifecycle 的同一個事件只算一次）。
	const enabledBy = new Map<string, Unreachable>()
	const enabledOf = (lifecycleId: string, event: string) => {
		const key = JSON.stringify([lifecycleId, event])
		let found = enabledBy.get(key)
		if (!found) enabledBy.set(key, found = unreachableOf(byLifecycle.get(lifecycleId)!, event))
		return found
	}
	const plain = new Map<string, StoredRegion>()
	for (const lifecycle of byLifecycle.values()) {
		// 已軟刪除的 Lifecycle 不限制缺口（D579 (2)）：只有 guard 要看它的可達快照。
		if (lifecycle.deleted && guardCount === 0) continue
		const found = unreachableOf(lifecycle)
		if (found.status !== 'complete') return incomplete(found.reason)
		plain.set(lifecycle.lifecycleId, found.region)
	}
	const unreachable = lifecycles.flatMap(id => byLifecycle.get(id)!.deleted ? [] : plain.get(id)!)
	const restricted = unreachable.length === 0 ? input.analysis : input.analyze(unreachable)
	if (!restricted) return incomplete('the decision table analysis refused the unreachable combinations as excluded regions')
	if (restricted.gap.exists === 'unknown') return incomplete('the decision table analysis with the unreachable combinations excluded went over its budget')
	// 原本列得出全部缺口、排除之後只剩「有沒有」時：沒有缺口照樣是完整的結果；有缺口但列不出來，照宣告的狀態算的清單留著。
	if (input.analysis.status === 'complete' && restricted.status !== 'complete' && restricted.gap.exists === true) return incomplete('the decision table analysis with the unreachable combinations excluded went over the box budget')

	const guards: CrossModelGuardResult[] = []
	if (guardCount > 0) {
		// guard 看的是全部 Lifecycle 的可達組合，包括已軟刪除的。
		const everywhere = lifecycles.flatMap(id => plain.get(id)!)
		const reached = everywhere.length === unreachable.length ? restricted : input.analyze(everywhere)
		if (!reached || reached.status !== 'complete' || !reached.guards) return incomplete('the decision table analysis with the unreachable combinations excluded went over the box budget')
		const settledIn = (view: DecisionTableAnalysisView) => view.gaps!.length === 0 && view.contradictions!.length === 0
		for (const guard of input.analysis.guards!) {
			const stored = input.table.guards?.[guard.index]
			const own = input.guardLifecycles(guard.index).filter(id => byLifecycle.has(id) && byLifecycle.get(id)!.model.publicEvents.has(guard.event))
			if (!stored) continue
			if (own.length === 0) {
				const result = reached.guards[guard.index]!
				guards.push({ index: guard.index, settled: settledIn(reached), occurs: result.occurs, absent: result.absent })
				continue
			}
			for (const lifecycleId of own) {
				const enabled = enabledOf(lifecycleId, guard.event)
				if (enabled.status !== 'complete') return incomplete(enabled.reason)
				// 事件在任何可達快照上都不能發生：不評估。
				if (enabled.reachable === 0) continue
				const view = input.analyze([...lifecycles.flatMap(id => id === lifecycleId ? enabled.region : plain.get(id)!)])
				if (!view || view.status !== 'complete' || !view.guards) return incomplete('the decision table analysis on the snapshots where a conditional event can occur went over its budget')
				const result = view.guards[guard.index]!
				guards.push({ index: guard.index, lifecycle: lifecycleId, settled: settledIn(view), occurs: result.occurs, absent: result.absent })
			}
		}
	}
	// 原本列得出全部缺口時換成可達組合上的清單（排除之後只知道沒有缺口時是空的）；原本只有「有沒有」時照樣只有「有沒有」。
	const gaps = input.analysis.status === 'complete' ? restricted.status === 'complete' ? restricted.gaps! : [] : undefined
	return { view: { status: 'complete', lifecycles, unreachable, declared, ...(guardCount > 0 ? { guards } : {}) }, restricted: { gap: restricted.gap, ...(gaps ? { gaps } : {}) } }
}
