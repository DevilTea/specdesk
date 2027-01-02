import { isUuidV7 } from '../../domain/uuid-v7'
import { mentionKey, type InboxItemRecord, type InboxSelection, type InboxStore } from '../../platform/reviews/mentions'
import { ReviewError } from '../../platform/reviews/threads'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import { projectRefusal, ProjectStateError } from '../../platform/projects/state'
import type { TokenService } from '../../platform/projects/tokens'
import type { ReviewMessageView, ReviewService, ReviewThreadView } from './reviews'

/**
 * 收件匣（P1-12；27 §5、D150、24 §1）：mention 到自己的訊息和未讀數量。資料在平台資料庫（`src/platform/reviews/mentions.ts`），
 * 留言時帶 mention 的規則在 `reviews.ts`。
 *
 * - **範圍**：每個帳號在每個專案各有一個收件匣，和其他專案的 API 一樣在 `/api/projects/:slug/*` 底下（token 只屬於一個專案，D123）。
 *   跨專案的總覽不在這個工作項目。
 * - **誰的收件匣**：操作的人自己的；透過 token 時是 token 的擁有者（Agent 是人的工具，D18）。不是成員、token 失效時一律
 *   `project.not_found`。只列出成為成員之後收到的通知（移出專案再加入時，之前的不會回來）。
 * - **讀取**（{@link InboxService.list}、{@link InboxService.unreadCount}）：所有成員和他們的 token，Agent token 也可以（24 §1「讀取
 *   收件匣」）；依 ID 由新到舊分頁；未讀數量是還沒讀的通知數。讀取不會把通知標成已讀。
 * - **標成已讀或未讀**（{@link InboxService.mark}）：人自己（Workbench，或權限不是空的個人 token）；Agent token 不行
 *   （`review.inbox_agent_not_allowed`），通知是給擁有者本人的，Agent 讀過不代表人看過。範圍是指定的通知、一個留言串的全部通知，或
 *   收件匣的全部；回傳改變了幾則和新的未讀數量。
 * - **專案狀態**（29 §8）：讀取和標成已讀都照 `content.read`：封存和認證失效時照常，設定中和未初始化時關閉。標成已讀只改這個人自己的
 *   紀錄，不是規格內容，也不影響別人看到的東西。
 * - **歸檔之後**（P1-11）：通知用「留言串 ID + 位置」指向訊息，留言串歸檔、從資料庫刪掉之後照樣留著，從歸檔分支讀訊息
 *   （`ReviewService.messagesAt`）。讀不到時那一項是 `content: 'unavailable'`，照樣算未讀、可以標成已讀。標記刪除的訊息照樣列出，
 *   內容是空的、帶 `deleted`；歸檔前撤回的訊息，通知已經刪掉。
 * - **mention 的對象**（{@link InboxService.mentionTargets}）：目前的成員和職責，給 Agent 查 `mentions` 要填的 ID（Workbench 用成員和
 *   職責的 API）。
 */

export const DEFAULT_INBOX_LIMIT = 50
export const MAX_INBOX_LIMIT = 100
/** 一次標成已讀或未讀的通知數上限。 */
export const MAX_INBOX_MARK_IDS = 100

/** 列表上的留言串：不帶影響確認串的資料（`impact`，一串可能有幾百 KB），要看時讀那一個留言串。 */
export type InboxThreadView = Omit<ReviewThreadView, 'impact'>

export type InboxItemView = Readonly<{
	id: string
	read: boolean
	readAt: string | null
	createdAt: string
	/** 為什麼收到：直接 mention（`direct`），或經由哪些職責（`roleIds`，送出當下擁有的）。 */
	reasons: Readonly<{ direct: boolean; roleIds: readonly string[] }>
	/** 訊息在哪裡：留言串 ID 和位置（歸檔前後都一樣）。 */
	threadId: string
	position: number
	/** `available`：帶留言串和訊息；`unavailable`：訊息現在讀不到（例如歸檔分支暫時讀不到），`thread`、`message` 是 null。 */
	content: 'available' | 'unavailable'
	thread: InboxThreadView | null
	message: ReviewMessageView | null
}>

export type InboxPage = Readonly<{ items: readonly InboxItemView[]; unreadCount: number; nextCursor?: string }>
export type InboxQuery = Readonly<{ unread?: boolean; cursor?: string; limit?: number }>
export type InboxMarkInput = Readonly<{ ids?: unknown; threadId?: unknown; all?: unknown; read?: unknown }>

export type MentionTargets = Readonly<{
	members: readonly Readonly<{ accountId: string; username: string; displayName: string }>[]
	roles: readonly Readonly<{ roleId: string; name: string }>[]
}>

export type InboxService = Readonly<{
	list(idOrSlug: string, actor: ProjectActor, query?: InboxQuery): Promise<InboxPage>
	unreadCount(idOrSlug: string, actor: ProjectActor): Promise<Readonly<{ unreadCount: number }>>
	mark(idOrSlug: string, actor: ProjectActor, input: InboxMarkInput): Promise<Readonly<{ updated: number; unreadCount: number }>>
	mentionTargets(idOrSlug: string, actor: ProjectActor): Promise<MentionTargets>
}>

export type InboxServiceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	/** 讀訊息和留言串（資料庫或歸檔分支，`ReviewService.messagesAt`）。 */
	reviews: () => ReviewService
	inbox: () => Promise<InboxStore>
	tokens?: () => Promise<TokenService>
}>

type Reader = Readonly<{ projectId: string; accountId: string; agent: boolean; token: boolean; permissions: readonly string[] }>

function withoutImpact(thread: ReviewThreadView): InboxThreadView {
	const rest: { -readonly [K in keyof ReviewThreadView]: ReviewThreadView[K] } = { ...thread }
	delete rest.impact
	return rest
}

const iso = (value: number): string => new Date(value).toISOString()

function invalid(message: string): ReviewError {
	return new ReviewError('review.invalid_input', message)
}

export function createInboxService(options: InboxServiceOptions): InboxService {
	const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')

	/** 操作的人和他在這個專案的身分（每次讀資料庫；token 重新計算，22 §1.2），並確認專案狀態開放讀取。 */
	async function begin(idOrSlug: string, actor: ProjectActor): Promise<Reader> {
		const projects = await options.projects()
		const project = await projects.findProject(idOrSlug)
		if (!project || actor.kind !== 'account') throw notFound()
		let reader: Reader
		if (actor.via) {
			// `recheck` 也確認 token 屬於這個專案（別的專案的 token 一律失效）。
			if (!options.tokens) throw notFound()
			const checked = await (await options.tokens()).recheck(actor.via.tokenId, project.id)
			if (!checked.ok) throw notFound()
			reader = { projectId: project.id, accountId: checked.identity.account.id, agent: checked.identity.type === 'agent', token: true, permissions: checked.identity.permissions }
		}
		else {
			const membership = await projects.membership(project.id, actor.accountId)
			if (!membership) throw notFound()
			reader = { projectId: project.id, accountId: actor.accountId, agent: false, token: false, permissions: membership.permissions }
		}
		const state = await projects.projectState(project.id)
		if (!state || state.deleted) throw notFound()
		const refusal = projectRefusal(state, 'content.read')
		if (refusal) throw new ProjectStateError(refusal)
		return reader
	}

	async function views(projectId: string, items: readonly InboxItemRecord[]): Promise<InboxItemView[]> {
		const found = await options.reviews().messagesAt(projectId, items.map(item => ({ threadId: item.threadId, position: item.position })))
		return items.map((item) => {
			const at = found.get(mentionKey(item.threadId, item.position))
			return Object.freeze({
				id: item.id,
				read: item.readAt !== null,
				readAt: item.readAt === null ? null : iso(item.readAt),
				createdAt: iso(item.createdAt),
				reasons: Object.freeze({ direct: item.direct, roleIds: item.viaRoles }),
				threadId: item.threadId,
				position: item.position,
				content: at ? 'available' as const : 'unavailable' as const,
				thread: at ? withoutImpact(at.thread) : null,
				message: at?.message ?? null,
			})
		})
	}

	/** 標成已讀或未讀的範圍：`ids`、`threadId`、`all: true` 剛好一個。 */
	function selectionOf(input: InboxMarkInput): InboxSelection {
		const given = [input.ids !== undefined, input.threadId !== undefined, input.all !== undefined].filter(Boolean).length
		if (given !== 1) throw invalid('Give exactly one of ids (inbox item IDs), threadId (every item of that thread) or all: true.')
		if (input.ids !== undefined) {
			if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > MAX_INBOX_MARK_IDS || input.ids.some(id => typeof id !== 'string' || !isUuidV7(id)))
				throw invalid(`ids lists 1 to ${MAX_INBOX_MARK_IDS} inbox item IDs.`)
			return { ids: [...new Set(input.ids as string[])] }
		}
		if (input.threadId !== undefined) {
			if (typeof input.threadId !== 'string' || !isUuidV7(input.threadId)) throw invalid('threadId is the ID of a review thread.')
			return { threadId: input.threadId }
		}
		if (input.all !== true) throw invalid('all is true.')
		return { all: true }
	}

	return Object.freeze({
		async list(idOrSlug: string, actor: ProjectActor, query: InboxQuery = {}) {
			const reader = await begin(idOrSlug, actor)
			const limit = Math.min(Math.max(query.limit ?? DEFAULT_INBOX_LIMIT, 1), MAX_INBOX_LIMIT)
			if (query.cursor !== undefined && !isUuidV7(query.cursor)) throw invalid('cursor is the nextCursor of the previous page.')
			const inbox = await options.inbox()
			const found = await inbox.list(reader.projectId, reader.accountId, {
				...(query.unread !== undefined ? { unread: query.unread } : {}),
				...(query.cursor !== undefined ? { before: query.cursor } : {}),
				limit: limit + 1,
			})
			const shown = found.slice(0, limit)
			return {
				items: await views(reader.projectId, shown),
				unreadCount: await inbox.unreadCount(reader.projectId, reader.accountId),
				...(found.length > limit ? { nextCursor: shown.at(-1)!.id } : {}),
			}
		},

		async unreadCount(idOrSlug: string, actor: ProjectActor) {
			const reader = await begin(idOrSlug, actor)
			return { unreadCount: await (await options.inbox()).unreadCount(reader.projectId, reader.accountId) }
		},

		async mark(idOrSlug: string, actor: ProjectActor, input: InboxMarkInput) {
			const reader = await begin(idOrSlug, actor)
			if (reader.agent) throw new ReviewError('review.inbox_agent_not_allowed', 'Agent tokens read the inbox but do not mark it: the notifications are for the person who owns the token, who marks them read in the Workbench.')
			// 透過 token 改東西：token 目前有效的權限不能是空的（22 §1.2：權限是空的 token 只能讀〔推得：D198〕，和留言相同）。
			if (reader.token && reader.permissions.length === 0)
				throw new ProjectError('auth.scope_denied', 'This token has no permission in effect, so it only reads (22 §1.2).', { requiredKeys: [] })
			const selection = selectionOf(input)
			if (input.read !== undefined && typeof input.read !== 'boolean') throw invalid('read is true (mark read, the default) or false (mark unread).')
			const inbox = await options.inbox()
			const updated = await inbox.mark(reader.projectId, reader.accountId, selection, input.read !== false)
			return { updated, unreadCount: await inbox.unreadCount(reader.projectId, reader.accountId) }
		},

		async mentionTargets(idOrSlug: string, actor: ProjectActor) {
			const reader = await begin(idOrSlug, actor)
			const projects = await options.projects()
			const members = (await projects.listMembers(reader.projectId, actor)).filter(member => member.active)
			const roles = await projects.listRoles(reader.projectId, actor)
			return {
				members: members.map(member => ({ accountId: member.accountId, username: member.username, displayName: member.displayName })),
				roles: roles.map(role => ({ roleId: role.id, name: role.name })),
			}
		},
	})
}
