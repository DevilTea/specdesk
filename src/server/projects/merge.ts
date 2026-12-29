import { isUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic } from '../../domain/validation'
import { diagnostics as log } from '../../logging/diagnostics'
import { isPersistenceBusyError } from '../../persistence/busy'
import type { AuditActor, AuditEventInput } from '../../platform/accounts/audit'
import { MANIFEST_PATH } from '../../persistence/paths'
import { unknownResourceText, type ApprovalEvaluation } from '../../platform/change-sets/approvals'
import { MERGE_PUSH_ATTEMPTS, MergeError, pushDeniedGuidance, pushRejectedGuidance, type ContentRestrictionCode, type OtherRestrictionCode } from '../../platform/change-sets/merge'
import { activeMergeWait, ChangeSetError, type ChangeSetRecord, type ChangeSetStore } from '../../platform/change-sets/store'
import { signMergeMessage, verifyMergeMessage, type ProjectSigner } from '../../platform/change-sets/signature'
import { formatMergeMessage, parseApprovedBy, parseIdentity, parseMergeMessage, specdeskTrailerLines, type TrailerIdentity, type Via } from '../../platform/change-sets/trailers'
import { ChangeSetGitError, changedPaths, commitTreeParentsMessage, containsCommit, isAncestor, isSymbolicRef, resolveCommit, SERVICE_COMMIT_IDENTITY, updateRefs } from '../../platform/git/change-sets'
import { gitTemporaryDirectory, withGitSession, type GitCredentialMaterial, type GitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import { checkedOutBranch, createSquashCommit, mergeCandidates, pushToBranch, remoteBranchCommit, resetCheckoutKeep } from '../../platform/git/merge'
import type { GitFailure } from '../../platform/git/operations'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import { checksPendingText, checksUnavailableText, contradictionNodes, openCheckDiagnostics, waivedContradictions, workspaceValidationDiagnostics, type OpenChecks } from './workspace-validation'
import { mergeOwner } from './claim-owners'
import { claimsSettled, releaseClaims } from '../../platform/semantic/claim-runner'
import { projectRefusal, ProjectStateError, type ProjectOperation } from '../../platform/projects/state'
import type { TokenService } from '../../platform/projects/tokens'
import type { BackupSigner } from '../../platform/secret-key'
import { holdsConnectionStamp, type ProjectRepositoryStore, type RepositoryRecord } from '../../platform/repositories/store'
import { matchesAnyBranchPattern } from '../../platform/workspace/branch-patterns'
import type { ValidationDiagnostic, WorkspaceIndexConfig } from '../../platform/derived-index/index'
import type { DecisionBinding } from '../../platform/reviews/decision-binding'
import { PRODUCT_IMPACT_POLICY } from '../../product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import { branchMergeDirection } from '../../platform/workspace/branch-model'
import { combineWorkspace, createMergeCommit, gitMergeTree, insideWorkspace, workspacePathBlocked } from '../../platform/git/branch-merge'
import { checkMergeCommits, type MergeValidation } from '../../platform/derived-index/merge-check'
import type { ApprovalService } from './approvals'
import { changeSetView, closingCategories, requireTokenAuthorRight, type ChangeSetService, type ChangeSetView } from './change-sets'
import { CREDENTIAL_FAILURES, fetchFailureCategory, fetchFailureText, type FetchOutcome } from './fetcher'
import type { ProjectGitLock } from './git-lock'
import { KeyedQueue } from './keyed-queue'
import { projectDataLayout } from './layout'
import { ProjectRuntimeError, type ProjectRuntimeRegistry } from './registry'
import { parseStoredRemote, type RemoteParseContext } from './setup'
import type { WorkspaceSettingsService } from './workspace-settings'
import type { ProjectWriteGate } from './write-gate'

/**
 * 變更集的 merge（P0-13；23 §5、§6，22 §2、§3、§4、§4.1，29 §7、§8；D22、D24、D86、D127、D128、D129、D182、D183、D185、D187、
 * D197、D202、D206）。
 *
 * **誰能 merge**（22 §1.1、§1.2、§2）：有 `changeset.merge` 的成員在 Workbench（session），或帶這個權限的個人 token 透過 API；
 * Agent token 一律不行（`merge.agent_token`），MCP 也不提供 merge 的工具。權限每次重新計算（token 用 `recheck`，政策禁止個人
 * token 帶不能授予 Agent token 的權限時它就沒有 `changeset.merge`），在變更集的鎖和寫入閘門裡再檢查一次。
 *
 * **鎖的順序**：變更集的鎖（D182：merge 期間寫入、改目標、放棄、核准一律等待）→ 目標分支的佇列（22 §3：同一個目標分支上的
 * merge 一律排隊；23 §5 第 6 點：之後的系統歸檔、分支合併也排進同一個佇列，{@link MergeService.withTargetQueue}）→ 寫入閘門
 * （封存之後沒有 merge 落地）→ 專案的 git 鎖（只在 git 操作的那一段）。merge 前的 fetch（`fetchNow`）在寫入閘門**外面**：fetch
 * 之後的復原要拿寫入閘門，排在等待中的封存後面，在閘門裡 fetch 會互相等待。fetch 佇列裡的工作不等變更集的鎖，等變更集的鎖的
 * 後續工作（同步之後的影響確認串）在 fetch 佇列外面（`fetcher.ts` 的 `afterFetched`）：merge 拿著變更集的鎖在等 fetch。
 *
 * **步驟**（23 §5 第 2 點），每一次嘗試：
 * 1. fetch（`fetchNow`，和定期的 fetch 排隊）；失敗時不 merge（`merge.fetch_failed`：變更集不變，不記成「退回」）。已經有結果不明的
 *    紀錄時紀錄留著，回應 `merge.result_unknown`（D244）。
 * 2. 照剛 fetch 的遠端確定（{@link settle}）：記下的 commit 已經在目標分支上，或目標分支上有這個變更集簽章驗得過的 merge（D216；
 *    上一次結果不明，或資料庫比遠端舊）就標成已 merge、不再 push（不會 merge 兩次）。結果不明的紀錄還在、目標分支還是那次 push
 *    的 parent 時，推同一個 commit（同一個租約），不重新做下面的步驟（{@link repush}：按的人要有 `changeset.merge`，核准不重新
 *    計算；本機找不到那個 commit 時回應 `merge.result_unknown`，不重建新的 commit）。
 * 3. 同步到最新的目標分支（`syncHeld`，D133、D176）；有衝突就停止（合併前的限制）。
 * 4. 合併前的限制（22 §3，第 0 階段生效的部分，D187；`src/platform/change-sets/merge.ts` 的表格），全部沒通過的項目一次回傳
 *    （`merge.restrictions`），記成「退回」（`change_set.merge_refused`，D206）。
 * 5. squash commit（D86）：樹是同步之後的變更集 head，唯一的 parent 是目標分支目前的 commit，author 和 committer 是 bot 的身分
 *    （G0 設定的 `botIdentity`，預設 `specdesk <specdesk@specdesk.invalid>`；D27、D128、D217），訊息帶 trailer（22 §4.1、D128、
 *    D129：寫入的人、merge 當下還有效的核准人、執行的人；用個人 token 時是 `via personal-token:<id>`），最後一行是服務的 HMAC 簽章
 *    （`Specdesk-Signature`，D216，`SecretKeyring.changeSetMerges`）。trailer 在關閉變更集之前寫，關閉會刪掉核准。
 * 6. push 之前在資料庫記下這個 commit（`merge_pending_commit`），再 push（只在目標分支還是 parent 時更新，`--force-with-lease`）。
 *    沒有成功時看遠端的目標分支（D183、23 §5 第 5 點〔推得〕）：
 *    - 遠端已經是這個 commit：push 其實成功了；
 *    - 遠端換了別的 commit（non-fast-forward，例如同時有程式碼 PR merge 進來；也可能這次 push 其實落地了、之後又有人推）：紀錄
 *      留著，從步驟 1 再做一次，fetch 之後照祖先關係確定；最多 push {@link MERGE_PUSH_ATTEMPTS} 次，之後回應 `merge.target_moving`；
 *    - 遠端沒有動、遠端明確回報拒絕（`! [remote rejected]`、`! [rejected]`，已經連上 receive-pack）：ref 鎖住、unpacker 失敗這類
 *      暫時的原因回應 `merge.push_failed`（可以再試）；其他是權限或分支保護（D24），不重試，回應 `merge.push_rejected` 和設定
 *      指引（23 §2 第 2 點、§7.1）；
 *    - 認證失敗（D119、D202：認證、找不到 repo、主機金鑰改變；沒有連上 receive-pack）：照 fetch 的條件把專案標成認證失效，回應
 *      `project.credentials_invalid`；
 *    - 認證通過、但沒有寫入權限（D227：HTTPS 的 403、唯讀的 deploy key，`push_denied`）：權限造成的拒絕，不重試，回應
 *      `merge.push_rejected` 和設定指引，專案**不**進入認證失效；
 *    - 遠端沒有動、又沒有明確的拒絕（連線中斷、程序被砍、逾時），或連遠端都讀不到：結果不明（伺服器可能稍後才更新 ref），紀錄
 *      留著（`change_set.merge_unconfirmed`），回應 `merge.result_unknown`；這段期間寫入、改標題、核准和撤回都拒絕
 *      （`change_set.merge_pending`），放棄可以（D219），再按一次 merge 推同一個 commit。
 *    目標分支被刪除一律確定沒有落地（租約只在目標分支還是 base 時更新，23 §5 第 5 點）。明確的拒絕、認證失敗只有新建的 commit 第一次
 *    push 時才算確定沒有落地，清掉紀錄、記成「退回」；重推時這些都只代表這一次沒有成功（前一次 push 可能還在進行），紀錄留著，回應結果不明（23 §5 第 5 點〔推得：D183〕）。git 逾時時整個程序群組一起砍掉（包括 `git-remote-https`、`ssh`），之後
 *    不會再有這個程序送出的 push。
 * 7. push 成功：標成已 merge（`change_set.merged`，同一個交易刪掉衝突和核准）；本機的遠端追蹤分支移到新的 commit，Workspace 設定
 *    重新讀（`invalidate`），merge commit 上驗證過的設定記成目標分支最後一份有效設定（`recordLanded`，23 §2〔推得：D225〕）；目標是專案預設分支、專案還未初始化時轉成正常（初始化變更集，29 §8、D181）；clone 的主要 worktree
 *    跟上遠端（{@link resetCheckout}）。最後（離開目標分支的佇列之後）刪掉變更集在本機的 worktree 和 ref，以及遠端的備份（D87）。
 *
 * **崩潰和不一致**（23 §5 第 5 點，D183：以遠端 Git 為準）：服務啟動時（{@link MergeService.recoverOnStartup}：有開啟中變更集或
 * 結果不明的 merge 的專案各 fetch 一次，fetch 之前不判定沒有落地）和每次 fetch 之後（{@link MergeService.afterFetch}，在同步之前），
 * 每個開啟中的變更集，以及結果不明時放棄的變更集（D219），照遠端確定：記下的 commit 已經在目標分支上（祖先關係，不看簽章），或
 * 目標分支上有它簽章驗得過的 merge（D216，Kind、ID、目標分支都對得上），就標成已 merge、做步驟 7，資料庫比遠端舊、沒有任何紀錄、
 * 已經放棄（操作紀錄帶 `previousState`）時也一樣。結果不明的紀錄只在目標分支不是記下的 base（`merge_pending_base`）時清掉：push
 * 帶租約，目標分支離開 base 之後不可能再落地；本機找不到記下的 commit 時也照 base 判斷。目標分支還是 base 時紀錄留著。目標分支每次 fetch
 * 只掃一次新增的那一段（{@link scanTarget}）。squash commit 不寫進本機的分支，push 落地之後才移動本機的遠端追蹤分支，所以
 * 「本機 commit 了但沒 push 成功的 merge」不會留在任何 ref 上。每次 fetch 之後 clone 的主要 worktree 也跟上遠端。服務關閉時
 * （{@link MergeService.close}）不再接受新的 merge，等進行中的 push 結束。
 *
 * **自稱已 merge**（D216）：目標分支上自稱是某個開啟中變更集的 merge（Kind、ID、目標分支都對得上），簽章卻驗不過時，**不**把
 * 變更集標成已 merge（有 push 權限的人就能寫這種 commit，標成已 merge 會刪掉變更集在本機和遠端備份裡還沒 merge 的內容），記一筆
 * `change_set.merge_claim_unverified`、記在變更集上（`merge_claim_commit`）讓 Workbench 標出，並擋住這個變更集的 merge
 * （`merge.claimed`），交給人處理：放棄變更集，或看過之後解除（D218，{@link MergeService.dismissClaim}）。
 *
 * **專案狀態**（29 §8、D197、D185）：`changeset.merge`（未初始化也開放，給初始化變更集；封存和認證失效時拒絕）。封存流程先
 * 停止接受新的 merge（{@link MergeService.stopMerges}，`merge.stopped`；在鎖外面等主張算完的也停），再等佇列清空（{@link MergeService.drainMergeQueue}）。
 * 刪除中的專案找不到。
 *
 * **還沒算完的主張**（D499）：合併前的限制不等證明。影響到的主張還沒有結果時不 merge，回應 `merge.checks_pending` 和還剩幾個（算過、沒有結果的是 `merge.checks_unavailable`），在背景
 * 繼續算，變更集的鎖、目標分支的佇列和寫入閘門都放掉；不記成「退回」，內容沒有問題。放掉之後最多等 {@link MergeServiceOptions.checksGraceMs}，算完了就從頭再做一次（fetch、同步、
 * 檢查），所以小的主張不必再按一次；按的時候內容換了，照當時的內容重新檢查。「算完後 merge」（D506，`merge-waits.ts`）用同一個流程一直等到算完，但內容換了就不 merge（{@link MergeIntent}）。
 */

export type MergeServiceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	repositories: () => Promise<ProjectRepositoryStore>
	changeSets: () => Promise<ChangeSetStore>
	tokens?: () => Promise<TokenService>
	changeSetService: () => ChangeSetService
	approvals: () => ApprovalService
	workspaceSettings: () => WorkspaceSettingsService
	registry: () => ProjectRuntimeRegistry
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	writeGate: ProjectWriteGate
	gitLock: ProjectGitLock
	allowLocalRemotes?: boolean
	git?: GitSessionOptions
	/**
	 * merge 前的 fetch（`fetcher.fetchFirst`）：在變更集的鎖和目標分支的佇列裡呼叫，所以它不能等任何要拿變更集的鎖的事（`git-lock.ts`
	 * 的順序），等的時間也有上限。之後會呼叫 {@link MergeService.afterFetch}。
	 */
	fetchNow: (projectId: string) => Promise<FetchOutcome>
	/** 測試用：等目標分支的佇列最多多久（`keyed-queue.ts`）。 */
	lockWaitMs?: number
	/** 簽 squash commit、驗證目標分支上的 merge 的金鑰（`SPECDESK_SECRET_KEY` 導出的子金鑰，D216；驗證接受目前和舊的金鑰）。 */
	mergeSigner: () => BackupSigner
	/** 測試用：在資料庫記下要 push 的 commit 之後、push 之前（丟出錯誤模擬崩潰）。 */
	afterRecordPending?: (changeSetId: string, commit: string) => Promise<void>
	/** 影響到的主張還沒算完時，放掉鎖之後最多等多久再試（預設 {@link CHECKS_GRACE_MS}）；0 是不等。 */
	checksGraceMs?: number
	/** 測試用：每一次 push 之前（例如讓遠端在這時候前進）。 */
	beforePush?: (changeSetId: string, attempt: number) => Promise<void>
	/** 測試用：push 成功之後、標成已 merge 之前（丟出錯誤模擬崩潰）。 */
	afterPush?: (changeSetId: string, commit: string) => Promise<void>
	/** 測試用：掃描目標分支找 merge 時（`full` 是整段歷史，`incremental` 只看上次之後新增的）。 */
	onScan?: (projectId: string, branch: string, kind: 'full' | 'incremental') => void
	/** 衍生索引和 `validate` 的設定（P1-04）；預設是產品的設定（`src/product/workspace-index.ts`）。 */
	workspaceIndex?: WorkspaceIndexConfig
	/**
	 * 擋這個變更集 merge 的 Review 留言串（P1-10，`reviews.ts` 的 `mergeBlockers`；22 §3、27 §3、D126）。沒給（只測 merge 本身的測試）時
	 * 這一項視為通過；伺服器一定給。
	 */
	reviewBlockers?: (projectId: string, changeSetId: string) => Promise<readonly Readonly<{ id: string; state: string; anchor: Readonly<Record<string, string>> }>[]>
	/**
	 * 合併前限制的「影響確認」那一列（P1-14，`reviews.ts` 的 `impactMergeDiagnostics`；22 §3、27 §3.1、D148、D149、D151、D152）：沒通過的
	 * 項目（`merge.impact_confirmations`、`merge.impact_finalizers`）。沒給（只測 merge 本身的測試）時這一項視為通過；伺服器一定給。
	 */
	impactBlockers?: (projectId: string, changeSetId: string) => Promise<readonly Diagnostic[]>
	/**
	 * 合併前限制「沒有這個 merge 新造成的已知矛盾」的豁免（22 §3、11 §7.4，D472；`reviews.ts` 的 `mergeWaivers`）：錨定在這些節點上、算進這個變更集的 merge 的
	 * 留言串記錄的 Decision 綁定。沒給（只測 merge 本身的測試）時沒有豁免；伺服器一定給。
	 */
	contradictionWaivers?: (projectId: string, changeSetId: string | null, anchorIds: readonly string[], contains: (mergedCommit: string) => Promise<boolean>) => Promise<readonly DecisionBinding[]>
}>

/** 影響到的主張還沒算完時，merge 和分支合併在鎖外面總共等多久（只算等的時間，不算重做的時間）。 */
export const CHECKS_GRACE_MS = 3000

export type MergeResult = Readonly<{
	changeSet: ChangeSetView
	/** 目標分支上的 squash commit。 */
	commit: string
	/** true：這次沒有 push，是照遠端 Git 確認了上一次結果不明的 merge（23 §5 第 5 點）。 */
	recovered: boolean
	/**
	 * merge 結果的驗證裡只警告、不擋 merge 的診斷（22 §3：指向已軟刪除資源的引用，D58、D110；P1-04）。照遠端確認的 merge
	 * （`recovered`）沒有重新驗證，是空的。
	 */
	warnings: readonly ValidationDiagnostic[]
}>

/** 這次 merge 是照哪一個版本按的（D506）：變更集在鎖裡已經不是它時丟出 `merge.changed`，不 merge。 */
export type MergeIntent = Readonly<{
	/** 按的人看到的寫入序號和目標世代（D182）。 */
	seen: Readonly<{ writeSequence: number; targetGeneration: number }>
	/** 「算完後 merge」的那一次：取消或換掉之後不再 merge；影響到的主張一直等到算完，不限時間。 */
	waitId?: string
}>

/** 一項看內容的限制；`details` 是它底下的每一筆（沒有細項時是空的），merge 兩者都列。 */
type ContentRestriction = Readonly<{ restriction: Diagnostic; details: readonly Diagnostic[] }>

/** 判斷內容擋不擋時看的變更集紀錄。 */
export type JudgedChangeSet = Pick<ChangeSetRecord, 'id' | 'baseCommit' | 'headCommit' | 'source'>

export type MergeService = Readonly<{
	merge(idOrSlug: string, id: string, actor: ProjectActor, intent?: MergeIntent): Promise<MergeResult>
	/** 每次 fetch 之後（在變更集的同步之前）：照遠端 Git 確定還沒確定的 merge，找出自稱的 merge，主要 worktree 跟上遠端。 */
	afterFetch(projectId: string): Promise<void>
	/** 開始關閉（同步）：不再接受新的 merge，還沒記下要 push 的 commit 的停下來（`merge.stopped`）。 */
	beginClose(): void
	/** 服務關閉時：{@link beginClose}，再等進行中和排隊中的 merge 結束（push 到一半不中斷）。 */
	close(): Promise<void>
	/** 服務啟動時：照本機最近一次 fetch 的結果確定還沒確定的 merge，再各 fetch 一次確定剩下的。 */
	recoverOnStartup(): Promise<void>
	/** 專案刪除時：丟掉這個專案在記憶體裡的狀態（目標分支的掃描結果）。 */
	forgetProject(projectId: string): void
	/**
	 * 變更集新造成的已知矛盾（`merge.contradictions`）裡，有效的豁免涵蓋的那幾筆，和 merge 用同一個判斷（22 §3，D472）：`validate_change_set` 的 `mergeBlocked` 用。`record` 是
	 * {@link contentRestrictions} 看的那一份。呼叫端已經檢查過身分，不能持有 git 鎖。
	 */
	waivedContradictions(projectId: string, record: JudgedChangeSet, merge: MergeValidation): Promise<ReadonlySet<ValidationDiagnostic>>
	/**
	 * merge 會因為變更集的內容拒絕、但衍生索引的驗證沒有列的那幾筆（Workspace 設定、Workspace 以外的檔案、沒有改任何東西…），和 merge 用同一份檢查（22 §3〔推得：D472〕）：
	 * `validate_change_set` 用。`preExisting` 是 base 上就有同樣的（只有 Workspace 設定會有）；`record` 是看的是哪一個 base 和 head。呼叫端已經檢查過身分、確認讀得到 base，不能持有 git 鎖。變更集
	 * 或 repo 的紀錄這時已經不在時是 undefined（還不知道，不是都通過）。
	 */
	contentRestrictions(projectId: string, changeSetId: string): Promise<Readonly<{ record: JudgedChangeSet; listed: readonly Readonly<{ diagnostic: ValidationDiagnostic; preExisting: boolean }>[] }> | undefined>
	/** 記憶體裡有掃描結果的變更集（診斷和測試用）：只該有要確定 merge 狀態的那些。 */
	scannedChangeSets(projectId: string): readonly string[]
	/**
	 * 解除自稱的 merge（D218）：建立者或有 `changeset.merge` 的人（session 或個人 token，Agent token 一律不行）看過 `commit`、確認不是
	 * 這個變更集的 merge 之後，清掉標記、恢復可以 merge，記進操作紀錄。`commit` 要是目前標記的那一個（CAS）。
	 */
	dismissClaim(idOrSlug: string, id: string, input: Readonly<{ commit: unknown }>, actor: ProjectActor): Promise<ChangeSetView>
	/** 封存流程（D185）：停止接受新的 merge。 */
	stopMerges(projectId: string): void
	resumeMerges(projectId: string): void
	/** 封存流程（D185）：等這個專案進行中和排隊中的 merge 結束。 */
	drainMergeQueue(projectId: string): Promise<void>
	/**
	 * 在目標分支的佇列裡執行（22 §3、23 §5 第 6 點）：之後 Review 歸檔的系統 merge（D74，第 1 階段）和分支合併（P0-14）用它，
	 * 和變更集的 merge 依序執行。呼叫端照「變更集的鎖 → 這個佇列 → 寫入閘門 → git 鎖」的順序取得。
	 */
	withTargetQueue<T>(projectId: string, branch: string, run: () => Promise<T>): Promise<T>
	/**
	 * 變更集和分支合併的 merge 用（D499）：`run` 因為影響到的主張還沒算完停下來時（`waitFor` 從錯誤取出是哪些），在鎖外面最多等 `graceMs` 再重做。封存中、服務關閉中時丟出
	 * `stopped`，正在等的也馬上停；`stopped` 要先看有沒有結果不明的 push（D544 (4)）。
	 */
	whenChecked<T>(projectId: string, stopped: () => Error | Promise<Error>, run: () => Promise<T>, waitFor: (error: unknown) => readonly string[], graceMs?: number): Promise<T>
	/**
	 * 分支合併（P0-14）用：和 {@link withTargetQueue} 一樣在目的分支的佇列裡執行，另外照 merge 的規則拒絕（封存中、服務關閉中：
	 * `stopped` 丟出的錯誤）並算進進行中的 merge（封存和關閉會等它結束，D185）。
	 */
	runTracked<T>(projectId: string, branch: string, stopped: () => Error | Promise<Error>, run: () => Promise<T>): Promise<T>
}>

/**
 * push 失敗時遠端明確回報的拒絕（`! [remote rejected]`、`! [rejected]` 那一行，表示已經連上 receive-pack、ref 沒有更新）：
 * `transient` 是可以再試的（ref 鎖住、unpacker 失敗、租約過時這類），`refused` 是權限或分支保護；沒有這一行時是 undefined（結果不明）。
 * ref 鎖住時各版本的 git 寫法不同：2.43 是 `failed to update ref`，2.51 是 `failed to update refs`，2.56 是 `reference already exists`。
 */
export function explicitRejection(detail: string): 'transient' | 'refused' | undefined {
	const lines = detail.split('\n').filter(line => /^\s*! \[(?:remote )?rejected\]/u.test(line))
	if (lines.length === 0) return undefined
	return lines.every(line => /failed to update ref|reference already exists|reference does not exist|unpacker error|failed to lock|cannot lock ref|unable to (?:update|create|write|lock)|incorrect old value|stale info|fetch first|non-fast-forward|shallow update not allowed/iu.test(line)) ? 'transient' : 'refused'
}

type Merger = Readonly<{ identity: TrailerIdentity; tokenType: 'agent' | 'personal' | null; permissions: readonly string[]; audit: AuditActor }>

type AttemptOutcome =
	| Readonly<{ kind: 'done'; result: MergeResult; target: string }>
	| Readonly<{ kind: 'retry' }>

/** 先開始、晚一點才等的工作：等到之前就失敗時不算沒有人處理的錯誤（等的時候照樣丟出來）。 */
function started<T>(work: Promise<T>): Promise<T> {
	work.catch(() => {})
	return work
}

export function createMergeService(options: MergeServiceOptions): MergeService {
	const remoteContext: RemoteParseContext = { allowInsecureHttp: options.git?.allowInsecureHttp === true, allowLocal: options.allowLocalRemotes === true, dataDirectory: options.dataDirectory }
	const queue = new KeyedQueue('the merge queue of', options.lockWaitMs)
	/** 封存流程停止了 merge 的專案（次數：同一個專案同時有兩個封存請求時，各自結束不會清掉對方的）。 */
	const stopped = new Map<string, number>()
	/** 進行中和排隊中的 merge（封存等它們結束）。 */
	const inflight = new Map<string, Set<Promise<unknown>>>()
	const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
	const layoutOf = (projectId: string) => projectDataLayout(options.dataDirectory, projectId)
	/** 每個專案、每個目標分支上次掃到的 tip 和找到的 merge（{@link scanTarget}）。 */
	const scans = new Map<string, Readonly<{ tip: string; byChangeSet: Map<string, Readonly<{ signed?: string; claims: readonly string[] }>> }>>()
	/** 服務正在關閉：不再接受新的 merge，等進行中的結束（{@link MergeService.close}）。 */
	let closing = false
	const queueKey = (projectId: string, branch: string) => `${projectId}\u0000${branch}`

	async function gitOptions(): Promise<GitSessionOptions> {
		return { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
	}

	/** git session；本機的 git 失敗變成 `change_set.git_failed`（輸出只寫進 log）。 */
	async function session<T>(material: GitCredentialMaterial, work: (session: GitSession) => Promise<T>): Promise<T> {
		try {
			return await withGitSession(material, work, await gitOptions())
		}
		catch (error) {
			if (error instanceof ChangeSetGitError) {
				log.warn(`specdesk: a merge git operation failed (${error.failure}): ${error.detail}`)
				throw new ChangeSetError('change_set.git_failed', `${error.message} Nothing was merged; try again.`)
			}
			throw error
		}
	}

	/** 只讀本機 clone 的 git 操作（在 git 鎖的共用區段，和重新 clone 協調）。 */
	function local<T>(projectId: string, work: (session: GitSession) => Promise<T>): Promise<T> {
		return options.gitLock.shared(projectId, () => session({ kind: 'none' }, work))
	}

	/** 這個專案的 merge 簽章（D216、D224）：金鑰加上專案 slug，別的專案簽的在這裡驗不過。 */
	async function mergeSigner(projectId: string): Promise<ProjectSigner> {
		const project = await (await options.projects()).findProject(projectId)
		if (!project) throw notFound()
		return { signer: options.mergeSigner(), project: project.slug }
	}

	async function assertState(projectId: string, operation: ProjectOperation): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) throw notFound()
		const refusal = projectRefusal(state, operation)
		if (refusal) throw new ProjectStateError(refusal)
	}

	async function requireRepository(projectId: string): Promise<RepositoryRecord> {
		const record = await (await options.repositories()).repository(projectId)
		if (!record) throw new ProjectStateError({ code: 'project.not_configured', operation: 'changeset.merge', message: 'The project is not set up yet: its repository is not connected (G0).' })
		return record
	}

	async function requireOpen(projectId: string, id: string): Promise<ChangeSetRecord> {
		const record = isUuidV7(id) ? await (await options.changeSets()).get(projectId, id) : undefined
		if (!record) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
		if (record.state !== 'open') throw new ChangeSetError('change_set.closed', `The change set is ${record.state}; only an open change set can be merged.`)
		return record
	}

	/**
	 * 執行 merge 的人和他現在的權限（每次讀資料庫；token 重新計算，22 §1.2）。不是成員、token 不屬於這個專案或已經失效時當成
	 * 找不到專案。Agent token 一律拒絕；沒有 `changeset.merge` 時 `auth.scope_denied`。
	 */
	async function resolveMerger(projectId: string, actor: ProjectActor): Promise<Merger> {
		const merger = await resolveActor(projectId, actor)
		if (merger.tokenType === 'agent') throw new MergeError('merge.agent_token', 'Agent tokens cannot merge change sets (22 §1.2). Merge in the Workbench, or with a personal token through the API.')
		if (!merger.permissions.includes('changeset.merge'))
			throw new ProjectError('auth.scope_denied', 'Merging a change set needs `changeset.merge` in this project (22 §1.1).', { requiredKeys: ['changeset.merge'] })
		return merger
	}

	/** 在鎖外面等主張算完的 merge（{@link whenChecked}），停止接受 merge 時叫醒。 */
	const waiting = new Map<string, Set<() => void>>()
	const accepts = (projectId: string) => !closing && (stopped.get(projectId) ?? 0) === 0
	/** 封存、關機時：正在等的馬上停，不等主張算完。 */
	const wake = (projectId?: string) => {
		for (const [id, waiters] of waiting) if (projectId === undefined || id === projectId) for (const stop of [...waiters]) stop()
	}

	/**
	 * `run` 因為影響到的主張還沒算完停下來時（`waitFor` 給出是哪些），在鎖外面等一下，算完了再從頭做一次；總共等 `graceMs`，到了還沒算完就照原樣丟出去。等的時候不算進行中的
	 * merge（封存和關機不等它），所以每次做之前都重新看還接不接受，停止時正在等的也馬上丟 `stop()`：封存、關機說「沒有 merge 在進行」之後不會再 push。
	 */
	async function whenChecked<T>(projectId: string, stop: () => Error | Promise<Error>, run: () => Promise<T>, waitFor: (error: unknown) => readonly string[], graceMs = CHECKS_GRACE_MS): Promise<T> {
		let left = graceMs
		for (;;) {
			if (!accepts(projectId)) throw await stop()
			try { return await run() }
			catch (error) {
				const keys = waitFor(error)
				if (keys.length === 0 || left <= 0) throw error
				const from = performance.now()
				const outcome = await settledWithin(projectId, keys, left)
				if (outcome === 'stopped') throw await stop()
				left -= performance.now() - from
				if (outcome === 'expired') throw error
			}
		}
	}

	async function settledWithin(projectId: string, keys: readonly string[], graceMs: number): Promise<'settled' | 'expired' | 'stopped'> {
		let outcome: 'settled' | 'expired' | 'stopped' = 'settled'
		let waiters = waiting.get(projectId)
		if (!waiters) waiting.set(projectId, waiters = new Set())
		let timer: NodeJS.Timeout | undefined
		let stop: (() => void) | undefined
		const limit = new Promise<void>((resolve) => {
			const end = (how: 'expired' | 'stopped') => {
				outcome = how
				resolve()
			}
			if (Number.isFinite(graceMs)) timer = setTimeout(end, graceMs, 'expired')
			stop = () => end('stopped')
		})
		waiters.add(stop!)
		try {
			if (!accepts(projectId)) return 'stopped'
			await claimsSettled(keys, limit)
			return outcome
		}
		finally {
			clearTimeout(timer)
			waiters.delete(stop!)
			if (waiters.size === 0 && waiting.get(projectId) === waiters) waiting.delete(projectId)
		}
	}

	/** 操作的人和他現在在這個專案的權限（每次讀資料庫；token 重新計算）；不是成員或 token 失效時當成找不到專案。 */
	async function resolveActor(projectId: string, actor: ProjectActor): Promise<Merger> {
		if (actor.kind !== 'account') throw notFound()
		let merger: Merger
		if (actor.via) {
			if (actor.via.projectId !== projectId || !options.tokens) throw notFound()
			const checked = await (await options.tokens()).recheck(actor.via.tokenId, projectId)
			if (!checked.ok) throw notFound()
			const identity = checked.identity
			const via: Via = `${identity.type}-token:${identity.tokenId}`
			merger = { identity: { accountId: identity.account.id, displayName: identity.account.displayName, via }, tokenType: identity.type, permissions: identity.permissions, audit: actor }
		}
		else {
			const membership = await (await options.projects()).membership(projectId, actor.accountId)
			if (!membership) throw notFound()
			const displayName = await (await options.changeSets()).accountDisplayName(actor.accountId) ?? actor.accountId
			merger = { identity: { accountId: actor.accountId, displayName, via: '' }, tokenType: null, permissions: membership.permissions, audit: actor }
		}
		return merger
	}

	function track<T>(projectId: string, work: Promise<T>): Promise<T> {
		let set = inflight.get(projectId)
		if (!set) {
			set = new Set()
			inflight.set(projectId, set)
		}
		const entry = work.then(() => undefined, () => undefined)
		set.add(entry)
		void entry.finally(() => {
			set.delete(entry)
			if (set.size === 0 && inflight.get(projectId) === set) inflight.delete(projectId)
		})
		return work
	}

	// ---- merge ----

	const shuttingDown = () => new MergeError('merge.stopped', 'The server is shutting down, so it accepts no new merges; merge again once it is back.')
	const unknownWhileStopped = (why: string) => new MergeError('merge.result_unknown', `${why}, and an earlier push of this change set has an unknown result (D244); the change set cannot change until a fetch settles it, and merging again once merges are accepted again pushes the same commit.`)
	/** 伺服器正在關閉時不往下做：呼叫的地方這一次都還沒記下要 push 的 commit。之前那次 push 的結果不明（紀錄還在）時照實說，紀錄留著（D244）。 */
	function assertRunning(record?: ChangeSetRecord): void {
		if (!closing) return
		if (record?.mergePending) throw unknownWhileStopped('The server is shutting down')
		throw shuttingDown()
	}
	/**
	 * 等不到鎖，或本機的 git 失敗：這時的錯誤訊息說「沒有開始」「沒有 merge」。之前（或這一次）記下的 commit 還結果不明時不是這樣，改回
	 * 結果不明（D244）。
	 */
	async function unknownWhenPending<T>(projectId: string, id: string, run: () => Promise<T>): Promise<T> {
		try { return await run() }
		catch (error) {
			const busy = isPersistenceBusyError(error)
			if (!busy && !(error instanceof ChangeSetError && error.code === 'change_set.git_failed')) throw error
			if (!(await (await options.changeSets()).get(projectId, id))?.mergePending) throw error
			throw new MergeError('merge.result_unknown', `${busy ? 'Another operation kept this one waiting for too long' : 'A local Git operation failed'}, and a push of this change set has an unknown result, so whether it lands is still not known (D244); the change set cannot change until a fetch settles it, and merging again pushes the same commit.`)
		}
	}
	function beginClose(): void {
		closing = true
		wake()
	}

	/** 按的人看過的還是不是現在的內容（D506）。在變更集的鎖裡問：寫入、改目標和取消都要同一把鎖，問過之後到 push 之前不會變。 */
	function assertIntent(record: ChangeSetRecord, intent: MergeIntent | undefined): void {
		if (intent === undefined) return
		const { seen, waitId } = intent
		if (record.writeSequence !== seen.writeSequence || record.targetGeneration !== seen.targetGeneration)
			throw new MergeError('merge.changed', 'The content or the target of the change set has changed since the version this merge was asked for, so nothing was merged (D506). Look at the current version and merge again.')
		if (waitId !== undefined && activeMergeWait(record)?.id !== waitId) throw new MergeError('merge.changed', 'This merge was cancelled while it waited for the checks (D506); nothing was merged.')
	}

	async function merge(idOrSlug: string, id: string, actor: ProjectActor, intent?: MergeIntent): Promise<MergeResult> {
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw notFound()
		const projectId = project.id
		await resolveMerger(projectId, actor)
		await assertState(projectId, 'changeset.merge')
		if (!isUuidV7(id)) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
		// 之前那次 push 的結果還不明時照實說，不說「已經停止」（D544 (4)、D244、D580 (1)）。已經關閉的（放棄時可以留著那筆紀錄，D219）不會再推，和平常一樣回 `change_set.closed`。
		const stopError = async () => {
			const why = closing ? 'The server is shutting down' : 'The project is being archived'
			if ((await requireOpen(projectId, id)).mergePending) return unknownWhileStopped(why)
			return closing ? shuttingDown() : new MergeError('merge.stopped', `${why}, so it accepts no new merges (D185).`)
		}
		const changeSets = options.changeSetService()
		return whenChecked(projectId, stopError, () => track(projectId, unknownWhenPending(projectId, id, () => changeSets.withChangeSetLock(projectId, id, async () => {
			const record = await requireOpen(projectId, id)
			const outcome = await queue.run(queueKey(projectId, record.targetBranch), () => mergeQueued(projectId, id, actor, intent))
			releaseClaims(mergeOwner(id))
			// 清理在離開目標分支的佇列之後（刪遠端的備份要連線，不讓下一個 merge 等它），仍然持有變更集的鎖。
			await changeSets.cleanupMergedHeld(projectId, id)
			return outcome
		}))), error => error instanceof MergeError ? error.waitFor : [], intent?.waitId === undefined ? options.checksGraceMs : Infinity)
	}

	/** 在變更集的鎖和目標分支的佇列裡：fetch、確定上一次的結果、同步、檢查、push，non-fast-forward 時重做（有上限）。 */
	async function mergeQueued(projectId: string, id: string, actor: ProjectActor, intent: MergeIntent | undefined): Promise<MergeResult> {
		for (let attempt = 1; ; attempt++) {
			await assertState(projectId, 'changeset.merge')
			const record = await requireOpen(projectId, id)
			assertIntent(record, intent)
			assertRunning(record)
			const fetched = await options.fetchNow(projectId)
			if (!fetched.fetched) {
				// 持有變更集的鎖，等 fetch 的時候紀錄不會變。
				assertRunning(record)
				// 例如認證剛失效、專案剛封存：先回應狀態的拒絕。
				await assertState(projectId, 'changeset.merge')
				// 已經有結果不明的紀錄（之前那次 push 留下的，或這次 non-fast-forward 之後留著的）：紀錄留著，回應結果不明，不說「沒有
				// merge」（D244）。沒有紀錄時這次 merge 停止：變更集不變（維持開啟、核准保留，不記成「退回」），回應只帶分類（D205）。
				if (record.mergePending)
					throw new MergeError('merge.result_unknown', `Fetching the repository before the merge ${fetchFailureText(fetched)}, and an earlier push of this change set has an unknown result, so whether it lands is still not known (D244); the change set cannot change until a fetch settles it, and merging again pushes the same commit.`, { failure: fetchFailureCategory(fetched) })
				throw new MergeError('merge.fetch_failed', `Fetching the repository before the merge ${fetchFailureText(fetched)}, so nothing was merged (23 §2: a merge always fetches first); try again later.`, { failure: fetchFailureCategory(fetched) })
			}
			const outcome = await options.writeGate.shared(projectId, () => attemptOnce(projectId, id, actor, attempt, intent))
			if (outcome.kind === 'done') {
				await afterLanded(projectId, outcome.target, outcome.result.commit)
				return outcome.result
			}
		}
	}

	async function attemptOnce(projectId: string, id: string, actor: ProjectActor, attempt: number, intent: MergeIntent | undefined): Promise<AttemptOutcome> {
		await assertState(projectId, 'changeset.merge')
		const merger = await resolveMerger(projectId, actor)
		const store = await options.changeSets()
		let record = await requireOpen(projectId, id)
		// 先照剛 fetch 的遠端確定（D216、23 §5 第 5 點）：目標分支上已經有這個變更集的 merge（記下的 commit 在上面，或簽章驗得過的
		// merge；上一次結果不明、或資料庫比遠端舊）就不再 push；目標分支已經移到不含記下的 commit 的地方時清掉紀錄。fetch 之後的
		// 復原已經掃過目標分支時，這裡的掃描什麼都不做。
		await scanTarget(projectId, record.targetBranch, await settleableIds(projectId))
		const settled = await settle(projectId, record, { fetched: true })
		if (settled.merged) return { kind: 'done', result: { changeSet: await viewOf(settled.merged), commit: settled.merged.mergedCommit!, recovered: true, warnings: [] }, target: settled.merged.targetBranch }
		record = await requireOpen(projectId, id)
		const repository = await requireRepository(projectId)
		if (record.mergePending !== null) {
			// 結果還是不明（目標分支還是那次 push 的 parent）：再推同一個 commit，租約相同（23 §5 第 5 點〔推得：D183〕）。紀錄還在的期間
			// 變更集不能改變，所以內容和當時檢查過的相同。
			return repush(projectId, record, record.mergePending, merger, attempt, repository)
		}
		if (attempt > MERGE_PUSH_ATTEMPTS) {
			// non-fast-forward 重試到上限（這一輪只用來確定上一次 push 的結果）。
			await store.recordMergeRefused(projectId, id, { reason: 'non_fast_forward', attempts: MERGE_PUSH_ATTEMPTS, sequence: record.writeSequence }, merger.audit)
			throw new MergeError('merge.target_moving', `${record.targetBranch} kept moving while the merge was pushed (${MERGE_PUSH_ATTEMPTS} attempts), so nothing was merged; try again.`)
		}
		await options.changeSetService().syncHeld(projectId, id, merger.audit)
		record = await requireOpen(projectId, id)
		// 同步時照 Git 改正紀錄（`recordRecovered`）也算內容換了。
		assertIntent(record, intent)
		const checked = await restrictions(projectId, record, repository).catch((error: unknown) => {
			// 關閉時檢查被中斷（`interruptLongWork`）：還沒有 push，和還沒開始一樣。
			throw closing && error instanceof ProjectRuntimeError ? shuttingDown() : error
		})
		// 檢查的 worker 已經停了，沒有結果不是內容的問題，不記成「退回」。
		assertRunning()
		if (checked.diagnostics.length > 0) {
			await store.recordMergeRefused(projectId, id, { reason: 'restrictions', codes: [...new Set(checked.diagnostics.map(item => item.code))], sequence: record.writeSequence }, merger.audit)
			throw new MergeError('merge.restrictions', `The change set cannot be merged yet: ${checked.diagnostics.filter(item => item.code.startsWith('merge.')).map(item => item.message).join(' ')}`, { diagnostics: [...checked.diagnostics, ...openCheckDiagnostics(checked.checks, 'merge')] })
		}
		// 還沒有結果的主張（D499）：不 merge，也不記成「退回」，內容沒有問題；背景已經在算。
		if (checked.checks.unavailable.length > 0) throw new MergeError('merge.checks_unavailable', checksUnavailableText(checked.checks), { diagnostics: openCheckDiagnostics(checked.checks, 'merge') })
		if (checked.checks.remaining > 0) throw new MergeError('merge.checks_pending', checksPendingText(checked.checks), { checksPending: { remaining: checked.checks.remaining }, waitFor: checked.checks.keys })
		// 遠端的連線在記下 commit 之前準備好：解析不了遠端或認證時什麼都不記。
		await remoteOf(projectId, repository)
		const authors = await store.authors(id)
		const message = formatMergeMessage({
			title: record.title,
			changeSetId: id,
			targetBranch: record.targetBranch,
			authors: authors.map(author => ({ accountId: author.accountId, displayName: author.displayName, via: author.via })),
			approvedBy: checked.evaluation.approvedBy,
			mergedBy: merger.identity,
			...(record.kind === 'merge-change-set' && record.source ? { source: record.source.branch } : {}),
		})
		const clone = layoutOf(projectId).clone
		const signer = await mergeSigner(projectId)
		const identity = repository.botIdentity ?? SERVICE_COMMIT_IDENTITY
		const source = record.kind === 'merge-change-set' ? record.source : null
		// 合併變更集（23 §5.1）：一律產生兩個 parent 的 merge commit，不 squash。tree 是 Git 的 merge 結果（Workspace 以外的檔案，D220）
		// 把 Workspace 資料夾換成合併變更集的 head；一般的變更集照 D86 squash 成一個 commit。
		const commit = source !== null
			? await local(projectId, async s => createMergeCommit(s, clone, {
				tree: await combineWorkspace(s, clone, { outer: checked.outerTree!, workspaceFrom: record.headCommit, workspacePath: repository.workspacePath }),
				parents: [record.baseCommit, source.commit],
				message: (tree, parents) => signMergeMessage(signer, message, tree, parents),
				identity,
			}))
			: await local(projectId, s => createSquashCommit(s, clone, { treeOf: record.headCommit, parent: record.baseCommit, message: (tree, parents) => signMergeMessage(signer, message, tree, parents), identity }))
		// 正在關閉：還沒記下 commit，停在這裡什麼都沒改；記下之後就推完（或結果不明，重啟後照遠端確定）。
		assertRunning()
		// 記下之後就以遠端為準：寫進去了、回應卻遺失（丟出錯誤）時，紀錄照樣留著，下一次 merge 或 fetch 照一般的規則確定。
		await store.setMergePending(projectId, id, { commit, target: record.targetBranch, expected: { writeSequence: record.writeSequence, targetGeneration: record.targetGeneration, headCommit: record.headCommit, baseCommit: record.baseCommit } })
		const approvers = [...new Set(checked.evaluation.approvedBy.map(entry => entry.identity.accountId))]
		return pushRecorded(projectId, record, commit, { base: record.baseCommit, details: { approvers, mergedBy: merger.identity.accountId }, merger, attempt, repository, repush: false, warnings: checked.warnings })
	}

	/** 遠端的連線（每次照目前的平台設定重新解析遠端 URL 和認證）。 */
	async function remoteOf(projectId: string, repository: RepositoryRecord) {
		const repositories = await options.repositories()
		const stamp = await repositories.connectionStamp(projectId)
		const remote = parseStoredRemote(repository, remoteContext)
		const material = await repositories.credentialMaterial(projectId, repository)
		return { stamp, material, target: { url: remote.gitUrl, local: remote.local } }
	}

	/**
	 * 重推記下的 commit（結果不明之後再按 merge，23 §5 第 5 點〔推得：D183〕）。按的人要有 `changeset.merge`（呼叫端已經檢查）；
	 * 核准不重新計算，commit 的 trailer 已經記了核准人和執行 merge 的人，操作紀錄照 trailer 寫，另外記按的人。本機找不到記下的
	 * commit（例如重新 clone 之後）時推不出同一個 commit，回傳結果不明，不重建新的 commit。
	 */
	async function repush(projectId: string, record: ChangeSetRecord, pending: NonNullable<ChangeSetRecord['mergePending']>, merger: Merger, attempt: number, repository: RepositoryRecord): Promise<AttemptOutcome> {
		const clone = layoutOf(projectId).clone
		const recorded = await local(projectId, async s => await resolveCommit(s, clone, pending.commit) === undefined ? undefined : commitTreeParentsMessage(s, clone, pending.commit))
		if (recorded === undefined) {
			throw new MergeError('merge.result_unknown', `The merge commit recorded for this change set is no longer in the local clone (for example after a re-clone), and ${pending.target} is still at the commit it was built on, so whether it lands is not known and the same commit cannot be pushed again; the change set cannot change until a fetch shows ${pending.target} moved on or containing it.`)
		}
		const trailers = specdeskTrailerLines(recorded.message)
		const approvers = [...new Set(trailers.filter(line => line.key === 'Specdesk-Approved-By').map(line => parseApprovedBy(line.value)?.identity.accountId).filter((value): value is string => value !== undefined))]
		const mergedBy = trailers.filter(line => line.key === 'Specdesk-Merged-By').map(line => parseIdentity(line.value)?.accountId).find(value => value !== undefined) ?? null
		return pushRecorded(projectId, record, pending.commit, { base: pending.base, details: { approvers, mergedBy, pressedBy: merger.identity.accountId, repushed: true }, merger, attempt, repository, repush: true })
	}

	/**
	 * 推記下的 commit（只在目標分支還是 `base`，也就是它的 parent 時更新），照結果標成已 merge 或判斷是哪一種失敗。`repush` 是
	 * 結果不明之後再推同一個 commit。
	 */
	async function pushRecorded(projectId: string, record: ChangeSetRecord, commit: string, context: Readonly<{ base: string; details: NonNullable<AuditEventInput['details']>; merger: Merger; attempt: number; repository: RepositoryRecord; repush: boolean; warnings?: readonly ValidationDiagnostic[] }>): Promise<AttemptOutcome> {
		const { merger, attempt, base } = context
		const id = record.id
		const store = await options.changeSets()
		const clone = layoutOf(projectId).clone
		await options.afterRecordPending?.(id, commit)
		const { stamp, material, target } = await remoteOf(projectId, context.repository)
		await options.beforePush?.(id, attempt)
		const pushed = await options.gitLock.shared(projectId, () => session(material, async (s) => {
			const result = await pushToBranch(s, clone, target, commit, record.targetBranch, base)
			if (result.ok) return { landed: true as const }
			if ((CREDENTIAL_FAILURES as readonly string[]).includes(result.failure)) return { landed: false as const, failure: result, remote: undefined }
			return { landed: false as const, failure: result, remote: await remoteBranchCommit(s, clone, target, record.targetBranch) }
		})).catch((error: unknown) => {
			// 等不到 git 鎖（重新 clone 占著太久）：這次沒有 push，但要 push 的 commit 已經記下，照結果不明處理（不說「什麼都沒改」）。
			if (!isPersistenceBusyError(error)) throw error
			throw new MergeError('merge.result_unknown', 'The local clone was busy for too long, so the recorded merge commit was not pushed this time (D244); the change set cannot change until a fetch settles it, and merging again pushes the same commit.')
		})
		const landed = pushed.landed || (pushed.remote?.ok === true && pushed.remote.commit === commit)
		if (landed) {
			// 本機的遠端追蹤分支先跟上（有些 git 版本的 push 本來就會更新它）：之後不論在哪一步中斷，本機看到的目標分支都含有這個 merge。
			await moveTrackingRef(projectId, record.targetBranch, base, commit)
			await options.afterPush?.(id, commit)
			const merged = await store.markMerged(projectId, id, { commit, recovered: context.repush, details: { ...context.details, attempt }, categories: await closingCategories(options.changeSetService(), projectId, record) }, merger.audit)
			return { kind: 'done', result: { changeSet: await viewOf(merged), commit, recovered: context.repush, warnings: context.warnings ?? [] }, target: record.targetBranch }
		}
		return refused(projectId, record, commit, base, pushed.failure, pushed.remote, { stamp, attempt, actor: merger.audit, repush: context.repush })
	}

	/**
	 * push 沒有成功時，照遠端的目標分支判斷（D183、23 §5 第 5 點〔推得〕）。push 帶租約（只在目標分支還是 `base` 時更新）。
	 *
	 * 新建的 commit 第一次 push：這個 commit 沒有別的 push 在進行，所以這幾種情況確定沒有落地，清掉紀錄：認證失敗（沒有連上
	 * receive-pack）、沒有寫入權限的拒絕（D227，`push_denied`，同樣沒有連上 receive-pack）、遠端明確回報拒絕（`! [remote rejected]`、
	 * `! [rejected]`）。目標分支被刪除時不論第一次 push 或重推都確定沒有落地
	 * （租約只在目標分支還是 base 時更新，23 §5 第 5 點）。
	 *
	 * 重推（`repush`）：明確的拒絕只代表這一次沒有成功，前一次 push 可能還在伺服器上進行（例如 ref 還鎖著），紀錄一律留著，回傳
	 * 結果不明；之後的 fetch 看到目標分支離開 base 才清掉。
	 *
	 * 兩種都一樣：目標分支移到別的 commit 時可能是 non-fast-forward，也可能這次 push 落地了、之後又有人推，紀錄留著，重新 fetch
	 * 之後確定。目標分支還是 `base`、又沒有明確的拒絕（連線中斷、程序被砍、逾時），或讀不到遠端時結果不明：伺服器可能稍後才
	 * 更新 ref，紀錄留著、寫入照樣擋住，再按一次 merge 會推同一個 commit。
	 */
	async function refused(projectId: string, record: ChangeSetRecord, commit: string, base: string, failure: GitFailure, remote: Awaited<ReturnType<typeof remoteBranchCommit>> | undefined, context: Readonly<{ stamp: Awaited<ReturnType<ProjectRepositoryStore['connectionStamp']>>; attempt: number; actor: AuditActor; repush: boolean }>): Promise<AttemptOutcome> {
		const store = await options.changeSets()
		const id = record.id
		const branch = record.targetBranch
		log.warn(`specdesk: pushing the merge of change set ${id} to ${branch} failed (${failure.failure}): ${failure.detail}`)
		const credentials = async (failed: GitFailure): Promise<boolean> => {
			if (!(CREDENTIAL_FAILURES as readonly string[]).includes(failed.failure) || !context.stamp) return false
			try {
				return await (await options.projects()).markCredentialsFailedIf(projectId, { kind: 'system' }, (trx, projectRow) => holdsConnectionStamp(trx, projectRow, context.stamp!), failed.failure) !== undefined
			}
			catch (error) {
				log.warn(`specdesk: could not mark the credentials of project ${projectId} as failed: ${error instanceof Error ? error.message : String(error)}`)
				return true
			}
		}
		const refuse = async (reason: string) => {
			await store.clearMergePending(projectId, id, commit)
			await store.recordMergeRefused(projectId, id, { reason, failure: failure.failure, sequence: record.writeSequence }, context.actor)
		}
		const unknown = async (why: string): Promise<never> => {
			await store.recordMergeUnconfirmed(projectId, id, { failure: failure.failure, commit, target: branch, ...(context.repush ? { repushed: true } : {}) }, context.actor)
			throw new MergeError('merge.result_unknown', `${why} Whether the merge lands is not known; the change set cannot change until a fetch settles it, and merging again pushes the same commit.`, { failure: failure.failure })
		}
		// 認證失敗（D119、D202）：沒有連上就被拒絕。
		if (remote === undefined) {
			if (context.repush) {
				await store.recordMergeUnconfirmed(projectId, id, { failure: failure.failure, commit, target: branch, repushed: true }, context.actor)
				await credentials(failure)
				throw new ProjectStateError({ code: 'project.credentials_invalid', operation: 'changeset.merge', message: 'The Git host refused the project\'s credentials when the merge was pushed again, so whether the earlier push lands is still not known; it is settled once the credentials are updated and the repository is fetched again.' })
			}
			await refuse('credentials')
			const marked = await credentials(failure)
			throw new ProjectStateError({ code: 'project.credentials_invalid', operation: 'changeset.merge', message: marked ? 'The Git host refused the project\'s credentials, so the project is marked as having failed credentials and nothing was merged; a project administrator updates them to resume.' : 'The Git host refused the project\'s credentials, so nothing was merged.' })
		}
		// 認證通過、但沒有寫入權限（D227）：權限造成的拒絕，不重試，專案不進入認證失效。第一次 push 時被明確拒絕，確定沒有落地；
		// 重推時照下面明確拒絕的規則（紀錄留著）。
		if (failure.failure === 'push_denied' && !context.repush) {
			await refuse('push_rejected')
			throw new MergeError('merge.push_rejected', pushDeniedGuidance(branch), { failure: failure.failure })
		}
		if (!remote.ok) {
			// 連遠端都讀不到：不知道 push 有沒有進去，紀錄留著。
			if (await credentials(remote)) {
				await store.recordMergeUnconfirmed(projectId, id, { failure: failure.failure, commit, target: branch }, context.actor)
				throw new ProjectStateError({ code: 'project.credentials_invalid', operation: 'changeset.merge', message: 'The Git host refused the project\'s credentials after the push, so the merge result is settled once the credentials are updated and the repository is fetched again.' })
			}
			return unknown(`Pushing the merge to ${branch} failed and the Git host could not be read afterwards.`)
		}
		if (remote.commit === null) {
			// 目標分支被刪除：push 帶租約（只在目標分支還是 base 時更新），重推時前一次 push 也不可能再落地，確定沒有落地（23 §5 第 5 點）。
			await refuse('target_missing')
			throw new ChangeSetError('change_set.target_missing', `The branch ${branch} no longer exists on the remote, so nothing was merged.`)
		}
		if (remote.commit !== base) return { kind: 'retry' }
		const rejection = failure.failure === 'push_denied' ? 'refused' : explicitRejection(failure.detail)
		if (rejection !== undefined && context.repush)
			return unknown(`The Git host refused pushing the merge to ${branch} again (${failure.failure}), but the earlier push may still be in progress.${failure.failure === 'push_denied' ? ` ${pushDeniedGuidance(branch)}` : ''}`)
		if (rejection === 'transient') {
			// 遠端明確回報沒有更新（例如 ref 鎖住、unpacker 失敗）：沒有落地，可以再試，不是權限問題。
			await refuse('push_failed')
			throw new MergeError('merge.push_failed', `The Git host could not update ${branch} this time (${failure.failure}), so nothing was merged; try again.`, { failure: failure.failure })
		}
		if (rejection === 'refused') {
			// 遠端明確拒絕而分支沒有動：權限或分支保護（D24），不重試。
			await refuse('push_rejected')
			throw new MergeError('merge.push_rejected', pushRejectedGuidance(branch), { failure: failure.failure })
		}
		return unknown(`Pushing the merge to ${branch} broke off (${failure.failure}) while the branch was still at the commit it was built on.`)
	}

	async function viewOf(record: ChangeSetRecord): Promise<ChangeSetView> {
		return changeSetView(record, await (await options.changeSets()).conflicts(record.id))
	}

	// ---- 合併前的限制 ----

	/** 看內容的限制只能在 {@link contentRestrictions} 裡加（`validate_change_set` 才看得到），所以這裡不收。 */
	function diagnostic(code: OtherRestrictionCode, message: string, path = '/'): Diagnostic {
		return { code, path, message }
	}

	function contentDiagnostic(code: ContentRestrictionCode, message: string): Diagnostic {
		return { code, path: '/', message }
	}

	/**
	 * 一個變更集新造成的已知矛盾裡，有效的豁免涵蓋的那幾筆（merge 和 `validate_change_set` 的 `mergeBlocked` 共用）。別的變更集的豁免要 merge 的結果包含那次 merge
	 * （D394、D482 (4)）：變更集的 head（已同步到目標分支）；合併變更集的 head 是重放到目的分支上的結果，歷史裡沒有來源分支，另外看它 pin 的來源分支 commit。
	 */
	async function waivedIn(projectId: string, record: JudgedChangeSet, merge: MergeValidation): Promise<ReadonlySet<ValidationDiagnostic>> {
		if (!options.contradictionWaivers || merge.contradictions.length === 0) return new Set()
		const tips = record.source ? [record.headCommit, record.source.commit] : [record.headCommit]
		const contains = (mergedCommit: string) => local(projectId, s => containsCommit(s, layoutOf(projectId).clone, mergedCommit, tips))
		return waivedContradictions(merge, await options.contradictionWaivers(projectId, record.id, contradictionNodes(merge), contains), PRODUCT_IMPACT_POLICY)
	}

	/**
	 * 合併前的限制裡只看內容、衍生索引的驗證又沒有涵蓋的那幾項（{@link ContentRestrictionCode}）：merge 和 `validate_change_set`（{@link MergeService.contentRestrictions}）共用，
	 * 兩邊說的才會一樣（22 §3〔推得：D472〕）。不能持有 git 鎖。
	 */
	async function contentRestrictions(projectId: string, record: ChangeSetRecord, repository: RepositoryRecord): Promise<Readonly<{ found: readonly ContentRestriction[]; outerTree?: string }>> {
		const found: ContentRestriction[] = []
		const add = (restriction: Diagnostic, details: readonly Diagnostic[] = []) => { found.push({ restriction, details }) }
		const workspacePath = repository.workspacePath
		const clone = layoutOf(projectId).clone
		// 互不相干的讀取同時開始；照下面的順序等，結果和錯誤的順序不變。
		const settingsRead = started(options.workspaceSettings().readAt(projectId, { commit: record.headCommit }))
		const changed = await local(projectId, s => changedPaths(s, clone, record.baseCommit, record.headCommit, undefined))
		const outside = changed.filter(path => !path.startsWith(`${workspacePath}/`))
		const inside = changed.filter(path => path.startsWith(`${workspacePath}/`))
		if (outside.length > 0) add(contentDiagnostic('merge.outside_workspace', `The change set changes files outside the Workspace folder (${outside.slice(0, 5).join(', ')}), which specdesk never merges (D70).`))
		// 合併變更集可以是空的（22 §3「變更集不是空的」那一列不適用）：例如衝突全部採用目的分支的版本，merge commit 照樣記下來源已經合併。
		if (inside.length === 0 && record.kind !== 'merge-change-set') add(contentDiagnostic('merge.empty', 'The change set changes nothing in the Workspace, so there is nothing to merge.'))
		let outerTree: string | undefined
		if (record.kind === 'merge-change-set' && record.source) {
			const source = record.source
			const outer = await local(projectId, async (s) => {
				const tree = await gitMergeTree(s, clone, record.baseCommit, source.commit)
				return { merged: await isAncestor(s, clone, source.commit, record.baseCommit), tree, blocked: await workspacePathBlocked(s, clone, tree.tree, workspacePath) }
			})
			outerTree = outer.tree.tree
			if (outer.merged) add(contentDiagnostic('merge.source_merged', `${record.targetBranch} already contains the source commit ${source.commit} of ${source.branch}, so this merge change set has nothing left to merge; abandon it.`))
			// Workspace 以外的檔案照 Git 的 merge 帶過去，有衝突時拒絕（D220）。
			const outsideConflicts = outer.tree.conflicted.filter(path => !insideWorkspace(path, workspacePath))
			// Workspace 資料夾（或上層）在 Git 的 merge 結果裡變成檔案或符號連結：Workspace 放不回去，當成衝突（D220）。
			if (outer.blocked !== undefined) outsideConflicts.push(outer.blocked)
			if (outsideConflicts.length > 0) add(contentDiagnostic('merge.outside_conflict', `Files outside the Workspace conflict between ${record.targetBranch} and ${source.branch} (${outsideConflicts.slice(0, 5).join(', ')}); resolve them with the usual Git flow first (D220).`))
			// 資料目錄遺失而沒有任何備份（D208）：內容整個回到目的分支的版本，來源的 Workspace 變更已經不在 head 裡；merge 會把來源記成
			// 已經合併。從比較舊的備份還原、只少了最後幾次寫入時，內容裡仍然有來源的變更，照常核准之後可以 merge（23 §5.1〔推得：D208〕）。
			if (record.contentResetAt !== null) add(contentDiagnostic('merge.content_lost', `This merge change set lost its content when the data directory was lost (D208), so merging it would record ${source.branch} as merged without its Workspace changes; abandon it and run the branch merge again.`))
		}
		// merge 之後的結果（樹和同步之後的 head 相同）的 Workspace 設定（22 §3），不論變更集有沒有改到（目標分支上原本就壞掉的設定也擋下，修正它的
		// 變更集照樣能 merge）。不屬於任何資源的檔案（例如 uiux 留下的 `access-presets.json`，D122）不驗證；變更集改到它們時由核准規則擋下
		// （`approval.unknown_resource`）。
		const result = await settingsRead
		if (result.state === 'absent') add(contentDiagnostic('merge.invalid_result', 'The result of the merge would have no Workspace.'))
		else if (result.state !== 'valid') {
			const nested = 'diagnostics' in result ? result.diagnostics : []
			add(contentDiagnostic('merge.invalid_result', `The Workspace settings in the result of the merge are not valid (${nested.slice(0, 3).map(item => `${item.code} ${item.path}`).join('; ') || result.state}).`), nested)
		}
		return { found, ...(outerTree !== undefined ? { outerTree } : {}) }
	}

	/**
	 * 合併前的限制（22 §3「變更集 → 長期分支」；第 0 階段生效的部分，D187，加上 P1-04 的衍生索引驗證、P1-10 的阻擋性留言串和 P1-14 的影響確認）。呼叫端持有變更集的鎖、在寫入閘門裡、已經同步，
	 * **不能**持有 git 鎖（讀 Workspace 設定和核准規則會拿共用區段；衍生索引的驗證自己在 `local` 裡拿 git 鎖）。回傳沒有通過的項目
	 * （空的就是全部通過）、核准的計算結果（trailer 的 `Approved-By`），以及 merge 結果驗證裡只警告的診斷（`warnings`，最多列出
	 * `MERGE_DIAGNOSTIC_LIST_LIMIT` 筆）。
	 */
	async function restrictions(projectId: string, record: ChangeSetRecord, repository: RepositoryRecord): Promise<Readonly<{ diagnostics: readonly Diagnostic[]; warnings: readonly ValidationDiagnostic[]; evaluation: ApprovalEvaluation; checks: OpenChecks; outerTree?: string }>> {
		const found: Diagnostic[] = []
		const store = await options.changeSets()
		const settings = options.workspaceSettings()
		if (record.mergeClaimCommit !== null) found.push(diagnostic('merge.claimed', `${record.targetBranch} has a commit ${record.mergeClaimCommit} that claims to be this change set's merge without a valid signature; someone has to look at it before this change set can be merged (D216).`))
		if (record.draft) found.push(diagnostic('merge.draft', 'The change set is still a draft; its author marks it ready for review first (D132, D145).'))
		const conflicts = await store.conflicts(record.id)
		for (const conflict of conflicts) found.push(diagnostic('merge.conflicts', `${conflict.path} has a conflict with the target branch; rewrite it on the target version or accept the target version first (D133, D176).`, `/conflicts/${conflict.path}`))
		// 方向和 schema 版本照目標分支上的版本（D166）；同步之後 base 就是目標分支目前的 commit。目標分支上的設定讀不到或不合法時用
		// 那個分支最後一份有效設定（D225），所以修正設定的變更集照常 merge 得了；從來沒有讀到有效設定時照舊擋下。
		const defaultBranch = repository.defaultBranchOverride ?? repository.defaultBranch
		const targetRead = await settings.rulesAt(projectId, record.targetBranch, { commit: record.baseCommit })
		if (targetRead.state === 'absent') {
			// 目標分支還沒有 Workspace（初始化變更集）：允許的目標分支只有預設分支（23 §2 第 6 點），schema 檢查視為通過（D181）。
			// 「正常」專案的預設分支上 Workspace 不見、又沒有最後一份有效設定時，`rulesAt` 回傳 `invalid`（下面的 `merge.target_unreadable`），
			// 不走這裡（23 §2〔推得：D181、D225〕）。
			if (record.targetBranch !== defaultBranch) found.push(diagnostic('merge.direction', `${record.targetBranch} has no Workspace yet, and before the Workspace exists the only allowed target is the default branch ${defaultBranch ?? '(unknown)'} (23 §2).`))
		}
		else if (targetRead.state === 'unsupported') {
			found.push(diagnostic('merge.target_schema', `The Workspace on ${record.targetBranch} is at another schema version; upgrade it first (D62).`))
		}
		else if (targetRead.state === 'valid') {
			// 長期分支清單以專案預設分支上的版本為準（D166）；變更集只能 merge 到長期分支（23 §5.1〔推得：D83〕）。
			const longLived = await settings.longLivedBranches(projectId)
			if (record.kind === 'merge-change-set' && record.source) {
				// 合併變更集的方向是分支合併的方向（22 §3「合併變更集」那一欄）：`branchMerges`，不是 `changeSetTargets`。
				const direction = branchMergeDirection({ source: record.source.branch, target: record.targetBranch, longLived, targetBranches: targetRead.settings.branches })
				if (direction.length > 0) found.push(diagnostic('merge.direction', `${record.source.branch} → ${record.targetBranch} is not an allowed branch merge (${direction.map(item => item.code).join(', ')}; D28, D83).`), ...direction)
			}
			else {
				if (!matchesAnyBranchPattern(targetRead.settings.branches.changeSetTargets, record.targetBranch))
					found.push(diagnostic('merge.direction', `${record.targetBranch} is not a branch change sets may be merged into on that branch's Workspace settings (${targetRead.settings.branches.changeSetTargets.join(', ')}; D28, D83).`))
				if (!matchesAnyBranchPattern(longLived, record.targetBranch))
					found.push(diagnostic('merge.not_long_lived', `${record.targetBranch} is not a long-lived branch in the Workspace settings on the project's default branch (${longLived.join(', ')}; D83), so change sets cannot be merged into it.`))
			}
		}
		else {
			found.push(diagnostic('merge.target_unreadable', `The Workspace settings on ${record.targetBranch} cannot be read (${targetRead.state.replace('_', ' ')}), so the merge direction and rules cannot be checked; fix them through a change set first.`))
		}
		// 核准規則（22 §2.1）：merge 當下的職責和權限；核准之後又寫入的核准不算（D182）。
		const evaluation = await options.approvals().evaluateForMerge(projectId, record.id)
		if (!evaluation.satisfied) {
			found.push(diagnostic('merge.approvals', 'The approval rules are not met yet (D124).'))
			for (const item of evaluation.diagnostics.filter(entry => entry.severity === 'error')) found.push({ code: item.code, path: item.path ?? (item.category ? `/categories/${item.category}` : '/'), message: item.message })
		}
		const { found: contentFound, outerTree } = await contentRestrictions(projectId, record, repository)
		for (const { restriction, details } of contentFound) found.push(restriction, ...details)
		const workspacePath = repository.workspacePath
		const clone = layoutOf(projectId).clone
		// merge 之後的結果的衍生索引驗證（P1-04；22 §3 的 schema、圖完整性、沒有目標不存在的引用，D110；11 §2 的內嵌節點 ID〔推得：
		// D252、D255〕；20 §8 的 Asset〔推得：D249〕）。不論變更集有沒有改到（目標分支上原本就壞掉的內容也擋下，修正它的變更集照樣能
		// merge）。已軟刪除的目標只警告（D58），merge 成功時放在回應的 `warnings`。
		const validation = await workspaceValidationDiagnostics({
			code: 'merge.invalid_result',
			read: config => checkMergeCommits(work => local(projectId, work), clone, { result: record.headCommit, base: record.baseCommit, workspacePath, config }),
			config: options.workspaceIndex ?? PRODUCT_WORKSPACE_INDEX,
			owner: mergeOwner(record.id),
			// 這個 merge 新造成的已知矛盾（22 §3，21 §4 C 級，D472）：變更集和合併變更集都擋，有效的豁免涵蓋的不算（{@link waivedIn}）。
			contradictions: { code: 'merge.new_contradiction', waived: merge => waivedIn(projectId, record, merge) },
		})
		found.push(...validation.blocking)
		// 沒有開著的阻擋性留言串（22 §3、27 §3、D126）：屬於這個變更集（錨定在它上面，或在它的版本上開的）的阻擋性留言串（阻擋性只由人設定，D126），
		// `open` 和 `ready` 都擋（`ready` 要等人接受）。在長期分支的內容上開的不擋。
		const threads = options.reviewBlockers ? await options.reviewBlockers(projectId, record.id) : []
		for (const thread of threads) found.push(diagnostic('merge.review_threads', `Review thread ${thread.id} (on ${JSON.stringify(thread.anchor)}) is a blocking thread of this change set and still ${thread.state}; someone who may finalize it resolves or dismisses it${thread.state === 'ready' ? ' (accepting ready)' : ''}, or the person who opened it (when a person did) resolves it, or that person or someone who may finalize it makes it only a suggestion, first (27 §3, D125, D126, D288).`, `/reviewThreads/${thread.id}`))
		// 影響確認（22 §3、27 §3.1、D148、D149、D151、D152）：開著的影響確認串一律擋；每個受影響資源，這個變更集也改到它，或列在涵蓋它的最新
		// 確認裡、確認之後上游沒有再被修改；受影響的分類都有成員擁有定案權限。
		if (options.impactBlockers) found.push(...await options.impactBlockers(projectId, record.id))
		return { diagnostics: found, warnings: validation.warnings, evaluation, checks: validation.checks, ...(outerTree !== undefined ? { outerTree } : {}) }
	}

	// ---- push 之後 ----

	/** 本機的遠端追蹤分支移到剛推上去的 commit（只在它還是 parent 時；fetch 已經把它移到更新的位置時不動）。 */
	async function moveTrackingRef(projectId: string, branch: string, parent: string, commit: string): Promise<void> {
		try {
			await local(projectId, async (s) => {
				const clone = layoutOf(projectId).clone
				const ref = `refs/remotes/origin/${branch}`
				const current = await resolveCommit(s, clone, ref)
				// 已經是它（有些 git 版本的 push 會更新遠端追蹤分支），或 fetch 已經把它移到別的地方：不動。
				if (current === commit || (current !== undefined && current !== parent)) return
				await updateRefs(s, clone, [{ ref, commit, expected: current ?? null }])
			})
		}
		catch (error) {
			log.info(`specdesk: refs/remotes/origin/${branch} of project ${projectId} moved during the merge; the next fetch brings it up to date: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	/**
	 * merge 進目標分支之後（不持有 git 鎖；崩潰之後照遠端確定已 merge 時也是）：merge commit 上驗證過的設定記成目標分支最後一份
	 * 有效設定（23 §2〔推得：D225〕）；Workspace 設定重新讀；目標是專案預設分支、專案還未初始化時轉成正常（29 §8、D181）；clone 的
	 * 主要 worktree 跟上遠端。失敗只記 log（下一次 fetch 會再做）。
	 */
	async function afterLanded(projectId: string, branch: string, commit: string | null): Promise<void> {
		const settings = options.workspaceSettings()
		// 在重新讀之前記下：之後的重新讀（最新 commit）照常蓋過去。
		if (commit !== null) await settings.recordLanded(projectId, branch, commit)
		settings.invalidate(projectId)
		try {
			const state = await (await options.projects()).projectState(projectId)
			const repository = await (await options.repositories()).repository(projectId)
			const defaultBranch = repository ? repository.defaultBranchOverride ?? repository.defaultBranch : null
			if (state?.phase === 'uninitialized' && branch === defaultBranch) await settings.detectInitialized(projectId)
		}
		catch (error) {
			log.warn(`specdesk: checking whether project ${projectId} became ready after a merge failed; the next fetch checks again: ${error instanceof Error ? error.message : String(error)}`)
		}
		await resetCheckout(projectId)
	}

	/**
	 * clone 的主要 worktree（還沒有依專案區分的路由讀的那一份）跟上遠端：checkout 的分支重設成遠端追蹤分支的位置（23 §5 第 5 點）。
	 * `reset --keep` 不丟掉沒有 commit 的修改；主要 worktree 的儲存引擎開著時在它的鎖裡做。失敗只記 log。
	 */
	async function resetCheckout(projectId: string): Promise<void> {
		const clone = layoutOf(projectId).clone
		try {
			await local(projectId, async (s) => {
				const branch = await checkedOutBranch(s, clone)
				if (branch === undefined) return
				const ref = `refs/remotes/origin/${branch}`
				if (await isSymbolicRef(s, clone, ref)) return
				const remote = await resolveCommit(s, clone, ref)
				if (remote === undefined || remote === await resolveCommit(s, clone, 'HEAD')) return
				const context = options.registry().peek(projectId)
				const workspacePath = (await (await options.repositories()).repository(projectId))?.workspacePath
				if (workspacePath === undefined) return
				const reset = () => resetCheckoutKeep(s, clone, remote, workspacePath)
				const result = context ? await context.persistence.withLock(reset) : await reset()
				if (!result.ok) log.warn(`specdesk: the checkout of project ${projectId} could not follow ${ref} (${result.failure}); it keeps its local changes: ${result.detail}`)
			})
		}
		catch (error) {
			log.warn(`specdesk: could not bring the checkout of project ${projectId} up to date: ${error instanceof Error ? error.message : String(error)}`)
		}
	}

	// ---- 崩潰復原（23 §5 第 5 點、D216、D218、D219） ----

	/**
	 * 目標分支（最近一次 fetch 的遠端追蹤分支）上自稱是變更集 merge 的 commit，每個專案、每個目標分支掃一次，之後只掃新增的
	 * 那一段（上一次掃到的 tip 不是現在的祖先時，例如被強制推回，整段重掃）：trailer 是 `Specdesk-Kind: change-set`、這個目標分支。
	 * 簽章驗得過的是服務自己的 merge（`signed`，D216）；其他的是自稱已 merge（`claims`，新的在前，D218 解除過的另外濾掉）。
	 * 不只看 `base..目標分支`：同步之後 base 會移到這些 commit 後面，還沒處理的自稱 merge 不能因此消失。結果只留 `keep` 裡的
	 * 變更集（要確定 merge 狀態的那些），其他的（已經關閉的）不佔記憶體。
	 */
	async function scanTarget(projectId: string, branch: string, keep: ReadonlySet<string>): Promise<void> {
		const key = queueKey(projectId, branch)
		const clone = layoutOf(projectId).clone
		const signer = await mergeSigner(projectId)
		await local(projectId, async (s) => {
			const ref = `refs/remotes/origin/${branch}`
			const tip = await isSymbolicRef(s, clone, ref) ? undefined : await resolveCommit(s, clone, ref)
			const previous = scans.get(key)
			if (tip === undefined) {
				scans.delete(key)
				return
			}
			if (previous?.tip === tip) {
				for (const id of [...previous.byChangeSet.keys()]) if (!keep.has(id)) previous.byChangeSet.delete(id)
				return
			}
			const incremental = previous !== undefined && await resolveCommit(s, clone, previous.tip) !== undefined && await isAncestor(s, clone, previous.tip, tip)
			options.onScan?.(projectId, branch, incremental ? 'incremental' : 'full')
			const found = await mergeCandidates(s, clone, { ...(incremental ? { from: previous.tip } : {}), to: tip })
			const byChangeSet = new Map<string, { signed?: string; claims: string[] }>(incremental ? [...previous.byChangeSet].map(([id, entry]) => [id, { ...entry, claims: [...entry.claims] }]) : [])
			// 新的在前：這次掃到的比之前的新。
			const fresh = new Map<string, { signed?: string; claims: string[] }>()
			for (const candidate of found) {
				const parsed = parseMergeMessage(candidate.message)
				// 目標分支不同的（例如分支合併帶進來的、另一個分支上的 merge）不是這個分支的 merge，也不算自稱。
				if (!parsed || parsed.targetBranch !== branch || !keep.has(parsed.changeSetId)) continue
				const entry = fresh.get(parsed.changeSetId) ?? { claims: [] }
				if (verifyMergeMessage(signer, candidate.message, candidate.tree, candidate.parents)) entry.signed ??= candidate.commit
				else entry.claims.push(candidate.commit)
				fresh.set(parsed.changeSetId, entry)
			}
			for (const [id, entry] of fresh) {
				const old = byChangeSet.get(id)
				byChangeSet.set(id, { ...(entry.signed ?? old?.signed ? { signed: entry.signed ?? old!.signed! } : {}), claims: [...entry.claims, ...old?.claims ?? []] })
			}
			for (const id of [...byChangeSet.keys()]) if (!keep.has(id)) byChangeSet.delete(id)
			scans.set(key, { tip, byChangeSet })
		})
	}

	/** 要照遠端確定 merge 狀態的變更集的 ID（開啟中的，和結果不明時放棄的，D219）。 */
	async function settleableIds(projectId: string): Promise<ReadonlySet<string>> {
		return new Set((await (await options.changeSets()).listMergeSettleable(projectId)).map(record => record.id))
	}

	/**
	 * 照遠端 Git 確定一個變更集的 merge 狀態（呼叫端持有變更集的鎖，已經 {@link scanTarget}）。開啟中的變更集，以及結果不明時
	 * 放棄、還留著 merge 紀錄的變更集（D219）：
	 * - 記下的 commit 已經在目標分支上（`merge-base --is-ancestor`）：落地了，標成已 merge，不論簽章驗不驗得過、掃描找不找得到；
	 * - 目標分支上有這個變更集簽章驗得過的 merge（D216）：標成已 merge（資料庫比遠端舊、沒有任何紀錄時也一樣）；
	 * - 開啟中、只有自稱的 merge（簽章驗不過、人還沒解除的）：不關掉變更集，記下來，擋住它的 merge，交給人處理（D216、D218）；
	 * - 有結果不明的紀錄、`fetched`（剛 fetch 過）、目標分支不是記下的 base：push 帶租約，不可能再落地，清掉紀錄。本機找不到記下的
	 *   commit 時也一樣（fetch 會帶回目標分支所有的祖先，目標分支含有它就一定找得到）。目標分支還是 base 時結果不明，紀錄留著
	 *   （23 §5 第 5 點〔推得：D183〕）。還沒 fetch（服務啟動時）不清掉：本機的遠端追蹤分支可能是舊的。
	 *
	 * 殘留的風險（ABA，不處理）：目標分支離開 base、紀錄清掉之後，又被推回 base，而舊的 push 還卡在伺服器上，它之後仍可能落地。
	 * 這時變更集已經可以再改、再 merge；那個 commit 會被下一次 fetch 照簽章認出來（D216），但清掉紀錄之後的寫入不在它裡面。
	 */
	async function settle(projectId: string, record: ChangeSetRecord, settleOptions: Readonly<{ fetched: boolean }>): Promise<Readonly<{ merged?: ChangeSetRecord; cleared?: boolean }>> {
		const pending = record.mergePending
		if (record.state === 'merged' || (record.state === 'abandoned' && pending === null)) return {}
		const store = await options.changeSets()
		const clone = layoutOf(projectId).clone
		const branch = pending?.target ?? record.targetBranch
		const view = await local(projectId, async (s) => {
			const ref = `refs/remotes/origin/${branch}`
			const tip = await isSymbolicRef(s, clone, ref) ? undefined : await resolveCommit(s, clone, ref)
			const known = pending !== null && await resolveCommit(s, clone, pending.commit) !== undefined
			if (!pending || tip === undefined) return { tip, known, landed: false }
			return { tip, known, landed: known && await isAncestor(s, clone, pending.commit, tip) }
		})
		const scanned = scans.get(queueKey(projectId, record.targetBranch))?.byChangeSet.get(record.id)
		const mergedCommit = view.landed ? pending!.commit : scanned?.signed
		if (mergedCommit !== undefined) {
			// 記下的 commit 落地了：改到的分類照它和它的 base 算。資料目錄遺失後變更集沒有重建（D541），head 不在 clone 裡。
			const landed = view.landed ? { ...record, baseCommit: pending!.base, headCommit: pending!.commit } : record
			const merged = await store.markMerged(projectId, record.id, { commit: mergedCommit, recovered: true, categories: await closingCategories(options.changeSetService(), projectId, landed) }, { kind: 'system' })
			log.info(`specdesk: change set ${record.id} of project ${projectId} was already merged into ${record.targetBranch} as ${mergedCommit}; it is marked as merged (23 §5, D216${record.state === 'abandoned' ? ', D219: it had been abandoned while the result was unknown' : ''}).`)
			return { merged }
		}
		if (record.state === 'open') {
			const claim = scanned?.claims.find(commit => !record.mergeClaimsDismissed.includes(commit))
			if (claim !== undefined && await store.recordMergeClaim(projectId, record.id, claim))
				log.warn(`specdesk: ${record.targetBranch} of project ${projectId} has a commit ${claim} that claims to be the merge of open change set ${record.id} without a valid signature; the change set stays open and cannot be merged until someone decides (D216).`)
		}
		// 目標分支不是 base（移到不含記下的 commit 的地方，或不見了）：租約只在目標分支還是 base 時更新，這次 push 不可能再落地。
		if (pending !== null && settleOptions.fetched && view.tip !== pending.base) {
			const cleared = await store.clearMergePending(projectId, record.id, pending.commit, 'not_on_target')
			if (cleared) log.info(`specdesk: the merge ${pending.commit} of change set ${record.id} never reached ${pending.target}${view.known ? '' : ' (the commit is not in the local clone, and the target moved away from its base)'}; the change set stays ${record.state} (23 §5).`)
			return { cleared }
		}
		return {}
	}

	/**
	 * 每次 fetch 之後（`fetched`）和服務啟動時（還沒 fetch：只照本機已經看得到的標成已 merge，不判定沒有落地）：確定每個開啟中
	 * 變更集，和結果不明時放棄的變更集的 merge 狀態。
	 */
	async function recover(projectId: string, fetched: boolean): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) {
			forgetProject(projectId)
			return
		}
		const store = await options.changeSets()
		const changeSets = options.changeSetService()
		const records = await store.listMergeSettleable(projectId)
		const keep = new Set(records.map(record => record.id))
		// 用到的每個目標分支掃一次（D216、D218），之後每個變更集照掃描的結果確定。
		for (const branch of new Set(records.map(record => record.mergePending?.target ?? record.targetBranch))) {
			await scanTarget(projectId, branch, keep).catch((error: unknown) => log.warn(`specdesk: scanning ${branch} of project ${projectId} for merges failed: ${error instanceof Error ? error.message : String(error)}`))
		}
		// 已經沒有變更集用到的目標分支：掃描結果丟掉。
		const branches = new Set(records.map(record => queueKey(projectId, record.mergePending?.target ?? record.targetBranch)))
		for (const key of [...scans.keys()]) if (key.startsWith(`${projectId}\u0000`) && !branches.has(key)) scans.delete(key)
		for (const record of records) {
			if (record.mergePending === null && !fetched) continue
			try {
				// 進行中的 merge 持有鎖：由它自己確定，這裡跳過。
				await changeSets.tryWithChangeSetLock(projectId, record.id, async () => {
					const current = await store.get(projectId, record.id)
					if (!current) return
					const settled = await settle(projectId, current, { fetched })
					if (settled.merged) {
						await afterLanded(projectId, settled.merged.targetBranch, settled.merged.mergedCommit)
						await changeSets.cleanupMergedHeld(projectId, record.id)
					}
				})
			}
			catch (error) {
				log.warn(`specdesk: settling the merge state of change set ${record.id} of project ${projectId} failed; it is retried after the next fetch: ${error instanceof Error ? error.message : String(error)}`)
			}
		}
		if (fetched) await resetCheckout(projectId)
	}

	async function recoverOnStartup(): Promise<void> {
		let projects: readonly string[]
		try { projects = await (await options.changeSets()).projectsWithOpenChangeSets() }
		catch (error) {
			log.warn(`specdesk: could not list the merges to settle at startup: ${error instanceof Error ? error.message : String(error)}`)
			return
		}
		// 每個專案先照本機已經看得到的標成已 merge（不判定沒有落地），再 fetch 一次照遠端確定（23 §5 第 5 點〔推得：D183、D216〕：
		// 先 fetch 一次再判定；fetch 之後會呼叫 afterFetch）。
		for (const projectId of projects) {
			await recover(projectId, false).catch((error: unknown) => log.warn(`specdesk: settling the merges of project ${projectId} at startup failed: ${error instanceof Error ? error.message : String(error)}`))
			await options.fetchNow(projectId).catch((error: unknown) => log.warn(`specdesk: fetching project ${projectId} to settle its merges failed: ${error instanceof Error ? error.message : String(error)}`))
		}
	}

	/** 專案刪除時：丟掉它在記憶體裡的掃描結果。 */
	function forgetProject(projectId: string): void {
		for (const key of [...scans.keys()]) if (key.startsWith(`${projectId}\u0000`)) scans.delete(key)
	}

	/** 解除自稱的 merge（D218，{@link MergeService.dismissClaim}）。 */
	async function dismissClaim(idOrSlug: string, id: string, input: Readonly<{ commit: unknown }>, actor: ProjectActor): Promise<ChangeSetView> {
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw notFound()
		const projectId = project.id
		const authorize = async () => {
			const who = await resolveActor(projectId, actor)
			if (who.tokenType === 'agent') throw new MergeError('merge.agent_token', 'Agent tokens cannot dismiss a claimed merge (22 §1.2). Dismiss it in the Workbench, or with a personal token through the API.')
			return who
		}
		await authorize()
		// 格式不對的 commit 一定不是目前的標記，交給記下解除時的比對拒絕（`change_set.merge_claim_changed`）。
		const commit = typeof input.commit === 'string' ? input.commit : ''
		if (!isUuidV7(id)) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
		const changeSets = options.changeSetService()
		return changeSets.withChangeSetLock(projectId, id, () => options.writeGate.shared(projectId, async () => {
			await assertState(projectId, 'changeset.manage')
			const who = await authorize()
			requireTokenAuthorRight(who, 'Dismissing a claimed merge', true)
			const record = await requireOpen(projectId, id)
			if (record.createdBy.accountId !== who.identity.accountId && !who.permissions.includes('changeset.merge'))
				throw new ProjectError('auth.scope_denied', 'Only the change set\'s creator or someone with `changeset.merge` dismisses a claimed merge (D218).', { requiredKeys: ['changeset.merge'] })
			const updated = await (await options.changeSets()).dismissMergeClaim(projectId, id, commit, who.audit)
			return viewOf(updated)
		}))
	}

	return Object.freeze({
		merge,
		dismissClaim,
		afterFetch: (projectId: string) => recover(projectId, true),
		beginClose,
		async close() {
			beginClose()
			for (;;) {
				const all = [...inflight.values()].flatMap(set => [...set])
				if (all.length === 0) return
				await Promise.allSettled(all)
			}
		},
		recoverOnStartup,
		forgetProject,
		waivedContradictions: waivedIn,
		async contentRestrictions(projectId: string, changeSetId: string) {
			const record = await (await options.changeSets()).get(projectId, changeSetId)
			const repository = await (await options.repositories()).repository(projectId)
			if (!record || !repository) return undefined
			const listed: { diagnostic: ValidationDiagnostic; preExisting: boolean }[] = []
			const categories = started(options.changeSetService().changedCategories(projectId, record))
			for (const { restriction, details } of (await contentRestrictions(projectId, record, repository)).found) {
				if (details.length === 0) {
					listed.push({ diagnostic: { ...restriction, level: 'error' }, preExisting: false })
					continue
				}
				// 有細項的只有 Workspace 設定；細項已經說清楚，不另外列上面那一項。
				const base = await options.workspaceSettings().readAt(projectId, { commit: record.baseCommit })
				const before = new Set(('diagnostics' in base ? base.diagnostics : []).map(item => JSON.stringify([item.code, item.path])))
				for (const item of details) listed.push({ diagnostic: { ...item, level: 'error', file: MANIFEST_PATH }, preExisting: before.has(JSON.stringify([item.code, item.path])) })
			}
			// 核准規則涵蓋不到的檔案：merge 時附在 `merge.approvals` 底下，但再多人核准也不會通過，要改內容。
			const { unclassified } = await categories
			for (const file of unclassified) listed.push({ diagnostic: { level: 'error', code: 'approval.unknown_resource', path: '/', file, message: unknownResourceText(file) }, preExisting: false })
			return { record, listed }
		},
		scannedChangeSets(projectId: string) {
			return [...scans].filter(([key]) => key.startsWith(`${projectId}\u0000`)).flatMap(([, scan]) => [...scan.byChangeSet.keys()]).sort()
		},
		stopMerges(projectId: string) {
			stopped.set(projectId, (stopped.get(projectId) ?? 0) + 1)
			wake(projectId)
		},
		resumeMerges(projectId: string) {
			const count = (stopped.get(projectId) ?? 0) - 1
			if (count > 0) stopped.set(projectId, count)
			else stopped.delete(projectId)
		},
		async drainMergeQueue(projectId: string) {
			for (;;) {
				const set = inflight.get(projectId)
				if (!set || set.size === 0) return
				await Promise.allSettled([...set])
			}
		},
		withTargetQueue: <T>(projectId: string, branch: string, run: () => Promise<T>) => queue.run(queueKey(projectId, branch), run),
		whenChecked,
		async runTracked<T>(projectId: string, branch: string, stop: () => Error | Promise<Error>, run: () => Promise<T>): Promise<T> {
			if (!accepts(projectId)) throw await stop()
			return track(projectId, queue.run(queueKey(projectId, branch), run))
		},
	})
}

