import { isRecord, type JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import { eventPathOf, replayStatePath } from './event-path'
import type { LifecycleFsmElement } from './lifecycle-elements'
import { lifecycleModelOf, type LifecycleModel, type LifecycleStateRef } from './lifecycle-model'
import type { SemanticSource } from './nodes'
import { LIFECYCLE_RESOURCE_KIND } from './schema'

/**
 * 閱讀畫面共用的型別和讀取器（11 §6〔共識：D435〕）：Story 的句子（D439 (2)）、Scenario 的 `eventPath` 在狀態圖上的路徑。Feature 頁的資料在
 * `feature-page.ts`（D457、D460），Scenario 和 Lifecycle 的閱讀資料在 `scenario-reading.ts`。
 */
export type ReadingStory = Readonly<{ id: string; title: string; actor: string; goal: string; value: string }>

/**
 * 一個 Scenario 的 `eventPath` 在狀態圖上的路徑（D435 (3)、(5)）。`steps[0]` 是初始狀態（沒有事件），之後每一步是發生的事件和之後的狀態；
 * 狀態是每個 member 各一個（根是 FSM 時只有一個）。`status` 和重放相同：`walked` 走完、`blocked` 走不通、`unknown` 沒有重放完、
 * `unresolved` Lifecycle 不存在或讀不懂，後三者沒有 `steps`。
 */
export type ScenarioPathView = Readonly<{
	lifecycleId: string
	lifecycleTitle: string
	status: 'walked' | 'blocked' | 'unknown' | 'unresolved'
	final?: boolean
	steps?: readonly Readonly<{ event?: ReadingEventView; states: readonly ReadingStateView[] }>[]
}>

export type ReadingEventView = Readonly<{ id: string; key: string; title?: string }>

/** `member` 是 member 路徑的顯示（根是 FSM 時沒有），`memberTitle` 是那台 FSM 的 title。 */
export type ReadingStateView = Readonly<{ id: string; key: string; title?: string; narrative?: string; final: boolean; member?: string; memberTitle?: string }>

const text = (value: unknown): string => typeof value === 'string' ? value : ''

/**
 * 讀 Scenario 在狀態圖上的路徑（`eventPath` 重放，D435 (3)、(5)）。同一個讀取器讀過的 Lifecycle 不重讀。沒有 `eventPath` 時是 `undefined`。
 */
export function scenarioPathReader(source: SemanticSource): (data: JsonObject) => Promise<ScenarioPathView | undefined> {
	const lifecycles = new Map<string, Readonly<{ title: string; model?: LifecycleModel }> | undefined>()
	const lifecycle = async (id: string) => {
		if (!lifecycles.has(id)) {
			let stored
			try {
				stored = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id)
			}
			catch (error) {
				if (!(error instanceof PersistenceError)) throw error
			}
			const subject = stored && isRecord(stored.data.subject) ? stored.data.subject : undefined
			lifecycles.set(id, stored && { title: text(subject?.title), ...(lifecycleModelOf(stored.data) ? { model: lifecycleModelOf(stored.data)! } : {}) })
		}
		return lifecycles.get(id)
	}
	return async (data: JsonObject): Promise<ScenarioPathView | undefined> => {
		const eventPath = eventPathOf(data)
		if (!eventPath) return undefined
		const found = await lifecycle(eventPath.lifecycleId)
		const base = { lifecycleId: eventPath.lifecycleId, lifecycleTitle: found?.title ?? '' }
		if (!found?.model) return { ...base, status: 'unresolved' }
		const model = found.model
		const replay = replayStatePath(model, eventPath.events)
		if (replay.status !== 'walked') return { ...base, status: replay.status }
		return {
			...base,
			status: 'walked',
			final: replay.final,
			steps: replay.snapshots.map((states, index) => ({
				...(index === 0 ? {} : { event: eventView(model, eventPath.events[index - 1]!) }),
				states: states.map(ref => stateView(model, ref)),
			})),
		}
	}
}

export function eventView(model: LifecycleModel, id: string): ReadingEventView {
	const event = model.publicEvents.get(id)
	return { id, key: event?.key ?? id, ...(event?.title === undefined ? {} : { title: event.title }) }
}

export function stateView(model: LifecycleModel, ref: LifecycleStateRef): ReadingStateView {
	const resolved = model.resolveState(ref)
	const machine = resolved.ok ? model.doc.machines[resolved.machine] as LifecycleFsmElement | undefined : undefined
	const state = machine?.kind === 'fsm' ? machine.states[ref.state] : undefined
	return {
		id: ref.state,
		key: state?.key ?? ref.state,
		...(state?.title === undefined ? {} : { title: state.title }),
		...(state?.narrative === undefined ? {} : { narrative: state.narrative }),
		final: state?.final === true,
		...(ref.member === undefined || ref.member.length === 0 ? {} : { member: model.displayMember(ref.member), ...(machine?.title === undefined ? {} : { memberTitle: machine.title }) }),
	}
}
