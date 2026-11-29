import { getQuery, type H3Event } from 'h3'

import { routeParam, runProjectRoute } from './projects-http'
import type { WorkspaceSettingsService } from './projects/workspace-settings'
import { getServerRuntime } from './runtime'

/**
 * Workspace 設定的 HTTP 讀取介面（P0-15，給 P0-18 的 Workbench）。寫入一律落在變更集裡，服務是
 * `WorkspaceSettingsService.configure`（P0-17 的 MCP 工具呼叫它）；Workbench 的寫入介面還沒有做。
 *
 * 和其他 `/api/projects/:slug/*` 一樣接受 Workbench 的 session cookie 或那個專案的 Bearer token；所有成員都能讀（D122），
 * 不是成員的人（包括沒有加進專案的平台管理員）得到 404。
 *
 * - `GET /api/projects/:slug/workspace[?branch=<分支>]`：專案預設分支（D166）上已經 merge 的設定，或指定分支上的版本，
 *   `{ phase, branch, read }`；`read.state` 是 `absent`（還沒有 Workspace，未初始化）、`valid`（帶 `settings`）、
 *   `invalid`、`unsupported`、`unopenable`（帶 `diagnostics`）或 `missing_ref`（分支不存在）。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/workspace`：變更集裡還沒 merge 的設定，`{ workspace }`，帶 `revision`。
 */

export type HttpWorkspaceSettingsServices = Readonly<{ workspaceSettings: () => WorkspaceSettingsService }>

const defaults: HttpWorkspaceSettingsServices = { workspaceSettings: () => getServerRuntime().workspaceSettings }

export function getWorkspaceSettingsForHttp(event: H3Event, services: HttpWorkspaceSettingsServices = defaults) {
	const branch = getQuery(event).branch
	return runProjectRoute(event, async actor => services.workspaceSettings().view(routeParam(event, 'slug'), actor, branch === undefined ? {} : { branch }))
}

export function getChangeSetWorkspaceSettingsForHttp(event: H3Event, services: HttpWorkspaceSettingsServices = defaults) {
	return runProjectRoute(event, async actor => ({ workspace: await services.workspaceSettings().readInChangeSet(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor) }))
}
