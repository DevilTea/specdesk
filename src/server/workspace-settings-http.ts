import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'

import { removedSettingsChangeMessage, SETTINGS_CHANGE_OPS, type WorkspaceSettingsChange } from '../platform/workspace/settings'
import { projectPayload, routeParam, runProjectRoute } from './projects-http'
import type { WorkspaceSettingsService } from './projects/workspace-settings'
import { getServerRuntime } from './runtime'

/**
 * Workspace 設定的 HTTP 介面（P0-15，給 P0-18 的 Workbench；20 §6、D56：有「Workspace 配置：撰寫」權限的成員可以在
 * Workbench 修改配置，一樣落在變更集裡、要核准並 merge）。P0-17 的 MCP 工具呼叫同一個服務
 * （`WorkspaceSettingsService.configure`），用同一份 body schema（`src/mcp/tools.ts`）。
 *
 * 和其他 `/api/projects/:slug/*` 一樣接受 Workbench 的 session cookie（改變狀態的請求要帶 `Origin`）或那個專案的 Bearer
 * token；所有成員都能讀（D122），不是成員的人（包括沒有加進專案的平台管理員）得到 404。
 *
 * - `GET /api/projects/:slug/workspace[?branch=<分支>]`：專案預設分支（D166）上已經 merge 的設定，或指定分支上的版本，
 *   `{ phase, branch, read }`；`read.state` 是 `absent`（還沒有 Workspace，未初始化）、`valid`（帶 `settings`）、
 *   `invalid`、`unsupported`、`unopenable`（帶 `diagnostics`）或 `missing_ref`（分支不存在）。正常的專案預設分支上
 *   Workspace 不見時是 `invalid`（有最後一份有效設定時是 `workspace.missing`，可以用變更集還原；沒有時是 `workspace.missing_blocked`，只能直接在分支上還原）。設定讀不到或不合法、規則改用這個分支最後一份有效設定時，另外帶
 *   `lastValid: { commit, recordedAt, settings }` 和提醒 `workspace.last_valid_settings`（D225）。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/workspace`：變更集裡還沒 merge 的設定，`{ workspace }`，帶 `revision`。
 *   `?at=base`：改讀變更集記下的 base commit 上的設定（`{ workspace }`，形狀同 `GET …/workspace` 的 `read`），Workbench 顯示要核准的
 *   內容時當基準（D182）；合併變更集另外可以 `?at=source`（固定的來源 commit，D127、D180）。不接受任意的 commit：先照讀變更集的
 *   權限檢查，其他值才回 400 `workspace.invalid_at`。
 * - `POST /api/projects/:slug/change-sets/:changeSetId/workspace`：`{ change: { op, … }, expectedRevision? }` 在變更集裡修改
 *   Workspace 設定（`config.write`），回傳 `{ written, changeSet, settings, revision }`。
 *   `op` 和欄位見 `WorkspaceSettingsChange`（`src/platform/workspace/settings.ts`）；D475 拿掉的修改（`REMOVED_SETTINGS_CHANGE_OPS`）
 *   回 400 `malformed_payload`，診斷的訊息說明已經拿掉。設定在變更集裡衝突中時，`expectedRevision`
 *   一定要帶，而且是目標分支版本（`GET …/change-sets/:changeSetId/workspace` 讀到的 `revision`）；沒帶或帶我方的舊 revision 都回
 *   409 `workspace.revision_conflict`（D230）。
 */

export type HttpWorkspaceSettingsServices = Readonly<{ workspaceSettings: () => WorkspaceSettingsService }>

const defaults: HttpWorkspaceSettingsServices = { workspaceSettings: () => getServerRuntime().workspaceSettings }

/**
 * 請求 body 的 schema（MCP 的 Workspace 配置寫入工具用同一份，`src/mcp/tools.ts`）。D475 拿掉的修改照樣是格式錯誤，但診斷的訊息
 * 說明已經拿掉（`removedSettingsChangeMessage`）；工具清單的 JSON Schema 只列現在的修改。
 */
export const configureSchema = z.object({
	change: z.object({ op: z.enum(SETTINGS_CHANGE_OPS, { error: issue => removedSettingsChangeMessage(issue.input) }) }).passthrough(),
	expectedRevision: z.string().max(200).optional(),
}).strict()

export function getWorkspaceSettingsForHttp(event: H3Event, services: HttpWorkspaceSettingsServices = defaults) {
	const branch = getQuery(event).branch
	return runProjectRoute(event, async actor => services.workspaceSettings().view(routeParam(event, 'slug'), actor, branch === undefined ? {} : { branch }))
}

export function getChangeSetWorkspaceSettingsForHttp(event: H3Event, services: HttpWorkspaceSettingsServices = defaults) {
	const at = getQuery(event).at
	return runProjectRoute(event, async actor => ({
		// at 的檢查在服務裡，權限檢查之後（不能拿這個參數探測專案或變更集）。
		workspace: at === undefined
			? await services.workspaceSettings().readInChangeSet(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor)
			: await services.workspaceSettings().readAtChangeSetPoint(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), at, actor),
	}))
}

export async function configureWorkspaceSettingsForHttp(event: H3Event, services: HttpWorkspaceSettingsServices = defaults) {
	const body = await projectPayload(event, configureSchema)
	if (!body.ok) return body.response
	const { change, expectedRevision } = body.data
	return runProjectRoute(event, async actor => services.workspaceSettings().configure(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), change as WorkspaceSettingsChange, actor, expectedRevision === undefined ? {} : { expectedRevision }), 200, { countRejections: 'write' })
}
