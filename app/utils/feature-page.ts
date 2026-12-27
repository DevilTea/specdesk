import type { FeaturePageView, FeatureScenarioView } from '../../src/platform/semantic/feature-page'

/**
 * Feature 頁（11 §6「Feature 頁」〔共識：D457、D460〕）的純函式：切換器的分頁和選單、一個項目和選到的情境有什麼關聯。伺服器算好每個情境的
 * 強弱關聯、名詞、Lifecycle 和操作（`feature-page.ts`），這裡只查表。
 */

/** 切換器的「全部」（情境的 ID 是 UUIDv7，不會撞到）。 */
export const FEATURE_ALL = 'all'

/** 切換器：關鍵情境各一個分頁（照 `keyScenarios` 的順序），其他情境收進選單。 */
export function scenarioChoices(page: Pick<FeaturePageView, 'keyScenarios' | 'otherScenarios'>): Readonly<{ tabs: readonly string[]; menu: readonly string[] }> {
	return { tabs: page.keyScenarios, menu: page.otherScenarios }
}

/**
 * 一個項目和選到的情境的關聯：`off` 是「全部」（沒有選情境，不亮也不淡）；Rule 是 `strong`（情境 `demonstrates` 它）、`weak`（錨點落在情境的
 * `eventPath` 上，D460 (8)）或 `none`；名詞、Lifecycle 和操作是 `used`（情境的步驟、例子欄引用的名詞；`eventPath`、例子表狀態欄的 Lifecycle；`when` 引用的操作）
 * 或 `none`。
 */
export type FeatureRelation = 'off' | 'strong' | 'weak' | 'used' | 'none'

/** Feature 頁列出的項目：Rule，和情境用到的三種節點。 */
export type FeatureItemKind = 'rule' | keyof typeof USED
const USED = { noun: 'nouns', lifecycle: 'lifecycles', operation: 'operations' } as const

export function featureRelation(scenario: FeatureScenarioView | undefined, kind: FeatureItemKind, id: string): FeatureRelation {
	if (!scenario) return 'off'
	if (kind === 'rule') return scenario.strong.includes(id) ? 'strong' : scenario.weak.includes(id) ? 'weak' : 'none'
	return scenario[USED[kind]].includes(id) ? 'used' : 'none'
}
