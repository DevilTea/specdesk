import { getQuery, type H3Event } from 'h3'

import { exportGherkin, type GherkinScopeKind } from '../platform/semantic/gherkin'
import { routeParam, runProjectRoute } from './projects-http'
import type { ChangeSetService } from './projects/change-sets'
import { getServerRuntime } from './runtime'

/**
 * 語意規格的 HTTP 讀取（P1-06 的 Gherkin 匯出；11 §2「第 1 階段的最小匯出」、D59、D250）。Gherkin 匯出只走 API，不另外提供
 * MCP 工具（24 §1、D250）。
 *
 * 和其他 `/api/projects/:slug/*` 一樣接受 Workbench 的 session cookie 或那個專案的 Bearer token；能讀變更集的人（所有成員，
 * D122）就能匯出，不是成員的人（包括沒有加進專案的平台管理員）得到 404。讀的是變更集 worktree 裡的內容，和
 * `GET …/change-sets/:changeSetId/workspace` 相同（`ChangeSetService.read`）。長期分支上的內容還沒有讀取的路徑：Workspace 設定的
 * `GET /api/projects/:slug/workspace?branch=` 只讀 manifest，語意節點要另外從 Git 物件讀集合。
 *
 * - `GET /api/projects/:slug/change-sets/:changeSetId/semantic/features/:nodeId/gherkin[?language=<代碼>]`
 * - `GET /api/projects/:slug/change-sets/:changeSetId/semantic/contracts/:nodeId/gherkin[?language=<代碼>]`
 *
 * 回傳 `{ language, files: [{ name, content }] }`：`name` 是 `<nodeId>.feature`，`content` 是檔案內容。`language` 預設 `en`，
 * 只接受 Gherkin 官方支援的語言代碼，其他值（包括重複的參數）回 400 `gherkin.unsupported_language`；這個檢查在讀變更集的權限
 * 檢查之後，不能拿參數探測專案或變更集。節點不存在回 404 `gherkin.node_not_found`，已軟刪除回 404 `gherkin.node_deleted`；
 * 內容讀不懂或不合法回 422 `gherkin.invalid_source`，Feature、Contract 的 title 有好幾行回 422 `gherkin.multiline_title`。
 */

export type HttpSemanticServices = Readonly<{ changeSets: () => ChangeSetService }>

const defaults: HttpSemanticServices = { changeSets: () => getServerRuntime().changeSets }

export function exportGherkinForHttp(event: H3Event, kind: GherkinScopeKind, services: HttpSemanticServices = defaults) {
	const language = getQuery(event).language
	return runProjectRoute(event, async actor => services.changeSets().read(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, reader =>
		exportGherkin(reader, { kind, id: routeParam(event, 'nodeId'), language })))
}
