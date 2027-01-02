import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'

import { projectPayload, projectQuery, routeParam, runProjectRoute } from './projects-http'
import { MAX_INBOX_LIMIT, MAX_INBOX_MARK_IDS, type InboxService } from './projects/inbox'
import { getServerRuntime } from './runtime'

/**
 * 收件匣的 HTTP 介面（P1-12；27 §5、D150；規則見 `projects/inbox.ts`）。和其他 `/api/projects/:slug/*` 一樣接受 Workbench 的 session
 * cookie 或那個專案的 Bearer token；看的是操作的人（token 的擁有者）自己的收件匣，不是成員的人得到 404。MCP 的 `list_inbox` 呼叫同一個
 * 服務、用這裡同一份 schema；標成已讀只在這裡，Agent token 不行。
 *
 * - `GET /api/projects/:slug/inbox[?unread=true&cursor=…&limit=…]`：`{ items, unreadCount, nextCursor? }`，由新到舊。每一項帶留言串（不含影響確認串的 `impact`）、
 *   訊息（含 `mentions`）、`read` 和收到的原因（`reasons.direct`、`reasons.roleIds`）。
 * - `GET /api/projects/:slug/inbox/unread-count`：`{ unreadCount }`。
 * - `POST /api/projects/:slug/inbox/mark`：`{ ids } | { threadId } | { all: true }`，加上 `read`（預設 true，false 是標回未讀），
 *   `{ updated, unreadCount }`。
 */

export const inboxQuerySchema = z.object({
	unread: z.boolean().optional().describe('true: only unread items; false: only read ones.'),
	cursor: z.string().max(100).optional().describe('nextCursor of the previous page.'),
	limit: z.number().int().min(1).max(MAX_INBOX_LIMIT).optional().describe('Items per page (default 50).'),
}).strict()

const markSchema = z.object({
	ids: z.array(z.string().max(100)).min(1).max(MAX_INBOX_MARK_IDS).optional(),
	threadId: z.string().max(100).optional(),
	all: z.literal(true).optional(),
	read: z.boolean().optional(),
}).strict()

export type HttpInboxServices = Readonly<{ inbox: () => InboxService }>

const defaults: HttpInboxServices = { inbox: () => getServerRuntime().inbox }

function single(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined
}

export function listInboxForHttp(event: H3Event, services: HttpInboxServices = defaults) {
	const raw = getQuery(event)
	const unread = single(raw.unread)
	const limit = single(raw.limit)
	const parsed = projectQuery(event, inboxQuerySchema, {
		unread: unread === 'true' ? true : unread === 'false' ? false : raw.unread,
		cursor: raw.cursor,
		limit: limit !== undefined && /^\d+$/u.test(limit) ? Number(limit) : raw.limit,
	})
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, actor => services.inbox().list(routeParam(event, 'slug'), actor, parsed.data))
}

export function inboxUnreadCountForHttp(event: H3Event, services: HttpInboxServices = defaults) {
	return runProjectRoute(event, actor => services.inbox().unreadCount(routeParam(event, 'slug'), actor))
}

export async function markInboxForHttp(event: H3Event, services: HttpInboxServices = defaults) {
	const parsed = await projectPayload(event, markSchema)
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, actor => services.inbox().mark(routeParam(event, 'slug'), actor, parsed.data))
}
