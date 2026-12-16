import { isRecord, type JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import { eventPathOf, replayStatePath } from './event-path'
import { firstExampleRowSteps } from './gherkin'
import type { LifecycleFsmElement } from './lifecycle-elements'
import { lifecycleModelOf, type LifecycleModel, type LifecycleStateRef } from './lifecycle-model'
import type { SemanticSource } from './nodes'
import { readSemanticNodeById, type ScenarioStepsText } from './reads'
import { FEATURE_MAIN_SCENARIO_FIELD, LIFECYCLE_RESOURCE_KIND, RULE_PARENT_FIELD } from './schema'

/**
 * Feature 在閱讀模式的畫面要的資料（11 §6「節點檢視的分層和兩種模式」〔共識：D435、D436〕〔推得：D439〕）：
 * - `stories`：`motivates` 這個 Feature、沒有刪除的 Story，依 ID；畫面用 actor、goal、value 組成句子（D439 (2)）。
 * - `main`：主情境。`mainScenario` 寫的 Scenario 可以用（存在、沒有刪除、示範這個 Feature 或它的 Rule）時用它（`chosen: 'field'`）；
 *   否則是後備（D439 (5)）：示範這個 Feature 或它的 Rule、沒有刪除的 Scenario 依 ID 排，第一個 `eventPath` 重放走完而且最後的快照是
 *   final 的；沒有時用 ID 最小的那一個；都沒有時沒有這個欄位（畫面寫「還沒有情境」）。帶它的步驟（顯示字串）和狀態圖上的路徑。
 * - `scenarios`：其他示範這個 Feature 或它的 Rule、沒有刪除的 Scenario，依 ID，各一行。
 *
 * Rule 照 rank 排的清單沿用節點檢視的 `rules`。只讀、不改任何東西；Lifecycle 讀不懂或不存在時路徑是 `unresolved`。
 */
export type FeatureReadingView = Readonly<{
	stories: readonly ReadingStory[]
	main?: ReadingMainScenario
	scenarios: readonly Readonly<{ id: string; title: string }>[]
}>

export type ReadingStory = Readonly<{ id: string; title: string; actor: string; goal: string; value: string }>

export type ReadingMainScenario = Readonly<{
	id: string
	title: string
	/** `field`：作者寫的 `mainScenario`；`fallback`：後備（D439 (5)）。 */
	chosen: 'field' | 'fallback'
	steps?: ScenarioStepsText
	path?: ScenarioPathView
}>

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
const list = (value: unknown): readonly string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
const byId = <T extends Readonly<{ id: string }>>(left: T, right: T) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0

export async function featureReading(source: SemanticSource, featureId: string, feature: JsonObject): Promise<FeatureReadingView> {
	const stories = (await source.collection('story').list())
		.filter(story => list(story.data.motivates).includes(featureId))
		.map(story => ({ id: story.id, title: text(story.data.title), actor: text(story.data.actor), goal: text(story.data.goal), value: text(story.data.value) }))
		.sort(byId)
	const rules = new Set((await source.collection('rule').list({ includeDeleted: true })).filter(rule => rule.data[RULE_PARENT_FIELD] === featureId).map(rule => rule.id))
	const candidates = (await source.collection('scenario').list())
		.filter(scenario => list(scenario.data.demonstrates).some(target => target === featureId || rules.has(target)))
		.sort(byId)
	const pathOf = scenarioPathReader(source)

	const field = text(feature[FEATURE_MAIN_SCENARIO_FIELD])
	let main: Readonly<{ id: string; data: JsonObject; chosen: 'field' | 'fallback'; path?: ScenarioPathView }> | undefined
	const named = field === '' ? undefined : candidates.find(scenario => scenario.id === field)
	if (named) main = { id: named.id, data: named.data, chosen: 'field', path: await pathOf(named.data) }
	else {
		for (const scenario of candidates) {
			const path = await pathOf(scenario.data)
			if (path?.status === 'walked' && path.final === true) {
				main = { id: scenario.id, data: scenario.data, chosen: 'fallback', path }
				break
			}
		}
		const first = candidates[0]
		if (!main && first) main = { id: first.id, data: first.data, chosen: 'fallback', path: await pathOf(first.data) }
	}
	// 步驟有例子表時填第一列的值（D435 (5)、D439 (7)），沒有時是原本的步驟。
	const steps = main && ((await firstExampleRowSteps(source, { id: main.id, data: main.data }))?.steps ?? (await readSemanticNodeById(source, main.id)).view?.node.stepsText)
	return {
		stories,
		...(main
			? { main: { id: main.id, title: text(main.data.title), chosen: main.chosen, ...(steps ? { steps } : {}), ...(main.path ? { path: main.path } : {}) } }
			: {}),
		scenarios: candidates.filter(scenario => scenario.id !== main?.id).map(scenario => ({ id: scenario.id, title: text(scenario.data.title) })),
	}
}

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
