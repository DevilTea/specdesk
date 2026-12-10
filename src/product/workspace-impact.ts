import { categoryOfResource } from '../platform/change-sets/categories'
import type { ImpactPolicy } from '../platform/impact/semantic-diff'
import type { JsonObject } from '../domain/validation'
import { ANCHOR_RELATION } from '../platform/semantic/anchors'
import { expressionDependents } from '../platform/semantic/expression-impact'
import { lifecycleElementsDigest } from '../platform/semantic/lifecycle-elements'
import { DERIVED_FROM_FIELD, LIFECYCLE_RESOURCE_KIND, RULE_PARENT_FIELD, SCENARIO_FIXTURES_FIELD } from '../platform/semantic/schema'
import { TOPIC_REFERENCES_RELATION } from '../platform/topics/topic'

/**
 * 產品的語意 diff 和 Impact 規則（P1-13、F-01；21 §5、D147、D254、D271、D321）。索引的設定在 `workspace-index.ts`，這裡只放 Impact
 * 自己的規則：
 *
 * - 位置欄位：Rule 的 `parent`、`rank`（D321）。不算進 digest：只改 `rank`、搬到另一個 Feature 都不讓引用方受影響（D254、D321，21 §5
 *   〔推得：D147、D247、D321〕），檔案改了照樣要核准（D149）。
 * - 不算進 digest 的欄位：`notes`（D147、D69）。
 * - 不讓來源受影響的關係：`derivedFrom`（D147）；只改 `derivedFrom` 本身也不算修改（D271），不算進 digest。Rule 的 `parent` 也不讓
 *   Rule 受影響：Feature 自己的欄位改了，它的 Rule 不算受影響，和 Rule 內嵌在 Feature 時以節點比對的結果一樣（D247；Feature 軟刪除時
 *   Rule 實際上算已刪除，本身就在 diff 裡）。RFC 沒有明寫這一點，見 F-01 的回報。
 * - 兩個方向都算的關係：`governedBy`（D147；API 契約在之後的階段）。
 * - 不會受影響的種類：主題（`topic`，P1-09）、草圖（`sketch`，之後的階段），D147：不是權威內容。
 * - 關係目標的清單是集合，只換順序不算修改（21 §5〔推得：D147、D247、D254〕）；結構性引用的清單要登記才算集合。
 * - 名詞（F-02）沒有自己的規則：digest 只排除 `notes`、`derivedFrom`，包括 `key`，所以改 `key` 讓交接過期（D340）。
 * - Lifecycle（F-04b）：Impact 照 21 §5 看整個檔案（只排除 `notes`、`derivedFrom`），所以改元素的 `key`、說明或旗標都讓錨定它的 Rule、
 *   引用它的 Scenario 受影響（D147：其他任何修改都算）；交接的 pin 是行為投影的 digest（18 §2.1，D323、D339），只改 `key` 和說明時
 *   交接不過期，改旗標、結構、ID 時過期。
 * - 公式和 Predicate（W-03d）：引用 Rule 裡的公式、Predicate 或名詞裡的欄位、enum 值的一方，在那個 Rule 或名詞改了時受影響（D147，節點粒度
 *   是資源）；值的語意改變另外沿依賴遞移（D330，`expression-impact.ts`）。範例資料的 `noun` 是結構性引用：名詞改了，以它當型別的範例資料
 *   受影響（19 §4〔推得：D147、D330、D333〕），影響確認串的分類是 `fixture`。
 * - 分類照 `categories.ts`；Asset 沒有分類（D154）。
 */
export const PRODUCT_IMPACT_POLICY: ImpactPolicy = Object.freeze({
	positionFields: Object.freeze({ rule: Object.freeze({ parent: RULE_PARENT_FIELD, order: 'rank' }) }),
	ignoredFields: Object.freeze(['notes']),
	excludedRelations: Object.freeze([DERIVED_FROM_FIELD, RULE_PARENT_FIELD]),
	// 只改 `derivedFrom` 不算修改（D271，和 notes、順序一樣）：資源和 Lifecycle 都一樣，不讓引用方受影響。
	sourceFields: Object.freeze([DERIVED_FROM_FIELD]),
	bidirectionalRelations: Object.freeze(['governedBy']),
	unaffectedKinds: Object.freeze(['topic', 'sketch']),
	categoryOf: (kind: string) => categoryOfResource(kind) ?? null,
	// 目標清單是集合的結構性引用（關聯一律是，不必列）：Scenario 引用範例資料的 `fixtures`（P1-08，D91）；Rule 的
	// `anchors`（P1-18，11 §7.3：一條 Rule 可以錨定多個事件，順序沒有意義，和 `fixtures` 一樣只換順序不算修改）；主題的參考資料（P1-09）。
	unorderedStructuralRelations: Object.freeze([SCENARIO_FIXTURES_FIELD, ANCHOR_RELATION, TOPIC_REFERENCES_RELATION]),
	// 交接的 pin：Lifecycle 是行為投影的 digest（18 §2.1，D323、D339），其他種類用 Impact 的 digest。
	pinDigestOf: (kind: string, data: JsonObject) => kind === LIFECYCLE_RESOURCE_KIND ? lifecycleElementsDigest(data) : undefined,
	dependents: expressionDependents,
})
