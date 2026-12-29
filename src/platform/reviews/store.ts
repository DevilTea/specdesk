import type { Kysely, Selectable } from 'kysely'

import { generateUuidV7 } from '../../domain/uuid-v7'
import { recordProjectOperation, type AuditActor, type AuditEventInput } from '../accounts/audit'
import { isUniqueViolation } from '../accounts/service'
import type { PlatformSchema, ReviewDecisionsTable, ReviewMessagesTable, ReviewThreadsTable, ReviewTombstonesTable } from '../database/schema'
import { lockLiveProject, lockLiveProjectState } from '../projects/operation-log'
import type { ProjectStateFlags } from '../projects/state'
import { chunkedByThread, deleteThreadMentions, forgetMessageMentions, loadMentions, mentionKey, recordMentions, redactMessageMentions, type MentionRecord, type MentionTarget, type MessageRef, type RecordedMentions } from './mentions'
import { ARCHIVE_THREAD_MAX_MESSAGES, messageFilePath, threadFilePath } from './archive-format'
import { decisionBindingJson, decisionBindingOfColumn, type DecisionBinding } from './decision-binding'
import { impactThreadJson, type ImpactThreadData } from './impact-threads'
import { ACTIVE_REVIEW_STATES, FINALIZED_REVIEW_STATES, IMPACT_THREAD_KIND, REVIEW_THREAD_KIND, type ReviewAnchorKind, type ReviewMessageKind, type ReviewThreadState, type SeenAnchor } from './threads'

/**
 * 進行中的 Review 留言串的資料（P1-10、P1-11；27 §4 第 1、2、4、6 點，D72、D73、D75、D76）。誰能做什麼由
 * `src/server/projects/reviews.ts` 判斷；這裡只負責存取，以及「狀態改變和新增訊息在同一個交易」。
 *
 * - 新增訊息先更新留言串那一列（拿到那一列的鎖），位置是 `message_count`；同一個留言串的訊息依序寫入，`(thread_id, position)`
 *   不重複。
 * - 狀態和阻擋性的改變帶「目前必須是哪些狀態」：條件不成立時什麼都不寫，回傳目前的留言串（並行的 resolve 只有一個成功）。resolve 時
 *   記錄的 Decision 和狀態改變在同一個交易（D76）。
 * - 修改和撤回（D75）也先更新留言串那一列，在拿到鎖之後交給呼叫端判斷（{@link ReviewThreadStore.mutateMessage}）：歸檔開始時同樣
 *   先寫上留言串那一列（{@link ReviewThreadStore.claimArchive}），所以兩者依序執行，歸檔讀到的內容之後不會再被修改。
 * - 歸檔落地之後，留言串、訊息、Decision 和刪除標記整個刪掉（{@link ReviewThreadStore.finishArchive}，D72）；之後從歸檔分支讀。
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
	/** 錨定在例子表的列上時的列 ID（W-03f，27 §3、D357）；其他是 null。 */
	anchorRow: string | null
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
	/** 正在進行的歸檔（P1-11）。 */
	archiveClaim: string | null
	/** 上一次歸檔沒有自動歸檔它的原因（診斷碼）。 */
	archiveHeld: readonly string[] | null
	/** 內容已經在遠端的 Git 歷史裡（D292、D297，見 `schema.ts` 的 `archive_landed`）。 */
	archiveLanded: number | null
	/** 影響確認串的資料（P1-14，`impact-threads.ts`）；一般的留言串是 null。 */
	impact: ImpactThreadData | null
}>

export type ReviewMessageRecord = Readonly<{
	id: string
	threadId: string
	position: number
	kind: ReviewMessageKind
	/** 撤回的訊息是空字串。 */
	body: string
	state: ReviewThreadState | null
	blocking: boolean | null
	author: ReviewAuthor
	seen: ReviewSeen | null
	createdAt: number
	editedAt: number | null
	withdrawnAt: number | null
	/** 歸檔前被標記刪除、內容已經清掉的時間（D297）。 */
	redactedAt: number | null
}>

/** resolve 時記錄的 Decision（D76、D265）。 */
export type ReviewDecisionRecord = Readonly<{
	threadId: string
	body: string
	author: ReviewAuthor
	seen: ReviewSeen | null
	createdAt: number
	editedAt: number | null
	/** 歸檔前被標記刪除、說明已經清掉的時間（D297、D298）。 */
	redactedAt: number | null
	/** 種類和綁定（W-03h2，11 §7.4）；一般的 Decision 是 null。說明被標記刪除、修改時不變（D298）。 */
	binding: DecisionBinding | null
}>

export type NewReviewDecision = Readonly<{ body: string; author: ReviewAuthor; seen: ReviewSeen | null; binding?: DecisionBinding }>

/** 歸檔之後的刪除標記（D75），還沒寫進 Git 的。`targetPosition` 是 -1 時指 Decision。 */
export type ReviewTombstoneRecord = Readonly<{
	id: string
	threadId: string
	targetPosition: number
	author: ReviewAuthor
	createdAt: number
	/** 上一次歸檔沒有寫進 Git 的原因（診斷碼）。 */
	archiveHeld: readonly string[] | null
}>

/** Decision 的 `targetPosition`。 */
export const DECISION_TOMBSTONE_POSITION = -1

/** 修改或撤回：新的內容，或撤回（內容清成空字串）。 */
export type ReviewEdit = Readonly<{ body: string }> | Readonly<{ withdraw: true }>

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
	anchorRow?: string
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
	/** 系統自動 mention 的對象（P1-14：定案職責、上次確認的人），不算進使用者加的上限（`mentions.ts`）。 */
	systemMentions?: readonly MentionTarget[]
	/** 影響確認串（P1-14）：種類是 `impact`，帶它的資料。沒給時是一般的留言串。 */
	impact?: ImpactThreadData
}>

/** 狀態或阻擋性的改變：目前的狀態必須是 `from` 之一（阻擋性另外必須和 `blocking` 不同），否則不寫。 */
export type ReviewThreadChange = Readonly<{
	from: readonly ReviewThreadState[]
	state?: ReviewThreadState
	blocking?: boolean
	/** 定案（resolve、dismiss）的人。 */
	closedBy?: string
	/**
	 * 最後一則標成 `ready` 的訊息的位置必須還是這一則（Agent 退回 Agent 標的 ready 時，D288）：檢查之後有人退回再標成 ready 時不寫，
	 * 不會因此退回人標的 ready。
	 */
	lastReady?: number
	/** 影響確認串的新資料（P1-14：resolve 時記下確認，D151），和狀態改變在同一個交易寫入。 */
	impact?: ImpactThreadData
}>

export type ReviewThreadFilter = Readonly<{
	states?: readonly ReviewThreadState[]
	/** 屬於這個變更集的（D126）。 */
	changeSetId?: string
	/** true：上一次歸檔沒有自動歸檔的（留言串或它還沒寫進 Git 的刪除標記有 `archive_held`，D290）；false：都沒有的。 */
	archiveHeld?: boolean
	anchor?: Readonly<{ kind: ReviewAnchorKind; id: string; row?: string }>
	blocking?: boolean
	/** 上一頁最後一個留言串的 ID（依 ID 排序，UUIDv7 大致是建立的順序）。 */
	after?: string
	limit: number
}>

/** 子查詢用的欄位（寫成常數：Workbench 文案的檢查會把 `'x.y', ` 的字面值當成診斷碼）。 */
const TOMBSTONE_ID = 't.id' as const
const TOMBSTONE_THREAD = 't.thread_id' as const
const TOMBSTONE_PROJECT = 't.project_id' as const
const TOMBSTONE_HELD = 't.archive_held' as const
const THREAD_ID = 'review_threads.id' as const

type ThreadRow = Selectable<ReviewThreadsTable>
type MessageRow = Selectable<ReviewMessagesTable>
type DecisionRow = Selectable<ReviewDecisionsTable>
type TombstoneRow = Selectable<ReviewTombstonesTable>

function heldOf(raw: string | null): readonly string[] | null {
	if (raw === null) return null
	try {
		const parsed: unknown = JSON.parse(raw)
		return Array.isArray(parsed) ? Object.freeze(parsed.filter((item): item is string => typeof item === 'string')) : null
	}
	catch {
		return null
	}
}

function authorOfRow(row: Pick<MessageRow, 'author_account_id' | 'author_via' | 'author_name' | 'author_token_name' | 'author_agent'>): ReviewAuthor {
	return Object.freeze({ accountId: row.author_account_id, via: row.author_via, displayName: row.author_name, tokenName: row.author_token_name, agent: Number(row.author_agent) === 1 })
}

function seenOfRow(row: Pick<MessageRow, 'seen_change_set_id' | 'seen_branch' | 'seen_commit' | 'seen_write_sequence' | 'seen_anchor' | 'seen_digest'>): ReviewSeen | null {
	return row.seen_commit === null
		? null
		: Object.freeze({ changeSetId: row.seen_change_set_id, branch: row.seen_branch, commit: row.seen_commit, writeSequence: row.seen_write_sequence === null ? null : Number(row.seen_write_sequence), anchor: row.seen_anchor as SeenAnchor | null, digest: row.seen_digest })
}

function seenColumns(seen: ReviewSeen | null) {
	return {
		seen_change_set_id: seen?.changeSetId ?? null,
		seen_branch: seen?.branch ?? null,
		seen_commit: seen?.commit ?? null,
		seen_write_sequence: seen?.writeSequence ?? null,
		seen_anchor: seen?.anchor ?? null,
		seen_digest: seen?.digest ?? null,
	}
}

function authorColumns(author: ReviewAuthor) {
	return { author_account_id: author.accountId, author_via: author.via, author_name: author.displayName, author_token_name: author.tokenName, author_agent: author.agent ? 1 : 0 }
}

function decisionOf(row: DecisionRow): ReviewDecisionRecord {
	return Object.freeze({ threadId: row.thread_id, body: row.body, author: authorOfRow(row), seen: seenOfRow(row), createdAt: Number(row.created_at), editedAt: row.edited_at === null ? null : Number(row.edited_at), redactedAt: row.redacted_at === null ? null : Number(row.redacted_at), binding: decisionBindingOfColumn(row.binding) })
}

function tombstoneOf(row: TombstoneRow): ReviewTombstoneRecord {
	return Object.freeze({ id: row.id, threadId: row.thread_id, targetPosition: Number(row.target_position), author: authorOfRow(row), createdAt: Number(row.created_at), archiveHeld: heldOf(row.archive_held) })
}

function threadOf(row: ThreadRow): ReviewThreadRecord {
	return Object.freeze({
		id: row.id,
		projectId: row.project_id,
		kind: row.kind,
		anchorKind: row.anchor_kind as ReviewAnchorKind,
		anchorId: row.anchor_id,
		anchorRow: row.anchor_row ?? null,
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
		archiveClaim: row.archive_claim,
		archiveHeld: heldOf(row.archive_held),
		archiveLanded: row.archive_landed === null ? null : Number(row.archive_landed),
		// 只有這個檔案寫這一欄（`impactThreadJson`）。
		impact: row.impact === null ? null : JSON.parse(row.impact) as ImpactThreadData,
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
		author: authorOfRow(row),
		seen: seenOfRow(row),
		createdAt: Number(row.created_at),
		editedAt: row.edited_at === null ? null : Number(row.edited_at),
		withdrawnAt: row.withdrawn_at === null ? null : Number(row.withdrawn_at),
		redactedAt: row.redacted_at === null ? null : Number(row.redacted_at),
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
		...authorColumns(message.author),
		...seenColumns(message.seen),
		created_at: now,
		edited_at: null,
		withdrawn_at: null,
		redacted_at: null,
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
			kind: input.impact ? IMPACT_THREAD_KIND : REVIEW_THREAD_KIND,
			anchor_kind: input.anchorKind,
			anchor_id: input.anchorId,
			anchor_row: input.anchorRow ?? null,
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
			archive_claim: null,
			archive_held: null,
			archive_landed: null,
			impact: input.impact ? JSON.stringify(impactThreadJson(input.impact)) : null,
		}
		const message = messageRow(input.projectId, id, 0, { kind: 'comment', body: input.body, author: input.opener, seen: input.seen }, now)
		return this.#db.transaction().execute(async (trx) => {
			if (!await lockLiveProject(trx, input.projectId)) return undefined
			await trx.insertInto('review_threads').values(row).execute()
			await trx.insertInto('review_messages').values(message).execute()
			const recorded = await recordMentions(trx, { projectId: input.projectId, threadId: id, position: 0, author: input.opener, targets: input.mentions ?? [], ...(input.systemMentions ? { systemTargets: input.systemMentions } : {}), now })
			return { thread: threadOf(row), message: messageOf(message), ...recorded }
		})
	}

	async get(projectId: string, id: string): Promise<ReviewThreadRecord | undefined> {
		const row = await this.#db.selectFrom('review_threads').selectAll().where('project_id', '=', projectId).where('id', '=', id).executeTakeFirst()
		return row ? threadOf(row) : undefined
	}

	/** 最後一次把狀態改成 `state` 的訊息（沒有時是 undefined）：退回 `ready` 時看是誰標的（D288）。 */
	async lastStateChange(projectId: string, threadId: string, state: ReviewThreadState): Promise<ReviewMessageRecord | undefined> {
		const row = await this.#db.selectFrom('review_messages').selectAll().where('project_id', '=', projectId).where('thread_id', '=', threadId).where('kind', '=', 'state').where('state', '=', state).orderBy('position', 'desc').limit(1).executeTakeFirst()
		return row ? messageOf(row) : undefined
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

	/** 這些訊息（還在資料庫的；找不到的不列），鍵是 `mentionKey`。 */
	async messagesAt(projectId: string, refs: readonly MessageRef[]): Promise<ReadonlyMap<string, ReviewMessageRecord>> {
		const found = new Map<string, ReviewMessageRecord>()
		for (const groups of chunkedByThread(refs)) {
			const rows = await this.#db.selectFrom('review_messages').selectAll()
				.where('project_id', '=', projectId)
				.where(eb => eb.or(groups.map(([threadId, positions]) => eb.and([eb('thread_id', '=', threadId), eb('position', 'in', positions)]))))
				.execute()
			for (const row of rows) found.set(mentionKey(row.thread_id, Number(row.position)), messageOf(row))
		}
		return found
	}

	/** 這些留言串還沒寫進 Git 的刪除標記（一次查完），留言串 ID → 標記。 */
	async tombstonesOf(projectId: string, threadIds: readonly string[]): Promise<ReadonlyMap<string, readonly ReviewTombstoneRecord[]>> {
		const found = new Map<string, ReviewTombstoneRecord[]>()
		for (let start = 0; start < threadIds.length; start += 200) {
			const rows = await this.#db.selectFrom('review_tombstones').selectAll().where('project_id', '=', projectId).where('thread_id', 'in', [...threadIds.slice(start, start + 200)]).orderBy('id').execute()
			for (const row of rows) found.set(row.thread_id, [...(found.get(row.thread_id) ?? []), tombstoneOf(row)])
		}
		return found
	}

	/** 這些訊息 mention 的對象（P1-12；還在資料庫的），鍵是 `mentionKey`。 */
	mentionsOf(projectId: string, refs: readonly MessageRef[]): Promise<ReadonlyMap<string, readonly MentionRecord[]>> {
		return loadMentions(this.#db, projectId, refs)
	}

	async list(projectId: string, filter: ReviewThreadFilter): Promise<readonly ReviewThreadRecord[]> {
		let query = this.#db.selectFrom('review_threads').selectAll().where('project_id', '=', projectId)
		if (filter.states !== undefined) query = query.where('state', 'in', [...filter.states])
		if (filter.changeSetId !== undefined) query = query.where('change_set_id', '=', filter.changeSetId)
		if (filter.anchor !== undefined) {
			query = query.where('anchor_kind', '=', filter.anchor.kind).where('anchor_id', '=', filter.anchor.id)
			// 例子表的列（W-03f）：給了列只列錨定在那一列上的；沒給時是這個節點的留言串，包括錨定在它的列上的。
			if (filter.anchor.row !== undefined) query = query.where('anchor_row', '=', filter.anchor.row)
		}
		if (filter.blocking !== undefined) query = query.where('blocking', '=', filter.blocking ? 1 : 0)
		if (filter.archiveHeld !== undefined) {
			// 和檢視的 `archive.held` 一樣：留言串自己的原因，加上它的刪除標記的原因。
			const held = filter.archiveHeld
			query = query.where(eb => {
				const tombstoneHeld = eb.exists(eb.selectFrom('review_tombstones as t').select(TOMBSTONE_ID).whereRef(TOMBSTONE_THREAD, '=', THREAD_ID).where(TOMBSTONE_PROJECT, '=', projectId).where(TOMBSTONE_HELD, 'is not', null))
				return held ? eb.or([eb('archive_held', 'is not', null), tombstoneHeld]) : eb.and([eb('archive_held', 'is', null), eb.not(tombstoneHeld)])
			})
		}
		if (filter.after !== undefined) query = query.where('id', '>', filter.after)
		return (await query.orderBy('id').limit(filter.limit).execute()).map(threadOf)
	}

	/**
	 * 錨定在這些節點或資源上的留言串（交接的 `readiness`、`unresolved` 和 `decisions[]`，W-03h1；18 §2、27 §3），不分狀態、種類和變更集，
	 * 包括錨定在節點的例子列上的。依 ID 排序。
	 */
	async anchoredOn(projectId: string, anchorIds: readonly string[]): Promise<readonly ReviewThreadRecord[]> {
		const found: ReviewThreadRecord[] = []
		for (let start = 0; start < anchorIds.length; start += 200) {
			const chunk = anchorIds.slice(start, start + 200)
			const rows = await this.#db.selectFrom('review_threads').selectAll().where('project_id', '=', projectId).where('anchor_kind', 'in', ['node', 'resource']).where('anchor_id', 'in', [...chunk]).execute()
			found.push(...rows.map(threadOf))
		}
		return found.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
	}

	/**
	 * 擋這個變更集 merge 的留言串（27 §3、D126、22 §3）：屬於這個變更集、阻擋性、狀態是 `open` 或 `ready`。阻擋性只由人設定（人開的預設
	 * 阻擋，Agent 開的只有定案的人能改成阻擋，D288），所以不另外看發起人。只有一般的留言串；P1-14 的影響確認串另外檢查
	 * （`reviews.ts` 的 `impactMergeDiagnostics`：開著的影響確認串一律擋，D148）。
	 */
	async mergeBlockers(projectId: string, changeSetId: string): Promise<readonly ReviewThreadRecord[]> {
		return (await this.#db.selectFrom('review_threads').selectAll()
			.where('project_id', '=', projectId)
			.where('change_set_id', '=', changeSetId)
			.where('kind', '=', REVIEW_THREAD_KIND)
			.where('blocking', '=', 1)
			.where('state', 'in', [...ACTIVE_REVIEW_STATES])
			.orderBy('id')
			.execute()).map(threadOf)
	}

	/** 這個變更集的影響確認串（P1-14；還在資料庫的，任何狀態），依 ID（建立的順序）排列。 */
	async impactThreads(projectId: string, changeSetId: string): Promise<readonly ReviewThreadRecord[]> {
		return (await this.#db.selectFrom('review_threads').selectAll()
			.where('project_id', '=', projectId)
			.where('change_set_id', '=', changeSetId)
			.where('kind', '=', IMPACT_THREAD_KIND)
			.orderBy('id')
			.execute()).map(threadOf)
	}

	/**
	 * 新增一則訊息；給了 `change` 時同一個交易改狀態或阻擋性。留言串不在、專案正在刪除時回傳 `{ ok: false }`（沒有 `thread`）；
	 * `change` 的條件不成立時什麼都不寫，回傳目前的留言串。
	 *
	 * 訊息數有上限（{@link ARCHIVE_THREAD_MAX_MESSAGES}，和歸檔的 schema 同一個，D74：超過的留言串歸檔不了）：最後一個位置留給定案
	 * （resolve、dismiss），所以留言串一定能定案、歸檔。到上限時什麼都不寫，回傳 `full: true`。
	 */
	async append(projectId: string, threadId: string, message: NewReviewMessage, change?: ReviewThreadChange, decision?: NewReviewDecision): Promise<Readonly<{ ok: true; thread: ReviewThreadRecord; message: ReviewMessageRecord; decision?: ReviewDecisionRecord } & RecordedMentions> | Readonly<{ ok: false; thread?: ReviewThreadRecord; full?: true }>> {
		const now = this.#now()
		return this.#db.transaction().execute(async (trx) => {
			if (!await lockLiveProject(trx, projectId)) return { ok: false as const }
			// 先更新那一列：拿到留言串的鎖，之後讀到的狀態和位置在這個交易裡不會再變。
			const touched = await trx.updateTable('review_threads').set({ updated_at: now }).where('project_id', '=', projectId).where('id', '=', threadId).executeTakeFirst()
			if (Number(touched.numUpdatedRows) === 0) return { ok: false as const }
			const current = threadOf((await trx.selectFrom('review_threads').selectAll().where('id', '=', threadId).executeTakeFirstOrThrow()))
			if (change) {
				let allowed = change.from.includes(current.state) && (change.blocking === undefined || change.blocking !== current.blocking)
				if (allowed && change.lastReady !== undefined) {
					const last = await trx.selectFrom('review_messages').select('position').where('thread_id', '=', threadId).where('kind', '=', 'state').where('state', '=', 'ready').orderBy('position', 'desc').limit(1).executeTakeFirst()
					allowed = last !== undefined && Number(last.position) === change.lastReady
				}
				if (!allowed) throw new UnchangedThread(current)
			}
			const cap = change?.closedBy !== undefined ? ARCHIVE_THREAD_MAX_MESSAGES : ARCHIVE_THREAD_MAX_MESSAGES - 1
			if (current.messageCount >= cap) throw new UnchangedThread(current, true)
			const row = messageRow(projectId, threadId, current.messageCount, message, now)
			await trx.insertInto('review_messages').values(row).execute()
			const mentioned = await recordMentions(trx, { projectId, threadId, position: row.position, author: message.author, targets: message.mentions ?? [], now })
			await trx.updateTable('review_threads').set({
				message_count: current.messageCount + 1,
				...(change?.state !== undefined ? { state: change.state } : {}),
				...(change?.blocking !== undefined ? { blocking: change.blocking ? 1 : 0 } : {}),
				...(change?.closedBy !== undefined ? { closed_at: now, closed_by: change.closedBy } : {}),
				...(change?.impact !== undefined ? { impact: JSON.stringify(impactThreadJson(change.impact)) } : {}),
			}).where('id', '=', threadId).execute()
			// resolve 時記錄的 Decision（D76）：和狀態改變在同一個交易。
			let recorded: DecisionRow | undefined
			if (decision) {
				recorded = { thread_id: threadId, project_id: projectId, body: decision.body, ...authorColumns(decision.author), ...seenColumns(decision.seen), created_at: now, edited_at: null, redacted_at: null, binding: decision.binding ? JSON.stringify(decisionBindingJson(decision.binding)) : null }
				await trx.insertInto('review_decisions').values(recorded).execute()
			}
			const thread = threadOf((await trx.selectFrom('review_threads').selectAll().where('id', '=', threadId).executeTakeFirstOrThrow()))
			return { ok: true as const, thread, message: messageOf(row), ...mentioned, ...(recorded ? { decision: decisionOf(recorded) } : {}) }
		}).catch((error: unknown) => {
			// 條件不成立：交易已經回復（連同更新的 `updated_at`）。
			if (error instanceof UnchangedThread) return { ok: false as const, thread: error.thread, ...(error.full ? { full: true as const } : {}) }
			throw error
		})
	}

	// ---- Decision、修改和撤回（P1-11，D75、D76） ----

	async decision(projectId: string, threadId: string): Promise<ReviewDecisionRecord | undefined> {
		const row = await this.#db.selectFrom('review_decisions').selectAll().where('project_id', '=', projectId).where('thread_id', '=', threadId).executeTakeFirst()
		return row ? decisionOf(row) : undefined
	}

	/** 好幾個留言串的 Decision（列表用）。 */
	async decisions(projectId: string, threadIds: readonly string[]): Promise<ReadonlyMap<string, ReviewDecisionRecord>> {
		const found = new Map<string, ReviewDecisionRecord>()
		for (let start = 0; start < threadIds.length; start += 200) {
			const chunk = threadIds.slice(start, start + 200)
			for (const row of await this.#db.selectFrom('review_decisions').selectAll().where('project_id', '=', projectId).where('thread_id', 'in', [...chunk]).execute()) found.set(row.thread_id, decisionOf(row))
		}
		return found
	}

	/**
	 * 修改或撤回一則訊息（D75）。先更新留言串那一列（拿到鎖，和歸檔開始的 {@link claimArchive} 依序執行），再把留言串、訊息和現在的時間
	 * 和專案的狀態交給 `decide`：它判斷能不能改（不能改時丟出錯誤，交易回復），回傳要怎麼改。狀態在鎖住專案之後才讀，所以讀完狀態才封存或認證
	 * 失效的，這裡看得到（D583）。留言串或訊息不在、專案正在刪除時回傳 undefined。
	 */
	async mutateMessage(projectId: string, threadId: string, position: number, decide: (thread: ReviewThreadRecord, message: ReviewMessageRecord, now: number, state: ProjectStateFlags) => ReviewEdit): Promise<Readonly<{ thread: ReviewThreadRecord; message: ReviewMessageRecord }> | undefined> {
		const now = this.#now()
		return this.#db.transaction().execute(async (trx) => {
			const state = await lockLiveProjectState(trx, projectId)
			if (!state) return undefined
			// 只拿鎖、不改值：判斷能不能改之前不寫任何東西（留言串、訊息不在或拒絕時什麼都沒變）。
			if (!await lockThread(trx, projectId, threadId)) return undefined
			const thread = threadOf(await trx.selectFrom('review_threads').selectAll().where('id', '=', threadId).executeTakeFirstOrThrow())
			const row = await trx.selectFrom('review_messages').selectAll().where('thread_id', '=', threadId).where('position', '=', position).executeTakeFirst()
			if (!row) return undefined
			const edit = decide(thread, messageOf(row), now, state)
			const change = 'withdraw' in edit ? { body: '', withdrawn_at: now, edited_at: null } : { body: edit.body, edited_at: now }
			await trx.updateTable('review_messages').set(change).where('id', '=', row.id).execute()
			// 撤回的訊息沒有內容，mention 和因為它收到的通知一起刪掉（P1-12）；修改不改 mention。
			if ('withdraw' in edit) await forgetMessageMentions(trx, projectId, { threadId, position })
			// 舊版本不保留（D75）：舊內容寫進過 clone 的話，那個檔案標成要刪。
			await doomFile(trx, projectId, threadId, messageFilePath(threadId, position))
			await trx.updateTable('review_threads').set({ updated_at: now }).where('id', '=', threadId).execute()
			const message = messageOf(await trx.selectFrom('review_messages').selectAll().where('id', '=', row.id).executeTakeFirstOrThrow())
			return { thread: threadOf(await trx.selectFrom('review_threads').selectAll().where('id', '=', threadId).executeTakeFirstOrThrow()), message }
		})
	}

	/**
	 * 修改或撤回 Decision（D75、D76）：和 {@link mutateMessage} 一樣先拿到留言串那一列的鎖再交給 `decide`。撤回就是刪掉 Decision。留言串
	 * 不在、沒有 Decision、專案正在刪除時回傳 undefined。
	 */
	async mutateDecision(projectId: string, threadId: string, decide: (thread: ReviewThreadRecord, decision: ReviewDecisionRecord, now: number, state: ProjectStateFlags) => ReviewEdit): Promise<Readonly<{ thread: ReviewThreadRecord; decision: ReviewDecisionRecord | null }> | undefined> {
		const now = this.#now()
		return this.#db.transaction().execute(async (trx) => {
			const state = await lockLiveProjectState(trx, projectId)
			if (!state) return undefined
			// 只拿鎖、不改值：判斷能不能改之前不寫任何東西（留言串、訊息不在或拒絕時什麼都沒變）。
			if (!await lockThread(trx, projectId, threadId)) return undefined
			const thread = threadOf(await trx.selectFrom('review_threads').selectAll().where('id', '=', threadId).executeTakeFirstOrThrow())
			const row = await trx.selectFrom('review_decisions').selectAll().where('thread_id', '=', threadId).executeTakeFirst()
			if (!row) return undefined
			const edit = decide(thread, decisionOf(row), now, state)
			await trx.updateTable('review_threads').set({ updated_at: now }).where('id', '=', threadId).execute()
			// Decision 的說明在 thread.json：舊版本不保留（D75）。
			await doomFile(trx, projectId, threadId, threadFilePath(threadId))
			let decision: ReviewDecisionRecord | null = null
			if ('withdraw' in edit) await trx.deleteFrom('review_decisions').where('thread_id', '=', threadId).execute()
			else {
				await trx.updateTable('review_decisions').set({ body: edit.body, edited_at: now }).where('thread_id', '=', threadId).execute()
				decision = decisionOf(await trx.selectFrom('review_decisions').selectAll().where('thread_id', '=', threadId).executeTakeFirstOrThrow())
			}
			return { thread: threadOf(await trx.selectFrom('review_threads').selectAll().where('id', '=', threadId).executeTakeFirstOrThrow()), decision }
		})
	}

	// ---- 刪除標記（P1-11，D75） ----

	/** 還沒寫進 Git 的刪除標記（給了 `threadId` 時只看那個留言串）。 */
	async tombstones(projectId: string, threadId?: string): Promise<readonly ReviewTombstoneRecord[]> {
		let query = this.#db.selectFrom('review_tombstones').selectAll().where('project_id', '=', projectId)
		if (threadId !== undefined) query = query.where('thread_id', '=', threadId)
		return (await query.orderBy('id').execute()).map(tombstoneOf)
	}

	/**
	 * 新增刪除標記。留言串還在資料庫（還沒歸檔）時，同一個交易把那則訊息的內容或 Decision 的說明清掉（D297、D298：歸檔時不寫進 Git，
	 * specdesk 裡也找不回來）；已經歸檔的只是新增標記（D292：Git 裡的內容照舊在）。留言串正在歸檔（有歸檔的標記）時不新增，回傳 `claimed`：
	 * 那一次歸檔已經讀了內容。同一個對象已經有（還沒寫進 Git 的）標記時回傳 `duplicate`，專案正在刪除時回傳 undefined。
	 */
	async addTombstone(projectId: string, input: Readonly<{ threadId: string; targetPosition: number; author: ReviewAuthor; audit?: Readonly<{ action: 'review.message_deleted' | 'review.decision_deleted'; actor: AuditActor; details: AuditEventInput['details'] }>; claimActive?: (claim: string) => boolean }>): Promise<Readonly<{ tombstone: ReviewTombstoneRecord; cleanup: boolean; inGitHistory: boolean }> | 'duplicate' | 'claimed' | undefined> {
		const now = this.#now()
		const row: TombstoneRow = { id: generateUuidV7(), project_id: projectId, thread_id: input.threadId, target_position: input.targetPosition, ...authorColumns(input.author), created_at: now, archive_claim: null, archive_held: null, redact_pending: 0 }
		try {
			return await this.#db.transaction().execute(async (trx) => {
				if (!await lockLiveProject(trx, projectId)) return undefined
				const existing = await trx.selectFrom('review_tombstones').select('id').where('project_id', '=', projectId).where('thread_id', '=', input.threadId).where('target_position', '=', input.targetPosition).executeTakeFirst()
				if (existing) return 'duplicate' as const
				let cleanup = false
				// 留言串已經歸檔（不在資料庫）時內容在 Git 裡。
				let inGitHistory = true
				let tombstone = row
				if (await lockThread(trx, projectId, input.threadId)) {
					const thread = await trx.selectFrom('review_threads').select(['archive_claim', 'archive_landed']).where('id', '=', input.threadId).executeTakeFirstOrThrow()
					// 歸檔正在進行（那一次已經讀了內容）：不新增（D297）。沒有給判斷的方法時一律當成進行中。
					if (thread.archive_claim !== null && (input.claimActive?.(thread.archive_claim) ?? true)) return 'claimed' as const
					// 內容已經在遠端的 Git 歷史裡（D292、D297）：算已經歸檔，只是不顯示，不清內容。
					inGitHistory = thread.archive_landed !== null
					if (inGitHistory) cleanup = false
					else if (thread.archive_claim !== null) {
						// 前一次結果不明留下的標記：先不清內容，下一次歸檔照遠端確定之後再處理（落地就是歸檔後的刪除，沒落地就清掉再重新產生）。
						tombstone = { ...row, redact_pending: 1 }
					}
					else {
						await redact(trx, projectId, input.threadId, input.targetPosition, now)
						cleanup = true
					}
				}
				await trx.insertInto('review_tombstones').values(tombstone).execute()
				// 管理者刪別人的訊息或 Decision（D292、D298）：同一個交易記進操作紀錄。
				if (input.audit) await recordProjectOperation(trx, { actor: input.audit.actor, action: input.audit.action, projectId, target: { kind: 'review_thread', id: input.threadId }, ...(input.audit.details ? { details: input.audit.details } : {}) }, now)
				return { tombstone: tombstoneOf(tombstone), cleanup, inGitHistory }
			})
		}
		catch (error) {
			// 同時有兩個相同的標記：後到的撞到唯一值。
			if (isUniqueViolation(error)) return 'duplicate'
			throw error
		}
	}

	// ---- 歸檔（P1-11，27 §4 第 5 點、D74、D99） ----

	/**
	 * 歸檔開始：把要歸檔的留言串和刪除標記標上這次的 ID（`claim`），回傳標上的。留言串是定案的、`closed_at` 不晚於 `closedBefore`
	 * （`null` 時不看時間：封存專案時立刻歸檔，29 §7、D136），加上之前留下標記的（中斷或結果不明的那一次，可能已經在 Git 裡，不論
	 * `closed_at` 都要照遠端確定）；刪除標記全部。同一個專案的歸檔一次一個，所以之前留下的標記一起改成這一次。
	 */
	async claimArchive(projectId: string, input: Readonly<{ claim: string; closedBefore: number | null }>): Promise<Readonly<{ threads: readonly string[]; tombstones: readonly ReviewTombstoneRecord[] }>> {
		return this.#db.transaction().execute(async (trx) => {
			if (!await lockLiveProject(trx, projectId)) return { threads: [], tombstones: [] }
			let query = trx.updateTable('review_threads').set({ archive_claim: input.claim }).where('project_id', '=', projectId).where('state', 'in', [...FINALIZED_REVIEW_STATES])
			const closedBefore = input.closedBefore
			if (closedBefore !== null) query = query.where(eb => eb.or([eb('closed_at', '<=', closedBefore), eb('archive_claim', 'is not', null)]))
			await query.execute()
			await trx.updateTable('review_tombstones').set({ archive_claim: input.claim }).where('project_id', '=', projectId).execute()
			const threads = (await trx.selectFrom('review_threads').select('id').where('project_id', '=', projectId).where('archive_claim', '=', input.claim).orderBy('id').execute()).map(row => row.id)
			const tombstones = (await trx.selectFrom('review_tombstones').selectAll().where('project_id', '=', projectId).where('archive_claim', '=', input.claim).orderBy('id').execute()).map(tombstoneOf)
			return { threads, tombstones }
		})
	}

	/** 要歸檔的一個留言串：留言串、全部訊息、它們的 mention（P1-12，位置 → mention）和 Decision。 */
	async archiveContent(projectId: string, threadId: string): Promise<Readonly<{ thread: ReviewThreadRecord; messages: readonly ReviewMessageRecord[]; mentions: ReadonlyMap<number, readonly MentionRecord[]>; decision: ReviewDecisionRecord | null }> | undefined> {
		const thread = await this.get(projectId, threadId)
		if (!thread) return undefined
		const messages = await this.messages(projectId, threadId)
		const loaded = await loadMentions(this.#db, projectId, messages.map(message => ({ threadId, position: message.position })))
		const mentions = new Map(messages.flatMap(message => { const found = loaded.get(mentionKey(threadId, message.position)); return found ? [[message.position, found] as const] : [] }))
		return { thread, messages, mentions, decision: await this.decision(projectId, threadId) ?? null }
	}

	/**
	 * 歸檔結束：`archived` 的留言串（連同訊息和 Decision）和 `archivedTombstones` 的刪除標記已經在歸檔分支上，從資料庫刪掉（D72）；
	 * `held` 是沒有自動歸檔的留言串和原因（`evaluated` 時其他留言串的原因清掉）；這一次標上的其他留言串和刪除標記放開，下一次再歸檔。
	 * 只動標著 `claim` 的列。
	 */
	async finishArchive(projectId: string, input: Readonly<{ claim: string; archived: readonly string[]; archivedTombstones: readonly string[]; held: ReadonlyMap<string, readonly string[]>; heldTombstones?: ReadonlyMap<string, readonly string[]>; evaluated: boolean; keepClaims?: boolean; landed?: readonly string[] }>): Promise<void> {
		const now = this.#now()
		await this.#db.transaction().execute(async (trx) => {
			// 內容已經在遠端的 Git 歷史裡、但這一次沒有歸檔（退回）的留言串：記下來，之後的刪除標記只是不顯示（D292、D297）。
			for (let start = 0; start < (input.landed ?? []).length; start += 200)
				await trx.updateTable('review_threads').set({ archive_landed: now }).where('project_id', '=', projectId).where('archive_claim', '=', input.claim).where('archive_landed', 'is', null).where('id', 'in', [...input.landed!.slice(start, start + 200)]).execute()
			for (let start = 0; start < input.archived.length; start += 200) {
				const chunk = [...input.archived.slice(start, start + 200)]
				const claimed = (await trx.selectFrom('review_threads').select('id').where('project_id', '=', projectId).where('archive_claim', '=', input.claim).where('id', 'in', chunk).execute()).map(row => row.id)
				if (claimed.length === 0) continue
				await trx.deleteFrom('review_messages').where('project_id', '=', projectId).where('thread_id', 'in', claimed).execute()
				// mention 已經寫進歸檔檔案（P1-12）；收件匣的通知留著，之後從歸檔分支讀訊息。
				await deleteThreadMentions(trx, projectId, claimed)
				await trx.deleteFrom('review_decisions').where('project_id', '=', projectId).where('thread_id', 'in', claimed).execute()
				await trx.deleteFrom('review_threads').where('project_id', '=', projectId).where('id', 'in', claimed).execute()
				// 落地了：內容在 Git 裡（D292），寫進 clone 的 blob 不用再追；要刪的（doomed）照舊留著等刪。
				await trx.deleteFrom('review_archive_objects').where('project_id', '=', projectId).where('thread_id', 'in', claimed).where('doomed', '=', 0).execute()
			}
			for (let start = 0; start < input.archivedTombstones.length; start += 200)
				await trx.deleteFrom('review_tombstones').where('project_id', '=', projectId).where('archive_claim', '=', input.claim).where('id', 'in', [...input.archivedTombstones.slice(start, start + 200)]).execute()
			if (input.evaluated) {
				await trx.updateTable('review_threads').set({ archive_held: null }).where('project_id', '=', projectId).where('archive_claim', '=', input.claim).execute()
				await trx.updateTable('review_tombstones').set({ archive_held: null }).where('project_id', '=', projectId).where('archive_claim', '=', input.claim).execute()
			}
			for (const [threadId, codes] of input.held)
				await trx.updateTable('review_threads').set({ archive_held: JSON.stringify([...new Set(codes)]) }).where('project_id', '=', projectId).where('id', '=', threadId).where('archive_claim', '=', input.claim).execute()
			for (const [tombstoneId, codes] of input.heldTombstones ?? new Map<string, readonly string[]>())
				await trx.updateTable('review_tombstones').set({ archive_held: JSON.stringify([...new Set(codes)]) }).where('project_id', '=', projectId).where('id', '=', tombstoneId).where('archive_claim', '=', input.claim).execute()
			// 結果不明時（`keepClaims`）標記留著：可能已經在 Git 裡，下一次一定重新歸檔、照遠端確定，期間不能修改。
			if (input.keepClaims === true) return
			await trx.updateTable('review_threads').set({ archive_claim: null }).where('project_id', '=', projectId).where('archive_claim', '=', input.claim).execute()
			await trx.updateTable('review_tombstones').set({ archive_claim: null }).where('project_id', '=', projectId).where('archive_claim', '=', input.claim).execute()
		})
	}

	/** 有東西要歸檔的專案：有 `closed_at` 不晚於 `closedBefore` 的定案留言串，或有還沒寫進 Git 的刪除標記。 */
	async projectsWithArchiveWork(closedBefore: number): Promise<readonly string[]> {
		const threads = await this.#db.selectFrom('review_threads').select('project_id').distinct().where('state', 'in', [...FINALIZED_REVIEW_STATES]).where('closed_at', '<=', closedBefore).execute()
		const tombstones = await this.#db.selectFrom('review_tombstones').select('project_id').distinct().execute()
		// 還有要從 clone 刪的 blob（D297）：之前沒刪成的，下一次歸檔 fetch 之後刪。
		const doomed = await this.#db.selectFrom('review_archive_objects').select('project_id').distinct().where('doomed', '=', 1).execute()
		// 被打包的（doomed = 2）是終止狀態，不算。
		return [...new Set([...threads, ...tombstones, ...doomed].map(row => row.project_id))].sort()
	}

	/** 歸檔的操作紀錄（22 §4、27 §4 第 5 點：系統歸檔記進操作紀錄），服務自己執行（`system`）。專案正在刪除時不記。 */
	async audit(projectId: string, input: Readonly<{ action: 'review.archived' | 'review.archive_held' | 'review.archive_failed'; target: Readonly<{ kind: string; id: string }>; details: AuditEventInput['details'] }>): Promise<void> {
		const now = this.#now()
		await this.#db.transaction().execute(async (trx) => {
			if (!await lockLiveProject(trx, projectId)) return
			await recordProjectOperation(trx, { actor: { kind: 'system' }, action: input.action, projectId, target: input.target, ...(input.details ? { details: input.details } : {}) }, now)
		})
	}

	/**
	 * 歸檔要把這些帶留言內容的 blob 寫進本機 clone（D297）：寫之前記下，崩潰或失敗也不會留下沒有紀錄的內容。已經有的不重複記。
	 */
	async recordArchiveObjects(projectId: string, objects: readonly Readonly<{ threadId: string; path: string; oid: string }>[]): Promise<void> {
		const now = this.#now()
		for (let start = 0; start < objects.length; start += 200) {
			const chunk = objects.slice(start, start + 200).map(item => ({ project_id: projectId, oid: item.oid, thread_id: item.threadId, path: item.path, doomed: 0, created_at: now }))
			// 同一個 blob 又要寫進來（內容又一樣了）：取消要刪的標記，不刪還用得到的物件（歸檔和刪除在 archiver 裡依序執行）。
			await this.#db.insertInto('review_archive_objects').values(chunk).onConflict(oc => oc.columns(['project_id', 'oid']).doUpdateSet({ doomed: 0 })).execute()
		}
	}

	/** 要從 clone 刪掉的 blob（D297）；給了 `projectId` 時只看那個專案。 */
	async doomedArchiveObjects(projectId?: string): Promise<readonly Readonly<{ projectId: string; threadId: string; path: string; oid: string }>[]> {
		let query = this.#db.selectFrom('review_archive_objects').select(['project_id', 'thread_id', 'path', 'oid']).where('doomed', '=', 1)
		if (projectId !== undefined) query = query.where('project_id', '=', projectId)
		return (await query.orderBy('project_id').orderBy('oid').execute()).map(row => ({ projectId: row.project_id, threadId: row.thread_id, path: row.path, oid: row.oid }))
	}

	/** 被打包、一個一個刪不掉的 blob（D297）：標成終止狀態，之後不再處理。 */
	async markPackedArchiveObjects(projectId: string, oids: readonly string[]): Promise<void> {
		for (let start = 0; start < oids.length; start += 200)
			await this.#db.updateTable('review_archive_objects').set({ doomed: 2 }).where('project_id', '=', projectId).where('doomed', '=', 1).where('oid', 'in', [...oids.slice(start, start + 200)]).execute()
	}

	/** 這些 blob 已經從 clone 刪掉（或確定不用刪）：刪掉紀錄。 */
	async forgetArchiveObjects(projectId: string, oids: readonly string[]): Promise<void> {
		for (let start = 0; start < oids.length; start += 200)
			await this.#db.deleteFrom('review_archive_objects').where('project_id', '=', projectId).where('oid', 'in', [...oids.slice(start, start + 200)]).execute()
	}

	/** 這個留言串還沒清掉內容的刪除標記（D297：前一次歸檔結果不明時新增的）。 */
	async pendingRedactions(projectId: string, threadId: string): Promise<number> {
		const row = await this.#db.selectFrom('review_tombstones').select(eb => eb.fn.countAll<number>().as('count')).where('project_id', '=', projectId).where('thread_id', '=', threadId).where('redact_pending', '=', 1).executeTakeFirst()
		return Number(row?.count ?? 0)
	}

	/** 清掉這個留言串還沒清的內容（D297、D298：照刪除標記），回傳有沒有清。 */
	async applyRedactions(projectId: string, threadId: string): Promise<boolean> {
		const now = this.#now()
		return this.#db.transaction().execute(async (trx) => {
			if (!await lockThread(trx, projectId, threadId)) return false
			const pending = await trx.selectFrom('review_tombstones').select(['id', 'target_position']).where('project_id', '=', projectId).where('thread_id', '=', threadId).where('redact_pending', '=', 1).execute()
			for (const item of pending) {
				await redact(trx, projectId, threadId, Number(item.target_position), now)
				await trx.updateTable('review_tombstones').set({ redact_pending: 0 }).where('id', '=', item.id).execute()
			}
			return pending.length > 0
		})
	}

	/** 上一次處理過的離峰時段（D99、D291）；沒有紀錄時是 undefined。 */
	async lastArchiveSlot(projectId: string): Promise<number | undefined> {
		const row = await this.#db.selectFrom('review_archive_slots').select('last_slot').where('project_id', '=', projectId).executeTakeFirst()
		return row ? Number(row.last_slot) : undefined
	}

	/** 記下處理過的離峰時段（只往後移）。專案不存在或正在刪除時不記。 */
	async recordArchiveSlot(projectId: string, slot: number): Promise<void> {
		await this.#db.transaction().execute(async (trx) => {
			if (!await lockLiveProject(trx, projectId)) return
			const current = await trx.selectFrom('review_archive_slots').select('last_slot').where('project_id', '=', projectId).executeTakeFirst()
			if (current === undefined) await trx.insertInto('review_archive_slots').values({ project_id: projectId, last_slot: slot }).execute()
			else if (Number(current.last_slot) < slot) await trx.updateTable('review_archive_slots').set({ last_slot: slot }).where('project_id', '=', projectId).execute()
		})
	}

	/** 還在的專案（排程每個整點看一次每個專案的離峰時段，有沒有東西要歸檔都一樣，D291）。 */
	async liveProjectIds(): Promise<readonly string[]> {
		return (await this.#db.selectFrom('projects').select('id').where('deleting_at', 'is', null).orderBy('id').execute()).map(row => row.id)
	}

	/** 還在資料庫裡的定案留言串（封存專案時回報還沒歸檔的，D185）。 */
	async finalizedThreadIds(projectId: string): Promise<readonly string[]> {
		return (await this.#db.selectFrom('review_threads').select('id').where('project_id', '=', projectId).where('state', 'in', [...FINALIZED_REVIEW_STATES]).orderBy('id').execute()).map(row => row.id)
	}
}

/**
 * 鎖住留言串那一列（不改值的 UPDATE：PostgreSQL 拿到列鎖，SQLite 的寫入交易本來就依序執行），留言串在時回傳 true。修改、撤回和歸檔的
 * 開始（`claimArchive` 寫上標記）都要先拿到這一列，所以依序執行。
 */
async function lockThread(trx: Kysely<PlatformSchema>, projectId: string, threadId: string): Promise<boolean> {
	const locked = await trx.updateTable('review_threads').set(eb => ({ updated_at: eb.ref('updated_at') })).where('project_id', '=', projectId).where('id', '=', threadId).executeTakeFirst()
	return Number(locked.numUpdatedRows) > 0
}

/** 這個檔案之前寫進 clone 的 blob 標成要刪（只有內容被清掉、修改或撤回的那個檔案，D297、D75）。 */
async function doomFile(trx: Kysely<PlatformSchema>, projectId: string, threadId: string, path: string): Promise<void> {
	await trx.updateTable('review_archive_objects').set({ doomed: 1 }).where('project_id', '=', projectId).where('thread_id', '=', threadId).where('path', '=', path).execute()
}

/**
 * 清掉一則訊息的內容或 Decision 的說明（D297、D298），同一個交易把那個檔案之前寫進 clone 的 blob 標成要刪（訊息是它自己的檔案，Decision 的
 * 說明是 thread.json；其他檔案的內容沒變，不碰）。
 */
async function redact(trx: Kysely<PlatformSchema>, projectId: string, threadId: string, targetPosition: number, now: number): Promise<void> {
	await doomFile(trx, projectId, threadId, targetPosition === DECISION_TOMBSTONE_POSITION ? threadFilePath(threadId) : messageFilePath(threadId, targetPosition))
	if (targetPosition === DECISION_TOMBSTONE_POSITION)
		await trx.updateTable('review_decisions').set({ body: '', redacted_at: now }).where('thread_id', '=', threadId).execute()
	else {
		await trx.updateTable('review_messages').set({ body: '', redacted_at: now }).where('thread_id', '=', threadId).where('position', '=', targetPosition).execute()
		// mention 也是內容（P1-12）：一起清掉，不寫進 Git（D297）。收件匣的通知留著，指向已刪除的訊息。
		await redactMessageMentions(trx, projectId, { threadId, position: targetPosition })
	}
}

/** `append` 的條件不成立時用來回復交易。 */
class UnchangedThread extends Error {
	readonly thread: ReviewThreadRecord
	/** 訊息數到上限。 */
	readonly full: boolean

	constructor(thread: ReviewThreadRecord, full = false) {
		super('The review thread did not change.')
		this.thread = thread
		this.full = full
	}
}

/**
 * 刪除專案時刪掉它的留言串、訊息、Decision 和還沒寫進 Git 的刪除標記（29 §7：資料庫裡進行中的留言串一併刪除；`lifecycle.ts` 的
 * `deleteTables`）。
 */
export async function deleteProjectReviewRows(trx: Kysely<PlatformSchema>, projectId: string): Promise<void> {
	await trx.deleteFrom('review_archive_objects').where('project_id', '=', projectId).execute()
	await trx.deleteFrom('review_archive_slots').where('project_id', '=', projectId).execute()
	await trx.deleteFrom('review_tombstones').where('project_id', '=', projectId).execute()
	await trx.deleteFrom('review_decisions').where('project_id', '=', projectId).execute()
	await trx.deleteFrom('review_messages').where('project_id', '=', projectId).execute()
	await trx.deleteFrom('review_threads').where('project_id', '=', projectId).execute()
}
