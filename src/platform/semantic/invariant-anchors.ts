import { anchorsOf, isLifecycleAnchor, isOperationAnchor, stateAnchorKey } from './anchors'
import type { ExampleLifecycleLookup } from './examples-columns'
import type { ExpressionWorld } from './expression-world'
import type { LifecycleModel } from './lifecycle-model'

/**
 * 連到 Predicate 的 invariant 錨點（W-03g1；11 §6「invariant 錨點連到 Predicate 時」〔共識：D312、D327、D355〕，§7.3〔推得：D110、D250、D312、D324〕）。
 * 例子表的一致性檢查（`examples-check.ts`）和覆蓋（`coverage.ts`）從這裡找「例子表都成立」的範圍：
 *
 * - **算進來的錨點**：沒有實際上已刪除的 Rule 上、`kind: 'invariant'`、寫了 `predicate` 的錨點；Lifecycle 存在、沒有軟刪除、內容合法，而且錨定的事件或狀態解析得到；
 *   `predicate` 是一個 Predicate，而且所在的 Rule 沒有實際上已刪除（已刪除時 validate 只警告，但錨點不算驗證依據、也不檢查，11 §6〔共識：D384〕）。Lifecycle
 *   已軟刪除時不算驗證依據、也不檢查（11 §6〔推得：D264、D257〕）；引用解析不到的由 validate 報 error（D110），這裡不檢查。
 * - **落在錨定處**（D355）：列經過的每個快照都算。有 `eventPath` 的列，重放經過的每個狀態都算，事件錨點看路徑上有沒有那個事件；用狀態欄的列落在它寫的狀態
 *   （同一個 member 路徑）。{@link InvariantAnchorIndex.onLifecycle} 依 Lifecycle 查，狀態錨點另外依（member 路徑、狀態）查（{@link InvariantAnchorIndex.atState}）。
 * - **依 `demonstrates` 進來**（D327）：Scenario `demonstrates` 錨點所在的 Rule，而且在錨定處沒有位置（沒有那份 Lifecycle 的 `eventPath`；狀態錨點沒有同一個 member
 *   路徑的狀態欄〔推得：D327、D354〕；事件錨點只看 `eventPath`，狀態欄說明不了事件史〔共識：D385〕）的列，{@link InvariantAnchorIndex.ofRule}。
 *
 * - **錨在操作上的 invariant**（D463；11 §6〔推得：D327、D355、D463、D464、D489 (1)、D455 (3)〕）：錨點的 `outcome` 是這個操作的結果、Predicate 現存、操作存在而且沒有
 *   軟刪除時算進來（{@link InvariantAnchorIndex.onOperation}，型別是 {@link OperationInvariantAnchor}）。落在錨定處的列是 `when` 是這個操作、而且模型算出的結果等於錨點的
 *   `outcome` 的列（`examples-check.ts`）；求不出結果的列依位置排除。它們沒有 `demonstrates` 進來的列：沒有受測的操作就沒有操作後的值。和 Lifecycle 的錨點分開列，
 *   `all`、`ofRule` 只有 Lifecycle 的錨點（`operations` 是全部錨在操作上的）。
 *
 * 每份 Workspace（`ExpressionWorld`）建一次，查詢不掃全部的 Rule。
 */

/** 一筆連到 Predicate 的 invariant 錨點。`index` 是它在 Rule 的 `anchors` 裡的位置，`key` 是 `<Rule ID>/<位置>`。 */
export type InvariantAnchor = Readonly<{
	key: string
	rule: string
	index: number
	lifecycleId: string
	event?: string
	state?: string
	member?: readonly string[]
	predicate: string
	/** 錨定處的顯示（事件的 `key`，或 `outer.inner=state` 的狀態路徑）。 */
	display: string
	/** 那份 Lifecycle 的模型（狀態錨點比對重放經過的快照時用）。 */
	model: LifecycleModel
}>

/** 一筆錨在操作上、連到 Predicate 的 invariant 錨點（D463）：`outcome` 是錨定的結果，`display` 是「操作的哪個結果」。 */
export type OperationInvariantAnchor = Readonly<{
	key: string
	rule: string
	index: number
	operationId: string
	outcome: string
	predicate: string
	display: string
}>

export type InvariantAnchorIndex = Readonly<{
	onLifecycle: (lifecycleId: string) => readonly InvariantAnchor[]
	atState: (lifecycleId: string, member: readonly string[] | undefined, state: string) => readonly InvariantAnchor[]
	ofRule: (ruleId: string) => readonly InvariantAnchor[]
	all: () => readonly InvariantAnchor[]
	/** 錨在這個操作上的 invariant（D463、D464）。 */
	onOperation: (operationId: string) => readonly OperationInvariantAnchor[]
	/** 全部錨在操作上的 invariant。 */
	operations: () => readonly OperationInvariantAnchor[]
}>

const memberKey = (member: readonly string[] | undefined) => member?.join('.') ?? ''

/** 一份 Workspace 的 {@link InvariantAnchorIndex}（純函式；呼叫端依衍生索引快取）。 */
export function invariantAnchorIndex(world: ExpressionWorld, lifecycles: ExampleLifecycleLookup): InvariantAnchorIndex {
	const onLifecycle = new Map<string, InvariantAnchor[]>()
	const atState = new Map<string, InvariantAnchor[]>()
	const ofRule = new Map<string, InvariantAnchor[]>()
	const all: InvariantAnchor[] = []
	const onOperation = new Map<string, OperationInvariantAnchor[]>()
	const operations: OperationInvariantAnchor[] = []
	const push = <K>(map: Map<K, InvariantAnchor[]>, key: K, anchor: InvariantAnchor) => {
		const list = map.get(key)
		if (list) list.push(anchor)
		else map.set(key, [anchor])
	}
	for (const rule of world.rules()) {
		if (world.ruleDeleted(rule.id)) continue
		for (const [index, anchor] of anchorsOf(rule.data).entries()) {
			// 錨在操作上的 invariant（D463、D464，見檔頭）。
			if (isOperationAnchor(anchor)) {
				if (anchor.kind !== 'invariant' || anchor.predicate === undefined || anchor.outcome === undefined || world.definition(anchor.predicate)?.kind !== 'predicate' || world.definition(anchor.predicate)!.deleted) continue
				const operation = world.operation(anchor.operationId)
				const outcome = operation?.outcomes.find(item => item.id === anchor.outcome)
				if (!operation || operation.deleted || !outcome) continue
				const key = typeof operation.data.key === 'string' ? operation.data.key : operation.id
				const entry: OperationInvariantAnchor = { key: `${rule.id}/${index}`, rule: rule.id, index, operationId: operation.id, outcome: outcome.id, predicate: anchor.predicate, display: `the outcome ${outcome.key} of the operation ${key}` }
				operations.push(entry)
				const list = onOperation.get(operation.id)
				if (list) list.push(entry)
				else onOperation.set(operation.id, [entry])
				continue
			}
			if (!isLifecycleAnchor(anchor) || anchor.kind !== 'invariant' || anchor.predicate === undefined || world.definition(anchor.predicate)?.kind !== 'predicate' || world.definition(anchor.predicate)!.deleted) continue
			const lifecycle = lifecycles(anchor.lifecycleId)
			const model = lifecycle?.model
			if (!lifecycle || lifecycle.deleted || !model) continue
			let display: string
			if (typeof anchor.event === 'string') {
				if (!model.publicEvents.has(anchor.event)) continue
				display = `event ${model.eventKey(anchor.event)}`
			}
			else {
				const ref = { state: anchor.state!, ...(anchor.member ? { member: anchor.member } : {}) }
				if (!model.resolveState(ref).ok) continue
				display = `state ${model.displayState(ref)}`
			}
			const entry: InvariantAnchor = {
				key: `${rule.id}/${index}`,
				rule: rule.id,
				index,
				lifecycleId: anchor.lifecycleId,
				...(typeof anchor.event === 'string' ? { event: anchor.event } : { state: anchor.state!, ...(anchor.member ? { member: anchor.member } : {}) }),
				predicate: anchor.predicate,
				display,
				model,
			}
			all.push(entry)
			push(onLifecycle, anchor.lifecycleId, entry)
			push(ofRule, rule.id, entry)
			if (entry.state !== undefined) push(atState, `${anchor.lifecycleId}\0${memberKey(entry.member)}\0${entry.state}`, entry)
		}
	}
	return {
		onLifecycle: id => onLifecycle.get(id) ?? [],
		atState: (id, member, state) => atState.get(`${id}\0${memberKey(member)}\0${state}`) ?? [],
		ofRule: id => ofRule.get(id) ?? [],
		all: () => all,
		onOperation: id => onOperation.get(id) ?? [],
		operations: () => operations,
	}
}

/** 狀態錨點的識別（顯示和比對用；和 `anchors.ts` 的 {@link stateAnchorKey} 相同）。 */
export function invariantAnchorTarget(anchor: InvariantAnchor): string {
	return anchor.event ?? stateAnchorKey({ state: anchor.state!, ...(anchor.member ? { member: anchor.member } : {}) })
}
