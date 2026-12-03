import type { ContentCategory } from '../projects/permissions'

/**
 * 儲存引擎的資源種類屬於哪個內容分類（22 §1.1、D130）。寫入的權限照實際寫到的資源判斷，不照呼叫端宣告的分類
 * （P0-11）：寫到的每個資源都要對得到分類，撰寫的人要有那個分類的 `<分類>.write`，作者也記成這些分類（D178）。
 *
 * Workspace 的單檔資源 manifest（`workspace`，Workspace 設定）屬於 Workspace 配置（`config`）；語意節點（P1-01，
 * `src/platform/semantic/collections.ts`）屬於語意規格（`semantic`）。之後的領域登記自己的集合時在這裡加上對應；對不到分類的
 * 資源一律拒絕寫入（fail closed）。不屬於任何資源的檔案（`file`，例如 uiux 留下的 `access-presets.json`，D122）也對不到分類。
 */
const RESOURCE_CATEGORIES: Readonly<Record<string, ContentCategory>> = Object.freeze({
	workspace: 'config',
	story: 'semantic',
	feature: 'semantic',
	contract: 'semantic',
	scenario: 'semantic',
})

export function categoryOfResource(kind: string): ContentCategory | undefined {
	return Object.hasOwn(RESOURCE_CATEGORIES, kind) ? RESOURCE_CATEGORIES[kind] : undefined
}
