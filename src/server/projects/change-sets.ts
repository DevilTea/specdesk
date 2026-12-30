import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, rename as movePath, rm } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'

import { generateUuidV7, isUuidV7 } from '../../domain/uuid-v7'
import { diagnostics } from '../../logging/diagnostics'
import { isAssetContentPath } from '../../persistence/assets'
import type { FileNativePersistence, CommittedResourceChange, StoredDocument } from '../../persistence/file-native'
import { PersistenceError } from '../../persistence/errors'
import { CHAPTERS_RESOURCE_KIND } from '../../platform/semantic/chapters'
import { relocateStorageState, resolveStorageStatePlacement, type StorageStatePlacement } from '../../persistence/state-directory'
import type { AuditActor } from '../../platform/accounts/audit'
import { ASSET_WRITE_SCOPE, categoryOfResource, isAssetResource } from '../../platform/change-sets/categories'
import { isPersistenceBusyError } from '../../persistence/busy'
import { ChangeSetError, UNKNOWN_CATEGORY, type ChangeSetAuthor, type ClosedCategories, type ChangeSetConflict, type ChangeSetKind, type ChangeSetRecord, type ChangeSetState, type ChangeSetStore, type ExternalCommit, type KeptGitData, type MergeWaitStop } from '../../platform/change-sets/store'
import type { HandoffSource } from '../../platform/handoff/pinned'
import { signBackupMessage, verifyBackupMessage, type ProjectSigner } from '../../platform/change-sets/signature'
import { formatBackupMessage, formatWriteMessage, LINE_BREAKING, parseBackupMessage, sanitizeName, type BackupMetadata, type TrailerIdentity, type Via, type WriteAuthor } from '../../platform/change-sets/trailers'
import { readWriteTrail } from '../../platform/change-sets/write-trail'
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
	commitTreeParentsMessage,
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
	fetchRemoteHeads,
	forgetWorktree,
	isAncestor,
	isCommitId,
	isSymbolicRef,
	isUnfinishedWorktree,
	listRefs,
	listRemoteRefsUnder,
	matchesHistory,
	objectSize,
	overwriteRemoteRef,
	pruneWorktrees,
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
} from '../../platform/git/change-sets'
import { expandConflictsToResources, findExternalCommits, identicalPaths, mergeBases, planResourceMerge, settledConflictPaths, withWholeAssets } from '../../platform/git/branch-merge'
import { matchesAnyBranchPattern } from '../../platform/workspace/branch-patterns'
import { buildDerivedIndex, MAX_ASSET_CONTENT_BYTES, type DerivedIndex, type WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { engineSnapshot, gitTreeSnapshot, hashWorktreeFiles, SnapshotReadError } from '../../platform/derived-index/snapshot'
import { gitTemporaryDirectory, withGitSession, type GitCredentialMaterial, type GitFailureClass, type GitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import type { GitFailure, RemoteTarget } from '../../platform/git/operations'
import { localPathState } from '../../platform/git/operations'
import { CONTENT_CATEGORIES, type ContentCategory } from '../../platform/projects/permissions'
import { ProjectError, type ProjectActor, type ProjectService, type ProjectView } from '../../platform/projects/service'
import { projectRefusal, ProjectStateError, type ProjectOperation } from '../../platform/projects/state'
import type { TokenService } from '../../platform/projects/tokens'
import { holdsConnectionStamp, normalizeBranchName, RepositoryError, type BackupRefKind, type ConnectionStamp, type ProjectRepositoryStore, type RepositoryRecord } from '../../platform/repositories/store'
import { createOverlapFinder, type ChangeSetOverlap } from './change-set-overlaps'
import type { ProjectContext, ProjectContextExtension } from './context'
import { CREDENTIAL_FAILURES, type FetchOutcome } from './fetcher'
import type { BackupSigner } from '../../platform/secret-key'
import type { ProjectGitLock } from './git-lock'
import { KeyedQueue } from './keyed-queue'
import { projectDataLayout } from './layout'
import { clearDiscarded, clearRebuildJournal, discardPath, readRebuildJournal, rebuildsInProgress, writeRebuildJournal, type RefUpdate } from './rebuild-journal'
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
 *   透過 token 做這三個動作時，token 還要有一個分類的撰寫權限（改標題和放棄也接受 `changeset.merge`，22 §1.2〔推得：D198〕）；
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
 * base 上，不把目標分支 merge 進來。雙方都改到同一個資源、內容不同就是衝突（D176、D221）：衝突的資源保留目標分支的版本
 * （之後以它為基礎重新撰寫，`expectedRevision`；或直接採用目標分支的版本，{@link ChangeSetService.acceptTarget}），同步
 * 前的 head 留在 `refs/specdesk/conflicts/<id>/<n>/ours`。新的 head、base 和衝突的 ref 用一次 `update-ref --stdin` 原子地
 * 更新，之後才換 worktree 的檔案、寫資料庫；崩潰時照 Git 補齊。worktree 有沒有 commit 的變更時先補 commit，不丟掉。
 * 還沒解決的衝突，目標分支後來和我方的版本一模一樣時自動解除（D547 (6)，`settledConflictPaths`）：不算寫入，核准保留。
 *
 * **改目標**（23 §3 第 6 點、D83、D182）：先在資料庫改目標、`target_generation` 加一（核准全部作廢），再照一般的同步
 * replay 到新的目標，有衝突照 §4 處理。
 *
 * **遠端備份**（D87、23 §3 第 7 點）：寫入、同步、改標題或目標之後延遲 {@link DEFAULT_BACKUP_DELAY_MS} 再推。備份 commit
 * 的樹和 head 相同，parent 是 head、還沒解的衝突的同步前 head（我方的版本），以及上一個備份 commit；訊息帶 trailer
 * （`trailers.ts`，衝突用 `Specdesk-Conflict` 列出）。**不強制推**：遠端的備份不是這次要推的 commit 的祖先時拒絕、不
 * 覆蓋，停止備份並標出來（`backup.divergedAt`、`backup.divergedCommit`、操作紀錄），由建立者或有 `changeset.merge` 的人用
 * {@link ChangeSetService.rebackup} 決定以本機的內容重新備份，只覆蓋標出分歧時看到的那個 commit，遠端又變了就重新標出
 * 分歧（D209）。備份 commit 的最後一個 trailer 是服務的 HMAC 簽章（`Specdesk-Signature`，D210，`signature.ts`）；遠端的備份
 * 驗得過簽章、是同一個變更集時算自己的（例如資料庫和資料目錄從比較舊的備份還原）：本機的資料搬到旁邊保留，改從那個比較
 * 新的備份重建。只是自己備份鏈的後代不算。推之前記下正要推的 commit 和寫入序號、推完記下推出去的 commit（「備份的來源」，重建時用來分辨
 * 外來的備份）；上一次正要推的還不確定有沒有推上去時先看遠端。推到 G0 定下的 ref 種類（`backupRefKind`）。開關是專案的
 * 營運設定（預設開啟）。推備份在寫入閘門裡，封存之後不推。push 因為認證失敗（`CREDENTIAL_FAILURES`，D119、D202）時，用
 * 和 fetch 一樣的條件寫入把專案標成認證失效；其他失敗只記 log，稍後重試。認證通過、但沒有寫入權限的拒絕（`push_denied`）不算
 * 認證失效（D227）：備份不是 merge，沒有要停止的操作，照樣重試，但間隔加倍到專案的 fetch 間隔為止，log 只在進入和離開這個狀態時
 * 各記一次（{@link backupDenied}）。放棄（和 P0-13 的 merge）之後刪掉遠端的備份
 * （`--force-with-lease`，只刪自己推的：資料庫記的、正要推的，或本機備份鏈的祖先），刪不掉的在之後每次 fetch 後重試；
 * 外來的備份不刪、不重試（D209）。
 *
 * **還原**（23 §3 第 7 點、§6，D184、D208）：只採用備份裡 Workspace 資料夾內、相對 base 的變更（其他路徑記進操作紀錄、
 * 不採用）；還沒解的衝突照 `Specdesk-Conflict` 重建。
 * - 重新 clone 之後（`afterReclone`，之後每次 fetch 也會重試）：資料庫還記得、在 clone 裡找不到 ref 的開啟中變更集，從遠端
 *   備份重建（只讀需要的；一個壞掉的備份 ref 只讓它自己無效）。**讀不到備份時不重建**，變更集維持「暫時無法使用」，下次
 *   fetch 再試；真的沒有備份時，內容回到目標分支的版本，標成內容丟失（D208；從來沒有寫入過的不標，D548）。是不是自己的備份先只看 ref 指到的 commit；
 *   外來的（包括 trailer 壞掉、太大的）不採用，停止備份等人決定，內容照沒有備份處理；簽章驗得過的算自己的（D210）。資料庫的
 *   寫入序號比採用的備份推出去時大（最後的寫入沒推上去）時標成內容丟失；只有沒有衝突的同步不算。原本的 worktree 還在時
 *   （clone 壞掉的情況）連同交易日誌搬到 `salvage/`，先復原日誌，再照它自己的 base 算出差異 replay 進重建的變更集（23 §6）；
 *   其中沒有 commit 的變更照 23 §5 第 5 點用進行中的寫入者當下的權限重新檢查，不通過就留在原地、記進操作紀錄。
 *   重建在變更集的鎖和寫入閘門裡進行，封存之後不重建；merge 結果不明的變更集等結果確定才重建（D541）。備份裡有資料庫不知道的
 *   寫入時，寫入者加進寫入紀錄（D541，{@link recordBackupAuthors}）。
 * - 資料目錄比資料庫舊（例如從比較舊的備份還原）：不倒退。本機的 ref 比資料庫記的 head 舊時，本機的資料搬到旁邊保留，
 *   改從遠端備份重建；資料庫沒有的變更集，worktree 和 ref 也搬到旁邊保留（23 §6〔推得〕）。
 * - 新的服務（資料庫也遺失，或在同一個 repo 建立新專案）：{@link ChangeSetService.listBackups} 列出遠端的備份（一次最多讀
 *   {@link LIST_BACKUPS_MAX} 個），由人選擇 {@link ChangeSetService.restoreBackup}。備份裡的建立者不是這個專案的成員時，還原的
 *   人當建立者。同一個 ID 在本機已經有 ref 或 worktree 時不蓋掉，搬到旁邊保留、記進操作紀錄。
 * 兩種都一律回到草稿、沒有任何核准（重建的寫入序號加一；新還原的是新的資料庫紀錄）。寫入者照 trailer，沒有分類資訊
 * （`*`），P0-12 把它算成變更集改到的每個分類的作者（23 §3 第 7 點〔推得：D184〕）。
 *
 * **鎖**：每個變更集一個鎖（寫入、同步、改目標、放棄、還原依序進行；P0-13 的 merge 用 {@link ChangeSetService.withChangeSetLock}
 * 持有它，D182，鎖裡用 {@link ChangeSetService.syncHeld} 同步；merge 已經 push、結果還沒確定的變更集在下一次 fetch 確定之前
 * 不接受任何改變，`change_set.merge_pending`）→ 專案的寫入閘門 → 專案的 git 鎖（`git-lock.ts`）。git 鎖不巢狀
 * 取得（寫者優先的讀寫鎖：中間排了重新 clone 的獨占鎖就會互相等待），已經持有時用 `reconcile(…, held)`。
 */

/** 寫入之後多久推遠端備份（D87：合併短時間內的多次寫入）。 */
export const DEFAULT_BACKUP_DELAY_MS = 10_000
/** 推備份失敗（不是認證失敗）之後多久重試。 */
export const DEFAULT_BACKUP_RETRY_MS = 60_000
/** 標題最長幾個字元。 */
export const TITLE_MAX_LENGTH = 200
/** 衝突檢視讀出的檔案最多幾個位元組。 */
const CONFLICT_FILE_MAX_BYTES = 1024 * 1024
// 錯誤訊息結尾的說法（D580）：可能已經改了時要拿掉前兩句，換成最後一句。
const CHANGED_NOTHING = ' The change set was not changed; try again.'
const MOVED_NOTHING = ' Nothing was moved or deleted.'
const READ_AGAIN = ' Read the change set again before you decide what to do next.'
/** 儲存引擎原子寫入留下的暫存檔（`file-native.ts`），搬回 salvage 時不帶。 */
const ENGINE_TEMPORARY_FILE = /\.specdesk-[0-9a-f-]{36}\.tmp$/u
/** 讀遠端備份的 commit 最多幾個位元組（訊息裡的 trailer 用不到更多；更大的當成壞掉的備份，不讀）。 */
const BACKUP_COMMIT_MAX_BYTES = 1024 * 1024
/**
 * 備份訊息（簽章之前）最多幾個位元組：commit 物件還有 tree、parents、作者這幾行和簽章那一行，留 16 KiB 的餘裕，簽好的 commit 一定
 * 讀得回來（{@link BACKUP_COMMIT_MAX_BYTES}）。改名紀錄讓訊息變大（D287）：超過時改名拒絕、備份不推（P1-23 review）。
 */
export const BACKUP_MESSAGE_MAX_BYTES = BACKUP_COMMIT_MAX_BYTES - 16 * 1024
/** 列出遠端備份時最多讀幾個（ID 新的優先）；更多的只列出 ID 和 commit（`skipped`），照 ID 還原時才讀。 */
export const LIST_BACKUPS_MAX = 100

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
	 * `changeset.merge` 的人用 {@link ChangeSetService.rebackup} 決定以本機的內容重新備份（23 §3 第 7 點）。`divergedCommit`
	 * 是那時遠端的備份 commit（重新備份只覆蓋它，D209；null 是遠端沒有這個 ref 或讀不到）。
	 */
	backup: Readonly<{ backedUpAt: string | null; divergedAt: string | null; divergedCommit: string | null }>
	/** 資料目錄遺失時沒有遠端備份、內容丟失（D208）：Workbench 明確標出，由人決定重寫或放棄。 */
	contentLostAt: string | null
	/**
	 * 內容整個回到目標分支的版本的時間（D208：資料目錄遺失、沒有可用的備份，保留的 worktree 也沒有採用任何差異）。`contentLostAt`
	 * 有值、這個是 null 時，是從比較舊的備份重建或丟了衝突，內容還在。合併變更集有這個值時不能 merge（`merge.content_lost`，23 §5.1）。
	 */
	contentResetAt: string | null
	/** 搬到旁邊保留的舊 worktree（專案資料目錄裡的相對路徑，例如 `salvage/<id>-<時間>`；不給絕對路徑）。 */
	salvagedPath: string | null
	/**
	 * merge 已經 push、結果還沒確定（P0-13，23 §5 第 5 點）：下一次 fetch 照遠端 Git 確定之前，變更集不接受改變
	 * （`change_set.merge_pending`）。
	 */
	mergePending: Readonly<{ commit: string; targetBranch: string; since: string }> | null
	/** merge 進目標分支的 squash commit（D86）。 */
	mergedCommit: string | null
	/** 目標分支上自稱是這個變更集的 merge、卻不是服務推的 commit（不採用，由人判斷；P0-13）。 */
	mergeClaimCommit: string | null
	/**
	 * 「算完後 merge」（D506）：誰按的。`waiting` 是伺服器還在等檢查算完；`changed` 是等的時候內容或目標換了，已經取消，要重新按；`stopped` 是沒有 merge 就停下來，
	 * `stopped` 欄位是原因。沒有人按過、已經取消或關閉時是 null。
	 */
	mergeWait: Readonly<{ state: 'waiting' | 'changed' | 'stopped'; by: Readonly<{ accountId: string; displayName: string }>; since: string; stopped: Readonly<{ code: string; diagnostics: MergeWaitStop['diagnostics']; at: string }> | null }> | null
	/** 一般的變更集，或分支合併的合併變更集（P0-14、23 §5.1）。 */
	kind: ChangeSetKind
	/** 合併變更集的來源分支和固定的來源 commit（23 §5.1〔推得：D182〕）；一般的變更集是 null。 */
	source: Readonly<{ branch: string; commit: string }> | null
	createdAt: string
	updatedAt: string
	readyAt: string | null
	restoredAt: string | null
	closedAt: string | null
}>

export type ChangeSetDetail = ChangeSetView & Readonly<{
	/** 寫入過的人（22 §4.1 的 `Author`）和寫過的分類（D178）；`*` 是從備份還原、不知道分類。 */
	authors: readonly Readonly<{ accountId: string; displayName: string; via: Via; categories: readonly string[] }>[]
	/**
	 * 相對於 base 改到的 Workspace 檔案（Workspace 裡的相對路徑）。已 merge 的是 base 到 merge commit，已放棄的是 base 到 head。
	 * 讀不到時（`changedPathsAvailable` 是 false）是空的，不代表沒有改到檔案。
	 */
	changedPaths: readonly string[]
	/** false：讀不到檔案清單（例如已放棄的變更集的 head 已經被清掉、Git 資料不見了或 git 失敗），`changedPaths` 是空的。 */
	changedPathsAvailable: boolean
	/** false：變更集在 clone 裡的 Git 資料不見了（例如讀不到遠端備份），暫時無法使用，下次 fetch 後重試還原。 */
	available: boolean
	/** 合併變更集建立時找到的外部 commit（D180）和它們改到的 Workspace 路徑（Workspace 裡的相對路徑）；一般的變更集是空的。 */
	externalCommits: readonly ExternalCommit[]
	/**
	 * 合併變更集的核准範圍（23 §5.1〔推得：D127、D180〕）：每個要核准的資源（Workspace 裡的相對路徑）和它的分類（對不到分類時是
	 * null）。包括改回目的分支版本、`changedPaths` 看不到的資源，審查人看得到自己核准的每一個資源。一般的變更集和已經關閉的是空的。
	 */
	reviewPaths: readonly Readonly<{ path: string; category: ContentCategory | null }>[]
	/** 提早提示（23 §4 第 3 點）：同一個目標分支上其他開啟中的變更集也改到的檔案；只是提示，不擋 merge（`change-set-overlaps.ts`）。 */
	overlaps: readonly ChangeSetOverlap[]
	/**
	 * 目標分支目前的 commit，照服務最近一次 fetch 或 merge 知道的（不為了讀取去 fetch）。已經關閉、目標分支不存在或讀不到時是 null。別的變更集剛 merge 時，
	 * 這個變更集要到下一次 fetch 才同步（23 §4 第 1 點），這段期間 `baseCommit` 還是舊的。
	 */
	targetCommit: string | null
	/** 目標分支已經不在 `baseCommit` 上：這個變更集的內容、差異和檢查都還沒算進目標分支後來的修改。只是提示，merge 照舊先同步（23 §5 第 2 點）。 */
	targetMoved: boolean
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
	/**
	 * `restorable`：可以還原；`open`、`closed`：這個專案已經有這個變更集（`closed` 是放棄或 merge 之後沒刪掉的備份）；
	 * `invalid`：trailer 不完整；`skipped`：超過一次列出的上限（{@link LIST_BACKUPS_MAX}），沒有讀內容，照 ID 還原時才讀。
	 */
	status: 'restorable' | 'open' | 'closed' | 'invalid' | 'skipped'
	title: string | null
	targetBranch: string | null
	baseCommit: string | null
	createdBy: TrailerIdentity | null
	authors: readonly TrailerIdentity[]
	conflicts: readonly string[]
	/** 合併變更集的來源分支和固定的來源 commit（備份的 trailer）；一般的變更集是 null。還原合併變更集要 `branch.merge`（23 §5.1）。 */
	source: Readonly<{ branch: string; commit: string }> | null
}>

/** {@link ChangeSetReader.snapshot} 交給 `run` 的來源：集合資源，加上 Asset 的 ID 和中繼資料（片段陣列的顯示，F-03）。 */
export type ChangeSetSnapshotSource = Pick<ChangeSetReader, 'collection'> & Readonly<{
	assets: Readonly<{ ids: () => Promise<readonly string[]>; read: FileNativePersistence['assets']['read'] }>
	/** 章的清單（`semantic/chapters.json`，D460）；檔案不存在或讀不懂時是 `undefined`（讀不懂的由 validate 報）。 */
	chapters: () => Promise<StoredDocument | undefined>
}>

/** 唯讀的檢視：讀取變更集的內容，不能寫入（`read`）。 */
export type ChangeSetReader = Readonly<{
	/** 讀的是哪一個來源的哪一個 commit。變更集的是開始讀之前資料庫記的 head：讀的途中又寫入時，讀到的內容可能比它新。 */
	origin: Readonly<{ projectId: string; source: HandoffSource; commit: string }>
	workspace: Readonly<{ read: FileNativePersistence['workspace']['read']; readInspected: FileNativePersistence['workspace']['readInspected'] }>
	/** Asset（20 §8）的唯讀檢視。 */
	assets: Readonly<{ read: FileNativePersistence['assets']['read']; readContent: FileNativePersistence['assets']['readContent']; list: FileNativePersistence['assets']['list'] }>
	inspectWorkspace: FileNativePersistence['inspectWorkspace']
	classifyResourcePath: FileNativePersistence['classifyResourcePath']
	collection(kind: string): Readonly<{ read: (id: string) => ReturnType<ReturnType<FileNativePersistence['collection']>['read']>; list: (options?: Readonly<{ includeDeleted?: boolean }>) => ReturnType<ReturnType<FileNativePersistence['collection']>['list']>; ids: () => ReturnType<ReturnType<FileNativePersistence['collection']>['ids']>; stamps: () => Promise<ReadonlyMap<string, string>> }>
	/**
	 * 在同一把共用鎖裡讀好幾個集合資源：交給 `run` 的 `collection()` 讀到的是同一個時間點的內容，並行的寫入（例如搬移內嵌節點）
	 * 不會讓兩次讀取看到不一樣的版本（P1-03 的大綱、搜尋、用 ID 找節點）。`run` 裡不能再用外面的 `collection()`。
	 */
	snapshot<T>(run: (source: ChangeSetSnapshotSource) => Promise<T>): Promise<T>
	/** 變更集內容的衍生索引（P1-04），在一把共用鎖裡讀完整個 Workspace。 */
	derivedIndex(config: WorkspaceIndexConfig): Promise<DerivedIndex>
	/**
	 * 變更集 head（資料庫在這一刻記的 commit，每次寫入都 commit）的衍生索引，從 Git 物件讀：和 Workbench 讀變更集同一條路（`spec-source.ts`），
	 * 只拿 git 鎖的共用，不拿變更集的鎖；同一個 tree 的索引是快取的，算在索引上的結果（例如覆蓋）也跟著重用（D425）。和 {@link snapshot} 是
	 * 兩次分開的讀取：中間有寫入時，讀到的可能是較新的 head。
	 */
	headIndex(config: WorkspaceIndexConfig): Promise<DerivedIndex>
	/**
	 * worktree 有還沒 commit 的東西時，worktree 內容的衍生索引；都 commit 了時是 undefined（這時 worktree 和 head 一樣）。會有還沒 commit 的東西：有人直接在 worktree 裡放檔案
	 * （寫入、merge 和重新開引擎時才清掉或收進來），或另一個寫入寫完檔案、還沒 commit 的那一刻。
	 */
	uncommittedIndex(config: WorkspaceIndexConfig): Promise<DerivedIndex | undefined>
}>

/** 引擎上的章清單（呼叫端持有鎖）：沒有登記、檔案不存在或讀不懂時是 `undefined`。 */
async function readChaptersUnlocked(engine: FileNativePersistence): Promise<StoredDocument | undefined> {
	if (!engine.hasDocument(CHAPTERS_RESOURCE_KIND)) return undefined
	try { return await engine.readDocumentUnlocked(CHAPTERS_RESOURCE_KIND) }
	catch (error) {
		if (error instanceof PersistenceError) return undefined
		throw error
	}
}

function readerOf(engine: FileNativePersistence, origin: ChangeSetReader['origin'], { headIndex, uncommitted }: Readonly<{ headIndex: ChangeSetReader['headIndex']; uncommitted: () => Promise<boolean> }>): ChangeSetReader {
	const derivedIndex = async (config: WorkspaceIndexConfig) => {
		// 在共用鎖裡讀語意檔案和 Asset 的中繼資料；Asset 內容的雜湊（可能很多）在鎖外面算，比對不上的再回到鎖裡確認一次
		// （中間有寫入替換了 Asset 時不誤報），寫入不必等雜湊算完（P1-04 review）。
		const index = await engine.withReadLock(async () => {
			await engine.assertWritableUnlocked()
			return buildDerivedIndex(engineSnapshot(engine), config, { deferAssetContent: true })
		})
		if (index.pendingAssetContent.length === 0) return index
		const matches = (digests: ReadonlyMap<string, Readonly<{ size: number; digest: string }>>, item: Readonly<{ file: string; size: number; digest: string }>) => digests.get(item.file)?.size === item.size && digests.get(item.file)?.digest === item.digest
		const outside = await hashWorktreeFiles(engine.root, index.pendingAssetContent.map(item => item.file), MAX_ASSET_CONTENT_BYTES)
		if (index.pendingAssetContent.every(item => matches(outside, item))) return index.withAssetContent(outside)
		return engine.withReadLock(async () => {
			await engine.assertWritableUnlocked()
			const fresh = await buildDerivedIndex(engineSnapshot(engine), config, { deferAssetContent: true })
			// 鎖外面算出來、和現在記下的一致的照用；其他的在鎖裡重算。
			const digests = new Map([...outside].filter(([file]) => fresh.pendingAssetContent.some(item => item.file === file && matches(outside, item))))
			const recheck = fresh.pendingAssetContent.filter(item => !digests.has(item.file)).map(item => item.file)
			for (const [file, value] of await engineSnapshot(engine).digests(recheck, MAX_ASSET_CONTENT_BYTES)) digests.set(file, value)
			return fresh.withAssetContent(digests)
		})
	}
	return Object.freeze({
		origin,
		workspace: Object.freeze({ read: engine.workspace.read.bind(engine.workspace), readInspected: engine.workspace.readInspected.bind(engine.workspace) }),
		assets: Object.freeze({ read: engine.assets.read.bind(engine.assets), readContent: engine.assets.readContent.bind(engine.assets), list: engine.assets.list.bind(engine.assets) }),
		inspectWorkspace: engine.inspectWorkspace.bind(engine),
		classifyResourcePath: engine.classifyResourcePath.bind(engine),
		collection: (kind: string) => {
			const collection = engine.collection(kind)
			return Object.freeze({ read: (id: string) => collection.read(id), list: (options?: Readonly<{ includeDeleted?: boolean }>) => collection.list(options), ids: () => collection.ids(), stamps: () => collection.stamps() })
		},
		snapshot: <T>(run: (source: ChangeSetSnapshotSource) => Promise<T>) => engine.withReadLock(async () => {
			await engine.assertWritableUnlocked()
			return run(Object.freeze({
				collection: (kind: string) => {
					const collection = engine.collection(kind)
					return Object.freeze({ read: (id: string) => collection.readUnlocked(id), list: (options?: Readonly<{ includeDeleted?: boolean }>) => collection.listUnlocked(options), ids: () => collection.idsUnlocked(), stamps: () => collection.stampsUnlocked() })
				},
				// Asset 的 ID 和中繼資料（片段陣列的顯示認出指向 Asset 的引用，F-03）。
				assets: Object.freeze({ ids: () => engine.assets.idsUnlocked(), read: (id: string) => engine.assets.readInLock(id) }),
				chapters: () => readChaptersUnlocked(engine),
			}))
		}),
		derivedIndex,
		headIndex,
		uncommittedIndex: async (config: WorkspaceIndexConfig) => {
			await engine.withReadLock(() => engine.assertWritableUnlocked())
			return await uncommitted() ? derivedIndex(config) : undefined
		},
	})
}

/** {@link ChangeSetService.compareIndexes} 的結果：變更集（讀的當下）和兩個 commit 的衍生索引。 */
export type ChangeSetComparison = Readonly<{
	changeSet: ChangeSetView
	base: Readonly<{ commit: string; index: DerivedIndex }>
	head: Readonly<{ commit: string; index: DerivedIndex }>
	/** 給了 `since` 時：那個時間點的 base 和 head（D152，P1-14 確認時記下的兩個 commit）。 */
	since?: Readonly<{ base: Readonly<{ commit: string; index: DerivedIndex }>; head: Readonly<{ commit: string; index: DerivedIndex }> }>
}>

/**
 * {@link ChangeSetService.compareIndexes} 的選項：`base` 換掉比較的基準；`since` 另外讀一個較早時間點的 base 和 head（D152 的「自上次確認
 * 以來」只看這個變更集自己的修改，要兩個 commit 才分得出同步帶進來的修改，21 §5〔推得〕）。都只接受這個專案 clone 裡的完整 commit ID。
 */
export type CompareOptions = Readonly<{ base?: string; since?: Readonly<{ base: string; head: string }> }>

export type WriteRequest<T> = Readonly<{
	/**
	 * 這次預計寫到的分類（D130），或 Asset 的 `asset`（`categories.ts` 的 `ASSET_WRITE_SCOPE`，D154），用來提早拒絕；最後照實際寫到的
	 * 資源判斷權限和記錄作者。
	 */
	categories: readonly string[]
	/** 在變更集的 worktree 用儲存引擎寫入。丟出錯誤時整個寫入不算：worktree 還原、不 commit、不記寫入者。 */
	run: (engine: FileNativePersistence, context: WriteContext) => Promise<T>
}>

/**
 * 寫入當下變更集的狀態，在變更集的鎖裡讀，寫入期間不會改變。`conflicts` 是還沒解決的衝突資源：寫入衝突中的資源一律要帶
 * 目標分支版本的 `expectedRevision`（D230，23 §4 第 1 點），由各個寫入的入口照這份清單檢查。
 */
export type WriteContext = Readonly<{
	conflicts: readonly Readonly<{ path: string; kind: string; key: string }>[]
}>

/** `commits`：這次寫入之前和之後的 head；沒有產生寫入時沒有。 */
export type WriteOutcome<T> = Readonly<{ result: T; written: boolean; changeSet: ChangeSetView; commits?: Readonly<{ before: string; after: string }> }>

/**
 * 重建的步驟：`marked` 寫好進行中的紀錄、`moved` 搬開舊的 worktree、`built` 建好新的 worktree、`recorded` 記進資料庫、`installed` 建好 ref；中斷之後
 * 重來時的 `discarded`（清開上一次建的 worktree）。
 */
export type RebuildStep = 'marked' | 'moved' | 'built' | 'recorded' | 'installed' | 'discarded'

/** 備份帶來的衝突，還沒有認出是哪個資源。 */
type PreparedConflict = Readonly<{ path: string; oursRef: string; oursCommit: string; theirsCommit: string }>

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
	/**
	 * 新變更集的預設目標分支（D21、D83）：專案預設分支上 Workspace 設定的預設目標分支（D166，P0-15 的
	 * `workspace-settings.ts`）。沒給、或回傳 undefined 時用 repo 的預設分支。未初始化的專案不問它（只能以預設分支為目標）。
	 */
	defaultTargetBranch?: (projectId: string) => Promise<string | undefined>
	/**
	 * 長期分支的樣式（D83、D189）：專案預設分支上 Workspace 設定的 `branches.longLived`（D166）。變更集的目標分支要是長期分支
	 * （23 §5.1〔推得：D83〕）；開變更集、改目標和還原時檢查。沒給（測試）時不檢查；未初始化的專案不問它（只能以預設分支為目標）。
	 */
	longLivedBranches?: (projectId: string) => Promise<readonly string[]>
	/**
	 * merge commit 的簽章金鑰（D216）：還原合併變更集的備份時，照簽章重新找出來源分支上的外部 commit（23 §5.1〔推得：D180、D216〕）。
	 * 沒給時不能還原合併變更集的備份。
	 */
	mergeSigner?: () => BackupSigner
	/** 改目標和手動同步之前先 fetch 一次（`fetcher.fetchFirst`；之後會呼叫 {@link ChangeSetService.afterFetch}，不等它）。 */
	fetchNow?: (projectId: string) => Promise<FetchOutcome>
	/** 測試用：等變更集的鎖和備份的佇列最多多久（`keyed-queue.ts`）。 */
	lockWaitMs?: number
	/** 簽變更集遠端備份的金鑰（`SPECDESK_SECRET_KEY` 導出的子金鑰，D210）：只有驗得過的備份才自動採用為自己的。 */
	backupSigner: () => BackupSigner
	/** 測試用：同步移動 ref 之後、換 worktree 和寫資料庫之前（模擬崩潰）。 */
	afterSyncRefs?: (changeSetId: string) => Promise<void>
	/** 測試用：重建最後的每一步做完時呼叫（{@link RebuildStep}），模擬程序在兩步之間死掉。 */
	onRebuildStep?: (changeSetId: string, step: RebuildStep) => Promise<void>
	/** 測試用：寫入 commit 之後、資料庫加寫入序號之前（模擬崩潰）。 */
	afterWriteCommit?: (changeSetId: string) => Promise<void>
	/** 測試用：引擎寫完、進行中的紀錄記好之後，commit 之前（模擬崩潰）。 */
	beforeWriteCommit?: (changeSetId: string) => Promise<void>
	/** 測試用：備份訊息的大小上限（預設 {@link BACKUP_MESSAGE_MAX_BYTES}）。 */
	backupMessageMaxBytes?: number
	/**
	 * 寫入成功（產生新的 commit）、放開變更集的鎖之後（P1-14：確認之後上游又被修改時自動開新的影響確認串，D152）。`actor` 是寫入的人；
	 * `previousHead` 是這次寫入之前的 head（給影響確認的快速判斷；可能比實際的前一個 head 舊，只會多算）。丟出的錯誤只記 log，不影響
	 * 寫入的結果（寫入已經完成）。
	 */
	afterWrite?: (projectId: string, changeSetId: string, actor: ProjectActor, previousHead?: string) => Promise<void>
	/**
	 * 同步（目標分支前進、base 移動）或改目標之後、放開變更集的鎖之後（P1-14：目標分支帶進來的新原因也要開影響確認串，D302）。`actor` 是
	 * 執行的人；fetch 之後的自動同步沒有執行的人，是 undefined。丟出的錯誤只記 log。
	 */
	afterSync?: (projectId: string, changeSetId: string, actor: ProjectActor | undefined) => Promise<void>
	/** 變更集在本機的 Git 資料刪掉時（merge、放棄之後）：在背景算的主張不再要（D499）。 */
	afterRemoved?: (changeSetId: string) => void
}>

export type ChangeSetService = Readonly<{
	/** 專案 context 的擴充：記住變更集 worktree 的儲存引擎，context 關閉時一起關（`context.ts` 的說明）。 */
	extension: ProjectContextExtension
	list(idOrSlug: string, actor: ProjectActor, options?: Readonly<{ states?: readonly ChangeSetState[] }>): Promise<readonly ChangeSetView[]>
	get(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetDetail>
	/** 和 {@link get} 同樣的讀取檢查，只回變更集本身，不讀 Git 算檔案清單、重疊等詳細資料。 */
	view(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView>
	open(idOrSlug: string, input: Readonly<{ title: unknown; targetBranch?: unknown }>, actor: ProjectActor): Promise<ChangeSetView>
	rename(idOrSlug: string, id: string, title: unknown, actor: ProjectActor): Promise<ChangeSetView>
	markReady(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView>
	write<T>(idOrSlug: string, id: string, actor: ProjectActor, request: WriteRequest<T>): Promise<WriteOutcome<T>>
	/** 採用目標分支的版本解決一個衝突（包括目標分支刪掉了那個資源），算一次寫入（23 §4 第 2 點〔推得：D133〕）。 */
	acceptTarget(idOrSlug: string, id: string, input: Readonly<{ path: unknown }>, actor: ProjectActor): Promise<ChangeSetView>
	/**
	 * 提早提示（23 §4 第 3 點）：同一個目標分支上其他開啟中的變更集也改到的檔案，和詳細資料的 `overlaps` 一樣。給寫入的介面
	 * 在寫入之後附在結果裡（例如 Workspace 配置的寫入）；呼叫端已經檢查過權限。只讀 commit，不需要鎖；算不出來時是空的。
	 */
	overlaps(projectId: string, id: string): Promise<readonly ChangeSetOverlap[]>
	/** 在變更集的 worktree 讀取（MCP 的讀取工具）：唯讀的檢視。 */
	read<T>(idOrSlug: string, id: string, actor: ProjectActor, run: (reader: ChangeSetReader) => Promise<T>): Promise<T>
	/**
	 * 語意 diff 和 Impact（P1-13）用的兩份衍生索引：變更集的 head 和比較的基準（預設是變更集的 base，也就是目標分支同步到的 commit；
	 * `base` 可以指定這個專案 clone 裡的另一個 commit，24 §1 的 `get_changes(base?)`）。從 Git 物件讀，不碰 worktree，同一個 tree
	 * 的索引快取起來。只給開啟中的變更集；讀的權限和讀變更集相同（D122）。
	 */
	compareIndexes(idOrSlug: string, id: string, actor: ProjectActor, config: WorkspaceIndexConfig, options?: CompareOptions): Promise<ChangeSetComparison>
	/** {@link compareIndexes} 不檢查身分和專案狀態的版本：給服務內部已經檢查過的呼叫端（P1-14 的影響確認串、merge 前的檢查）。 */
	compareIndexesHeld(projectId: string, id: string, config: WorkspaceIndexConfig, options?: CompareOptions): Promise<ChangeSetComparison>
	/** 合併變更集重新撰寫的資源（Workspace 裡的相對路徑，22 §3、23 §5.1）；一般的變更集是 undefined。 */
	reviewedPaths(projectId: string, record: ChangeSetRecord): Promise<readonly string[] | undefined>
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
	/**
	 * `via: 'mcp'`：從 MCP 呼叫。還原合併變更集要 `branch.merge`（不能授予 Agent token），MCP 不提供這種動作（22 §2〔推得〕），所以
	 * 合併變更集的備份一律拒絕（`change_set.merge_change_set_mcp`），即使是帶 `branch.merge` 的個人 token；HTTP 照常可以。
	 */
	restoreBackup(idOrSlug: string, id: string, actor: ProjectActor, options?: Readonly<{ via?: 'http' | 'mcp' }>): Promise<ChangeSetView>
	/** 每次 fetch 之後（`fetcher.ts` 的 `onFetched`）：重建找不到 Git 資料的變更集、同步目標分支前進的、推還沒推的備份、重試刪不掉的備份。 */
	afterFetch(projectId: string): Promise<void>
	/** 重新 clone 之後（`fetcher.ts` 的 `onRecloned`，23 §6）：從遠端備份重建開啟中的變更集。 */
	afterReclone(projectId: string): Promise<void>
	/** 刪除專案時（`lifecycle.ts` 的 `deleteRemoteBackups`）：停止備份，盡量刪掉遠端的備份，回傳刪不掉的 ref。 */
	deleteRemoteBackups(projectId: string): Promise<Readonly<{ remaining: readonly string[] }>>
	/** 認證恢復之後推還沒推的備份。 */
	flushBackups(projectId: string): Promise<void>
	/**
	 * 連線設定或認證換過、重新驗證過，或備份開關改了之後（`setup.ts` 的 `onRepositoryChanged`）：備份因為沒有寫入權限被拒（D227）
	 * 的退避和 log 狀態重來；原本有這種狀態時馬上重試（不必等到退避的間隔）。
	 */
	resetBackupBackoff(projectId: string): Promise<void>
	/**
	 * 持有變更集的鎖執行（P0-13：merge 期間寫入一律等待，D182）。鎖裡可以 fetch（`fetchNow`，也就是 `fetcher.fetchFirst`）：
	 * fetch 佇列裡的工作都不等變更集的鎖，要等的（{@link afterFetch}）在佇列外面，所以不會互相等待；鎖裡要同步就用 {@link syncHeld}。
	 * 等鎖的時間有上限（`keyed-queue.ts`），超過時丟出 `persistence.lock_busy`，`run` 不會執行。
	 */
	withChangeSetLock<T>(projectId: string, id: string, run: () => Promise<T>): Promise<T>
	/**
	 * 沒有人持有、也沒有人在等這個變更集的鎖時才執行，否則跳過（`{ skipped: true }`，不等）。P0-13 每次 fetch 之後的崩潰復原用：
	 * 進行中的 merge 持有鎖時由它自己處理。
	 */
	tryWithChangeSetLock<T>(projectId: string, id: string, run: () => Promise<T>): Promise<Readonly<{ skipped: true }> | Readonly<{ skipped: false; value: T }>>
	/**
	 * merge 之後的清理（P0-13；呼叫端持有變更集的鎖，變更集已經標成已 merge）：停掉排定的備份，刪掉本機的 worktree 和 ref，
	 * 刪掉遠端的備份（D87；排在進行中的備份之後，刪不掉的在之後的 fetch 後重試）。失敗只記 log。
	 */
	cleanupMergedHeld(projectId: string, id: string): Promise<void>
	/**
	 * 變更集這個版本（`record` 的 base 到 head）改到的分類（P0-12 的核准規則：「變更集改到的每個分類」，D124）：照改到的
	 * Workspace 檔案對應的資源種類推出（`categories.ts`）；對不到分類的檔案（Workspace 相對路徑）另外列出，由呼叫端 fail closed。
	 * 只讀 commit，不動 worktree，不需要持有鎖。`assets`：改到 Asset 的檔案（不屬於任何分類，D154）時是 true，
	 * 沒改到時不帶；P1-10 的 `{changeSetId}` 錨點照它判斷誰能定案（D167）。
	 */
	changedCategories(projectId: string, record: ChangeSetRecord): Promise<Readonly<{ categories: readonly ContentCategory[]; unclassified: readonly string[]; assets?: boolean }>>
	/** 變更集的 ref 現在指到的 commit（P0-12 比對資料庫記的 head）；ref 不在時是 undefined。只讀，不需要鎖。 */
	refHead(projectId: string, id: string): Promise<string | undefined>
	/**
	 * 在已經持有變更集的鎖和寫入閘門、檢查過狀態時，照 Git 補齊資料庫（中斷的寫入會讓寫入序號加一，D182），回傳補齊後的紀錄
	 * （P0-12 的核准；不同步到目標分支，和 {@link syncHeld} 不同）。
	 */
	reconcileHeld(projectId: string, id: string): Promise<ChangeSetRecord>
	/**
	 * 分支合併開合併變更集（P0-14、23 §5.1）：呼叫端（`branch-merges.ts`）已經檢查過權限（`branch.merge`）、方向和外部 commit，
	 * 持有目的分支的佇列，**不能**持有寫入閘門和 git 鎖。`head` 是以資源為單位合併之後的 commit（parent 是 `base`），衝突的資源保留
	 * 目的分支的版本；我方的版本是來源 commit（`refs/specdesk/conflicts/<id>/1/ours`）。D222：沒有衝突時一開始就是「可以審查」。
	 */
	openMergeChangeSet(projectId: string, input: Readonly<{ title: string; targetBranch: string; source: Readonly<{ branch: string; commit: string }>; base: string; head: string; mergeBase: string | null; conflicts: readonly string[]; externalCommits: readonly ExternalCommit[]; createdBy: TrailerIdentity; audit: AuditActor }>): Promise<ChangeSetView>
	/** 開始關閉（同步）：停掉計時器，fetch 之後的同步做完手上的變更集就停。 */
	beginClose(): void
	/** {@link beginClose}，再等進行中的備份結束。 */
	close(): Promise<void>
}>

type Actor = Readonly<{ identity: TrailerIdentity; permissions: readonly string[]; audit: AuditActor }>
/** `unreadable`：讀不到（fetch 或 git 失敗，可能是暫時的）；沒有 `metadata` 又不是 `unreadable` 就是格式壞掉、太大或不是這個 ID。 */
type FetchedBackup = Readonly<{ id: string; commit: string; metadata: BackupMetadata | undefined; parents: readonly string[]; unreadable?: boolean }>

const iso = (value: number | null): string | null => value === null ? null : new Date(value).toISOString()

/** 寫入的範圍：內容分類，或 Asset（`categories.ts`，D154）。作者和寫入紀錄記的就是它。 */
type WriteScope = ContentCategory | typeof ASSET_WRITE_SCOPE

/** 一種資源寫入時的範圍；對不到時是 undefined（fail closed）。 */
function scopeOfResource(kind: string): WriteScope | undefined {
	return isAssetResource(kind) ? ASSET_WRITE_SCOPE : categoryOfResource(kind)
}

/** 一個人寫過這些分類：內部 commit 的寫入者（D543）。 */
function writtenBy(writer: Readonly<{ accountId: string; via: Via }>, categories: readonly string[]): readonly WriteAuthor[] {
	return categories.map(category => ({ accountId: writer.accountId, via: writer.via, category }))
}

/** 這組權限能不能寫這些範圍：分類要有 `<分類>.write`；Asset 要有任何一個內容分類的撰寫權限（D154）。對不到範圍的一律不能。 */
function permitsScopes(permissions: readonly string[], scopes: readonly (WriteScope | undefined)[]): boolean {
	return scopes.every(scope => scope !== undefined && (scope === ASSET_WRITE_SCOPE ? permissions.some(key => key.endsWith('.write')) : permissions.includes(`${scope}.write`)))
}

/**
 * 沒有自己權限 key 的作者動作：改標題、標成可以審查、放棄（23 §3 第 1 點）、重新備份（D209）、解除自稱的 merge（D218）。透過 token
 * 做這些動作時，token 目前有效的權限（選定的權限和上限的交集，D198）至少要有一個分類的撰寫權限，或這個動作本來就接受的
 * `changeset.merge`；權限是空的 token 只能讀（22 §1.2〔推得：D198〕）。在 Workbench 登入的人不受這條限制。merge 服務也用它。
 */
/**
 * 變更集關閉（merge、放棄）前記下它改到的分類（P1-10、D167）：和開啟中用的 {@link ChangeSetService.changedCategories} 同一個判斷，合併變更集照
 * 它的核准範圍。關閉之後 base 到 head 的 commit 可能不在，錨定在這個變更集上的留言串照這份紀錄判斷誰能定案。算不出來時回傳 null（記 log），
 * 不擋關閉；之後那個留言串看 `changeset.merge`。
 */
export async function closingCategories(service: Pick<ChangeSetService, 'changedCategories'>, projectId: string, record: ChangeSetRecord): Promise<ClosedCategories | null> {
	try {
		const touched = await service.changedCategories(projectId, record)
		return { categories: touched.categories, assets: touched.assets === true }
	}
	catch (error) {
		diagnostics.warn(`specdesk: could not record what change set ${record.id} of project ${projectId} changed before closing it; review threads on it fall back to changeset.merge: ${error instanceof Error ? error.message : String(error)}`)
		return null
	}
}

export function requireTokenAuthorRight(who: Readonly<{ identity: Readonly<{ via: string }>; permissions: readonly string[] }>, what: string, acceptsMerge: boolean): void {
	if (who.identity.via === '') return
	if (who.permissions.some(key => key.endsWith('.write'))) return
	if (acceptsMerge && who.permissions.includes('changeset.merge')) return
	const requiredKeys = [...CONTENT_CATEGORIES.map(category => `${category}.write`), ...(acceptsMerge ? ['changeset.merge'] : [])]
	throw new ProjectError('auth.scope_denied', `${what} through a token needs a write permission (<category>.write)${acceptsMerge ? ' or changeset.merge' : ''} on that token; a token without one only reads (22 §1.2).`, { requiredKeys })
}

/** 標題（D128）：一行，去掉前後空白，1–200 個字元。 */
export function normalizeTitle(raw: unknown): string {
	const title = typeof raw === 'string' ? raw.trim() : ''
	if (title === '' || title.length > TITLE_MAX_LENGTH || LINE_BREAKING.test(title))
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

function mergeWaitView(record: ChangeSetRecord): ChangeSetView['mergeWait'] {
	const wait = record.state === 'open' ? record.mergeWait : null
	if (wait === null) return null
	const current = wait.writeSequence === record.writeSequence && wait.targetGeneration === record.targetGeneration
	// 停下來的原因是舊內容的：內容換了之後照樣只說換了，要重新按。
	const stopped = current && wait.stopped ? { code: wait.stopped.code, diagnostics: wait.stopped.diagnostics, at: iso(wait.stopped.at)! } : null
	return { state: !current ? 'changed' : stopped ? 'stopped' : 'waiting', by: { accountId: wait.accountId, displayName: wait.displayName }, since: iso(wait.at)!, stopped }
}

/** 變更集在介面上的樣子（P0-13 的 merge 回應也用）。 */
export function changeSetView(record: ChangeSetRecord, conflicts: readonly ChangeSetConflict[]): ChangeSetView {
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
		backup: { backedUpAt: iso(record.backedUpAt), divergedAt: iso(record.backupDivergedAt), divergedCommit: record.backupDivergedAt === null ? null : record.backupDivergedCommit },
		contentLostAt: iso(record.contentLostAt),
		contentResetAt: iso(record.contentResetAt),
		salvagedPath: record.salvagedPath,
		mergePending: record.mergePending === null ? null : { commit: record.mergePending.commit, targetBranch: record.mergePending.target, since: iso(record.mergePending.at)! },
		mergedCommit: record.mergedCommit,
		mergeClaimCommit: record.mergeClaimCommit,
		mergeWait: mergeWaitView(record),
		kind: record.kind,
		source: record.source,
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

export function createChangeSetService(options: ChangeSetServiceOptions): ChangeSetService {
	const backupDelayMs = options.backupDelayMs ?? DEFAULT_BACKUP_DELAY_MS
	const backupRetryMs = options.backupRetryMs ?? DEFAULT_BACKUP_RETRY_MS
	/** 備份因為沒有寫入權限被拒（D227）時，每個變更集下一次重試的間隔，和已經記過 log 的專案（{@link backupDenied}）。 */
	const backupDeniedDelays = new Map<string, Readonly<{ projectId: string; delay: number }>>()
	const backupDeniedProjects = new Set<string>()
	const remoteContext: RemoteParseContext = { allowInsecureHttp: options.git?.allowInsecureHttp === true, allowLocal: options.allowLocalRemotes === true, dataDirectory: options.dataDirectory }
	const locks = new KeyedQueue('the lock of change set', options.lockWaitMs)
	const backupChains = new KeyedQueue('the backup of change set', options.lockWaitMs)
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

	/**
	 * 資料目錄裡的檔案擁有者或權限不對（25 §2〔推得：D215〕）：寫進 log 並以 `change_set.local_configuration` 回應。不搬開
	 * worktree、不重建、不重新 clone，也不說成「Git 資料遺失、會從備份還原」（`change_set.unavailable`）。
	 */
	function localConfigurationError(detail: string): ChangeSetError {
		diagnostics.warn(`specdesk: git cannot use the project's files in the data directory as the user running specdesk (owner or permissions); nothing was moved, deleted or cloned again (D215). Fix the owner or permissions (the container image runs as uid 10001): ${detail}`)
		return new ChangeSetError('change_set.local_configuration', 'Git cannot use the change set\'s files in the data directory as the user running specdesk (wrong owner or permissions); ask the platform operator to fix the owner or permissions of the data directory.' + MOVED_NOTHING)
	}

	async function gitOptions(): Promise<GitSessionOptions> {
		return { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
	}

	/** 錯誤訊息會說「什麼都沒改」的失敗：本機的 git 失敗、本機的設定錯誤、等不到鎖。內容可能已經改了時不能照樣回。 */
	const saysUnchanged = (error: unknown) => isPersistenceBusyError(error) || (error instanceof ChangeSetError && (error.code === 'change_set.git_failed' || error.code === 'change_set.local_configuration'))

	/** 失敗的原因，去掉「什麼都沒改」和「請重新讀取」：放進 {@link halfDone} 的訊息裡。 */
	function reasonOf(error: unknown): string {
		if (isPersistenceBusyError(error)) return 'Another operation kept this one waiting for too long.'
		return [CHANGED_NOTHING, MOVED_NOTHING, READ_AGAIN].reduce((text, claim) => text.replace(claim, ''), error instanceof Error ? error.message : String(error))
	}

	/** 做到一半失敗、不知道改了沒有：請人重新讀取，不說「沒有改」。 */
	function halfDone(what: string): ChangeSetError {
		return new ChangeSetError('change_set.git_failed', what + READ_AGAIN)
	}

	/** 只碰本機 clone 的 git session（不需要認證）。`mayHaveChanged`：失敗的當下變更集是不是可能已經改了；沒給的都是讀取，或由呼叫端退回去。 */
	async function local<T>(work: (session: GitSession) => Promise<T>, mayHaveChanged: () => boolean = () => false): Promise<T> {
		try {
			return await withGitSession({ kind: 'none' }, work, await gitOptions())
		}
		catch (error) {
			let failure = error
			if (error instanceof ChangeSetGitError && error.localConfiguration) failure = localConfigurationError(error.detail)
			else if (error instanceof ChangeSetGitError) {
				diagnostics.warn(`specdesk: a change set git operation failed (${error.failure}): ${error.detail}`)
				failure = new ChangeSetError('change_set.git_failed', error.message + CHANGED_NOTHING)
			}
			if (saysUnchanged(failure) && mayHaveChanged()) throw halfDone(`${reasonOf(failure)} It failed half way, so the change set may already have changed.`)
			throw failure
		}
	}

	const layoutOf = (projectId: string) => projectDataLayout(options.dataDirectory, projectId)
	const worktreeOf = (projectId: string, id: string) => join(layoutOf(projectId).worktrees, id)
	const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')

	// 提早提示（23 §4 第 3 點）：只讀 commit，不動 worktree，不需要持有鎖。
	const overlapFinder = createOverlapFinder({
		openChangeSets: async projectId => (await options.changeSets()).list(projectId, ['open']),
		scopeOf: async projectId => (await requireRepository(projectId)).workspacePath,
		changedPaths: async (projectId, record) => {
			const repository = await requireRepository(projectId)
			const paths = await local(session => changedPaths(session, layoutOf(projectId).clone, record.baseCommit, record.headCommit, repository.workspacePath))
			return paths.map(path => path.slice(repository.workspacePath.length + 1))
		},
	})

	/** 變更集現在的提早提示；算不出來時沒有提示（只是提示，不讓呼叫失敗）。 */
	async function overlapsOf(projectId: string, id: string): Promise<readonly ChangeSetOverlap[]> {
		try {
			const record = await (await options.changeSets()).get(projectId, id)
			return record ? await overlapFinder.overlapsOf(projectId, record) : []
		}
		catch { return [] }
	}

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

	function hasAnyWrite(who: Actor): boolean {
		return who.permissions.some(key => key.endsWith('.write'))
	}

	function requireAnyWrite(who: Actor, what: string): void {
		if (hasAnyWrite(who)) return
		throw new ProjectError('auth.scope_denied', `${what} needs a write permission (<category>.write) in this project (23 §3).`, { requiredKeys: CONTENT_CATEGORIES.map(category => `${category}.write`) })
	}

	function requireCategories(who: Actor, scopes: readonly WriteScope[]): void {
		// Asset 不另外設分類：有任何一個內容分類的撰寫權限就能寫（D154）。
		if (scopes.includes(ASSET_WRITE_SCOPE)) requireAnyWrite(who, 'Writing an Asset')
		const missing = scopes.filter((scope): scope is ContentCategory => scope !== ASSET_WRITE_SCOPE && !who.permissions.includes(`${scope}.write`))
		if (missing.length > 0) throw new ProjectError('auth.scope_denied', `This write needs ${missing.map(category => `\`${category}.write\``).join(', ')} in this project.`, { requiredKeys: missing.map(category => `${category}.write`) })
	}

	const writeOperation = (categories: readonly WriteScope[]): ProjectOperation => categories.every(category => category === 'config') ? 'config.write' : 'content.write'

	async function requireChangeSet(projectId: string, id: string, open = true): Promise<ChangeSetRecord> {
		const record = isUuidV7(id) ? await (await options.changeSets()).get(projectId, id) : undefined
		if (!record) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
		if (open && record.state !== 'open') throw new ChangeSetError('change_set.closed', `The change set is ${record.state}; only an open change set can change.`)
		return record
	}

	async function viewFor(record: ChangeSetRecord): Promise<ChangeSetView> {
		return changeSetView(record, await (await options.changeSets()).conflicts(record.id))
	}

	/**
	 * 鎖住變更集、在寫入閘門裡重新檢查狀態再執行（`write-gate.ts`）。merge 的結果還沒確定的變更集（P0-13 的
	 * `merge_pending_commit`，23 §5 第 5 點）不接受任何改變，直到照遠端 Git 確定（{@link assertNoPendingMerge}）；只有放棄例外
	 * （`allowPendingMerge`，D219）。
	 */
	function guarded<T>(projectId: string, id: string, operation: ProjectOperation, work: () => Promise<T>, guard: Readonly<{ allowPendingMerge?: boolean }> = {}): Promise<T> {
		return locks.run(id, () => options.writeGate.shared(projectId, async () => {
			await assertState(projectId, operation)
			const record = isUuidV7(id) ? await (await options.changeSets()).get(projectId, id) : undefined
			if (record && guard.allowPendingMerge !== true) assertNoPendingMerge(record)
			return work()
		}))
	}

	/**
	 * merge 已經 push 出去、結果還沒確定（崩潰，或 push 的回應遺失）：那次 merge 還沒結束，寫入一律拒絕（D182：檢查合併前限制到
	 * push 完成之間不接受寫入），否則之後照遠端 Git 標成已 merge 時，這段期間的寫入會跟著消失。下一次 fetch 之後確定。
	 */
	function assertNoPendingMerge(record: ChangeSetRecord): void {
		if (record.state === 'open' && record.mergePending !== null)
			throw new ChangeSetError('change_set.merge_pending', 'A merge of this change set was pushed but its result is not confirmed yet; it is settled from the remote after the next fetch, and the change set cannot change until then.')
	}

	// ---- worktree 和儲存引擎 ----

	/**
	 * 變更集 worktree 的儲存引擎（呼叫端持有變更集的鎖，而且在寫入閘門裡，**不能**持有 git 鎖）。第一次用到時：worktree
	 * 不見了就照 ref 重建；開引擎、先 `recover()`（D115、23 §5.5）；再照 Git 補齊崩潰留下的狀態（{@link reconcile}）。
	 * 交易日誌的復原在第一次用到時做（不是程序啟動時）：動到 worktree 內容的操作都經過這裡，其他操作只讀 ref。
	 * `fresh` 時引擎已經開著也再補齊一次（fetch 後的修補、P0-13 的 merge）。
	 */
	async function engineFor(projectId: string, id: string, fresh = false): Promise<FileNativePersistence> {
		const context = await options.registry().open(projectId)
		const map = engines.get(context)
		if (!map) throw new Error('The change set extension is not registered on the project runtime.')
		let pending = map.get(id)
		const cached = pending !== undefined
		if (!pending) {
			const created = prepare(context, projectId, id)
			pending = created
			map.set(id, created)
			created.catch(() => { if (map.get(id) === created) map.delete(id) })
		}
		const engine = await pending
		if (cached && fresh) await reconcileCached(projectId, id, engine)
		return engine
	}

	/**
	 * 對已經開著（快取）的引擎照 Git 補齊；本機的資料過時而被搬開時丟掉快取的引擎（它指的 worktree 已經不在）。
	 * 第一次準備時（{@link prepare}）不用這個：準備失敗本來就會丟掉引擎，而且這裡等快取的 promise 會等到自己。
	 */
	async function reconcileCached(projectId: string, id: string, engine: FileNativePersistence, held = false): Promise<void> {
		try { await reconcile(projectId, id, engine, held) }
		catch (error) {
			if (error instanceof ChangeSetError && error.code === 'change_set.unavailable') await closeEngine(projectId, id)
			throw error
		}
	}

	function unavailable(): ChangeSetError {
		return new ChangeSetError('change_set.unavailable', 'The change set\'s Git data is missing (for example after the data directory was lost); it is restored from its remote backup after the next fetch, or once the result of its merge is known if that is still unknown.')
	}

	/** worktree 在、而且是有效的 worktree；不然照 ref 重建。ref 也不見時丟出 `change_set.unavailable`。 */
	async function ensureWorktree(context: ProjectContext, projectId: string, id: string): Promise<void> {
		const worktree = worktreeOf(projectId, id)
		const clone = layoutOf(projectId).clone
		// worktree 在、但讀不到（屬於其他使用者、權限不對）不是遺失：不搬開、不重建（25 §2〔推得：D215〕）。擁有者不符而
		// 讀得到時，下面的 `resolveCommit` 丟出 `localConfiguration` 的錯誤。
		for (const path of [worktree, join(worktree, '.git')]) {
			if (localPathState(path) === 'inaccessible') throw localConfigurationError(`${path} cannot be read.`)
		}
		const kept = await options.gitLock.shared(projectId, () => local(async (session) => {
			const unfinished = await isUnfinishedWorktree(clone, worktree)
			if (!unfinished && existsSync(join(worktree, '.git')) && await resolveCommit(session, worktree, 'HEAD') !== undefined) return undefined
			const head = await resolveCommit(session, clone, changeSetRef(id))
			if (!head) throw unavailable()
			// worktree 目錄在、但已經不是有效的 worktree，或建到一半就中斷：搬開保留，不刪掉。
			const moved = existsSync(worktree) ? await moveAside(projectId, id) : undefined
			await addWorktree(session, clone, worktree, head, context.persistence.workspacePath)
			await removeStaleState(context, worktree)
			return moved
		}))
		if (kept) await (await options.changeSets()).recordWorktreeKept(projectId, id, kept.relative, 'the worktree was no longer a valid Git worktree, or was never finished')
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

	/**
	 * 丟掉重建自己建好、和 commit 完全相同的 worktree（呼叫端已經確定），連同儲存引擎的狀態目錄。先一次搬走再刪，中斷時原位不會留下刪到一半的目錄。
	 */
	async function discardWorktree(projectId: string, id: string): Promise<void> {
		const root = layoutOf(projectId).root
		const worktree = worktreeOf(projectId, id)
		const state = await statePlacementOf(projectId, worktree)
		if (state) await rm(state.stateDirectory, { recursive: true, force: true, maxRetries: 3 })
		await movePath(worktree, await discardPath(root, id))
		await clearDiscarded(root, id)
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
	async function moveAside(projectId: string, id: string, label = '', name = salvagePathOf(id, label), source = worktreeOf(projectId, id)): Promise<Readonly<{ absolute: string; relative: string }>> {
		const root = layoutOf(projectId).root
		await mkdir(join(root, 'salvage'), { recursive: true })
		const absolute = join(root, ...name.split('/'))
		// 儲存引擎的狀態目錄（交易日誌）以 worktree 的路徑為 key：跟著搬，之後在保留的位置還能復原，新的 worktree 也不會
		// 在同一個路徑把它當成過時的狀態刪掉（{@link removeStaleState}）。
		const fromState = await statePlacementOf(projectId, source)
		await movePath(source, absolute)
		const toState = fromState !== undefined ? await statePlacementOf(projectId, absolute) : undefined
		if (fromState !== undefined && toState !== undefined) await relocateStorageState(fromState, toState)
		diagnostics.info(`specdesk: kept the worktree of change set ${id} at ${absolute}.`)
		return { absolute, relative: relative(root, absolute).split('\\').join('/') }
	}

	/** 搬到旁邊保留的目錄，在專案資料目錄裡的相對路徑（每次都不同）。 */
	function salvagePathOf(id: string, label = ''): string {
		return `salvage/${label}${id}-${keptStamp()}`
	}

	/** 一個 worktree 的儲存引擎狀態目錄的位置；算不出來（例如 Workspace 路徑有符號連結）時回傳 undefined。 */
	async function statePlacementOf(projectId: string, worktree: string): Promise<StorageStatePlacement | undefined> {
		const repository = await (await options.repositories()).repository(projectId)
		if (!repository || !existsSync(worktree)) return undefined
		try { return resolveStorageStatePlacement({ worktreeRoot: worktree, workspacePath: repository.workspacePath, dataDirectory: layoutOf(projectId).root }) }
		catch { return undefined }
	}

	/**
	 * 保留下來的 worktree 先做交易日誌的復原（23 §5 第 5 點：復原之後才處理沒有 commit 的變更）。失敗時回傳 false：
	 * 內容不採用，留在原地。
	 */
	async function recoverKept(context: ProjectContext, kept: string): Promise<boolean> {
		let engine: FileNativePersistence | undefined
		try {
			engine = context.openWorktreeEngine(kept)
			await engine.recover()
			return true
		}
		catch (error) {
			diagnostics.warn(`specdesk: could not recover the storage journal of the kept worktree ${kept}; its content is kept but not used: ${error instanceof Error ? error.message : String(error)}`)
			return false
		}
		finally {
			await engine?.close().catch(() => {})
		}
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
	async function setAsideStale(session: GitSession, projectId: string, id: string, localHead: string, why: string): Promise<Readonly<{ keptRef: string; keptRefs: readonly string[]; keptAt: string | null }>> {
		const clone = layoutOf(projectId).clone
		// 有 ref 的重建早就做完；留著它的紀錄，下次會把搬開的 ref 補回來。
		await clearRebuildJournal(layoutOf(projectId).root, id)
		// 先把 worktree（連同沒有 commit 的檔案和交易日誌）搬開，再清掉 clone 裡的紀錄：不用 `worktree remove`，它會刪檔案。
		// 呼叫端已經關掉這個 worktree 的引擎（`relocateStorageState` 的前提）。
		const moved = existsSync(worktreeOf(projectId, id)) ? await moveAside(projectId, id, 'stale-') : undefined
		let kept
		try {
			await pruneWorktrees(session, clone)
			kept = await keepRefs(session, clone, id, 'stale', localHead)
		}
		catch (error) {
			if (moved) await recordKeptAfterFailure(projectId, id, moved.relative, error)
			throw error
		}
		diagnostics.warn(`specdesk: the local Git data of change set ${id} (${localHead}) is out of date (${why}); it was kept aside and the change set is rebuilt from its remote backup.`)
		return { keptRef: kept.keptRef ?? `${CHANGE_SET_REF_PREFIX}${id}`, keptRefs: kept.keptRefs, keptAt: moved?.relative ?? null }
	}

	/** 搬到旁邊保留的名稱：時間加上隨機的尾碼，同一毫秒搬兩次也不會撞名。 */
	function keptStamp(): string {
		return `${Date.now()}-${randomBytes(3).toString('hex')}`
	}

	/**
	 * worktree 已經搬到 `salvage/`、之後的步驟（搬 ref）卻失敗時，把保留的位置記下來（資料庫有這個變更集時記在
	 * `salvaged_path`，都記進操作紀錄），不讓搬開的內容沒有任何紀錄。
	 */
	async function recordKeptAfterFailure(projectId: string, id: string, relativePath: string, error: unknown): Promise<void> {
		const reason = `kept aside, but moving its refs failed: ${error instanceof Error ? error.message : String(error)}`
		const store = await options.changeSets()
		try {
			if (await store.get(projectId, id)) await store.recordWorktreeKept(projectId, id, relativePath, reason)
			else await store.note(projectId, id, 'change_set.worktree_kept', { reason, keptAt: relativePath })
		}
		catch (recordError) {
			diagnostics.warn(`specdesk: could not record the kept worktree of change set ${id} at ${relativePath}: ${recordError instanceof Error ? recordError.message : String(recordError)}`)
		}
	}

	/**
	 * 變更集在本機的所有 ref（head、base、還沒解的衝突的我方版本和 base、備份鏈）搬到
	 * `refs/specdesk/<namespace>/<id>/<時間>/{head,base,conflicts/<n>/{ours,base},backup}` 保留，一次原子地更新（呼叫端
	 * 持有 git 鎖）。`expectedHead` 給了時，head 必須還是它。`only` 給了時（{@link planKeptRefs}）不動 head，
	 * 衝突只搬編號比 `conflictsAfter` 大的（資料庫不認得，留著會被之後同步的衝突蓋掉）。回傳保留下來的 head 和所有 ref（記進操作紀錄）。
	 */
	async function keepRefs(session: GitSession, clone: string, id: string, namespace: 'stale' | 'orphans', expectedHead?: string): Promise<Readonly<{ keptRef: string | null; keptRefs: readonly string[] }>> {
		const { updates, keptRef, kept } = await planKeptRefs(session, clone, id, namespace, expectedHead)
		await updateRefs(session, clone, updates)
		return { keptRef, keptRefs: kept.map(item => item.ref) }
	}

	/** {@link keepRefs} 要做的更新，還沒有執行。 */
	async function planKeptRefs(session: GitSession, clone: string, id: string, namespace: 'stale' | 'orphans', expectedHead?: string, only?: Readonly<{ conflictsAfter: number }>): Promise<Readonly<{ updates: readonly RefUpdate[]; keptRef: string | null; kept: readonly Readonly<{ ref: string; commit: string }>[] }>> {
		const root = `refs/specdesk/${namespace}/${id}/${keptStamp()}`
		const conflictPrefix = `${CONFLICT_REF_PREFIX}${id}/`
		const conflicts = (await listRefs(session, clone, conflictPrefix)).map(item => item.ref.slice(conflictPrefix.length)).filter(name => only === undefined || Number.parseInt(name, 10) > only.conflictsAfter)
		const sources: (readonly [string, string])[] = [
			...(only ? [] : [[changeSetRef(id), `${root}/head`] as const]),
			[baseRef(id), `${root}/base`],
			...conflicts.map(name => [`${conflictPrefix}${name}`, `${root}/conflicts/${name}`] as const),
			[backupChainRef(id), `${root}/backup`],
		]
		const updates: RefUpdate[] = []
		const kept: { ref: string; commit: string }[] = []
		let keptRef: string | null = null
		for (const [source, target] of sources) {
			const commit = source === changeSetRef(id) && expectedHead !== undefined ? expectedHead : await resolveCommit(session, clone, source)
			if (!commit) continue
			updates.push({ ref: target, commit, expected: null }, { ref: source, commit: null, expected: commit })
			kept.push({ ref: target, commit })
			if (source === changeSetRef(id)) keptRef = target
		}
		return { updates, keptRef, kept }
	}

	/**
	 * 照 Git 補齊崩潰留下的狀態（呼叫端持有變更集的鎖，引擎已經 `recover()`；`held` 時呼叫端已經持有 git 鎖，這裡不再取得，
 * 排隊中的重新 clone 不會和巢狀的共用鎖互相等待）：
	 * 0. 本機的 ref 比資料庫記的 head 舊（資料庫的 head 在本機找不到，或 ref 是它的祖先）：本機的資料過時，不倒退
	 *    （{@link setAsideStale}），丟出 `change_set.unavailable`；
	 * 1. worktree 的 HEAD 是變更集 ref 的後代：寫入已經 commit、ref 還沒移動，把 ref 移過去；
	 * 2. HEAD 和 ref 不同（其他情況）：同步已經移動 ref、worktree 還沒換，照 ref 重設 worktree；
	 * 3. worktree 有還沒 commit 的變更（引擎寫完就崩潰）：照進行中的寫入找出寫入者，照實際改到的資源推出分類、用他現在的
	 *    權限重新檢查，通過才補 commit（23 §5.5）；沒有權限、或不知道是誰寫的，就丟掉、記進操作紀錄；
	 * 4. ref 或 base 和資料庫不同：照 Git 改正資料庫（只會往前），補上資料庫還沒記到的衝突，寫入序號加一（D182）；
	 *    資料庫不知道的寫入者先加進寫入紀錄（D541、D543，{@link recordCommittedAuthors}），寫入序號從本機最後一個備份的接下去。
	 */
	async function reconcile(projectId: string, id: string, engine: FileNativePersistence, held = false): Promise<void> {
		const store = await options.changeSets()
		const record = await requireChangeSet(projectId, id, false)
		const repository = await requireRepository(projectId)
		const workspacePath = repository.workspacePath
		const worktree = worktreeOf(projectId, id)
		const clone = layoutOf(projectId).clone
		const withGitLock = <T>(work: () => Promise<T>): Promise<T> => held ? work() : options.gitLock.shared(projectId, work)
		// 開始把還沒記到的寫入補進 ref 之後：失敗時不知道補了沒有。
		let adopting = false
		const outcome = await withGitLock(() => local(async (session) => {
			let head = await resolveCommit(session, clone, changeSetRef(id))
			if (!head) throw unavailable()
			if (head !== record.headCommit) {
				const known = await resolveCommit(session, clone, record.headCommit) !== undefined
				if (!known || await isAncestor(session, clone, head, record.headCommit)) {
					// 搬開 worktree 之前關掉引擎（`relocateStorageState` 的前提）；呼叫端之後也會丟掉快取的引擎。
					await engine.close()
					return { stale: true as const, ...await setAsideStale(session, projectId, id, head, `older than the database head ${record.headCommit}`), localHead: head }
				}
			}
			const status = await worktreeStatus(session, worktree, workspacePath)
			if (status.head !== undefined && status.head !== head) {
				if (await isAncestor(session, clone, head, status.head)) {
					adopting = true
					await updateRefs(session, clone, [{ ref: changeSetRef(id), commit: status.head, expected: head }])
					head = status.head
				}
				else {
					await engine.withLock(() => resetWorktree(session, worktree, head!, workspacePath))
				}
			}
			let discarded: Readonly<{ reason: string; paths: readonly string[] }> | undefined
			if (status.dirty && status.head === head) {
				const paths = await dirtyPaths(session, worktree, workspacePath)
				const writer = record.pendingWriter
				const kinds = paths.map(path => conflictEntry(engine, workspacePath, path, { oursRef: '', oursCommit: '', theirsCommit: '' }).kind)
				const categories = [...new Set(kinds.map(kind => scopeOfResource(kind)))]
				const permissions = writer ? await permissionsOfWriter(projectId, writer) : undefined
				const allowed = writer !== null && permissions !== undefined && permitsScopes(permissions, categories)
				if (!allowed) {
					await engine.withLock(() => discardWorktreeChanges(session, worktree, workspacePath))
					discarded = { reason: writer === null ? 'unknown_writer' : 'permission', paths: paths.map(path => path.slice(workspacePath.length + 1)) }
				}
				else {
					await store.recordAuthors(id, { accountId: writer.accountId, via: writer.via, displayName: writer.displayName }, categories as WriteScope[], true)
					adopting = true
					const committed = await commitWorkspace(session, worktree, workspacePath, formatWriteMessage(`specdesk: recover an interrupted write to change set ${id}`, id, writtenBy(writer, categories as WriteScope[])))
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
				const mine = await changedPaths(session, clone, preBase, ours, workspacePath)
				const theirs = new Set(await changedPaths(session, clone, preBase, base, workspacePath))
				// 和同步一樣，雙方改成相同的內容不算衝突（D221），而且以資源為單位（D176）：Asset 有一個檔案衝突時，我方改到的另一個檔案也算衝突。
				const same = await identicalPaths(session, clone, ours, base, mine.filter(path => theirs.has(path)))
				const { conflicted } = expandConflictsToResources({ workspacePath, conflicted: mine.filter(path => theirs.has(path) && !same.has(path)), apply: mine.filter(path => !theirs.has(path)) })
				for (const path of conflicted) pending.push(conflictEntry(engine, workspacePath, path, { oursRef: conflictRef(id, n, 'ours'), oursCommit: ours, theirsCommit: base }))
				syncCount = n
			}
			// 資料庫記著的衝突裡，兩邊的內容已經一樣的一起解除（D547 (6)）。
			const settled = await settledConflictPaths(session, clone, { workspacePath, base, conflicts: mergedConflicts(await store.conflicts(id), pending) })
			const unchanged = pending.length === 0 && (await changedPaths(session, clone, base, head, workspacePath)).length === 0
			return { discarded, fixed: { head, base, syncCount, unchanged, conflicts: pending, settled: [...settled], ...await recordCommittedAuthors(session, clone, record, head, base) } }
		}, () => adopting))
		if ('stale' in outcome && outcome.stale === true) {
			await store.recordLocalStale(projectId, id, { localHead: outcome.localHead, databaseHead: record.headCommit, keptRef: outcome.keptRef, keptRefs: outcome.keptRefs, keptAt: outcome.keptAt, reason: 'older_than_database' })
			throw unavailable()
		}
		if (outcome.discarded) await store.recordDiscarded(projectId, id, { reason: outcome.discarded.reason, paths: [...outcome.discarded.paths] })
		if (outcome.fixed) {
			await store.recordRecovered(projectId, id, { expectedHead: record.headCommit, headCommit: outcome.fixed.head, baseCommit: outcome.fixed.base, syncCount: outcome.fixed.syncCount, conflicts: outcome.fixed.conflicts, settled: outcome.fixed.settled, unknownWriters: outcome.fixed.unknownWriters, unchanged: outcome.fixed.unchanged, sequenceFloor: outcome.fixed.sequenceFloor, reason: 'git and the database disagreed after an interruption' })
			if (outcome.fixed.unknownWriters) diagnostics.warn(`specdesk: change set ${id} of project ${projectId} has writes the database did not know, and nothing says who wrote them or their accounts are not in the database; those people may be able to approve their own writes (D543).`)
			scheduleBackup(projectId, id)
		}
		else if (!outcome.discarded && record.pendingWriter) {
			// 寫入在引擎寫到任何東西之前就中斷：只清掉進行中的紀錄和那次新記下的作者。
			await store.endPendingWrite(id, true)
		}
	}

	/** 記下 `added` 之後的衝突紀錄：同一個路徑的舊紀錄被新的取代。 */
	function mergedConflicts(existing: readonly ChangeSetConflict[], added: readonly Omit<ChangeSetConflict, 'detectedAt'>[]): readonly Omit<ChangeSetConflict, 'detectedAt'>[] {
		const replaced = new Set(added.map(conflict => conflict.path))
		return [...existing.filter(conflict => !replaced.has(conflict.path)), ...added]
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

	async function view(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		await assertState(project.id, 'changeset.read')
		return viewFor(await requireChangeSet(project.id, id, false))
	}

	async function get(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetDetail> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		await assertState(project.id, 'changeset.read')
		const record = await requireChangeSet(project.id, id, false)
		const store = await options.changeSets()
		const repository = await requireRepository(project.id)
		const clone = layoutOf(project.id).clone
		let target: string | null = null
		const { paths, available, pathsRead } = await local(async (session) => {
			// 只讀 clone 裡的一個 ref，不 fetch、不同步；讀不到時當成不知道，詳細頁照樣回應。
			if (record.state === 'open') target = await resolveCommit(session, clone, `refs/remotes/origin/${record.targetBranch}`).catch(() => undefined) ?? null
			if (record.state === 'open' && await resolveCommit(session, clone, changeSetRef(record.id)) === undefined) return { paths: [] as string[], available: false, pathsRead: false }
			// 關閉的變更集（23 §3、27 §7）：已 merge 的用 base 到 merge commit（squash 的樹就是 head 的樹，合併變更集的 Workspace
			// 也換成 head，D86、23 §5.1）；已放棄的用 base 到 head。commit 已經被清掉等原因讀不到時記一筆，標成讀不到，不回報成沒有改到檔案，
			// 詳細頁照樣回應。
			const to = record.state === 'merged' && record.mergedCommit !== null ? record.mergedCommit : record.headCommit
			const changed = await changedPaths(session, clone, record.baseCommit, to, repository.workspacePath).catch((error: unknown) => {
				diagnostics.warn(`specdesk: could not read the files change set ${record.id} (${record.state}) changed from ${record.baseCommit} to ${to}; its detail says the list cannot be read: ${error instanceof ChangeSetGitError ? `(${error.failure}) ${error.detail}` : error instanceof Error ? error.message : String(error)}`)
				return undefined
			})
			return { paths: changed ? changed.map(path => path.slice(repository.workspacePath.length + 1)) : [], available: true, pathsRead: changed !== undefined }
		}).catch(() => ({ paths: [] as string[], available: record.state !== 'open', pathsRead: false }))
		const externalCommits = record.kind === 'merge-change-set'
			? (await store.externalCommits(record.id)).map(item => ({ commit: item.commit, paths: item.paths.map(path => path.slice(repository.workspacePath.length + 1)) }))
			: []
		// 和 `changedPaths` 一樣：讀不到（例如 git 失敗）時這一欄是空的，詳細頁照樣回應。
		const scope = record.kind === 'merge-change-set' && record.state === 'open' && available
			? await reviewPaths(record, repository.workspacePath, clone).then(paths => classified(project.id, repository.workspacePath, paths)).catch(() => [])
			: []
		const overlaps = available ? await overlapsOf(project.id, record.id) : []
		return Object.freeze({ ...await viewFor(record), authors: authorsView(await store.authors(record.id)), changedPaths: paths, changedPathsAvailable: pathsRead, available, overlaps, targetCommit: target, targetMoved: target !== null && target !== record.baseCommit, externalCommits, reviewPaths: scope.map(entry => ({ path: entry.path, category: entry.category })) })
	}

	/**
	 * 唯讀地讀變更集的內容。專案開放寫入時，在寫入閘門裡準備（照 Git 補齊）快取的引擎；封存或認證失效時不補齊（那會
	 * 寫入），另外開一個暫時的引擎只讀。交出去的都是唯讀的檢視。
	 */
	async function read<T>(idOrSlug: string, id: string, actor: ProjectActor, run: (reader: ChangeSetReader) => Promise<T>): Promise<T> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		await assertState(project.id, 'changeset.read')
		const { headCommit } = await requireChangeSet(project.id, id)
		const origin = { projectId: project.id, source: { changeSetId: id }, commit: headCommit }
		const reads = {
			headIndex: (config: WorkspaceIndexConfig) => headIndexOf(project.id, id, config),
			uncommitted: async () => {
				const { workspacePath } = await requireRepository(project.id)
				try { return await options.gitLock.shared(project.id, () => local(async session => (await dirtyPaths(session, worktreeOf(project.id, id), workspacePath)).length > 0)) }
				catch (error) {
					// 看不出來（例如 clone 遺失）：當成有，worktree 的內容照樣讀得到。
					if (error instanceof ChangeSetError && error.code === 'change_set.git_failed') return true
					throw error
				}
			},
		}
		if (await stateAllows(project.id, 'changeset.manage')) {
			const engine = await locks.run(id, () => options.writeGate.shared(project.id, async () => {
				if (!await stateAllows(project.id, 'changeset.manage')) return undefined
				return engineFor(project.id, id)
			}))
			if (engine) return run(readerOf(engine, origin, reads))
		}
		const worktree = worktreeOf(project.id, id)
		if (!existsSync(join(worktree, '.git'))) throw unavailable()
		const context = await options.registry().open(project.id)
		const engine = context.openWorktreeEngine(worktree)
		try { return await run(readerOf(engine, origin, reads)) }
		finally { await engine.close() }
	}

	/** {@link ChangeSetReader.headIndex}：資料庫在這一刻記的 head，從 Git 物件建索引（同一個 tree 走索引的快取）。 */
	async function headIndexOf(projectId: string, id: string, config: WorkspaceIndexConfig): Promise<DerivedIndex> {
		const record = await requireChangeSet(projectId, id)
		const repository = await requireRepository(projectId)
		const clone = layoutOf(projectId).clone
		return options.gitLock.shared(projectId, () => local(async (session) => {
			try { return await buildDerivedIndex(await gitTreeSnapshot(session, clone, { commit: record.headCommit, workspacePath: repository.workspacePath }), config) }
			catch (error) {
				// commit 讀不到（例如 Git 資料遺失、還沒從備份還原）：和讀 worktree 一樣是暫時無法使用。
				if (error instanceof SnapshotReadError) throw unavailable()
				throw error
			}
		}))
	}

	/**
	 * P1-13：從 Git 物件讀變更集的 head（資料庫記的 head，每次寫入都 commit）和比較的基準。只拿 git 鎖的共用（重新 clone 時等待），
	 * 不拿變更集的鎖：commit 不會變，讀的是資料庫在這一刻記的 base 和 head。指定的 `base` 只接受完整的 commit ID（不接受 rev 的寫法），
	 * 要是這個專案 clone 裡的 commit；所有成員都讀得到專案裡所有的變更集（D122），所以不另外限制是哪個分支上的 commit。
	 */
	async function compareIndexes(idOrSlug: string, id: string, actor: ProjectActor, config: WorkspaceIndexConfig, compare: CompareOptions = {}): Promise<ChangeSetComparison> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		await assertState(project.id, 'changeset.read')
		return compareIndexesHeld(project.id, id, config, compare)
	}

	/** {@link compareIndexes} 不檢查身分和專案狀態的版本（P1-14 的影響確認串在服務內部用，呼叫端已經檢查過）。 */
	async function compareIndexesHeld(projectId: string, id: string, config: WorkspaceIndexConfig, compare: CompareOptions = {}): Promise<ChangeSetComparison> {
		const project = { id: projectId }
		const record = await requireChangeSet(project.id, id)
		const repository = await requireRepository(project.id)
		const clone = layoutOf(project.id).clone
		const changeSet = await viewFor(record)
		const invalidBase = (value: string | undefined) => new ChangeSetError('change_set.invalid_base', `The base ${JSON.stringify(value)} is not a commit in this project; give a full commit ID, or leave it out to compare with the target branch (24 §1).`)
		const given = [compare.base, compare.since?.base, compare.since?.head].filter((value): value is string => value !== undefined)
		for (const value of given) if (!isCommitId(value)) throw invalidBase(value)
		return options.gitLock.shared(project.id, () => local(async (session) => {
			const resolve = async (value: string) => {
				const commit = await resolveCommit(session, clone, value)
				if (commit === undefined) throw invalidBase(value)
				return commit
			}
			const baseCommit = compare.base === undefined ? record.baseCommit : await resolve(compare.base)
			const since = compare.since ? { base: await resolve(compare.since.base), head: await resolve(compare.since.head) } : undefined
			try {
				const index = async (commit: string) => buildDerivedIndex(await gitTreeSnapshot(session, clone, { commit, workspacePath: repository.workspacePath }), config)
				const head = await index(record.headCommit)
				const base = await index(baseCommit)
				return {
					changeSet,
					base: { commit: baseCommit, index: base },
					head: { commit: record.headCommit, index: head },
					...(since ? { since: { base: { commit: since.base, index: await index(since.base) }, head: { commit: since.head, index: await index(since.head) } } } : {}),
				}
			}
			catch (error) {
				// commit 讀不到（例如 Git 資料遺失、還沒從備份還原）：和讀 worktree 一樣是暫時無法使用。
				if (error instanceof SnapshotReadError) throw unavailable()
				throw error
			}
		}))
	}

	/**
	 * 合併變更集的核准範圍（23 §5.1〔推得：D127、D180〕）：外部 commit 改到、內容和 base 不同的資源，加上在合併變更集裡寫入過的資源
	 * （重新撰寫）。「寫入過」照內容判斷，不另外記：以資源為單位合併的結果 R 是只有來源改到的路徑（`apply`）採用來源的版本，其他保留
	 * base 的版本；head 和 R 不同的路徑就是寫入過的。唯一的例外照 RFC：衝突採用目的分支的版本（衝突的資源不在 `apply` 裡，R 就是
	 * base 的版本）。把來源的修改改回目的分支的版本也和 R 不同，要核准。R 每次照目前的 base 重新算，目的分支前進、同步之後照樣成立。
	 */
	async function reviewPaths(record: ChangeSetRecord, workspacePath: string, clone: string): Promise<readonly string[]> {
		const external = new Set((await (await options.changeSets()).externalCommits(record.id)).flatMap(item => item.paths))
		return local(async (session) => {
			const changed = await changedPaths(session, clone, record.baseCommit, record.headCommit, workspacePath)
			const source = record.source?.commit
			if (source === undefined) return changed
			const bases = await mergeBases(session, clone, record.baseCommit, source)
			const plan = await planResourceMerge(session, clone, { target: record.baseCommit, source, bases, workspacePath })
			const fromSource = new Set(plan.apply)
			const differs = new Set(changed)
			const candidates = [...new Set([...changed, ...plan.apply])].sort()
			const asMerged = await identicalPaths(session, clone, record.headCommit, source, plan.apply)
			const written = (path: string) => fromSource.has(path) ? !asMerged.has(path) : differs.has(path)
			return candidates.filter(path => written(path) || (external.has(path) && differs.has(path)))
		})
	}

	/**
	 * 合併變更集的核准範圍（{@link reviewPaths}），寫成 Workspace 裡的相對路徑（P1-14：22 §3「合併變更集只看重新撰寫的資源」）；一般的
	 * 變更集是 undefined（整個 base 到 head 都算）。
	 */
	async function reviewedPaths(projectId: string, record: ChangeSetRecord): Promise<readonly string[] | undefined> {
		if (record.kind !== 'merge-change-set') return undefined
		const repository = await requireRepository(projectId)
		const prefix = `${repository.workspacePath}/`
		return (await reviewPaths(record, repository.workspacePath, layoutOf(projectId).clone)).flatMap(path => path.startsWith(prefix) ? [path.slice(prefix.length)] : [])
	}

	async function changedCategories(projectId: string, record: ChangeSetRecord): Promise<Readonly<{ categories: readonly ContentCategory[]; unclassified: readonly string[]; assets?: boolean }>> {
		const repository = await requireRepository(projectId)
		const clone = layoutOf(projectId).clone
		// 合併變更集的 head 和 base 相同時也要算：把來源的修改全部改回目的分支的版本也是寫入（{@link reviewPaths}）。
		const paths = record.kind === 'merge-change-set'
			? await reviewPaths(record, repository.workspacePath, clone)
			: record.baseCommit === record.headCommit
				? []
				: await local(session => changedPaths(session, clone, record.baseCommit, record.headCommit, repository.workspacePath))
		if (paths.length === 0) return { categories: [], unclassified: [] }
		const entries = await classified(projectId, repository.workspacePath, paths)
		const categories = new Set(entries.flatMap(entry => entry.category === null ? [] : [entry.category]))
		// Asset 的檔案需要 0 位核准（D249）：不算進任何分類，也不算對不到分類（fail closed 只留給其他檔案）。
		return { categories: CONTENT_CATEGORIES.filter(category => categories.has(category)), unclassified: entries.filter(entry => entry.category === null && !entry.asset).map(entry => entry.path), ...(entries.some(entry => entry.asset) ? { assets: true } : {}) }
	}

	/**
	 * repo 裡的路徑對應的 Workspace 相對路徑和分類（D130；對不到分類時是 null，Asset 的檔案另外標出來，D154）。資源種類只看路徑和登記的集合（每個 worktree 都一樣），
	 * 用專案主要 worktree 的引擎分類，不開變更集的引擎。
	 */
	async function classified(projectId: string, workspacePath: string, paths: readonly string[]): Promise<readonly Readonly<{ path: string; category: ContentCategory | null; asset: boolean }>[]> {
		if (paths.length === 0) return []
		const engine = (await options.registry().open(projectId)).persistence
		return paths.map((path) => {
			const entry = conflictEntry(engine, workspacePath, path, { oursRef: '', oursCommit: '', theirsCommit: '' })
			return { path: entry.path, category: categoryOfResource(entry.kind) ?? null, asset: isAssetResource(entry.kind) }
		})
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
			// Asset 的內容是二進位檔，不當成文字回傳（只回傳存不存在）；兩個版本的中繼資料在 `asset.json` 那一列。
			const limit = isAssetContentPath(row.path) ? -1 : CONFLICT_FILE_MAX_BYTES
			const ours = await readCommittedFile(session, clone, row.oursCommit, repoPath, limit)
			const theirs = await readCommittedFile(session, clone, row.theirsCommit, repoPath, limit)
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

	/**
	 * 目標分支：沒給時是預設目標（D83）：專案預設分支上 Workspace 設定的預設目標分支（D166，`defaultTargetBranch`）；
	 * 未初始化的專案還沒有 Workspace 設定，用 repo 的預設分支（23 §2 第 1.6 點）。
	 */
	async function chooseTarget(project: ProjectView, raw: unknown): Promise<string> {
		const repository = await requireRepository(project.id)
		const defaultBranch = repository.defaultBranchOverride ?? repository.defaultBranch
		const implicit = raw === undefined || raw === null || raw === ''
		const configured = implicit && project.phase !== 'uninitialized' ? await options.defaultTargetBranch?.(project.id) : undefined
		const target = implicit ? (configured !== undefined ? normalizeTarget(configured) : defaultBranch) : normalizeTarget(raw)
		if (target === null) throw new ChangeSetError('change_set.invalid_target', 'The project has no default branch yet; name the target branch.')
		// 未初始化的專案還沒有 Workspace 設定，允許的目標分支只有預設分支（23 §2 第 6 點）。
		if (project.phase === 'uninitialized' && target !== defaultBranch)
			throw new ChangeSetError('change_set.invalid_target', `The repository has no Workspace yet, so the only allowed target branch is the default branch ${defaultBranch} (23 §2).`)
		// 變更集只能 merge 到長期分支（23 §5.1〔推得：D83〕），長期分支清單以專案預設分支上的版本為準（D166）。
		if (project.phase !== 'uninitialized' && options.longLivedBranches) {
			const longLived = await options.longLivedBranches(project.id)
			if (!matchesAnyBranchPattern(longLived, target))
				throw new ChangeSetError('change_set.not_long_lived', `${target} is not a long-lived branch in the Workspace settings on the project's default branch (${longLived.join(', ')}; D83), so a change set cannot target it.`)
		}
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
				await addWorktree(session, clone, worktree, commit, context.persistence.workspacePath)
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

	async function openMergeChangeSet(projectId: string, input: Parameters<ChangeSetService['openMergeChangeSet']>[1]): Promise<ChangeSetView> {
		const id = generateUuidV7()
		const title = normalizeTitle(input.title)
		return guarded(projectId, id, 'changeset.manage', async () => {
			const clone = layoutOf(projectId).clone
			const worktree = worktreeOf(projectId, id)
			const context = await options.registry().open(projectId)
			const repository = await requireRepository(projectId)
			const n = 1
			await options.gitLock.shared(projectId, () => local(async (session) => {
				await updateRefs(session, clone, [
					{ ref: changeSetRef(id), commit: input.head },
					{ ref: baseRef(id), commit: input.base },
					// 衝突的雙方版本都在 Git ref 裡（D176）：我方是來源 commit，對方是 base（目的分支）。
					...(input.conflicts.length > 0 ? [{ ref: conflictRef(id, n, 'ours'), commit: input.source.commit }, { ref: conflictRef(id, n, 'base'), commit: input.mergeBase ?? input.base }] : []),
				])
				await addWorktree(session, clone, worktree, input.head, repository.workspacePath)
				await removeStaleState(context, worktree)
			}))
			const conflicts = input.conflicts.map(path => conflictEntry(context.persistence, repository.workspacePath, path, { oursRef: conflictRef(id, n, 'ours'), oursCommit: input.source.commit, theirsCommit: input.base }))
			let record: ChangeSetRecord
			try {
				record = await (await options.changeSets()).create({
					id,
					projectId,
					title,
					targetBranch: input.targetBranch,
					baseCommit: input.base,
					headCommit: input.head,
					createdBy: input.createdBy,
					// D222：沒有衝突、只因為外部 commit 而開的一開始就是「可以審查」；有衝突時是草稿。
					merge: { sourceBranch: input.source.branch, sourceCommit: input.source.commit, externalCommits: input.externalCommits, conflicts, syncCount: conflicts.length > 0 ? n : 0, ready: conflicts.length === 0 },
				}, input.audit)
			}
			catch (error) {
				await removeGitData(projectId, id).catch(() => {})
				throw error
			}
			scheduleBackup(projectId, id)
			return viewFor(record)
		})
	}

	async function rename(idOrSlug: string, id: string, rawTitle: unknown, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		const title = normalizeTitle(rawTitle)
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			requireTokenAuthorRight(who, 'Changing the title of a change set', true)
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
			requireTokenAuthorRight(who, 'Marking a change set ready for review', false)
			const record = await requireChangeSet(project.id, id)
			const store = await options.changeSets()
			const author = (await store.authors(id)).some(item => item.accountId === who.identity.accountId)
			if (record.createdBy.accountId !== who.identity.accountId && !author)
				throw new ProjectError('auth.scope_denied', 'Only the change set\'s author (its creator or someone who wrote to it) marks it ready for review (D132).', { requiredKeys: [] })
			return viewFor(await store.markReady(project.id, id, who.audit))
		})
	}

	// ---- 寫入 ----

	function normalizeCategories(raw: readonly string[]): readonly WriteScope[] {
		const categories = [...new Set(raw)]
		if (categories.length === 0 || categories.some(category => category !== ASSET_WRITE_SCOPE && !(CONTENT_CATEGORIES as readonly string[]).includes(category)))
			throw new ChangeSetError('change_set.invalid_categories', `A write names the categories it writes, from ${CONTENT_CATEGORIES.join(', ')} (D130), or ${ASSET_WRITE_SCOPE} for Assets (D154).`)
		return categories as WriteScope[]
	}

	/** 實際寫到的資源推出的範圍（分類或 Asset）；對不到的資源丟出 `change_set.unknown_resource`。 */
	function categoriesOfChanges(changes: readonly CommittedResourceChange[]): readonly WriteScope[] {
		const categories = new Set<WriteScope>()
		for (const change of changes) {
			const category = scopeOfResource(change.kind)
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
		await reconcileCached(projectId, id, engine, true)
		return requireChangeSet(projectId, id)
	}

	/**
	 * 一次寫入失敗：worktree 和 ref 回到寫入之前的 head，刪掉那次新記下的作者、清掉進行中的紀錄，所以回報失敗的寫入之後不會
	 * 變成內容。還原本身失敗時丟掉快取的引擎，下一次開啟時照 Git 補齊，那次寫入可能就在那時變成內容。回傳要丟給呼叫端的錯誤：沒有還原成功、
	 * 原本的錯誤又說什麼都沒改時，換成請人重新讀取的。
	 */
	async function rollbackWrite(projectId: string, id: string, engine: FileNativePersistence, previous: string, committed: string | undefined, cause: unknown): Promise<unknown> {
		const clone = layoutOf(projectId).clone
		const workspacePath = (await requireRepository(projectId)).workspacePath
		try {
			await local(async (session) => {
				if (committed !== undefined && await resolveCommit(session, clone, changeSetRef(id)) === committed)
					await updateRefs(session, clone, [{ ref: changeSetRef(id), commit: previous, expected: committed }])
				await engine.withLock(async () => {
					await resetWorktree(session, worktreeOf(projectId, id), previous, workspacePath)
					await discardWorktreeChanges(session, worktreeOf(projectId, id), workspacePath)
				})
			})
			await (await options.changeSets()).endPendingWrite(id, true)
			return cause
		}
		catch (error) {
			diagnostics.warn(`specdesk: could not roll back a failed write to change set ${id}; it is reconciled from Git next time: ${error instanceof Error ? error.message : String(error)}`)
			await closeEngine(projectId, id)
			return saysUnchanged(cause) ? halfDone(`${reasonOf(cause)} The write could not be rolled back, so it may still become part of the change set.`) : cause
		}
	}

	/**
	 * 把 worktree 的變更 commit 起來、記成一次寫入（呼叫端持有變更集的鎖、寫入閘門和 git 鎖）。commit、條件式的 `update-ref`
	 * 和資料庫的寫入序號是一個單位：任何一步失敗都照 {@link rollbackWrite} 還原，回報失敗的寫入不會之後才變成內容；還原不了時錯誤訊息會說。
	 * 沒有改到任何東西時回傳 undefined。
	 */
	async function commitWrite(projectId: string, id: string, engine: FileNativePersistence, record: ChangeSetRecord, input: Readonly<{ categories: readonly WriteScope[]; resolved: (changes: readonly CommittedResourceChange[]) => Promise<readonly string[]>; changes: readonly CommittedResourceChange[]; actor: AuditActor; writtenBy: readonly WriteAuthor[]; acceptedTarget?: boolean }>): Promise<ChangeSetRecord | undefined> {
		const repository = await requireRepository(projectId)
		const clone = layoutOf(projectId).clone
		let committed: string | undefined
		try {
			await options.beforeWriteCommit?.(id)
			committed = await local(session => commitWorkspace(session, worktreeOf(projectId, id), repository.workspacePath, formatWriteMessage(`specdesk: write to change set ${id} (sequence ${record.writeSequence + 1})`, id, input.writtenBy)))
			if (committed) await local(session => updateRefs(session, clone, [{ ref: changeSetRef(id), commit: committed!, expected: record.headCommit }]))
			await options.afterWriteCommit?.(id)
			const resolved = await input.resolved(input.changes)
			if (committed === undefined && resolved.length === 0) return undefined
			return await (await options.changeSets()).recordWrite(projectId, id, { headCommit: committed ?? record.headCommit, resolved, categories: input.categories, ...(input.acceptedTarget ? { acceptedTarget: true } : {}) }, input.actor)
		}
		catch (error) {
			throw await rollbackWrite(projectId, id, engine, record.headCommit, committed, error)
		}
	}

	async function write<T>(idOrSlug: string, id: string, actor: ProjectActor, request: WriteRequest<T>): Promise<WriteOutcome<T>> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		const declared = normalizeCategories(request.categories)
		let previousHead: string | undefined
		return guarded(project.id, id, writeOperation(declared), async () => {
			const who = await resolveActor(project.id, actor)
			requireCategories(who, declared)
			await requireChangeSet(project.id, id)
			const engine = await engineFor(project.id, id)
			const store = await options.changeSets()
			return options.gitLock.shared(project.id, async () => {
				const record = await assertWritable(project.id, id, engine)
				previousHead = record.headCommit
				const conflictRows = await store.conflicts(id)
				const context: WriteContext = { conflicts: conflictRows.map(conflict => ({ path: conflict.path, kind: conflict.kind, key: conflict.key })) }
				const declaredInserted = await store.recordAuthors(id, who.identity, declared, true)
				const changes: CommittedResourceChange[] = []
				const stop = engine.onCanonicalCommit(committed => changes.push(...committed))
				let result: T
				let derived: readonly WriteScope[]
				try {
					result = await request.run(engine, context)
					stop()
					// 照實際寫到的資源判斷權限和狀態（22 §1.1、29 §8）。
					derived = categoriesOfChanges(changes)
					requireCategories(who, derived)
					if (derived.length > 0) await assertState(project.id, writeOperation(derived))
				}
				catch (error) {
					stop()
					throw await rollbackWrite(project.id, id, engine, record.headCommit, undefined, error)
				}
				if (changes.length === 0) {
					await store.endPendingWrite(id, true)
					return { result, written: false, changeSet: await viewFor(record) }
				}
				await store.recordAuthors(id, who.identity, derived, true)
				await store.removeAuthors(id, who.identity, declaredInserted.filter(category => !derived.includes(category as WriteScope)))
				const updated = await commitWrite(project.id, id, engine, record, {
					categories: derived,
					changes,
					actor: who.audit,
					writtenBy: writtenBy(who.identity, derived),
					resolved: async touched => (await store.conflicts(id)).filter(conflict => touched.some(change => change.kind === conflict.kind && change.key === conflict.key)).map(conflict => conflict.path),
				})
				if (!updated) {
					await store.endPendingWrite(id, true)
					return { result, written: false, changeSet: await viewFor(record) }
				}
				scheduleBackup(project.id, id)
				return { result, written: true, changeSet: await viewFor(updated), commits: { before: record.headCommit, after: updated.headCommit } }
			})
		}).then(async (outcome) => {
			if (outcome.written) await runAfterWrite(project.id, id, actor, previousHead)
			return outcome
		})
	}

	/** 寫入之後（放開變更集的鎖之後）的 {@link ChangeSetServiceOptions.afterWrite}：錯誤只記 log。 */
	async function runAfterWrite(projectId: string, id: string, actor: ProjectActor, previousHead?: string): Promise<void> {
		if (!options.afterWrite) return
		try { await options.afterWrite(projectId, id, actor, previousHead) }
		catch (error) {
			diagnostics.warn(`specdesk: the follow-up after a write to change set ${id} failed: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	/** 同步或改目標之後（放開變更集的鎖之後）的 {@link ChangeSetServiceOptions.afterSync}：錯誤只記 log。 */
	async function runAfterSync(projectId: string, id: string, actor: ProjectActor | undefined): Promise<void> {
		if (!options.afterSync) return
		try { await options.afterSync(projectId, id, actor) }
		catch (error) {
			diagnostics.warn(`specdesk: the follow-up after syncing change set ${id} failed: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	async function acceptTarget(idOrSlug: string, id: string, input: Readonly<{ path: unknown }>, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		const path = typeof input.path === 'string' ? input.path : ''
		const view = await acceptTargetLocked(project.id, id, path, actor)
		// 採用目標分支的版本會帶進目標分支的內容：不用快速判斷，完整檢查一次（目標分支帶進來的新原因也要開影響確認串）。
		await runAfterWrite(project.id, id, actor)
		return view
	}

	function acceptTargetLocked(projectId: string, id: string, path: string, actor: ProjectActor): Promise<ChangeSetView> {
		const project = { id: projectId }
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			await requireChangeSet(project.id, id)
			const store = await options.changeSets()
			const rows = await store.conflicts(id)
			const conflict = rows.find(item => item.path === path)
			if (!conflict) throw new ChangeSetError('change_set.no_conflict', `${JSON.stringify(path)} is not a conflicted resource of this change set.`)
			// 以資源為單位（D176）：Asset 的 `asset.json` 和 `content` 是同一個資源，採用目標的版本時兩個衝突一起解決，不會留下一半。
			const paths = isAssetResource(conflict.kind) ? rows.filter(item => item.kind === conflict.kind && item.key === conflict.key).map(item => item.path) : [path]
			// 引擎認得的資源要有那個分類的撰寫權限（Asset 是任何一個分類的撰寫權限，D154）；不屬於任何資源的檔案（`file`）不知道分類，
			// 有任何撰寫權限就能採用目標的版本，作者記成不知道分類（`*`，算作每個分類的作者）。
			const category = scopeOfResource(conflict.kind)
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
					await engine.withLock(() => local(async (session) => {
						for (const item of paths) await takeFileFrom(session, worktreeOf(project.id, id), record.baseCommit, `${repository.workspacePath}/${item}`, repository.workspacePath)
					}))
				}
				catch (error) {
					throw await rollbackWrite(project.id, id, engine, record.headCommit, undefined, error)
				}
				const updated = await commitWrite(project.id, id, engine, record, { categories: category ? [category] : [], changes: [], actor: who.audit, writtenBy: writtenBy(who.identity, [authored]), resolved: async () => paths, acceptedTarget: true })
				scheduleBackup(project.id, id)
				return viewFor(updated!)
			})
		})
	}

	// ---- 放棄 ----

	/** 刪掉變更集在本機的 Git 資料：worktree、ref、儲存引擎的狀態目錄。備份鏈的 ref 留給刪除遠端備份用。 */
	async function removeGitData(projectId: string, id: string): Promise<void> {
		options.afterRemoved?.(id)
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
		await clearRebuildJournal(layoutOf(projectId).root, id)
		await clearDiscarded(layoutOf(projectId).root, id)
		if (stateDirectory) await rm(stateDirectory, { recursive: true, force: true, maxRetries: 3 })
	}

	async function abandon(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		const record = await guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			requireTokenAuthorRight(who, 'Abandoning a change set', true)
			const current = await requireChangeSet(project.id, id)
			if (current.createdBy.accountId !== who.identity.accountId && !who.permissions.includes('changeset.merge'))
				throw new ProjectError('auth.scope_denied', 'Only the change set\'s creator or someone with `changeset.merge` can abandon it (23 §3).', { requiredKeys: ['changeset.merge'] })
			return (await options.changeSets()).close(project.id, id, 'abandoned', who.audit, {}, await closingCategories({ changedCategories }, project.id, current))
		}, {
			// merge 的結果不明時也可以放棄（D219）：內容都在記下的 commit 裡；merge 的紀錄留著，之後發現落地了就改成已 merge。
			allowPendingMerge: true,
		})
		await locks.run(id, async () => {
			cancelBackup(id)
			forgetBackupDenied(id)
			try { await removeGitData(project.id, id) }
			catch (error) { diagnostics.warn(`specdesk: could not remove the local Git data of abandoned change set ${id}: ${error instanceof Error ? error.message : String(error)}`) }
		}).catch((error: unknown) => {
			// 已經放棄了，不能回「沒有開始」：等不到鎖時由之後的 fetch 清掉（{@link sweepOrphans}）。
			if (!isPersistenceBusyError(error)) throw error
			diagnostics.warn(`specdesk: could not remove the local Git data of abandoned change set ${id} yet; it is removed after a later fetch: ${error instanceof Error ? error.message : String(error)}`)
		})
		// 放棄後刪除遠端備份（D87），排在進行中的備份之後；刪不掉的在之後的 fetch 後重試。
		await enqueueBackupWork(project.id, id, () => deleteBackup(project.id, id)).catch(() => false)
		return viewFor(await requireChangeSet(project.id, record.id, false))
	}

	// ---- 同步和改目標 ----

	/**
	 * 把變更集 replay 到目標分支目前的 commit（D176）。呼叫端持有變更集的鎖、在寫入閘門裡檢查過狀態。目標沒有前進時不開引擎，
	 * 只看有沒有衝突已經可以解除（{@link settleConflicts}）。worktree 有沒有 commit 的變更時先補 commit，不在 reset 時丟掉。
	 */
	async function syncLocked(projectId: string, id: string, actor: AuditActor, syncOptions: Readonly<{ prepare?: boolean }> = {}): Promise<ChangeSetRecord> {
		const current = await requireChangeSet(projectId, id)
		// merge 的結果還沒確定（P0-13）：先照遠端 Git 確定，不同步（目標分支上可能已經有它的 merge，同步會把它當成衝突）。
		if (current.mergePending !== null) return current
		const onto = await local(session => targetCommit(session, projectId, current.targetBranch))
		// 目標沒有前進：不開引擎（P0-13 的 merge 例外，它要先照 Git 補齊資料庫）。
		if (onto === current.baseCommit && syncOptions.prepare !== true) return settleConflicts(current, actor)
		const engine = await engineFor(projectId, id, syncOptions.prepare === true)
		let record = await requireChangeSet(projectId, id)
		if (onto === record.baseCommit) return settleConflicts(record, actor)
		const repository = await requireRepository(projectId)
		const workspacePath = repository.workspacePath
		const worktree = worktreeOf(projectId, id)
		const dirty = await local(async session => (await worktreeStatus(session, worktree, workspacePath)).dirty)
		if (dirty) {
			await reconcileCached(projectId, id, engine)
			record = await requireChangeSet(projectId, id)
		}
		const clone = layoutOf(projectId).clone
		// 開始移動 ref 之後（包括移動本身失敗，不知道成功了沒有）。
		let refsMoved = false
		try {
			return await syncRefsAndRecord()
		}
		catch (error) {
			// ref 可能已經移動、資料庫還沒記到（例如資料庫暫時失敗）：丟掉快取的引擎，下一次開啟時照 Git 補齊，不讓之後的寫入卡住。
			if (refsMoved) await closeEngine(projectId, id)
			throw error
		}

		async function syncRefsAndRecord(): Promise<ChangeSetRecord> {
		// 同步把之前的寫入壓成一個 commit：寫入者照資料庫的寫入紀錄帶過去（D543）。
		const authors = await (await options.changeSets()).authors(id)
		const open = await (await options.changeSets()).conflicts(id)
		const outcome = await options.gitLock.shared(projectId, () => local(async (session) => {
			const mine = await changedPaths(session, clone, record.baseCommit, record.headCommit, workspacePath)
			const theirs = new Set(await changedPaths(session, clone, record.baseCommit, onto, workspacePath))
			// 雙方把同一個資源改成相同的內容不算衝突，也不用再套用（新的 base 已經是這個內容，D221）。
			const same = await identicalPaths(session, clone, record.headCommit, onto, mine.filter(path => theirs.has(path)))
			// 以資源為單位（D176）：多檔的資源（Asset 的中繼資料和內容）有一個檔案衝突時，我方只改到的其他檔案也算衝突、保留目標分支的
			// 版本，不會留下一半是我方、一半是目標分支的資源。
			const { conflicted, apply } = expandConflictsToResources({ workspacePath, conflicted: mine.filter(path => theirs.has(path) && !same.has(path)), apply: mine.filter(path => !theirs.has(path)) })
			const head = await replayOnto(session, clone, { onto, head: record.headCommit, apply, message: formatWriteMessage(`specdesk: sync change set ${id} onto ${record.targetBranch} ${onto}`, id, authors) })
			const n = record.syncCount + 1
			const conflicts = conflicted.map(path => conflictEntry(engine, workspacePath, path, { oursRef: conflictRef(id, n, 'ours'), oursCommit: record.headCommit, theirsCommit: onto }))
			// 之前的衝突裡，兩邊的內容已經一樣的自動解除（D547 (6)）：head 在衝突的路徑保留目標分支的版本，所以內容不用改。
			const settled = await settledConflictPaths(session, clone, { workspacePath, base: onto, conflicts: mergedConflicts(open, conflicts) })
			refsMoved = true
			await updateRefs(session, clone, [
				{ ref: changeSetRef(id), commit: head, expected: record.headCommit },
				{ ref: baseRef(id), commit: onto },
				...(conflicted.length > 0 ? [{ ref: conflictRef(id, n, 'ours'), commit: record.headCommit }, { ref: conflictRef(id, n, 'base'), commit: record.baseCommit }] : []),
			])
			await options.afterSyncRefs?.(id)
			await engine.withLock(() => resetWorktree(session, worktree, head, workspacePath))
			return { head, conflicts, settled: [...settled] }
		}, () => refsMoved))
		const updated = await (await options.changeSets()).recordSync(projectId, id, { baseCommit: onto, headCommit: outcome.head, conflicts: outcome.conflicts, consumedSync: outcome.conflicts.length > 0, settled: outcome.settled }, actor)
		scheduleBackup(projectId, id)
		return updated
		}
	}

	/**
	 * 目標沒有前進時，解除兩邊的內容已經一樣的衝突（D547 (6)）：這條規則之前留下的、資料庫比 Git 舊或從備份重建時補回來的。
	 * 呼叫端持有變更集的鎖、在寫入閘門裡，而且 `record` 的 base 就是目標分支目前的 commit。沒有可以解除的時什麼都不記。
	 */
	async function settleConflicts(record: ChangeSetRecord, actor: AuditActor): Promise<ChangeSetRecord> {
		const { projectId, id } = record
		const store = await options.changeSets()
		const conflicts = await store.conflicts(id)
		if (conflicts.length === 0) return record
		const { workspacePath } = await requireRepository(projectId)
		const settled = await options.gitLock.shared(projectId, () => local(session => settledConflictPaths(session, layoutOf(projectId).clone, { workspacePath, base: record.baseCommit, conflicts })))
		if (settled.size === 0) return record
		const updated = await store.recordSync(projectId, id, { baseCommit: record.baseCommit, headCommit: record.headCommit, conflicts: [], consumedSync: false, settled: [...settled] }, actor)
		scheduleBackup(projectId, id)
		return updated
	}

	/**
	 * 照使用者的要求改之前先 fetch（不持有任何鎖）。fetch 失敗時照最近一次 fetch 的結果做；等了太久還沒有結果時不做，回明確的錯誤：
	 * 這時不知道遠端是什麼樣子，也不讓呼叫端一直等。
	 */
	async function fetchFirst(projectId: string): Promise<void> {
		const fetched = await options.fetchNow?.(projectId).catch(() => undefined)
		if (fetched && !fetched.fetched && fetched.reason === 'failed' && fetched.timedOut === true)
			throw new ChangeSetError('change_set.git_failed', 'Fetching the repository first is taking too long, so nothing was changed; try again later.')
	}

	async function sync(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		requireAnyWrite(await resolveActor(project.id, actor), 'Syncing a change set')
		await requireChangeSet(project.id, id)
		await assertState(project.id, 'changeset.manage')
		// 先 fetch；fetch 失敗時照最近一次 fetch 的結果同步。
		await fetchFirst(project.id)
		const view = await guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			requireAnyWrite(who, 'Syncing a change set')
			return viewFor(await syncLocked(project.id, id, who.audit))
		})
		await runAfterSync(project.id, id, actor)
		return view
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
		await fetchFirst(project.id)
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			requireAnyWrite(who, 'Retargeting a change set')
			const record = await requireChangeSet(project.id, id)
			if (record.kind === 'merge-change-set') throw new ChangeSetError('change_set.merge_change_set_retarget', `A merge change set merges ${record.source?.branch ?? 'its source'} into ${record.targetBranch}; it cannot change its target branch (23 §5.1). Abandon it and run the branch merge you want instead.`)
			const chosen = await chooseTarget(await requireProject(project.id), target)
			if (chosen === record.targetBranch) throw new ChangeSetError('change_set.same_target', `The change set already targets ${chosen}.`)
			// 記下新的目標之前先拿一次 git 鎖：重新 clone 占著太久時在這裡就停，什麼都沒改（D544 (3)）。
			await options.gitLock.shared(project.id, () => local(session => targetCommit(session, project.id, chosen)))
			// 變更集的 Git 資料不見、讀不到或補齊失敗時也在這裡停，照原本的錯誤回（D580 (3)）。引擎自己拿 git 鎖，所以不能包在上面那次裡面。
			await engineFor(project.id, id, true)
			await (await options.changeSets()).retarget(project.id, id, chosen, who.audit)
			try { return await viewFor(await syncLocked(project.id, id, who.audit)) }
			catch (error) {
				// 目標已經改了，只是內容還沒搬過去（或不知道搬了沒有）：不說「什麼都沒改」。之後的 fetch 或同步會接著做。
				if (!(error instanceof ChangeSetError) && !isPersistenceBusyError(error)) throw error
				throw halfDone(`The change set now targets ${chosen}, but moving its content there failed or was not confirmed; syncing it again finishes this once the cause is gone. ${reasonOf(error)}`)
			}
		}).then(async (view) => {
			await runAfterSync(project.id, id, actor)
			return view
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
	async function remoteOf(projectId: string): Promise<Readonly<{ record: RepositoryRecord; target: RemoteTarget; material: GitCredentialMaterial; stamp: ConnectionStamp | undefined; kind: BackupRefKind | null }>> {
		const repositories = await options.repositories()
		const stamp = await repositories.connectionStamp(projectId)
		const record = await requireRepository(projectId)
		const remote = parseStoredRemote(record, remoteContext)
		const material = await repositories.credentialMaterial(projectId, record)
		return { record, target: { url: remote.gitUrl, local: remote.local }, material, stamp, kind: record.backupRefKind }
	}

	/** 遠端備份的 ref（照 G0 定下的種類）；G0 沒有定下種類時從來沒有備份，丟出 `change_set.backups_disabled`，不猜成 `ref`。 */
	function backupRefOf(remote: Readonly<{ kind: BackupRefKind | null }>, id: string): string {
		if (remote.kind === null) throw backupsDisabled()
		return remoteBackupRef(remote.kind, id)
	}

	function backupsDisabled(): ChangeSetError {
		return new ChangeSetError('change_set.backups_disabled', 'Change set backups are turned off for this project, or its repository has no backup ref kind yet.')
	}

	/** 遠端備份 ref 的前綴；沒有定下種類時是 undefined（沒有任何備份）。 */
	function backupPrefixOf(remote: Readonly<{ kind: BackupRefKind | null }>): string | undefined {
		return remote.kind === null ? undefined : remote.kind === 'ref' ? changeSetRef('') : remoteBackupRef('branch', '')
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
		// 認證通過、但沒有寫入權限（D227）：再試也一樣，給設定指引。
		if (failure.failure === 'push_denied') return new ChangeSetError('change_set.git_failed', 'The Git host accepted the service\'s credentials but refused the push because they cannot push to this repository; the project\'s credentials stay valid (D227). Give the deploy key write access, or use a token that can push (on GitLab, a project access token with write_repository), then back up again.')
		return new ChangeSetError('change_set.git_failed', `Reaching the Git host failed (${failure.failure}); try again later.`)
	}

	/**
	 * 備份的訊息（trailer），簽之前確認讀回來和寫進去的一樣（ID、標題、建立者、寫入序號、每個衝突的路徑都解析得出來，
	 * D210）：讀不回來的不簽、不推，否則重建時會一直讀不到自己的備份。
	 */
	function backupMessageLimit(): number {
		return options.backupMessageMaxBytes ?? BACKUP_MESSAGE_MAX_BYTES
	}

	async function backupMessageOf(record: ChangeSetRecord, conflicts: readonly ChangeSetConflict[]): Promise<string | undefined> {
		const metadata = await metadataOf(record, conflicts)
		const message = formatBackupMessage(metadata)
		// 太大的訊息簽好推上去也讀不回來（{@link BACKUP_COMMIT_MAX_BYTES}，重建時當成壞掉的備份、內容丟失，D208）：不簽、不推，記下來。
		const bytes = Buffer.byteLength(message, 'utf8')
		if (bytes > backupMessageLimit()) {
			diagnostics.warn(`specdesk: the backup records of change set ${record.id} are ${bytes} bytes, more than the ${backupMessageLimit()} a backup can hold, so it is not backed up; merge or split the change set.`)
			return undefined
		}
		const parsed = parseBackupMessage(message)
		const same = parsed !== undefined && parsed.changeSetId === metadata.changeSetId && parsed.targetBranch === metadata.targetBranch && parsed.baseCommit === metadata.baseCommit
			&& parsed.createdBy.accountId === metadata.createdBy.accountId && parsed.sequence === metadata.sequence
			&& parsed.source?.branch === metadata.source?.branch && parsed.source?.commit === metadata.source?.commit
			&& parsed.conflicts.length === metadata.conflicts.length && parsed.conflicts.every((conflict, index) => conflict.path === metadata.conflicts[index]!.path && conflict.oursCommit === metadata.conflicts[index]!.oursCommit)
		if (!same) {
			diagnostics.warn(`specdesk: the backup records of change set ${record.id} do not read back the same, so it is not backed up.`)
			return undefined
		}
		return message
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
			sequence: record.writeSequence,
			...(record.source ? { source: record.source } : {}),
		}
	}

	/** 用專案的認證開 git session；本機的 git 失敗（例如輸出太大）變成 `change_set.git_failed`，不是沒有型別的錯誤。 */
	async function remoteSession<T>(material: GitCredentialMaterial, work: (session: GitSession) => Promise<T>): Promise<T> {
		try {
			return await withGitSession(material, work, await gitOptions())
		}
		catch (error) {
			if (error instanceof ChangeSetGitError && error.localConfiguration) throw localConfigurationError(error.detail)
			if (error instanceof ChangeSetGitError) {
				diagnostics.warn(`specdesk: a change set git operation failed (${error.failure}): ${error.detail}`)
				throw new ChangeSetError('change_set.git_failed', `${error.message} Try again later.`)
			}
			throw error
		}
	}

	/**
	 * 備份 commit 的內容：樹是 head，parent 是 head、還沒解的衝突的我方版本和上一個備份（呼叫端持有 git 鎖）。回傳新的
	 * commit 和建立之前的備份鏈（`previous`）。
	 */
	async function buildBackupCommit(session: GitSession, projectId: string, record: ChangeSetRecord, rows: readonly ChangeSetConflict[], message: string): Promise<Readonly<{ commit: string; previous: string | undefined }> | undefined> {
		const clone = layoutOf(projectId).clone
		if (await resolveCommit(session, clone, changeSetRef(record.id)) !== record.headCommit) return undefined
		// 合併變更集的來源 commit 也是備份 commit 的 parent（22 §4.1〔推得：D128、D184〕）：還原時它一定在 Git 物件裡。
		const ours = [...rows.map(row => row.oursCommit), ...(record.source ? [record.source.commit] : [])]
		for (const commit of ours) if (await resolveCommit(session, clone, commit) === undefined) return undefined
		const chain = await resolveCommit(session, clone, backupChainRef(record.id))
		// 本機的備份鏈不見了（例如被搬開）：接在資料庫記的、自己推過的備份後面，推上去照樣是 fast-forward，不誤判成分歧。
		let previous = chain
		for (const recorded of [record.backupPendingCommit, record.backupCommit]) {
			if (previous === undefined && recorded !== null) previous = await resolveCommit(session, clone, recorded)
		}
		const signer = await projectSigner(projectId, options.backupSigner)
		const commit = await createBackupCommit(session, clone, { head: record.headCommit, ours, ...(previous ? { previous } : {}), message: (tree, parents) => signBackupMessage(signer, message, tree, parents) })
		// 推之前先移動本機的備份鏈：推了但崩潰時，下一個備份照樣是它的後代。
		await updateRefs(session, clone, [{ ref: backupChainRef(record.id), commit, expected: chain ?? null }])
		return { commit, previous }
	}

	/**
	 * 遠端的備份 commit 是不是這個服務自己推的（23 §3 第 7 點〔共識：D210〕、〔推得：D87、D210〕）：簽章用目前或舊的金鑰
	 * 驗得過，trailer 完整，而且是這個 ID 的備份。只是自己備份鏈的後代不算：有 push 權限的人可以接一個改過內容、抄了
	 * trailer 的 commit。呼叫端已經把 `commit` fetch 進 clone。
	 */
	async function isOwnSignedBackup(session: GitSession, projectId: string, clone: string, id: string, commit: string, recordedSequence: number | null): Promise<boolean> {
		const size = await objectSize(session, clone, commit)
		if (size === undefined || size > BACKUP_COMMIT_MAX_BYTES) return false
		const read = await commitTreeParentsMessage(session, clone, commit)
		const metadata = parseBackupMessage(read.message)
		if (!metadata || metadata.changeSetId !== id || metadata.sequence === undefined) return false
		// 簽章擋不住把自己簽過的舊備份重新推回去：寫入序號不比資料庫記的備份新（又不是那個 commit）就是外來的，不倒退
		// （23 §3 第 7 點〔推得：D87、D182、D210〕）。
		if (recordedSequence !== null && metadata.sequence <= recordedSequence) return false
		return verifyBackupMessage(await projectSigner(projectId, options.backupSigner), read.message, read.tree, read.parents)
	}

	/**
	 * 這個專案的簽章（D224）：金鑰加上專案 slug。slug 建立後不能改（D196），資料庫遺失後用同一個 slug 重建專案，舊的簽章仍然有效。
	 */
	async function projectSigner(projectId: string, signer: () => BackupSigner): Promise<ProjectSigner> {
		const project = await (await options.projects()).findProject(projectId)
		if (!project) throw new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
		return { signer: signer(), project: project.slug }
	}

	/** `commit` 是 `anchors` 裡哪一個的後代（判斷最後的寫入有沒有推上去時，找那個備份推出去時的寫入序號）。 */
	async function anchorOf(session: GitSession, clone: string, commit: string, anchors: readonly (string | null | undefined)[]): Promise<string | undefined> {
		for (const anchor of anchors) {
			if (!anchor || await resolveCommit(session, clone, anchor) === undefined) continue
			if (await isAncestor(session, clone, anchor, commit)) return anchor
		}
		return undefined
	}

	/**
	 * 推一次備份（D87）；內容和上一次一樣時不推。在寫入閘門裡執行（封存之後不推）。備份 commit 帶上一個備份當 parent，
	 * 不強制推：遠端的備份不是它的祖先時拒絕、不覆蓋。遠端的備份驗得過自己的簽章時（D210；例如資料庫和資料目錄從比較舊的
	 * 備份還原），本機的資料過時：搬到旁邊保留，改從那個備份重建（{@link adoptNewerBackup}）；其他情況停止備份並標出來，等
	 * 建立者或有 `changeset.merge` 的人決定（23 §3 第 7 點、{@link rebackup}）。推之前記下正要推的 commit 和寫入序號，推完
	 * 記下推出去的 commit（備份的來源）；上一次正要推的還沒確定有沒有推上去時，先看遠端，推上去了就先記下，不蓋掉它。
	 */
	async function flushBackup(projectId: string, id: string): Promise<void> {
		if (closed || closing.has(projectId)) return
		const outcome = await options.writeGate.shared(projectId, () => flushBackupGated(projectId, id))
		if (outcome === 'retry') scheduleBackup(projectId, id, backupRetryMs)
		else if (outcome !== undefined && 'retryMs' in outcome) scheduleBackup(projectId, id, outcome.retryMs)
		else if (outcome !== undefined) await adoptNewerBackup(projectId, id, outcome.remoteCommit)
	}

	async function flushBackupGated(projectId: string, id: string): Promise<undefined | 'retry' | Readonly<{ retryMs: number }> | Readonly<{ remoteCommit: string }>> {
		if (closed || closing.has(projectId) || !await stateAllows(projectId, 'changeset.manage')) return undefined
		const repository = await (await options.repositories()).repository(projectId)
		if (!repository?.changeSetBackups || !repository.backupRefKind) return undefined
		const store = await options.changeSets()
		const record = await store.get(projectId, id)
		if (!record || record.state !== 'open' || record.backupDivergedAt !== null) return undefined
		const rows = await store.conflicts(id)
		const message = await backupMessageOf(record, rows)
		if (message === undefined) return undefined
		const digest = backupDigest(record.headCommit, message)
		if (digest === record.backupDigest) return undefined
		let remote
		try { remote = await remoteOf(projectId) }
		catch (error) {
			if (error instanceof RepositoryError) {
				diagnostics.warn(`specdesk: backing up change set ${id} skipped: ${error.message}`)
				return undefined
			}
			throw error
		}
		const clone = layoutOf(projectId).clone
		const remoteRef = backupRefOf(remote, id)
		const result = await options.gitLock.shared(projectId, () => remoteSession(remote.material, async (session) => {
			if (record.backupPendingCommit !== null) {
				const listed = await listRemoteRefsUnder(session, clone, remote.target, remoteRef)
				if (!listed.ok) return { ...listed, diverged: false }
				if (listed.refs.find(item => item.ref === remoteRef)?.commit === record.backupPendingCommit) await store.confirmPendingBackup(id, record.backupPendingCommit)
			}
			// 本機的備份鏈不見了、資料庫記的備份也不在 clone 裡：先 fetch 遠端的備份，接在它後面（它就是記下的那一個時）。
			if (await resolveCommit(session, clone, backupChainRef(id)) === undefined && record.backupCommit !== null && await resolveCommit(session, clone, record.backupCommit) === undefined) {
				const fetched = await fetchRefs(session, clone, remote.target, [`+${remoteRef}:${fetchedBackupRef(id)}`])
				if (fetched.ok) await deleteRef(session, clone, fetchedBackupRef(id)).catch(() => {})
			}
			const built = await buildBackupCommit(session, projectId, record, rows, message)
			if (!built) return { skipped: true as const }
			await store.setPendingBackup(id, built.commit, record.writeSequence)
			const pushed = await pushRef(session, clone, remote.target, built.commit, remoteRef)
			if (pushed.ok || !pushed.diverged) return { ...pushed, commit: built.commit }
			const listed = await listRemoteRefsUnder(session, clone, remote.target, remoteRef)
			const remoteCommit = listed.ok ? listed.refs.find(item => item.ref === remoteRef)?.commit ?? null : null
			let own = false
			if (remoteCommit !== null) {
				const fetched = await fetchRefs(session, clone, remote.target, [`+${remoteRef}:${fetchedBackupRef(id)}`])
				try { own = fetched.ok && await isOwnSignedBackup(session, projectId, clone, id, remoteCommit, record.backupSequence) }
				finally { await deleteRef(session, clone, fetchedBackupRef(id)).catch(() => {}) }
			}
			return { ...pushed, commit: built.commit, remoteCommit, own }
		}))
		if ('skipped' in result) return undefined
		if (!result.ok) {
			if (result.diverged) {
				const remoteCommit = 'remoteCommit' in result ? result.remoteCommit ?? null : null
				if ('own' in result && result.own === true && remoteCommit !== null) {
					diagnostics.warn(`specdesk: the remote backup of change set ${id} (${remoteCommit}) is a newer backup of this server than its records; the local data is kept aside and the change set is rebuilt from it.`)
					return { remoteCommit }
				}
				diagnostics.warn(`specdesk: the remote backup of change set ${id} is not an ancestor of the new backup, so it was not overwritten and backups stop until someone decides: ${result.detail}`)
				await store.markBackupDiverged(projectId, id, remoteCommit, 'diverged')
				return undefined
			}
			if (result.failure === 'push_denied') return backupDenied(projectId, id, remote.record.fetchIntervalSeconds, result.detail)
			const credentials = await onRemoteFailure(projectId, result.failure, remote.stamp, result.detail, `backing up change set ${id}`)
			return credentials ? undefined : 'retry'
		}
		await store.setBackup(id, digest, result.commit, record.writeSequence)
		backupAllowed(projectId, id)
		return undefined
	}

	/**
	 * 備份的 push 因為沒有寫入權限被拒（D227，`push_denied`）：不算認證失效，備份不是 merge、沒有要停止的操作，所以照樣重試，
	 * 但間隔加倍（從 `backupRetryMs` 開始，最長是專案的 fetch 間隔），權限補上之後的下一次寫入或重試就推得上去。log 只在專案進入
	 * 這個狀態時記一次（{@link noteBackupDenied}），恢復時再記一次（{@link backupAllowed}；比照定期 fetch 的 `project.fetch_failing`），
	 * 不是每次重試都記。變更集關閉時丟掉它的間隔（{@link forgetBackupDenied}），連線設定或認證換過、備份關掉、專案刪除時整個專案
	 * 重來（{@link resetBackupDenied}）。
	 */
	function backupDenied(projectId: string, id: string, fetchIntervalSeconds: number, detail: string): Readonly<{ retryMs: number }> {
		const cap = Math.max(backupRetryMs, fetchIntervalSeconds * 1000)
		const previous = backupDeniedDelays.get(id)?.delay
		const delay = previous === undefined ? backupRetryMs : Math.min(previous * 2, cap)
		backupDeniedDelays.set(id, { projectId, delay })
		noteBackupDenied(projectId, `backups are retried less and less often (up to every ${Math.round(cap / 1000)} s) until write access returns`, detail)
		return { retryMs: delay }
	}

	/** 專案的備份（推送或刪除）第一次因為沒有寫入權限被拒時記一次 log；已經在這個狀態時不再記。 */
	function noteBackupDenied(projectId: string, then: string, detail: string): void {
		if (backupDeniedProjects.has(projectId)) return
		backupDeniedProjects.add(projectId)
		diagnostics.warn(`specdesk: the Git host refused pushing the change set backups of project ${projectId} because the credentials cannot push (push_denied, D227); ${then}: ${detail}`)
	}

	/** 備份推上去（或刪掉）了：丟掉這個變更集的間隔，專案原本在「沒有寫入權限」的狀態時記一次恢復。 */
	function backupAllowed(projectId: string, id: string): void {
		backupDeniedDelays.delete(id)
		if (backupDeniedProjects.delete(projectId)) diagnostics.info(`specdesk: pushing the change set backups of project ${projectId} works again.`)
	}

	function forgetBackupDenied(id: string): void {
		backupDeniedDelays.delete(id)
	}

	/** 整個專案的退避和 log 狀態重來；回傳原本有沒有任何狀態。 */
	function resetBackupDenied(projectId: string): boolean {
		let had = backupDeniedProjects.delete(projectId)
		for (const [id, entry] of [...backupDeniedDelays]) {
			if (entry.projectId !== projectId) continue
			backupDeniedDelays.delete(id)
			had = true
		}
		return had
	}

	/**
	 * 遠端有比本機新的、自己的備份（{@link flushBackup}）：本機的 ref 和 worktree 搬到旁邊保留（記進操作紀錄），變更集
	 * 暫時無法使用，接著照遠端的備份重建（{@link rebuildMissing}）。鎖被持有時不等，下一次再試。merge 結果不明時不搬，
	 * 等結果確定（D541）；之後 fetch 會再排一次備份，走到這裡。
	 */
	async function adoptNewerBackup(projectId: string, id: string, remoteCommit: string): Promise<void> {
		const done = await locks.tryRun(id, () => options.writeGate.shared(projectId, async () => {
			if (!await stateAllows(projectId, 'changeset.manage')) return
			const store = await options.changeSets()
			const record = await store.get(projectId, id)
			if (!record || record.state !== 'open' || record.mergePending !== null) return
			await closeEngine(projectId, id)
			const kept = await options.gitLock.shared(projectId, () => local(async (session) => {
				const head = await resolveCommit(session, layoutOf(projectId).clone, changeSetRef(id))
				return head ? { head, ...await setAsideStale(session, projectId, id, head, `the remote has a newer backup ${remoteCommit}`) } : undefined
			}))
			if (kept) await store.recordLocalStale(projectId, id, { localHead: kept.head, databaseHead: record.headCommit, keptRef: kept.keptRef, keptRefs: kept.keptRefs, keptAt: kept.keptAt, reason: 'newer_own_backup', remoteCommit })
		}))
		if (done.skipped) {
			scheduleBackup(projectId, id, backupRetryMs)
			return
		}
		await rebuildMissing(projectId)
	}

	/**
	 * 遠端的備份分歧（或重建時是外來的）時，由建立者或有 `changeset.merge` 的人決定用本機的內容重新備份（23 §3 第 7 點、
	 * D209）：只覆蓋標出分歧時看到的那個 commit（`--force-with-lease`）；遠端之後又變了就不覆蓋，用新的 commit 重新標出
	 * 分歧（`change_set.backup_changed`），由人重新決定。
	 */
	async function rebackup(idOrSlug: string, id: string, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		await resolveActor(project.id, actor)
		const outcome = await guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			requireTokenAuthorRight(who, 'Backing a change set up again over the remote backup', true)
			const record = await requireChangeSet(project.id, id)
			if (record.createdBy.accountId !== who.identity.accountId && !who.permissions.includes('changeset.merge'))
				throw new ProjectError('auth.scope_denied', 'Only the change set\'s creator or someone with `changeset.merge` decides to back it up again over the remote backup (23 §3).', { requiredKeys: ['changeset.merge'] })
			if (record.backupDivergedAt === null) throw new ChangeSetError('change_set.backup_not_diverged', 'The remote backup of this change set has not diverged; it is backed up as usual.')
			const repository = await requireRepository(project.id)
			if (!repository.changeSetBackups) throw backupsDisabled()
			if (!repository.backupRefKind) throw new ChangeSetError('change_set.backups_disabled', 'G0 has not chosen how this repository stores change set backups, so nothing is backed up again.')
			await engineFor(project.id, id)
			const current = await requireChangeSet(project.id, id)
			const expected = current.backupDivergedCommit
			const store = await options.changeSets()
			const rows = await store.conflicts(id)
			const message = await backupMessageOf(current, rows)
			if (message === undefined) throw new ChangeSetError('change_set.backup_invalid', 'The change set\'s backup records cannot be written in a form that reads back the same, so it is not backed up.')
			const remote = await remoteOf(project.id)
			const clone = layoutOf(project.id).clone
			const remoteRef = backupRefOf(remote, id)
			const result = await options.gitLock.shared(project.id, () => remoteSession(remote.material, async (session) => {
				const built = await buildBackupCommit(session, project.id, current, rows, message)
				if (!built) throw unavailable()
				await store.setPendingBackup(id, built.commit, current.writeSequence)
				const pushed = await overwriteRemoteRef(session, clone, remote.target, built.commit, remoteRef, expected)
				if (pushed.ok) return { ok: true as const, commit: built.commit }
				if (!pushed.diverged) return pushed
				const listed = await listRemoteRefsUnder(session, clone, remote.target, remoteRef)
				return { changed: true as const, observed: listed.ok ? listed.refs.find(item => item.ref === remoteRef)?.commit ?? null : null }
			}))
			if ('changed' in result) {
				const observed = result.observed ?? null
				await store.markBackupDiverged(project.id, id, observed, 'changed_again', true)
				return { changed: observed }
			}
			if (!result.ok) {
				const credentials = await onRemoteFailure(project.id, result.failure, remote.stamp, result.detail, `backing up change set ${id} again`)
				throw remoteError(result, credentials)
			}
			return viewFor(await store.recordBackupOverwritten(project.id, id, { digest: backupDigest(current.headCommit, message), commit: result.commit, sequence: current.writeSequence, replaced: expected }, who.audit))
		})
		if ('changed' in outcome)
			throw new ChangeSetError('change_set.backup_changed', `The remote backup changed again after the divergence was flagged (now ${outcome.changed ?? 'deleted'}), so it was not overwritten; look at the new backup and decide again.`)
		return outcome
	}

	/**
	 * 刪掉遠端的備份（放棄或 merge 之後，D87）：看遠端實際有沒有（不只看資料庫記的，崩潰在記下之前也刪得到）；只刪自己
	 * 推的（資料庫記的備份或正要推的備份，或是本機備份鏈的祖先；`--force-with-lease`）。外來的備份不刪（D209），也不再
	 * 重試。成功或遠端本來就沒有時清掉紀錄和本機的備份鏈。
	 */
	async function deleteBackup(projectId: string, id: string): Promise<boolean> {
		const store = await options.changeSets()
		let remote
		try { remote = await remoteOf(projectId) }
		catch (error) {
			if (error instanceof RepositoryError || error instanceof ProjectStateError) return false
			throw error
		}
		const record = await store.get(projectId, id)
		const clone = layoutOf(projectId).clone
		// G0 沒有定下備份 ref 的種類：從來沒有推過備份。
		if (remote.kind === null) {
			await store.setBackup(id, null)
			return true
		}
		const remoteRef = backupRefOf(remote, id)
		const result = await options.gitLock.shared(projectId, () => remoteSession(remote.material, async (session) => {
			const listed = await listRemoteRefsUnder(session, clone, remote.target, remoteRef)
			if (!listed.ok) return listed
			const current = listed.refs.find(item => item.ref === remoteRef)?.commit
			if (current) {
				const chain = await resolveCommit(session, clone, backupChainRef(id))
				const ours = current === record?.backupCommit || current === record?.backupPendingCommit
					|| (chain !== undefined && (current === chain || (await resolveCommit(session, clone, current) !== undefined && await isAncestor(session, clone, current, chain))))
				if (!ours) {
					await deleteRef(session, clone, backupChainRef(id))
					return { ok: false as const, failure: 'rejected' as const, detail: 'the remote backup is not one this server pushed', foreign: current }
				}
				const deleted = await deleteRemoteRef(session, clone, remote.target, remoteRef, current)
				if (!deleted.ok) return deleted
			}
			await deleteRef(session, clone, backupChainRef(id))
			return { ok: true as const, pushed: current !== undefined }
		})).catch((error: unknown) => {
			diagnostics.warn(`specdesk: deleting the backup of change set ${id} failed: ${error instanceof Error ? error.message : String(error)}`)
			return { ok: false as const, failure: 'local' as const, detail: '', diverged: false }
		})
		if (!result.ok) {
			if ('foreign' in result) {
				// 外來的備份（D209）：不刪、不再重試；資料庫不再記得任何自己的備份。
				diagnostics.warn(`specdesk: the remote backup of change set ${id} (${result.foreign}) is not one this server pushed, so it was kept.`)
				await store.setBackup(id, null)
			}
			// 沒有寫入權限（D227）：和推備份一樣，整個專案只記一次，之後每次 fetch 照樣重試。
			else if (result.failure === 'push_denied') noteBackupDenied(projectId, 'deleting backups is retried after each fetch until write access returns', result.detail)
			else if (!('diverged' in result && result.diverged)) await onRemoteFailure(projectId, result.failure, remote.stamp, result.detail, `deleting the backup of change set ${id}`)
			else diagnostics.warn(`specdesk: the remote backup of change set ${id} changed since this server pushed it, so it was not deleted.`)
			return false
		}
		await store.setBackup(id, null)
		// 真的推了刪除（遠端有那個 ref）才算「推得上去」；遠端本來就沒有時只丟掉這個變更集的間隔。
		if (result.pushed) backupAllowed(projectId, id)
		else forgetBackupDenied(id)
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
		// 專案刪除或封存：沒有寫入權限的退避和 log 狀態不再需要（D227）。
		resetBackupDenied(projectId)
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
	 * 從遠端 fetch 備份、讀出 trailer（重建和還原用；`only` 是要讀的 ID，一次 fetch）。列不出遠端的 ref、或 fetch 因為
	 * 連線或認證失敗時丟出錯誤（讀不到備份，不當成沒有備份）。一個壞掉的備份（例如訊息太大、trailer 不完整、fetch 不下來）
	 * 只讓它自己沒有 `metadata`，不擋住其他的。fetch 下來的暫時 ref 用完就刪掉（物件留在 clone 裡）。
	 */
	async function fetchBackups(projectId: string, only: readonly string[]): Promise<readonly FetchedBackup[]> {
		const remote = await remoteOf(projectId)
		const prefix = backupPrefixOf(remote)
		if (prefix === undefined) return []
		const clone = layoutOf(projectId).clone
		const outcome = await options.gitLock.shared(projectId, () => remoteSession(remote.material, async (session) => {
			const listed = await listRemoteRefsUnder(session, clone, remote.target, prefix)
			if (!listed.ok) return listed
			const entries = listed.refs.map(item => ({ id: item.ref.slice(prefix.length), ref: item.ref, commit: item.commit })).filter(item => isUuidV7(item.id) && only.includes(item.id))
			const results: FetchedBackup[] = []
			try {
				// 一次 fetch 全部；失敗（不是連線、認證）時才一個一個 fetch，找出壞掉的那個。
				const batch = await fetchRefs(session, clone, remote.target, entries.map(entry => `+${entry.ref}:${fetchedBackupRef(entry.id)}`))
				if (!batch.ok && (batch.failure === 'network' || (CREDENTIAL_FAILURES as readonly string[]).includes(batch.failure))) return batch
				for (const entry of entries) {
					if (!batch.ok) {
						const fetched = await fetchRefs(session, clone, remote.target, [`+${entry.ref}:${fetchedBackupRef(entry.id)}`])
						if (!fetched.ok) {
							if (fetched.failure === 'network' || (CREDENTIAL_FAILURES as readonly string[]).includes(fetched.failure)) return fetched
							results.push({ id: entry.id, commit: entry.commit, metadata: undefined, parents: [], unreadable: true })
							continue
						}
					}
					results.push(await readFetchedBackup(session, clone, projectId, entry))
				}
			}
			finally {
				const fetchedRefs = await listRefs(session, clone, FETCHED_BACKUP_REF_PREFIX).catch(() => [])
				if (fetchedRefs.length > 0) await updateRefs(session, clone, fetchedRefs.map(item => ({ ref: item.ref, commit: null }))).catch(() => {})
			}
			return { ok: true as const, results }
		}))
		if (!outcome.ok) {
			const credentials = await onRemoteFailure(projectId, outcome.failure, remote.stamp, outcome.detail, 'reading change set backups')
			throw remoteError(outcome, credentials)
		}
		return outcome.results
	}

	/** fetch 下來的一個備份：commit 太大、trailer 不完整、不是這個 ID、base 不是它的祖先時沒有 `metadata`。 */
	async function readFetchedBackup(session: GitSession, clone: string, projectId: string, entry: Readonly<{ id: string; ref: string; commit: string }>): Promise<FetchedBackup> {
		try {
			const commit = await resolveCommit(session, clone, fetchedBackupRef(entry.id))
			if (!commit) return { id: entry.id, commit: entry.commit, metadata: undefined, parents: [], unreadable: true }
			const size = await objectSize(session, clone, commit)
			if (size === undefined || size > BACKUP_COMMIT_MAX_BYTES) return { id: entry.id, commit, metadata: undefined, parents: [] }
			const metadata = parseBackupMessage(await commitMessage(session, clone, commit))
			const parents = await commitParents(session, clone, commit)
			const valid = metadata !== undefined && metadata.changeSetId === entry.id && isCommitId(metadata.baseCommit) && await isAncestor(session, clone, metadata.baseCommit, commit)
			return { id: entry.id, commit, metadata: valid ? metadata : undefined, parents }
		}
		catch (error) {
			if (!(error instanceof ChangeSetGitError)) throw error
			diagnostics.warn(`specdesk: the remote backup ${entry.ref} of project ${projectId} cannot be read (${error.failure}): ${error.detail}`)
			return { id: entry.id, commit: entry.commit, metadata: undefined, parents: [], unreadable: true }
		}
	}

	/**
	 * 列出遠端的備份（由人選擇還原）：一次讀最多 {@link LIST_BACKUPS_MAX} 個（ID 新的優先），只讀每個 ref 最新的 commit
	 * （`--depth=1`，不進 clone）；更多的列成 `skipped`，不讀內容，照 ID 還原時才讀。列出時只檢查 trailer，base 是不是
	 * 祖先等完整的檢查在還原時做。
	 *
	 * 誰能列出（23 §3 第 7 點、§5.1〔推得：D83〕）：有任何分類撰寫權限的人看到全部；只有「分支合併」權限的人只看到合併變更集的
	 * 備份（它們能還原的），以及超過一次列出上限、還沒讀的（`skipped`，種類不明，只有 ID；還原時伺服器照種類檢查）。trailer
	 * 壞掉的（`invalid`）不列。所有成員本來就讀得到變更集（22 §1.1），ID 不洩漏內容。
	 */
	async function listBackups(idOrSlug: string, actor: ProjectActor): Promise<readonly RemoteBackup[]> {
		const project = await requireProject(idOrSlug)
		const who = await resolveActor(project.id, actor)
		const mergeOnly = !hasAnyWrite(who) && who.permissions.includes('branch.merge')
		if (!mergeOnly) requireAnyWrite(who, 'Listing change set backups')
		await assertState(project.id, 'changeset.manage')
		const store = await options.changeSets()
		const remote = await remoteOf(project.id)
		const prefix = backupPrefixOf(remote)
		if (prefix === undefined) return []
		const clone = layoutOf(project.id).clone
		const outcome = await options.gitLock.shared(project.id, () => remoteSession(remote.material, async (session) => {
			const listed = await listRemoteRefsUnder(session, clone, remote.target, prefix)
			if (!listed.ok) return listed
			const entries = listed.refs.map(item => ({ id: item.ref.slice(prefix.length), ref: item.ref, commit: item.commit })).filter(item => isUuidV7(item.id)).sort((a, b) => b.id.localeCompare(a.id))
			const read = entries.slice(0, LIST_BACKUPS_MAX)
			const heads = await fetchRemoteHeads(session, clone, remote.target, read, BACKUP_COMMIT_MAX_BYTES)
			if (!heads.ok) return heads
			return { ok: true as const, read: read.map((entry, index) => ({ ...entry, commit: heads.heads[index]!.commit, message: heads.heads[index]!.message })), skipped: entries.slice(LIST_BACKUPS_MAX) }
		}))
		if (!outcome.ok) {
			const credentials = await onRemoteFailure(project.id, outcome.failure, remote.stamp, outcome.detail, 'listing change set backups')
			throw remoteError(outcome, credentials)
		}
		if (outcome.skipped.length > 0) diagnostics.warn(`specdesk: project ${project.id} has ${outcome.read.length + outcome.skipped.length} change set backups; only the newest ${LIST_BACKUPS_MAX} were read.`)
		const views: RemoteBackup[] = []
		for (const entry of outcome.read) {
			const parsed = entry.message === undefined ? undefined : parseBackupMessage(entry.message)
			const metadata = parsed !== undefined && parsed.changeSetId === entry.id && isCommitId(parsed.baseCommit) ? parsed : undefined
			const existing = await store.exists(entry.id)
			const status: RemoteBackup['status'] = !metadata ? 'invalid' : existing?.projectId === project.id ? existing.state === 'open' ? 'open' : 'closed' : existing ? 'invalid' : 'restorable'
			views.push(Object.freeze({
				id: entry.id,
				commit: entry.commit,
				status,
				title: metadata?.title ?? null,
				targetBranch: metadata?.targetBranch ?? null,
				baseCommit: metadata?.baseCommit ?? null,
				createdBy: metadata?.createdBy ?? null,
				authors: metadata?.authors ?? [],
				conflicts: metadata?.conflicts.map(conflict => conflict.path) ?? [],
				source: metadata?.source ?? null,
			}))
		}
		for (const entry of outcome.skipped)
			views.push(Object.freeze({ id: entry.id, commit: entry.commit, status: 'skipped', title: null, targetBranch: null, baseCommit: null, createdBy: null, authors: [], conflicts: [], source: null }))
		return mergeOnly ? views.filter(view => view.source !== null || view.status === 'skipped') : views
	}

	/**
	 * 從備份 commit 組出變更集在這裡的 Git 資料（呼叫端持有 git 鎖）：只 replay Workspace 資料夾內、相對 base 的差異
	 * （23 §3 第 7 點〔推得：D70〕；即使目標分支沒有前進也一樣），其他路徑列在 `ignoredPaths`；還沒解的衝突照 trailer
	 * 重建衝突的 ref，只採用真的是備份 commit 的 parent 的我方版本，其他的列在 `droppedConflicts`。移動 head、base、
	 * 備份鏈和衝突的 ref（條件更新：變更集的 ref 必須還不存在，其他的照讀到的值），建 worktree。`authors` 寫進新的 commit（D543）。
	 */
	async function materializeBackup(session: GitSession, context: ProjectContext, projectId: string, id: string, backup: FetchedBackup & { metadata: BackupMetadata }, base: string, authors: readonly WriteAuthor[]): Promise<Readonly<{ head: string; conflicts: readonly Omit<ChangeSetConflict, 'detectedAt'>[]; syncCount: number; ignoredPaths: readonly string[]; droppedConflicts: readonly string[] }>> {
		const { refs, conflicts, ...built } = await prepareBackup(session, projectId, id, backup, base, authors)
		await updateRefs(session, layoutOf(projectId).clone, refs)
		await addWorktree(session, layoutOf(projectId).clone, worktreeOf(projectId, id), built.head, (await requireRepository(projectId)).workspacePath)
		await removeStaleState(context, worktreeOf(projectId, id))
		return { ...built, conflicts: await classifyConflicts(context, projectId, id, conflicts) }
	}

	/** 照備份組出變更集的 head、要建立的 ref 和衝突，還沒有建立 ref 和 worktree。`leaving` 是會先搬開的 ref，衝突的編號不用避開。 */
	async function prepareBackup(session: GitSession, projectId: string, id: string, backup: FetchedBackup & { metadata: BackupMetadata }, base: string, authors: readonly WriteAuthor[], leaving: ReadonlySet<string> = new Set()): Promise<Readonly<{ head: string; refs: readonly RefUpdate[]; conflicts: readonly PreparedConflict[]; syncCount: number; ignoredPaths: readonly string[]; droppedConflicts: readonly string[] }>> {
		const workspacePath = (await requireRepository(projectId)).workspacePath
		const clone = layoutOf(projectId).clone
		const workspace = await changedPaths(session, clone, base, backup.commit, workspacePath)
		const all = await changedPaths(session, clone, base, backup.commit, undefined)
		const ignoredPaths = all.filter(path => !workspace.includes(path))
		const head = await replayOnto(session, clone, { onto: base, head: backup.commit, apply: workspace, message: formatWriteMessage(`specdesk: restore change set ${id} from its backup ${backup.commit}`, id, authors) })
		const oursCommits = [...new Set(backup.metadata.conflicts.map(conflict => conflict.oursCommit))]
		// 衝突的 ref 編在已經有的後面，不蓋掉本機留下的（`expected: null`）。
		const conflictPrefix = `${CONFLICT_REF_PREFIX}${id}/`
		const offset = Math.max(0, ...(await listRefs(session, clone, conflictPrefix)).filter(item => !leaving.has(item.ref)).map(item => Number(/^(\d+)\//u.exec(item.ref.slice(conflictPrefix.length))?.[1] ?? 0)))
		const numbered = new Map<string, number>()
		for (const commit of oursCommits) if (backup.parents.includes(commit)) numbered.set(commit, offset + numbered.size + 1)
		const droppedConflicts = backup.metadata.conflicts.filter(conflict => !numbered.has(conflict.oursCommit)).map(conflict => conflict.path)
		// 只建立、不蓋掉：留下來的 base 和備份鏈由呼叫端搬到旁邊（`keepRefs`）。
		const refs: RefUpdate[] = [
			{ ref: changeSetRef(id), commit: head, expected: null },
			{ ref: baseRef(id), commit: base, expected: null },
			{ ref: backupChainRef(id), commit: backup.commit, expected: null },
			...[...numbered].flatMap(([commit, n]) => [
				{ ref: conflictRef(id, n, 'ours'), commit, expected: null },
				{ ref: conflictRef(id, n, 'base'), commit: base, expected: null },
			]),
		]
		const conflicts = backup.metadata.conflicts.filter(conflict => numbered.has(conflict.oursCommit)).map(conflict => ({ path: conflict.path, oursRef: conflictRef(id, numbered.get(conflict.oursCommit)!, 'ours'), oursCommit: conflict.oursCommit, theirsCommit: base }))
		return { head, refs, conflicts, syncCount: offset + numbered.size, ignoredPaths, droppedConflicts }
	}

	/** 照重建好的 worktree 認出衝突是哪個資源。 */
	async function classifyConflicts(context: ProjectContext, projectId: string, id: string, conflicts: readonly PreparedConflict[]): Promise<readonly Omit<ChangeSetConflict, 'detectedAt'>[]> {
		if (conflicts.length === 0) return []
		const { workspacePath } = await requireRepository(projectId)
		const classifier = context.openWorktreeEngine(worktreeOf(projectId, id))
		try { return conflicts.map(({ path, ...sides }) => conflictEntry(classifier, workspacePath, `${workspacePath}/${path}`, sides)) }
		finally { await classifier.close() }
	}

	/**
	 * 同一個 ID 在本機已經有的 Git 資料（例如資料庫來自比較舊的備份、還沒被清掉）：不蓋掉，ref 改名到
	 * `refs/specdesk/orphans/<id>/<時間>`，worktree 搬到 `salvage/`（呼叫端持有 git 鎖）。沒有任何東西時回傳 null。
	 */
	async function keepExisting(session: GitSession, projectId: string, id: string): Promise<KeptGitData | null> {
		const clone = layoutOf(projectId).clone
		const head = await resolveCommit(session, clone, changeSetRef(id))
		const worktree = worktreeOf(projectId, id)
		const leftovers = (await resolveCommit(session, clone, baseRef(id))) !== undefined || (await resolveCommit(session, clone, backupChainRef(id))) !== undefined || (await listRefs(session, clone, `${CONFLICT_REF_PREFIX}${id}/`)).length > 0
		// 資料庫沒有這個變更集：進行中的重建不會再繼續，留下的都搬開。
		await clearRebuildJournal(layoutOf(projectId).root, id)
		await clearDiscarded(layoutOf(projectId).root, id)
		if (!head && !existsSync(worktree) && !leftovers) return null
		// 呼叫端已經關掉這個 worktree 的引擎（`relocateStorageState` 的前提）。
		const moved = existsSync(worktree) ? await moveAside(projectId, id, 'orphan-') : undefined
		let kept
		try {
			await pruneWorktrees(session, clone)
			kept = await keepRefs(session, clone, id, 'orphans')
		}
		catch (error) {
			if (moved) await recordKeptAfterFailure(projectId, id, moved.relative, error)
			throw error
		}
		const { keptRef, keptRefs } = kept
		diagnostics.warn(`specdesk: change set ${id} already had local Git data (${head ?? 'no ref'}); it was kept aside${keptRef ? ` at ${keptRef}` : ''}${moved ? ` and ${moved.absolute}` : ''}.`)
		return { head: head ?? null, keptRef, keptRefs, salvagedPath: moved?.relative ?? null }
	}

	async function restoreBackup(idOrSlug: string, id: string, actor: ProjectActor, restoreOptions: Readonly<{ via?: 'http' | 'mcp' }> = {}): Promise<ChangeSetView> {
		const project = await requireProject(idOrSlug)
		// 讀遠端的備份之前先擋下不可能還原任何備份的人（沒有撰寫權限、也沒有 `branch.merge`）：不洩漏備份存不存在，也不讓唯讀的 token
		// 觸發 fetch。讀到備份的內容之後再照種類精確檢查（{@link requireRestorer}）。
		requireRestoreCandidate(await resolveActor(project.id, actor))
		if (!isUuidV7(id)) throw new ChangeSetError('change_set.backup_not_found', `No change set backup ${JSON.stringify(id)} on the remote.`)
		await assertState(project.id, 'changeset.manage')
		const backup = (await fetchBackups(project.id, [id]))[0]
		if (!backup) throw new ChangeSetError('change_set.backup_not_found', `No change set backup ${JSON.stringify(id)} on the remote.`)
		const metadata = backup.metadata
		if (!metadata) throw new ChangeSetError('change_set.backup_invalid', 'The backup\'s trailers are missing or malformed, so it cannot be restored.')
		if (metadata.source && restoreOptions.via === 'mcp')
			throw new ChangeSetError('change_set.merge_change_set_mcp', 'Restoring a merge change set needs `branch.merge`, which an Agent token cannot hold, so MCP does not offer it (22 §2); restore it in the Workbench, or with a personal token through the API.')
		requireRestorer(await resolveActor(project.id, actor), metadata)
		// 合併變更集的外部 commit 以目前的目的分支重新計算（23 §5.1〔推得：D83、D180〕）：先 fetch（在任何鎖外面；失敗時照最近一次
		// fetch 的結果）。
		if (metadata.source) await fetchFirst(project.id)
		return guarded(project.id, id, 'changeset.manage', async () => {
			const who = await resolveActor(project.id, actor)
			requireRestorer(who, metadata)
			const store = await options.changeSets()
			if (await store.exists(id)) throw new ChangeSetError('change_set.exists', 'This change set already exists on this platform (open, merged or abandoned); its backup is not restored again.')
			if (metadata.source && !options.mergeSigner) throw new ChangeSetError('change_set.backup_invalid', 'The backup is a merge change set, and this server cannot check its source branch for external commits, so it is not restored.')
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
			const remote = await remoteOf(project.id)
			await closeEngine(project.id, id)
			const built = await options.gitLock.shared(project.id, () => remoteSession(remote.material, async (session) => {
				const current = await targetCommit(session, project.id, target)
				// fetch 下來的暫時 ref 已經刪了：再 fetch 一次這個 ID，確定備份和它的 parent 都在 clone 裡。
				const fetched = await fetchRefs(session, layoutOf(project.id).clone, remote.target, [`+${backupRefOf(remote, id)}:${fetchedBackupRef(id)}`])
				if (!fetched.ok) throw remoteError(fetched, false)
				if (metadata.source) {
					// 合併變更集：來源 commit 決定哪些內容不需要核准，只有這個專案簽章驗得過的備份能還原成合併變更集（23 §5.1〔推得：D83、
					// D209、D210〕、D224）；驗不過的是外來的，要重新執行分支合併。這時本機還沒有動任何東西。
					const read = await commitTreeParentsMessage(session, layoutOf(project.id).clone, backup.commit)
					if (!verifyBackupMessage(await projectSigner(project.id, options.backupSigner), read.message, read.tree, read.parents)) {
						await deleteRef(session, layoutOf(project.id).clone, fetchedBackupRef(id)).catch(() => {})
						throw new ChangeSetError('change_set.backup_unverified', 'The backup is a merge change set without a valid signature of this project, so it is foreign and cannot be restored as a merge change set; run the branch merge again instead (23 §5.1, D209, D210).')
					}
				}
				const kept = await keepExisting(session, project.id, id)
				try {
					const materialized = await materializeBackup(session, context, project.id, id, { ...backup, metadata }, metadata.baseCommit, metadata.authors.flatMap(author => writtenBy(author, [UNKNOWN_CATEGORY])))
					// 合併變更集：外部 commit 照簽章、以目前的目的分支重新找（23 §5.1〔推得：D83、D180、D216〕），不信任備份的 Base。
					const externalCommits = metadata.source
						? await findExternalCommits(session, layoutOf(project.id).clone, { target: current, source: metadata.source.commit, workspacePath: remote.record.workspacePath, signer: await projectSigner(project.id, options.mergeSigner!) })
						: []
					return { ...materialized, kept, externalCommits }
				}
				finally {
					await deleteRef(session, layoutOf(project.id).clone, fetchedBackupRef(id)).catch(() => {})
				}
			}))
			let record: ChangeSetRecord
			try {
				// 還原的變更集一律是草稿、沒有任何核准（D184）：新的資料庫紀錄，寫入序號從備份簽進的序號接下去（23 §3 第 7 點〔推得：D182、D210〕）。
				record = await store.create({
					id,
					projectId: project.id,
					title: sanitizeTitle(metadata.title),
					targetBranch: target,
					baseCommit: metadata.baseCommit,
					headCommit: built.head,
					createdBy,
					restored: { authors: metadata.authors, conflicts: built.conflicts, syncCount: built.syncCount, ignoredPaths: built.ignoredPaths, droppedConflicts: built.droppedConflicts, creatorFallback, backupCommit: backup.commit, kept: built.kept, sequence: metadata.sequence ?? 0, unknownWriters: await hasUnmatchedWriter(metadata.authors) },
					// 還原之後仍然是合併變更集（22 §4.1、23 §5.1〔推得：D128、D184〕），merge 時照樣產生兩個 parent 的 merge commit。
					...(metadata.source ? { merge: { sourceBranch: metadata.source.branch, sourceCommit: metadata.source.commit, externalCommits: built.externalCommits } } : {}),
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

	/**
	 * 誰能還原（23 §3 第 7 點、§5.1〔推得：D83〕）：一般的變更集和開變更集相同（任何一個分類的撰寫權限）；合併變更集和開合併變更集
	 * 相同，要「分支合併」（`branch.merge`，不能給 Agent token）。
	 */
	function requireRestoreCandidate(who: Actor): void {
		if (who.permissions.includes('branch.merge')) return
		requireAnyWrite(who, 'Restoring a change set backup')
	}

	function requireRestorer(who: Actor, metadata: BackupMetadata): void {
		if (!metadata.source) return requireAnyWrite(who, 'Restoring a change set backup')
		if (!who.permissions.includes('branch.merge'))
			throw new ProjectError('auth.scope_denied', 'Restoring a merge change set needs `branch.merge` in this project, like opening one (23 §5.1).', { requiredKeys: ['branch.merge'] })
	}

	function sanitizeTitle(title: string): string {
		try { return normalizeTitle(title) }
		catch { return sanitizeName(title).slice(0, TITLE_MAX_LENGTH) }
	}

	/**
	 * 保留下來的舊 worktree（clone 壞掉時）併進重建的變更集（23 §6〔推得：D87〕、§5 第 5 點〔推得：D23、D178〕）。呼叫端
	 * 持有 git 鎖，已經做過交易日誌的復原（{@link recoverKept}）。
	 * - 資料庫記的 head 在 clone 裡找得到：已經 commit 的內容就是它，和它不同的是**沒有 commit 的變更**；
	 * - 找不到（最後的寫入沒推上去）：以資料庫記的 base 算出差異。沒有進行中的寫入時，這些都是 commit 過的寫入（寫入時
	 *   檢查過權限）；有進行中的寫入時分不出哪些沒有 commit，整個當成沒有 commit 的變更。
	 * 沒有 commit 的變更照 23 §5 第 5 點：照改到的資源推出分類、用進行中的寫入者**當下**的權限重新檢查；寫入者不明、沒有
	 * 權限時不採用（留在保留的位置），記進操作紀錄。對不到分類的資源一律不採用。採用的部分以檔案為單位 replay 到重建的
	 * head 上。回傳新的 head（沒有要採用的就是 undefined）、保留的內容是不是確定和資料庫記的 head（或 base）相同、有沒有不知道是誰寫的而沒有採用的內容（`unknown`）、採用的內容裡會不會有還沒解決的衝突（`conflicted`）、丟掉的部分和要記成作者的分類。
	 *
	 * 有衝突的資源在 worktree 裡是目標分支的版本，我方版本只在 clone 裡。資料庫記的 base 之後，目標分支有過和 worktree 裡一樣的版本時，worktree 可能同步過、
	 * 資料庫卻還不知道（還原過，或同步到一半中斷），分不出那是採用的版本還是衝突，照可能有衝突算（D208）。
	 *
	 * 重建的 head 照備份改了某個檔案、worktree 裡卻和差異的起點相同時（`reverted`）：可能是備份之後又改回去的寫入，也可能是 worktree 比較舊，分不出來。
	 * 都是 commit 過的寫入、base 也沒有換過時和其他寫入一樣採用 worktree 的，否則留著備份的；兩種都由呼叫端標丟失（D208）。
	 */
	async function salvage(session: GitSession, context: ProjectContext, projectId: string, record: ChangeSetRecord, kept: string, rebuilt: Readonly<{ head: string; base: string; conflicts: readonly Readonly<{ path: string }>[] }>): Promise<Readonly<{ head: string | undefined; restoresCommitted: boolean; unchanged: boolean; unknown: boolean; conflicted: boolean; reverted: boolean; discarded: Readonly<{ reason: string; paths: readonly string[] }> | null; author: Readonly<{ categories: readonly WriteScope[] }> | null }>> {
		const none = { head: undefined, restoresCommitted: false, unchanged: false, unknown: false, conflicted: false, reverted: false, discarded: null, author: null }
		const onto = rebuilt.head
		const workspacePath = (await requireRepository(projectId)).workspacePath
		const source = join(kept, ...workspacePath.split('/'))
		if (!existsSync(source)) return none
		const clone = layoutOf(projectId).clone
		const known = async (commit: string) => isCommitId(commit) && await resolveCommit(session, clone, commit) !== undefined
		const headKnown = await known(record.headCommit)
		const from = headKnown ? record.headCommit : await known(record.baseCommit) ? record.baseCommit : undefined
		if (!from) return none
		const staging = await mkdtemp(join(session.directory, 'salvage-'))
		try {
			await cp(source, join(staging, ...workspacePath.split('/')), { recursive: true, filter: path => !lstatSync(path).isSymbolicLink() && !ENGINE_TEMPORARY_FILE.test(basename(path)) })
			const snapshot = await commitDirectoryOnto(session, clone, { base: from, directory: staging, workspacePath, message: `specdesk: the kept worktree of change set ${record.id}` })
			const uncommitted = headKnown || record.pendingWriter !== null
			const written = await changedPaths(session, clone, from, snapshot, workspacePath)
			// 有衝突的資源在 worktree 裡是目標分支的版本，不是改回去的。
			const conflicts = new Set(withWholeAssets({ workspacePath, apply: [...rebuilt.conflicts, ...await (await options.changeSets()).conflicts(record.id)].map(conflict => `${workspacePath}/${conflict.path}`) }))
			const older = (await changedPaths(session, clone, snapshot, onto, workspacePath)).filter(path => !written.includes(path) && !conflicts.has(path))
			const fromTarget = await identicalPaths(session, clone, rebuilt.base, onto, older)
			const back = older.filter(path => !fromTarget.has(path))
			const reverted = back.length > 0
			const changed = uncommitted || record.baseCommit !== rebuilt.base ? written : [...written, ...back]
			if (changed.length === 0) return { ...none, unchanged: true, reverted }
			const classifier = context.openWorktreeEngine(kept)
			let entries: readonly Readonly<{ path: string; category: WriteScope | undefined }>[]
			try { entries = changed.map(path => ({ path, category: scopeOfResource(conflictEntry(classifier, workspacePath, path, { oursRef: '', oursCommit: '', theirsCommit: '' }).kind) })) }
			finally { await classifier.close() }
			const unknownKinds = entries.filter(entry => entry.category === undefined).map(entry => entry.path)
			const relativeOf = (paths: readonly string[]) => paths.map(path => path.slice(workspacePath.length + 1))
			let apply = entries.filter(entry => entry.category !== undefined).map(entry => entry.path)
			let discarded: { reason: string; paths: readonly string[] } | null = unknownKinds.length > 0 ? { reason: 'unknown_resource', paths: relativeOf(unknownKinds) } : null
			let author: { categories: readonly WriteScope[] } | null = null
			if (uncommitted && apply.length > 0) {
				const writer = record.pendingWriter
				const categories = [...new Set(entries.filter(entry => entry.category !== undefined).map(entry => entry.category!))]
				const permissions = writer ? await permissionsOfWriter(projectId, writer) : undefined
				if (writer === null || permissions === undefined || !permitsScopes(permissions, categories)) {
					discarded = { reason: writer === null ? 'unknown_writer' : 'permission', paths: relativeOf(changed) }
					apply = []
				}
				else author = { categories }
			}
			// 丟掉的內容不知道是誰寫的，重建的 head 也沒有（採用的備份可能已經有了）。只是目標分支的版本也算：變更集改過的資源有衝突時，worktree 裡
			// 也是目標分支的版本，我方版本只在 clone 裡，分不出是不是有人寫過。
			const unknown = discarded?.reason === 'unknown_writer' && (await identicalPaths(session, clone, onto, snapshot, changed)).size < changed.length
			if (apply.length === 0) return { ...none, unknown, reverted, discarded }
			// Asset 的兩個檔案一起從快照取（D176），不會一半是快照、一半是重建的 head。
			// 採用的差異可能包括 commit 過的寫入，所以資料庫記得的寫入者也寫進去（D543）。
			const authors = [...await (await options.changeSets()).authors(record.id), ...(author && record.pendingWriter ? writtenBy(record.pendingWriter, author.categories) : [])]
			const head = await replayOnto(session, clone, { onto, head: snapshot, apply: withWholeAssets({ workspacePath, apply }), message: formatWriteMessage(`specdesk: salvage the kept worktree of change set ${record.id}`, record.id, authors) })
			if ((await changedPaths(session, clone, onto, head, workspacePath)).length === 0) return { ...none, reverted, discarded }
			const conflicted = await lostUnlessAnswered(record, 'whether the kept worktree has unresolved conflicts', async () => {
				const target = await targetCommit(session, projectId, record.targetBranch)
				return target === undefined || !await known(record.baseCommit) || !await isAncestor(session, clone, record.baseCommit, target) || await matchesHistory(session, clone, { from: record.baseCommit, to: target, snapshot, workspacePath })
			})
			// 資料庫記的 head 找不到時，採用的差異也包括 commit 過、沒推上去的寫入。
			return { head, restoresCommitted: !headKnown, unchanged: false, unknown, conflicted, reverted, discarded, author }
		}
		finally {
			await rm(staging, { recursive: true, force: true, maxRetries: 3 })
		}
	}

	/**
	 * 查重建有沒有少了內容；查不出來時照丟失標（D208），不讓重建一直做不完：git 失敗、逾時，或輸出超過上限（目標分支的歷史很長，見
	 * {@link matchesHistory}）。本機的擁有者或權限造成的失敗（D215）照樣丟出，重建維持沒有做，下次再試。伺服器正在關閉時 git 都不執行，之後建立
	 * worktree 也會失敗，重建同樣沒有做，不會留下這裡的答案。
	 */
	async function lostUnlessAnswered(record: ChangeSetRecord, question: string, ask: () => Promise<boolean>): Promise<boolean> {
		try { return await ask() }
		catch (error) {
			if (error instanceof ChangeSetGitError && error.localConfiguration) throw error
			diagnostics.warn(`specdesk: could not tell ${question} while rebuilding change set ${record.id} of project ${record.projectId}, so its content counts as lost (D208): ${error instanceof ChangeSetGitError ? `${error.message} ${error.detail}` : error instanceof Error ? error.message : String(error)}`)
			return true
		}
	}

	/** 搬到旁邊保留（`stale`、`orphans`）、重建時還沒有看過的 ref。 */
	async function unrecordedKeptRefs(session: GitSession, clone: string, projectId: string, id: string): Promise<readonly Readonly<{ ref: string; commit: string }>[]> {
		const recorded = await (await options.changeSets()).recordedKeptRefs(projectId, id)
		return [...await listRefs(session, clone, `refs/specdesk/stale/${id}/`), ...await listRefs(session, clone, `refs/specdesk/orphans/${id}/`)].filter(item => !recorded.has(item.ref))
	}

	/**
	 * 保留下來、資料庫不認得的 ref（{@link unrecordedKeptRefs}，包括這次重建剛搬開的）裡有沒有重建之後沒有的內容：資料庫還原到寫入之前時，它記的
	 * head 還找得到，看起來什麼都沒少，那次寫入卻只剩在備份鏈、衝突的我方版本或之前搬開的 ref 裡。不用比的：
	 * - 資料庫記的 head 和備份，以及它們的祖先；資料庫已經算進去的衝突（編號不大於 `syncCount`），解決過的也留著 ref；
	 * - 還沒有人寫過的備份（寫入序號是 0，和自己的 base 沒有差異）；
	 * - 這次才搬開的（`moved`），是採用的備份或另一個要比的 ref 的祖先：之後的狀態看過它了（例如衝突之後採用了目標分支的版本，才備份）。以前搬開的
	 *   不算：之後的狀態是從那次重建接下去的，那次可能已經少了內容，資料庫連標過都忘了。
	 * 自己和重建的 head 都沒有改過的路徑不算，差別只來自目標分支；備份裡還沒解決的衝突另外看我方版本還在不在。讀不懂的分不出來，算有。
	 */
	async function keptRefsHoldMore(session: GitSession, clone: string, record: ChangeSetRecord, refs: readonly Readonly<{ ref: string; commit: string }>[], rebuilt: Readonly<{ head: string; base: string; conflicts: readonly Readonly<{ path: string; oursCommit: string }>[]; adopted: string | undefined; moved: ReadonlySet<string> }>): Promise<boolean> {
		const known: string[] = []
		for (const commit of [record.headCommit, record.backupCommit, record.backupPendingCommit]) if (commit && isCommitId(commit) && await resolveCommit(session, clone, commit) !== undefined) known.push(commit)
		const candidates = refs.flatMap(({ ref, commit }) => {
			const [, kind, number] = /\/(head|backup|conflicts\/(\d+)\/ours)$/u.exec(ref) ?? []
			return kind === undefined || (number !== undefined && Number(number) <= record.syncCount) ? [] : [{ commit, moved: rebuilt.moved.has(ref), backup: kind === 'backup', base: refs.find(item => item.ref === `${ref.slice(0, ref.lastIndexOf('/'))}/base`)?.commit }]
		})
		const later = [...new Set([...(rebuilt.adopted ? [rebuilt.adopted] : []), ...candidates.map(item => item.commit)])]
		const { workspacePath } = await requireRepository(record.projectId)
		for (const { commit, moved, backup, base: keptBase } of candidates) {
			let seen = false
			for (const other of known) seen ||= await isAncestor(session, clone, commit, other)
			if (moved) for (const other of later) seen ||= (other !== commit || other === rebuilt.adopted) && await isAncestor(session, clone, commit, other)
			if (seen) continue
			const metadata = backup ? parseBackupMessage((await commitTreeParentsMessage(session, clone, commit)).message) : undefined
			if (backup && metadata?.changeSetId !== record.id) return true
			const base = metadata?.baseCommit ?? keptBase
			if (base === undefined || await resolveCommit(session, clone, base) === undefined) return true
			if (metadata?.sequence === 0 && (await changedPaths(session, clone, base, commit, workspacePath)).length === 0) continue
			const conflicted = new Set<string>()
			for (const conflict of metadata?.conflicts ?? []) {
				const path = `${workspacePath}/${conflict.path}`
				conflicted.add(path)
				if (rebuilt.conflicts.some(item => item.path === conflict.path && item.oursCommit === conflict.oursCommit)) continue
				if (await resolveCommit(session, clone, conflict.oursCommit) === undefined || !(await identicalPaths(session, clone, conflict.oursCommit, rebuilt.head, [path])).has(path)) return true
			}
			const paths = (await changedPaths(session, clone, rebuilt.head, commit, workspacePath)).filter(path => !conflicted.has(path))
			const untouched = await identicalPaths(session, clone, base, commit, paths)
			const untouchedInHead = await identicalPaths(session, clone, rebuilt.base, rebuilt.head, paths)
			if (paths.some(path => !(untouched.has(path) && untouchedInHead.has(path)))) return true
		}
		return false
	}

	/**
	 * 重建採用的（或本機已經有內容的）備份裡有資料庫不知道的寫入時，把寫入者加進寫入紀錄（D541）。備份只列出寫入者、沒有分類，所以標成不知道寫過哪些分類
	 * （`*`，算作改到的每個分類的作者，D178）。備份是資料庫記下的那一份（`recorded`）時，裡面的寫入資料庫都知道，只補整個不認得的人；
	 * 不是時分不出哪些寫入是新的，裡面的每一個人都標，包括已經認得的。回傳裡面有沒有對不到帳號的人（{@link hasUnmatchedWriter}）。
	 */
	async function recordBackupAuthors(id: string, metadata: BackupMetadata, recorded: boolean): Promise<Readonly<{ unmatched: boolean }>> {
		const store = await options.changeSets()
		const known = recorded ? await store.authors(id) : []
		for (const author of metadata.authors) {
			if (!known.some(item => item.accountId === author.accountId && item.via === author.via)) await store.recordAuthors(id, author, [UNKNOWN_CATEGORY])
		}
		return { unmatched: await hasUnmatchedWriter(metadata.authors) }
	}

	/**
	 * 寫入者裡有沒有對不到帳號的，例如帳號在資料庫備份之後才建立：那個人重新登入會是新的 ID，擋不到自己核准自己寫的，所以和查不出是誰寫的一樣，
	 * 在操作紀錄標明（`unknownWriters`），不擋核准（D543 (2)、D579 (9)）。
	 */
	async function hasUnmatchedWriter(authors: readonly Readonly<{ accountId: string }>[]): Promise<boolean> {
		const store = await options.changeSets()
		for (const accountId of new Set(authors.map(author => author.accountId))) if (await store.accountDisplayName(accountId) === undefined) return true
		return false
	}

	/**
	 * 資料庫比本機的變更集 ref 舊時，把 ref 裡的寫入者加進寫入紀錄（呼叫端在改正資料庫之前呼叫）：
	 * - 內部的 commit 寫了寫入者和分類，照它記（D543，{@link readWriteTrail}）；
	 * - 以前的版本留下的 commit 沒有寫：本機最後一個備份裡有資料庫不知道的寫入時（不是資料庫記得的備份，備份的 head 也不是資料庫記得的 head 或它的
	 *   祖先），照 D541 記備份列出的寫入者。
	 * 回傳本機最後一個備份的寫入序號，以及有沒有寫入兩邊都查不出是誰寫的：沒有寫明、也不在那個備份裡，最後一個就是資料庫記得的
	 * 進行中寫入時不算。寫入者對不到帳號時也算查不出來（{@link hasUnmatchedWriter}）。
	 */
	async function recordCommittedAuthors(session: GitSession, clone: string, record: ChangeSetRecord, head: string, base: string): Promise<Readonly<{ unknownWriters: boolean; sequenceFloor: number | undefined }>> {
		const store = await options.changeSets()
		const trail = await readWriteTrail(session, clone, { changeSetId: record.id, head, known: [record.headCommit, base] })
		const names = new Map<string, string>()
		for (const { accountId, via, category } of trail.authors) {
			if (!names.has(accountId)) names.set(accountId, await store.accountDisplayName(accountId) ?? accountId)
			await store.recordAuthors(record.id, { accountId, via, displayName: names.get(accountId)! }, [category])
		}
		const chain = await resolveCommit(session, clone, backupChainRef(record.id))
		const read = chain === undefined ? undefined : await commitTreeParentsMessage(session, clone, chain)
		const backup = read && parseBackupMessage(read.message)
		// 不比寫入序號：資料庫還原過，序號可能重複。
		const backupHead = read?.parents[0]
		const newer = backup !== undefined && backupHead !== undefined && chain !== record.backupCommit && chain !== record.backupPendingCommit && !await isAncestor(session, clone, backupHead, record.headCommit)
		const listed = newer ? await recordBackupAuthors(record.id, backup, trail.complete) : undefined
		const unmatched = listed?.unmatched === true || await hasUnmatchedWriter(trail.authors)
		const sequenceFloor = backup?.sequence
		if (trail.complete || unmatched) return { unknownWriters: unmatched, sequenceFloor }
		// 備份的 head 和它之前的寫入都在備份裡，包括沒有讀到的（比讀到的都舊）。
		const backedUp = newer ? trail.commits.findIndex(item => item.commit === backupHead) : -1
		if (backedUp < 0 && trail.truncated) return { unknownWriters: true, sequenceFloor }
		const unnamed = (backedUp < 0 ? trail.commits : trail.commits.slice(0, backedUp)).filter(item => !item.named)
		const interrupted = record.pendingWriter !== null && unnamed.length === 1 && unnamed[0] === trail.commits[0]
		return { unknownWriters: unnamed.length > 0 && !interrupted, sequenceFloor }
	}

	/**
	 * 重建之前，本機還留著這個變更集以前的內容：搬開保留的 worktree 和 ref、衝突的我方版本，或資料庫不知道的備份。資料庫還原過時，裡面可能有
	 * 它不知道的寫入，搬開的紀錄也可能跟著不見。
	 */
	async function keepsContent(session: GitSession, clone: string, projectId: string, record: ChangeSetRecord): Promise<boolean> {
		const names = await readdir(join(layoutOf(projectId).root, 'salvage')).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? [] : [record.id])
		if (names.some(name => name.includes(record.id))) return true
		const chain = await resolveCommit(session, clone, backupChainRef(record.id))
		if (chain !== undefined && chain !== record.backupCommit && chain !== record.backupPendingCommit) return true
		for (const prefix of [`refs/specdesk/stale/${record.id}/`, `refs/specdesk/orphans/${record.id}/`, `${CONFLICT_REF_PREFIX}${record.id}/`])
			if ((await listRefs(session, clone, prefix)).some(item => !item.ref.endsWith('/base'))) return true
		return false
	}

	/**
	 * 重建一個在 clone 裡找不到 Git 資料的開啟中變更集（呼叫端持有變更集的鎖、在寫入閘門裡；`backups` 是讀得到的遠端備份）。
	 * 遠端的備份是不是自己的，先只看 ref 指到的 commit（23 §3 第 7 點〔推得：D87〕）：
	 * - 是資料庫記的備份或正要推的備份：自己的；讀不到時維持「暫時無法使用」、下次再試；
	 * - 簽章用目前或舊的金鑰驗得過、是這個 ID（D210）：服務推過、資料庫的紀錄比較舊，也算自己的，採用它；
	 * - 其他（包括 trailer 壞掉、太大、讀不到的）：外來的，不採用、不刪，停止備份、標出來等人決定（D209），內容照沒有備份處理。
	 * 自己的備份照備份重建（只採用 Workspace 的變更、衝突照樣存在）；資料庫的寫入序號比那個備份推出去時大、資料庫的 head
	 * 又不在備份裡時，最後的寫入沒推上去，標成內容丟失（D208；沒有衝突的同步不改寫入序號，不算）。沒有備份時內容回到目標
	 * 分支的版本，標成內容丟失（D208）；證得出從來沒有寫入過的變更集沒有東西丟失，不標（D548 (8)）。內容沒少、本機留著的 ref 卻有資料庫不認得的寫入時也標（{@link keptRefsHoldMore}）。
	 * 舊的 worktree 目錄還在（clone 壞掉的情況）時搬到 `salvage/` 保留，照 {@link salvage}
	 * 併進來。一律回到草稿、寫入序號加一（D184）。鎖住之後重新讀，已經放棄或 merge 的不重建；merge 結果不明的也不重建，等
	 * 結果確定（D541）：內容和核准可能已經進目標分支。採用的備份裡資料庫不知道的寫入者見 {@link recordBackupAuthors}。
	 */
	async function rebuildOne(context: ProjectContext, projectId: string, id: string, backups: readonly FetchedBackup[]): Promise<void> {
		const store = await options.changeSets()
		const record = await store.get(projectId, id)
		if (!record || record.state !== 'open' || record.mergePending !== null) return
		const clone = layoutOf(projectId).clone
		const worktree = worktreeOf(projectId, id)
		await closeEngine(projectId, id)
		const found = backups.find(item => item.id === id)
		const exact = found !== undefined && (found.commit === record.backupCommit || found.commit === record.backupPendingCommit)
		if (exact && !found.metadata && found.unreadable === true) {
			diagnostics.warn(`specdesk: the remote backup of change set ${id} cannot be read; the change set stays unavailable and is retried after the next fetch.`)
			return
		}
		// 自己推的備份讀得到、但格式壞掉：不會自己變好，照沒有備份處理（D208），不一直重試。
		const malformedOwn = exact && !found.metadata
		const remote = found?.metadata ? await remoteOf(projectId) : undefined
		const outcome = await options.gitLock.shared(projectId, () => remoteSession(remote?.material ?? { kind: 'none' }, async (session) => {
			const earlier = await settleRebuild(session, store, record)
			if (earlier.finished) return { lostReason: null }
			if (await resolveCommit(session, clone, changeSetRef(id))) return undefined
			const known = async (commit: string | null | undefined) => typeof commit === 'string' && isCommitId(commit) && await resolveCommit(session, clone, commit) !== undefined
			// 自己的備份：資料庫記的那一個，或簽章驗得過的（採用比較新的那一份，D210）。
			let backup: (FetchedBackup & { metadata: BackupMetadata }) | undefined
			let anchorSequence: number | null = null
			if (found?.metadata && remote) {
				// fetch 下來的暫時 ref 已經刪了：再 fetch 一次，確定備份和它的 parent 都在 clone 裡。
				const fetched = await fetchRefs(session, clone, remote.target, [`+${backupRefOf(remote, id)}:${fetchedBackupRef(id)}`])
				if (!fetched.ok) throw remoteError(fetched, false)
				if (exact) {
					backup = { ...found, metadata: found.metadata }
					anchorSequence = found.commit === record.backupCommit ? record.backupSequence : record.backupPendingSequence
				}
				else {
					if (await isOwnSignedBackup(session, projectId, clone, id, found.commit, record.backupSequence)) {
						backup = { ...found, metadata: found.metadata }
						const anchor = await anchorOf(session, clone, found.commit, [record.backupCommit, record.backupPendingCommit])
						anchorSequence = anchor === undefined ? null : anchor === record.backupCommit ? record.backupSequence : record.backupPendingSequence
					}
				}
			}
			const foreign = found !== undefined && !backup && !malformedOwn ? found.commit : null
			const target = await targetCommit(session, projectId, record.targetBranch).catch(() => undefined)
			const kept = await keepsContent(session, clone, projectId, record)
			// 先算出結果，最後才換上（{@link installRebuilt}）：在那之前失敗或伺服器關閉時什麼都沒動，下次重來。
			// 留下來的 base、備份鏈和資料庫不認得的衝突（例如只有變更集的 ref 不見了）搬到旁邊，重建只建立、不蓋掉。
			const leftover = await planKeptRefs(session, clone, id, 'stale', undefined, { conflictsAfter: record.syncCount })
			const leaving = new Set(leftover.updates.filter(update => update.commit === null).map(update => update.ref))
			const unrecorded = [...await unrecordedKeptRefs(session, clone, projectId, id), ...leftover.kept]
			// 留下來的 worktree：還在原位，或上一次中斷時已經搬到 `salvage/`。
			const keptPath = earlier.kept !== null ? join(layoutOf(projectId).root, ...earlier.kept.split('/')) : worktree
			const keptWorktree = existsSync(keptPath)
			const recovered = keptWorktree && await recoverKept(context, keptPath)
			let refs: readonly RefUpdate[]
			let unknownWriters = false
			let result: { base: string; head: string; source: 'backup' | 'salvage' | 'none'; lostReason: string | null; conflicts: readonly PreparedConflict[]; syncCount: number; ignoredPaths: readonly string[]; droppedConflicts: readonly string[] }
			if (backup && remote) {
				const base = await known(backup.metadata.baseCommit) ? backup.metadata.baseCommit : await known(record.baseCommit) ? record.baseCommit : target
				if (!base) throw new ChangeSetError('change_set.target_missing', `The target branch ${record.targetBranch} of change set ${id} no longer exists.`)
				// 建立 ref 之前先記（同 `recordAuthors`）：之後中斷時，內容已經在本機，不能少記寫入者。
				unknownWriters = (await recordBackupAuthors(id, backup.metadata, exact)).unmatched
				let built
				try { built = await prepareBackup(session, projectId, id, backup, base, await store.authors(id), leaving) }
				finally { await deleteRef(session, clone, fetchedBackupRef(id)).catch(() => {}) }
				refs = built.refs
				// 最後的寫入有沒有推上去（D208）：寫入序號比採用的備份推出去時大，而且資料庫的 head 不在備份裡。
				const headInBackup = await known(record.headCommit) && await isAncestor(session, clone, record.headCommit, backup.commit)
				// 比對的是採用的備份所接的、資料庫記的備份；都接不上時用資料庫記的備份（本機在那之後的寫入被換掉了）。
				const reference = anchorSequence ?? record.backupSequence
				const writesAfter = reference !== null ? record.writeSequence > reference : backup.parents[0] !== record.headCommit && !await known(record.headCommit)
				result = { base, head: built.head, source: 'backup', lostReason: writesAfter && !headInBackup ? 'stale_backup' : null, conflicts: built.conflicts, syncCount: built.syncCount, ignoredPaths: built.ignoredPaths, droppedConflicts: built.droppedConflicts }
			}
			else {
				if (remote) await deleteRef(session, clone, fetchedBackupRef(id)).catch(() => {})
				// 資料庫記的 head 還在 clone 裡（例如沒有寫過）：照它重建，內容沒有丟失。
				const headKnown = await known(record.headCommit) && await known(record.baseCommit)
				const salvageable = recovered && existsSync(join(keptPath, ...(await requireRepository(projectId)).workspacePath.split('/'))) && await known(record.baseCommit)
				const base = headKnown || salvageable ? record.baseCommit : target
				if (!base) throw new ChangeSetError('change_set.target_missing', `The target branch ${record.targetBranch} of change set ${id} no longer exists.`)
				const head = headKnown ? record.headCommit : base
				refs = [{ ref: changeSetRef(id), commit: head, expected: null }, { ref: baseRef(id), commit: base, expected: null }]
				result = { base, head, source: salvageable ? 'salvage' : 'none', lostReason: headKnown ? null : foreign ? 'foreign_backup' : malformedOwn ? 'malformed_backup' : 'no_backup', conflicts: [], syncCount: 0, ignoredPaths: [], droppedConflicts: [] }
			}
			let salvaged = false
			// 保留的 worktree 確定和資料庫記的內容相同（沒有保留的也算）。
			let sameAsKept = !keptWorktree
			let discarded: Readonly<{ reason: string; paths: readonly string[] }> | null = null
			let author: Readonly<{ categories: readonly WriteScope[] }> | null = null
			if (recovered) {
				const merged = await salvage(session, context, projectId, record, keptPath, result)
				discarded = merged.discarded
				sameAsKept = merged.unchanged
				// 不知道是誰寫的、沒有採用的內容：資料庫還原過時，可能是它不知道的寫入，分不出來就照丟失標（D208）。
				if (merged.unknown) result = { ...result, lostReason: result.lostReason ?? 'unknown_writer' }
				if (merged.head) {
					// 採用的差異包括 commit 過、沒推上去的寫入：內容沒有丟失。
					result = { ...result, head: merged.head, lostReason: merged.restoresCommitted ? null : result.lostReason }
					// 裡面可能有衝突，我方版本已經不在了：分不出來就照丟失標（D208）。
					if (merged.conflicted) result = { ...result, lostReason: result.lostReason ?? 'unknown_conflict' }
					author = merged.author
					salvaged = true
				}
				// 備份改過的檔案在 worktree 裡沒有改：可能是改回去的寫入，分不出哪一個比較新（D208）。
				if (merged.reverted) result = { ...result, lostReason: result.lostReason ?? 'unknown_revert' }
			}
			const unchanged = result.conflicts.length === 0 && result.droppedConflicts.length === 0 && (await changedPaths(session, clone, result.base, result.head, context.persistence.workspacePath)).length === 0
			// 只有證得出沒有人寫過才不標丟失（D548 (8)）：重建的內容和本機留下的都沒有修改、遠端沒有認不得或讀不懂的備份，資料庫也證得出來。
			// 採用的備份帶來的寫入者已經記下了。
			if (result.lostReason !== null && unchanged && sameAsKept && !kept && foreign === null && !malformedOwn && await store.neverWritten(projectId, id)) result = { ...result, lostReason: null }
			// 上一次重建中斷過，留下的東西分不出是誰的，已經搬開：可能少了內容（D208）。
			if (earlier.unsure) result = { ...result, lostReason: result.lostReason ?? 'interrupted_rebuild' }
			// 看起來什麼都沒少，本機留著的 ref 卻有重建之後沒有的內容：資料庫還原到那次寫入之前，照丟失標（D208）。內容留在保留的 ref 裡，記進操作紀錄，
			// 之後再重建時不再標一次。
			const held = { head: result.head, base: result.base, conflicts: result.conflicts, adopted: backup?.commit, moved: new Set(leftover.kept.map(item => item.ref)) }
			if (result.lostReason === null && await lostUnlessAnswered(record, 'whether the kept refs hold more', () => keptRefsHoldMore(session, clone, record, unrecorded, held))) result = { ...result, lostReason: 'unknown_ref' }
			// 寫入序號從採用的備份簽進的序號接下去，資料庫記下那個序號（23 §3 第 7 點〔推得：D182、D210〕）。
			const signedSequence = backup?.metadata.sequence ?? null
			// 資料庫還記著、備份裡已經沒有的衝突：兩邊的內容已經一樣時是自動解除的（D547 (6)），不算丟失。
			const settled = await settledConflictPaths(session, clone, { workspacePath: context.persistence.workspacePath, base: result.base, conflicts: await store.conflicts(id) })
			const created = refs.map(update => update.ref === changeSetRef(id) ? { ...update, commit: result.head } : update)
			const updates = [...leftover.updates.filter(update => !created.some(item => item.ref === update.ref)), ...created.map(item => ({ ...item, expected: leftover.updates.find(update => update.ref === item.ref)?.expected ?? null }))]
			await installRebuilt(session, context, record, { head: result.head, updates, unsure: earlier.unsure, kept: earlier.kept }, async (rebuildId, salvagedPath) => {
				const writer = record.pendingWriter
				if (author && writer) await store.recordAuthors(id, { accountId: writer.accountId, via: writer.via, displayName: writer.displayName }, author.categories, false)
				if (discarded) await store.recordDiscarded(projectId, id, { reason: discarded.reason, paths: [...discarded.paths], salvagedPath })
				await store.recordRebuilt(projectId, id, {
					rebuildId,
					baseCommit: result.base,
					headCommit: result.head,
					source: result.source,
					contentLost: result.lostReason !== null,
					// 內容整個回到目標分支的版本（D208）：丟失了，又沒有採用任何備份、保留的 worktree 也沒有任何差異被採用（寫入者沒有權限、
					// 對不到分類、和 base 沒有差異），也沒有照資料庫記的 head 重建。照最後的結果判斷，不照 salvage 之前選的來源。
					contentReset: result.lostReason !== null && result.source !== 'backup' && !salvaged && result.head === result.base,
					lostReason: result.lostReason,
					conflicts: await classifyConflicts(context, projectId, id, result.conflicts),
					settled: [...settled],
					syncCount: result.syncCount,
					ignoredPaths: result.ignoredPaths,
					droppedConflicts: result.droppedConflicts,
					salvagedPath,
					salvaged,
					unchanged,
					backupCommit: backup?.commit ?? null,
					backupSequence: signedSequence ?? (backup && !salvaged ? record.writeSequence + 1 : backup ? record.writeSequence : null),
					sequenceFloor: signedSequence,
					keptRefs: unrecorded.map(item => item.ref),
					foreignBackup: foreign,
					salvageDiscarded: discarded,
					unknownWriters,
				})
			})
			return { lostReason: result.lostReason }
		}))
		if (!outcome) return
		if (outcome.lostReason !== null) diagnostics.warn(`specdesk: change set ${id} of project ${projectId} was rebuilt with content lost (${outcome.lostReason}, D208).`)
		scheduleBackup(projectId, id)
	}

	/**
	 * 換上重建的結果（呼叫端持有 git 鎖）。每一步之間都可能中斷（git 失敗、伺服器關閉、程序被砍掉），所以先寫下進行中的紀錄（`rebuild-journal.ts`），
	 * 下次由 {@link settleRebuild} 接著做完或從頭重來：
	 * 1. 舊的 worktree 搬到 `salvage/`、記下已經搬開（上一次中斷時已經搬過的不動）；2. 建立新的 worktree；3. 記進資料庫（`save`），包括要不要標丟失；4. 搬開留下的 ref、建立新的 ref。
	 * 變更集的 ref 最後才有：在那之前變更集一直是暫時無法使用，沒有人能寫；有了之後資料庫一定已經記好。
	 */
	async function installRebuilt(session: GitSession, context: ProjectContext, record: ChangeSetRecord, rebuilt: Readonly<{ head: string; updates: readonly RefUpdate[]; unsure: boolean; kept: string | null }>, save: (rebuildId: string, salvagedPath: string | null) => Promise<void>): Promise<void> {
		const { projectId, id } = record
		const { root, clone } = layoutOf(projectId)
		const worktree = worktreeOf(projectId, id)
		const rebuildId = randomBytes(16).toString('hex')
		const salvage = rebuilt.kept ?? (existsSync(worktree) ? salvagePathOf(id) : null)
		const journal = { rebuildId, head: rebuilt.head, salvage, moved: rebuilt.kept !== null, updates: rebuilt.updates, unsure: rebuilt.unsure }
		await writeRebuildJournal(root, id, journal)
		await options.onRebuildStep?.(id, 'marked')
		if (salvage !== null && rebuilt.kept === null) {
			await moveAside(projectId, id, '', salvage)
			// 建立新的 worktree 之前先記下：之後 `salvage/` 裡的不見了，才不會把原位新建的當成舊的（{@link settleRebuild}）。
			await writeRebuildJournal(root, id, { ...journal, moved: true })
		}
		await options.onRebuildStep?.(id, 'moved')
		await addWorktree(session, clone, worktree, rebuilt.head, context.persistence.workspacePath)
		await removeStaleState(context, worktree)
		await options.onRebuildStep?.(id, 'built')
		await save(rebuildId, salvage)
		await options.onRebuildStep?.(id, 'recorded')
		await updateRefs(session, clone, rebuilt.updates)
		await options.onRebuildStep?.(id, 'installed')
		await clearRebuildJournal(root, id)
	}

	/**
	 * 接手上一次中斷的重建（{@link installRebuilt}；呼叫端持有變更集的鎖和 git 鎖）：
	 * - 已經記進資料庫：補完 ref（`finished`）。已經建好、只是 git 回報失敗的也算。之後又有別的變化、補不上時從頭重建，這時的 worktree 是完整的；
	 * - 還沒記進資料庫：把新的 worktree 清開，從頭重建。舊的已經搬到 `salvage/` 的留在那裡，直接從那裡讀（`kept`），不搬回原位：伺服器死掉之後，上一次的
	 *   `git worktree add` 可能還活著，失敗時會刪掉原位的目錄；原位也可能還有別人留下的紀錄。
	 *
	 * 磁碟上可能是唯一一份的東西只搬到 `salvage/`，不刪；只有和重建的 head 完全相同的才刪。git 建到一半的和 Workspace 沒有改過的確定是重建自己建的，其他的
	 * 分不出來（例如 clone 也不見了），由呼叫端標丟失（`unsure`，D208）；搬到 `salvage/` 的已經不見（例如被人刪掉）時也標，不知道裡面還有什麼。這件事也寫進
	 * 紀錄，再中斷也不會忘記。
	 */
	async function settleRebuild(session: GitSession, store: ChangeSetStore, record: ChangeSetRecord): Promise<Readonly<{ finished: boolean; unsure: boolean; kept: string | null }>> {
		const { projectId, id } = record
		const { root, clone } = layoutOf(projectId)
		const worktree = worktreeOf(projectId, id)
		const again = { finished: false, unsure: false, kept: null }
		await clearDiscarded(root, id)
		const read = await readRebuildJournal(root, id)
		const unfinished = await isUnfinishedWorktree(clone, worktree)
		if (read === undefined && !unfinished) return again
		const journal = read === 'unreadable' ? undefined : read
		if (journal && await store.rebuildRecorded(projectId, id, journal.rebuildId)) {
			const remaining = journal.head === record.headCommit ? await remainingUpdates(session, clone, journal) : undefined
			if (remaining) await updateRefs(session, clone, remaining)
			await clearRebuildJournal(root, id)
			return { ...again, finished: remaining !== undefined }
		}
		// 變更集已經有 ref：重建早就做完，只是紀錄沒有刪掉、資料庫又還原過。
		if (await resolveCommit(session, clone, changeSetRef(id)) !== undefined) {
			await clearRebuildJournal(root, id)
			return again
		}
		const salvage = journal?.salvage ?? null
		const kept = salvage !== null && existsSync(join(root, ...salvage.split('/'))) ? salvage : null
		// 搬開的位置沒有、原位有：還沒搬開時，原位的就是舊的。已經搬開（或分不出搬了沒有）時是搬開的不見了，標丟失；原位的可能是剩下的唯一一份，照樣當成
		// 留下來的內容，不丟掉。
		const original = salvage !== null && kept === null && !unfinished && existsSync(worktree)
		let unsure = journal === undefined || journal.unsure || (salvage !== null && kept === null && (!original || journal.moved !== false))
		const remember = () => writeRebuildJournal(root, id, { rebuildId: '', head: '', updates: [], ...journal, salvage, unsure })
		if (!original && existsSync(worktree)) {
			const same = unfinished || journal === undefined ? undefined : await sameAsHead(session, projectId, worktree, journal.head)
			unsure ||= !unfinished && same === undefined
			if (unsure) await remember()
			if (same === 'all' || (await readdir(worktree)).length === 0) await discardWorktree(projectId, id)
			else await moveAside(projectId, id, 'rebuild-')
		}
		if (!original) await forgetWorktree(clone, worktree)
		if (unsure) await remember()
		else if (kept === null) await clearRebuildJournal(root, id)
		await options.onRebuildStep?.(id, 'discarded')
		return { finished: false, unsure, kept }
	}

	/** 重建還沒做的 ref 更新；clone 裡沒有重建的 head，或 ref 已經是別的樣子時回傳 undefined。 */
	async function remainingUpdates(session: GitSession, clone: string, journal: Readonly<{ head: string; updates: readonly RefUpdate[] }>): Promise<readonly RefUpdate[] | undefined> {
		if (await resolveCommit(session, clone, journal.head) === undefined) return undefined
		const remaining: RefUpdate[] = []
		for (const update of journal.updates) {
			const current = await resolveCommit(session, clone, update.ref) ?? null
			if (current === update.commit) continue
			if (current !== update.expected) return undefined
			remaining.push(update)
		}
		return remaining
	}

	/**
	 * worktree 的 HEAD 還是 `head`，而且沒有任何改動（包括沒有追蹤的和被忽略的檔案）：`all` 是整個 worktree，`workspace` 是只有 Workspace 外面有改動。
	 * 其他情況，或讀不到（例如 clone 不見了）時回傳 undefined；git 沒有回答時丟出錯誤。
	 */
	async function sameAsHead(session: GitSession, projectId: string, worktree: string, head: string): Promise<'all' | 'workspace' | undefined> {
		try {
			const status = await worktreeStatus(session, worktree, (await requireRepository(projectId)).workspacePath)
			if (status.head !== head || status.dirty) return undefined
			return (await worktreeStatus(session, worktree, '.')).dirty ? 'workspace' : 'all'
		}
		catch (error) {
			if (error instanceof ChangeSetGitError && error.localConfiguration) throw error
			await resolveCommit(session, layoutOf(projectId).clone, 'HEAD')
			return undefined
		}
	}

	/**
	 * 重建在 clone 裡找不到 Git 資料的開啟中變更集（重新 clone 之後，以及之後每次 fetch，23 §6）。只讀需要的備份；讀不到時
	 * 什麼都不做：變更集維持「暫時無法使用」，下次再試，不把它們當成沒有備份（23 §3 第 7 點〔推得：D87〕）。每個變更集在
	 * 自己的鎖和寫入閘門裡重建（封存之後不重建）；被其他人持有的變更集跳過，下一次再重建。
	 */
	async function rebuildMissing(projectId: string): Promise<void> {
		if (!await stateAllows(projectId, 'changeset.manage')) return
		const store = await options.changeSets()
		const open = await store.list(projectId, ['open'])
		if (open.length === 0) return
		const clone = layoutOf(projectId).clone
		// 中斷過的重建即使 ref 已經建好，也要收尾。
		const started = await rebuildsInProgress(layoutOf(projectId).root)
		const missing = await options.gitLock.shared(projectId, () => local(async (session) => {
			const result: ChangeSetRecord[] = []
			// merge 結果不明的等結果確定再重建（D541），不用讀它的備份。
			for (const record of open) if (record.mergePending === null && (started.has(record.id) || await resolveCommit(session, clone, changeSetRef(record.id)) === undefined)) result.push(record)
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
				await guardedOrSkip(projectId, record.id, () => rebuildOne(context, projectId, record.id, backups))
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
	 * fetch 再處理。
	 *
	 * 同步完之後的 {@link ChangeSetServiceOptions.afterSync} 會等變更集的鎖，所以這個函式一定要在 fetch 佇列**外面**執行（`fetcher.ts` 的
	 * `afterFetched`）：在佇列裡的話，拿著那把鎖等 fetch 的 merge 和它會互相等待，整個專案的 fetch、merge、同步都停住。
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
			if (closed) return
			await guardedOrSkip(projectId, id, async () => { await engineFor(projectId, id, true) }).catch((error: unknown) => {
				if (!(error instanceof ChangeSetError && error.code === 'change_set.unavailable'))
					diagnostics.warn(`specdesk: reconciling change set ${id} of project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`)
			})
		}
		await rebuildMissing(projectId)
		const records = await store.list(projectId)
		const moved: string[] = []
		for (const record of records.filter(item => item.state === 'open')) {
			// 正在關閉：剩下的下次啟動之後的 fetch 再同步。
			if (closed) return
			try {
				await guardedOrSkip(projectId, record.id, async () => {
					const before = await store.get(projectId, record.id)
					if (before?.state !== 'open') return
					const after = await syncLocked(projectId, record.id, { kind: 'system' })
					if (after.baseCommit !== before.baseCommit) moved.push(record.id)
				})
			}
			catch (error) {
				// 目標分支被刪掉、變更集暫時無法使用這類情況只記 log，下一次 fetch 再試；其他變更集照常同步。
				if (!(error instanceof ChangeSetError && (error.code === 'change_set.target_missing' || error.code === 'change_set.unavailable')))
					diagnostics.warn(`specdesk: syncing change set ${record.id} of project ${projectId} failed: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
		// base 移動過的變更集：放開所有變更集的鎖之後再處理（P1-14 的影響確認串，`afterSync`）。
		for (const id of moved) {
			if (closed) return
			await runAfterSync(projectId, id, undefined)
		}
		await flushBackups(projectId)
		await sweepOrphans(projectId, records)
	}

	/**
	 * 資料庫裡沒有開啟中的變更集、卻還在的 Git 資料（崩潰在建立 ref 或 worktree 之後、寫進資料庫之前；或資料庫從比較舊的
	 * 備份還原）：worktree 和 `refs/specdesk/change-sets/<id>` 搬到旁邊保留，不直接刪掉（23 §6〔推得〕），記進操作紀錄。
	 * 已經放棄或 merge 的變更集照常清掉。備份鏈的 ref 留給刪除遠端備份用。每個 ID 在自己的鎖和寫入閘門裡處理（封存之後不動）。
	 */
	async function sweepOrphans(projectId: string, records: readonly ChangeSetRecord[]): Promise<void> {
		const open = new Set(records.filter(record => record.state === 'open').map(record => record.id))
		const closedIds = new Set(records.filter(record => record.state !== 'open').map(record => record.id))
		const entries = await readdir(layoutOf(projectId).worktrees).catch(() => [] as string[])
		const refs = await options.gitLock.shared(projectId, () => local(session => listRefs(session, layoutOf(projectId).clone, CHANGE_SET_REF_PREFIX))).catch(() => [])
		const candidates = new Set([...entries, ...refs.map(item => item.ref.slice(CHANGE_SET_REF_PREFIX.length)), ...await rebuildsInProgress(layoutOf(projectId).root)])
		for (const entry of candidates) {
			if (open.has(entry) || !isUuidV7(entry)) continue
			await guardedOrSkip(projectId, entry, async () => {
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
		await closeEngine(projectId, id)
		const kept = await options.gitLock.shared(projectId, () => local(session => keepExisting(session, projectId, id)))
		if (kept) await (await options.changeSets()).note(projectId, id, 'change_set.worktree_kept', { reason: 'not in the database', head: kept.head, keptRef: kept.keptRef, keptRefs: kept.keptRefs, keptAt: kept.salvagedPath })
	}


	function beginClose(): void {
		closed = true
		for (const id of [...timers.keys()]) cancelBackup(id)
	}

	return Object.freeze({
		extension,
		list,
		get,
		view,
		open,
		rename,
		markReady,
		write,
		acceptTarget,
		read,
		compareIndexes,
		compareIndexesHeld,
		reviewedPaths,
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
		async resetBackupBackoff(projectId: string) {
			if (resetBackupDenied(projectId)) await flushBackups(projectId)
		},
		withChangeSetLock: <T>(_projectId: string, id: string, run: () => Promise<T>) => locks.run(id, run),
		tryWithChangeSetLock: <T>(_projectId: string, id: string, run: () => Promise<T>) => locks.tryRun(id, run),
		async cleanupMergedHeld(projectId: string, id: string) {
			cancelBackup(id)
			forgetBackupDenied(id)
			try { await removeGitData(projectId, id) }
			catch (error) { diagnostics.warn(`specdesk: could not remove the local Git data of merged change set ${id}: ${error instanceof Error ? error.message : String(error)}`) }
			await enqueueBackupWork(projectId, id, () => deleteBackup(projectId, id)).catch((error: unknown) => {
				diagnostics.warn(`specdesk: could not delete the backup of merged change set ${id}; it is retried after the next fetch: ${error instanceof Error ? error.message : String(error)}`)
				return false
			})
		},
		changedCategories,
		openMergeChangeSet,
		overlaps: overlapsOf,
		refHead: (projectId: string, id: string) => local(session => resolveCommit(session, layoutOf(projectId).clone, changeSetRef(id))),
		async reconcileHeld(projectId: string, id: string) {
			await engineFor(projectId, id, true)
			return requireChangeSet(projectId, id)
		},
		beginClose,
		async close() {
			beginClose()
			await Promise.allSettled([...inflight.values()].flatMap(set => [...set]))
		},
	})
}
