import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'

import { CONTENT_CATEGORIES } from '../platform/projects/permissions'
import { DECISION_KINDS } from '../platform/reviews/decision-binding'
import { REVIEW_MENTION_MAX, REVIEW_MENTION_RAW_MAX } from '../platform/reviews/mentions'
import { REVIEW_MESSAGE_MAX_LENGTH, REVIEW_THREAD_STATES } from '../platform/reviews/threads'
import { projectPayload, projectQuery, routeParam, runProjectRoute } from './projects-http'
import { MAX_REVIEW_LIST_LIMIT, type ReviewService } from './projects/reviews'
import { getServerRuntime } from './runtime'

/**
 * Review 留言串的 HTTP 介面（P1-10；27 §2–§4、24 §1；規則見 `projects/reviews.ts`）。和其他 `/api/projects/:slug/*` 一樣接受
 * Workbench 的 session cookie 或那個專案的 Bearer token；所有成員都能讀和留言（D122），不是成員的人得到 404。MCP 的
 * `open_review_thread`、`reply_review_thread`、`mark_review_thread_ready`、`reopen_review_thread`、`list_review_threads`、`get_review_thread` 呼叫同一個服務、
 * 用這裡同一份 schema。resolve、dismiss 和改阻擋性只在這裡（人在 Workbench，或用個人 token），MCP 不提供（24 §1、22 §2）。
 *
 * - `GET /api/projects/:slug/review-threads[?states=open,ready&changeSetId=…&anchorKind=node&anchorId=…&blocking=true&archiveHeld=true&cursor=…&limit=…]`：
 *   `{ threads, nextCursor? }`。`changeSetId` 是屬於這個變更集的留言串（D126）；`anchorKind`（`node`、`topicId`、`changeSetId`、
 *   `resourceId`）和 `anchorId` 一起給，列出錨定在它上面的。依 ID 排序，`cursor` 是上一頁的 `nextCursor`。
 * - `POST /api/projects/:slug/review-threads`：`{ anchor, at?, body, blocking? }` 開留言串，201 `{ thread, message }`。`anchor` 是
 *   `{ node }`、`{ topicId }`、`{ changeSetId }` 或 `{ resourceId }`（27 §3）；`at` 是看的版本：`{ changeSetId }`（開啟中的變更集）
 *   或 `{ branch }`（長期分支），錨定在變更集上時可以不寫。
 * - `GET /api/projects/:slug/review-threads/:threadId[?cursor=…&limit=…]`：`{ thread, messages, nextCursor? }`；訊息依位置分頁，每則訊息帶
 *   `seen`（看到的版本，27 §4 第 2 點）。
 * - `POST /api/projects/:slug/review-threads/:threadId/messages`：`{ body, at? }` 回覆，201 `{ thread, message }`。
 * - `POST /api/projects/:slug/review-threads/:threadId/ready`、`/resolve`、`/dismiss`：`{ body?, at? }` 改狀態（27 §2），`{ thread, message }`；
 *   resolve 另外可以帶 `decision`（P1-11：記錄 Decision，D76、D125、D265）：文字，或 `{ body, kind, finding? }`（W-03h2：`waive`、
 *   `accept_as_evidence`，11 §7.4，D278、D329；綁定的節點和 digest 由系統在 `at` 的版本上算）；
 *   `/reopen`：`ready → open`，`body` 必填（D288）。
 * - `PATCH /api/projects/:slug/review-threads/:threadId`：`{ blocking, body? }` 改阻擋性（發起人本人或有定案權限的人，D126、D288），
 *   `{ thread, message }`。
 * - 新增訊息的請求都可以帶 `mentions`（P1-12：`[{ accountId } | { roleId }]`），回應另外帶 `notified`（收到通知的帳號）；每則訊息
 *   帶 `mentions`（對象和送出當時的名稱）。收件匣見 `inbox-http.ts`。
 *
 * P1-11（27 §4 第 6 點，D75）：
 * - `PATCH /api/projects/:slug/review-threads/:threadId/messages/:position`：`{ body }` 歸檔前修改自己的訊息，`{ thread, message }`。
 * - `DELETE /api/projects/:slug/review-threads/:threadId/messages/:position`：歸檔前撤回自己的訊息，之後標記刪除，
 *   `{ thread, message, removal: 'withdrawn' | 'tombstone' }`。
 * - `PATCH /api/projects/:slug/review-threads/:threadId/decision`：`{ body }` 歸檔前修改自己記錄的 Decision，`{ thread }`。
 * - `DELETE /api/projects/:slug/review-threads/:threadId/decision`：歸檔前撤回自己記錄的 Decision，之後標記刪除，`{ thread, removal }`。
 * 專案封存或認證失效時，兩個 `DELETE` 照樣可以用，但是一律標記刪除（`removal` 是 `tombstone`），不撤回；`PATCH` 照舊拒絕（D583）。
 * 這幾個 MCP 都不提供（Agent 只留言、標成 ready，24 §1）。
 *
 * P1-14（影響確認串，27 §3.1；規則見 `projects/reviews.ts`）：
 * - `POST /api/projects/:slug/change-sets/:changeSetId/impact-threads`：`{ category, body, mentions? }` 開影響確認串，201
 *   `{ thread, message, notified }`；人和 Agent 都能開（MCP `open_impact_thread`）。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/impact-confirmations`：受影響的節點和確認狀態、影響確認串（被取代的節點、開著的
 *   留言串現在 resolve 會記下的兩組結果）、分類的定案權限（MCP `get_impact_confirmations`）。
 * - 確認用上面的 `/resolve`，另外帶 `writeSequence`（看過清單時變更集的寫入序號）；影響確認串不能 dismiss，也不能改阻擋性。
 */

const id = z.string().min(1).max(100)

export const reviewAnchorSchema = z.union([
	z.object({ node: id.describe('The internal ID of a semantic node: a Story, Feature, Rule, Scenario or Lifecycle (a Rule by its own ID, not its Feature, D321).'), row: id.optional().describe('With node a Scenario: the ID of a row of its examples table, to comment on that row (27 §3, D357).') }).strict(),
	z.object({ topicId: id.describe('The internal ID of a topic (open questions about it, D65).') }).strict(),
	z.object({ changeSetId: id.describe('The ID of an open change set: a comment on the change set as a whole (D77).') }).strict(),
	z.object({ resourceId: id.describe('The internal ID of a resource with no dedicated anchor, such as an example dataset or an Asset.') }).strict(),
]).describe('What the thread is about (27 §3): exactly one of node, topicId, changeSetId or resourceId.')

export const reviewAtSchema = z.union([
	z.object({ changeSetId: id.describe('The open change set whose version you read.') }).strict(),
	z.object({ branch: z.string().min(1).max(255).describe('A long-lived branch whose version you read (as of the service\'s last fetch).') }).strict(),
]).describe('The version you read (27 §4, D73): the message records it, with the anchor\'s digest in that version.')

const body = z.string().max(REVIEW_MESSAGE_MAX_LENGTH)

/** mention 的對象（P1-12，27 §5、D150）：目前的成員（帳號 ID）或這個專案的職責（職責 ID）。 */
export const reviewMentionsSchema = z.array(z.union([
	z.object({ accountId: id.describe('The account ID of a current member of this project.') }).strict(),
	z.object({ roleId: id.describe('The ID of a role of this project: every member holding it right now is notified.') }).strict(),
])).max(REVIEW_MENTION_RAW_MAX).describe(`Members or roles to notify (27 §5, D150; list_mention_targets lists them), at most ${REVIEW_MENTION_MAX} after repeats are dropped: each lands in their inbox. A role notifies every member holding it when the message is sent. People get no notification for their own messages; a message written by an Agent token does notify its owner.`)

export const openReviewThreadSchema = z.object({
	anchor: reviewAnchorSchema,
	at: reviewAtSchema.optional(),
	body: body.describe('The first message.'),
	blocking: z.boolean().optional().describe('People only: false makes it only a suggestion (default true, D126). An Agent token cannot ask for blocking: its threads start as suggestions, and only someone who may finalize them can make them blocking later (D288).'),
	mentions: reviewMentionsSchema.optional(),
}).strict()

export const replyReviewThreadSchema = z.object({ body: body.describe('The reply.'), at: reviewAtSchema.optional(), mentions: reviewMentionsSchema.optional() }).strict()

export const reviewTransitionSchema = z.object({ body: body.optional().describe('An optional note.'), at: reviewAtSchema.optional(), mentions: reviewMentionsSchema.optional() }).strict()

/** resolve 另外可以記錄 Decision（P1-11、D76）；MCP 不提供 resolve（24 §1）。 */
const resolveSchema = reviewTransitionSchema.extend({
	decision: z.union([
		body,
		z.object({
			body: body.describe('Why: the text of the Decision.'),
			kind: z.enum(DECISION_KINDS).describe('waive: waive a known contradiction on the anchored node. accept_as_evidence: accept other verification evidence for the anchored Rule (11 §6).'),
			finding: z.object({ code: z.string().min(1), node: z.string().min(1), path: z.string() }).strict().optional().describe('waive only: the known contradiction to waive, { code, node, path } copied from validate or the handoff readiness; node is the anchored node. Required when the contradiction involves other nodes too (D329); without it the waiver covers every known contradiction that involves only the anchored node.'),
		}).strict(),
	]).optional().describe('A Decision recorded with the resolve (D76): its text, or { body, kind, finding? } for a waiver or accepted evidence (11 §7.4, D278). Needs the finalize permission (D125); give at unless the thread is on a change set, so the Decision binds the anchor\'s digest (D265). A waive or accept_as_evidence Decision is recorded on a thread anchored on a node or example row, always with at: the system binds the digest of every node the contradiction involves in that version, and the Decision stops having effect when any of them changes or the contradiction no longer appears (D329).'),
	writeSequence: z.number().int().min(0).optional().describe('Required to confirm an impact confirmation thread (P1-14): the change set\'s write sequence when you read the list; a later write refuses the confirmation (27 §3.1).'),
}).strict()

/** 開影響確認串（P1-14，27 §3.1；MCP `open_impact_thread` 也用）。 */
export const openImpactThreadSchema = z.object({
	category: z.enum(CONTENT_CATEGORIES).describe('The affected content category (D130): one thread per category (D148). get_impact_confirmations lists the affected categories.'),
	body: body.describe('What changed upstream and why, written by the person or Agent who changed it (27 §3.1).'),
	mentions: reviewMentionsSchema.optional().describe('More members or roles to notify; the roles holding <category>.finalize are mentioned automatically (27 §3.1, §5).'),
}).strict()

const editSchema = z.object({ body: body.describe('The new text.') }).strict()

/** 一個留言串的訊息分頁（MCP `get_review_thread` 也用）。 */
export const reviewMessagePageSchema = z.object({
	cursor: z.string().max(20).optional().describe('nextCursor of the previous page of messages.'),
	limit: z.number().int().min(1).max(MAX_REVIEW_LIST_LIMIT).optional().describe('Messages per page (default 100).'),
}).strict()

const blockingSchema = z.object({ blocking: z.boolean(), body: body.optional(), mentions: reviewMentionsSchema.optional() }).strict()

const ANCHOR_KINDS = ['node', 'topicId', 'changeSetId', 'resourceId'] as const

export const listReviewThreadsSchema = z.object({
	states: z.array(z.enum(REVIEW_THREAD_STATES)).min(1).max(REVIEW_THREAD_STATES.length).optional(),
	changeSetId: id.optional().describe('Only the threads of this change set (anchored on it, or opened on its version; D126).'),
	anchorKind: z.enum(ANCHOR_KINDS).optional(),
	anchorId: id.optional(),
	anchorRow: id.optional().describe('With anchorKind node and a Scenario ID: only the threads on this row of its examples table (D357); without it, all threads of the node, those on its rows included.'),
	blocking: z.boolean().optional(),
	archiveHeld: z.boolean().optional().describe('true: only the threads the archive held back, with archive.held saying why (D290); false: only the others.'),
	cursor: z.string().max(100).optional().describe('nextCursor of the previous page.'),
	limit: z.number().int().min(1).max(MAX_REVIEW_LIST_LIMIT).optional(),
}).strict().refine(value => (value.anchorKind === undefined) === (value.anchorId === undefined), { message: 'Give anchorKind and anchorId together.' }).refine(value => value.anchorRow === undefined || value.anchorKind === 'node', { message: 'anchorRow goes with anchorKind node.' })

/** 列表的查詢轉成服務的參數。 */
export function reviewListQuery(query: z.infer<typeof listReviewThreadsSchema>) {
	return {
		...(query.states ? { states: query.states } : {}),
		...(query.changeSetId !== undefined ? { changeSetId: query.changeSetId } : {}),
		...(query.anchorKind !== undefined && query.anchorId !== undefined ? { anchor: { [query.anchorKind]: query.anchorId, ...(query.anchorRow === undefined ? {} : { row: query.anchorRow }) } } : {}),
		...(query.blocking !== undefined ? { blocking: query.blocking } : {}),
		...(query.archiveHeld !== undefined ? { archiveHeld: query.archiveHeld } : {}),
		...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
		...(query.limit !== undefined ? { limit: query.limit } : {}),
	}
}

export type HttpReviewServices = Readonly<{ reviews: () => ReviewService }>

const defaults: HttpReviewServices = { reviews: () => getServerRuntime().reviews }

function single(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined
}

export function listReviewThreadsForHttp(event: H3Event, services: HttpReviewServices = defaults) {
	const raw = getQuery(event)
	const states = single(raw.states)
	const blocking = single(raw.blocking)
	const archiveHeld = single(raw.archiveHeld)
	const limit = single(raw.limit)
	const parsed = projectQuery(event, listReviewThreadsSchema, {
		states: states === undefined ? raw.states : states.split(','),
		changeSetId: raw.changeSetId,
		anchorKind: raw.anchorKind,
		anchorId: raw.anchorId,
		anchorRow: raw.anchorRow,
		blocking: blocking === 'true' ? true : blocking === 'false' ? false : raw.blocking,
		archiveHeld: archiveHeld === 'true' ? true : archiveHeld === 'false' ? false : raw.archiveHeld,
		cursor: raw.cursor,
		limit: limit !== undefined && /^\d+$/u.test(limit) ? Number(limit) : raw.limit,
	})
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, actor => services.reviews().list(routeParam(event, 'slug'), actor, reviewListQuery(parsed.data)))
}

export async function openReviewThreadForHttp(event: H3Event, services: HttpReviewServices = defaults) {
	const parsed = await projectPayload(event, openReviewThreadSchema)
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, actor => services.reviews().open(routeParam(event, 'slug'), parsed.data, actor), 201)
}

export function getReviewThreadForHttp(event: H3Event, services: HttpReviewServices = defaults) {
	const raw = getQuery(event)
	const limit = single(raw.limit)
	const parsed = projectQuery(event, reviewMessagePageSchema, { cursor: raw.cursor, limit: limit !== undefined && /^\d+$/u.test(limit) ? Number(limit) : raw.limit })
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, actor => services.reviews().get(routeParam(event, 'slug'), routeParam(event, 'threadId'), actor, parsed.data))
}

export async function replyReviewThreadForHttp(event: H3Event, services: HttpReviewServices = defaults) {
	const parsed = await projectPayload(event, replyReviewThreadSchema)
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, actor => services.reviews().reply(routeParam(event, 'slug'), routeParam(event, 'threadId'), parsed.data, actor), 201)
}

export function transitionReviewThreadForHttp(target: 'ready' | 'resolve' | 'dismiss' | 'reopen') {
	return async (event: H3Event, services: HttpReviewServices = defaults) => {
		const parsed = await projectPayload(event, target === 'resolve' ? resolveSchema : reviewTransitionSchema)
		if (!parsed.ok) return parsed.response
		return runProjectRoute(event, (actor) => {
			const reviews = services.reviews()
			const run = target === 'ready' ? reviews.markReady : target === 'resolve' ? reviews.resolve : target === 'reopen' ? reviews.reopen : reviews.dismiss
			return run(routeParam(event, 'slug'), routeParam(event, 'threadId'), parsed.data, actor)
		})
	}
}

export async function setReviewThreadBlockingForHttp(event: H3Event, services: HttpReviewServices = defaults) {
	const parsed = await projectPayload(event, blockingSchema)
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, actor => services.reviews().setBlocking(routeParam(event, 'slug'), routeParam(event, 'threadId'), parsed.data, actor))
}

/** 路徑上的訊息位置（十進位）；不合法時是 -1，由服務回應 `review.invalid_input`。 */
function positionParam(event: H3Event): number {
	const raw = routeParam(event, 'position')
	return /^(?:0|[1-9]\d{0,8})$/u.test(raw) ? Number(raw) : -1
}

export async function editReviewMessageForHttp(event: H3Event, services: HttpReviewServices = defaults) {
	const parsed = await projectPayload(event, editSchema)
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, actor => services.reviews().editMessage(routeParam(event, 'slug'), routeParam(event, 'threadId'), positionParam(event), parsed.data, actor))
}

export function removeReviewMessageForHttp(event: H3Event, services: HttpReviewServices = defaults) {
	return runProjectRoute(event, actor => services.reviews().removeMessage(routeParam(event, 'slug'), routeParam(event, 'threadId'), positionParam(event), actor))
}

export async function editReviewDecisionForHttp(event: H3Event, services: HttpReviewServices = defaults) {
	const parsed = await projectPayload(event, editSchema)
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, actor => services.reviews().editDecision(routeParam(event, 'slug'), routeParam(event, 'threadId'), parsed.data, actor))
}

export function removeReviewDecisionForHttp(event: H3Event, services: HttpReviewServices = defaults) {
	return runProjectRoute(event, actor => services.reviews().removeDecision(routeParam(event, 'slug'), routeParam(event, 'threadId'), actor))
}

export async function openImpactThreadForHttp(event: H3Event, services: HttpReviewServices = defaults) {
	const parsed = await projectPayload(event, openImpactThreadSchema)
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, actor => services.reviews().openImpact(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), parsed.data, actor), 201)
}

export function getImpactConfirmationsForHttp(event: H3Event, services: HttpReviewServices = defaults) {
	return runProjectRoute(event, actor => services.reviews().impactConfirmations(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor))
}
