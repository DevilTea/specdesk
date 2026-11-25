import type { Kysely, Transaction } from 'kysely'

import { recordProjectOperation, type AuditActor, type AuditAction, type AuditEventInput } from '../accounts/audit'
import type { ChangeSetAuthorsTable, ChangeSetConflictsTable, ChangeSetsTable, PlatformSchema } from '../database/schema'
import { lockLiveProject } from '../projects/operation-log'
import { ProjectError } from '../projects/service'
import type { TrailerIdentity, Via } from './trailers'

/**
 * 變更集的資料（P0-11；23 §3–§4，D21、D132、D133、D176、D182、D184），存在平台資料庫（D72：進行中的協作狀態和
 * 營運用的資料）。內容在 Git，這裡只管資料庫；權限、狀態、鎖和 git 操作在 `src/server/projects/change-sets.ts`。
 *
 * 每個改變狀態的方法都在同一個交易裡寫入專案層級的操作紀錄（`audit_log`，22 §4：同步、衝突、放棄這類不產生
 * commit 的事件記在服務端；D86：每次寫入的細節也留在操作紀錄）：
 * - `change_set.opened`、`change_set.title_changed`、`change_set.marked_ready`；
 * - `change_set.written`（寫入，`details.sequence`、分類、這次解決的衝突）；
 * - `change_set.synced`（同步，`details.conflicts` 是新的衝突；沒有衝突的同步不加寫入序號，D133、D182）；
 * - `change_set.retargeted`（改目標，D83、D182）；
 * - `change_set.abandoned`（D132）；
 * - `change_set.restored`（從遠端備份還原，D87、D184：一律是草稿、沒有核准）；
 * - `change_set.recovered`（崩潰後補上的寫入：git 已經 commit、資料庫還沒記到，或交易日誌復原後補的 commit）；
 * - `change_set.content_lost`（資料目錄遺失而沒有遠端備份，內容回到目標分支的版本，D208）；
 * - `change_set.backup_diverged`（遠端的備份不是這次要推的 commit 的祖先，沒有覆蓋，23 §3 第 7 點）。
 */

export const CHANGE_SET_STATES = Object.freeze(['open', 'merged', 'abandoned'] as const)
export type ChangeSetState = typeof CHANGE_SET_STATES[number]

/** 從備份還原的寫入者不知道寫過哪些分類（備份 trailer 沒有，D184）。 */
export const UNKNOWN_CATEGORY = '*'

export type ChangeSetErrorCode
	= | 'change_set.not_found'
		| 'change_set.closed'
		| 'change_set.invalid_title'
		| 'change_set.invalid_target'
		| 'change_set.target_missing'
		| 'change_set.same_target'
		| 'change_set.invalid_categories'
		| 'change_set.already_ready'
		| 'change_set.backup_not_found'
		| 'change_set.backup_invalid'
		| 'change_set.exists'
		| 'change_set.git_failed'
		| 'change_set.unavailable'
		| 'change_set.no_conflict'
		| 'change_set.unknown_resource'

export const CHANGE_SET_ERROR_HTTP_STATUS: Readonly<Record<ChangeSetErrorCode, number>> = Object.freeze({
	'change_set.no_conflict': 409,
	'change_set.unknown_resource': 422,
	'change_set.not_found': 404,
	'change_set.closed': 409,
	'change_set.invalid_title': 400,
	'change_set.invalid_target': 400,
	'change_set.target_missing': 409,
	'change_set.same_target': 409,
	'change_set.invalid_categories': 400,
	'change_set.already_ready': 409,
	'change_set.backup_not_found': 404,
	'change_set.backup_invalid': 422,
	'change_set.exists': 409,
	'change_set.git_failed': 502,
	'change_set.unavailable': 409,
})

export class ChangeSetError extends Error {
	readonly code: ChangeSetErrorCode

	constructor(code: ChangeSetErrorCode, message: string) {
		super(message)
		this.name = 'ChangeSetError'
		this.code = code
	}
}

export type ChangeSetRecord = Readonly<{
	id: string
	projectId: string
	title: string
	targetBranch: string
	baseCommit: string
	headCommit: string
	state: ChangeSetState
	draft: boolean
	writeSequence: number
	targetGeneration: number
	syncCount: number
	createdBy: TrailerIdentity
	backupDigest: string | null
	backedUpAt: number | null
	readyAt: number | null
	restoredAt: number | null
	/** 資料目錄遺失時沒有遠端備份、內容丟失（D208）。 */
	contentLostAt: number | null
	/** 重新 clone 時保留下來的舊 worktree（資料目錄裡的路徑）。 */
	salvagedPath: string | null
	closedAt: number | null
	closedBy: string | null
	createdAt: number
	updatedAt: number
}>

export type ChangeSetAuthor = Readonly<{ accountId: string; via: Via; category: string; displayName: string; firstWrittenAt: number }>

export type ChangeSetConflict = Readonly<{
	path: string
	kind: string
	key: string
	oursRef: string
	oursCommit: string
	theirsCommit: string
	detectedAt: number
}>

function recordOf(row: ChangeSetsTable): ChangeSetRecord {
	return Object.freeze({
		id: row.id,
		projectId: row.project_id,
		title: row.title,
		targetBranch: row.target_branch,
		baseCommit: row.base_commit,
		headCommit: row.head_commit,
		state: (CHANGE_SET_STATES as readonly string[]).includes(row.state) ? row.state as ChangeSetState : 'abandoned',
		draft: Number(row.draft) !== 0,
		writeSequence: Number(row.write_sequence),
		targetGeneration: Number(row.target_generation),
		syncCount: Number(row.sync_count),
		createdBy: Object.freeze({ accountId: row.created_by ?? '', displayName: row.created_by_name, via: row.created_via as Via }),
		backupDigest: row.backup_digest,
		backedUpAt: row.backed_up_at === null ? null : Number(row.backed_up_at),
		readyAt: row.ready_at === null ? null : Number(row.ready_at),
		restoredAt: row.restored_at === null ? null : Number(row.restored_at),
		contentLostAt: row.content_lost_at === null ? null : Number(row.content_lost_at),
		salvagedPath: row.salvaged_path,
		closedAt: row.closed_at === null ? null : Number(row.closed_at),
		closedBy: row.closed_by,
		createdAt: Number(row.created_at),
		updatedAt: Number(row.updated_at),
	})
}

function authorOf(row: ChangeSetAuthorsTable): ChangeSetAuthor {
	return Object.freeze({ accountId: row.account_id, via: row.via as Via, category: row.category, displayName: row.display_name, firstWrittenAt: Number(row.first_written_at) })
}

function conflictOf(row: ChangeSetConflictsTable): ChangeSetConflict {
	return Object.freeze({ path: row.path, kind: row.resource_kind, key: row.resource_key, oursRef: row.ours_ref, oursCommit: row.ours_commit, theirsCommit: row.theirs_commit, detectedAt: Number(row.detected_at) })
}

export type NewChangeSet = Readonly<{
	id: string
	projectId: string
	title: string
	targetBranch: string
	baseCommit: string
	headCommit: string
	createdBy: TrailerIdentity
	/**
	 * 還原（D184）：一律是草稿，寫入者來自備份 trailer；還沒解的衝突照備份重建（23 §3 第 7 點），`syncCount` 是重建的
	 * 衝突 ref 用掉的編號；`ignoredPaths` 是備份改到、但不在 Workspace 資料夾裡而沒有採用的路徑（記進操作紀錄）。
	 */
	restored?: Readonly<{ authors: readonly TrailerIdentity[]; conflicts: readonly Omit<ChangeSetConflict, 'detectedAt'>[]; syncCount: number; ignoredPaths: readonly string[]; creatorFallback: boolean }>
}>

export type SyncResult = Readonly<{
	baseCommit: string
	headCommit: string
	/** 這次同步新增的衝突（以資源為單位，D176）。 */
	conflicts: readonly Omit<ChangeSetConflict, 'detectedAt'>[]
	/** 有新衝突時，這次同步用掉的編號（`sync_count` 加一）。 */
	consumedSync: boolean
}>

export type ChangeSetStoreOptions = Readonly<{ db: Kysely<PlatformSchema>; now?: () => number }>

type Executor = Kysely<PlatformSchema>

export class ChangeSetStore {
	readonly #db: Kysely<PlatformSchema>
	readonly #now: () => number

	constructor(options: ChangeSetStoreOptions) {
		this.#db = options.db
		this.#now = options.now ?? Date.now
	}

	#transaction<T>(run: (trx: Transaction<PlatformSchema>) => Promise<T>): Promise<T> {
		return this.#db.transaction().execute(run)
	}

	/** 專案的操作紀錄（P0-16），和造成它的資料變更在同一個交易裡。呼叫端已經鎖住專案那一列（{@link #lockProject}）。 */
	async #audit(trx: Executor, record: Readonly<{ projectId: string; id: string }>, actor: AuditActor, action: AuditAction, details: AuditEventInput['details'], now: number): Promise<void> {
		await recordProjectOperation(trx, { actor, action, projectId: record.projectId, target: { kind: 'change_set', id: record.id }, ...(details ? { details } : {}) }, now)
	}

	/**
	 * 先鎖住專案那一列，再鎖變更集（P0-16 的上鎖順序：帳號 → 專案 → token；變更集的列排在專案之後）。專案已經刪除或正在
	 * 刪除時丟出 `project.not_found`：刪除專案的交易不會留下對不到專案的紀錄。
	 */
	async #lockProject(trx: Executor, projectId: string): Promise<void> {
		if (!await lockLiveProject(trx, projectId)) throw new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
	}

	/** 鎖住那一列再讀（不改值的 UPDATE，兩種資料庫都會鎖住）。 */
	async #locked(trx: Executor, projectId: string, id: string): Promise<ChangeSetRecord> {
		await this.#lockProject(trx, projectId)
		await trx.updateTable('change_sets').set(eb => ({ updated_at: eb.ref('updated_at') })).where('id', '=', id).where('project_id', '=', projectId).execute()
		const row = await trx.selectFrom('change_sets').selectAll().where('id', '=', id).where('project_id', '=', projectId).executeTakeFirst()
		if (!row) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
		return recordOf(row)
	}

	async get(projectId: string, id: string): Promise<ChangeSetRecord | undefined> {
		const row = await this.#db.selectFrom('change_sets').selectAll().where('id', '=', id).where('project_id', '=', projectId).executeTakeFirst()
		return row ? recordOf(row) : undefined
	}

	/** ID 屬於哪個專案的變更集（還原時檢查 ID 有沒有被用過）。 */
	async exists(id: string): Promise<Readonly<{ projectId: string; state: ChangeSetState }> | undefined> {
		const row = await this.#db.selectFrom('change_sets').select(['project_id', 'state']).where('id', '=', id).executeTakeFirst()
		return row ? { projectId: row.project_id, state: row.state as ChangeSetState } : undefined
	}

	async list(projectId: string, states?: readonly ChangeSetState[]): Promise<readonly ChangeSetRecord[]> {
		let query = this.#db.selectFrom('change_sets').selectAll().where('project_id', '=', projectId)
		if (states !== undefined) query = query.where('state', 'in', [...states])
		return (await query.orderBy('id').execute()).map(recordOf)
	}

	async authors(id: string): Promise<readonly ChangeSetAuthor[]> {
		return (await this.#db.selectFrom('change_set_authors').selectAll().where('change_set_id', '=', id).orderBy('first_written_at').orderBy('account_id').orderBy('via').orderBy('category').execute()).map(authorOf)
	}

	async conflicts(id: string): Promise<readonly ChangeSetConflict[]> {
		return (await this.#db.selectFrom('change_set_conflicts').selectAll().where('change_set_id', '=', id).orderBy('path').execute()).map(conflictOf)
	}

	async create(input: NewChangeSet, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			await this.#lockProject(trx, input.projectId)
			await trx.insertInto('change_sets').values({
				id: input.id,
				project_id: input.projectId,
				title: input.title,
				target_branch: input.targetBranch,
				base_commit: input.baseCommit,
				head_commit: input.headCommit,
				state: 'open',
				draft: 1,
				write_sequence: 0,
				target_generation: 0,
				sync_count: input.restored?.syncCount ?? 0,
				created_by: input.createdBy.accountId === '' ? null : input.createdBy.accountId,
				created_by_name: input.createdBy.displayName,
				created_via: input.createdBy.via,
				backup_digest: null,
				backed_up_at: null,
				ready_at: null,
				restored_at: input.restored ? now : null,
				content_lost_at: null,
				salvaged_path: null,
				closed_at: null,
				closed_by: null,
				created_at: now,
				updated_at: now,
			}).execute()
			for (const author of input.restored?.authors ?? []) {
				const existing = await trx.selectFrom('change_set_authors').select('account_id').where('change_set_id', '=', input.id).where('account_id', '=', author.accountId).where('via', '=', author.via).where('category', '=', UNKNOWN_CATEGORY).executeTakeFirst()
				if (!existing) await trx.insertInto('change_set_authors').values({ change_set_id: input.id, account_id: author.accountId, via: author.via, category: UNKNOWN_CATEGORY, display_name: author.displayName, first_written_at: now }).execute()
			}
			for (const conflict of input.restored?.conflicts ?? []) await this.#putConflict(trx, input.id, conflict, now)
			const record = recordOf((await trx.selectFrom('change_sets').selectAll().where('id', '=', input.id).executeTakeFirst())!)
			await this.#audit(trx, record, actor, input.restored ? 'change_set.restored' : 'change_set.opened', {
				title: record.title,
				targetBranch: record.targetBranch,
				baseCommit: record.baseCommit,
				...(input.restored ? { headCommit: record.headCommit, createdBy: record.createdBy.accountId, creatorFallback: input.restored.creatorFallback, conflicts: input.restored.conflicts.map(conflict => conflict.path), ignoredPaths: [...input.restored.ignoredPaths] } : {}),
			}, now)
			return record
		})
	}

	/**
	 * 寫入之前先記下寫入者（D23、D178 依分類判斷作者；D85 token 寫的算擁有者寫的）。先記再寫：崩潰時多記一個作者只會
	 * 讓那個人不能核准自己的分類，少記則會讓作者核准自己的內容。回傳這次新加的列，寫入沒有改到任何東西時刪掉它們。
	 */
	async recordAuthors(id: string, author: TrailerIdentity, categories: readonly string[]): Promise<readonly string[]> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const inserted: string[] = []
			for (const category of categories) {
				const existing = await trx.selectFrom('change_set_authors').select('category').where('change_set_id', '=', id).where('account_id', '=', author.accountId).where('via', '=', author.via).where('category', '=', category).executeTakeFirst()
				if (existing) continue
				await trx.insertInto('change_set_authors').values({ change_set_id: id, account_id: author.accountId, via: author.via, category, display_name: author.displayName, first_written_at: now }).execute()
				inserted.push(category)
			}
			return inserted
		})
	}

	async removeAuthors(id: string, author: TrailerIdentity, categories: readonly string[]): Promise<void> {
		if (categories.length === 0) return
		await this.#db.deleteFrom('change_set_authors').where('change_set_id', '=', id).where('account_id', '=', author.accountId).where('via', '=', author.via).where('category', 'in', [...categories]).execute()
	}

	/**
	 * 一次寫入完成（D182：內容寫入和解衝突時寫入序號加一）：新的 head、解決的衝突刪掉、記進操作紀錄。
	 */
	async recordWrite(projectId: string, id: string, input: Readonly<{ headCommit: string; resolved: readonly string[]; categories: readonly string[]; acceptedTarget?: boolean }>, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open') throw closed(before)
			await trx.updateTable('change_sets').set(eb => ({ write_sequence: eb('write_sequence', '+', 1), head_commit: input.headCommit, updated_at: now })).where('id', '=', id).execute()
			if (input.resolved.length > 0) await trx.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).where('path', 'in', [...input.resolved]).execute()
			const after = await this.#locked(trx, projectId, id)
			await this.#audit(trx, before, actor, 'change_set.written', { sequence: after.writeSequence, categories: [...input.categories], resolvedConflicts: [...input.resolved], headCommit: input.headCommit, ...(input.acceptedTarget ? { acceptedTarget: true } : {}) }, now)
			return after
		})
	}

	/**
	 * Git 的 ref 和資料庫記的不同（崩潰在 git 之後、資料庫更新之前；或交易日誌復原後補了 commit）：照 Git 改正 head、
	 * base 和同步的編號，補上崩潰前已經存進 Git ref、資料庫還沒記到的衝突（D176），並當成一次沒有記到的寫入，寫入序號
	 * 加一，讓之前的核准作廢（D182；寧可多作廢）。`expectedHead` 不是目前記的 head 時不改（別人已經改正過）。
	 */
	async recordRecovered(projectId: string, id: string, input: Readonly<{ expectedHead: string; headCommit: string; baseCommit: string; syncCount: number; conflicts: readonly Omit<ChangeSetConflict, 'detectedAt'>[]; reason: string }>): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.headCommit !== input.expectedHead) return before
			await trx.updateTable('change_sets').set(eb => ({
				write_sequence: eb('write_sequence', '+', 1),
				head_commit: input.headCommit,
				base_commit: input.baseCommit,
				sync_count: Math.max(before.syncCount, input.syncCount),
				updated_at: now,
			})).where('id', '=', id).execute()
			if (input.baseCommit !== before.baseCommit) await trx.updateTable('change_set_conflicts').set({ theirs_commit: input.baseCommit }).where('change_set_id', '=', id).execute()
			for (const conflict of input.conflicts) await this.#putConflict(trx, id, conflict, now)
			const after = await this.#locked(trx, projectId, id)
			await this.#audit(trx, before, { kind: 'system' }, 'change_set.recovered', { sequence: after.writeSequence, headCommit: input.headCommit, baseCommit: input.baseCommit, conflicts: input.conflicts.map(conflict => conflict.path), reason: input.reason }, now)
			return after
		})
	}

	async #putConflict(trx: Executor, id: string, conflict: Omit<ChangeSetConflict, 'detectedAt'>, now: number): Promise<void> {
		await trx.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).where('path', '=', conflict.path).execute()
		await trx.insertInto('change_set_conflicts').values({
			change_set_id: id,
			path: conflict.path,
			resource_kind: conflict.kind,
			resource_key: conflict.key,
			ours_ref: conflict.oursRef,
			ours_commit: conflict.oursCommit,
			theirs_commit: conflict.theirsCommit,
			detected_at: now,
		}).execute()
	}

	/**
	 * 改目標（23 §3 第 6 點、D83、D182）：先在資料庫改目標分支，`target_generation` 加一讓核准全部作廢；接著由服務照一般
	 * 的同步把變更集 replay 到新的目標（D176）。中途崩潰時，下一次同步照新的目標進行。
	 */
	async retarget(projectId: string, id: string, targetBranch: string, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open') throw closed(before)
			await trx.updateTable('change_sets').set(eb => ({ target_branch: targetBranch, target_generation: eb('target_generation', '+', 1), updated_at: now })).where('id', '=', id).execute()
			const after = await this.#locked(trx, projectId, id)
			await this.#audit(trx, before, actor, 'change_set.retargeted', { fromTarget: before.targetBranch, targetBranch, targetGeneration: after.targetGeneration }, now)
			return after
		})
	}

	/** 帳號目前的顯示名稱（trailer 的身分，D129）；帳號不存在時回傳 undefined。 */
	async accountDisplayName(accountId: string): Promise<string | undefined> {
		return (await this.#db.selectFrom('accounts').select('display_name').where('id', '=', accountId).executeTakeFirst())?.display_name
	}

	/**
	 * 同步完成（D133、D176）：新的 base 和 head、新的衝突；還沒解決的舊衝突，對方的版本換成新的 base。沒有衝突的同步
	 * 不加寫入序號（D182）。
	 */
	async recordSync(projectId: string, id: string, result: SyncResult, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			await trx.updateTable('change_sets').set(eb => ({
				base_commit: result.baseCommit,
				head_commit: result.headCommit,
				sync_count: result.consumedSync ? eb('sync_count', '+', 1) : eb.ref('sync_count'),
				updated_at: now,
			})).where('id', '=', id).execute()
			await trx.updateTable('change_set_conflicts').set({ theirs_commit: result.baseCommit }).where('change_set_id', '=', id).execute()
			for (const conflict of result.conflicts) await this.#putConflict(trx, id, conflict, now)
			const after = await this.#locked(trx, projectId, id)
			await this.#audit(trx, before, actor, 'change_set.synced', {
				targetBranch: after.targetBranch,
				fromBase: before.baseCommit,
				baseCommit: result.baseCommit,
				headCommit: result.headCommit,
				conflicts: result.conflicts.map(conflict => conflict.path),
			}, now)
			return after
		})
	}

	async setTitle(projectId: string, id: string, title: string, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open') throw closed(before)
			if (before.title === title) return before
			await trx.updateTable('change_sets').set({ title, updated_at: now }).where('id', '=', id).execute()
			await this.#audit(trx, before, actor, 'change_set.title_changed', { from: before.title, title }, now)
			return this.#locked(trx, projectId, id)
		})
	}

	async markReady(projectId: string, id: string, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open') throw closed(before)
			if (!before.draft) throw new ChangeSetError('change_set.already_ready', 'The change set is already marked ready for review.')
			await trx.updateTable('change_sets').set({ draft: 0, ready_at: now, updated_at: now }).where('id', '=', id).execute()
			await this.#audit(trx, before, actor, 'change_set.marked_ready', { sequence: before.writeSequence }, now)
			return this.#locked(trx, projectId, id)
		})
	}

	/** 放棄（D132）或 merge（P0-13）：狀態改掉、衝突的紀錄刪掉。 */
	async close(projectId: string, id: string, state: Exclude<ChangeSetState, 'open'>, actor: AuditActor, details: AuditEventInput['details'] = {}): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open') throw closed(before)
			await trx.updateTable('change_sets').set({ state, closed_at: now, closed_by: actor.kind === 'account' ? actor.accountId : actor.kind, updated_at: now }).where('id', '=', id).execute()
			await trx.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).execute()
			if (state === 'abandoned') await this.#audit(trx, before, actor, 'change_set.abandoned', { sequence: before.writeSequence, ...details }, now)
			return this.#locked(trx, projectId, id)
		})
	}

	/**
	 * 資料目錄遺失（或 clone 壞掉）重新 clone 之後重建（23 §6）：一律回到草稿、寫入序號加一讓核准全部作廢（D184；備份可能
	 * 比最後一次寫入舊）。衝突照備份重建（23 §3 第 7 點）；沒有備份時內容回到目標分支的版本、標成內容丟失（D208）。
	 * `salvagedPath` 是保留下來的舊 worktree，`salvaged` 表示它的 Workspace 已經搬進重建的內容。
	 */
	async recordRebuilt(projectId: string, id: string, input: Readonly<{
		baseCommit: string
		headCommit: string
		source: 'backup' | 'salvage' | 'none'
		conflicts: readonly Omit<ChangeSetConflict, 'detectedAt'>[]
		syncCount: number
		ignoredPaths: readonly string[]
		salvagedPath: string | null
		salvaged: boolean
	}>): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			const lost = input.source === 'none'
			await trx.updateTable('change_sets').set(eb => ({
				base_commit: input.baseCommit,
				head_commit: input.headCommit,
				draft: 1,
				ready_at: null,
				write_sequence: eb('write_sequence', '+', 1),
				sync_count: Math.max(before.syncCount, input.syncCount),
				restored_at: now,
				...(lost ? { content_lost_at: now } : {}),
				...(input.salvagedPath !== null ? { salvaged_path: input.salvagedPath } : {}),
				updated_at: now,
			})).where('id', '=', id).execute()
			const previous = (await trx.selectFrom('change_set_conflicts').select('path').where('change_set_id', '=', id).execute()).map(row => row.path)
			await trx.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).execute()
			for (const conflict of input.conflicts) await this.#putConflict(trx, id, conflict, now)
			const after = await this.#locked(trx, projectId, id)
			await this.#audit(trx, before, { kind: 'system' }, lost ? 'change_set.content_lost' : 'change_set.restored', {
				sequence: after.writeSequence,
				headCommit: input.headCommit,
				baseCommit: input.baseCommit,
				source: input.source,
				conflicts: input.conflicts.map(conflict => conflict.path),
				lostConflicts: previous.filter(path => !input.conflicts.some(conflict => conflict.path === path)),
				ignoredPaths: [...input.ignoredPaths],
				salvagedPath: input.salvagedPath,
				salvaged: input.salvaged,
			}, now)
			return after
		})
	}

	/** 只記一筆操作紀錄、不改變更集（例如遠端的備份和這裡的不一致，沒有覆蓋）。 */
	async note(projectId: string, id: string, action: Extract<AuditAction, 'change_set.backup_diverged'>, details: AuditEventInput['details']): Promise<void> {
		await this.#transaction(async (trx) => {
			await this.#lockProject(trx, projectId)
			await this.#audit(trx, { projectId, id }, { kind: 'system' }, action, details, this.#now())
		})
	}

	/** 推上去的備份（D87）；`digest` 是 null 時是遠端的備份已經刪掉。 */
	async setBackup(id: string, digest: string | null): Promise<void> {
		await this.#db.updateTable('change_sets').set({ backup_digest: digest, backed_up_at: digest === null ? null : this.#now() }).where('id', '=', id).execute()
	}
}

function closed(record: ChangeSetRecord): ChangeSetError {
	return new ChangeSetError('change_set.closed', `The change set is ${record.state}; only an open change set can change.`)
}

/** 刪除專案時刪掉它的變更集（29 §7，`lifecycle.ts` 的 `deleteTables`）。 */
export async function deleteProjectChangeSetRows(trx: Kysely<PlatformSchema>, projectId: string): Promise<void> {
	const ids = (await trx.selectFrom('change_sets').select('id').where('project_id', '=', projectId).execute()).map(row => row.id)
	if (ids.length > 0) {
		await trx.deleteFrom('change_set_conflicts').where('change_set_id', 'in', ids).execute()
		await trx.deleteFrom('change_set_authors').where('change_set_id', 'in', ids).execute()
	}
	await trx.deleteFrom('change_sets').where('project_id', '=', projectId).execute()
}
