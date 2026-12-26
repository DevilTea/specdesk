import type { JsonObject } from '../../domain/validation'
import { eventPathOf } from './event-path'
import { scenarioPathReader, type ScenarioPathView } from './feature-reading'
import { firstExampleRowSteps } from './gherkin'
import type { MemberDiagram } from './lifecycle-lint'
import type { SemanticSource } from './nodes'
import { readSemanticNodeById, type ScenarioStepsText } from './reads'

/**
 * Scenario 在閱讀模式的畫面要的資料（11 §6「節點檢視的分層和兩種模式」〔共識：D435 (5)〕）：
 * - `firstRow`：第一列例子填好值的步驟（`{{value:<欄>}}` 換成那一列的值，寫法和 Gherkin 匯出那一列相同，D439 (7)），和每個佔位的值（`values`，
 *   以欄 ID 為 key）。沒有例子表或填不出來時沒有。
 * - `path`：`eventPath` 在狀態圖上的路徑；`diagrams`：那份 Lifecycle 每個 member 的狀態圖（key 檢視），畫面把路徑上色、事件編號。
 *
 * 只讀、不改任何東西。`stored` 是存放的內容（ID 檢視）。
 */
export type ScenarioReadingView = Readonly<{
	firstRow?: Readonly<{ row: Readonly<{ id: string; title?: string }>; steps: ScenarioStepsText; values: Readonly<Record<string, string>>; flags: Readonly<Record<string, boolean | null>> }>
	path?: ScenarioPathView
	diagrams?: readonly MemberDiagram[]
}>

/** 經過一份 Lifecycle 的 Scenario（Lifecycle 頁，D435 (5)）：`eventPath` 寫這份 Lifecycle、沒有刪除的 Scenario，依 ID。 */
export type LifecycleScenarioView = Readonly<{ id: string; title: string; path?: ScenarioPathView }>

export async function scenarioReading(source: SemanticSource, id: string, stored: JsonObject): Promise<ScenarioReadingView> {
	const firstRow = await firstExampleRowSteps(source, { id, data: stored })
	const path = await scenarioPathReader(source)(stored)
	const diagrams = path?.status === 'walked' ? await lifecycleDiagrams(source, path.lifecycleId) : undefined
	return { ...(firstRow ? { firstRow } : {}), ...(path ? { path } : {}), ...(diagrams ? { diagrams } : {}) }
}

export async function lifecycleScenarios(source: SemanticSource, lifecycleId: string): Promise<readonly LifecycleScenarioView[]> {
	const pathOf = scenarioPathReader(source)
	const found: LifecycleScenarioView[] = []
	const scenarios = (await source.collection('scenario').list())
		.filter(scenario => eventPathOf(scenario.data)?.lifecycleId === lifecycleId)
		.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
	for (const scenario of scenarios) {
		const path = await pathOf(scenario.data)
		found.push({ id: scenario.id, title: typeof scenario.data.title === 'string' ? scenario.data.title : '', ...(path ? { path } : {}) })
	}
	return found
}

/** 一份 Lifecycle 每個 member 的狀態圖（key 檢視）；讀不到時是 `undefined`。 */
export async function lifecycleDiagrams(source: SemanticSource, lifecycleId: string): Promise<readonly MemberDiagram[] | undefined> {
	return (await readSemanticNodeById(source, lifecycleId, { lifecycleViews: ['diagrams'] })).view?.lifecycleViews?.diagrams?.members
}
