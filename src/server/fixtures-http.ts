import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'

import { projectQuery, routeParam, runProjectRoute } from './projects-http'
import { createFixtureService, type FixtureService } from './projects/fixtures'
import { getServerRuntime } from './runtime'

/**
 * 範例資料的 HTTP 讀取（P1-27；19 §4、D91、D122、D142：範例資料顯示 JSON 和被誰引用）：給 Workbench 的範例資料面板用。D9：範例資料由
 * Agent 透過 MCP 撰寫，所以**沒有寫入的路由**，建立、修改、軟刪除和復原只有 MCP 的範例資料工具（24 §1）。MCP 的 `list_fixtures`、
 * `get_fixture` 呼叫同一個服務（`src/server/projects/fixtures.ts`）；兩邊共用的是列表的查詢 schema（`listFixturesQuerySchema`）和範例資料
 * ID 的 schema（MCP 的工具直接用這裡的）。讀一份的路由不另外檢查 ID 的格式，把路徑上的 ID 交給服務，不是範例資料 ID 的服務回 not found。
 *
 * 和其他 `/api/projects/:slug/*` 一樣接受 Workbench 的 session cookie 或那個專案的 Bearer token；所有成員都能讀（D122），不是成員的人
 * （包括沒有加進專案的平台管理員）得到 404。讀的是開啟中的變更集 worktree 裡的內容（`ChangeSetService.read`），變更集的錯誤照服務的
 * 對應回應（`project-error-body.ts`）。
 *
 * - `GET /api/projects/:slug/change-sets/:changeSetId/fixtures[?includeDeleted=true]`：`{ fixtures, diagnostics }`，不含 `value`（可能很大）；
 *   已軟刪除的預設不列出（D58）。一次列出全部，不分頁。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/fixtures/:fixtureId`：`{ fixture, referencedBy, diagnostics }`（`FixtureRead`）：`value`、
 *   當型別的名詞（`noun`）和引用它的 Scenario；已軟刪除的也讀得到。
 *
 * 查詢參數照語意讀取的寫法（`semantic-http.ts`）：只認得上面的參數，值不對（例如 `includeDeleted=maybe`、重複的參數）回 400
 * `malformed_payload`；這個檢查和身分無關，不會洩漏專案是否存在。
 */

export type HttpFixtureServices = Readonly<{ fixtures: () => FixtureService }>

const defaults: HttpFixtureServices = { fixtures: () => createFixtureService({ changeSets: () => getServerRuntime().changeSets }) }

/** 範例資料的 ID（MCP 的工具用同一份）。 */
export const fixtureIdSchema = z.string().min(1).max(100).describe('The internal ID of an example dataset.')
/** 列出（MCP 的 `list_fixtures`）。 */
export const listFixturesQuerySchema = z.object({ includeDeleted: z.boolean().optional() }).strict()

function flag(value: unknown): unknown {
	return value === 'true' ? true : value === 'false' ? false : value
}

export function listFixturesForHttp(event: H3Event, services: HttpFixtureServices = defaults) {
	const parsed = projectQuery(event, listFixturesQuerySchema, { includeDeleted: flag(getQuery(event).includeDeleted) })
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, async actor => services.fixtures().list(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, { includeDeleted: parsed.data.includeDeleted === true }))
}

export function getFixtureForHttp(event: H3Event, services: HttpFixtureServices = defaults) {
	return runProjectRoute(event, async actor => services.fixtures().get(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), routeParam(event, 'fixtureId'), actor))
}
