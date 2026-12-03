import { categoryOfResource } from '../platform/change-sets/categories'
import type { ImpactPolicy } from '../platform/impact/semantic-diff'
import type { JsonObject } from '../domain/validation'
import { ANCHOR_RELATION } from '../platform/semantic/anchors'
import { lifecycleDigest } from '../platform/semantic/lifecycle'
import { EMBEDDED_FIELDS, LIFECYCLE_RESOURCE_KIND, SCENARIO_FIXTURES_FIELD } from '../platform/semantic/schema'

/**
 * 產品的語意 diff 和 Impact 規則（P1-13；21 §5、D147、D247、D254）。索引的設定在 `workspace-index.ts`，這裡只放 Impact 自己的規則：
 *
 * - 內嵌節點的欄位：Feature 的 `rules`、Contract 的 `clauses`（D247：Rule、Clause 以節點為單位，不算進 Feature、Contract 自己的 digest）。
 * - 不算進 digest 的欄位：`notes`（D147、D69）。順序和位置本來就不在 digest 裡（D254）。
 * - 不讓來源受影響的關係：`derivedFrom`（D147；主題 P1-09 加上這個關係時不用改這裡）。
 * - 兩個方向都算的關係：`governedBy`（D147；API 契約在之後的階段）。
 * - 不會受影響的種類：主題（`topic`，P1-09）、草圖（`sketch`，之後的階段），D147：不是權威內容。
 * - 關係目標的清單是集合，只換順序不算修改（21 §5〔推得：D147、D247、D254〕）；結構性引用的清單要登記才算集合。
 * - 分類照 `categories.ts`；Asset 沒有分類（D154）。之後的集合（範例資料 P1-08 等）登記分類後自動帶上。
 */
export const PRODUCT_IMPACT_POLICY: ImpactPolicy = Object.freeze({
	embeddedFields: EMBEDDED_FIELDS,
	ignoredFields: Object.freeze(['notes']),
	excludedRelations: Object.freeze(['derivedFrom']),
	bidirectionalRelations: Object.freeze(['governedBy']),
	unaffectedKinds: Object.freeze(['topic', 'sketch']),
	categoryOf: (kind: string) => categoryOfResource(kind) ?? null,
	// 目標清單是集合的結構性引用（關聯一律是，不必列）：Scenario 引用範例資料的 `fixtures`（P1-08，D91）；Rule、Clause 的
	// `anchors`（P1-18，11 §7.3：一條 Rule 可以錨定多個事件，順序沒有意義，和 `fixtures` 一樣只換順序不算修改）。
	unorderedStructuralRelations: Object.freeze([SCENARIO_FIXTURES_FIELD, ANCHOR_RELATION]),
	// 交接的 pin：Lifecycle 只算 model（18 §2.1、21 §5〔推得〕），其他種類用 Impact 的 digest。
	pinDigestOf: (kind: string, data: JsonObject) => kind === LIFECYCLE_RESOURCE_KIND ? lifecycleDigest(data.model) : undefined,
})
