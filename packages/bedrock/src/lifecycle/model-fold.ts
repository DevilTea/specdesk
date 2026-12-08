import type { LifecycleAnalysisIncomplete, LifecycleAnalysisOptions } from './model-analysis'
import type { ValidLifecycleDefinition } from './model-definition'
import { analysisLimitsOf, memberStateReader, reachableGraph } from './model-analysis'
import { getVerifiedModel } from './model-definition'

export interface LifecycleFoldSpec {
	/** 投影到的 FSM member：從根往下的 member key 路徑。根是 FSM 時不寫（或寫空的路徑）。 */
	readonly member?: readonly string[]
	/**
	 * 細狀態 → 粗狀態，兩邊都是那台 FSM 宣告的狀態；沒有列出的狀態就是自己。只套用一次：粗狀態不能再被併進別的狀態
	 * （寫成自己除外），要先整理成平坦的對應。
	 */
	readonly merge?: Readonly<Record<string, string>>
}

export interface LifecycleFoldEdge {
	readonly source: string
	readonly target: string
	/** 這一對粗狀態之間的根事件，照名稱排序。 */
	readonly events: readonly string[]
}

export interface LifecycleFoldNondeterminism {
	readonly source: string
	readonly event: string
	/** 同一個粗狀態、同一個事件走到的不同粗狀態（照名稱排序，至少兩個；留在原來的粗狀態也算一個）。 */
	readonly targets: readonly string[]
}

export type LifecycleFoldView
	= | {
		readonly status: 'complete'
		/** 初始快照的粗狀態。 */
		readonly initial: string
		/** 可達快照的粗狀態，去掉重複，照第一次出現的可達快照的順序。 */
		readonly states: readonly string[]
		/** 可達 final 快照的粗狀態，去掉重複，照可達快照的順序。 */
		readonly finals: readonly string[]
		/** 每一對有轉換的粗狀態一條邊（包括自我迴圈），照第一次出現的轉換的順序。 */
		readonly edges: readonly LifecycleFoldEdge[]
		readonly nondeterministic: readonly LifecycleFoldNondeterminism[]
	}
	| LifecycleAnalysisIncomplete

function sorted(values: Iterable<string>): readonly string[] {
	return Object.freeze([...values].sort())
}

/**
 * 折疊：把根的可達圖投影到一台 FSM member，再依 `merge` 把細狀態換成粗狀態。非決定性是同一個粗狀態、同一個根事件，在可達的
 * 轉換上走到不只一個粗狀態。
 */
export function foldLifecycle(definition: ValidLifecycleDefinition, spec: LifecycleFoldSpec, options: LifecycleAnalysisOptions = {}): LifecycleFoldView {
	const v = getVerifiedModel(definition)
	const reader = memberStateReader(v.model, spec.member ?? [], 'member')
	const merge = spec.merge === undefined ? {} : spec.merge
	if (typeof merge !== 'object' || merge === null || Array.isArray(merge))
		throw new TypeError('Expected merge to map fine states to coarse states.')
	for (const [fine, coarse] of Object.entries(merge)) {
		if (typeof coarse !== 'string')
			throw new TypeError(`Expected the coarse state of ${JSON.stringify(fine)} to be a string.`)
		if (!reader.states.has(fine) || !reader.states.has(coarse))
			throw new RangeError(`Fold merge names a state the member does not declare: ${JSON.stringify(fine)} → ${JSON.stringify(coarse)}.`)
		if (Object.hasOwn(merge, coarse) && merge[coarse] !== coarse)
			throw new RangeError(`Fold merge is not flat: ${JSON.stringify(coarse)} is itself merged.`)
	}
	const graph = reachableGraph(definition, analysisLimitsOf(options))
	if (graph.status === 'incomplete')
		return graph
	const coarseOf = (state: string) => Object.hasOwn(merge, state) ? merge[state]! : state
	const coarse = graph.states.map(entry => coarseOf(reader.read(entry.snapshot)))
	const edges = new Map<string, { source: string, target: string, events: Set<string> }>()
	const outcomes = new Map<string, { source: string, event: string, targets: Set<string> }>()
	for (const edge of graph.edges) {
		const source = coarse[edge.source]!
		const target = coarse[edge.target]!
		const pair = JSON.stringify([source, target])
		let found = edges.get(pair)
		if (!found) {
			found = { source, target, events: new Set() }
			edges.set(pair, found)
		}
		found.events.add(edge.event)
		const outcome = JSON.stringify([source, edge.event])
		let targets = outcomes.get(outcome)
		if (!targets) {
			targets = { source, event: edge.event, targets: new Set() }
			outcomes.set(outcome, targets)
		}
		targets.targets.add(target)
	}
	return Object.freeze({
		status: 'complete',
		initial: coarseOf(reader.read(v.initial)),
		states: Object.freeze([...new Set(coarse)]),
		finals: Object.freeze([...new Set(coarse.filter((_, index) => graph.states[index]!.final))]),
		edges: Object.freeze([...edges.values()].map(edge => Object.freeze({ source: edge.source, target: edge.target, events: sorted(edge.events) }))),
		nondeterministic: Object.freeze([...outcomes.values()].filter(item => item.targets.size > 1)
			.map(item => Object.freeze({ source: item.source, event: item.event, targets: sorted(item.targets) }))),
	})
}
