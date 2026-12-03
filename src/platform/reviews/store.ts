import type { Kysely, Selectable } from 'kysely'

import { generateUuidV7 } from '../../domain/uuid-v7'
import type { PlatformSchema, ReviewMessagesTable, ReviewThreadsTable } from '../database/schema'
import { lockLiveProject } from '../projects/operation-log'
import { loadMentions, recordMentions, type MentionRecord, type MentionTarget, type RecordedMentions } from './mentions'
import { ACTIVE_REVIEW_STATES, REVIEW_THREAD_KIND, type ReviewAnchorKind, type ReviewMessageKind, type ReviewThreadState, type SeenAnchor } from './threads'

/**
 * 進行中的 Review 留言串的資料（P1-10；27 §4 第 1、2 點，D72、D73）。誰能做什麼由 `src/server/projects/reviews.ts` 判斷；這裡只負責
 * 存取，以及「狀態改變和新增訊息在同一個交易」。
 *
 * - 新增訊息先更新留言串那一列（拿到那一列的鎖），位置是 `message_count`；同一個留言串的訊息依序寫入，`(thread_id, position)`
 *   不重複。
 * - 狀態和阻擋性的改變帶「目前必須是哪些狀態」：條件不成立時什麼都不寫，回傳目前的留言串（並行的 resolve 只有一個成功）。
 * - 專案不存在或正在刪除時不寫（和刪除專案的交易依序執行，`lockLiveProject`）。
 * - 訊息帶 mention 時，同一個交易記下 mention、展開成收件匣的通知（P1-12，`mentions.ts`）；對象不對時整個交易回復。
 */

export type ReviewAuthor = Readonly<{
	accountId: string
	/** `''`、`agent-token:<id>` 或 `personal-token:<id>`（D129）。 */
	via: string
	displayName: string
	tokenName: string | null
	agent: boolean
}>

/** 訊息看到的版本（27 §4 第 2 點）。 */
export type ReviewSeen = Readonly<{
	changeSetId: string | null
	branch: string | null
	commit: string
	writeSequence: number | null
	/** 錨定在變更集上時是 null。 */
	anchor: SeenAnchor | null
	digest: string | null
}>

export type ReviewThreadRecord = Readonly<{
	id: string
	projectId: string
	kind: string
	anchorKind: ReviewAnchorKind
	anchorId: string
	anchorNodeKind: string
	state: ReviewThreadState
	blocking: boolean
	changeSetId: string | null
	openedBranch: string | null
	openedBy: string
	openedVia: string
	openedByAgent: boolean
	messageCount: number
	closedAt: number | null
	closedBy: string | null
	createdAt: number
	updatedAt: number
}>

export type ReviewMessageRecord = Readonly<{
	id: string
	threadId: string
	position: number
	kind: ReviewMessageKind
	body: string
	state: ReviewThreadState | null
	blocking: boolean | null
	author: ReviewAuthor
	seen: ReviewSeen | null
	createdAt: number
}>

export type NewReviewMessage = Readonly<{
	kind: ReviewMessageKind
	body: string
	author: ReviewAuthor
	seen: ReviewSeen | null
	state?: ReviewThreadState
	blocking?: boolean
	/** mention 的對象（P1-12，`mentions.ts`）：和訊息在同一個交易記下、展開成收件匣的通知。 */
	mentions?: readonly MentionTarget[]
}>

export type NewReviewThread = Readonly<{
	projectId: string
	anchorKind: ReviewAnchorKind
	anchorId: string
	anchorNodeKind: string
	blocking: boolean
	changeSetId: string | null
	openedBranch: string | null
	opener: ReviewAuthor
	/** 第一則留言。 */
	body: string
	seen: ReviewSeen
	/** 第一則留言 mention 的對象（P1-12）。 */
	mentions?: readonly MentionTarget[]
}>

/** 狀態或阻擋性的改變：目前的狀態必須是 `from` 之一（阻擋性另外必須和 `blocking` 不同），否則不寫。 */
export type ReviewThreadChange = Readonly<{
	from: readonly ReviewThreadState[]
	state?: ReviewThreadState
	blocking?: boolean
	/** 定案（resolve、dismiss）的人。 */
	closedBy?: string
}>

export type ReviewThreadFilter = Readonly<{
	states?: readonly ReviewThreadState[]
	/** 屬於這個變更集的（D126）。 */
	changeSetId?: string
	anchor?: Readonly<{ kind: ReviewAnchorKind; id: string }>
	blocking?: boolean
	/** 上一頁最後一個留言串的 ID（依 ID 排序，UUIDv7 大致是建立的順序）。 */
	after?: string
	limit: number
}>

type ThreadRow = Selectable<ReviewThreadsTable>
type MessageRow = Selectable<ReviewMessagesTable>

function threadOf(row: ThreadRow): ReviewThreadRecord {
	return Object.freeze({
		id: row.id,
		projectId: row.project_id,
		kind: row.kind,
		anchorKind: row.anchor_kind as ReviewAnchorKind,
		anchorId: row.anchor_id,
		anchorNodeKind: row.anchor_node_kind,
		state: row.state as ReviewThreadState,
		blocking: Number(row.blocking) === 1,
		changeSetId: row.change_set_id,
		openedBranch: row.opened_branch,
		openedBy: row.opened_by,
		openedVia: row.opened_via,
		openedByAgent: Number(row.opened_by_agent) === 1,
		messageCount: Number(row.message_count),
		closedAt: row.closed_at === null ? null : Number(row.closed_at),
		closedBy: row.closed_by,
		createdAt: Number(row.created_at),
		updatedAt: Number(row.updated_at),
	})
}

function messageOf(row: MessageRow): ReviewMessageRecord {
	return Object.freeze({
		id: row.id,
		threadId: row.thread_id,
		position: Number(row.position),
		kind: row.kind as ReviewMessageKind,
		body: row.body,
		state: row.state as ReviewThreadState | null,
		blocking: row.blocking === null ? null : Number(row.blocking) === 1,
		author: Object.freeze({ accountId: row.author_account_id, via: row.author_via, displayName: row.author_name, tokenName: row.author_token_name, agent: Number(row.author_agent) === 1 }),
		seen: row.seen_commit === null
			? null
			: Object.freeze({ changeSetId: row.seen_change_set_id, branch: row.seen_branch, commit: row.seen_commit, writeSequence: row.seen_write_sequence === null ? null : Number(row.seen_write_sequence), anchor: row.seen_anchor as SeenAnchor | null, digest: row.seen_digest }),
		createdAt: Number(row.created_at),
	})
}

function messageRow(projectId: string, threadId: string, position: number, message: NewReviewMessage, now: number): MessageRow {
	return {
		id: generateUuidV7(),
		thread_id: threadId,
		project_id: projectId,
		position,
		kind: message.kind,
		body: message.body,
		state: message.state ?? null,
		blocking: message.blocking === undefined ? null : message.blocking ? 1 : 0,
		author_account_id: message.author.accountId,
		author_via: message.author.via,
		author_name: message.author.displayName,
		author_token_name: message.author.tokenName,
		author_agent: message.author.agent ? 1 : 0,
		seen_change_set_id: message.seen?.changeSetId ?? null,
		seen_branch: message.seen?.branch ?? null,
		seen_commit: message.seen?.commit ?? null,
		seen_write_sequence: message.seen?.writeSequence ?? null,
		seen_anchor: message.seen?.anchor ?? null,
		seen_digest: message.seen?.digest ?? null,
		created_at: now,
	}
}

export class ReviewThreadStore {
	readonly #db: Kysely<PlatformSchema>
	readonly #now: () => number

	constructor(options: Readonly<{ db: Kysely<PlatformSchema>; now?: () => number }>) {
		this.#db = options.db
		this.#now = options.now ?? Date.now
	}

	/** 開一個留言串和它的第一則留言。專案不存在或正在刪除時回傳 undefined。 */
	async open(input: NewReviewThread): Promise<Readonly<{ thread: ReviewThreadRecord; message: ReviewMessageRecord } & RecordedMentions> | undefined> {
		const now = this.#now()
		const id = generateUuidV7()
		const row: ThreadRow = {
			id,
			project_id: input.projectId,
			kind: REVIEW_THREAD_KIND,
			anchor_kind: input.anchorKind,
			anchor_id: input.anchorId,
			anchor_node_kind: input.anchorNodeKind,
			state: 'open',
			blocking: input.blocking ? 1 : 0,
			change_set_id: input.changeSetId,
			opened_branch: input.openedBranch,
			opened_by: input.opener.accountId,
			opened_via: input.opener.via,
			opened_by_agent: input.opener.agent ? 1 : 0,
			message_count: 1,
			closed_at: null,
			closed_by: null,
			created_at: now,
			updated_at: now,
		}
		const message = messageRow(input.projectId, id, 0, { kind: 'comment', body: input.body, author: input.opener, seen: input.seen }, now)
		return this.#db.transaction().execute(async (trx) => {
			if (!await lockLiveProject(trx, input.projectId)) return undefined
			await trx.insertInto('review_threads').values(row).execute()
			await trx.insertInto('review_messages').values(message).execute()
			const recorded = await recordMentions(trx, { projectId: input.projectId, threadId: id, messageId: message.id, author: input.opener, targets: input.mentions ?? [], now })
			return { thread: threadOf(row), message: messageOf(message), ...recorded }
		})
	}

	async get(projectId: string, id: string): Promise<ReviewThreadRecord | undefined> {
		const row = await this.#db.selectFrom('review_threads').selectAll().where('project_id', '=', projectId).where('id', '=', id).executeTakeFirst()
		return row ? threadOf(row) : undefined
	}

	/** 訊息依位置排列；`after` 是上一頁最後一則的位置，`limit` 是這一頁最多幾則（沒給時全部）。 */
	async messages(projectId: string, threadId: string, page: Readonly<{ after?: number; limit?: number }> = {}): Promise<readonly ReviewMessageRecord[]> {
		let query = this.#db.selectFrom('review_messages').selectAll().where('project_id', '=', projectId).where('thread_id', '=', threadId)
		if (page.after !== undefined) query = query.where('position', '>', page.after)
		query = query.orderBy('position')
		if (page.limit !== undefined) query = query.limit(page.limit)
		return (await query.execute()).map(messageOf)
	}

	/** 這些留言串（找不到的不列）。 */
	async threadsByIds(projectId: string, ids: readonly string[]): Promise<readonly ReviewThreadRecord[]> {
		if (ids.length === 0) return []
		return (await this.#db.selectFrom('review_threads').selectAll().where('project_id', '=', projectId).where('id', 'in', [...ids]).execute()).map(threadOf)
	}

	/** 這些訊息（找不到的不列）。 */
	async messagesByIds(projectId: string, ids: readonly string[]): Promise<readonly ReviewMessageRecord[]> {
		if (ids.length === 0) return []
		return (await this.#db.selectFrom('review_messages').selectAll().where('project_id', '=', projectId).where('id', 'in', [...ids]).execute()).map(messageOf)
	}

	/** 這些訊息 mention 的對象（P1-12）。 */
	mentionsOf(projectId: string, messageIds: readonly string[]): Promise<ReadonlyMap<string, readonly MentionRecord[]>> {
		return loadMentions(this.#db, projectId, messageIds)
	}

	async list(projectId: string, filter: ReviewThreadFilter): Promise<readonly ReviewThreadRecord[]> {
		let query = this.#db.selectFrom('review_threads').selectAll().where('project_id', '=', projectId)
		if (filter.states !== undefined) query = query.where('state', 'in', [...filter.states])
		if (filter.changeSetId !== undefined) query = query.where('change_set_id', '=', filter.changeSetId)
		if (filter.anchor !== undefined) query = query.where('anchor_kind', '=', filter.anchor.kind).where('anchor_id', '=', filter.anchor.id)
		if (filter.blocking !== undefined) query = query.where('blocking', '=', filter.blocking ? 1 : 0)
		if (filter.after !== undefined) query = query.where('id', '>', filter.after)
		return (await query.orderBy('id').limit(filter.limit).execute()).map(threadOf)
	}

	/**
	 * 擋這個變更集 merge 的留言串（27 §3、D126、22 §3）：屬於這個變更集、阻擋性、人開的、狀態是 `open` 或 `ready`。只有一般的
	 * 留言串；P1-14 的影響確認串另外檢查。
	 */
	async mergeBlockers(projectId: string, changeSetId: string): Promise<readonly ReviewThreadRecord[]> {
		return (await this.#db.selectFrom('review_threads').selectAll()
			.where('project_id', '=', projectId)
			.where('change_set_id', '=', changeSetId)
			.where('kind', '=', REVIEW_THREAD_KIND)
			.where('blocking', '=', 1)
			.where('opened_by_agent', '=', 0)
			.where('state', 'in', [...ACTIVE_REVIEW_STATES])
			.orderBy('id')
			.execute()).map(threadOf)
	}

	/**
	 * 新增一則訊息；給了 `change` 時同一個交易改狀態或阻擋性。留言串不在、專案正在刪除時回傳 `{ ok: false }`（沒有 `thread`）；
	 * `change` 的條件不成立時什麼都不寫，回傳目前的留言串。
	 */
	async append(projectId: string, threadId: string, message: NewReviewMessage, change?: ReviewThreadChange): Promise<Readonly<{ ok: true; thread: ReviewThreadRecord; message: ReviewMessageRecord } & RecordedMentions> | Readonly<{ ok: false; thread?: ReviewThreadRecord }>> {
		const now = this.#now()
		return this.#db.transaction().execute(async (trx) => {
			if (!await lockLiveProject(trx, projectId)) return { ok: false as const }
			// 先更新那一列：拿到留言串的鎖，之後讀到的狀態和位置在這個交易裡不會再變。
			const touched = await trx.updateTable('review_threads').set({ updated_at: now }).where('project_id', '=', projectId).where('id', '=', threadId).executeTakeFirst()
			if (Number(touched.numUpdatedRows) === 0) return { ok: false as const }
			const current = threadOf((await trx.selectFrom('review_threads').selectAll().where('id', '=', threadId).executeTakeFirstOrThrow()))
			if (change) {
				const allowed = change.from.includes(current.state) && (change.blocking === undefined || change.blocking !== current.blocking)
				if (!allowed) throw new UnchangedThread(current)
			}
			const row = messageRow(projectId, threadId, current.messageCount, message, now)
			await trx.insertInto('review_messages').values(row).execute()
			const recorded = await recordMentions(trx, { projectId, threadId, messageId: row.id, author: message.author, targets: message.mentions ?? [], now })
			await trx.updateTable('review_threads').set({
				message_count: current.messageCount + 1,
				...(change?.state !== undefined ? { state: change.state } : {}),
				...(change?.blocking !== undefined ? { blocking: change.blocking ? 1 : 0 } : {}),
				...(change?.closedBy !== undefined ? { closed_at: now, closed_by: change.closedBy } : {}),
			}).where('id', '=', threadId).execute()
			const thread = threadOf((await trx.selectFrom('review_threads').selectAll().where('id', '=', threadId).executeTakeFirstOrThrow()))
			return { ok: true as const, thread, message: messageOf(row), ...recorded }
		}).catch((error: unknown) => {
			// 條件不成立：交易已經回復（連同更新的 `updated_at`）。
			if (error instanceof UnchangedThread) return { ok: false as const, thread: error.thread }
			throw error
		})
	}
}

/** `append` 的條件不成立時用來回復交易。 */
class UnchangedThread extends Error {
	readonly thread: ReviewThreadRecord

	constructor(thread: ReviewThreadRecord) {
		super('The review thread did not change.')
		this.thread = thread
	}
}

/** 刪除專案時刪掉它的留言串和訊息（29 §7：資料庫裡進行中的留言串一併刪除；`lifecycle.ts` 的 `deleteTables`）。 */
export async function deleteProjectReviewRows(trx: Kysely<PlatformSchema>, projectId: string): Promise<void> {
	await trx.deleteFrom('review_messages').where('project_id', '=', projectId).execute()
	await trx.deleteFrom('review_threads').where('project_id', '=', projectId).execute()
}
