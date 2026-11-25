import { createHash } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, rename as movePath, rm } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'

import { generateUuidV7, isUuidV7 } from '../../domain/uuid-v7'
import { diagnostics } from '../../logging/diagnostics'
import type { FileNativePersistence, CommittedResourceChange } from '../../persistence/file-native'
import { resolveStorageStatePlacement } from '../../persistence/state-directory'
import type { AuditActor } from '../../platform/accounts/audit'
import { categoryOfResource } from '../../platform/change-sets/categories'
import { ChangeSetError, UNKNOWN_CATEGORY, type ChangeSetAuthor, type ChangeSetConflict, type ChangeSetRecord, type ChangeSetState, type ChangeSetStore } from '../../platform/change-sets/store'
import { formatBackupMessage, parseBackupMessage, sanitizeName, type BackupMetadata, type TrailerIdentity, type Via } from '../../platform/change-sets/trailers'
import {
	addWorktree,
	backupChainRef,
	baseRef,
	changedPaths,
	ChangeSetGitError,
	changeSetRef,
	CHANGE_SET_REF_PREFIX,
	commitDirectoryOnto,
	commitMessage,
	commitParents,
	commitWorkspace,
	conflictRef,
	CONFLICT_REF_PREFIX,
	createBackupCommit,
	deleteRef,
	deleteRemoteRef,
	dirtyPaths,
	discardWorktreeChanges,
	fetchedBackupRef,
	FETCHED_BACKUP_REF_PREFIX,
	fetchRefs,
	isAncestor,
	isCommitId,
	isSymbolicRef,
	listRefs,
	listRemoteRefsUnder,
	objectSize,
	overwriteRemoteRef,
	pushRef,
	readCommittedFile,
	remoteBackupRef,
	removeWorktree,
	resetWorktree,
	resolveCommit,
	replayOnto,
	takeFileFrom,
	updateRefs,
	worktreeStatus,
	WRITE_CONFIG,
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
 * 變更集的服務（P0-11；23 §3–§4、§6，22 §1.1、§2.1、§4，29 §8；D21、D83、D86、D87、D132、D133、D145、D176、D182、D184、D208）。
 *
 * **變更集是什麼**：一個 ref（`refs/specdesk/change-sets/<id>`，變更的單位，D21）加上服務管理的 worktree
 * （`projects/<專案>/worktrees/<id>`，23 §3 第 2 點），以及資料庫裡的中繼資料（`src/platform/change-sets/store.ts`）。
 * ref 和 worktree 的配置見 `src/platform/git/change-sets.ts`。人和 Agent 都不直接操作 Git（D20）。
 *
 * **生命週期**（D132、D145）：開啟 → 已 merge／已放棄，加上草稿旗標。一開始是草稿；作者（建立者和寫入過的人，23 §3
 * 第 1 點〔推得〕）標成「可以審查」之後才能核准和 merge；之後的寫入不會回到草稿，但寫入序號加一（D182），已經給出的
 * 核准就作廢（P0-12 比對）。
 *
 * **權限**（22 §1.1；每次在寫入閘門裡用當下的權限重新判斷，token 重新計算，22 §1.2）：
 * - 開、改目標、手動同步、列出和還原遠端備份：有任何一個分類「撰寫」權限（23 §3 第 1、6 點，D182）；
 * - 寫入：照**實際寫到的資源**推出分類（`categories.ts`），每個分類都要有 `<分類>.write`；作者也記成這些分類（D178）。
 *   呼叫端宣告的分類只用來提早拒絕。只寫 Workspace 配置（`config`）時，「未初始化」的專案也開放（29 §8）；
 * - 放棄：建立者，或有 `changeset.merge`（23 §3 第 1 點）；
 * - 標成可以審查：作者（建立者或寫入過的人）；改標題：建立者、寫入過的人，或有 `changeset.merge`（23 §3 第 1 點〔推得〕）；
 * - 讀取：所有成員（D122）。token 寫的算擁有者寫的（D85），所以擁有者的 token 也算作者或建立者。
 * - 先確認成員資格，再檢查輸入：不是成員的人一律得到 `project.not_found`，不能用 400 和 404 的差別探測專案。
 *
 * **專案狀態**（29 §8、D181、D197）：讀取用 `changeset.read`；其他改變狀態的動作用 `changeset.manage`（封存和認證失效時
 * 拒絕）；內容寫入用 `content.write` 或 `config.write`。都在寫入閘門（`write-gate.ts`）裡重新檢查，封存之後沒有寫入落地。
 *
 * **寫入**（{@link ChangeSetService.write}）：呼叫端在變更集的 worktree 用儲存引擎寫入（D134 的 revision CAS 照舊），服務
 * 接著把 Workspace 資料夾的變更 commit 起來、移動變更集的 ref，寫入序號加一（D182），記下寫入者和分類（D178），寫進操作
 * 紀錄（D86），稍後推遠端備份（D87）。寫到衝突中的資源就是解衝突（D133）。寫入整個成功或整個不算：`run` 丟出錯誤、
 * 寫到沒有權限的分類時，worktree 還原成 HEAD，不留下沒有 commit 的變更。順序：先在資料庫記下寫入者 → 引擎寫入 → git
 * commit 和移動 ref → 資料庫加寫入序號。崩潰或最後一步失敗時，下一次開啟 worktree（{@link prepare}）照 Git 補齊。
 *
 * **同步**（D133、D176）：目標分支前進後（每次 fetch 之後，`afterFetch`），把變更集相對於原本 base 的差異 replay 到新的
 * base 上，不把目標分支 merge 進來。雙方都改到同一個資源（一個檔案）就是衝突，即使內容相同：衝突的資源保留目標分支的版本
 * （之後以它為基礎重新撰寫，`expectedRevision`；或直接採用目標分支的版本，{@link ChangeSetService.acceptTarget}），同步
 * 前的 head 留在 `refs/specdesk/conflicts/<id>/<n>/ours`。新的 head、base 和衝突的 ref 用一次 `update-ref --stdin` 原子地
 * 更新，之後才換 worktree 的檔案、寫資料庫；崩潰時照 Git 補齊。worktree 有沒有 commit 的變更時先補 commit，不丟掉。
 *
 * **改目標**（23 §3 第 6 點、D83、D182）：先在資料庫改目標、`target_generation` 加一（核准全部作廢），再照一般的同步
 * replay 到新的目標，有衝突照 §4 處理。
 *
 * **遠端備份**（D87、23 §3 第 7 點）：寫入、同步、改標題或目標之後延遲 {@link DEFAULT_BACKUP_DELAY_MS} 再推。備份 commit
 * 的樹和 head 相同，parent 是 head、還沒解的衝突的同步前 head（我方的版本），以及上一個備份 commit；訊息帶 trailer
 * （`trailers.ts`，衝突用 `Specdesk-Conflict` 列出）。**不強制推**：遠端的備份不是這次要推的 commit 的祖先時拒絕、不
 * 覆蓋，停止備份並標出來（`backup.divergedAt`、操作紀錄），由建立者或有 `changeset.merge` 的人用 {@link ChangeSetService.rebackup}
 * 決定以本機的內容重新備份。推之前記下正要推的 commit、推完記下推出去的 commit（「備份的來源」，重建時用來分辨外來的
 * 備份）。推到 G0 定下的 ref 種類（`backupRefKind`）。開關是專案的營運設定（預設開啟）。push 因為認證失敗
 * （`CREDENTIAL_FAILURES`，D119、D202）時，用和 fetch 一樣的條件寫入把專案標成認證失效；其他失敗只記 log，稍後重試。
 * 放棄（和 P0-13 的 merge）之後刪掉遠端的備份（`--force-with-lease`，只刪自己推的），刪不掉的在之後每次 fetch 後重試。
 *
 * **還原**（23 §3 第 7 點、§6，D184、D208）：只採用備份裡 Workspace 資料夾內、相對 base 的變更（其他路徑記進操作紀錄、
 * 不採用）；還沒解的衝突照 `Specdesk-Conflict` 重建。
 * - 重新 clone 之後（`afterReclone`，之後每次 fetch 也會重試）：資料庫還記得、在 clone 裡找不到 ref 的開啟中變更集，從遠端
 *   備份重建（只讀需要的；一個壞掉的備份 ref 只讓它自己無效）。**讀不到備份時不重建**，變更集維持「暫時無法使用」，下次
 *   fetch 再試；真的沒有備份時，內容回到目標分支的版本，標成內容丟失（D208）。遠端的備份不是這個服務推的（外來的）時不
 *   採用，停止備份等人決定，內容照沒有備份處理；備份的 head 比資料庫記的舊（最後的寫入沒推上去）時標成內容丟失。原本的
 *   worktree 還在時（clone 壞掉的情況）先搬到 `salvage/`，不刪掉；它的 Workspace 照它自己的 base 算出差異，replay 進重建的
 *   變更集（23 §6）。
 * - 資料目錄比資料庫舊（例如從比較舊的備份還原）：不倒退。本機的 ref 比資料庫記的 head 舊時，本機的資料搬到旁邊保留，
 *   改從遠端備份重建；資料庫沒有的變更集，worktree 和 ref 也搬到旁邊保留（23 §6〔推得〕）。
 * - 新的服務（資料庫也遺失，或在同一個 repo 建立新專案）：{@link ChangeSetService.listBackups} 列出遠端的備份，由人選擇
 *   {@link ChangeSetService.restoreBackup}。備份裡的建立者不是這個專案的成員時，還原的人當建立者。
 * 兩種都一律回到草稿、沒有任何核准（重建的寫入序號加一；新還原的是新的資料庫紀錄）。寫入者照 trailer，沒有分類資訊
 * （`*`），P0-12 把它算成變更集改到的每個分類的作者（23 §3 第 7 點〔推得：D184〕）。
 *
 * **鎖**：每個變更集一個鎖（寫入、同步、改目標、放棄、還原依序進行；P0-13 的 merge 用 {@link ChangeSetService.withChangeSetLock}
 * 持有它，D182，鎖裡用 {@link ChangeSetService.syncHeld} 同步）→ 專案的寫入閘門 → 專案的 git 鎖（`git-lock.ts`）。
 */

/** 寫入之後多久推遠端備份（D87：合併短時間內的多次寫入）。 */
export const DEFAULT_BACKUP_DELAY_MS = 10_000
/** 推備份失敗（不是認證失敗）之後多久重試。 */
export const DEFAULT_BACKUP_RETRY_MS = 60_000
/** 標題最長幾個字元。 */
export const TITLE_MAX_LENGTH = 200
/** 衝突檢視讀出的檔案最多幾個位元組。 */
const CONFLICT_FILE_MAX_BYTES = 1024 * 1024
/** 儲存引擎原子寫入留下的暫存檔（`file-native.ts`），搬回 salvage 時不帶。 */
const ENGINE_TEMPORARY_FILE = /\.specdesk-[0-9a-f-]{36}\.tmp$/u
/** 讀遠端備份的 commit 最多幾個位元組（訊息裡的 trailer 用不到更多；更大的當成壞掉的備份，不讀）。 */
const BACKUP_COMMIT_MAX_BYTES = 1024 * 1024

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
	/**
	 * 遠端備份的狀態：`divergedAt` 是遠端的備份和本機分歧（或重建時是外來的備份）的時間，這段期間不再備份，建立者或有
	 * `changeset.merge` 的人用 {@link ChangeSetService.rebackup} 決定以本機的內容重新備份（23 §3 第 7 點）。
	 */
	backup: Readonly<{ backedUpAt: string | null; divergedAt: string | null }>
	/** 資料目錄遺失時沒有遠端備份、內容丟失（D208）：Workbench 明確標出，由人決定重寫或放棄。 */
	contentLostAt: string | null
	/** 搬到旁邊保留的舊 worktree（專案資料目錄裡的相對路徑，例如 `salvage/<id>-<時間>`；不給絕對路徑）。 */
	salvagedPath: string | null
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
	/** false：變更集在 clone 裡的 Git 資料不見了（例如讀不到遠端備份），暫時無法使用，下次 fetch 後重試還原。 */
	available: boolean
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
	conflicts: readonly string[]
}>

/** 唯讀的檢視：讀取變更集的內容，不能寫入（`read`）。 */
export type ChangeSetReader = Readonly<{
	workspace: Readonly<{ read: FileNativePersistence['workspace']['read']; readInspected: FileNativePersistence['workspace']['readInspected'] }>
	accessPresets: Readonly<{ readRevision: FileNativePersistence['accessPresets']['readRevision']; readInspected: FileNativePersistence['accessPresets']['readInspected'] }>
	inspectWorkspace: FileNativePersistence['inspectWorkspace']
	classifyResourcePath: FileNativePersistence['classifyResourcePath']
	collection(kind: string): Readonly<{ read: (id: string) => ReturnType<ReturnType<FileNativePersistence['collection']>['read']>; list: (options?: Readonly<{ includeDeleted?: boolean }>) => ReturnType<ReturnType<FileNativePersistence['collection']>['list']> }>
}>

function readerOf(engine: FileNativePersistence): ChangeSetReader {
	return Object.freeze({
		workspace: Object.freeze({ read: engine.workspace.read.bind(engine.workspace), readInspected: engine.workspace.readInspected.bind(engine.workspace) }),
		accessPresets: Object.freeze({ readRevision: engine.accessPresets.readRevision.bind(engine.accessPresets), readInspected: engine.accessPresets.readInspected.bind(engine.accessPresets) }),
		inspectWorkspace: engine.inspectWorkspace.bind(engine),
		classifyResourcePath: engine.classifyResourcePath.bind(engine),
		collection: (kind: string) => {
			const collection = engine.collection(kind)
			return Object.freeze({ read: (id: string) => collection.read(id), list: (options?: Readonly<{ includeDeleted?: boolean }>) => collection.list(options) })
		},
	})
}

export type WriteRequest<T> = Readonly<{
	/** 這次預計寫到的分類（D130），用來提早拒絕；最後照實際寫到的資源判斷權限和記錄作者。 */
	categories: readonly string[]
	/** 在變更集的 worktree 用儲存引擎寫入。丟出錯誤時整個寫入不算：worktree 還原、不 commit、不記寫入者。 */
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
	/** 採用目標分支的版本解決一個衝突（包括目標分支刪掉了那個資源），算一次寫入（23 §4 第 2 點〔推得：D133〕）。 */
	acceptTarget(idOrSlug: string, id: string, input: Readonly<{ path: unknown }>, actor: ProjectActor): Promise<ChangeSetView>
	/** 在變更集的 worktree 讀取（P0-17 的讀取工具）：唯讀的檢視。 */
	read<T>(idOrSlug: string, id: string, actor: ProjectActor, run: (reader: ChangeSetReader) => Promise<T>): Promise<T>
	abandon(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView>
	sync(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView>
	/**
	 * 在已經持有變更集的鎖（{@link withChangeSetLock}）和寫入閘門、檢查過狀態和權限時同步（P0-13 的 merge 步驟 2）。
	 * 也會先照 Git 補齊資料庫（寫入序號不會落後 ref）。
	 */
	syncHeld(projectId: string, id: string, actor: AuditActor): Promise<ChangeSetView>
	retarget(idOrSlug: string, id: string, input: Readonly<{ targetBranch: unknown }>, actor: ProjectActor): Promise<ChangeSetView>
	conflicts(idOrSlug: string, id: string, actor: ProjectActor): Promise<readonly ConflictVersions[]>
	/** 遠端的備份分歧時，由建立者或有 `changeset.merge` 的人決定用本機的內容重新備份（明確覆蓋遠端的備份，23 §3 第 7 點）。 */
	rebackup(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView>
	listBackups(idOrSlug: string, actor: ProjectActor): Promise<readonly RemoteBackup[]>
	restoreBackup(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView>
	/** 每次 fetch 之後（`fetcher.ts` 的 `onFetched`）：重建找不到 Git 資料的變更集、同步目標分支前進的、推還沒推的備份、重試刪不掉的備份。 */
	afterFetch(projectId: string): Promise<void>
	/** 重新 clone 之後（`fetcher.ts` 的 `onRecloned`，23 §6）：從遠端備份重建開啟中的變更集。 */
	afterReclone(projectId: string): Promise<void>
	/** 刪除專案時（`lifecycle.ts` 的 `deleteRemoteBackups`）：停止備份，盡量刪掉遠端的備份，回傳刪不掉的 ref。 */
	deleteRemoteBackups(projectId: string): Promise<Readonly<{ remaining: readonly string[] }>>
	/** 認證恢復之後推還沒推的備份。 */
	flushBackups(projectId: string): Promise<void>
	/**
	 * 持有變更集的鎖執行（P0-13：merge 期間寫入一律等待，D182）。鎖裡可以 fetch（`fetchNow`）：fetch 之後的同步遇到被持有
	 * 的變更集會跳過（不等），下一次 fetch 再同步，所以不會互相等待；鎖裡要同步就用 {@link syncHeld}。
	 */
	withChangeSetLock<T>(projectId: string, id: string, run: () => Promise<T>): Promise<T>
	/** 等進行中的備份結束，停掉計時器。 */
	close(): Promise<void>
}>

type Actor = Readonly<{ identity: TrailerIdentity; permissions: readonly string[]; audit: AuditActor }>
type FetchedBackup = Readonly<{ id: string; commit: string; metadata: BackupMetadata | undefined; parents: readonly string[] }>

const iso = (value: number | null): string | null => value === null ? null : new Date(value).toISOString()

/** 標題（D128）：一行，去掉前後空白，1–200 個字元。 */
export function normalizeTitle(raw: unknown): string {
	const title = typeof raw === 'string' ? raw.trim() : ''
	if (title === '' || title.length > TITLE_MAX_LENGTH || /\p{Cc}/u.test(title))
		throw new ChangeSetError('change_set.invalid_title', `The change set title is one line of 1–${TITLE_MAX_LENGTH} characters.`)
	return title
}

/** 目標分支的名稱；`HEAD` 不是分支，`specdesk/<UUID>` 是備份用的分支（D87），都不能當目標。 */
function normalizeTarget(raw: unknown): string {
	let name: string | null
	try { name = normalizeBranchName(raw) }
	catch (error) {
		if (error instanceof RepositoryError) throw new ChangeSetError('change_set.invalid_target', 'The target branch is not a valid branch name.')
		throw error
	}
	if (name === null) throw new ChangeSetError('change_set.invalid_target', 'Name the target branch.')
	if (name === 'HEAD' || name.startsWith('refs/')) throw new ChangeSetError('change_set.invalid_target', `${name} is not a branch name.`)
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
		backup: { backedUpAt: iso(record.backedUpAt), divergedAt: iso(record.backupDivergedAt) },
		contentLostAt: iso(record.contentLostAt),
		salvagedPath: record.salvagedPath,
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

	/** 沒有人持有、也沒有人在等時才執行；否則回傳 `{ skipped: true }`，不等（fetch 之後的同步不能卡在 merge 持有的鎖上）。 */
	async tryRun<T>(key: string, work: () => Promise<T>): Promise<Readonly<{ skipped: true }> | Readonly<{ skipped: false; value: T }>> {
		if (this.#chains.has(key)) return { skipped: true }
		return { skipped: false, value: await this.run(key, work) }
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
	const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')

	async function requireRepository(projectId: string): Promise<RepositoryRecord> {
		const record = await (await options.repositories()).repository(projectId)
		if (!record) throw new ProjectStateError({ code: 'project.not_configured', operation: 'changeset.manage', message: 'The project is not set up yet: its repository is not connected (G0).' })
		return record
	}

	async function requireProject(idOrSlug: string): Promise<ProjectView> {
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw notFound()
		return project
	}

	/** 狀態不開放時丟出 `ProjectStateError`。每次讀資料庫。 */
	async function assertState(projectId: string, operation: ProjectOperation): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) throw notFound()
		const refusal = projectRefusal(state, operation)
		if (refusal) throw new ProjectStateError(refusal)
	}

	async function stateAllows(projectId: string, operation: ProjectOperation): Promise<boolean> {
		const state = await (await options.projects()).projectState(projectId)
		return state !== undefined && !state.deleted && projectRefusal(state, operation) === undefined
	}

	/**
	 * 操作的人和他現在在這個專案的權限（每次讀資料庫；token 重新計算，22 §1.2）。不是成員（或 token 不屬於這個專案、
	 * 已經失效）時當成找不到專案，不能拿來探測。CLI 和系統不經過這裡（D193：CLI 不碰 worktree）。
	 */
	async function resolveActor(projectId: string, actor: ProjectActor): Promise<Actor> {
		if (actor.kind !== 'account') throw notFound()
		if (actor.via) {
			if (actor.via.projectId !== projectId || !options.tokens) throw notFound()
			const checked = await (await options.tokens()).recheck(actor.via.tokenId, projectId)
			if (!checked.ok) throw notFound()
			const via: Via = `${checked.identity.type}-token:${checked.identity.tokenId}`
			return { identity: { accountId: checked.identity.account.id, displayName: checked.identity.account.displayName, via }, permissions: checked.identity.permissions, audit: actor }
		}
		const membership = await (await options.projects()).membership(projectId, actor.accountId)
		if (!membership) throw notFound()
		const displayName = await (await options.changeSets()).accountDisplayName(actor.accountId) ?? actor.accountId
		return { identity: { accountId: actor.accountId, displayName, via: '' }, permissions: membership.permissions, audit: actor }
	}

	function requireAnyWrite(who: Actor, what: string): void {
		if (who.permissions.some(key => key.endsWith('.write'))) return
		throw new ProjectError('auth.scope_denied', `${what} needs a write permission (<category>.write) in this project (23 §3).`, { requiredKeys: CONTENT_CATEGORIES.map(category => `${category}.write`) })
	}

	function requireCategories(who: Actor, categories: readonly ContentCategory[]): void {
		const missing = categories.filter(category => !who.permissions.includes(`${category}.write`))
		if (missing.length > 0) throw new ProjectError('auth.scope_denied', `This write needs ${missing.map(category => `\`${category}.write\``).join(', ')} in this project.`, { requiredKeys: missing.map(category => `${category}.write`) })
	}

	const writeOperation = (categories: readonly ContentCategory[]): ProjectOperation => categories.every(category => category === 'config') ? 'config.write' : 'content.write'

	async function requireChangeSet(projectId: string, id: string, open = true): Promise<ChangeSetRecord> {
		const record = isUuidV7(id) ? await (await options.changeSets()).get(projectId, id) : undefined
		if (!record) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
		if (open && record.state !== 'open') throw new ChangeSetError('change_set.closed', `The change set is ${record.state}; only an open change set can change.`)
		return record
	}

	async function viewFor(record: ChangeSetRecord): Promise<ChangeSetView> {
		return viewOf(record, await (await options.changeSets()).conflicts(record.id))
	}

	/** 鎖住變更集、在寫入閘門裡重新檢查狀態再執行（`write-gate.ts`）。 */
	function guarded<T>(projectId: string, id: string, operation: ProjectOperation, work: () => Promise<T>): Promise<T> {
		return locks.run(id, () => options.writeGate.shared(projectId, async () => {
			await assertState(projectId, operation)
			return work()
		}))
	}

	// ---- worktree 和儲存引擎 ----

	/**
	 * 變更集 worktree 的儲存引擎（呼叫端持有變更集的鎖，而且在寫入閘門裡）。第一次用到時：worktree 不見了就照 ref 重建；
	 * 開引擎、先 `recover()`（D115、23 §5.5）；再照 Git 補齊崩潰留下的狀態（{@link reconcile}）。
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

	function unavailable(): ChangeSetError {
		return new ChangeSetError('change_set.unavailable', 'The change set\'s Git data is missing (for example after the data directory was lost); it is restored from its remote backup after the next fetch.')
	}

	/** worktree 在、而且是有效的 worktree；不然照 ref 重建。ref 也不見時丟出 `change_set.unavailable`。 */
	async function ensureWorktree(context: ProjectContext, projectId: string, id: string): Promise<void> {
		const worktree = worktreeOf(projectId, id)
		const clone = layoutOf(projectId).clone
		const kept = await options.gitLock.shared(projectId, () => local(async (session) => {
			if (existsSync(join(worktree, '.git')) && await resolveCommit(session, worktree, 'HEAD') !== undefined) return undefined
			const head = await resolveCommit(session, clone, changeSetRef(id))
			if (!head) throw unavailable()
			// worktree 目錄在、但已經不是有效的 worktree：搬開保留，不刪掉。
			const moved = existsSync(worktree) ? await moveAside(projectId, id) : undefined
			await addWorktree(session, clone, worktree, head)
			await removeStaleState(context, worktree)
			return moved
		}))
		if (kept) await (await options.changeSets()).recordWorktreeKept(projectId, id, kept.relative, 'the worktree was no longer a valid Git worktree')
	}

	async function prepare(context: ProjectContext, projectId: string, id: string): Promise<FileNativePersistence> {
		await ensureWorktree(context, projectId, id)
		const engine = context.openWorktreeEngine(worktreeOf(projectId, id))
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
	 * 把一個目錄搬到 `projects/<專案>/salvage/` 保留，不刪掉可能還有內容的目錄（23 §6）。回傳絕對路徑（只寫進伺服器的 log）
	 * 和專案資料目錄裡的相對路徑（資料庫、操作紀錄和介面用）。
	 */
	async function moveAside(projectId: string, id: string, label = '', source = worktreeOf(projectId, id)): Promise<Readonly<{ absolute: string; relative: string }>> {
		const root = layoutOf(projectId).root
		const directory = join(root, 'salvage')
		await mkdir(directory, { recursive: true })
		const absolute = join(directory, `${label}${id}-${Date.now()}`)
		await movePath(source, absolute)
		diagnostics.info(`specdesk: kept the worktree of change set ${id} at ${absolute}.`)
		return { absolute, relative: relative(root, absolute).split('\\').join('/') }
	}

	/** 寫入者現在在這個專案的權限（每次讀資料庫；token 重新計算）；已經不是成員或 token 失效時回傳 undefined。 */
	async function permissionsOfWriter(projectId: string, writer: Readonly<{ accountId: string; via: Via }>): Promise<readonly string[] | undefined> {
		const token = /^(?:agent|personal)-token:(.+)$/u.exec(writer.via)?.[1]
		if (token !== undefined) {
			if (!options.tokens) return undefined
			const checked = await (await options.tokens()).recheck(token, projectId)
			return checked.ok && checked.identity.account.id === writer.accountId ? checked.identity.permissions : undefined
		}
		return (await (await options.projects()).membership(projectId, writer.accountId))?.permissions
	}

	/**
	 * 本機的資料比資料庫舊（例如資料目錄從比較舊的備份還原，資料庫是新的，23 §6〔推得〕）：不倒退。舊的 worktree 和 ref
	 * 搬到旁邊保留，變更集變成「暫時無法使用」，下一次 fetch 照遠端備份重建（找不到就照 D208 標明丟失）。
	 */
	async function setAsideStale(session: GitSession, projectId: string, id: string, localHead: string, dbHead: string): Promise<string | null> {
		const clone = layoutOf(projectId).clone
		const stamp = Date.now()
		await updateRefs(session, clone, [
			{ ref: `refs/specdesk/stale/${id}/${stamp}`, commit: localHead },
			{ ref: changeSetRef(id), commit: null, expected: localHead },
			...(await resolveCommit(session, clone, baseRef(id)) ? [{ ref: baseRef(id), commit: null }] : []),
		])
		await removeWorktree(session, clone, worktreeOf(projectId, id)).catch(() => {})
		const moved = existsSync(worktreeOf(projectId, id)) ? await moveAside(projectId, id, 'stale-') : undefined
		diagnostics.warn(`specdesk: the local Git data of change set ${id} (${localHead}) is older than the database (${dbHead}); it was kept aside and the change set is rebuilt from its remote backup.`)
		return moved?.relative ?? null
	}

	/**
	 * 照 Git 補齊崩潰留下的狀態（呼叫端持有變更集的鎖，引擎已經 `recover()`）：
	 * 0. 本機的 ref 比資料庫記的 head 舊（資料庫的 head 在本機找不到，或 ref 是它的祖先）：本機的資料過時，不倒退
	 *    （{@link setAsideStale}），丟出 `change_set.unavailable`；
	 * 1. worktree 的 HEAD 是變更集 ref 的後代：寫入已經 commit、ref 還沒移動，把 ref 移過去；
	 * 2. HEAD 和 ref 不同（其他情況）：同步已經移動 ref、worktree 還沒換，照 ref 重設 worktree；
	 * 3. worktree 有還沒 commit 的變更（引擎寫完就崩潰）：照進行中的寫入找出寫入者，照實際改到的資源推出分類、用他現在的
	 *    權限重新檢查，通過才補 commit（23 §5.5）；沒有權限、或不知道是誰寫的，就丟掉、記進操作紀錄；
	 * 4. ref 或 base 和資料庫不同：照 Git 改正資料庫（只會往前），補上資料庫還沒記到的衝突，寫入序號加一（D182）。
	 */
	async function reconcile(projectId: string, id: string, engine: FileNativePersistence): Promise<void> {
		const store = await options.changeSets()
		const record = await requireChangeSet(projectId, id, false)
		const repository = await requireRepository(projectId)
		const workspacePath = repository.workspacePath
		const worktree = worktreeOf(projectId, id)
		const clone = layoutOf(projectId).clone
		const outcome = await options.gitLock.shared(projectId, () => local(async (session) => {
			let head = await resolveCommit(session, clone, changeSetRef(id))
			if (!head) throw unavailable()
			if (head !== record.headCommit) {
				const known = await resolveCommit(session, clone, record.headCommit) !== undefined
				if (!known || await isAncestor(session, clone, head, record.headCommit))
					return { stale: true as const, keptAt: await setAsideStale(session, projectId, id, head, record.headCommit), localHead: head }
			}
			const status = await worktreeStatus(session, worktree, workspacePath)
			if (status.head !== undefined && status.head !== head) {
				if (await isAncestor(session, clone, head, status.head)) {
					await updateRefs(session, clone, [{ ref: changeSetRef(id), commit: status.head, expected: head }])
					head = status.head
				}
				else {
					await engine.withLock(() => resetWorktree(session, worktree, head!))
				}
			}
			let discarded: Readonly<{ reason: string; paths: readonly string[] }> | undefined
			if (status.dirty && status.head === head) {
				const paths = await dirtyPaths(session, worktree, workspacePath)
				const writer = record.pendingWriter
				const kinds = paths.map(path => conflictEntry(engine, workspacePath, path, { oursRef: '', oursCommit: '', theirsCommit: '' }).kind)
				const categories = [...new Set(kinds.map(kind => categoryOfResource(kind)))]
				const permissions = writer ? await permissionsOfWriter(projectId, writer) : undefined
				const allowed = writer !== null && permissions !== undefined && categories.every(category => category !== undefined && permissions.includes(`${category}.write`))
				if (!allowed) {
					await engine.withLock(() => discardWorktreeChanges(session, worktree, workspacePath))
					discarded = { reason: writer === null ? 'unknown_writer' : 'permission', paths: paths.map(path => path.slice(workspacePath.length + 1)) }
				}
				else {
					await store.recordAuthors(id, { accountId: writer.accountId, via: writer.via, displayName: writer.displayName }, categories as ContentCategory[], true)
					const committed = await commitWorkspace(session, worktree, workspacePath, `specdesk: recover an interrupted write to change set ${id}`)
					if (committed) {
						await updateRefs(session, clone, [{ ref: changeSetRef(id), commit: committed, expected: head }])
						head = committed
					}
				}
			}
			const base = await resolveCommit(session, clone, baseRef(id)) ?? record.baseCommit
			if (head === record.headCommit && base === record.baseCommit) return { discarded }
			// 資料庫還沒記到的同步：用保留的 ref 重算衝突。
			const pending: Omit<ChangeSetConflict, 'detectedAt'>[] = []
			let syncCount = record.syncCount
			const conflictRefs = await listRefs(session, clone, `${CONFLICT_REF_PREFIX}${id}/`)
			const numbers = [...new Set(conflictRefs.map(item => Number(/\/(\d+)\/ours$/u.exec(item.ref)?.[1] ?? Number.NaN)).filter(n => Number.isInteger(n) && n > record.syncCount))].sort((a, b) => a - b)
			for (const n of numbers) {
				const ours = conflictRefs.find(item => item.ref === conflictRef(id, n, 'ours'))?.commit
				const preBase = conflictRefs.find(item => item.ref === conflictRef(id, n, 'base'))?.commit
				if (!ours || !preBase) continue
				const mine = new Set(await changedPaths(session, clone, preBase, ours, workspacePath))
				const theirs = await changedPaths(session, clone, preBase, base, workspacePath)
				for (const path of theirs.filter(item => mine.has(item))) pending.push(conflictEntry(engine, workspacePath, path, { oursRef: conflictRef(id, n, 'ours'), oursCommit: ours, theirsCommit: base }))
				syncCount = n
			}
			return { discarded, fixed: { head, base, syncCount, conflicts: pending } }
		}))
		if ('stale' in outcome && outcome.stale === true) {
			await store.note(projectId, id, 'change_set.local_stale', { localHead: outcome.localHead ?? null, databaseHead: record.headCommit, keptAt: outcome.keptAt ?? null })
			throw unavailable()
		}
		if (outcome.discarded) await store.recordDiscarded(projectId, id, { reason: outcome.discarded.reason, paths: [...outcome.discarded.paths] })
		if (outcome.fixed) {
			await store.recordRecovered(projectId, id, { expectedHead: record.headCommit, headCommit: outcome.fixed.head, baseCommit: outcome.fixed.base, syncCount: outcome.fixed.syncCount, conflicts: outcome.fixed.conflicts, reason: 'git and the database disagreed after an interruption' })
			scheduleBackup(projectId, id)
		}
		else if (!outcome.discarded && record.pendingWriter) {
			// 寫入在引擎寫到任何東西之前就中斷：只清掉進行中的紀錄和那次新記下的作者。
			await store.endPendingWrite(id, true)
		}
	}

	/** 衝突的資源（以檔案為單位，D176）：儲存引擎認得的資源用它的種類和 key，其他檔案用 `file` 和路徑。 */
	function conflictEntry(engine: Pick<FileNativePersistence, 'classifyResourcePath'>, workspacePath: string, repoPath: string, sides: Readonly<{ oursRef: string; oursCommit: string; theirsCommit: string }>): Omit<ChangeSetConflict, 'detectedAt'> {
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
		const clone = layoutOf(project.id).clone
		const { paths, available } = record.state !== 'open'
			? { paths: [] as string[], available: true }
			: await local(async (session) => {
				if (await resolveCommit(session, clone, changeSetRef(record.id)) === undefined) return { paths: [] as string[], available: false }
				const changed = await changedPaths(session, clone, record.baseCommit, record.headCommit, repository.workspacePath).catch(() => [] as string[])
				return { paths: changed.map(path => path.slice(repository.workspacePath.length + 1)), available: true }
			}).catch(() => ({ paths: [] as string[], available: false }))
		return Object.freeze({ ...await viewFor(record), authors: authorsView(await store.authors(record.id)), changedPaths: paths, available })
	}

	/**
	 * 唯讀地讀變更集的內容。專案開放寫入時，在寫入閘門裡準備（照 Git 補齊）快取的引擎；封存或認證失效時不補齊（那會
	 * 寫入），另外開一個暫時的引擎只讀。交出去的都是唯讀的檢視。
	 */
	async function read<T>(idOrSlug: string, id: string, actor: ProjectActor, run: (reader: ChangeSetReader) => Promise<T>): Promise<T> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		await assertState(project.id, 'changeset.read')
		await requireChangeSet(project.id, id)
		if (await stateAllows(project.id, 'changeset.manage')) {
			const engine = await locks.run(id, () => options.writeGate.shared(project.id, async () => {
				if (!await stateAllows(project.id, 'changeset.manage')) return undefined
				return engineFor(project.id, id)
			}))
			if (engine) return run(readerOf(engine))
		}
		const worktree = worktreeOf(project.id, id)
		if (!existsSync(join(worktree, '.git'))) throw unavailable()
		const context = await options.registry().open(project.id)
		const engine = context.openWorktreeEngine(worktree)
		try { return await run(readerOf(engine)) }
		finally { await engine.close() }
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

	/** 目標分支在最近一次 fetch 時的 commit；`refs/remotes/origin/HEAD` 這種 symbolic ref 不是分支。 */
	async function targetCommit(session: GitSession, projectId: string, target: string): Promise<string> {
		const ref = `refs/remotes/origin/${target}`
		const clone = layoutOf(projectId).clone
		const commit = await isSymbolicRef(session, clone, ref) ? undefined : await resolveCommit(session, clone, ref)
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
		await resolveActor(project.id, actor)
		const title = normalizeTitle(rawTitle)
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

	/** 實際寫到的資源推出的分類；對不到分類的資源丟出 `change_set.unknown_resource`。 */
	function categoriesOfChanges(changes: readonly CommittedResourceChange[]): readonly ContentCategory[] {
		const categories = new Set<ContentCategory>()
		for (const change of changes) {
			const category = categoryOfResource(change.kind)
			if (!category) throw new ChangeSetError('change_set.unknown_resource', `The write changed a ${change.kind} resource, which belongs to no content category this version knows, so it is refused.`)
			categories.add(category)
		}
		return [...categories]
	}

	/**
	 * 寫入要動 worktree 之前確認它還是這個變更集的有效 worktree、ref 和資料庫一致（呼叫端持有變更集的鎖、寫入閘門和 git
	 * 鎖）。clone 在排隊的這段時間被換掉（重新 clone）時丟掉引擎、丟出 `change_set.unavailable`，不寫到舊的 worktree
	 * （之後會被當成要保留的內容）；ref 和資料庫不一致時先照 Git 補齊。回傳最新的紀錄。
	 */
	async function assertWritable(projectId: string, id: string, engine: FileNativePersistence): Promise<ChangeSetRecord> {
		const record = await requireChangeSet(projectId, id)
		const clone = layoutOf(projectId).clone
		const { head, ref } = await local(async session => ({ head: await resolveCommit(session, worktreeOf(projectId, id), 'HEAD'), ref: await resolveCommit(session, clone, changeSetRef(id)) }))
		if (head === undefined || ref === undefined || head !== ref) {
			await closeEngine(projectId, id)
			throw unavailable()
		}
		if (ref === record.headCommit) return record
		await reconcile(projectId, id, engine)
		return requireChangeSet(projectId, id)
	}

	/**
	 * 一次寫入失敗：worktree 和 ref 回到寫入之前的 head，刪掉那次新記下的作者、清掉進行中的紀錄，所以回報失敗的寫入之後不會
	 * 變成內容。還原本身失敗時丟掉快取的引擎，下一次開啟時照 Git 補齊。
	 */
	async function rollbackWrite(projectId: string, id: string, engine: FileNativePersistence, previous: string, committed: string | undefined): Promise<void> {
		const clone = layoutOf(projectId).clone
		const workspacePath = (await requireRepository(projectId)).workspacePath
		try {
			await local(async (session) => {
				if (committed !== undefined && await resolveCommit(session, clone, changeSetRef(id)) === committed)
					await updateRefs(session, clone, [{ ref: changeSetRef(id), commit: previous, expected: committed }])
				await engine.withLock(async () => {
					await resetWorktree(session, worktreeOf(projectId, id), previous)
					await discardWorktreeChanges(session, worktreeOf(projectId, id), workspacePath)
				})
			})
			await (await options.changeSets()).endPendingWrite(id, true)
		}
		catch (error) {
			diagnostics.warn(`specdesk: could not roll back a failed write to change set ${id}; it is reconciled from Git next time: ${error instanceof Error ? error.message : String(error)}`)
			await closeEngine(projectId, id)
		}
	}

	/**
	 * 把 worktree 的變更 commit 起來、記成一次寫入（呼叫端持有變更集的鎖、寫入閘門和 git 鎖）。commit、條件式的 `update-ref`
	 * 和資料庫的寫入序號是一個單位：任何一步失敗都照 {@link rollbackWrite} 還原，回報失敗的寫入不會之後才變成內容。
	 * 沒有改到任何東西時回傳 undefined。
	 */
	async function commitWrite(projectId: string, id: string, engine: FileNativePersistence, record: ChangeSetRecord, input: Readonly<{ categories: readonly ContentCategory[]; resolved: (changes: readonly CommittedResourceChange[]) => Promise<readonly string[]>; changes: readonly CommittedResourceChange[]; actor: AuditActor; acceptedTarget?: boolean }>): Promise<ChangeSetRecord | undefined> {
		const repository = await requireRepository(projectId)
		const clone = layoutOf(projectId).clone
		let committed: string | undefined
		try {
			committed = await local(session => commitWorkspace(session, worktreeOf(projectId, id), repository.workspacePath, `specdesk: write to change set ${id} (sequence ${record.writeSequence + 1})`))
			if (committed) await local(session => updateRefs(session, clone, [{ ref: changeSetRef(id), commit: committed!, expected: record.headCommit }]))
			await options.afterWriteCommit?.(id)
			const resolved = await input.resolved(input.changes)
			if (committed === undefined && resolved.length === 0) return undefined
			return await (await options.changeSets()).recordWrite(projectId, id, { headCommit: committed ?? record.headCommit, resolved, categories: input.categories, ...(input.acceptedTarget ? { acceptedTarget: true } : {}) }, input.actor)
		}
		catch (error) {
			await rollbackWrite(projectId, id, engine, record.headCommit, committed)
			throw error
		}
	}

	async function write<T>(idOrSlug: string, id: string, actor: ProjectActor, request: WriteRequest<T>): Promise<WriteOutcome<T>> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		const declared = normalizeCategories(request.categories)
		return guarded(project.id, id, writeOperation(declared), async () => {
			const who = await resolveActor(project.id, actor)
			requireCategories(who, declared)
			await requireChangeSet(project.id, id)
			const engine = await engineFor(project.id, id)
			const store = await options.changeSets()
			return options.gitLock.shared(project.id, async () => {
				const record = await assertWritable(project.id, id, engine)
				const declaredInserted = await store.recordAuthors(id, who.identity, declared, true)
				const changes: CommittedResourceChange[] = []
				const stop = engine.onCanonicalCommit(committed => changes.push(...committed))
				let result: T
				let derived: readonly ContentCategory[]
				try {
					result = await request.run(engine)
					stop()
					// 照實際寫到的資源判斷權限和狀態（22 §1.1、29 §8）。
					derived = categoriesOfChanges(changes)
					requireCategories(who, derived)
					if (derived.length > 0) await assertState(project.id, writeOperation(derived))
				}
				catch (error) {
					stop()
					await rollbackWrite(project.id, id, engine, record.headCommit, undefined)
					throw error
				}
				if (changes.length === 0) {
					await store.endPendingWrite(id, true)
					return { result, written: false, changeSet: await viewFor(record) }
				}
				await store.recordAuthors(id, who.identity, derived, true)
				await store.removeAuthors(id, who.identity, declaredInserted.filter(category => !derived.includes(category as ContentCategory)))
				const updated = await commitWrite(project.id, id, engine, record, {
					categories: derived,
					changes,
					actor: who.audit,
					resolved: async touched => (await store.conflicts(id)).filter(conflict => touched.some(change => change.kind === conflict.kind && change.key === conflict.key)).map(conflict => conflict.path),
				})
				if (!updated) {
					await store.endPendingWrite(id, true)
					return { result, written: false, changeSet: await viewFor(record) }
				}
				scheduleBackup(project.id, id)
				return { result, written: true, changeSet: await viewFor(updated) }
			})
		})
	}

	async function acceptTarget(idOrSlug: string, id: string, input: Readonly<{ path: unknown }>, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		const path = typeof input.path === 'string' ? input.path : ''
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			await requireChangeSet(project.id, id)
			const store = await options.changeSets()
			const conflict = (await store.conflicts(id)).find(item => item.path === path)
			if (!conflict) throw new ChangeSetError('change_set.no_conflict', `${JSON.stringify(path)} is not a conflicted resource of this change set.`)
			// 引擎認得的資源要有那個分類的撰寫權限；不屬於任何資源的檔案（`file`）不知道分類，有任何撰寫權限就能採用目標的版本，
			// 作者記成不知道分類（`*`，算作每個分類的作者）。
			const category = categoryOfResource(conflict.kind)
			if (category) {
				requireCategories(who, [category])
				await assertState(project.id, writeOperation([category]))
			}
			else {
				requireAnyWrite(who, 'Accepting the target version of this file')
				await assertState(project.id, 'content.write')
			}
			const authored = category ?? UNKNOWN_CATEGORY
			const engine = await engineFor(project.id, id)
			const repository = await requireRepository(project.id)
			return options.gitLock.shared(project.id, async () => {
				const record = await assertWritable(project.id, id, engine)
				await store.recordAuthors(id, who.identity, [authored], true)
				try {
					// 衝突的資源在 worktree 裡本來就是目標分支的版本；不是時（理論上不會）換成 base 的版本。
					await engine.withLock(() => local(session => takeFileFrom(session, worktreeOf(project.id, id), record.baseCommit, `${repository.workspacePath}/${path}`)))
				}
				catch (error) {
					await rollbackWrite(project.id, id, engine, record.headCommit, undefined)
					throw error
				}
				const updated = await commitWrite(project.id, id, engine, record, { categories: category ? [category] : [], changes: [], actor: who.audit, resolved: async () => [path], acceptedTarget: true })
				scheduleBackup(project.id, id)
				return viewFor(updated!)
			})
		})
	}

	// ---- 放棄 ----

	/** 刪掉變更集在本機的 Git 資料：worktree、ref、儲存引擎的狀態目錄。備份鏈的 ref 留給刪除遠端備份用。 */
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
			const refs = [changeSetRef(id), baseRef(id), fetchedBackupRef(id), ...(await listRefs(session, clone, `${CONFLICT_REF_PREFIX}${id}/`)).map(item => item.ref)]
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
		await enqueueBackupWork(project.id, id, () => deleteBackup(project.id, id)).catch(() => false)
		return viewFor(await requireChangeSet(project.id, record.id, false))
	}

	// ---- 同步和改目標 ----

	/**
	 * 把變更集 replay 到目標分支目前的 commit（D176）。呼叫端持有變更集的鎖、在寫入閘門裡檢查過狀態。目標沒有前進時
	 * 什麼都不做（不開引擎）。worktree 有沒有 commit 的變更時先補 commit，不在 reset 時丟掉。
	 */
	async function syncLocked(projectId: string, id: string, actor: AuditActor, syncOptions: Readonly<{ prepare?: boolean }> = {}): Promise<ChangeSetRecord> {
		const current = await requireChangeSet(projectId, id)
		const onto = await local(session => targetCommit(session, projectId, current.targetBranch))
		// 目標沒有前進：不開引擎（P0-13 的 merge 例外，它要先照 Git 補齊資料庫）。
		if (onto === current.baseCommit && syncOptions.prepare !== true) return current
		const engine = await engineFor(projectId, id)
		let record = await requireChangeSet(projectId, id)
		if (onto === record.baseCommit) return record
		const repository = await requireRepository(projectId)
		const workspacePath = repository.workspacePath
		const worktree = worktreeOf(projectId, id)
		const dirty = await local(async session => (await worktreeStatus(session, worktree, workspacePath)).dirty)
		if (dirty) {
			await reconcile(projectId, id, engine)
			record = await requireChangeSet(projectId, id)
		}
		const clone = layoutOf(projectId).clone
		let refsMoved = false
		try {
			return await syncRefsAndRecord()
		}
		catch (error) {
			// ref 已經移動、資料庫還沒記到（例如資料庫暫時失敗）：丟掉快取的引擎，下一次開啟時照 Git 補齊，不讓之後的寫入卡住。
			if (refsMoved) await closeEngine(projectId, id)
			throw error
		}

		async function syncRefsAndRecord(): Promise<ChangeSetRecord> {
		const outcome = await options.gitLock.shared(projectId, () => local(async (session) => {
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
			refsMoved = true
			await options.afterSyncRefs?.(id)
			await engine.withLock(() => resetWorktree(session, worktree, head))
			return {
				head,
				conflicts: conflicted.map(path => conflictEntry(engine, workspacePath, path, { oursRef: conflictRef(id, n, 'ours'), oursCommit: record.headCommit, theirsCommit: onto })),
			}
		}))
		const updated = await (await options.changeSets()).recordSync(projectId, id, { baseCommit: onto, headCommit: outcome.head, conflicts: outcome.conflicts, consumedSync: outcome.conflicts.length > 0 }, actor)
		scheduleBackup(projectId, id)
		return updated
		}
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

	async function syncHeld(projectId: string, id: string, actor: AuditActor): Promise<ChangeSetView> {
		return viewFor(await syncLocked(projectId, id, actor, { prepare: true }))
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
	async function remoteOf(projectId: string): Promise<Readonly<{ record: RepositoryRecord; target: RemoteTarget; material: GitCredentialMaterial; stamp: ConnectionStamp | undefined; kind: BackupRefKind }>> {
		const repositories = await options.repositories()
		const stamp = await repositories.connectionStamp(projectId)
		const record = await requireRepository(projectId)
		const remote = parseStoredRemote(record, remoteContext)
		const material = await repositories.credentialMaterial(projectId, record)
		return { record, target: { url: remote.gitUrl, local: remote.local }, material, stamp, kind: record.backupRefKind ?? 'ref' }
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

	async function metadataOf(record: ChangeSetRecord, conflicts: readonly ChangeSetConflict[]): Promise<BackupMetadata> {
		const authors = await (await options.changeSets()).authors(record.id)
		return {
			changeSetId: record.id,
			targetBranch: record.targetBranch,
			baseCommit: record.baseCommit,
			createdBy: record.createdBy,
			title: record.title,
			authors: authors.map(author => ({ accountId: author.accountId, displayName: author.displayName, via: author.via })),
			conflicts: conflicts.map(conflict => ({ path: conflict.path, oursCommit: conflict.oursCommit })),
		}
	}

	/** 用專案的認證開 git session；本機的 git 失敗（例如輸出太大）變成 `change_set.git_failed`，不是沒有型別的錯誤。 */
	async function remoteSession<T>(material: GitCredentialMaterial, work: (session: GitSession) => Promise<T>): Promise<T> {
		try {
			return await withGitSession(material, work, await gitOptions())
		}
		catch (error) {
			if (error instanceof ChangeSetGitError) {
				diagnostics.warn(`specdesk: a change set git operation failed (${error.failure}): ${error.detail}`)
				throw new ChangeSetError('change_set.git_failed', `${error.message} Try again later.`)
			}
			throw error
		}
	}

	/** 備份 commit 的內容：樹是 head，parent 是 head、還沒解的衝突的我方版本和上一個備份（呼叫端持有 git 鎖）。 */
	async function buildBackupCommit(session: GitSession, projectId: string, record: ChangeSetRecord, rows: readonly ChangeSetConflict[], message: string): Promise<string | undefined> {
		const clone = layoutOf(projectId).clone
		if (await resolveCommit(session, clone, changeSetRef(record.id)) !== record.headCommit) return undefined
		const ours = rows.map(row => row.oursCommit)
		for (const commit of ours) if (await resolveCommit(session, clone, commit) === undefined) return undefined
		const previous = await resolveCommit(session, clone, backupChainRef(record.id))
		const commit = await createBackupCommit(session, clone, { head: record.headCommit, ours, ...(previous ? { previous } : {}), message })
		// 推之前先移動本機的備份鏈：推了但崩潰時，下一個備份照樣是它的後代。
		await updateRefs(session, clone, [{ ref: backupChainRef(record.id), commit, ...(previous ? { expected: previous } : {}) }])
		return commit
	}

	/**
	 * 推一次備份（D87）；內容和上一次一樣時不推。備份 commit 帶上一個備份當 parent，不強制推：遠端的備份不是它的祖先時
	 * 拒絕、不覆蓋，停止備份並標出來，等建立者或有 `changeset.merge` 的人決定（23 §3 第 7 點、{@link rebackup}）。推之前記下
	 * 正要推的 commit，推完記下推出去的 commit（備份的來源）。
	 */
	async function flushBackup(projectId: string, id: string): Promise<void> {
		if (closed || closing.has(projectId)) return
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted || state.credentialsFailed) return
		const repository = await (await options.repositories()).repository(projectId)
		if (!repository?.changeSetBackups || !repository.backupRefKind) return
		const store = await options.changeSets()
		const record = await store.get(projectId, id)
		if (!record || record.state !== 'open' || record.backupDivergedAt !== null) return
		const rows = await store.conflicts(id)
		const message = formatBackupMessage(await metadataOf(record, rows))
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
		const clone = layoutOf(projectId).clone
		const remoteRef = remoteBackupRef(remote.kind, id)
		const result = await options.gitLock.shared(projectId, () => remoteSession(remote.material, async (session) => {
			const commit = await buildBackupCommit(session, projectId, record, rows, message)
			if (!commit) return { skipped: true as const }
			await store.setPendingBackup(id, commit)
			const pushed = await pushRef(session, clone, remote.target, commit, remoteRef)
			if (pushed.ok || !pushed.diverged) return { ...pushed, commit }
			const listed = await listRemoteRefsUnder(session, clone, remote.target, remoteRef)
			return { ...pushed, commit, remoteCommit: listed.ok ? listed.refs.find(item => item.ref === remoteRef)?.commit ?? null : null }
		}))
		if ('skipped' in result) return
		if (!result.ok) {
			if (result.diverged) {
				diagnostics.warn(`specdesk: the remote backup of change set ${id} is not an ancestor of the new backup, so it was not overwritten and backups stop until someone decides: ${result.detail}`)
				await store.markBackupDiverged(projectId, id, 'remoteCommit' in result ? result.remoteCommit ?? null : null, 'diverged')
				return
			}
			const credentials = await onRemoteFailure(projectId, result.failure, remote.stamp, result.detail, `backing up change set ${id}`)
			if (!credentials) scheduleBackup(projectId, id, backupRetryMs)
			return
		}
		await store.setBackup(id, digest, result.commit)
	}

	/**
	 * 遠端的備份分歧（或重建時是外來的）時，由建立者或有 `changeset.merge` 的人決定用本機的內容重新備份（23 §3 第 7 點）：
	 * 明確覆蓋遠端的備份，但只在遠端還是看到的那一個時（`--force-with-lease`）。
	 */
	async function rebackup(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			const record = await requireChangeSet(project.id, id)
			if (record.createdBy.accountId !== who.identity.accountId && !who.permissions.includes('changeset.merge'))
				throw new ProjectError('auth.scope_denied', 'Only the change set\'s creator or someone with `changeset.merge` decides to back it up again over the remote backup (23 §3).', { requiredKeys: ['changeset.merge'] })
			if (record.backupDivergedAt === null) throw new ChangeSetError('change_set.backup_not_diverged', 'The remote backup of this change set has not diverged; it is backed up as usual.')
			await engineFor(project.id, id)
			const current = await requireChangeSet(project.id, id)
			const store = await options.changeSets()
			const rows = await store.conflicts(id)
			const message = formatBackupMessage(await metadataOf(current, rows))
			const remote = await remoteOf(project.id)
			const clone = layoutOf(project.id).clone
			const remoteRef = remoteBackupRef(remote.kind, id)
			const result = await options.gitLock.shared(project.id, () => remoteSession(remote.material, async (session) => {
				const listed = await listRemoteRefsUnder(session, clone, remote.target, remoteRef)
				if (!listed.ok) return { ...listed, diverged: false }
				const observed = listed.refs.find(item => item.ref === remoteRef)?.commit ?? null
				const commit = await buildBackupCommit(session, project.id, current, rows, message)
				if (!commit) throw unavailable()
				await store.setPendingBackup(id, commit)
				const pushed = await overwriteRemoteRef(session, clone, remote.target, commit, remoteRef, observed)
				return pushed.ok ? { ok: true as const, commit, observed } : pushed
			}))
			if (!result.ok) {
				const credentials = await onRemoteFailure(project.id, result.failure, remote.stamp, result.detail, `backing up change set ${id} again`)
				throw remoteError(result, credentials)
			}
			return viewFor(await store.recordBackupOverwritten(project.id, id, { digest: backupDigest(current.headCommit, message), commit: result.commit, replaced: result.observed }, who.audit))
		})
	}

	/**
	 * 刪掉遠端的備份（放棄或 merge 之後，D87）：看遠端實際有沒有（不只看資料庫記的，崩潰在記下之前也刪得到）；只刪自己
	 * 推的那一個（是本機備份鏈的祖先，`--force-with-lease`）。成功或遠端本來就沒有時清掉紀錄和本機的備份鏈。
	 */
	async function deleteBackup(projectId: string, id: string): Promise<boolean> {
		const store = await options.changeSets()
		let remote
		try { remote = await remoteOf(projectId) }
		catch (error) {
			if (error instanceof RepositoryError || error instanceof ProjectStateError) return false
			throw error
		}
		const clone = layoutOf(projectId).clone
		const remoteRef = remoteBackupRef(remote.kind, id)
		const result = await options.gitLock.shared(projectId, () => remoteSession(remote.material, async (session) => {
			const listed = await listRemoteRefsUnder(session, clone, remote.target, remoteRef)
			if (!listed.ok) return listed
			const current = listed.refs.find(item => item.ref === remoteRef)?.commit
			if (current) {
				const chain = await resolveCommit(session, clone, backupChainRef(id))
				if (chain && current !== chain && !await isAncestor(session, clone, current, chain))
					return { ok: false as const, failure: 'rejected' as const, detail: 'the remote backup is not one this server pushed', diverged: true }
				const deleted = await deleteRemoteRef(session, clone, remote.target, remoteRef, current)
				if (!deleted.ok) return deleted
			}
			await deleteRef(session, clone, backupChainRef(id))
			return { ok: true as const }
		})).catch((error: unknown) => {
			diagnostics.warn(`specdesk: deleting the backup of change set ${id} failed: ${error instanceof Error ? error.message : String(error)}`)
			return { ok: false as const, failure: 'local' as const, detail: '', diverged: false }
		})
		if (!result.ok) {
			if (!('diverged' in result && result.diverged)) await onRemoteFailure(projectId, result.failure, remote.stamp, result.detail, `deleting the backup of change set ${id}`)
			else diagnostics.warn(`specdesk: the remote backup of change set ${id} changed since this server pushed it, so it was not deleted.`)
			return false
		}
		await store.setBackup(id, null)
		return true
	}

	async function flushBackups(projectId: string): Promise<void> {
		const store = await options.changeSets()
		const records = await store.list(projectId)
		const chains = await options.gitLock.shared(projectId, () => local(session => listRefs(session, layoutOf(projectId).clone, 'refs/specdesk/backups/'))).catch(() => [])
		for (const record of records) {
			if (record.state === 'open') scheduleBackup(projectId, record.id, 0)
			else if (record.backupDigest !== null || chains.some(item => item.ref === backupChainRef(record.id)))
				void enqueueBackupWork(projectId, record.id, () => deleteBackup(projectId, record.id)).catch(() => {})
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
			let deleted = false
			try { deleted = await deleteBackup(projectId, record.id) }
			catch (error) { diagnostics.warn(`specdesk: could not delete the backup of change set ${record.id}: ${error instanceof Error ? error.message : String(error)}`) }
			if (!deleted) remaining.push(remoteBackupRef(kind, record.id))
		}
		return { remaining }
	}

	// ---- 還原 ----

	/**
	 * 從遠端 fetch 備份、讀出 trailer。列不出遠端的 ref、或 fetch 因為連線或認證失敗時丟出錯誤（讀不到備份，不當成沒有
	 * 備份）。每個 ref 各自處理：一個壞掉的備份（例如訊息太大、trailer 不完整）只讓它自己變成 `invalid`，不擋住其他的。
	 * `only` 給了時只 fetch 這些 ID。fetch 下來的暫時 ref 用完就刪掉。
	 */
	async function fetchBackups(projectId: string, only?: readonly string[]): Promise<readonly FetchedBackup[]> {
		const remote = await remoteOf(projectId)
		const prefix = remote.kind === 'ref' ? changeSetRef('') : remoteBackupRef('branch', '')
		const clone = layoutOf(projectId).clone
		const outcome = await options.gitLock.shared(projectId, () => remoteSession(remote.material, async (session) => {
			const listed = await listRemoteRefsUnder(session, clone, remote.target, prefix)
			if (!listed.ok) return listed
			const entries = listed.refs.map(item => ({ id: item.ref.slice(prefix.length), ref: item.ref, commit: item.commit })).filter(item => isUuidV7(item.id) && (only === undefined || only.includes(item.id)))
			const results: FetchedBackup[] = []
			try {
				for (const entry of entries) {
					const fetched = await fetchRefs(session, clone, remote.target, [`+${entry.ref}:${fetchedBackupRef(entry.id)}`])
					if (!fetched.ok) {
						// 連線、認證這類的失敗代表讀不到任何備份；其他的只算這個 ref 壞掉。
						if (fetched.failure === 'network' || (CREDENTIAL_FAILURES as readonly string[]).includes(fetched.failure)) return fetched
						results.push({ id: entry.id, commit: entry.commit, metadata: undefined, parents: [] })
						continue
					}
					try {
						const commit = await resolveCommit(session, clone, fetchedBackupRef(entry.id))
						if (!commit) {
							results.push({ id: entry.id, commit: entry.commit, metadata: undefined, parents: [] })
							continue
						}
						const size = await objectSize(session, clone, commit)
						if (size === undefined || size > BACKUP_COMMIT_MAX_BYTES) {
							results.push({ id: entry.id, commit, metadata: undefined, parents: [] })
							continue
						}
						const metadata = parseBackupMessage(await commitMessage(session, clone, commit))
						const parents = await commitParents(session, clone, commit)
						const valid = metadata !== undefined && metadata.changeSetId === entry.id && isCommitId(metadata.baseCommit) && await isAncestor(session, clone, metadata.baseCommit, commit)
						results.push({ id: entry.id, commit, metadata: valid ? metadata : undefined, parents })
					}
					catch (error) {
						if (!(error instanceof ChangeSetGitError)) throw error
						diagnostics.warn(`specdesk: the remote backup ${entry.ref} of project ${projectId} cannot be read (${error.failure}): ${error.detail}`)
						results.push({ id: entry.id, commit: entry.commit, metadata: undefined, parents: [] })
					}
				}
			}
			finally {
				const fetchedRefs = await listRefs(session, clone, FETCHED_BACKUP_REF_PREFIX).catch(() => [])
				if (fetchedRefs.length > 0) await updateRefs(session, clone, fetchedRefs.map(item => ({ ref: item.ref, commit: null }))).catch(() => {})
			}
			return { ok: true as const, results }
		}))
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
				conflicts: backup.metadata?.conflicts.map(conflict => conflict.path) ?? [],
			}))
		}
		return views
	}

	/**
	 * 從備份 commit 組出變更集在這裡的 Git 資料（呼叫端持有 git 鎖）：只 replay Workspace 資料夾內、相對 base 的差異
	 * （23 §3 第 7 點〔推得：D70〕；即使目標分支沒有前進也一樣），其他路徑列在 `ignoredPaths`；還沒解的衝突照 trailer
	 * 重建衝突的 ref，只採用真的是備份 commit 的 parent 的我方版本，其他的列在 `droppedConflicts`。移動 head、base、
	 * 備份鏈和衝突的 ref，建 worktree。
	 */
	async function materializeBackup(session: GitSession, context: ProjectContext, projectId: string, id: string, backup: FetchedBackup & { metadata: BackupMetadata }, base: string): Promise<Readonly<{ head: string; conflicts: readonly Omit<ChangeSetConflict, 'detectedAt'>[]; syncCount: number; ignoredPaths: readonly string[]; droppedConflicts: readonly string[] }>> {
		const repository = await requireRepository(projectId)
		const workspacePath = repository.workspacePath
		const clone = layoutOf(projectId).clone
		const worktree = worktreeOf(projectId, id)
		const workspace = await changedPaths(session, clone, base, backup.commit, workspacePath)
		const all = await changedPaths(session, clone, base, backup.commit, undefined)
		const ignoredPaths = all.filter(path => !workspace.includes(path))
		const head = await replayOnto(session, clone, { onto: base, head: backup.commit, apply: workspace, message: `specdesk: restore change set ${id} from its backup ${backup.commit}` })
		const oursCommits = [...new Set(backup.metadata.conflicts.map(conflict => conflict.oursCommit))]
		const numbered = new Map<string, number>()
		for (const commit of oursCommits) if (backup.parents.includes(commit)) numbered.set(commit, numbered.size + 1)
		const droppedConflicts = backup.metadata.conflicts.filter(conflict => !numbered.has(conflict.oursCommit)).map(conflict => conflict.path)
		await updateRefs(session, clone, [
			{ ref: changeSetRef(id), commit: head },
			{ ref: baseRef(id), commit: base },
			{ ref: backupChainRef(id), commit: backup.commit },
			...[...numbered].flatMap(([commit, n]) => [{ ref: conflictRef(id, n, 'ours'), commit }, { ref: conflictRef(id, n, 'base'), commit: base }]),
		])
		await addWorktree(session, clone, worktree, head)
		await removeStaleState(context, worktree)
		const classifier = context.openWorktreeEngine(worktree)
		try {
			const conflicts = backup.metadata.conflicts.filter(conflict => numbered.has(conflict.oursCommit)).map(conflict => conflictEntry(classifier, workspacePath, `${workspacePath}/${conflict.path}`, { oursRef: conflictRef(id, numbered.get(conflict.oursCommit)!, 'ours'), oursCommit: conflict.oursCommit, theirsCommit: base }))
			return { head, conflicts, syncCount: numbered.size, ignoredPaths, droppedConflicts }
		}
		finally {
			await classifier.close()
		}
	}

	async function restoreBackup(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		requireAnyWrite(await resolveActor(project.id, actor), 'Restoring a change set backup')
		if (!isUuidV7(id)) throw new ChangeSetError('change_set.backup_not_found', `No change set backup ${JSON.stringify(id)} on the remote.`)
		await assertState(project.id, 'changeset.manage')
		const backup = (await fetchBackups(project.id, [id]))[0]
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
			// 備份裡的建立者不是這個專案的成員時，還原的人當建立者（23 §3 第 7 點〔推得：D184〕）。
			const creatorFallback = await (await options.projects()).membership(project.id, metadata.createdBy.accountId) === undefined
			const createdBy = creatorFallback ? who.identity : metadata.createdBy
			const context = await options.registry().open(project.id)
			const worktree = worktreeOf(project.id, id)
			const remote = await remoteOf(project.id)
			const built = await options.gitLock.shared(project.id, () => remoteSession(remote.material, async (session) => {
				await targetCommit(session, project.id, target)
				// fetch 下來的暫時 ref 已經刪了：再 fetch 一次這個 ID，確定備份和它的 parent 都在 clone 裡。
				const fetched = await fetchRefs(session, layoutOf(project.id).clone, remote.target, [`+${remoteBackupRef(remote.kind, id)}:${fetchedBackupRef(id)}`])
				if (!fetched.ok) throw remoteError(fetched, false)
				if (existsSync(worktree)) await moveAside(project.id, id)
				try {
					return await materializeBackup(session, context, project.id, id, { ...backup, metadata }, metadata.baseCommit)
				}
				finally {
					await deleteRef(session, layoutOf(project.id).clone, fetchedBackupRef(id)).catch(() => {})
				}
			}))
			let record: ChangeSetRecord
			try {
				// 還原的變更集一律是草稿、沒有任何核准（D184）：新的資料庫紀錄，寫入序號從 0 開始。
				record = await store.create({
					id,
					projectId: project.id,
					title: sanitizeTitle(metadata.title),
					targetBranch: target,
					baseCommit: metadata.baseCommit,
					headCommit: built.head,
					createdBy,
					restored: { authors: metadata.authors, conflicts: built.conflicts, syncCount: built.syncCount, ignoredPaths: built.ignoredPaths, droppedConflicts: built.droppedConflicts, creatorFallback, backupCommit: backup.commit },
				}, who.audit)
			}
			catch (error) {
				await removeGitData(project.id, id).catch(() => {})
				throw error
			}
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
	 * 保留下來的舊 worktree 的內容併進重建的變更集（23 §6〔推得：D87〕）：以它**自己的 base**（資料庫記的 base）算出 Workspace
	 * 的差異，再 replay 到重建的 head 上，不把整個 Workspace 蓋到不同的 base 上。不帶符號連結和引擎的暫存檔。回傳新的 head；
	 * 沒有差異時回傳 undefined。
	 */
	async function importSalvage(session: GitSession, projectId: string, id: string, salvaged: string, workspacePath: string, salvageBase: string, onto: string): Promise<string | undefined> {
		const source = join(salvaged, ...workspacePath.split('/'))
		if (!existsSync(source)) return undefined
		const clone = layoutOf(projectId).clone
		const staging = await mkdtemp(join(session.directory, 'salvage-'))
		try {
			await cp(source, join(staging, ...workspacePath.split('/')), { recursive: true, filter: path => !lstatSync(path).isSymbolicLink() && !ENGINE_TEMPORARY_FILE.test(basename(path)) })
			const kept = await commitDirectoryOnto(session, clone, { base: salvageBase, directory: staging, workspacePath, message: `specdesk: the kept worktree of change set ${id}` })
			const paths = await changedPaths(session, clone, salvageBase, kept, workspacePath)
			if (paths.length === 0) return undefined
			const head = await replayOnto(session, clone, { onto, head: kept, apply: paths, message: `specdesk: salvage the kept worktree of change set ${id}` })
			return (await changedPaths(session, clone, onto, head, workspacePath)).length === 0 ? undefined : head
		}
		finally {
			await rm(staging, { recursive: true, force: true, maxRetries: 3 })
		}
	}

	/**
	 * 重建一個在 clone 裡找不到 Git 資料的開啟中變更集（呼叫端持有變更集的鎖；`backups` 是讀得到的遠端備份）：
	 * - 舊的 worktree 目錄還在（clone 壞掉的情況）：搬到 `salvage/` 保留；
	 * - 遠端有這個服務推出去的備份（`backup_commit` 或 `backup_pending_commit`）：照備份重建（只採用 Workspace 的變更、衝突照樣
	 *   存在）；備份的 head 不是資料庫記的 head、資料庫的 head 又找不到時，最後的寫入沒推上去，標成內容丟失（D208）；
	 * - 遠端的備份不是這個服務推的（外來的）：不採用，停止備份、標出來等人決定（23 §3 第 7 點），內容照沒有備份處理；
	 * - 沒有備份：有舊 worktree 時以資料庫記的 base 為基礎，併進它的內容；否則內容回到目標分支的版本，標成內容丟失（D208）；
	 * - 舊 worktree 的 Workspace 以它自己的 base 算出的差異和重建的不同時，replay 進來（23 §6）。
	 * 一律回到草稿、寫入序號加一（D184）。鎖住之後重新讀，已經放棄或 merge 的不重建。
	 */
	async function rebuildOne(context: ProjectContext, projectId: string, id: string, backups: readonly FetchedBackup[]): Promise<void> {
		const store = await options.changeSets()
		const record = await store.get(projectId, id)
		if (!record || record.state !== 'open') return
		const repository = await requireRepository(projectId)
		const workspacePath = repository.workspacePath
		const clone = layoutOf(projectId).clone
		const worktree = worktreeOf(projectId, id)
		await closeEngine(projectId, id)
		const found = backups.find(item => item.id === id)
		if (found && !found.metadata) {
			diagnostics.warn(`specdesk: the remote backup of change set ${id} cannot be read or has malformed trailers; the change set stays unavailable until it is fixed or abandoned.`)
			return
		}
		const ours = found !== undefined && (found.commit === record.backupCommit || found.commit === record.backupPendingCommit)
		const backup = ours ? found : undefined
		const foreign = found !== undefined && !ours ? found.commit : null
		const remote = backup ? await remoteOf(projectId) : undefined
		const rebuilt = await options.gitLock.shared(projectId, () => remoteSession(remote?.material ?? { kind: 'none' }, async (session) => {
			if (await resolveCommit(session, clone, changeSetRef(id))) return undefined
			const known = async (commit: string | undefined) => commit !== undefined && isCommitId(commit) && await resolveCommit(session, clone, commit) !== undefined
			const target = await targetCommit(session, projectId, record.targetBranch).catch(() => undefined)
			const moved = existsSync(worktree) ? await moveAside(projectId, id) : null
			let result: { base: string; head: string; source: 'backup' | 'salvage' | 'none'; lostReason: string | null; conflicts: readonly Omit<ChangeSetConflict, 'detectedAt'>[]; syncCount: number; ignoredPaths: readonly string[]; droppedConflicts: readonly string[] }
			if (backup?.metadata && remote) {
				// fetch 下來的暫時 ref 已經刪了：再 fetch 一次，確定備份和它的 parent 都在 clone 裡。
				const fetched = await fetchRefs(session, clone, remote.target, [`+${remoteBackupRef(remote.kind, id)}:${fetchedBackupRef(id)}`])
				if (!fetched.ok) throw remoteError(fetched, false)
				const base = await known(backup.metadata.baseCommit) ? backup.metadata.baseCommit : await known(record.baseCommit) ? record.baseCommit : target
				if (!base) throw new ChangeSetError('change_set.target_missing', `The target branch ${record.targetBranch} of change set ${id} no longer exists.`)
				let built
				try { built = await materializeBackup(session, context, projectId, id, { ...backup, metadata: backup.metadata }, base) }
				finally { await deleteRef(session, clone, fetchedBackupRef(id)).catch(() => {}) }
				// 備份的 head（第一個 parent）不是資料庫記的 head，而資料庫的 head 已經找不到：最後的寫入沒推上去（D208）。
				const partial = backup.parents[0] !== record.headCommit && !await known(record.headCommit)
				result = { base, head: built.head, source: 'backup', lostReason: partial ? 'stale_backup' : null, conflicts: built.conflicts, syncCount: built.syncCount, ignoredPaths: built.ignoredPaths, droppedConflicts: built.droppedConflicts }
			}
			else {
				const salvageable = moved !== null && existsSync(join(moved.absolute, ...workspacePath.split('/'))) && await known(record.baseCommit)
				const base = salvageable ? record.baseCommit : target
				if (!base) throw new ChangeSetError('change_set.target_missing', `The target branch ${record.targetBranch} of change set ${id} no longer exists.`)
				await updateRefs(session, clone, [{ ref: changeSetRef(id), commit: base }, { ref: baseRef(id), commit: base }])
				await addWorktree(session, clone, worktree, base)
				await removeStaleState(context, worktree)
				result = { base, head: base, source: salvageable ? 'salvage' : 'none', lostReason: salvageable ? null : foreign ? 'foreign_backup' : 'no_backup', conflicts: [], syncCount: 0, ignoredPaths: [], droppedConflicts: [] }
			}
			let salvaged = false
			if (moved !== null && result.source !== 'none' && await known(record.baseCommit)) {
				const head = await importSalvage(session, projectId, id, moved.absolute, workspacePath, record.baseCommit, result.head)
				if (head) {
					await updateRefs(session, clone, [{ ref: changeSetRef(id), commit: head, expected: result.head }])
					await resetWorktree(session, worktree, head)
					result = { ...result, head, lostReason: result.lostReason === 'stale_backup' ? null : result.lostReason }
					salvaged = true
				}
			}
			return { ...result, salvagedPath: moved?.relative ?? null, salvaged }
		}))
		if (!rebuilt) return
		await store.recordRebuilt(projectId, id, {
			baseCommit: rebuilt.base,
			headCommit: rebuilt.head,
			source: rebuilt.source,
			contentLost: rebuilt.lostReason !== null,
			lostReason: rebuilt.lostReason,
			conflicts: rebuilt.conflicts,
			syncCount: rebuilt.syncCount,
			ignoredPaths: rebuilt.ignoredPaths,
			droppedConflicts: rebuilt.droppedConflicts,
			salvagedPath: rebuilt.salvagedPath,
			salvaged: rebuilt.salvaged,
			backupCommit: backup ? backup.commit : null,
			foreignBackup: foreign,
		})
		if (rebuilt.lostReason !== null) diagnostics.warn(`specdesk: change set ${id} of project ${projectId} was rebuilt with content lost (${rebuilt.lostReason}, D208).`)
		scheduleBackup(projectId, id)
	}

	/**
	 * 重建在 clone 裡找不到 Git 資料的開啟中變更集（重新 clone 之後，以及之後每次 fetch，23 §6）。只讀需要的備份；讀不到時
	 * 什麼都不做：變更集維持「暫時無法使用」，下次再試，不把它們當成沒有備份（23 §3 第 7 點〔推得：D87〕）。被其他人持有的
	 * 變更集跳過，下一次再重建。
	 */
	async function rebuildMissing(projectId: string): Promise<void> {
		if (!await stateAllows(projectId, 'changeset.manage')) return
		const store = await options.changeSets()
		const open = await store.list(projectId, ['open'])
		if (open.length === 0) return
		const clone = layoutOf(projectId).clone
		const missing = await options.gitLock.shared(projectId, () => local(async (session) => {
			const result: ChangeSetRecord[] = []
			for (const record of open) if (await resolveCommit(session, clone, changeSetRef(record.id)) === undefined) result.push(record)
			return result
		}))
		if (missing.length === 0) return
		let backups: readonly FetchedBackup[] = []
		try {
			const repository = await requireRepository(projectId)
			if (repository.backupRefKind) backups = await fetchBackups(projectId, missing.map(record => record.id))
		}
		catch (error) {
			diagnostics.warn(`specdesk: could not read the change set backups of project ${projectId}; ${missing.length} change set(s) stay unavailable and are retried after the next fetch: ${error instanceof Error ? error.message : String(error)}`)
			return
		}
		const context = await options.registry().open(projectId)
		for (const record of missing) {
			try {
				await locks.tryRun(record.id, () => rebuildOne(context, projectId, record.id, backups))
			}
			catch (error) {
				diagnostics.warn(`specdesk: could not rebuild change set ${record.id} of project ${projectId}: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
	}

	// ---- fetch 之後 ----

	/** 鎖住變更集（被其他人持有時跳過，不等）、在寫入閘門裡重新檢查狀態再執行。 */
	function guardedOrSkip(projectId: string, id: string, work: () => Promise<void>): Promise<unknown> {
		return locks.tryRun(id, () => options.writeGate.shared(projectId, async () => {
			if (!await stateAllows(projectId, 'changeset.manage')) return
			await work()
		}))
	}

	/**
	 * fetch 之後：先讓 ref 和資料庫不一致的變更集照 Git 補齊（開引擎；備份才不會停住），再重建找不到 Git 資料的、同步目標分支
	 * 前進的、推還沒推的備份、重試刪不掉的備份。被其他人持有鎖的變更集（例如 P0-13 的 merge 在鎖裡 fetch）跳過，下一次
	 * fetch 再處理，所以鎖裡 fetch 不會互相等待。
	 */
	async function afterFetch(projectId: string): Promise<void> {
		if (!await stateAllows(projectId, 'changeset.manage')) return
		const store = await options.changeSets()
		const clone = layoutOf(projectId).clone
		const open = await store.list(projectId, ['open'])
		const drifted = await options.gitLock.shared(projectId, () => local(async (session) => {
			const result: string[] = []
			for (const record of open) {
				const ref = await resolveCommit(session, clone, changeSetRef(record.id))
				if (ref !== undefined && ref !== record.headCommit) result.push(record.id)
			}
			return result
		})).catch(() => [] as string[])
		for (const id of drifted) {
			await guardedOrSkip(projectId, id, async () => { await engineFor(projectId, id) }).catch((error: unknown) => {
				if (!(error instanceof ChangeSetError && error.code === 'change_set.unavailable'))
					diagnostics.warn(`specdesk: reconciling change set ${id} of project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`)
			})
		}
		await rebuildMissing(projectId)
		const records = await store.list(projectId)
		for (const record of records.filter(item => item.state === 'open')) {
			try {
				await guardedOrSkip(projectId, record.id, async () => {
					if ((await store.get(projectId, record.id))?.state !== 'open') return
					await syncLocked(projectId, record.id, { kind: 'system' })
				})
			}
			catch (error) {
				// 目標分支被刪掉、變更集暫時無法使用這類情況只記 log，下一次 fetch 再試；其他變更集照常同步。
				if (!(error instanceof ChangeSetError && (error.code === 'change_set.target_missing' || error.code === 'change_set.unavailable')))
					diagnostics.warn(`specdesk: syncing change set ${record.id} of project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
		await flushBackups(projectId)
		await sweepOrphans(projectId, records)
	}

	/**
	 * 資料庫裡沒有開啟中的變更集、卻還在的 Git 資料（崩潰在建立 ref 或 worktree 之後、寫進資料庫之前；或資料庫從比較舊的
	 * 備份還原）：worktree 和 `refs/specdesk/change-sets/<id>` 搬到旁邊保留，不直接刪掉（23 §6〔推得〕），記進操作紀錄。
	 * 已經放棄或 merge 的變更集照常清掉。備份鏈的 ref 留給刪除遠端備份用。
	 */
	async function sweepOrphans(projectId: string, records: readonly ChangeSetRecord[]): Promise<void> {
		const open = new Set(records.filter(record => record.state === 'open').map(record => record.id))
		const closedIds = new Set(records.filter(record => record.state !== 'open').map(record => record.id))
		const entries = await readdir(layoutOf(projectId).worktrees).catch(() => [] as string[])
		const refs = await options.gitLock.shared(projectId, () => local(session => listRefs(session, layoutOf(projectId).clone, CHANGE_SET_REF_PREFIX))).catch(() => [])
		const candidates = new Set([...entries, ...refs.map(item => item.ref.slice(CHANGE_SET_REF_PREFIX.length))])
		for (const entry of candidates) {
			if (open.has(entry) || !isUuidV7(entry)) continue
			await locks.tryRun(entry, async () => {
				const record = await (await options.changeSets()).get(projectId, entry)
				if (record?.state === 'open') return
				if (record || closedIds.has(entry)) {
					await removeGitData(projectId, entry).catch((error: unknown) => diagnostics.warn(`specdesk: could not remove the leftover Git data of ${entry}: ${error instanceof Error ? error.message : String(error)}`))
					return
				}
				await keepOrphan(projectId, entry).catch((error: unknown) => diagnostics.warn(`specdesk: could not keep the leftover Git data of ${entry} aside: ${error instanceof Error ? error.message : String(error)}`))
			})
		}
	}

	/** 資料庫沒有的變更集：ref 改名到 `refs/specdesk/orphans/<id>/<時間>`，worktree 搬到 `salvage/`，記進操作紀錄。 */
	async function keepOrphan(projectId: string, id: string): Promise<void> {
		const clone = layoutOf(projectId).clone
		const kept = await options.gitLock.shared(projectId, () => local(async (session) => {
			const head = await resolveCommit(session, clone, changeSetRef(id))
			const stamp = Date.now()
			if (head) await updateRefs(session, clone, [{ ref: `refs/specdesk/orphans/${id}/${stamp}`, commit: head }, { ref: changeSetRef(id), commit: null, expected: head }])
			const moved = existsSync(worktreeOf(projectId, id)) ? await moveAside(projectId, id, 'orphan-') : undefined
			await session.run([...WRITE_CONFIG, 'worktree', 'prune'], { cwd: clone })
			return { head: head ?? null, ref: head ? `refs/specdesk/orphans/${id}/${stamp}` : null, keptAt: moved?.relative ?? null }
		}))
		await (await options.changeSets()).note(projectId, id, 'change_set.worktree_kept', { reason: 'not in the database', head: kept.head, keptRef: kept.ref, keptAt: kept.keptAt })
	}


	return Object.freeze({
		extension,
		list,
		get,
		open,
		rename,
		markReady,
		write,
		acceptTarget,
		read,
		abandon,
		sync,
		syncHeld,
		retarget,
		conflicts,
		rebackup,
		listBackups,
		restoreBackup,
		afterFetch,
		afterReclone: rebuildMissing,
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
