import { categoryOfResource } from '../platform/change-sets/categories'
import { CHAPTERS_RESOURCE_KIND, chaptersOf, type Chapter } from '../platform/semantic/chapters'
import type { ImpactPolicy } from '../platform/impact/semantic-diff'
import { canonicalJsonStringify } from '../domain/canonical-json'
import type { JsonObject } from '../domain/validation'
import type { DerivedIndex } from '../platform/derived-index/index'
import { ANCHOR_NOUN_RELATION, ANCHOR_OPERATION_RELATION, ANCHOR_RELATION } from '../platform/semantic/anchors'
import { withoutListOrder } from '../platform/semantic/operation'
import { exampleRowIdAt, exampleRowIndexOf, exampleRowsIn, withoutExampleRows } from '../platform/semantic/examples'
import { expressionDependents } from '../platform/semantic/expression-impact'
import { indexWorld } from '../platform/semantic/index-contributors'
import { INITIAL_FIELD } from '../platform/semantic/noun-state'
import { lifecycleElementsDigest } from '../platform/semantic/lifecycle-elements'
import { DERIVED_FROM_FIELD, FEATURE_CHAPTER_FIELD, FEATURE_KEY_SCENARIOS_FIELD, FEATURE_MAIN_SCENARIO_FIELD, LIFECYCLE_RESOURCE_KIND, RULE_DECISION_TABLE_EXAMPLE_FIELD, RULE_PARENT_FIELD, SCENARIO_FIXTURES_FIELD } from '../platform/semantic/schema'
import { TOPIC_REFERENCES_RELATION } from '../platform/topics/topic'

/**
 * 產品的語意 diff 和 Impact 規則（P1-13、F-01；21 §5、D147、D254、D271、D321）。索引的設定在 `workspace-index.ts`，這裡只放 Impact
 * 自己的規則：
 *
 * - 位置欄位：Rule 的 `parent`、`rank`（D321）。不算進 digest：只改 `rank`、搬到另一個 Feature 都不讓引用方受影響（D254、D321，21 §5
 *   〔推得：D147、D247、D321〕），檔案改了照樣要核准（D149）。
 * - 不算進 digest 的欄位：`notes`（D147、D69）；顯示提示（關鍵情境、決策表例子，D440、D460）也不算，diff 另外列在 `hintsChanged`（D534）。
 * - 不讓來源受影響的關係：`derivedFrom`（D147）；只改 `derivedFrom` 本身也不算修改（D271），不算進 digest。Rule 的 `parent` 也不讓
 *   Rule 受影響：Feature 自己的欄位改了，它的 Rule 不算受影響，和 Rule 內嵌在 Feature 時以節點比對的結果一樣（D247；Feature 軟刪除時
 *   Rule 實際上算已刪除，本身就在 diff 裡）。RFC 沒有明寫這一點，見 F-01 的回報。
 * - 兩個方向都算的關係：`governedBy`（D147；API 契約在之後的階段）。
 * - 不會受影響的種類：主題（`topic`，P1-09）、草圖（`sketch`，之後的階段），D147：不是權威內容。
 * - 關係目標的清單是集合，只換順序不算修改（21 §5〔推得：D147、D247、D254〕）；結構性引用的清單要登記才算集合。
 * - 名詞（F-02）沒有自己的規則：digest 只排除 `notes`、`derivedFrom`，包括 `key`，所以改 `key` 讓交接過期（D340）。操作（D463）比照名詞。
 * - Lifecycle（F-04b）：Impact 照 21 §5 看整個檔案（只排除 `notes`、`derivedFrom`），所以改元素的 `key`、說明或旗標都讓錨定它的 Rule、
 *   引用它的 Scenario 受影響（D147：其他任何修改都算）；交接的 pin 是行為投影的 digest（18 §2.1，D323、D339），只改 `key` 和說明時
 *   交接不過期，改旗標、結構、ID 時過期。
 * - 公式和 Predicate（W-03d）：引用 Rule 裡的公式、Predicate 或名詞裡的欄位、enum 值的一方，在那個 Rule 或名詞改了時受影響（D147，節點粒度
 *   是資源）；值的語意改變另外沿依賴遞移（D330，`expression-impact.ts`）。範例資料的 `noun` 是結構性引用：名詞改了，以它當型別的範例資料
 *   受影響（19 §4〔推得：D147、D330、D333〕），影響確認串的分類是 `fixture`。
 * - 例子列（W-03f；21 §5「以例子列為單位」〔共識：D357〕）：每一列是自己的節點（種類 `exampleRow`，持有它的是 Scenario），Scenario 本身的 digest 不含
 *   `examples.rows`、含欄的清單。所以 diff、D149（這個變更集也改到的列）、D152 和交接的 pin 以列為單位；列的值引用的範例資料、enum 值、名詞的欄位
 *   （衍生索引的 `examples.fixture`、`examples.enumValue`、`examples.field`，21 §2）改了，受影響的是那一列（`referrerUnit`）；值的語意改變沿依賴遞移到列
 *   （`expression-impact.ts`）。列的分類和 Scenario 相同（`semantic`）。
 * - 名詞的 `initial`（17 §9.3〔共識：D563〕）：算進名詞的 digest，但只改它時只影響讀這個名詞的主張（`claims`），別的引用方不算受影響。`per`、`outside` 和其他欄位一樣。
 * - 分類照 `categories.ts`；Asset 沒有分類（D154）。
 */
export const PRODUCT_IMPACT_POLICY: ImpactPolicy = Object.freeze({
	// Feature 的 `chapter`、`rank`（D460 第 (4) 點）比照 Rule：不算進 digest（只改章或順序不算修改、不讓引用方受影響），diff 照樣列出搬章和重排
	// （owner 2026-12-19，D477）。沒有章是「未分章」那一組；沒有 `rank` 的（D460 之前寫的）排在組的最前面，暫時的相容：`specdesk-spec` 的 Feature
	// 都補上 `rank` 之後拿掉 `unrankedFirst`（docs/plan/spec-migration-record.md §4.8 的相容清單）。
	positionFields: Object.freeze({
		rule: Object.freeze({ parent: RULE_PARENT_FIELD, order: 'rank' }),
		feature: Object.freeze({ parent: FEATURE_CHAPTER_FIELD, order: 'rank', optionalParent: true as const, unrankedFirst: true as const }),
	}),
	// Feature 的關鍵情境（D460，舊的 `mainScenario` 也是；`mainScenario` 是暫時的相容（D460 第 (2) 點；owner 2026-12-19 要求記下來、不要殘留，D477）：`specdesk-spec` 的 Feature 都改成 `keyScenarios` 之後移除（docs/plan/spec-migration-record.md §4.8 的相容清單）。）和 Rule 的決策表例子（D440）是顯示的提示：和 `notes` 一樣不算修改、不讓引用方受影響，diff 列在 `hintsChanged`（D534），
	// Impact 也不沿它擴散（11 §2〔推得：D439、D457〕、§8〔推得：D440〕）。決策表例子指同一個檔案裡的規則，不是關聯，所以不在 `excludedRelations`。
	ignoredFields: Object.freeze(['notes']),
	hintFields: Object.freeze({ [FEATURE_KEY_SCENARIOS_FIELD]: FEATURE_KEY_SCENARIOS_FIELD, [FEATURE_MAIN_SCENARIO_FIELD]: FEATURE_KEY_SCENARIOS_FIELD, [RULE_DECISION_TABLE_EXAMPLE_FIELD]: RULE_DECISION_TABLE_EXAMPLE_FIELD }),
	excludedRelations: Object.freeze([DERIVED_FROM_FIELD, RULE_PARENT_FIELD, FEATURE_KEY_SCENARIOS_FIELD, FEATURE_MAIN_SCENARIO_FIELD]),
	// 只改 `derivedFrom` 不算修改（D271，和 notes、順序一樣）：資源和 Lifecycle 都一樣，不讓引用方受影響。
	sourceFields: Object.freeze([DERIVED_FROM_FIELD]),
	bidirectionalRelations: Object.freeze(['governedBy']),
	unaffectedKinds: Object.freeze(['topic', 'sketch']),
	categoryOf: (kind: string) => categoryOfResource(kind === EXAMPLE_ROW_KIND ? 'scenario' : kind) ?? null,
	// 目標清單是集合的結構性引用（關聯一律是，不必列）：Scenario 引用範例資料的 `fixtures`（P1-08，D91）；Rule 的
	// `anchors`（P1-18，11 §7.3：一條 Rule 可以錨定多個事件，順序沒有意義，和 `fixtures` 一樣只換順序不算修改）；主題的參考資料（P1-09）。
	// 操作（D463）：錨在操作、名詞上的錨點也在 `anchors` 裡。操作自己的清單（`params`、`changes`、`returns`、`choices`、`events`）哪些順序有意義另外在 `digestContent` 處理（D516），不在這裡。
	unorderedStructuralRelations: Object.freeze([SCENARIO_FIXTURES_FIELD, ANCHOR_RELATION, ANCHOR_OPERATION_RELATION, ANCHOR_NOUN_RELATION, TOPIC_REFERENCES_RELATION]),
	// 交接的 pin：Lifecycle 是行為投影的 digest（18 §2.1，D323、D339），其他種類用 Impact 的 digest。
	pinDigestOf: (kind: string, data: JsonObject) => kind === LIFECYCLE_RESOURCE_KIND ? lifecycleElementsDigest(data) : undefined,
	dependents: expressionDependents,
	affectedReferences: (head, base, source) => onlyInitialChanged(nounData(base, source), nounData(head, source)) ? reference => reference.path.startsWith('/expression/claims/') : undefined,
	embeddedNodes: (kind: string, data: JsonObject) => kind === 'scenario' ? exampleRowsIn(data).map(row => ({ id: row.id, kind: EXAMPLE_ROW_KIND, content: row.content })) : [],
	// 操作的清單只換沒有意義的順序不算修改（D516）；`unorderedStructuralRelations` 的排序走不進 `outcomes` 這層陣列，也分不出同一份 Lifecycle 的事件，所以在這裡用操作自己的正規化。
	digestContent: (kind: string, content: Readonly<Record<string, unknown>>) => kind === 'scenario' ? withoutExampleRows(content) : kind === 'operation' ? withoutListOrder(content) : content,
	// 章的清單改了什麼（D477）：加的、拿掉的、改名的章，和留下來的章的相對順序有沒有變。
	documentChange: (kind: string, base: JsonObject | undefined, head: JsonObject | undefined) => kind === CHAPTERS_RESOURCE_KIND ? { chapterChanges: chapterChanges(chaptersOf(base), chaptersOf(head)) } : {},
	referrerUnit: (index, reference) => {
		if (reference.source.kind !== 'scenario') return undefined
		const at = exampleRowIndexOf(reference.path)
		if (at === undefined) return undefined
		const data = index.resources.find(resource => resource.file === reference.file)?.data
		const row = data ? exampleRowIdAt(data, at) : undefined
		return row === undefined ? undefined : { id: row, kind: EXAMPLE_ROW_KIND, holder: reference.source.id }
	},
})

const nounData = (index: DerivedIndex, id: string): JsonObject | undefined => {
	const noun = indexWorld(index).noun(id)
	return noun && !noun.deleted ? noun.data : undefined
}

/** 同一個名詞的兩份內容有改 `initial`，而且只差它（和不算修改的 `notes`、`derivedFrom`）。沒有改的不算：呼叫端指定要看的名詞不一定改過，照舊列出每一個引用方。 */
function onlyInitialChanged(before: JsonObject | undefined, after: JsonObject | undefined): boolean {
	if (!before || !after) return false
	const only = (data: JsonObject, kept: (field: string) => boolean) => canonicalJsonStringify(Object.fromEntries(Object.entries(data).filter(([field]) => kept(field))) as JsonObject)
	const differs = (kept: (field: string) => boolean) => only(before, kept) !== only(after, kept)
	return differs(field => field === INITIAL_FIELD) && !differs(field => field !== INITIAL_FIELD && field !== 'notes' && field !== DERIVED_FROM_FIELD)
}

/**
 * 章的清單的差別（`get_changes` 那一筆的 `chapterChanges`）：ID 照各自的順序。`removedTitles` 是拿掉的章在 base 的名稱：head 的清單裡
 * 已經沒有它，從那一章搬出來的 Feature 的 `movedFrom` 要靠它寫出名稱。
 */
export type ChapterChanges = Readonly<{ added: readonly string[]; removed: readonly string[]; removedTitles: Readonly<Record<string, string>>; renamed: readonly string[]; reordered: boolean }>

function chapterChanges(before: readonly Chapter[], after: readonly Chapter[]): ChapterChanges {
	const old = new Map(before.map(chapter => [chapter.id, chapter.title]))
	const now = new Set(after.map(chapter => chapter.id))
	const kept = (list: readonly Chapter[], other: ReadonlySet<string> | ReadonlyMap<string, string>) => list.filter(chapter => other.has(chapter.id)).map(chapter => chapter.id)
	return {
		added: after.filter(chapter => !old.has(chapter.id)).map(chapter => chapter.id),
		removed: before.filter(chapter => !now.has(chapter.id)).map(chapter => chapter.id),
		removedTitles: Object.fromEntries(before.filter(chapter => !now.has(chapter.id)).map(chapter => [chapter.id, chapter.title])),
		renamed: after.filter(chapter => old.has(chapter.id) && old.get(chapter.id) !== chapter.title).map(chapter => chapter.id),
		reordered: kept(before, now).join('\n') !== kept(after, old).join('\n'),
	}
}

/** 例子列在 Impact、diff 和影響確認串裡的種類（W-03f，D357）。 */
export const EXAMPLE_ROW_KIND = 'exampleRow'
