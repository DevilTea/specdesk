import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'

import { TOPIC_STATUSES } from '../platform/topics/topic'
import { projectQuery, routeParam, runProjectRoute } from './projects-http'
import { createTopicService, type TopicService } from './projects/topics'
import { getServerRuntime } from './runtime'

/**
 * 主題的 HTTP 讀取（P1-27；10 §2–§4、D63、D64、D122）：給 Workbench 的主題面板用。D9：主題由 Agent 透過 MCP 撰寫，所以**沒有寫入的
 * 路由**，建立、修改、軟刪除和復原只有 MCP 的主題工具（24 §1）。MCP 的 `list_topics`、`get_topic` 呼叫同一個服務
 * （`src/server/projects/topics.ts`）；兩邊共用的是列表的查詢 schema（`listTopicsQuerySchema`）和主題 ID、狀態的 schema（MCP 的工具
 * 直接用這裡的）。讀一個的路由不另外檢查 ID 的格式，把路徑上的 ID 交給服務，不是主題 ID 的服務回 not found。
 *
 * 和其他 `/api/projects/:slug/*` 一樣接受 Workbench 的 session cookie 或那個專案的 Bearer token；所有成員都能讀（D122），不是成員的人
 * （包括沒有加進專案的平台管理員）得到 404。讀的是開啟中的變更集 worktree 裡的內容（`ChangeSetService.read`），變更集的錯誤照服務的
 * 對應回應（`project-error-body.ts`）。
 *
 * - `GET /api/projects/:slug/change-sets/:changeSetId/topics[?includeDeleted=true][&status=active|archived]`：`{ topics, diagnostics }`，
 *   不含想法簡述和草稿；已軟刪除的預設不列出（D58），`status` 只列那個狀態的。一次列出全部，不分頁。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/topics/:topicId`：`{ topic, derivedBy, diagnostics }`（`TopicRead`），已軟刪除的也讀得到。
 *
 * 查詢參數照語意讀取的寫法（`semantic-http.ts`）：只認得上面的參數，值不對（例如 `includeDeleted=maybe`、`status=closed`、重複的參數）回
 * 400 `malformed_payload`；這個檢查和身分無關，不會洩漏專案是否存在。
 */

export type HttpTopicServices = Readonly<{ topics: () => TopicService }>

const defaults: HttpTopicServices = { topics: () => createTopicService({ changeSets: () => getServerRuntime().changeSets }) }

/** 主題的 ID（MCP 的工具用同一份）。 */
export const topicIdSchema = z.string().min(1).max(100).describe('The internal ID of a topic.')
/** 主題的狀態（MCP 的工具用同一份）。 */
export const topicStatusSchema = z.enum(TOPIC_STATUSES).describe('active: in progress; archived (10 §3, D64).')
/** 列出（MCP 的 `list_topics`）。 */
export const listTopicsQuerySchema = z.object({ includeDeleted: z.boolean().optional(), status: topicStatusSchema.optional() }).strict()

function flag(value: unknown): unknown {
	return value === 'true' ? true : value === 'false' ? false : value
}

export function listTopicsForHttp(event: H3Event, services: HttpTopicServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, listTopicsQuerySchema, { includeDeleted: flag(query.includeDeleted), status: query.status })
	if (!parsed.ok) return parsed.response
	const { includeDeleted, status } = parsed.data
	return runProjectRoute(event, async actor => services.topics().list(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, { includeDeleted: includeDeleted === true, ...(status ? { status } : {}) }))
}

export function getTopicForHttp(event: H3Event, services: HttpTopicServices = defaults) {
	return runProjectRoute(event, async actor => services.topics().get(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), routeParam(event, 'topicId'), actor))
}
