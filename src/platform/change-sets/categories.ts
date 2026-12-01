import type { ContentCategory } from '../projects/permissions'

/**
 * 儲存引擎的資源種類屬於哪個內容分類（22 §1.1、D130）。寫入的權限照實際寫到的資源判斷，不照呼叫端宣告的分類
 * （P0-11）：寫到的每個資源都要對得到分類，撰寫的人要有那個分類的 `<分類>.write`，作者也記成這些分類（D178）。
 *
 * 第 0 階段的引擎只有 Workspace 的單檔資源：manifest（`workspace`，Workspace 設定）和 Access presets 檔案
 * （`access-presets`，uiux 名冊留下的預設，放在 Workspace 資料夾裡，另外排定移除），都屬於 Workspace 配置（`config`）。之後的領域
 * 登記自己的集合時在這裡加上對應；對不到分類的資源一律拒絕寫入（fail closed）。
 */
const RESOURCE_CATEGORIES: Readonly<Record<string, ContentCategory>> = Object.freeze({
	'workspace': 'config',
	'access-presets': 'config',
})

export function categoryOfResource(kind: string): ContentCategory | undefined {
	return Object.hasOwn(RESOURCE_CATEGORIES, kind) ? RESOURCE_CATEGORIES[kind] : undefined
}
