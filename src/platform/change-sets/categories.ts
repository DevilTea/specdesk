import { ASSET_RESOURCE_KIND } from '../../persistence/assets'
import type { ContentCategory } from '../projects/permissions'

/**
 * 儲存引擎的資源種類屬於哪個內容分類（22 §1.1、D130）。寫入的權限照實際寫到的資源判斷，不照呼叫端宣告的分類
 * （P0-11）：寫到的每個資源都要對得到分類，撰寫的人要有那個分類的 `<分類>.write`，作者也記成這些分類（D178）。
 *
 * Workspace 的單檔資源 manifest（`workspace`，Workspace 設定）屬於 Workspace 配置（`config`）；語意節點（P1-01，
 * `src/platform/semantic/collections.ts`）屬於語意規格（`semantic`）。之後的領域登記自己的集合時在這裡加上對應；對不到分類的
 * 資源一律拒絕寫入（fail closed），Asset 例外（見下方的 {@link ASSET_WRITE_SCOPE}）。不屬於任何資源的檔案（`file`，例如 uiux 留下的 `access-presets.json`，D122）也對不到分類。
 */
const RESOURCE_CATEGORIES: Readonly<Record<string, ContentCategory>> = Object.freeze({
	workspace: 'config',
	story: 'semantic',
	feature: 'semantic',
	// Rule 是自己的資源（D321），D336 之後沒有 Contract。
	rule: 'semantic',
	scenario: 'semantic',
	// 名詞（F-02，`semantic/nouns/<id>.json`）也屬於語意規格（11 §2〔推得：D243、D321〕）。
	noun: 'semantic',
	// 操作（D463，`semantic/operations/<id>.json`）也屬於語意規格（20 §2〔推得：D243、D321、D463〕）。
	operation: 'semantic',
	// Lifecycle（P1-17）也屬於語意規格，不新增分類 ID（D243）。
	lifecycle: 'semantic',
	// 章的清單（`semantic/chapters.json`，D460）也屬於語意規格。
	chapters: 'semantic',
	// 範例資料（P1-08，`fixtures/<id>.json`）：分類 `fixture`（22 §1.1、D130）。
	fixture: 'fixture',
	// 主題（P1-09，`topics/<id>.json`）：分類 `topic`（22 §1.1、D130），核准規則預設 0（D143）。
	topic: 'topic',
})

export function categoryOfResource(kind: string): ContentCategory | undefined {
	return Object.hasOwn(RESOURCE_CATEGORIES, kind) ? RESOURCE_CATEGORIES[kind] : undefined
}

/**
 * Asset（20 §8）不屬於任何內容分類（D154）：
 * - 寫入：有任何一個內容分類的撰寫權限（`<分類>.write`）就能上傳、替換、軟刪除和復原；寫入的範圍、作者和操作紀錄記成
 *   {@link ASSET_WRITE_SCOPE}（D178 依分類判斷作者，Asset 沒有分類，所以這一列不讓任何人變成某個分類的作者，只讓寫入的人出現在
 *   `Specdesk-Author` 裡，22 §4.1：所有寫入過的人）。專案狀態照內容寫入（`content.write`）。
 * - 核准：Asset 的檔案需要 0 位核准；只改 Asset 的變更集不必核准，merge 仍然要 `changeset.merge`（D249）。這是 22 §2.1「對不到分類的
 *   檔案沒有人能核准」唯一的例外，只有儲存引擎認得的 Asset 檔案（`assets/<UUIDv7>/asset.json`、`assets/<UUIDv7>/content`）算；
 *   `assets/` 底下的其他檔案照樣對不到分類，核准計算照舊不通過。引用 Asset 的資源照它自己的分類核准。
 */
export const ASSET_WRITE_SCOPE = 'asset'

/** 這種資源是 Asset（D154、D249）。 */
export function isAssetResource(kind: string): boolean {
	return kind === ASSET_RESOURCE_KIND
}
