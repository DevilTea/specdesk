import type { Kysely, Selectable } from 'kysely'

import { generateUuidV7 } from '../../domain/uuid-v7'
import type { InboxItemsTable, PlatformSchema } from '../database/schema'
import type { ReviewAuthor } from './store'
import { ReviewError } from './threads'

/**
 * mention 和收件匣的資料（P1-12；27 §5、D150）。規則和介面在 `src/server/projects/inbox.ts`（收件匣）和
 * `src/server/projects/reviews.ts`（留言時帶 mention）。
 *
 * - **mention 的對象**是這個專案目前的成員（帳號 ID）或職責（職責 ID），寫在訊息的 `mentions` 欄位，不從內容文字解析。名冊上只有人
 *   （22 §1.2、D85），所以 Agent token 不是 mention 的對象；mention 擁有者本人，他的 Agent 從收件匣讀得到。
 * - **在送出的當下展開**（{@link recordMentions}）：mention 職責時，通知送出當下擁有它的每個啟用中的成員（D150），和新增訊息在同一個
 *   交易。之後才拿到這個職責的成員不會收到舊的通知；被拿掉職責的成員已經收到的照樣留著。
 * - **作者本人**：人自己寫的訊息不通知自己；Agent token 寫的訊息照樣通知擁有者（Agent 請它的擁有者看一下）。
 * - **收件匣**一則通知是一列：同一則訊息同時 mention 本人和他的職責時只有一列，原因記在 `direct`、`via_roles`。未讀數量是還沒讀的
 *   列數。只列出成為成員之後收到的（`project_members.created_at` 之後）：移出專案再加入時，之前的通知不會回來（比照 token 和核准，
 *   22 §1.2、§2.1）。帳號停用期間成員關係失效，恢復後回來，通知也跟著回來。
 * - **和歸檔（P1-11）的關係**：mention 和通知都用「留言串 ID + 訊息位置」指向訊息，不設留言串和訊息的外鍵。mention 是訊息內容：跟著
 *   訊息寫進歸檔檔案，歸檔落地、留言串從資料庫刪掉時一起刪（{@link deleteThreadMentions}）。通知是每個人自己的狀態，歸檔之後照樣留著，
 *   讀的時候從歸檔分支找訊息。歸檔前撤回訊息時，mention 和通知一起刪（{@link forgetMessageMentions}）。標記刪除時通知留著、指向已刪除
 *   的訊息：歸檔前標記刪除的，mention 和內文一起清掉、不寫進 Git（D297，{@link redactMessageMentions}）；內容已經在 Git 歷史裡的
 *   （已經歸檔，或歸檔其實落地了，D292）只在讀取時不顯示，Git 歷史裡的 mention 照舊。
 */

/** 一則訊息最多 mention 幾個對象（去掉重複之後）。 */
export const REVIEW_MENTION_MAX = 50
/**
 * 一則訊息記下的 mention 最多幾個（使用者加的 {@link REVIEW_MENTION_MAX} 個，加上系統自動加的職責和成員，P1-14）。歸檔格式照這個上限
 * 驗證。
 */
export const REVIEW_MENTION_STORED_MAX = 1000
/** 請求裡 `mentions` 最多幾項（去掉重複之前）：HTTP、MCP 和服務都一樣，只是擋掉不合理的大小，真正的上限是 {@link REVIEW_MENTION_MAX}。 */
export const REVIEW_MENTION_RAW_MAX = 1000

/**
 * 去掉重複的對象（留第一個），檢查數量：所有入口（HTTP、MCP、服務、資料庫的寫入）都用這一份，先去重複再算上限。超過時丟出
 * `review.invalid_input`。
 */
export function uniqueMentionTargets(targets: readonly MentionTarget[]): readonly MentionTarget[] {
	if (targets.length > REVIEW_MENTION_RAW_MAX) throw new ReviewError('review.invalid_input', `mentions lists at most ${REVIEW_MENTION_RAW_MAX} entries.`)
	const seen = new Set<string>()
	const unique = targets.filter((target) => {
		const key = `${target.kind}:${target.id}`
		if (seen.has(key)) return false
		seen.add(key)
		return true
	})
	if (unique.length > REVIEW_MENTION_MAX) throw new ReviewError('review.invalid_input', `A message mentions at most ${REVIEW_MENTION_MAX} members or roles.`)
	return unique
}

export type MentionTargetKind = 'account' | 'role'

export type MentionTarget = Readonly<{ kind: MentionTargetKind; id: string }>

/** 記下的 mention：對象和送出當時的名稱。 */
export type MentionRecord = Readonly<{ kind: MentionTargetKind; id: string; name: string }>

/** 一則訊息：留言串 ID 和訊息在留言串裡的位置（歸檔前後都一樣）。 */
export type MessageRef = Readonly<{ threadId: string; position: number }>

/** {@link MessageRef} 當成 Map 的鍵。 */
export function mentionKey(threadId: string, position: number): string {
	return `${threadId}#${position}`
}

/**
 * 依留言串分組的位置，每 100 個留言串一組：一組查一次（`(thread_id = ? and position in (…)) or …`），不會把別的留言串同一個位置的訊息
 * 算進來，條件也不會太長。
 */
export function chunkedByThread(refs: readonly MessageRef[]): readonly (readonly (readonly [string, number[]])[])[] {
	const grouped = new Map<string, number[]>()
	for (const ref of refs) grouped.set(ref.threadId, [...(grouped.get(ref.threadId) ?? []), ref.position])
	const entries = [...grouped]
	const chunks: (readonly [string, number[]])[][] = []
	for (let start = 0; start < entries.length; start += 100) chunks.push(entries.slice(start, start + 100))
	return chunks
}

export type RecordMentionsInput = Readonly<{
	projectId: string
	threadId: string
	/** 訊息在留言串裡的位置。 */
	position: number
	author: ReviewAuthor
	targets: readonly MentionTarget[]
	/**
	 * 系統自動加的對象（P1-14：點亮受影響分類定案權限的職責、上次確認的人，27 §3.1）：一律放進去，不算進使用者加的
	 * {@link REVIEW_MENTION_MAX} 個；合起來最多 {@link REVIEW_MENTION_STORED_MAX} 個。
	 */
	systemTargets?: readonly MentionTarget[]
	now: number
}>

/** 記下的 mention，以及收到通知的帳號（依帳號 ID 排序）。 */
export type RecordedMentions = Readonly<{ mentions: readonly MentionRecord[]; notified: readonly string[] }>

/** join 查詢裡的欄位（寫成常數的理由見 `projects/service.ts` 的同名常數）。 */
const MEMBER_PROJECT = 'm.project_id' as const
const MEMBER_ACCOUNT = 'm.account_id' as const
const MEMBER_JOINED = 'm.created_at' as const
const ROLE_HOLDER_ROLE = 'mr.role_id' as const
const ACCOUNT_DEACTIVATED = 'a.deactivated_at' as const
const ITEM_PROJECT = 'i.project_id' as const
const ITEM_ACCOUNT = 'i.account_id' as const
const ITEM_CREATED = 'i.created_at' as const
const ITEM_READ = 'i.read_at' as const
const ITEM_ID = 'i.id' as const

/**
 * 在新增訊息的交易裡記下 mention、展開成收件匣的通知。對象不是目前的成員或這個專案的職責時丟出 `review.mention_not_found`，整個交易
 * 回復（訊息也不寫）。這裡自己再去掉重複的對象、檢查數量（`review.invalid_input`），所以不管從哪裡來的 mention（例如 P1-14 系統
 * 自動 mention 的職責加上改動者自己加的），寫進去的都歸檔得了（歸檔格式不接受重複，最多 {@link REVIEW_MENTION_STORED_MAX} 個）。
 * 使用者加的對象最多 {@link REVIEW_MENTION_MAX} 個；系統自動加的（`systemTargets`）不算進去，排在前面。
 */
export async function recordMentions(trx: Kysely<PlatformSchema>, input: RecordMentionsInput): Promise<RecordedMentions> {
	const user = uniqueMentionTargets(input.targets)
	const seen = new Set<string>()
	const targets = [...(input.systemTargets ?? []), ...user].filter((target) => {
		const key = `${target.kind}:${target.id}`
		if (seen.has(key)) return false
		seen.add(key)
		return true
	})
	if (targets.length > REVIEW_MENTION_STORED_MAX) throw new ReviewError('review.invalid_input', `A message mentions at most ${REVIEW_MENTION_STORED_MAX} members or roles in all.`)
	if (targets.length === 0) return { mentions: [], notified: [] }
	const accountIds = targets.filter(target => target.kind === 'account').map(target => target.id)
	const roleIds = targets.filter(target => target.kind === 'role').map(target => target.id)
	const members = accountIds.length === 0
		? []
		: await trx.selectFrom('project_members as m')
				.innerJoin('accounts as a', 'a.id', 'm.account_id')
				.select(['m.account_id', 'a.display_name'])
				.where(MEMBER_PROJECT, '=', input.projectId)
				.where(MEMBER_ACCOUNT, 'in', accountIds)
				.where(ACCOUNT_DEACTIVATED, 'is', null)
				.execute()
	const roles = roleIds.length === 0
		? []
		: await trx.selectFrom('project_roles').select(['id', 'name']).where('project_id', '=', input.projectId).where('id', 'in', roleIds).execute()
	const names = new Map<string, string>([...members.map(row => [`account:${row.account_id}`, row.display_name] as const), ...roles.map(row => [`role:${row.id}`, row.name] as const)])
	const mentions = targets.map((target) => {
		const name = names.get(`${target.kind}:${target.id}`)
		if (name === undefined) {
			throw new ReviewError('review.mention_not_found', target.kind === 'account'
				? `${JSON.stringify(target.id)} is not a member of this project; mention a current member by account ID, or a role by role ID (27 §5, D150).`
				: `No role ${JSON.stringify(target.id)} in this project; mention a role by role ID, or a current member by account ID (27 §5, D150).`)
		}
		return Object.freeze({ kind: target.kind, id: target.id, name })
	})
	// 職責展開成送出當下擁有它、帳號啟用中的成員（D150）。職責 ID 上面已經確認屬於這個專案；移除成員時他的職責一起刪掉，所以
	// `project_member_roles` 只有成員。
	const holders = roleIds.length === 0
		? []
		: await trx.selectFrom('project_member_roles as mr')
				.innerJoin('accounts as a', 'a.id', 'mr.account_id')
				.select(['mr.account_id', 'mr.role_id'])
				.where(ROLE_HOLDER_ROLE, 'in', roleIds)
				.where(ACCOUNT_DEACTIVATED, 'is', null)
				.execute()
	const recipients = new Map<string, { direct: boolean; roles: string[] }>()
	const recipient = (accountId: string) => {
		let found = recipients.get(accountId)
		if (!found) recipients.set(accountId, found = { direct: false, roles: [] })
		return found
	}
	for (const accountId of accountIds) recipient(accountId).direct = true
	// 職責的順序照 mention 的順序。
	for (const holder of [...holders].sort((a, b) => roleIds.indexOf(a.role_id) - roleIds.indexOf(b.role_id))) recipient(holder.account_id).roles.push(holder.role_id)
	// 人自己寫的訊息不通知自己；Agent token 寫的照樣通知擁有者。
	if (!input.author.agent) recipients.delete(input.author.accountId)
	const base = { project_id: input.projectId, thread_id: input.threadId, message_position: input.position }
	await trx.insertInto('review_mentions').values(mentions.map((mention, position) => ({ ...base, position, target_kind: mention.kind, target_id: mention.id, target_name: mention.name }))).execute()
	const notified = [...recipients.keys()].sort()
	if (notified.length > 0) {
		await trx.insertInto('inbox_items').values(notified.map(accountId => ({
			id: generateUuidV7(),
			...base,
			account_id: accountId,
			direct: recipients.get(accountId)!.direct ? 1 : 0,
			via_roles: JSON.stringify(recipients.get(accountId)!.roles),
			read_at: null,
			created_at: input.now,
		}))).execute()
	}
	return { mentions, notified }
}

export type InboxItemRecord = Readonly<{
	id: string
	projectId: string
	accountId: string
	threadId: string
	/** 訊息在留言串裡的位置。 */
	position: number
	direct: boolean
	viaRoles: readonly string[]
	readAt: number | null
	createdAt: number
}>

/** 標成已讀或未讀的範圍：指定的通知、一個留言串的全部通知，或收件匣的全部。 */
export type InboxSelection = Readonly<{ ids: readonly string[] }> | Readonly<{ threadId: string }> | Readonly<{ all: true }>

function itemOf(row: Selectable<InboxItemsTable>): InboxItemRecord {
	// 只有 `recordMentions` 寫這一欄（職責 ID 的 JSON 陣列）。
	const viaRoles = JSON.parse(row.via_roles) as string[]
	return Object.freeze({
		id: row.id,
		projectId: row.project_id,
		accountId: row.account_id,
		threadId: row.thread_id,
		position: Number(row.message_position),
		direct: Number(row.direct) === 1,
		viaRoles: Object.freeze(viaRoles),
		readAt: row.read_at === null ? null : Number(row.read_at),
		createdAt: Number(row.created_at),
	})
}

export class InboxStore {
	readonly #db: Kysely<PlatformSchema>
	readonly #now: () => number

	constructor(options: Readonly<{ db: Kysely<PlatformSchema>; now?: () => number }>) {
		this.#db = options.db
		this.#now = options.now ?? Date.now
	}

	/** 這個帳號在專案裡看得到的通知：成為成員（`project_members.created_at`）之後收到的。不是成員時什麼都沒有。 */
	#visible(projectId: string, accountId: string) {
		return this.#db.selectFrom('inbox_items as i')
			.innerJoin('project_members as m', join => join.onRef(MEMBER_PROJECT, '=', ITEM_PROJECT).onRef(MEMBER_ACCOUNT, '=', ITEM_ACCOUNT))
			.where(ITEM_PROJECT, '=', projectId)
			.where(ITEM_ACCOUNT, '=', accountId)
			.whereRef(ITEM_CREATED, '>=', MEMBER_JOINED)
	}

	/** 依 ID 由新到舊；`before` 是上一頁最後一則的 ID。 */
	async list(projectId: string, accountId: string, page: Readonly<{ unread?: boolean; before?: string; limit: number }>): Promise<readonly InboxItemRecord[]> {
		let query = this.#visible(projectId, accountId).selectAll('i')
		if (page.unread === true) query = query.where(ITEM_READ, 'is', null)
		if (page.unread === false) query = query.where(ITEM_READ, 'is not', null)
		if (page.before !== undefined) query = query.where(ITEM_ID, '<', page.before)
		return (await query.orderBy(ITEM_ID, 'desc').limit(page.limit).execute()).map(itemOf)
	}

	async unreadCount(projectId: string, accountId: string): Promise<number> {
		const row = await this.#visible(projectId, accountId).where(ITEM_READ, 'is', null).select(eb => eb.fn.countAll<number | string | bigint>().as('count')).executeTakeFirst()
		return Number(row?.count ?? 0)
	}

	/**
	 * 把選到的通知標成已讀（`read`）或未讀，回傳改變了幾則。只動這個帳號自己的通知；已經是那個狀態的不算，已讀的時間不會被改掉。
	 * `ids` 不能是空的（呼叫端檢查）。和列表一樣只動看得到的通知（成為成員之後收到的），移出再加入的人碰不到之前的通知。
	 */
	async mark(projectId: string, accountId: string, selection: InboxSelection, read: boolean): Promise<number> {
		let query = this.#db.updateTable('inbox_items')
			.set({ read_at: read ? this.#now() : null })
			.where('project_id', '=', projectId)
			.where('account_id', '=', accountId)
			.where('id', 'in', this.#visible(projectId, accountId).select(ITEM_ID))
			.where('read_at', read ? 'is' : 'is not', null)
		if ('ids' in selection) query = query.where('id', 'in', [...selection.ids])
		else if ('threadId' in selection) query = query.where('thread_id', '=', selection.threadId)
		return Number((await query.executeTakeFirst()).numUpdatedRows)
	}

}

/** 這些訊息（還在資料庫的）的 mention：鍵是 {@link mentionKey}，每則依 mention 的順序。 */
export async function loadMentions(db: Kysely<PlatformSchema>, projectId: string, refs: readonly MessageRef[]): Promise<ReadonlyMap<string, readonly MentionRecord[]>> {
	const found = new Map<string, MentionRecord[]>()
	for (const groups of chunkedByThread(refs)) {
		const rows = await db.selectFrom('review_mentions').selectAll()
			.where('project_id', '=', projectId)
			.where(eb => eb.or(groups.map(([threadId, positions]) => eb.and([eb('thread_id', '=', threadId), eb('message_position', 'in', positions)]))))
			.orderBy('thread_id').orderBy('message_position').orderBy('position')
			.execute()
		for (const row of rows) {
			const key = mentionKey(row.thread_id, Number(row.message_position))
			const list = found.get(key) ?? []
			list.push(Object.freeze({ kind: row.target_kind as MentionTargetKind, id: row.target_id, name: row.target_name }))
			found.set(key, list)
		}
	}
	return found
}

/** 歸檔前撤回訊息（D75）：它的 mention 和因為它收到的通知一起刪掉（和撤回同一個交易）。 */
export async function forgetMessageMentions(trx: Kysely<PlatformSchema>, projectId: string, ref: MessageRef): Promise<void> {
	await trx.deleteFrom('inbox_items').where('project_id', '=', projectId).where('thread_id', '=', ref.threadId).where('message_position', '=', ref.position).execute()
	await trx.deleteFrom('review_mentions').where('project_id', '=', projectId).where('thread_id', '=', ref.threadId).where('message_position', '=', ref.position).execute()
}

/**
 * 歸檔前標記刪除、清掉內容時（D297）：它的 mention 也是內容，一起刪掉，歸檔時不寫進 Git。因為它收到的通知照樣留著，指向已刪除的訊息
 * （標記刪除不撤回通知；撤回才刪，見 {@link forgetMessageMentions}）。
 */
export async function redactMessageMentions(trx: Kysely<PlatformSchema>, projectId: string, ref: MessageRef): Promise<void> {
	await trx.deleteFrom('review_mentions').where('project_id', '=', projectId).where('thread_id', '=', ref.threadId).where('message_position', '=', ref.position).execute()
}

/** 歸檔落地、留言串從資料庫刪掉時（P1-11）：mention 已經寫進歸檔檔案，從資料庫刪掉；收件匣的通知留著。 */
export async function deleteThreadMentions(trx: Kysely<PlatformSchema>, projectId: string, threadIds: readonly string[]): Promise<void> {
	if (threadIds.length === 0) return
	await trx.deleteFrom('review_mentions').where('project_id', '=', projectId).where('thread_id', 'in', [...threadIds]).execute()
}

/** 刪除專案時刪掉它的 mention 和收件匣（29 §7）。 */
export async function deleteProjectInboxRows(trx: Kysely<PlatformSchema>, projectId: string): Promise<void> {
	await trx.deleteFrom('inbox_items').where('project_id', '=', projectId).execute()
	await trx.deleteFrom('review_mentions').where('project_id', '=', projectId).execute()
}
