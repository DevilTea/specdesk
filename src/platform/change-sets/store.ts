import type { Kysely, Transaction } from 'kysely'

import { recordProjectOperation, type AuditActor, type AuditAction, type AuditEventInput } from '../accounts/audit'
import type { ChangeSetAuthorsTable, ChangeSetConflictsTable, ChangeSetsTable, PlatformSchema } from '../database/schema'
import { lockLiveProject } from '../projects/operation-log'
import { CONTENT_CATEGORIES, type ContentCategory } from '../projects/permissions'
import { ProjectError } from '../projects/service'
import { deleteApprovalRows, invalidateApprovals } from './approval-rows'
import type { TrailerIdentity, Via } from './trailers'

/**
 * 變更集的資料（P0-11；23 §3–§4，D21、D132、D133、D176、D182、D184），存在平台資料庫（D72：進行中的協作狀態和
 * 營運用的資料）。內容在 Git，這裡只管資料庫；權限、狀態、鎖和 git 操作在 `src/server/projects/change-sets.ts`。
 *
 * 每個改變狀態的方法都在同一個交易裡寫入專案層級的操作紀錄（`audit_log`，22 §4：同步、衝突、放棄這類不產生
 * commit 的事件記在服務端；D86：每次寫入的細節也留在操作紀錄）：
 * - `change_set.opened`、`change_set.title_changed`、`change_set.marked_ready`；
 * - `change_set.written`（寫入，`details.sequence`、分類、這次解決的衝突）；
 * - `change_set.synced`（同步，`details.conflicts` 是新的衝突、`details.resolvedConflicts` 是兩邊的內容已經一樣而自動解除的；都不加寫入序號，D133、D182、D547 (6)）；
 * - `change_set.retargeted`（改目標，D83、D182）；
 * - `change_set.abandoned`（D132）；
 * - `change_set.restored`（從遠端備份還原，D87、D184：一律是草稿、沒有核准）；
 * - `change_set.recovered`（崩潰後補上的寫入：git 已經 commit、資料庫還沒記到，或交易日誌復原後補的 commit；
 *   有寫入查不出是誰寫的，或寫入者對不到帳號時 `details.unknownWriters` 是 true，D543、D579 (9)，還原和重建時也一樣；`details.unchanged` 是補齊之後和 base 相同）；
 * - `change_set.content_lost`（資料目錄遺失而沒有遠端備份，內容回到目標分支的版本，D208；從來沒有寫入過的不記，D548）；
 * - `change_set.backup_diverged`（遠端的備份不是這次要推的 commit 的祖先，沒有覆蓋，23 §3 第 7 點）。
 *
 * 寫入序號或目標世代改變的那幾個方法（寫入、補齊、重建、改目標）在同一個交易裡讓核准全部作廢，記一筆
 * `change_set.approvals_invalidated`（P0-12、D124、D182，`approval-rows.ts`）；關閉時刪掉進行中的核准。
 */

export const CHANGE_SET_STATES = Object.freeze(['open', 'merged', 'abandoned'] as const)

/** 變更集的種類：一般的變更集，或分支合併的合併變更集（P0-14、23 §5.1、D83、D180）。 */
export const CHANGE_SET_KINDS = Object.freeze(['change-set', 'merge-change-set'] as const)
export type ChangeSetKind = typeof CHANGE_SET_KINDS[number]

/** 分支合併找到的外部 commit（D180）和它改到的 Workspace 路徑（和每一個 parent 都不同的，〔推得：D180〕）。 */
export type ExternalCommit = Readonly<{ commit: string; paths: readonly string[] }>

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
		/** 資料目錄裡的檔案擁有者或權限不對，git 不能用（25 §2〔推得：D215〕）：只記錄並標出，不搬開、不重建。 */
		| 'change_set.local_configuration'
		| 'change_set.unavailable'
		| 'change_set.no_conflict'
		| 'change_set.unknown_resource'
		| 'change_set.backup_not_diverged'
		| 'change_set.backup_changed'
		| 'change_set.backups_disabled'
		| 'change_set.merge_pending'
		| 'change_set.merge_claim_changed'
		/** 同一組來源和目的已經有開啟中的合併變更集（23 §5.1〔推得：D83、D182〕）。 */
		| 'change_set.merge_change_set_open'
		/** 合併變更集不能改目標分支（23 §5.1〔推得：D83、D182〕）。 */
		| 'change_set.merge_change_set_retarget'
		/** 目標分支不是長期分支（23 §5.1〔推得：D83〕：變更集只能 merge 到長期分支）。 */
		| 'change_set.not_long_lived'
		/** 合併變更集的備份沒有這個專案驗得過的簽章，是外來的，不能還原成合併變更集（23 §5.1〔推得：D83、D209、D210〕、D224）。 */
		| 'change_set.backup_unverified'
		/** 從 MCP 還原合併變更集的備份：要 `branch.merge`，MCP 不提供（22 §2〔推得〕）。 */
		| 'change_set.merge_change_set_mcp'
		/** 語意 diff、Impact 指定的比較基準不是這個專案 clone 裡的 commit（P1-13，24 §1 的 `get_changes(base?)`）。 */
		| 'change_set.invalid_base'

export const CHANGE_SET_ERROR_HTTP_STATUS: Readonly<Record<ChangeSetErrorCode, number>> = Object.freeze({
	'change_set.no_conflict': 409,
	'change_set.unknown_resource': 422,
	'change_set.backup_not_diverged': 409,
	'change_set.backup_changed': 409,
	'change_set.backups_disabled': 409,
	'change_set.merge_pending': 409,
	'change_set.merge_claim_changed': 409,
	'change_set.merge_change_set_open': 409,
	'change_set.merge_change_set_retarget': 409,
	'change_set.not_long_lived': 409,
	'change_set.backup_unverified': 409,
	'change_set.merge_change_set_mcp': 403,
	'change_set.invalid_base': 400,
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
	'change_set.local_configuration': 500,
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

/**
 * 變更集關閉時改到的分類（P1-10、D167）：和開啟中用的 `changedCategories` 同一個判斷（合併變更集照它的核准範圍），`assets` 是有沒有改到 Asset（只是紀錄：Asset 不算定案用的分類，D289）。
 * 關閉之後 base 到 head 的 commit 可能不在（例如重新 clone），錨定在這個變更集上的 Review 留言串照它判斷誰能定案。
 */
export type ClosedCategories = Readonly<{ categories: readonly ContentCategory[]; assets: boolean }>

function parseClosedCategories(raw: string | null): ClosedCategories | null {
	if (raw === null) return null
	try {
		const value = JSON.parse(raw) as unknown
		if (typeof value !== 'object' || value === null) return null
		const { categories, assets } = value as Record<string, unknown>
		if (!Array.isArray(categories) || !categories.every(item => (CONTENT_CATEGORIES as readonly unknown[]).includes(item)) || typeof assets !== 'boolean') return null
		return Object.freeze({ categories: Object.freeze([...categories] as ContentCategory[]), assets })
	}
	catch {
		return null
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
	/** 這個服務最後推上去（或還原時採用）的備份 commit，和正要推的那一個（23 §3 第 7 點「備份的來源」）。 */
	backupCommit: string | null
	backupPendingCommit: string | null
	/** `backupCommit`、`backupPendingCommit` 推出去時的寫入序號（重建時判斷最後的寫入有沒有推上去，D208）。 */
	backupSequence: number | null
	backupPendingSequence: number | null
	/** 遠端的備份和本機分歧：停止備份，等人決定重新備份（23 §3 第 7 點）。 */
	backupDivergedAt: number | null
	backupDivergedCommit: string | null
	/** 進行中的寫入（崩潰後照它判斷沒有 commit 的變更是誰寫的）。 */
	pendingWriter: PendingWriter | null
	readyAt: number | null
	restoredAt: number | null
	/** 資料目錄遺失時沒有遠端備份、內容丟失（D208）。 */
	contentLostAt: number | null
	/** 內容整個回到目標分支的版本（D208：沒有任何可以採用的備份或保留的 worktree）；合併變更集這時不能 merge（23 §5.1）。 */
	contentResetAt: number | null
	/** 重新 clone 時保留下來的舊 worktree（資料目錄裡的路徑）。 */
	salvagedPath: string | null
	/**
	 * merge 正要推上去、結果還沒確定的 squash commit（P0-13，23 §5 第 5 點）。不是 null 時不接受寫入、同步、改目標和放棄
	 * （`change_set.merge_pending`），直到以遠端 Git 確定它有沒有進到目標分支。
	 */
	mergePending: Readonly<{ commit: string; target: string; base: string; sequence: number; at: number }> | null
	/** merge 進目標分支的 squash commit（D86）。 */
	mergedCommit: string | null
	/** 目標分支上自稱是這個變更集的 merge、卻不是服務推的 commit（不採用，P0-13）。 */
	mergeClaimCommit: string | null
	/** 人確認不是這個變更集 merge 而解除的自稱 merge（D218）：再看到時不擋住 merge。 */
	mergeClaimsDismissed: readonly string[]
	/** 「算完後 merge」（D506）；還在不在等用 {@link activeMergeWait} 判斷。 */
	mergeWait: MergeWait | null
	/** 一般的變更集，或分支合併的合併變更集（P0-14、23 §5.1）。 */
	kind: ChangeSetKind
	/** 合併變更集的來源分支和建立時固定的來源 commit（23 §5.1〔推得：D182〕）；一般的變更集是 null。 */
	source: Readonly<{ branch: string; commit: string }> | null
	closedAt: number | null
	closedBy: string | null
	/** 關閉時改到的分類（P1-10、D167，{@link ClosedCategories}）；開啟中、算不出來或關閉早於這份紀錄時是 null。 */
	closedCategories: ClosedCategories | null
	createdAt: number
	updatedAt: number
}>

/** 進行中的寫入：寫入者和這次新記下的作者分類（放棄這次寫入時刪掉它們）。 */
export type PendingWriter = Readonly<{ accountId: string; via: Via; displayName: string; inserted: readonly string[] }>

/** JSON 陣列的 commit（`merge_claims_dismissed`）；格式不對時當成空的。 */
function parseCommitList(raw: string | null): readonly string[] {
	if (raw === null) return Object.freeze([])
	try {
		const value = JSON.parse(raw) as unknown
		return Object.freeze(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
	}
	catch {
		return Object.freeze([])
	}
}

function parsePending(raw: string | null): PendingWriter | null {
	if (raw === null) return null
	try {
		const value = JSON.parse(raw) as PendingWriter
		return typeof value.accountId === 'string' && typeof value.via === 'string' && Array.isArray(value.inserted) ? Object.freeze({ ...value, inserted: Object.freeze([...value.inserted]) }) : null
	}
	catch {
		return null
	}
}

export type ChangeSetAuthor = Readonly<{ accountId: string; via: Via; category: string; displayName: string; firstWrittenAt: number }>

/** 「算完後 merge」（D506）：誰按的、按的時候的版本；`stopped` 是沒有 merge 就停下來的原因。 */
export type MergeWait = Readonly<{
	id: string
	accountId: string
	displayName: string
	writeSequence: number
	targetGeneration: number
	at: number
	stopped?: MergeWaitStop
}>

export type MergeWaitStop = Readonly<{
	code: string
	/** 擋下來的項目：代碼、訊息和位置（最多 {@link MERGE_WAIT_DIAGNOSTICS} 筆）。 */
	diagnostics: readonly Readonly<{ code: string; message: string; path: string }>[]
	at: number
}>

/** 停下來的原因最多記幾筆診斷；完整的清單用 validate 讀。 */
export const MERGE_WAIT_DIAGNOSTICS = 20

/**
 * 現在還在等的「算完後 merge」。內容或目標在按了之後換過（寫入序號、目標世代不同）的不算：按的人沒有看過新的內容，要重新按（D506）。
 */
export function activeMergeWait(record: Pick<ChangeSetRecord, 'state' | 'mergeWait' | 'writeSequence' | 'targetGeneration'>): MergeWait | undefined {
	const wait = record.mergeWait
	return record.state === 'open' && wait && !wait.stopped && wait.writeSequence === record.writeSequence && wait.targetGeneration === record.targetGeneration ? wait : undefined
}

function parseMergeWait(value: string | null): MergeWait | null {
	if (value === null) return null
	try { return Object.freeze(JSON.parse(value) as MergeWait) }
	catch { return null }
}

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
		backupCommit: row.backup_commit,
		backupPendingCommit: row.backup_pending_commit,
		backupSequence: row.backup_sequence === null ? null : Number(row.backup_sequence),
		backupPendingSequence: row.backup_pending_sequence === null ? null : Number(row.backup_pending_sequence),
		backupDivergedAt: row.backup_diverged_at === null ? null : Number(row.backup_diverged_at),
		backupDivergedCommit: row.backup_diverged_commit,
		pendingWriter: parsePending(row.pending_writer),
		readyAt: row.ready_at === null ? null : Number(row.ready_at),
		restoredAt: row.restored_at === null ? null : Number(row.restored_at),
		contentLostAt: row.content_lost_at === null ? null : Number(row.content_lost_at),
		contentResetAt: row.content_reset_at === null ? null : Number(row.content_reset_at),
		salvagedPath: row.salvaged_path,
		mergePending: row.merge_pending_commit === null || row.merge_pending_target === null || row.merge_pending_base === null ? null : Object.freeze({ commit: row.merge_pending_commit, target: row.merge_pending_target, base: row.merge_pending_base, sequence: Number(row.merge_pending_sequence ?? 0), at: Number(row.merge_pending_at ?? 0) }),
		mergedCommit: row.merged_commit,
		mergeClaimCommit: row.merge_claim_commit,
		mergeClaimsDismissed: parseCommitList(row.merge_claims_dismissed),
		mergeWait: parseMergeWait(row.merge_wait ?? null),
		kind: row.kind === 'merge-change-set' ? 'merge-change-set' : 'change-set',
		source: row.kind === 'merge-change-set' && row.source_branch !== null && row.source_commit !== null ? Object.freeze({ branch: row.source_branch, commit: row.source_commit }) : null,
		closedAt: row.closed_at === null ? null : Number(row.closed_at),
		closedBy: row.closed_by,
		closedCategories: parseClosedCategories(row.closed_categories ?? null),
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
	restored?: Readonly<{ authors: readonly TrailerIdentity[]; conflicts: readonly Omit<ChangeSetConflict, 'detectedAt'>[]; syncCount: number; ignoredPaths: readonly string[]; droppedConflicts: readonly string[]; creatorFallback: boolean; backupCommit: string; kept?: KeptGitData | null; sequence?: number | null; /** 有寫入者對不到帳號（D579 (9)）。 */ unknownWriters?: boolean }>
	/**
	 * 合併變更集（P0-14、23 §5.1）：來源分支、固定的來源 commit 和找到的外部 commit。不是還原時，`conflicts` 是以資源為單位合併
	 * 時的衝突（`syncCount` 是用掉的衝突 ref 編號），`ready` 是 D222：沒有衝突、只因為外部 commit 而開的一開始就是「可以審查」。
	 * 同一組來源和目的已經有開啟中的合併變更集時拒絕（`change_set.merge_change_set_open`）。
	 */
	merge?: Readonly<{ sourceBranch: string; sourceCommit: string; externalCommits: readonly ExternalCommit[]; conflicts?: readonly Omit<ChangeSetConflict, 'detectedAt'>[]; syncCount?: number; ready?: boolean }>
}>

/** 同一個 ID 在本機已經有的 Git 資料，還原時搬到旁邊保留（ref 改名到 `refs/specdesk/orphans/…`，worktree 搬到 `salvage/`）。 */
export type KeptGitData = Readonly<{ head: string | null; keptRef: string | null; keptRefs: readonly string[]; salvagedPath: string | null }>

export type SyncResult = Readonly<{
	baseCommit: string
	headCommit: string
	/** 這次同步新增的衝突（以資源為單位，D176）。 */
	conflicts: readonly Omit<ChangeSetConflict, 'detectedAt'>[]
	/** 有新衝突時，這次同步用掉的編號（`sync_count` 加一）。 */
	consumedSync: boolean
	/** 兩邊的內容已經一樣、自動解除的衝突（D547 (6)）。 */
	settled?: readonly string[]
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

	/** 合併變更集建立時找到的外部 commit（D180），照順序。 */
	async externalCommits(id: string): Promise<readonly ExternalCommit[]> {
		const rows = await this.#db.selectFrom('change_set_external_commits').selectAll().where('change_set_id', '=', id).orderBy('position').execute()
		return rows.map(row => Object.freeze({ commit: row.commit_id, paths: Object.freeze(parseCommitList(row.paths)) }))
	}

	async conflicts(id: string): Promise<readonly ChangeSetConflict[]> {
		return (await this.#db.selectFrom('change_set_conflicts').selectAll().where('change_set_id', '=', id).orderBy('path').execute()).map(conflictOf)
	}

	async create(input: NewChangeSet, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			await this.#lockProject(trx, input.projectId)
			if (input.merge) {
				const open = await trx.selectFrom('change_sets').select('id').where('project_id', '=', input.projectId).where('kind', '=', 'merge-change-set').where('state', '=', 'open').where('source_branch', '=', input.merge.sourceBranch).where('target_branch', '=', input.targetBranch).executeTakeFirst()
				if (open) throw new ChangeSetError('change_set.merge_change_set_open', `The merge change set ${open.id} for ${input.merge.sourceBranch} → ${input.targetBranch} is still open; finish or abandon it first (23 §5.1).`)
			}
			const ready = input.merge?.ready === true && input.restored === undefined
			await trx.insertInto('change_sets').values({
				id: input.id,
				project_id: input.projectId,
				title: input.title,
				target_branch: input.targetBranch,
				base_commit: input.baseCommit,
				head_commit: input.headCommit,
				state: 'open',
				draft: ready ? 0 : 1,
				// 還原時寫入序號從備份簽進的序號接下去（23 §3 第 7 點〔推得：D182、D210〕）：同一個變更集早先的備份推回去一定比較舊。
				write_sequence: input.restored ? (input.restored.sequence ?? 0) + 1 : 0,
				target_generation: 0,
				sync_count: input.restored?.syncCount ?? input.merge?.syncCount ?? 0,
				created_by: input.createdBy.accountId === '' ? null : input.createdBy.accountId,
				created_by_name: input.createdBy.displayName,
				created_via: input.createdBy.via,
				backup_digest: null,
				backed_up_at: null,
				backup_commit: input.restored?.backupCommit ?? null,
				backup_pending_commit: null,
				backup_sequence: input.restored?.backupCommit ? input.restored.sequence ?? 0 : null,
				backup_pending_sequence: null,
				backup_diverged_at: null,
				backup_diverged_commit: null,
				pending_writer: null,
				ready_at: ready ? now : null,
				restored_at: input.restored ? now : null,
				content_lost_at: null,
				salvaged_path: input.restored?.kept?.salvagedPath ?? null,
				closed_at: null,
				closed_by: null,
				created_at: now,
				updated_at: now,
				kind: input.merge ? 'merge-change-set' : 'change-set',
				source_branch: input.merge?.sourceBranch ?? null,
				source_commit: input.merge?.sourceCommit ?? null,
				content_reset_at: null,
			}).execute()
			for (const [position, external] of (input.merge?.externalCommits ?? []).entries())
				await trx.insertInto('change_set_external_commits').values({ change_set_id: input.id, position, commit_id: external.commit, paths: JSON.stringify(external.paths) }).execute()
			if (!input.restored) for (const conflict of input.merge?.conflicts ?? []) await this.#putConflict(trx, input.id, conflict, now)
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
				...(input.merge ? { kind: 'merge-change-set', sourceBranch: input.merge.sourceBranch, sourceCommit: input.merge.sourceCommit, externalCommits: input.merge.externalCommits.map(item => item.commit), ...(input.restored ? {} : { conflicts: (input.merge.conflicts ?? []).map(conflict => conflict.path), ready }) } : {}),
				...(input.restored ? { headCommit: record.headCommit, createdBy: record.createdBy.accountId, creatorFallback: input.restored.creatorFallback, conflicts: input.restored.conflicts.map(conflict => conflict.path), ignoredPaths: [...input.restored.ignoredPaths], droppedConflicts: [...input.restored.droppedConflicts], backupCommit: input.restored.backupCommit, ...(input.restored.unknownWriters ? { unknownWriters: true } : {}) } : {}),
			}, now)
			if (input.restored?.kept) await this.#audit(trx, record, { kind: 'system' }, 'change_set.worktree_kept', { reason: 'the restored change set had local Git data already', ...input.restored.kept }, now)
			return record
		})
	}

	/**
	 * 寫入之前先記下寫入者（D23、D178 依分類判斷作者；D85 token 寫的算擁有者寫的）。先記再寫：崩潰時多記一個作者只會
	 * 讓那個人不能核准自己的分類，少記則會讓作者核准自己的內容。回傳這次新加的列，寫入沒有改到任何東西時刪掉它們。
	 */
	async recordAuthors(id: string, author: TrailerIdentity, categories: readonly string[], pending = false): Promise<readonly string[]> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const inserted: string[] = []
			const current = pending ? parsePending((await trx.selectFrom('change_sets').select('pending_writer').where('id', '=', id).executeTakeFirst())?.pending_writer ?? null) : null
			for (const category of categories) {
				const existing = await trx.selectFrom('change_set_authors').select('category').where('change_set_id', '=', id).where('account_id', '=', author.accountId).where('via', '=', author.via).where('category', '=', category).executeTakeFirst()
				if (existing) continue
				await trx.insertInto('change_set_authors').values({ change_set_id: id, account_id: author.accountId, via: author.via, category, display_name: author.displayName, first_written_at: now }).execute()
				inserted.push(category)
			}
			// 進行中的寫入：記下寫入者和這次新加的列，崩潰後照它判斷、放棄時刪掉。
			if (pending) {
				const same = current?.accountId === author.accountId && current.via === author.via
				const merged: PendingWriter = { accountId: author.accountId, via: author.via, displayName: author.displayName, inserted: [...new Set([...(same ? current.inserted : []), ...inserted])] }
				await trx.updateTable('change_sets').set({ pending_writer: JSON.stringify(merged) }).where('id', '=', id).execute()
			}
			return inserted
		})
	}

	/** 進行中的寫入結束（沒有改到東西、或整個放棄）：刪掉這次新加的作者，清掉進行中的紀錄。 */
	async endPendingWrite(id: string, removeInserted: boolean): Promise<void> {
		await this.#transaction(async (trx) => {
			const pending = parsePending((await trx.selectFrom('change_sets').select('pending_writer').where('id', '=', id).executeTakeFirst())?.pending_writer ?? null)
			if (pending && removeInserted && pending.inserted.length > 0) await trx.deleteFrom('change_set_authors').where('change_set_id', '=', id).where('account_id', '=', pending.accountId).where('via', '=', pending.via).where('category', 'in', [...pending.inserted]).execute()
			await trx.updateTable('change_sets').set({ pending_writer: null }).where('id', '=', id).execute()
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
			await trx.updateTable('change_sets').set(eb => ({ write_sequence: eb('write_sequence', '+', 1), head_commit: input.headCommit, pending_writer: null, updated_at: now })).where('id', '=', id).execute()
			if (input.resolved.length > 0) await trx.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).where('path', 'in', [...input.resolved]).execute()
			const after = await this.#locked(trx, projectId, id)
			await this.#audit(trx, before, actor, 'change_set.written', { sequence: after.writeSequence, categories: [...input.categories], resolvedConflicts: [...input.resolved], headCommit: input.headCommit, ...(input.acceptedTarget ? { acceptedTarget: true } : {}) }, now)
			await invalidateApprovals(trx, { projectId, changeSetId: id, actor, reason: 'written', sequence: after.writeSequence, targetGeneration: after.targetGeneration }, now)
			return after
		})
	}

	/**
	 * Git 的 ref 和資料庫記的不同（崩潰在 git 之後、資料庫更新之前；或交易日誌復原後補了 commit）：照 Git 改正 head、
	 * base 和同步的編號，補上崩潰前已經存進 Git ref、資料庫還沒記到的衝突（D176），並當成一次沒有記到的寫入，寫入序號
	 * 加一，讓之前的核准作廢（D182；寧可多作廢）。`unknownWriters`：補上的寫入裡有查不出是誰寫的，在操作紀錄標明（D543）。
	 * `unchanged`：補齊之後的內容和 base 相同；不知道時不給（{@link neverWritten} 照它判斷）。`settled` 是兩邊的內容已經一樣、自動解除的衝突
	 * （D547 (6)）。
	 * `expectedHead` 不是目前記的 head 時不改（別人已經改正過）。本機最後一個備份的寫入序號（`sequenceFloor`）比資料庫大時從它接下去（和重建
	 * 一樣，23 §3 第 7 點），之後的寫入和備份才不會被當成比較舊的。
	 */
	async recordRecovered(projectId: string, id: string, input: Readonly<{ expectedHead: string; headCommit: string; baseCommit: string; syncCount: number; conflicts: readonly Omit<ChangeSetConflict, 'detectedAt'>[]; settled?: readonly string[]; unknownWriters: boolean; unchanged?: boolean; reason: string; sequenceFloor?: number | undefined }>): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.headCommit !== input.expectedHead) return before
			await trx.updateTable('change_sets').set({
				write_sequence: Math.max(before.writeSequence, input.sequenceFloor ?? 0) + 1,
				head_commit: input.headCommit,
				base_commit: input.baseCommit,
				sync_count: Math.max(before.syncCount, input.syncCount),
				pending_writer: null,
				updated_at: now,
			}).where('id', '=', id).execute()
			await this.#dropConflicts(trx, id, input.settled ?? [])
			if (input.baseCommit !== before.baseCommit) await trx.updateTable('change_set_conflicts').set({ theirs_commit: input.baseCommit }).where('change_set_id', '=', id).execute()
			for (const conflict of input.conflicts) await this.#putConflict(trx, id, conflict, now)
			const after = await this.#locked(trx, projectId, id)
			await this.#audit(trx, before, { kind: 'system' }, 'change_set.recovered', { sequence: after.writeSequence, headCommit: input.headCommit, baseCommit: input.baseCommit, conflicts: input.conflicts.map(conflict => conflict.path), ...(input.settled && input.settled.length > 0 ? { resolvedConflicts: [...input.settled] } : {}), reason: input.reason, unknownWriters: input.unknownWriters, unchanged: input.unchanged === true }, now)
			await invalidateApprovals(trx, { projectId, changeSetId: id, actor: { kind: 'system' }, reason: 'recovered', sequence: after.writeSequence, targetGeneration: after.targetGeneration }, now)
			return after
		})
	}

	async #dropConflicts(trx: Executor, id: string, paths: readonly string[]): Promise<void> {
		if (paths.length > 0) await trx.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).where('path', 'in', [...paths]).execute()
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
			await invalidateApprovals(trx, { projectId, changeSetId: id, actor, reason: 'retargeted', sequence: after.writeSequence, targetGeneration: after.targetGeneration }, now)
			return after
		})
	}

	/** 帳號目前的顯示名稱（trailer 的身分，D129）；帳號不存在時回傳 undefined。 */
	async accountDisplayName(accountId: string): Promise<string | undefined> {
		return (await this.#db.selectFrom('accounts').select('display_name').where('id', '=', accountId).executeTakeFirst())?.display_name
	}

	/**
	 * 同步完成（D133、D176）：新的 base 和 head、新的衝突；還沒解決的舊衝突，對方的版本換成新的 base，兩邊已經一樣的（`settled`）
	 * 解除。同步不加寫入序號、不作廢核准，解除衝突也不算寫入（D182、D547 (6)）。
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
			await this.#dropConflicts(trx, id, result.settled ?? [])
			await trx.updateTable('change_set_conflicts').set({ theirs_commit: result.baseCommit }).where('change_set_id', '=', id).execute()
			for (const conflict of result.conflicts) await this.#putConflict(trx, id, conflict, now)
			const after = await this.#locked(trx, projectId, id)
			await this.#audit(trx, before, actor, 'change_set.synced', {
				targetBranch: after.targetBranch,
				fromBase: before.baseCommit,
				baseCommit: result.baseCommit,
				fromHead: before.headCommit,
				headCommit: result.headCommit,
				conflicts: result.conflicts.map(conflict => conflict.path),
				...(result.settled && result.settled.length > 0 ? { resolvedConflicts: [...result.settled] } : {}),
			}, now)
			return after
		})
	}

	/**
	 * `head` 是不是變更集在目前的寫入序號和目標世代裡有過的 head：現在的，或最後一次寫入（補齊、重建）之後、之後的同步之前的。只看這個資料庫的操作
	 * 紀錄（不清理，D207），所以資料庫還原之前的另一份內容，序號一樣也不算（D182）。同步不加序號，之前的 head 照樣算（D133）。
	 */
	async hadHead(record: ChangeSetRecord, head: string): Promise<boolean> {
		if (head === record.headCommit) return true
		const events = await this.#db.selectFrom('audit_log').select(['action', 'details']).where('scope', '=', 'project').where('project_id', '=', record.projectId).where('target_kind', '=', 'change_set').where('target_id', '=', record.id)
			.where('action', 'in', ['change_set.opened', 'change_set.written', 'change_set.recovered', 'change_set.restored', 'change_set.content_lost', 'change_set.retargeted', 'change_set.synced'] satisfies AuditAction[])
			.orderBy('occurred_at', 'desc').orderBy('id', 'desc').execute()
		for (const event of events) {
			const details = JSON.parse(event.details ?? '{}') as Readonly<{ headCommit?: unknown; fromHead?: unknown; discarded?: unknown }>
			// 丟掉沒有 commit 的變更：head 和序號都沒有變。
			if (details.discarded === true) continue
			if (details.headCommit === head || details.fromHead === head) return true
			if (event.action !== 'change_set.synced') return false
		}
		return false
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

	/** 放棄（D132）或 merge（P0-13）：狀態改掉、衝突的紀錄刪掉，記下關閉時改到的分類（`categories`，呼叫端在關閉前算好；算不出來是 null）。 */
	async close(projectId: string, id: string, state: Exclude<ChangeSetState, 'open'>, actor: AuditActor, details: AuditEventInput['details'] = {}, categories: ClosedCategories | null = null): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open') throw closed(before)
			await trx.updateTable('change_sets').set({ state, closed_at: now, closed_by: actor.kind === 'account' ? actor.accountId : actor.kind, closed_categories: categories === null ? null : JSON.stringify(categories), updated_at: now }).where('id', '=', id).execute()
			await trx.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).execute()
			// 進行中的核准（P0-12）：merge 時已經寫進 trailer（22 §4.1），放棄之後沒有意義。
			await deleteApprovalRows(trx, [id])
			if (state === 'abandoned') await this.#audit(trx, before, actor, 'change_set.abandoned', { sequence: before.writeSequence, ...details }, now)
			return this.#locked(trx, projectId, id)
		})
	}

	/**
	 * 資料庫裡證得出從來沒有寫入過，所以資料目錄遺失時沒有東西可以丟失（D548 (8)）。資料庫還原過時，不知道有人寫過不等於沒寫過，證不出來
	 * 就回 false（寧可多標）。本機還留著的內容由呼叫端另外看。
	 * - 合併變更集一開就有來源的內容，不算；
	 * - 有寫入者、進行中的寫入或衝突，就是寫入過，或可能寫入過；
	 * - 操作紀錄（不清理，D207）裡要看得到它是在這裡開的，不是從備份還原的；
	 * - 操作紀錄裡沒有寫入，也沒有丟失過或搬開過內容；之前的補齊和重建都要寫明內容和 base 相同（`unchanged`），以前的版本沒有寫明的不算。
	 */
	async neverWritten(projectId: string, id: string): Promise<boolean> {
		const record = await this.get(projectId, id)
		if (!record || record.kind === 'merge-change-set' || record.pendingWriter !== null) return false
		if ((await this.authors(id)).length > 0 || (await this.conflicts(id)).length > 0) return false
		const events = await this.#db.selectFrom('audit_log').select(['action', 'details']).where('scope', '=', 'project').where('project_id', '=', projectId).where('target_kind', '=', 'change_set').where('target_id', '=', id)
			.where('action', 'in', ['change_set.opened', 'change_set.written', 'change_set.recovered', 'change_set.restored', 'change_set.content_lost', 'change_set.local_stale', 'change_set.worktree_kept'] satisfies AuditAction[]).execute()
		const harmless = (event: Readonly<{ action: string; details: string | null }>) => {
			const details = JSON.parse(event.details ?? '{}') as Readonly<{ discarded?: unknown; unknownWriters?: unknown; unchanged?: unknown }>
			if (event.action === 'change_set.opened') return true
			if (event.action === 'change_set.recovered') return details.discarded === true || (details.unknownWriters === false && details.unchanged === true)
			return event.action === 'change_set.restored' && details.unchanged === true
		}
		return events.some(event => event.action === 'change_set.opened') && events.every(harmless)
	}

	/**
	 * 重建時看過、記進操作紀錄的保留 ref（`keptRefs`）：裡面有重建之後沒有的內容時已經標過（D208）。沒寫著的是資料庫還原之後忘掉的、搬到一半就中斷的，
	 * 或因為本機比較舊而搬開的（`change_set.local_stale`）：那時沒有看內容，由接著的重建看。
	 */
	async recordedKeptRefs(projectId: string, id: string): Promise<ReadonlySet<string>> {
		const events = await this.#db.selectFrom('audit_log').select('details').where('scope', '=', 'project').where('project_id', '=', projectId).where('target_kind', '=', 'change_set').where('target_id', '=', id)
			.where('action', 'in', ['change_set.restored', 'change_set.content_lost', 'change_set.worktree_kept'] satisfies AuditAction[]).execute()
		return new Set(events.flatMap(event => (JSON.parse(event.details ?? '{}') as Readonly<{ keptRefs?: readonly string[] }>).keptRefs ?? []))
	}

	/** 這個代號的重建記進資料庫了沒有（`recordRebuilt` 的 `rebuildId`）。資料庫還原到那之前就當成沒有。 */
	async rebuildRecorded(projectId: string, id: string, rebuildId: string): Promise<boolean> {
		const events = await this.#db.selectFrom('audit_log').select('details').where('scope', '=', 'project').where('project_id', '=', projectId).where('target_kind', '=', 'change_set').where('target_id', '=', id)
			.where('action', 'in', ['change_set.restored', 'change_set.content_lost'] satisfies AuditAction[]).execute()
		return events.some(event => (JSON.parse(event.details ?? '{}') as Readonly<{ rebuildId?: unknown }>).rebuildId === rebuildId)
	}

	/**
	 * 資料目錄遺失（或 clone 壞掉、或本機的資料比資料庫舊）之後重建（23 §6）：一律回到草稿、寫入序號加一讓核准全部作廢
	 * （D184）。衝突照備份重建（23 §3 第 7 點）。`contentLost` 時標成內容丟失（D208）：沒有備份、備份比資料庫記的 head 舊
	 * （最後的寫入沒推上去）、遠端是外來的備份、或衝突的我方版本找不到。`foreignBackup` 是外來的備份（不採用，停止備份
	 * 等人決定）。只重建開啟中的變更集：鎖住之後重新讀，已經放棄或 merge 的不復活。
	 */
	async recordRebuilt(projectId: string, id: string, input: Readonly<{
		baseCommit: string
		headCommit: string
		source: 'backup' | 'salvage' | 'none'
		contentLost: boolean
		/** 內容整個回到目標分支的版本（D208）：沒有採用任何備份，保留的 worktree 也沒有任何差異被採用。合併變更集這時不能 merge（23 §5.1）。 */
		contentReset?: boolean
		lostReason: string | null
		conflicts: readonly Omit<ChangeSetConflict, 'detectedAt'>[]
		/** 資料庫記的衝突裡兩邊的內容已經一樣的（D547 (6)）：不必重建，也沒有丟失任何內容。 */
		settled?: readonly string[]
		syncCount: number
		ignoredPaths: readonly string[]
		droppedConflicts: readonly string[]
		salvagedPath: string | null
		salvaged: boolean
		/** 重建之後的內容和 base 相同，也沒有衝突；不知道時不給（{@link neverWritten} 照它判斷）。 */
		unchanged?: boolean
		backupCommit: string | null
		/** 採用的備份推出去時的寫入序號（不知道時 null）。 */
		backupSequence: number | null
		/** 採用的備份簽進的寫入序號：寫入序號從它和資料庫兩者較大的接下去（23 §3 第 7 點〔推得：D182、D210〕）。 */
		sequenceFloor?: number | null
		/** 搬到旁邊保留的 ref：重建前留下來的（base、備份鏈、資料庫不認得的衝突），和之前保留、操作紀錄沒有寫著的（{@link recordedKeptRefs}）。 */
		keptRefs?: readonly string[]
		foreignBackup: string | null
		/** 這次重建的代號：重建中斷之後，看有沒有記進資料庫（{@link rebuildRecorded}）。 */
		rebuildId?: string
		/** 保留的舊 worktree 裡沒有 commit 的變更被丟掉（寫入者不明或沒有權限，23 §5 第 5 點）。 */
		salvageDiscarded?: Readonly<{ reason: string; paths: readonly string[] }> | null
		/** 採用的備份裡有寫入者對不到帳號（D579 (9)）：在操作紀錄標明。 */
		unknownWriters?: boolean
	}>): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open') throw closed(before)
			const previous = (await trx.selectFrom('change_set_conflicts').select('path').where('change_set_id', '=', id).execute()).map(row => row.path)
			const lostConflicts = previous.filter(path => !input.settled?.includes(path) && !input.conflicts.some(conflict => conflict.path === path))
			const lost = input.contentLost || lostConflicts.length > 0
			await trx.updateTable('change_sets').set({
				base_commit: input.baseCommit,
				head_commit: input.headCommit,
				draft: 1,
				ready_at: null,
				write_sequence: Math.max(before.writeSequence, input.sequenceFloor ?? before.writeSequence) + 1,
				sync_count: Math.max(before.syncCount, input.syncCount),
				restored_at: now,
				pending_writer: null,
				...(lost ? { content_lost_at: now } : {}),
				// 內容整個回到目標分支的版本（D208）：由呼叫端照重建的最後結果判斷（`contentReset`）。
				...(input.contentLost && input.contentReset === true ? { content_reset_at: now } : {}),
				...(input.salvagedPath !== null ? { salvaged_path: input.salvagedPath } : {}),
				...(input.backupCommit !== null ? { backup_commit: input.backupCommit, backup_pending_commit: null, backup_sequence: input.backupSequence, backup_pending_sequence: null } : {}),
				...(input.foreignBackup !== null ? { backup_diverged_at: now, backup_diverged_commit: input.foreignBackup } : {}),
				updated_at: now,
			}).where('id', '=', id).execute()
			await trx.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).execute()
			for (const conflict of input.conflicts) await this.#putConflict(trx, id, conflict, now)
			const after = await this.#locked(trx, projectId, id)
			const details = {
				sequence: after.writeSequence,
				headCommit: input.headCommit,
				baseCommit: input.baseCommit,
				previousHead: before.headCommit,
				source: input.source,
				lostReason: input.contentLost ? input.lostReason : lostConflicts.length > 0 ? 'conflicts' : null,
				conflicts: input.conflicts.map(conflict => conflict.path),
				lostConflicts,
				droppedConflicts: [...input.droppedConflicts],
				ignoredPaths: [...input.ignoredPaths],
				salvagedPath: input.salvagedPath,
				salvaged: input.salvaged,
				unchanged: input.unchanged === true,
				foreignBackup: input.foreignBackup,
				...(input.unknownWriters ? { unknownWriters: true } : {}),
				...(input.rebuildId !== undefined ? { rebuildId: input.rebuildId } : {}),
				...(input.keptRefs && input.keptRefs.length > 0 ? { keptRefs: [...input.keptRefs] } : {}),
				...(input.salvageDiscarded ? { salvageDiscardedReason: input.salvageDiscarded.reason, salvageDiscardedPaths: [...input.salvageDiscarded.paths] } : {}),
			}
			await this.#audit(trx, before, { kind: 'system' }, lost ? 'change_set.content_lost' : 'change_set.restored', details, now)
			if (input.foreignBackup !== null) await this.#audit(trx, before, { kind: 'system' }, 'change_set.backup_diverged', { reason: 'foreign', remoteCommit: input.foreignBackup }, now)
			await invalidateApprovals(trx, { projectId, changeSetId: id, actor: { kind: 'system' }, reason: 'rebuilt', sequence: after.writeSequence, targetGeneration: after.targetGeneration }, now)
			return after
		})
	}

	/**
	 * 崩潰留下的、沒有 commit 的變更被丟掉（寫入者沒有那些分類的權限，或不知道是誰寫的）：刪掉那次寫入新記下的作者，清掉
	 * 進行中的紀錄，記進操作紀錄。
	 */
	async recordDiscarded(projectId: string, id: string, details: AuditEventInput['details']): Promise<void> {
		const now = this.#now()
		await this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.pendingWriter && before.pendingWriter.inserted.length > 0)
				await trx.deleteFrom('change_set_authors').where('change_set_id', '=', id).where('account_id', '=', before.pendingWriter.accountId).where('via', '=', before.pendingWriter.via).where('category', 'in', [...before.pendingWriter.inserted]).execute()
			await trx.updateTable('change_sets').set({ pending_writer: null }).where('id', '=', id).execute()
			await this.#audit(trx, before, { kind: 'system' }, 'change_set.recovered', { discarded: true, ...details }, now)
		})
	}

	/** 只記一筆操作紀錄、不改變更集。 */
	async note(projectId: string, id: string, action: Extract<AuditAction, 'change_set.local_stale' | 'change_set.worktree_kept'>, details: AuditEventInput['details']): Promise<void> {
		await this.#transaction(async (trx) => {
			await this.#lockProject(trx, projectId)
			await this.#audit(trx, { projectId, id }, { kind: 'system' }, action, details, this.#now())
		})
	}

	/**
	 * 本機的資料比資料庫舊（或遠端有比較新的自己的備份）：本機的 ref 和 worktree 搬到旁邊保留，記下保留的位置和操作紀錄
	 * （23 §6〔推得〕）。
	 */
	async recordLocalStale(projectId: string, id: string, details: Readonly<{ localHead: string; databaseHead: string; keptRef: string; keptRefs: readonly string[]; keptAt: string | null; reason: string; remoteCommit?: string | null }>): Promise<void> {
		const now = this.#now()
		await this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (details.keptAt !== null) await trx.updateTable('change_sets').set({ salvaged_path: details.keptAt }).where('id', '=', id).execute()
			await this.#audit(trx, before, { kind: 'system' }, 'change_set.local_stale', { ...details }, now)
		})
	}

	/** 舊的 worktree 搬到旁邊保留（例如已經不是有效的 worktree）：記下保留的位置（相對路徑）和操作紀錄。 */
	async recordWorktreeKept(projectId: string, id: string, salvagedPath: string, reason: string): Promise<void> {
		const now = this.#now()
		await this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			await trx.updateTable('change_sets').set({ salvaged_path: salvagedPath }).where('id', '=', id).execute()
			await this.#audit(trx, before, { kind: 'system' }, 'change_set.worktree_kept', { salvagedPath, reason }, now)
		})
	}

	/**
	 * 遠端的備份和本機分歧（23 §3 第 7 點）：停止備份，記下遠端的 commit，記一次操作紀錄（已經是分歧時不再記）。
	 */
	async markBackupDiverged(projectId: string, id: string, remoteCommit: string | null, reason: string, again = false): Promise<boolean> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open' || (before.backupDivergedAt !== null && !again)) return false
			await trx.updateTable('change_sets').set({ backup_diverged_at: now, backup_diverged_commit: remoteCommit }).where('id', '=', id).execute()
			await this.#audit(trx, before, { kind: 'system' }, 'change_set.backup_diverged', { reason, remoteCommit }, now)
			return true
		})
	}

	/** 由人決定用本機的內容重新備份、覆蓋分歧的遠端備份之後（23 §3 第 7 點）。 */
	async recordBackupOverwritten(projectId: string, id: string, input: Readonly<{ digest: string; commit: string; sequence: number; replaced: string | null }>, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			await trx.updateTable('change_sets').set({ backup_diverged_at: null, backup_diverged_commit: null, backup_digest: input.digest, backup_commit: input.commit, backup_sequence: input.sequence, backup_pending_commit: null, backup_pending_sequence: null, backed_up_at: now }).where('id', '=', id).execute()
			await this.#audit(trx, before, actor, 'change_set.backup_overwritten', { replaced: input.replaced, backupCommit: input.commit }, now)
			return this.#locked(trx, projectId, id)
		})
	}

	/** 正要推的備份 commit（推之前記下，23 §3 第 7 點「備份的來源」）。 */
	async setPendingBackup(id: string, commit: string, sequence: number): Promise<void> {
		await this.#db.updateTable('change_sets').set({ backup_pending_commit: commit, backup_pending_sequence: sequence }).where('id', '=', id).execute()
	}

	/** 上一次正要推的備份其實已經在遠端（push 成功但沒記下）：把它記成推出去的備份。 */
	async confirmPendingBackup(id: string, commit: string): Promise<void> {
		await this.#db.updateTable('change_sets').set(eb => ({ backup_commit: commit, backup_sequence: eb.ref('backup_pending_sequence'), backup_pending_commit: null, backup_pending_sequence: null })).where('id', '=', id).where('backup_pending_commit', '=', commit).execute()
	}

	/** 推上去的備份（D87）和它的 commit；`digest` 是 null 時是遠端的備份已經刪掉。 */
	async setBackup(id: string, digest: string | null, commit: string | null = null, sequence: number | null = null): Promise<void> {
		await this.#db.updateTable('change_sets').set({ backup_digest: digest, backed_up_at: digest === null ? null : this.#now(), backup_commit: commit, backup_sequence: sequence, backup_pending_commit: null, backup_pending_sequence: null }).where('id', '=', id).execute()
	}

	// ---- merge（P0-13） ----

	/**
	 * merge 正要推的 squash commit（23 §5 第 5 點）：push 之前記下，崩潰或 push 的結果不明時照它以遠端 Git 為準。變更集要還開著、
	 * 不是草稿，寫入序號、目標世代、head 和 base 都和合併前檢查時相同（呼叫端持有變更集的鎖；這裡在交易裡再比對一次，不符時
	 * 丟出 `change_set.merge_pending`，不 push）。已經有還沒確定的 merge 時也拒絕。
	 */
	async setMergePending(projectId: string, id: string, input: Readonly<{ commit: string; target: string; expected: Readonly<{ writeSequence: number; targetGeneration: number; headCommit: string; baseCommit: string }> }>): Promise<void> {
		const now = this.#now()
		await this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open') throw closed(before)
			const same = !before.draft && before.writeSequence === input.expected.writeSequence && before.targetGeneration === input.expected.targetGeneration
				&& before.headCommit === input.expected.headCommit && before.baseCommit === input.expected.baseCommit && before.targetBranch === input.target
			if (!same || before.mergePending !== null)
				throw new ChangeSetError('change_set.merge_pending', 'The change set changed while it was being merged, or another merge of it is still unresolved; nothing was pushed.')
			await trx.updateTable('change_sets').set({ merge_pending_commit: input.commit, merge_pending_target: input.target, merge_pending_base: input.expected.baseCommit, merge_pending_sequence: before.writeSequence, merge_pending_at: now }).where('id', '=', id).execute()
		})
	}

	/**
	 * 確定 `commit` 沒有進到目標分支（push 被拒絕，或 fetch 之後目標分支沒有它）：清掉 merge 的紀錄，變更集照常開啟。
	 * `reason` 給了時記一筆 `change_set.merge_pending_cleared`（結果原本不明、之後才確定沒有 merge 的情況）。紀錄已經不是這個
	 * commit 時什麼都不做。
	 */
	async clearMergePending(projectId: string, id: string, commit: string, reason?: string): Promise<boolean> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.mergePending?.commit !== commit) return false
			await trx.updateTable('change_sets').set({ merge_pending_commit: null, merge_pending_target: null, merge_pending_base: null, merge_pending_sequence: null, merge_pending_at: null }).where('id', '=', id).execute()
			if (reason !== undefined) await this.#audit(trx, before, { kind: 'system' }, 'change_set.merge_pending_cleared', { reason, commit, target: before.mergePending.target }, now)
			return true
		})
	}

	/**
	 * merge 完成（squash commit 已經在目標分支上，D86）：狀態改成已 merge、記下 commit，刪掉衝突和進行中的核准（核准人已經寫進
	 * trailer，22 §2.1），記一筆 `change_set.merged`。`recovered` 是崩潰、push 結果不明或資料庫比遠端舊之後，照遠端 Git 補記的
	 * （23 §5 第 5 點）。`commit` 由呼叫端確認過是這個變更集的 merge（記下的 commit 在目標分支上，或簽章驗得過，D216，`merge.ts`）。
	 * 結果不明的期間放棄的變更集（還留著 merge 的紀錄），之後發現那次 merge 落地了也改成已 merge（D219），操作紀錄帶
	 * `previousState: 'abandoned'`；其他已經關閉的變更集拒絕。
	 */
	async markMerged(projectId: string, id: string, input: Readonly<{ commit: string; recovered: boolean; details?: AuditEventInput['details']; categories?: ClosedCategories | null }>, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			const abandonedPending = before.state === 'abandoned' && before.mergePending !== null
			if (before.state !== 'open' && !abandonedPending) throw closed(before)
			await trx.updateTable('change_sets').set({
				state: 'merged',
				merged_commit: input.commit,
				merge_pending_commit: null,
				merge_pending_target: null,
				merge_pending_base: null,
				merge_pending_sequence: null,
				merge_pending_at: null,
				merge_wait: null,
				closed_at: now,
				closed_by: actor.kind === 'account' ? actor.accountId : actor.kind,
				// 算不出來時（null、沒給）留著原本的紀錄：結果不明時放棄、之後才確認落地的變更集，放棄時已經記過（D219）。
				...(input.categories ? { closed_categories: JSON.stringify(input.categories) } : {}),
				updated_at: now,
			}).where('id', '=', id).execute()
			await trx.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).execute()
			await deleteApprovalRows(trx, [id])
			await this.#audit(trx, before, actor, 'change_set.merged', { commit: input.commit, target: before.targetBranch, sequence: before.writeSequence, targetGeneration: before.targetGeneration, recovered: input.recovered, ...(abandonedPending ? { previousState: 'abandoned' } : {}), ...input.details }, now)
			return this.#locked(trx, projectId, id)
		})
	}

	/**
	 * 退回（22 §4、D206）：merge 被擋下（合併前的限制沒有通過，或 push 被遠端拒絕），變更集維持開啟。只記操作紀錄，帶擋下的
	 * 原因和診斷碼（不帶 git 的輸出，D205）。
	 */
	async recordMergeRefused(projectId: string, id: string, details: AuditEventInput['details'], actor: AuditActor): Promise<void> {
		const now = this.#now()
		await this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			await this.#audit(trx, before, actor, 'change_set.merge_refused', details, now)
		})
	}

	/** push 的結果不明（例如連線中斷）：記下失敗的分類，結果在之後的 fetch 照遠端 Git 確定（23 §5 第 5 點）。 */
	async recordMergeUnconfirmed(projectId: string, id: string, details: AuditEventInput['details'], actor: AuditActor): Promise<void> {
		const now = this.#now()
		await this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			await this.#audit(trx, before, actor, 'change_set.merge_unconfirmed', details, now)
		})
	}

	/**
	 * 目標分支上自稱是這個變更集的 merge（trailer 對得上）、卻不是服務推的 commit：不採用，記下來（換了 commit 才再記一筆
	 * `change_set.merge_claim_unverified`）。回傳是否新記下。
	 */
	async recordMergeClaim(projectId: string, id: string, commit: string): Promise<boolean> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open' || before.mergeClaimCommit === commit) return false
			await trx.updateTable('change_sets').set({ merge_claim_commit: commit }).where('id', '=', id).execute()
			await this.#audit(trx, before, { kind: 'system' }, 'change_set.merge_claim_unverified', { commit, target: before.targetBranch }, now)
			return true
		})
	}

	/**
	 * 解除自稱的 merge（D218）：建立者或有 `changeset.merge` 的人看過 `commit`，確認不是這個變更集的 merge。目前記的自稱 merge 不是
	 * `commit`（已經換了、或已經解除）時拒絕（`change_set.merge_claim_changed`），由人重新看過。記住解除過的 commit，之後再看到它
	 * 不再擋住 merge；記一筆 `change_set.merge_claim_dismissed`。
	 */
	async dismissMergeClaim(projectId: string, id: string, commit: string, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open') throw closed(before)
			if (before.mergeClaimCommit !== commit)
				throw new ChangeSetError('change_set.merge_claim_changed', before.mergeClaimCommit === null ? 'This change set has no claimed merge to dismiss.' : `The claimed merge of this change set is now ${before.mergeClaimCommit}, not ${commit}; look at it and decide again.`)
			const dismissed = [...new Set([...before.mergeClaimsDismissed, commit])]
			await trx.updateTable('change_sets').set({ merge_claim_commit: null, merge_claims_dismissed: JSON.stringify(dismissed), updated_at: now }).where('id', '=', id).execute()
			await this.#audit(trx, before, actor, 'change_set.merge_claim_dismissed', { commit, target: before.targetBranch }, now)
			return this.#locked(trx, projectId, id)
		})
	}

	/**
	 * 記下「算完後 merge」（D506）。已經有人在等時不換，回傳現在的；按的人看到的版本不是現在的時不記（回傳的 `mergeWait` 不是 `wait`，呼叫端照它判斷）。
	 */
	async startMergeWait(projectId: string, id: string, wait: MergeWait, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open') throw closed(before)
			if (activeMergeWait(before) || before.writeSequence !== wait.writeSequence || before.targetGeneration !== wait.targetGeneration) return before
			await trx.updateTable('change_sets').set({ merge_wait: JSON.stringify(wait) }).where('id', '=', id).execute()
			await this.#audit(trx, before, actor, 'change_set.merge_wait_started', { target: before.targetBranch, sequence: wait.writeSequence, targetGeneration: wait.targetGeneration }, now)
			return this.#locked(trx, projectId, id)
		})
	}

	/** 取消「算完後 merge」，或收起它停下來的原因（只有還在等時才記進操作紀錄）。 */
	async clearMergeWait(projectId: string, id: string, actor: AuditActor): Promise<ChangeSetRecord> {
		const now = this.#now()
		return this.#transaction(async (trx) => {
			const before = await this.#locked(trx, projectId, id)
			if (before.state !== 'open') throw closed(before)
			if (before.mergeWait === null) return before
			await trx.updateTable('change_sets').set({ merge_wait: null }).where('id', '=', id).execute()
			if (activeMergeWait(before)) await this.#audit(trx, before, actor, 'change_set.merge_wait_cancelled', { target: before.targetBranch, sequence: before.writeSequence }, now)
			return this.#locked(trx, projectId, id)
		})
	}

	/** 沒有 merge 就停下來：記下原因。已經取消、換成另一次、或變更集關閉時什麼都不做。 */
	async stopMergeWait(projectId: string, id: string, waitId: string, stop: Omit<MergeWaitStop, 'at'>): Promise<void> {
		const now = this.#now()
		await this.#transaction(async (trx) => {
			const row = await trx.selectFrom('change_sets').selectAll().where('project_id', '=', projectId).where('id', '=', id).executeTakeFirst()
			const wait = row?.state === 'open' ? parseMergeWait(row.merge_wait) : null
			if (!row || !wait || wait.id !== waitId || wait.stopped) return
			const before = await this.#locked(trx, projectId, id)
			if (before.mergeWait?.id !== waitId || before.mergeWait.stopped) return
			await trx.updateTable('change_sets').set({ merge_wait: JSON.stringify({ ...before.mergeWait, stopped: { ...stop, diagnostics: stop.diagnostics.slice(0, MERGE_WAIT_DIAGNOSTICS), at: now } }) }).where('id', '=', id).execute()
			await this.#audit(trx, before, { kind: 'system' }, 'change_set.merge_wait_stopped', { target: before.targetBranch, sequence: before.writeSequence, reason: stop.code, codes: [...new Set(stop.diagnostics.map(item => item.code))] }, now)
		})
	}

	/**
	 * 有開啟中變更集、或有結果不明的 merge 的專案（服務啟動時各 fetch 一次再確定 merge 的狀態，23 §5 第 5 點〔推得：D183、D216〕；
	 * 結果不明時放棄的變更集也要確定，D219）。
	 */
	async projectsWithOpenChangeSets(): Promise<readonly string[]> {
		const rows = await this.#db.selectFrom('change_sets').select('project_id').distinct()
			.where(eb => eb.or([eb('state', '=', 'open'), eb.and([eb('state', '=', 'abandoned'), eb('merge_pending_commit', 'is not', null)])])).execute()
		return rows.map(row => row.project_id)
	}

	/** 要照遠端確定 merge 狀態的變更集：開啟中的，和結果不明時放棄、還留著 merge 紀錄的（D219）。 */
	async listMergeSettleable(projectId: string): Promise<readonly ChangeSetRecord[]> {
		const rows = await this.#db.selectFrom('change_sets').selectAll().where('project_id', '=', projectId)
			.where(eb => eb.or([eb('state', '=', 'open'), eb.and([eb('state', '=', 'abandoned'), eb('merge_pending_commit', 'is not', null)])]))
			.orderBy('id').execute()
		return rows.map(recordOf)
	}

	/** 有 merge 結果還沒確定的變更集（開啟中，或結果不明時放棄的）的專案（服務啟動時照遠端 Git 確定，23 §5 第 5 點）。 */
	async projectsWithPendingMerges(): Promise<readonly string[]> {
		const rows = await this.#db.selectFrom('change_sets').select('project_id').distinct().where('state', 'in', ['open', 'abandoned']).where('merge_pending_commit', 'is not', null).execute()
		return rows.map(row => row.project_id)
	}
}

function closed(record: ChangeSetRecord): ChangeSetError {
	return new ChangeSetError('change_set.closed', `The change set is ${record.state}; only an open change set can change.`)
}

/** 刪除專案時刪掉它的變更集（29 §7，`lifecycle.ts` 的 `deleteTables`）。 */
export async function deleteProjectChangeSetRows(trx: Kysely<PlatformSchema>, projectId: string): Promise<void> {
	const ids = (await trx.selectFrom('change_sets').select('id').where('project_id', '=', projectId).execute()).map(row => row.id)
	if (ids.length > 0) {
		await deleteApprovalRows(trx, ids)
		await trx.deleteFrom('change_set_conflicts').where('change_set_id', 'in', ids).execute()
		await trx.deleteFrom('change_set_authors').where('change_set_id', 'in', ids).execute()
		await trx.deleteFrom('change_set_external_commits').where('change_set_id', 'in', ids).execute()
	}
	await trx.deleteFrom('change_sets').where('project_id', '=', projectId).execute()
}
