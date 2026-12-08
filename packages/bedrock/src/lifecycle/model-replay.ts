import type { LifecycleAnalysisIncomplete, LifecycleAnalysisOptions } from './model-analysis'
import type { ValidLifecycleDefinition } from './model-definition'
import type { LifecycleSnapshot } from './model-engine'
import { analysisLimitsOf, incompleteOf, ReachableAnalysisLimit, reevaluateEdge } from './model-analysis'
import { EngineBudget } from './model-budget'
import { getVerifiedModel } from './model-definition'

export type LifecycleReplay
	= | {
		/** 每個事件都走得通；`snapshot` 是走到的快照（沒有事件時是初始快照）。 */
		readonly status: 'walked'
		readonly snapshot: LifecycleSnapshot
	}
	| {
		/** 第 `step` 個事件（從 0 開始）在 `snapshot` 不能發生；`enabled` 是那裡可以發生的根事件，照名稱的順序。 */
		readonly status: 'blocked'
		readonly step: number
		readonly event: string
		readonly snapshot: LifecycleSnapshot
		readonly enabled: readonly string[]
	}
	| LifecycleAnalysisIncomplete & {
		/** 預算在第 `step` 個事件（從 0 開始）用完；它之前的事件都走得通。 */
		readonly step: number
	}

/**
 * 從初始快照依序送出根事件，回報走到的快照或第一個走不通的位置。不是根事件的名稱和當時不能發生的事件一樣算走不通。
 * 每一步扣共用的預算：在已驗證的索引裡找快照，再用模型量到的 macrostep 上限求值那條邊；`maxTransitions` 是步數的上限，
 * 不用 `maxSnapshots`。
 */
export function replayLifecycleEvents(definition: ValidLifecycleDefinition, events: readonly string[], options: LifecycleAnalysisOptions = {}): LifecycleReplay {
	const v = getVerifiedModel(definition)
	if (!Array.isArray(events) || events.some(event => typeof event !== 'string'))
		throw new TypeError('Expected events to be an array of strings.')
	const limits = analysisLimitsOf(options)
	const budget = new EngineBudget(limits.maxWork, v.limits.maxDepth)
	let snapshot = v.initial
	let step = 0
	try {
		for (; step < events.length; step++) {
			const event = events[step]!
			budget.consume()
			// 快照都是已驗證的轉換走到的，一定在索引裡。
			const entry = v.reachable.lookup(snapshot, budget)!
			if (!entry.enabled.includes(event))
				return Object.freeze({ status: 'blocked', step, event, snapshot: entry.snapshot, enabled: entry.enabled })
			if (step >= limits.maxTransitions)
				throw new ReachableAnalysisLimit('transitions')
			snapshot = reevaluateEdge(v, entry.snapshot, event, budget).transition.target
		}
		return Object.freeze({ status: 'walked', snapshot })
	}
	catch (error) {
		return Object.freeze({ ...incompleteOf(error), step })
	}
}
