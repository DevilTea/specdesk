import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { generateUuidV7, isUuidV7 } from '../../domain/uuid-v7'
import { diagnostics } from '../../logging/diagnostics'
import type { FileNativePersistence, CommittedResourceChange } from '../../persistence/file-native'
import { resolveStorageStatePlacement } from '../../persistence/state-directory'
import type { AuditActor } from '../../platform/accounts/audit'
import { ChangeSetError, type ChangeSetAuthor, type ChangeSetConflict, type ChangeSetRecord, type ChangeSetState, type ChangeSetStore } from '../../platform/change-sets/store'
import { formatBackupMessage, parseBackupMessage, sanitizeName, type BackupMetadata, type TrailerIdentity, type Via } from '../../platform/change-sets/trailers'
import {
	addWorktree,
	baseRef,
	changedPaths,
	ChangeSetGitError,
	changeSetRef,
	commitMessage,
	commitWorkspace,
	conflictRef,
	CONFLICT_REF_PREFIX,
	createBackupCommit,
	deleteRemoteRef,
	fetchedBackupRef,
	fetchRefs,
	isAncestor,
	isCommitId,
	listRefs,
	listRemoteRefsUnder,
	pushRef,
	readCommittedFile,
	remoteBackupRef,
	removeWorktree,
	resetWorktree,
	resolveCommit,
	replayOnto,
	updateRefs,
	worktreeStatus,
} from '../../platform/git/change-sets'
import { gitTemporaryDirectory, withGitSession, type GitCredentialMaterial, type GitFailureClass, type GitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import type { GitFailure, RemoteTarget } from '../../platform/git/operations'
import { CONTENT_CATEGORIES, type ContentCategory } from '../../platform/projects/permissions'
import { ProjectError, type ProjectActor, type ProjectService, type ProjectView } from '../../platform/projects/service'
import { projectRefusal, ProjectStateError, type ProjectOperation } from '../../platform/projects/state'
import type { TokenService } from '../../platform/projects/tokens'
import { holdsConnectionStamp, normalizeBranchName, RepositoryError, type BackupRefKind, type ConnectionStamp, type ProjectRepositoryStore, type RepositoryRecord } from '../../platform/repositories/store'
import type { ProjectContext, ProjectContextExtension } from './context'
import { CREDENTIAL_FAILURES } from './fetcher'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import type { ProjectRuntimeRegistry } from './registry'
import { parseStoredRemote, type RemoteParseContext } from './setup'
import type { ProjectWriteGate } from './write-gate'

/**
 * 變更集的服務（P0-11；23 §3–§4、§6，22 §1.1、§2.1、§4，29 §8；D21、D83、D86、D87、D132、D133、D145、D176、D182、D184）。
 *
 * **變更集是什麼**：一個 ref（`refs/specdesk/change-sets/<id>`，變更的單位，D21）加上服務管理的 worktree
 * （`projects/<專案>/worktrees/<id>`，23 §3 第 2 點），以及資料庫裡的中繼資料（`src/platform/change-sets/store.ts`）。
 * ref 和 worktree 的配置見 `src/platform/git/change-sets.ts`。人和 Agent 都不直接操作 Git（D20）。
 *
 * **生命週期**（D132、D145）：開啟 → 已 merge／已放棄，加上草稿旗標。一開始是草稿；作者標成「可以審查」之後才能核准和
 * merge；之後的寫入不會回到草稿，但寫入序號加一（D182），已經給出的核准就作廢（P0-12 比對）。
 *
 * **權限**（22 §1.1；每次在寫入閘門裡用當下的權限重新判斷，token 重新計算，22 §1.2）：
 * - 開、改目標、手動同步、列出和還原遠端備份：有任何一個分類「撰寫」權限（23 §3 第 1、6 點，D182）；
 * - 寫入：寫到的每個分類都要有 `<分類>.write`；只寫 Workspace 配置（`config`）時，「未初始化」的專案也開放（29 §8）；
 * - 放棄：建立者，或有 `changeset.merge`（23 §3 第 1 點）；
 * - 標成可以審查：作者（寫入過的人）或建立者（D132「作者標成可以審查」）；
 * - 改標題：建立者、作者，或有 `changeset.merge`（D128 只說 merge 前可以改；誰能改見回報的 RFC 缺口）；
 * - 讀取：所有成員（D122）。token 寫的算擁有者寫的（D85），所以擁有者的 token 也算作者或建立者。
 *
 * **專案狀態**（29 §8、D181、D197）：讀取用 `changeset.read`；其他改變狀態的動作用 `changeset.manage`（封存和認證失效時
 * 拒絕）；內容寫入用 `content.write` 或 `config.write`。都在寫入閘門（`write-gate.ts`）裡重新檢查，封存之後沒有寫入落地。
 *
 * **寫入**（{@link ChangeSetService.write}）：呼叫端在變更集的 worktree 用儲存引擎寫入（D134 的 revision CAS 照舊），服務
 * 接著把 Workspace 資料夾的變更 commit 起來、移動變更集的 ref，寫入序號加一（D182），記下寫入者和分類（D178），寫進操作
 * 紀錄（D86），稍後推遠端備份（D87）。寫到衝突中的資源就是解衝突（D133），那個資源的衝突紀錄刪掉。寫入的順序：先在資料庫
 * 記下寫入者 → 引擎寫入 → git commit 和移動 ref → 資料庫加寫入序號。崩潰在任何兩步之間，下一次開啟 worktree 時
 * （{@link prepare}）照 Git 補齊：worktree 有還沒 commit 的變更就補 commit（23 §5.5），ref 和資料庫不同就寫入序號加一。
 *
 * **同步**（D133、D176）：目標分支前進後（每次 fetch 之後，`afterFetch`），把變更集相對於原本 base 的差異 replay 到新的
 * base 上，不把目標分支 merge 進來。雙方都改到同一個資源（一個檔案）就是衝突，即使內容相同：衝突的資源保留目標分支的版本
 * （之後以它為基礎重新撰寫，`expectedRevision`），同步前的 head 留在 `refs/specdesk/conflicts/<id>/<n>/ours`。新的 head、
 * base 和衝突的 ref 用一次 `update-ref --stdin` 原子地更新，之後才換 worktree 的檔案、寫資料庫；崩潰時照 Git 補齊。沒有
 * 衝突的同步不加寫入序號（D182）。
 *
 * **改目標**（23 §3 第 6 點、D83、D182）：先在資料庫改目標、`target_generation` 加一（核准全部作廢），再照一般的同步
 * replay 到新的目標，有衝突照 §4 處理。
 *
 * **遠端備份**（D87）：寫入、同步、改標題或目標之後延遲 {@link DEFAULT_BACKUP_DELAY_MS} 再推，合併短時間內的多次寫入。
 * 推的是一個樹和 head 相同、parent 是 head 的備份 commit，訊息帶 trailer（`Specdesk-Kind: change-set-backup`，
 * `trailers.ts`）；推到 G0 定下的 ref 種類（`backupRefKind`）。開關是專案的營運設定（預設開啟）。push 因為認證失敗
 * （`CREDENTIAL_FAILURES`：認證、找不到 repo、主機金鑰改變，D119、D202）時，用和 fetch 一樣的條件寫入把專案標成認證失效
 * （`markCredentialsFailedIf` 加連線設定的版本）；其他失敗只記 log，稍後重試。放棄（和 P0-13 的 merge）之後刪掉遠端的
 * 備份，刪不掉的在之後每次 fetch 後重試。
 *
 * **還原**（23 §3 第 7 點、§6，D184）：
 * - 資料目錄遺失、重新 clone 之後（`afterReclone`）：資料庫還記得的開啟中變更集，從遠端備份重建 ref 和 worktree。
 * - 新的服務（資料庫也遺失，或在同一個 repo 建立新專案）：{@link ChangeSetService.listBackups} 列出遠端的備份，由人選擇
 *   {@link ChangeSetService.restoreBackup}。
 * 兩種都一律回到草稿、沒有任何核准（重建的寫入序號加一；新還原的是新的資料庫紀錄，本來就沒有核准）。對應不到帳號的寫入者
 * 用 trailer 裡的顯示名稱顯示，作者依原本的帳號 ID 判斷（D184）。
 *
 * **鎖**：每個變更集一個鎖（寫入、同步、改目標、放棄、還原依序進行；P0-13 的 merge 用 {@link ChangeSetService.withChangeSetLock}
 * 持有它，D182「merge 期間持有變更集的寫入鎖」）→ 專案的寫入閘門 → 專案的 git 鎖（`git-lock.ts`，和定期 fetch、重新
 * clone 協調）。
 */

/** 寫入之後多久推遠端備份（D87：合併短時間內的多次寫入）。 */
export const DEFAULT_BACKUP_DELAY_MS = 10_000
/** 推備份失敗（不是認證失敗）之後多久重試。 */
export const DEFAULT_BACKUP_RETRY_MS = 60_000
/** 標題最長幾個字元。 */
export const TITLE_MAX_LENGTH = 200
/** 衝突檢視讀出的檔案最多幾個位元組。 */
const CONFLICT_FILE_MAX_BYTES = 1024 * 1024

/** 變更集在介面上的樣子。 */
export type ChangeSetView = Readonly<{
	id: string
	title: string
	targetBranch: string
	state: ChangeSetState
	draft: boolean
	/** 寫入序號（D182）：核准時帶上，不符就拒絕（P0-12）。 */
	writeSequence: number
	/** 改目標的次數（D182：改目標讓核准全部作廢）。 */
	targetGeneration: number
	baseCommit: string
	headCommit: string
	createdBy: Readonly<{ accountId: string; displayName: string; via: Via }>
	/** 還沒解決的衝突（D133、D176）：衝突的資源全部解完之前不能 merge（D127）。 */
	conflicts: readonly Readonly<{ path: string; kind: string; key: string }>[]
	backup: Readonly<{ backedUpAt: string | null }>
	createdAt: string
	updatedAt: string
	readyAt: string | null
	restoredAt: string | null
	closedAt: string | null
}>

export type ChangeSetDetail = ChangeSetView & Readonly<{
	/** 寫入過的人（22 §4.1 的 `Author`）和寫過的分類（D178）；`*` 是從備份還原、不知道分類。 */
	authors: readonly Readonly<{ accountId: string; displayName: string; via: Via; categories: readonly string[] }>[]
	/** 相對於 base 改到的 Workspace 檔案（Workspace 裡的相對路徑）。 */
	changedPaths: readonly string[]
}>

/** 衝突的雙方版本（23 §4 第 1 點：Workbench 和 MCP 可以看到雙方的版本）。內容超過大小上限或不是一般檔案時是 null。 */
export type ConflictVersions = Readonly<{
	path: string
	kind: string
	key: string
	ours: Readonly<{ ref: string; commit: string; exists: boolean; content: string | null }>
	theirs: Readonly<{ commit: string; exists: boolean; content: string | null }>
}>

export type RemoteBackup = Readonly<{
	id: string
	/** 推上去的備份 commit。 */
	commit: string
	/** `restorable`：可以還原；`open`、`closed`：這個專案已經有這個變更集（`closed` 是放棄或 merge 之後沒刪掉的備份）；`invalid`：trailer 不完整。 */
	status: 'restorable' | 'open' | 'closed' | 'invalid'
	title: string | null
	targetBranch: string | null
	baseCommit: string | null
	createdBy: TrailerIdentity | null
	authors: readonly TrailerIdentity[]
}>

export type WriteRequest<T> = Readonly<{
	/** 這次寫到的分類（D130）；權限照它檢查（`<分類>.write`），也記成寫入者寫過的分類（D178）。 */
	categories: readonly string[]
	/** 在變更集的 worktree 用儲存引擎寫入。丟出錯誤時不 commit，也不記寫入者。 */
	run: (engine: FileNativePersistence) => Promise<T>
}>

export type WriteOutcome<T> = Readonly<{ result: T; written: boolean; changeSet: ChangeSetView }>

export type ChangeSetServiceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	repositories: () => Promise<ProjectRepositoryStore>
	changeSets: () => Promise<ChangeSetStore>
	tokens?: () => Promise<TokenService>
	/** 專案 runtime 的登記表（儲存引擎從專案的 context 開，`openWorktreeEngine`）。 */
	registry: () => ProjectRuntimeRegistry
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	writeGate: ProjectWriteGate
	gitLock: ProjectGitLock
	allowLocalRemotes?: boolean
	git?: GitSessionOptions
	backupDelayMs?: number
	backupRetryMs?: number
	/** 改目標和手動同步之前先 fetch 一次（`fetcher.fetchNow`；它之後會呼叫 {@link ChangeSetService.afterFetch}）。 */
	fetchNow?: (projectId: string) => Promise<unknown>
	/** 測試用：同步移動 ref 之後、換 worktree 和寫資料庫之前（模擬崩潰）。 */
	afterSyncRefs?: (changeSetId: string) => Promise<void>
	/** 測試用：寫入 commit 之後、資料庫加寫入序號之前（模擬崩潰）。 */
	afterWriteCommit?: (changeSetId: string) => Promise<void>
}>

export type ChangeSetService = Readonly<{
	/** 專案 context 的擴充：記住變更集 worktree 的儲存引擎，context 關閉時一起關（`context.ts` 的說明）。 */
	extension: ProjectContextExtension
	list(idOrSlug: string, actor: ProjectActor, options?: Readonly<{ states?: readonly ChangeSetState[] }>): Promise<readonly ChangeSetView[]>
	get(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetDetail>
	open(idOrSlug: string, input: Readonly<{ title: unknown; targetBranch?: unknown }>, actor: ProjectActor): Promise<ChangeSetView>
	rename(idOrSlug: string, id: string, title: unknown, actor: ProjectActor): Promise<ChangeSetView>
	markReady(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView>
	write<T>(idOrSlug: string, id: string, actor: ProjectActor, request: WriteRequest<T>): Promise<WriteOutcome<T>>
	/** 在變更集的 worktree 讀取（P0-17 的讀取工具）。 */
	read<T>(idOrSlug: string, id: string, actor: ProjectActor, run: (engine: FileNativePersistence) => Promise<T>): Promise<T>
	abandon(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView>
	sync(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView>
	retarget(idOrSlug: string, id: string, input: Readonly<{ targetBranch: unknown }>, actor: ProjectActor): Promise<ChangeSetView>
	conflicts(idOrSlug: string, id: string, actor: ProjectActor): Promise<readonly ConflictVersions[]>
	listBackups(idOrSlug: string, actor: ProjectActor): Promise<readonly RemoteBackup[]>
	restoreBackup(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView>
	/** 每次 fetch 之後（`fetcher.ts` 的 `onFetched`）：同步目標分支前進的變更集、推還沒推的備份、重試刪不掉的備份。 */
	afterFetch(projectId: string): Promise<void>
	/** 重新 clone 之後（`fetcher.ts` 的 `onRecloned`，23 §6）：從遠端備份重建開啟中的變更集。 */
	afterReclone(projectId: string): Promise<void>
	/** 刪除專案時（`lifecycle.ts` 的 `deleteRemoteBackups`）：停止備份，盡量刪掉遠端的備份，回傳刪不掉的 ref。 */
	deleteRemoteBackups(projectId: string): Promise<Readonly<{ remaining: readonly string[] }>>
	/** 認證恢復之後推還沒推的備份。 */
	flushBackups(projectId: string): Promise<void>
	/** 持有變更集的鎖執行（P0-13：merge 期間寫入一律等待，D182）。 */
	withChangeSetLock<T>(projectId: string, id: string, run: () => Promise<T>): Promise<T>
	/** 等進行中的備份結束，停掉計時器。 */
	close(): Promise<void>
}>

type Actor = Readonly<{ identity: TrailerIdentity; permissions: readonly string[]; audit: AuditActor }>

const iso = (value: number | null): string | null => value === null ? null : new Date(value).toISOString()

/** 標題（D128）：一行，去掉前後空白，1–200 個字元。 */
export function normalizeTitle(raw: unknown): string {
	const title = typeof raw === 'string' ? raw.trim() : ''
	if (title === '' || title.length > TITLE_MAX_LENGTH || /\p{Cc}/u.test(title))
		throw new ChangeSetError('change_set.invalid_title', `The change set title is one line of 1–${TITLE_MAX_LENGTH} characters.`)
	return title
}

/** 目標分支的名稱；`specdesk/<UUID>` 是備份用的分支（D87），不能當目標。 */
function normalizeTarget(raw: unknown): string {
	let name: string | null
	try { name = normalizeBranchName(raw) }
	catch (error) {
		if (error instanceof RepositoryError) throw new ChangeSetError('change_set.invalid_target', 'The target branch is not a valid branch name.')
		throw error
	}
	if (name === null) throw new ChangeSetError('change_set.invalid_target', 'Name the target branch.')
	if (/^specdesk\/[0-9a-f-]{36}$/u.test(name)) throw new ChangeSetError('change_set.invalid_target', 'specdesk/<id> branches hold change set backups (D87); they cannot be targets.')
	return name
}

function viewOf(record: ChangeSetRecord, conflicts: readonly ChangeSetConflict[]): ChangeSetView {
	return Object.freeze({
		id: record.id,
		title: record.title,
		targetBranch: record.targetBranch,
		state: record.state,
		draft: record.draft,
		writeSequence: record.writeSequence,
		targetGeneration: record.targetGeneration,
		baseCommit: record.baseCommit,
		headCommit: record.headCommit,
		createdBy: record.createdBy,
		conflicts: conflicts.map(conflict => ({ path: conflict.path, kind: conflict.kind, key: conflict.key })),
		backup: { backedUpAt: iso(record.backedUpAt) },
		createdAt: iso(record.createdAt)!,
		updatedAt: iso(record.updatedAt)!,
		readyAt: iso(record.readyAt),
		restoredAt: iso(record.restoredAt),
		closedAt: iso(record.closedAt),
	})
}

function authorsView(authors: readonly ChangeSetAuthor[]): ChangeSetDetail['authors'] {
	const grouped = new Map<string, { accountId: string; displayName: string; via: Via; categories: string[] }>()
	for (const author of authors) {
		const key = `${author.accountId}\0${author.via}`
		const entry = grouped.get(key) ?? { accountId: author.accountId, displayName: author.displayName, via: author.via, categories: [] }
		entry.categories.push(author.category)
		grouped.set(key, entry)
	}
	return [...grouped.values()]
}

/** 備份的內容（head 和 trailer）的雜湊：和上一次推的一樣就不再推。 */
function backupDigest(head: string, message: string): string {
	return createHash('sha256').update(head).update('\0').update(message).digest('hex')
}

class Mutex {
	readonly #chains = new Map<string, Promise<unknown>>()

	run<T>(key: string, work: () => Promise<T>): Promise<T> {
		const previous = this.#chains.get(key) ?? Promise.resolve()
		const current = previous.catch(() => undefined).then(work)
		this.#chains.set(key, current)
		void current.finally(() => { if (this.#chains.get(key) === current) this.#chains.delete(key) }).catch(() => {})
		return current
	}
}

export function createChangeSetService(options: ChangeSetServiceOptions): ChangeSetService {
	const backupDelayMs = options.backupDelayMs ?? DEFAULT_BACKUP_DELAY_MS
	const backupRetryMs = options.backupRetryMs ?? DEFAULT_BACKUP_RETRY_MS
	const remoteContext: RemoteParseContext = { allowInsecureHttp: options.git?.allowInsecureHttp === true, allowLocal: options.allowLocalRemotes === true, dataDirectory: options.dataDirectory }
	const locks = new Mutex()
	const backupChains = new Mutex()
	/** 每個 context 的變更集儲存引擎（開啟中，或正在準備）。 */
	const engines = new WeakMap<ProjectContext, Map<string, Promise<FileNativePersistence>>>()
	const timers = new Map<string, Readonly<{ projectId: string; timer: NodeJS.Timeout }>>()
	/** 進行中的備份工作（等它們結束：刪除專案、關閉服務）。 */
	const inflight = new Map<string, Set<Promise<unknown>>>()
	/** 刪除中的專案：不再排備份。 */
	const closing = new Set<string>()
	let closed = false

	const extension: ProjectContextExtension = Object.freeze({
		name: 'change-sets',
		async open(context: ProjectContext) {
			const map = new Map<string, Promise<FileNativePersistence>>()
			engines.set(context, map)
			return async () => {
				const all = [...map.values()]
				map.clear()
				for (const pending of all) {
					const engine = await pending.catch(() => undefined)
					await engine?.close()
				}
			}
		},
	})

	// ---- 共用 ----

	async function gitOptions(): Promise<GitSessionOptions> {
		return { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
	}

	/** 只碰本機 clone 的 git session（不需要認證）。 */
	async function local<T>(work: (session: GitSession) => Promise<T>): Promise<T> {
		try {
			return await withGitSession({ kind: 'none' }, work, await gitOptions())
		}
		catch (error) {
			if (error instanceof ChangeSetGitError) {
				diagnostics.warn(`specdesk: a change set git operation failed (${error.failure}): ${error.detail}`)
				throw new ChangeSetError('change_set.git_failed', `${error.message} The change set was not changed; try again.`)
			}
			throw error
		}
	}

	const layoutOf = (projectId: string) => projectDataLayout(options.dataDirectory, projectId)
	const worktreeOf = (projectId: string, id: string) => join(layoutOf(projectId).worktrees, id)

	async function requireRepository(projectId: string): Promise<RepositoryRecord> {
		const record = await (await options.repositories()).repository(projectId)
		if (!record) throw new ProjectStateError({ code: 'project.not_configured', operation: 'changeset.manage', message: 'The project is not set up yet: its repository is not connected (G0).' })
		return record
	}

	async function requireProject(idOrSlug: string): Promise<ProjectView> {
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
		return project
	}

	/** 狀態不開放時丟出 `ProjectStateError`。每次讀資料庫。 */
	async function assertState(projectId: string, operation: ProjectOperation): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) throw new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
		const refusal = projectRefusal(state, operation)
		if (refusal) throw new ProjectStateError(refusal)
	}

	/**
	 * 操作的人和他現在在這個專案的權限（每次讀資料庫；token 重新計算，22 §1.2）。不是成員（或 token 不屬於這個專案、
	 * 已經失效）時當成找不到專案，不能拿來探測。CLI 和系統不經過這裡（D193：CLI 不碰 worktree）。
	 */
	async function resolveActor(projectId: string, actor: ProjectActor): Promise<Actor> {
		const missing = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
		if (actor.kind !== 'account') throw missing()
		if (actor.via) {
			if (actor.via.projectId !== projectId || !options.tokens) throw missing()
			const checked = await (await options.tokens()).recheck(actor.via.tokenId, projectId)
			if (!checked.ok) throw missing()
			const via: Via = `${checked.identity.type}-token:${checked.identity.tokenId}`
			return { identity: { accountId: checked.identity.account.id, displayName: checked.identity.account.displayName, via }, permissions: checked.identity.permissions, audit: actor }
		}
		const membership = await (await options.projects()).membership(projectId, actor.accountId)
		if (!membership) throw missing()
		const displayName = await (await options.changeSets()).accountDisplayName(actor.accountId) ?? actor.accountId
		return { identity: { accountId: actor.accountId, displayName, via: '' }, permissions: membership.permissions, audit: actor }
	}

	function requireAnyWrite(who: Actor, what: string): void {
		if (who.permissions.some(key => key.endsWith('.write'))) return
		throw new ProjectError('auth.scope_denied', `${what} needs a write permission (<category>.write) in this project (23 §3).`, { requiredKeys: CONTENT_CATEGORIES.map(category => `${category}.write`) })
	}

	async function requireChangeSet(projectId: string, id: string, open = true): Promise<ChangeSetRecord> {
		const record = isUuidV7(id) ? await (await options.changeSets()).get(projectId, id) : undefined
		if (!record) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
		if (open && record.state !== 'open') throw new ChangeSetError('change_set.closed', `The change set is ${record.state}; only an open change set can change.`)
		return record
	}

	async function viewFor(record: ChangeSetRecord): Promise<ChangeSetView> {
		return viewOf(record, await (await options.changeSets()).conflicts(record.id))
	}

	/**
	 * 鎖住變更集、在寫入閘門裡重新檢查狀態和權限再執行（`write-gate.ts`）。`authorize` 回傳操作的人（系統工作給 undefined）。
	 */
	function guarded<T>(projectId: string, id: string, operation: ProjectOperation, work: () => Promise<T>): Promise<T> {
		return locks.run(id, () => options.writeGate.shared(projectId, async () => {
			await assertState(projectId, operation)
			return work()
		}))
	}

	// ---- worktree 和儲存引擎 ----

	/**
	 * 變更集 worktree 的儲存引擎（呼叫端持有變更集的鎖）。第一次用到時：worktree 不見了就照 ref 重建；開引擎、先
	 * `recover()`（D115、23 §5.5：任何 git 操作之前先依交易日誌復原）；再照 Git 補齊崩潰留下的狀態（{@link reconcile}）。
	 */
	async function engineFor(projectId: string, id: string): Promise<FileNativePersistence> {
		const context = await options.registry().open(projectId)
		const map = engines.get(context)
		if (!map) throw new Error('The change set extension is not registered on the project runtime.')
		let pending = map.get(id)
		if (!pending) {
			const created = prepare(context, projectId, id)
			pending = created
			map.set(id, created)
			created.catch(() => { if (map.get(id) === created) map.delete(id) })
		}
		return pending
	}

	async function prepare(context: ProjectContext, projectId: string, id: string): Promise<FileNativePersistence> {
		const worktree = worktreeOf(projectId, id)
		const clone = layoutOf(projectId).clone
		await options.gitLock.shared(projectId, () => local(async (session) => {
			if (existsSync(join(worktree, '.git')) && await resolveCommit(session, worktree, 'HEAD') !== undefined) return
			const head = await resolveCommit(session, clone, changeSetRef(id))
			if (!head) throw new ChangeSetError('change_set.unavailable', 'The change set\'s Git data is missing (for example after the data directory was lost); it is restored from its remote backup after the next fetch.')
			await rm(worktree, { recursive: true, force: true, maxRetries: 3 })
			await addWorktree(session, clone, worktree, head)
			await removeStaleState(context, worktree)
		}))
		const engine = context.openWorktreeEngine(worktree)
		try {
			await engine.recover()
			await reconcile(projectId, id, engine)
			return engine
		}
		catch (error) {
			await engine.close().catch(() => {})
			throw error
		}
	}

	/** 新建的 worktree 不能套用同一個路徑以前留下的交易日誌（那是舊 worktree 的檔案）。 */
	async function removeStaleState(context: ProjectContext, worktree: string): Promise<void> {
		const placement = resolveStorageStatePlacement({ worktreeRoot: worktree, workspacePath: (await requireRepository(context.projectId)).workspacePath, dataDirectory: context.layout.root })
		await rm(placement.stateDirectory, { recursive: true, force: true, maxRetries: 3 })
	}

	/**
	 * 照 Git 補齊崩潰留下的狀態（呼叫端持有變更集的鎖，引擎已經 `recover()`）：
	 * 1. worktree 的 HEAD 是變更集 ref 的後代：寫入已經 commit、ref 還沒移動，把 ref 移過去；
	 * 2. HEAD 和 ref 不同（其他情況）：同步已經移動 ref、worktree 還沒換，照 ref 重設 worktree；
	 * 3. worktree 有還沒 commit 的變更（引擎寫完就崩潰，或交易日誌復原改了檔案）：補一次 commit（23 §5.5）；
	 * 4. ref 或 base 和資料庫不同：照 Git 改正資料庫，補上資料庫還沒記到的衝突，寫入序號加一（D182）。
	 */
	async function reconcile(projectId: string, id: string, engine: FileNativePersistence): Promise<void> {
		const store = await options.changeSets()
		const record = await requireChangeSet(projectId, id, false)
		const repository = await requireRepository(projectId)
		const worktree = worktreeOf(projectId, id)
		const clone = layoutOf(projectId).clone
		const fixed = await options.gitLock.shared(projectId, () => local(async (session) => {
			let head = await resolveCommit(session, clone, changeSetRef(id))
			if (!head) throw new ChangeSetError('change_set.unavailable', 'The change set\'s Git data is missing; it is restored from its remote backup after the next fetch.')
			const status = await worktreeStatus(session, worktree, repository.workspacePath)
			if (status.head !== undefined && status.head !== head) {
				if (await isAncestor(session, clone, head, status.head)) {
					await updateRefs(session, clone, [{ ref: changeSetRef(id), commit: status.head, expected: head }])
					head = status.head
				}
				else {
					await engine.withLock(() => resetWorktree(session, worktree, head!))
				}
			}
			if (status.dirty && status.head === head) {
				const committed = await commitWorkspace(session, worktree, repository.workspacePath, `specdesk: recover uncommitted writes to change set ${id}`)
				if (committed) {
					await updateRefs(session, clone, [{ ref: changeSetRef(id), commit: committed, expected: head }])
					head = committed
				}
			}
			const base = await resolveCommit(session, clone, baseRef(id)) ?? record.baseCommit
			if (head === record.headCommit && base === record.baseCommit) return undefined
			// 資料庫還沒記到的同步：用保留的 ref 重算衝突。
			const pending: Omit<ChangeSetConflict, 'detectedAt'>[] = []
			let syncCount = record.syncCount
			const conflictRefs = await listRefs(session, clone, `${CONFLICT_REF_PREFIX}${id}/`)
			const numbers = [...new Set(conflictRefs.map(item => Number(/\/(\d+)\/ours$/u.exec(item.ref)?.[1] ?? Number.NaN)).filter(n => Number.isInteger(n) && n > record.syncCount))].sort((a, b) => a - b)
			for (const n of numbers) {
				const ours = conflictRefs.find(item => item.ref === conflictRef(id, n, 'ours'))?.commit
				const preBase = conflictRefs.find(item => item.ref === conflictRef(id, n, 'base'))?.commit
				if (!ours || !preBase) continue
				const mine = new Set(await changedPaths(session, clone, preBase, ours, repository.workspacePath))
				const theirs = await changedPaths(session, clone, preBase, base, repository.workspacePath)
				for (const path of theirs.filter(item => mine.has(item))) pending.push(conflictEntry(engine, repository.workspacePath, path, { oursRef: conflictRef(id, n, 'ours'), oursCommit: ours, theirsCommit: base }))
				syncCount = n
			}
			return { head, base, syncCount, conflicts: pending }
		}))
		if (fixed) {
			await store.recordRecovered(projectId, id, { expectedHead: record.headCommit, headCommit: fixed.head, baseCommit: fixed.base, syncCount: fixed.syncCount, conflicts: fixed.conflicts, reason: 'git and the database disagreed after an interruption' })
			scheduleBackup(projectId, id)
		}
	}

	/** 衝突的資源（以檔案為單位，D176）：儲存引擎認得的資源用它的種類和 key，其他檔案用 `file` 和路徑。 */
	function conflictEntry(engine: FileNativePersistence, workspacePath: string, repoPath: string, sides: Readonly<{ oursRef: string; oursCommit: string; theirsCommit: string }>): Omit<ChangeSetConflict, 'detectedAt'> {
		const path = repoPath.slice(workspacePath.length + 1)
		let identity: Readonly<{ kind: string; key: string }> | undefined
		try { identity = engine.classifyResourcePath(path) }
		catch { identity = undefined }
		return { path, kind: identity?.kind ?? 'file', key: identity?.key ?? path, ...sides }
	}

	async function closeEngine(projectId: string, id: string): Promise<void> {
		const context = options.registry().peek(projectId)
		const map = context ? engines.get(context) : undefined
		const pending = map?.get(id)
		if (!pending) return
		map!.delete(id)
		const engine = await pending.catch(() => undefined)
		await engine?.close()
	}

	// ---- 讀取 ----

	async function list(idOrSlug: string, actor: ProjectActor, listOptions: Readonly<{ states?: readonly ChangeSetState[] }> = {}): Promise<readonly ChangeSetView[]> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		await assertState(project.id, 'changeset.read')
		const store = await options.changeSets()
		return Promise.all((await store.list(project.id, listOptions.states)).map(viewFor))
	}

	async function get(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetDetail> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		await assertState(project.id, 'changeset.read')
		const record = await requireChangeSet(project.id, id, false)
		const store = await options.changeSets()
		const repository = await requireRepository(project.id)
		let paths: readonly string[] = []
		if (record.state === 'open') {
			paths = await local(async session => (await changedPaths(session, layoutOf(project.id).clone, record.baseCommit, record.headCommit, repository.workspacePath).catch(() => [] as string[])).map(path => path.slice(repository.workspacePath.length + 1)))
				.catch(() => [])
		}
		return Object.freeze({ ...await viewFor(record), authors: authorsView(await store.authors(record.id)), changedPaths: paths })
	}

	async function read<T>(idOrSlug: string, id: string, actor: ProjectActor, run: (engine: FileNativePersistence) => Promise<T>): Promise<T> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		await assertState(project.id, 'changeset.read')
		await requireChangeSet(project.id, id)
		const engine = await locks.run(id, () => engineFor(project.id, id))
		return run(engine)
	}

	async function conflicts(idOrSlug: string, id: string, actor: ProjectActor): Promise<readonly ConflictVersions[]> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		await assertState(project.id, 'changeset.read')
		const record = await requireChangeSet(project.id, id, false)
		const rows = await (await options.changeSets()).conflicts(record.id)
		if (rows.length === 0) return []
		const repository = await requireRepository(project.id)
		const clone = layoutOf(project.id).clone
		return local(async session => Promise.all(rows.map(async (row) => {
			const repoPath = `${repository.workspacePath}/${row.path}`
			const ours = await readCommittedFile(session, clone, row.oursCommit, repoPath, CONFLICT_FILE_MAX_BYTES)
			const theirs = await readCommittedFile(session, clone, row.theirsCommit, repoPath, CONFLICT_FILE_MAX_BYTES)
			return Object.freeze({
				path: row.path,
				kind: row.kind,
				key: row.key,
				ours: { ref: row.oursRef, commit: row.oursCommit, exists: ours !== null, content: ours?.content ?? null },
				theirs: { commit: row.theirsCommit, exists: theirs !== null, content: theirs?.content ?? null },
			})
		})))
	}

	// ---- 開、改標題、標成可以審查 ----

	/** 目標分支：沒給時是預設目標（D83，Workspace 設定的預設目標在 P0-14、P0-15 之前用專案的預設分支）。 */
	async function chooseTarget(project: ProjectView, raw: unknown): Promise<string> {
		const repository = await requireRepository(project.id)
		const defaultBranch = repository.defaultBranchOverride ?? repository.defaultBranch
		const target = raw === undefined || raw === null || raw === '' ? defaultBranch : normalizeTarget(raw)
		if (target === null) throw new ChangeSetError('change_set.invalid_target', 'The project has no default branch yet; name the target branch.')
		// 未初始化的專案還沒有 Workspace 設定，允許的目標分支只有預設分支（23 §2 第 6 點）。
		if (project.phase === 'uninitialized' && target !== defaultBranch)
			throw new ChangeSetError('change_set.invalid_target', `The repository has no Workspace yet, so the only allowed target branch is the default branch ${defaultBranch} (23 §2).`)
		return target
	}

	async function targetCommit(session: GitSession, projectId: string, target: string): Promise<string> {
		const commit = await resolveCommit(session, layoutOf(projectId).clone, `refs/remotes/origin/${target}`)
		if (!commit) throw new ChangeSetError('change_set.target_missing', `The branch ${target} does not exist in the repository (as of the last fetch).`)
		return commit
	}

	async function open(idOrSlug: string, input: Readonly<{ title: unknown; targetBranch?: unknown }>, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		requireAnyWrite(await resolveActor(project.id, actor), 'Opening a change set')
		const title = normalizeTitle(input.title)
		const id = generateUuidV7()
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			requireAnyWrite(who, 'Opening a change set')
			const current = await requireProject(project.id)
			const target = await chooseTarget(current, input.targetBranch)
			const clone = layoutOf(project.id).clone
			const worktree = worktreeOf(project.id, id)
			const context = await options.registry().open(project.id)
			const base = await options.gitLock.shared(project.id, () => local(async (session) => {
				const commit = await targetCommit(session, project.id, target)
				await updateRefs(session, clone, [{ ref: changeSetRef(id), commit }, { ref: baseRef(id), commit }])
				await addWorktree(session, clone, worktree, commit)
				await removeStaleState(context, worktree)
				return commit
			}))
			let record: ChangeSetRecord
			try {
				record = await (await options.changeSets()).create({ id, projectId: project.id, title, targetBranch: target, baseCommit: base, headCommit: base, createdBy: who.identity }, who.audit)
			}
			catch (error) {
				await removeGitData(project.id, id).catch(() => {})
				throw error
			}
			scheduleBackup(project.id, id)
			return viewFor(record)
		})
	}

	async function rename(idOrSlug: string, id: string, rawTitle: unknown, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		const title = normalizeTitle(rawTitle)
		await resolveActor(project.id, actor)
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			const record = await requireChangeSet(project.id, id)
			const store = await options.changeSets()
			const author = (await store.authors(id)).some(item => item.accountId === who.identity.accountId)
			if (record.createdBy.accountId !== who.identity.accountId && !author && !who.permissions.includes('changeset.merge'))
				throw new ProjectError('auth.scope_denied', 'Only the change set\'s creator, someone who wrote to it, or someone with `changeset.merge` can change its title.', { requiredKeys: ['changeset.merge'] })
			const updated = await store.setTitle(project.id, id, title, who.audit)
			scheduleBackup(project.id, id)
			return viewFor(updated)
		})
	}

	async function markReady(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			const record = await requireChangeSet(project.id, id)
			const store = await options.changeSets()
			const author = (await store.authors(id)).some(item => item.accountId === who.identity.accountId)
			if (record.createdBy.accountId !== who.identity.accountId && !author)
				throw new ProjectError('auth.scope_denied', 'Only the change set\'s author (its creator or someone who wrote to it) marks it ready for review (D132).', { requiredKeys: [] })
			return viewFor(await store.markReady(project.id, id, who.audit))
		})
	}

	// ---- 寫入 ----

	function normalizeCategories(raw: readonly string[]): readonly ContentCategory[] {
		const categories = [...new Set(raw)]
		if (categories.length === 0 || categories.some(category => !(CONTENT_CATEGORIES as readonly string[]).includes(category)))
			throw new ChangeSetError('change_set.invalid_categories', `A write names the categories it writes, from ${CONTENT_CATEGORIES.join(', ')} (D130).`)
		return categories as ContentCategory[]
	}

	async function write<T>(idOrSlug: string, id: string, actor: ProjectActor, request: WriteRequest<T>): Promise<WriteOutcome<T>> {
		const project = await requireProject(idOrSlug)
		const categories = normalizeCategories(request.categories)
		const operation: ProjectOperation = categories.every(category => category === 'config') ? 'config.write' : 'content.write'
		await resolveActor(project.id, actor)
		return guarded(project.id, id, operation, async () => {
			const who = await resolveActor(project.id, actor)
			const missing = categories.filter(category => !who.permissions.includes(`${category}.write`))
			if (missing.length > 0) throw new ProjectError('auth.scope_denied', `This write needs ${missing.map(category => `\`${category}.write\``).join(', ')} in this project.`, { requiredKeys: missing.map(category => `${category}.write`) })
			await requireChangeSet(project.id, id)
			const engine = await engineFor(project.id, id)
			const record = await requireChangeSet(project.id, id)
			const repository = await requireRepository(project.id)
			const store = await options.changeSets()
			return options.gitLock.shared(project.id, async () => {
				const inserted = await store.recordAuthors(id, who.identity, categories)
				const changes: CommittedResourceChange[] = []
				const stop = engine.onCanonicalCommit(committed => changes.push(...committed))
				let result: T
				try {
					result = await request.run(engine)
				}
				catch (error) {
					await store.removeAuthors(id, who.identity, inserted).catch(() => {})
					throw error
				}
				finally {
					stop()
				}
				if (changes.length === 0) {
					await store.removeAuthors(id, who.identity, inserted)
					return { result, written: false, changeSet: await viewFor(record) }
				}
				const worktree = worktreeOf(project.id, id)
				const clone = layoutOf(project.id).clone
				const head = await local(async (session) => {
					const committed = await commitWorkspace(session, worktree, repository.workspacePath, `specdesk: write to change set ${id} (sequence ${record.writeSequence + 1})`)
					if (committed) await updateRefs(session, clone, [{ ref: changeSetRef(id), commit: committed, expected: record.headCommit }])
					return committed
				})
				await options.afterWriteCommit?.(id)
				const resolved = (await store.conflicts(id)).filter(conflict => changes.some(change => change.kind === conflict.kind && change.key === conflict.key)).map(conflict => conflict.path)
				if (head === undefined && resolved.length === 0) {
					await store.removeAuthors(id, who.identity, inserted)
					return { result, written: false, changeSet: await viewFor(record) }
				}
				const updated = await store.recordWrite(project.id, id, { headCommit: head ?? record.headCommit, resolved, categories }, who.audit)
				scheduleBackup(project.id, id)
				return { result, written: true, changeSet: await viewFor(updated) }
			})
		})
	}

	// ---- 放棄 ----

	/** 刪掉變更集在本機的 Git 資料：worktree、ref、儲存引擎的狀態目錄。 */
	async function removeGitData(projectId: string, id: string): Promise<void> {
		await closeEngine(projectId, id)
		const clone = layoutOf(projectId).clone
		const worktree = worktreeOf(projectId, id)
		const repository = await (await options.repositories()).repository(projectId)
		let stateDirectory: string | undefined
		if (repository && existsSync(worktree)) {
			try { stateDirectory = resolveStorageStatePlacement({ worktreeRoot: worktree, workspacePath: repository.workspacePath, dataDirectory: layoutOf(projectId).root }).stateDirectory }
			catch { stateDirectory = undefined }
		}
		await options.gitLock.shared(projectId, () => local(async (session) => {
			await removeWorktree(session, clone, worktree)
			const refs = [changeSetRef(id), baseRef(id), ...(await listRefs(session, clone, `${CONFLICT_REF_PREFIX}${id}/`)).map(item => item.ref)]
			const present: { ref: string; commit: string | null }[] = []
			for (const ref of refs) if (await resolveCommit(session, clone, ref)) present.push({ ref, commit: null })
			await updateRefs(session, clone, present)
		}))
		await rm(worktree, { recursive: true, force: true, maxRetries: 3 })
		if (stateDirectory) await rm(stateDirectory, { recursive: true, force: true, maxRetries: 3 })
	}

	async function abandon(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		const record = await guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			const current = await requireChangeSet(project.id, id)
			if (current.createdBy.accountId !== who.identity.accountId && !who.permissions.includes('changeset.merge'))
				throw new ProjectError('auth.scope_denied', 'Only the change set\'s creator or someone with `changeset.merge` can abandon it (23 §3).', { requiredKeys: ['changeset.merge'] })
			return (await options.changeSets()).close(project.id, id, 'abandoned', who.audit)
		})
		await locks.run(id, async () => {
			cancelBackup(id)
			try { await removeGitData(project.id, id) }
			catch (error) { diagnostics.warn(`specdesk: could not remove the local Git data of abandoned change set ${id}: ${error instanceof Error ? error.message : String(error)}`) }
		})
		// 放棄後刪除遠端備份（D87），排在進行中的備份之後；刪不掉的在之後的 fetch 後重試。
		await enqueueBackupWork(project.id, id, () => deleteBackup(project.id, id))
		return viewFor(await requireChangeSet(project.id, record.id, false))
	}

	// ---- 同步和改目標 ----

	/**
	 * 把變更集 replay 到目標分支目前的 commit（D176）。呼叫端持有變更集的鎖、在寫入閘門裡檢查過狀態。目標沒有前進時
	 * 什麼都不做。
	 */
	async function syncLocked(projectId: string, id: string, actor: AuditActor): Promise<ChangeSetRecord> {
		const engine = await engineFor(projectId, id)
		const record = await requireChangeSet(projectId, id)
		const repository = await requireRepository(projectId)
		const clone = layoutOf(projectId).clone
		const worktree = worktreeOf(projectId, id)
		const workspacePath = repository.workspacePath
		const outcome = await options.gitLock.shared(projectId, () => local(async (session) => {
			const onto = await targetCommit(session, projectId, record.targetBranch)
			if (onto === record.baseCommit) return undefined
			const mine = await changedPaths(session, clone, record.baseCommit, record.headCommit, workspacePath)
			const theirs = new Set(await changedPaths(session, clone, record.baseCommit, onto, workspacePath))
			const conflicted = mine.filter(path => theirs.has(path))
			const apply = mine.filter(path => !theirs.has(path))
			const head = await replayOnto(session, clone, { onto, head: record.headCommit, apply, message: `specdesk: sync change set ${id} onto ${record.targetBranch} ${onto}` })
			const n = record.syncCount + 1
			await updateRefs(session, clone, [
				{ ref: changeSetRef(id), commit: head, expected: record.headCommit },
				{ ref: baseRef(id), commit: onto },
				...(conflicted.length > 0 ? [{ ref: conflictRef(id, n, 'ours'), commit: record.headCommit }, { ref: conflictRef(id, n, 'base'), commit: record.baseCommit }] : []),
			])
			await options.afterSyncRefs?.(id)
			await engine.withLock(() => resetWorktree(session, worktree, head))
			return {
				head,
				onto,
				conflicts: conflicted.map(path => conflictEntry(engine, workspacePath, path, { oursRef: conflictRef(id, n, 'ours'), oursCommit: record.headCommit, theirsCommit: onto })),
			}
		}))
		if (!outcome) return record
		const updated = await (await options.changeSets()).recordSync(projectId, id, { baseCommit: outcome.onto, headCommit: outcome.head, conflicts: outcome.conflicts, consumedSync: outcome.conflicts.length > 0 }, actor)
		scheduleBackup(projectId, id)
		return updated
	}

	async function sync(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		requireAnyWrite(await resolveActor(project.id, actor), 'Syncing a change set')
		await requireChangeSet(project.id, id)
		await assertState(project.id, 'changeset.manage')
		// 先 fetch（它之後會同步這個專案所有的變更集）；fetch 失敗時照最近一次 fetch 的結果同步。
		await options.fetchNow?.(project.id).catch(() => undefined)
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			requireAnyWrite(who, 'Syncing a change set')
			return viewFor(await syncLocked(project.id, id, who.audit))
		})
	}

	async function retarget(idOrSlug: string, id: string, input: Readonly<{ targetBranch: unknown }>, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		// 改目標的權限和開變更集相同（D182）。
		requireAnyWrite(await resolveActor(project.id, actor), 'Retargeting a change set')
		const target = normalizeTarget(input.targetBranch)
		await requireChangeSet(project.id, id)
		await assertState(project.id, 'changeset.manage')
		await options.fetchNow?.(project.id).catch(() => undefined)
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			requireAnyWrite(who, 'Retargeting a change set')
			const record = await requireChangeSet(project.id, id)
			const chosen = await chooseTarget(await requireProject(project.id), target)
			if (chosen === record.targetBranch) throw new ChangeSetError('change_set.same_target', `The change set already targets ${chosen}.`)
			await local(session => targetCommit(session, project.id, chosen))
			await (await options.changeSets()).retarget(project.id, id, chosen, who.audit)
			return viewFor(await syncLocked(project.id, id, who.audit))
		})
	}

	// ---- 遠端備份 ----

	function track(projectId: string, work: Promise<unknown>): void {
		let set = inflight.get(projectId)
		if (!set) {
			set = new Set()
			inflight.set(projectId, set)
		}
		set.add(work)
		void work.finally(() => set.delete(work)).catch(() => {})
	}

	function enqueueBackupWork<T>(projectId: string, id: string, work: () => Promise<T>): Promise<T> {
		const queued = backupChains.run(id, work)
		track(projectId, queued)
		return queued
	}

	function cancelBackup(id: string): void {
		const scheduled = timers.get(id)
		if (scheduled) clearTimeout(scheduled.timer)
		timers.delete(id)
	}

	function scheduleBackup(projectId: string, id: string, delay = backupDelayMs): void {
		if (closed || closing.has(projectId)) return
		cancelBackup(id)
		const timer = setTimeout(() => {
			timers.delete(id)
			void enqueueBackupWork(projectId, id, () => flushBackup(projectId, id)).catch((error: unknown) => {
				diagnostics.warn(`specdesk: backing up change set ${id} failed: ${error instanceof Error ? error.message : String(error)}`)
			})
		}, delay)
		timer.unref()
		timers.set(id, { projectId, timer })
	}

	/** 遠端連線（每次照目前的平台設定重新解析遠端 URL）和開始時的連線設定版本。 */
	async function remoteOf(projectId: string): Promise<Readonly<{ record: RepositoryRecord; target: RemoteTarget; material: GitCredentialMaterial; stamp: ConnectionStamp | undefined }>> {
		const repositories = await options.repositories()
		const stamp = await repositories.connectionStamp(projectId)
		const record = await requireRepository(projectId)
		const remote = parseStoredRemote(record, remoteContext)
		const material = await repositories.credentialMaterial(projectId, record)
		return { record, target: { url: remote.gitUrl, local: remote.local }, material, stamp }
	}

	/**
	 * push 或 fetch 因為認證失敗（D119、D202：認證、找不到 repo、主機金鑰改變）：和定期 fetch 一樣用條件寫入把專案標成
	 * 認證失效，連線設定在這段時間改過時不標。
	 */
	async function onRemoteFailure(projectId: string, failure: GitFailureClass, stamp: ConnectionStamp | undefined, detail: string, what: string): Promise<boolean> {
		diagnostics.warn(`specdesk: ${what} for project ${projectId} failed (${failure}): ${detail}`)
		if (!(CREDENTIAL_FAILURES as readonly string[]).includes(failure) || !stamp) return false
		try {
			const marked = await (await options.projects()).markCredentialsFailedIf(projectId, { kind: 'system' }, (trx, id) => holdsConnectionStamp(trx, id, stamp))
			return marked !== undefined
		}
		catch (error) {
			diagnostics.warn(`specdesk: could not mark the credentials of project ${projectId} as failed: ${error instanceof Error ? error.message : String(error)}`)
			return true
		}
	}

	function remoteError(failure: GitFailure, credentialsFailed: boolean): ChangeSetError | ProjectStateError {
		if (credentialsFailed) return new ProjectStateError({ code: 'project.credentials_invalid', operation: 'changeset.manage', message: 'The Git host refused the project\'s credentials, so the project is marked as having failed credentials; a project administrator updates them to resume.' })
		return new ChangeSetError('change_set.git_failed', `Reaching the Git host failed (${failure.failure}); try again later.`)
	}

	async function metadataOf(record: ChangeSetRecord): Promise<BackupMetadata> {
		const authors = await (await options.changeSets()).authors(record.id)
		return {
			changeSetId: record.id,
			targetBranch: record.targetBranch,
			baseCommit: record.baseCommit,
			createdBy: record.createdBy,
			title: record.title,
			authors: authors.map(author => ({ accountId: author.accountId, displayName: author.displayName, via: author.via })),
		}
	}

	/** 推一次備份（D87）；內容和上一次一樣時不推。 */
	async function flushBackup(projectId: string, id: string): Promise<void> {
		if (closed || closing.has(projectId)) return
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted || state.credentialsFailed) return
		const repository = await (await options.repositories()).repository(projectId)
		if (!repository?.changeSetBackups || !repository.backupRefKind) return
		const store = await options.changeSets()
		const record = await store.get(projectId, id)
		if (!record || record.state !== 'open') return
		const message = formatBackupMessage(await metadataOf(record))
		const digest = backupDigest(record.headCommit, message)
		if (digest === record.backupDigest) return
		let remote
		try { remote = await remoteOf(projectId) }
		catch (error) {
			if (error instanceof RepositoryError) {
				diagnostics.warn(`specdesk: backing up change set ${id} skipped: ${error.message}`)
				return
			}
			throw error
		}
		const kind: BackupRefKind = remote.record.backupRefKind ?? 'ref'
		const clone = layoutOf(projectId).clone
		const sessionOptions = await gitOptions()
		const result = await options.gitLock.shared(projectId, () => withGitSession(remote.material, async (session) => {
			const commit = await createBackupCommit(session, clone, record.headCommit, message)
			return pushRef(session, clone, remote.target, commit, remoteBackupRef(kind, id))
		}, sessionOptions))
		if (!result.ok) {
			const credentials = await onRemoteFailure(projectId, result.failure, remote.stamp, result.detail, `backing up change set ${id}`)
			if (!credentials) scheduleBackup(projectId, id, backupRetryMs)
			return
		}
		await store.setBackup(id, digest)
	}

	/** 刪掉遠端的備份（放棄或 merge 之後，D87）；成功或遠端本來就沒有時清掉紀錄。 */
	async function deleteBackup(projectId: string, id: string): Promise<boolean> {
		const store = await options.changeSets()
		const record = await store.get(projectId, id)
		if (!record || record.backupDigest === null) return true
		let remote
		try { remote = await remoteOf(projectId) }
		catch (error) {
			if (error instanceof RepositoryError) return false
			throw error
		}
		const kind: BackupRefKind = remote.record.backupRefKind ?? 'ref'
		const result = await withGitSession(remote.material, session => deleteRemoteRef(session, layoutOf(projectId).clone, remote.target, remoteBackupRef(kind, id)), await gitOptions())
		if (!result.ok) {
			await onRemoteFailure(projectId, result.failure, remote.stamp, result.detail, `deleting the backup of change set ${id}`)
			return false
		}
		await store.setBackup(id, null)
		return true
	}

	async function flushBackups(projectId: string): Promise<void> {
		const store = await options.changeSets()
		for (const record of await store.list(projectId)) {
			if (record.state === 'open') scheduleBackup(projectId, record.id, 0)
			else if (record.backupDigest !== null) void enqueueBackupWork(projectId, record.id, () => deleteBackup(projectId, record.id)).catch(() => {})
		}
	}

	async function deleteRemoteBackups(projectId: string): Promise<Readonly<{ remaining: readonly string[] }>> {
		closing.add(projectId)
		for (const [id, scheduled] of [...timers]) if (scheduled.projectId === projectId) cancelBackup(id)
		await Promise.allSettled([...inflight.get(projectId) ?? []])
		const store = await options.changeSets()
		const records = await store.list(projectId)
		const repository = await (await options.repositories()).repository(projectId)
		const kind: BackupRefKind = repository?.backupRefKind ?? 'ref'
		const remaining: string[] = []
		for (const record of records) {
			if (record.backupDigest === null) continue
			let deleted = false
			try { deleted = await deleteBackup(projectId, record.id) }
			catch (error) { diagnostics.warn(`specdesk: could not delete the backup of change set ${record.id}: ${error instanceof Error ? error.message : String(error)}`) }
			if (!deleted) remaining.push(remoteBackupRef(kind, record.id))
		}
		return { remaining }
	}

	// ---- 還原 ----

	/** 從遠端 fetch 備份到 `refs/specdesk/remote-backups/<id>`，讀出 trailer。 */
	async function fetchBackups(projectId: string, only?: string): Promise<readonly Readonly<{ id: string; commit: string; metadata: BackupMetadata | undefined }>[]> {
		const remote = await remoteOf(projectId)
		const kind: BackupRefKind = remote.record.backupRefKind ?? 'ref'
		const prefix = kind === 'ref' ? changeSetRef('') : remoteBackupRef('branch', '')
		const clone = layoutOf(projectId).clone
		const sessionOptions = await gitOptions()
		const outcome = await options.gitLock.shared(projectId, () => withGitSession(remote.material, async (session) => {
			const listed = await listRemoteRefsUnder(session, clone, remote.target, prefix)
			if (!listed.ok) return listed
			const entries = listed.refs.map(item => ({ id: item.ref.slice(prefix.length), ref: item.ref, commit: item.commit })).filter(item => isUuidV7(item.id) && (only === undefined || item.id === only))
			const fetched = await fetchRefs(session, clone, remote.target, entries.map(item => `+${item.ref}:${fetchedBackupRef(item.id)}`))
			if (!fetched.ok) return fetched
			const results: { id: string; commit: string; metadata: BackupMetadata | undefined }[] = []
			for (const entry of entries) {
				const commit = await resolveCommit(session, clone, fetchedBackupRef(entry.id))
				if (!commit) continue
				const metadata = parseBackupMessage(await commitMessage(session, clone, commit))
				results.push({ id: entry.id, commit, metadata: metadata && metadata.changeSetId === entry.id && isCommitId(metadata.baseCommit) && await isAncestor(session, clone, metadata.baseCommit, commit) ? metadata : undefined })
			}
			return { ok: true as const, results }
		}, sessionOptions))
		if (!outcome.ok) {
			const credentials = await onRemoteFailure(projectId, outcome.failure, remote.stamp, outcome.detail, 'listing change set backups')
			throw remoteError(outcome, credentials)
		}
		return outcome.results
	}

	async function listBackups(idOrSlug: string, actor: ProjectActor): Promise<readonly RemoteBackup[]> {
		const project = await requireProject(idOrSlug)
		requireAnyWrite(await resolveActor(project.id, actor), 'Listing change set backups')
		await assertState(project.id, 'changeset.manage')
		const store = await options.changeSets()
		const backups = await fetchBackups(project.id)
		const views: RemoteBackup[] = []
		for (const backup of backups) {
			const existing = await store.exists(backup.id)
			const status: RemoteBackup['status'] = !backup.metadata ? 'invalid' : existing?.projectId === project.id ? existing.state === 'open' ? 'open' : 'closed' : existing ? 'invalid' : 'restorable'
			views.push(Object.freeze({
				id: backup.id,
				commit: backup.commit,
				status,
				title: backup.metadata?.title ?? null,
				targetBranch: backup.metadata?.targetBranch ?? null,
				baseCommit: backup.metadata?.baseCommit ?? null,
				createdBy: backup.metadata?.createdBy ?? null,
				authors: backup.metadata?.authors ?? [],
			}))
		}
		return views
	}

	async function restoreBackup(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		requireAnyWrite(await resolveActor(project.id, actor), 'Restoring a change set backup')
		if (!isUuidV7(id)) throw new ChangeSetError('change_set.backup_not_found', `No change set backup ${JSON.stringify(id)} on the remote.`)
		await assertState(project.id, 'changeset.manage')
		const backup = (await fetchBackups(project.id, id))[0]
		if (!backup) throw new ChangeSetError('change_set.backup_not_found', `No change set backup ${JSON.stringify(id)} on the remote.`)
		const metadata = backup.metadata
		if (!metadata) throw new ChangeSetError('change_set.backup_invalid', 'The backup\'s trailers are missing or malformed, so it cannot be restored.')
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			requireAnyWrite(who, 'Restoring a change set backup')
			const store = await options.changeSets()
			if (await store.exists(id)) throw new ChangeSetError('change_set.exists', 'This change set already exists on this platform (open, merged or abandoned); its backup is not restored again.')
			let target: string
			try { target = await chooseTarget(await requireProject(project.id), metadata.targetBranch) }
			catch (error) {
				if (error instanceof ChangeSetError && error.code === 'change_set.invalid_target') throw new ChangeSetError('change_set.backup_invalid', `The backup targets ${metadata.targetBranch}, which is not an allowed target branch here: ${error.message}`)
				throw error
			}
			const clone = layoutOf(project.id).clone
			const worktree = worktreeOf(project.id, id)
			const context = await options.registry().open(project.id)
			await options.gitLock.shared(project.id, () => local(async (session) => {
				await targetCommit(session, project.id, target)
				await updateRefs(session, clone, [{ ref: changeSetRef(id), commit: backup.commit }, { ref: baseRef(id), commit: metadata.baseCommit }, { ref: fetchedBackupRef(id), commit: null }])
				await rm(worktree, { recursive: true, force: true, maxRetries: 3 })
				await addWorktree(session, clone, worktree, backup.commit)
				await removeStaleState(context, worktree)
			}))
			let record: ChangeSetRecord
			try {
				// 還原的變更集一律是草稿、沒有任何核准（D184）：新的資料庫紀錄，寫入序號從 0 開始。
				record = await store.create({ id, projectId: project.id, title: sanitizeTitle(metadata.title), targetBranch: target, baseCommit: metadata.baseCommit, headCommit: backup.commit, createdBy: metadata.createdBy, restored: { authors: metadata.authors } }, who.audit)
			}
			catch (error) {
				await removeGitData(project.id, id).catch(() => {})
				throw error
			}
			await store.setBackup(id, backupDigest(backup.commit, '(restored)'))
			try { record = await syncLocked(project.id, id, { kind: 'system' }) }
			catch (error) { diagnostics.warn(`specdesk: syncing restored change set ${id} failed: ${error instanceof Error ? error.message : String(error)}`) }
			scheduleBackup(project.id, id)
			return viewFor(record)
		})
	}

	function sanitizeTitle(title: string): string {
		try { return normalizeTitle(title) }
		catch { return sanitizeName(title).slice(0, TITLE_MAX_LENGTH) }
	}

	/**
	 * 重新 clone 之後（23 §6：資料目錄遺失、或 clone 壞了）：資料庫還記得的開啟中變更集，從遠端備份重建 ref 和 worktree。
	 * 備份可能比最後一次寫入舊，所以一律回到草稿、寫入序號加一（D184）。沒有備份（備份關閉或還沒推）時，內容遺失，
	 * 變更集回到 base（記進操作紀錄的 `fromBackup: false`）。
	 */
	async function afterReclone(projectId: string): Promise<void> {
		const store = await options.changeSets()
		const open = await store.list(projectId, ['open'])
		if (open.length === 0) return
		let backups: readonly Readonly<{ id: string; commit: string; metadata: BackupMetadata | undefined }>[] = []
		try {
			const repository = await requireRepository(projectId)
			if (repository.backupRefKind) backups = await fetchBackups(projectId)
		}
		catch (error) {
			diagnostics.warn(`specdesk: could not read the change set backups of project ${projectId} after cloning again: ${error instanceof Error ? error.message : String(error)}`)
		}
		const context = await options.registry().open(projectId)
		for (const record of open) {
			try {
				await locks.run(record.id, async () => {
					await closeEngine(projectId, record.id)
					const backup = backups.find(item => item.id === record.id)
					const clone = layoutOf(projectId).clone
					const worktree = worktreeOf(projectId, record.id)
					const rebuilt = await options.gitLock.shared(projectId, () => local(async (session) => {
						const known = async (commit: string | undefined) => commit !== undefined && isCommitId(commit) && await resolveCommit(session, clone, commit) !== undefined
						const fallback = await resolveCommit(session, clone, `refs/remotes/origin/${record.targetBranch}`)
						const base = await known(backup?.metadata?.baseCommit) ? backup!.metadata!.baseCommit : await known(record.baseCommit) ? record.baseCommit : fallback
						if (!base) throw new ChangeSetError('change_set.target_missing', `The target branch ${record.targetBranch} of change set ${record.id} no longer exists.`)
						const head = backup ? backup.commit : base
						await updateRefs(session, clone, [{ ref: changeSetRef(record.id), commit: head }, { ref: baseRef(record.id), commit: base }, ...(backup ? [{ ref: fetchedBackupRef(record.id), commit: null }] : [])])
						await rm(worktree, { recursive: true, force: true, maxRetries: 3 })
						await addWorktree(session, clone, worktree, head)
						await removeStaleState(context, worktree)
						return { head, base }
					}))
					await store.recordRebuilt(projectId, record.id, { baseCommit: rebuilt.base, headCommit: rebuilt.head, fromBackup: backup !== undefined })
					if (!backup) diagnostics.warn(`specdesk: change set ${record.id} of project ${projectId} had no remote backup; its content was lost with the data directory and it starts again from its base.`)
				})
			}
			catch (error) {
				diagnostics.warn(`specdesk: could not rebuild change set ${record.id} of project ${projectId}: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
	}

	// ---- fetch 之後 ----

	async function afterFetch(projectId: string): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted || projectRefusal(state, 'changeset.manage')) return
		const store = await options.changeSets()
		const records = await store.list(projectId)
		for (const record of records.filter(item => item.state === 'open')) {
			try {
				await guarded(projectId, record.id, 'changeset.manage', async () => {
					if ((await store.get(projectId, record.id))?.state !== 'open') return
					await syncLocked(projectId, record.id, { kind: 'system' })
				})
			}
			catch (error) {
				// 目標分支被刪掉這類情況只記 log，下一次 fetch 再試；其他變更集照常同步。
				if (!(error instanceof ChangeSetError && error.code === 'change_set.target_missing'))
					diagnostics.warn(`specdesk: syncing change set ${record.id} of project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
		await flushBackups(projectId)
		await sweepOrphans(projectId, records)
	}

	/** 崩潰在建立 worktree 之後、寫進資料庫之前留下的 worktree（資料庫裡沒有開啟中的變更集）。 */
	async function sweepOrphans(projectId: string, records: readonly ChangeSetRecord[]): Promise<void> {
		let entries: string[]
		try { entries = await readdir(layoutOf(projectId).worktrees) }
		catch { return }
		const open = new Set(records.filter(record => record.state === 'open').map(record => record.id))
		for (const entry of entries) {
			if (open.has(entry) || !isUuidV7(entry)) continue
			await locks.run(entry, async () => {
				const record = await (await options.changeSets()).get(projectId, entry)
				if (record?.state === 'open') return
				await removeGitData(projectId, entry).catch((error: unknown) => diagnostics.warn(`specdesk: could not remove the leftover worktree ${entry}: ${error instanceof Error ? error.message : String(error)}`))
			})
		}
	}

	return Object.freeze({
		extension,
		list,
		get,
		open,
		rename,
		markReady,
		write,
		read,
		abandon,
		sync,
		retarget,
		conflicts,
		listBackups,
		restoreBackup,
		afterFetch,
		afterReclone,
		deleteRemoteBackups,
		flushBackups,
		withChangeSetLock: <T>(_projectId: string, id: string, run: () => Promise<T>) => locks.run(id, run),
		async close() {
			closed = true
			for (const id of [...timers.keys()]) cancelBackup(id)
			await Promise.allSettled([...inflight.values()].flatMap(set => [...set]))
		},
	})
}
