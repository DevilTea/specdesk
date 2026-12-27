import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import type { ApprovalRulesSource, ApprovalStore } from '../platform/change-sets/approvals'
import { deleteProjectChangeSetRows, type ChangeSetStore } from '../platform/change-sets/store'
import { getPlatformConfig, resolveSpecdeskHome } from '../platform/config'
import { interruptLongWork } from '../platform/semantic/breather'
import { haltGit, resumeGit, type GitSessionOptions } from '../platform/git/isolated-git'
import type { ProjectService } from '../platform/projects/service'
import { deleteProjectTokens, type TokenService } from '../platform/projects/tokens'
import { deleteProjectRepositoryRows, type ProjectRepositoryStore } from '../platform/repositories/store'
import { diagnostics } from '../logging/diagnostics'
import { deleteProjectLastValidSettingsRows, type LastValidSettingsStore } from '../platform/workspace/last-valid-settings'
import { deleteProjectInboxRows, type InboxStore } from '../platform/reviews/mentions'
import { deleteProjectReviewRows, type ReviewThreadStore } from '../platform/reviews/store'
import { getApprovalStore, getBranchMergeStore, getChangeSetStore, getInboxStore, getLastValidSettingsStore, getProjectRepositoryStore, getProjectService, getReviewThreadStore } from './platform-projects'
import { createBranchMergeService, type BranchMergeService } from './projects/branch-merges'
import { deleteProjectBranchMergeRows, type BranchMergeStore } from '../platform/change-sets/branch-merges'
import { getTokenService, setWorkspacePersonalTokenPolicy } from './platform-tokens'
import { createApprovalService, workspaceApprovalRules, type ApprovalService } from './projects/approvals'
import { createAssetService, type AssetService } from './projects/assets'
import { createChangeSetService, type ChangeSetService } from './projects/change-sets'
import { createClaimTracker, type ClaimTracker } from './projects/claim-tracker'
import { createProjectGitLock } from './projects/git-lock'
import type { ProjectContextExtension } from './projects/context'
import { createDatabaseProjectLookup } from './projects/database-lookup'
import { createProjectFetcher, type FetchLimits, type ProjectFetcher } from './projects/fetcher'
import { removeLegacyRoster } from './projects/leftovers'
import { projectDataLayout } from './projects/layout'
import { createProjectLifecycle, type ProjectLifecycle, type ProjectLifecycleHooks } from './projects/lifecycle'
import { createMergeService, type MergeService } from './projects/merge'
import { createMergeWaits, type MergeWaits } from './projects/merge-waits'
import { NO_PROJECTS } from './projects/lookup'
import { closedError, createProjectRuntimeRegistry, type ProjectRuntimeRegistry } from './projects/registry'
import { createHandoffService, type HandoffService } from './projects/handoff'
import { createSemanticViewService, type SemanticViewService } from './projects/semantic-views'
import { createBranchContentReader, type BranchContentReader } from './projects/branch-reader'
import { createInboxService, type InboxService } from './projects/inbox'
import { createReviewArchiver, type ReviewArchiver } from './projects/review-archive'
import { createArchiveReader } from './projects/review-archive-reader'
import { createReviewService, type ReviewService } from './projects/reviews'
import { createProjectSetup, type ProjectSetup } from './projects/setup'
import { createProjectWriteGate, type ProjectWriteGate } from './projects/write-gate'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from './projects/workspace-settings'

/**
 * 伺服器程序的組成根（P0-08）：一個以專案為單位的 runtime 登記表，取代原本單一 Workspace 的全域單例
 * （`selected-workspace.ts`）。由 `server/plugins/project-runtime.ts` 啟動；測試直接呼叫
 * {@link startServerRuntime}。
 *
 * P0-06：給了 `projects`（伺服器一定給）時，專案的查詢改用平台資料庫（`database-lookup.ts`）。
 *
 * P0-09：專案一律由 G0 建立（`projects/setup.ts`），主要 worktree 是資料目錄裡的 clone；`specdesk dev --workspace`
 * 選定開發者 checkout 的過渡做法拿掉了（D25：服務一律自己 clone，不使用開發者現有的 checkout）。
 *
 * P0-18：每個 HTTP 路由都在 `/api/projects/:slug/*` 或平台層級（`/api/platform/*`、`/api/session`），用 slug 指定專案；
 * 「過渡期專案」（`specdesk dev --project`）跟著拿掉了。
 */
export type ServerRuntime = Readonly<{
	/** 這個伺服器程序的 ID（`X-Specdesk-Server-Instance`），每個專案共用。 */
	serverInstanceId: string
	dataDirectory: string
	projects: ProjectRuntimeRegistry
	/** 封存、解除封存和刪除專案的流程（P0-06，`projects/lifecycle.ts`）。 */
	lifecycle: ProjectLifecycle
	/** 專案寫入的閘門（`projects/write-gate.ts`）：請求的寫入和封存、刪除共用。 */
	writeGate: ProjectWriteGate
	/** 專案服務（平台資料庫）；沒有給時用伺服器共用的那一份。 */
	projectService: () => Promise<ProjectService>
	/** 專案的 token 服務；沒有給時用伺服器共用的那一份（P0-17 的 MCP 用它讀撰寫指引）。 */
	tokens: () => Promise<TokenService>
	/** G0 的資料（P0-09）。 */
	repositories: () => Promise<ProjectRepositoryStore>
	/** 專案的 G0（P0-09，`projects/setup.ts`）。 */
	setup: ProjectSetup
	/** 定期 fetch（P0-09，`projects/fetcher.ts`）；伺服器在實例守衛完成後呼叫 `start`。 */
	fetcher: ProjectFetcher
	/** 變更集（P0-11，`projects/change-sets.ts`）。 */
	changeSets: ChangeSetService
	/** Workspace 設定（P0-15，`projects/workspace-settings.ts`）：讀某個分支上的設定、寫入 Workspace 配置、未初始化 → 正常。 */
	workspaceSettings: WorkspaceSettingsService
	/** 開啟中的變更集的主張在背景算（D499，`projects/claim-tracker.ts`）：伺服器在實例守衛完成後呼叫 `recoverOnStartup`。 */
	claims: ClaimTracker
	/** 核准（P0-12，`projects/approvals.ts`）。 */
	approvals: ApprovalService
	/** merge（P0-13，`projects/merge.ts`）：伺服器在實例守衛完成後呼叫 `recoverOnStartup`。 */
	merges: MergeService
	/** 「算完後 merge」（D506，`projects/merge-waits.ts`）：伺服器在實例守衛完成後呼叫 `recoverOnStartup`。 */
	mergeWaits: MergeWaits
	/** 分支合併和建立長期分支（P0-14，`projects/branch-merges.ts`）：伺服器在實例守衛完成後呼叫 `recoverOnStartup`。 */
	branchMerges: BranchMergeService
	/** Asset（P1-07，`projects/assets.ts`）：變更集裡的上傳、替換、軟刪除和讀取。 */
	assets: AssetService
	/** Review 留言串（P1-10，`projects/reviews.ts`）。 */
	reviews: ReviewService
	/** 收件匣（P1-12，`projects/inbox.ts`）。 */
	inbox: InboxService
	/** 交接（W-03h1，`projects/handoff.ts`）：取用規格材料的讀取（MCP 的 `get_spec_materials`、HTTP 的 `/handoff`，D461）。 */
	handoff: HandoffService
	/** Workbench 的語意規格畫面（W-03i1）。 */
	semanticViews: SemanticViewService
	/** MCP 讀內容的工具在長期分支上讀（`at: { branch }`，Issue #265；`projects/branch-reader.ts`）：來源和交接相同。 */
	branchContent: BranchContentReader
	/** Review 的定期自動歸檔（P1-11，`projects/review-archive.ts`）：伺服器在實例守衛完成後呼叫 `start`。 */
	reviewArchiver: ReviewArchiver
}>

export type ServerRuntimeOptions = Readonly<{
	/** `SPECDESK_HOME`；預設從環境變數解析。 */
	dataDirectory?: string
	/** 實例守衛完成時 resolve；伺服器一定要給（`instanceGuardReady()`），測試可以省略。 */
	ready?: Promise<void>
	extensions?: readonly ProjectContextExtension[]
	/**
	 * 專案服務（P0-06）。給了的話，runtime 用平台資料庫查專案；沒給時找不到任何專案（給沒有開平台資料庫的測試）。
	 * 成員資格和狀態的檢查（存取守衛）一律用伺服器共用的專案服務。
	 */
	projects?: () => Promise<ProjectService>
	/** G0 的資料；預設是伺服器共用的那一份。 */
	repositories?: () => Promise<ProjectRepositoryStore>
	/** 封存和刪除的擴充點（P0-11、P0-13）；測試也可以給。 */
	lifecycleHooks?: ProjectLifecycleHooks
	/** 隔離 git 的選項（測試用的 `allowInsecureHttp`、逾時）。 */
	git?: GitSessionOptions
	/** 定期 fetch 的排程多久看一次到期的專案（測試用；間隔本身是各專案的設定，D204）。 */
	fetchTickMs?: number
	/** 測試用：在 fetch 佇列裡、內建的步驟之後執行。 */
	onFetched?: (projectId: string) => void | Promise<void>
	/** 測試用：各個等待的上限（預設見 `keyed-queue.ts`、`fetcher.ts`）。 */
	waitLimits?: Readonly<{ lockMs?: number; fetch?: Partial<FetchLimits> }>
	/** 接受本機路徑當遠端（`SPECDESK_ALLOW_LOCAL_REMOTES`）；沒給時讀平台設定，沒有平台設定時關閉。 */
	allowLocalRemotes?: boolean
	/** 測試用：G0 clone 之前（`setup.ts` 的 `beforeClone`）。 */
	beforeClone?: (projectId: string) => Promise<void>
	/** 變更集的資料；預設是伺服器共用的那一份。 */
	changeSetStore?: () => Promise<ChangeSetStore>
	/** 專案的 token（變更集重新計算 token 的權限）；預設是伺服器共用的那一份。 */
	tokens?: () => Promise<TokenService>
	/** 測試用：寫入之後多久推變更集的遠端備份（D87）。 */
	changeSetBackupDelayMs?: number
	/** 核准的資料；預設是伺服器共用的那一份。 */
	approvalStore?: () => Promise<ApprovalStore>
	/** 分支合併的紀錄；預設是伺服器共用的那一份。 */
	branchMergeStore?: () => Promise<BranchMergeStore>
	/** 每個分支最後一份有效的 Workspace 設定（D225）；預設是伺服器共用的那一份。 */
	lastValidSettingsStore?: () => Promise<LastValidSettingsStore>
	/** 進行中的 Review 留言串（P1-10）；預設是伺服器共用的那一份。 */
	reviewThreadStore?: () => Promise<ReviewThreadStore>
	/** 收件匣（P1-12）；預設是伺服器共用的那一份。 */
	inboxStore?: () => Promise<InboxStore>
	/**
	 * 核准規則的來源（測試用）；沒有給時讀目標分支上的 Workspace 設定（`workspaceSettings.rulesAt`，D124、D166、D225）。
	 */
	approvalRules?: ApprovalRulesSource
}>

let current: ServerRuntime | undefined

export function startServerRuntime(options: ServerRuntimeOptions = {}): ServerRuntime {
	if (current) throw new Error('The server runtime has already been started.')
	interruptLongWork(undefined)
	resumeGit()
	const dataDirectory = options.dataDirectory ?? resolveSpecdeskHome()
	const serverInstanceId = randomUUID()
	const projectService = options.projects ?? getProjectService
	const repositories = options.repositories ?? getProjectRepositoryStore
	const lockWait = options.waitLimits?.lockMs === undefined ? {} : { lockWaitMs: options.waitLimits.lockMs }
	const gateWait = options.waitLimits?.lockMs === undefined ? {} : { waitMs: options.waitLimits.lockMs }
	const writeGate = createProjectWriteGate(gateWait)
	const gitLock = createProjectGitLock(gateWait)
	const lookup = options.projects
		? createDatabaseProjectLookup({ projects: options.projects, repositories, dataDirectory })
		: NO_PROJECTS
	const allowLocalRemotes = options.allowLocalRemotes ?? configuredLocalRemotes()
	// 變更集（P0-11）：儲存引擎從專案的 context 開（擴充在 context 關閉時關掉它們），fetch 之後同步、重新 clone 之後重建。
	const changeSets: ChangeSetService = createChangeSetService({
		projects: projectService,
		repositories,
		changeSets: options.changeSetStore ?? getChangeSetStore,
		tokens: options.tokens ?? getTokenService,
		registry: () => projects,
		dataDirectory,
		writeGate,
		gitLock,
		allowLocalRemotes,
		fetchNow: projectId => fetcher.fetchFirst(projectId),
		// 新變更集的預設目標分支照專案預設分支上的 Workspace 設定（D83、D166，P0-15）。
		defaultTargetBranch: projectId => workspaceSettings.defaultTargetBranch(projectId),
		// 變更集的目標分支要是長期分支（23 §5.1〔推得：D83〕），清單照專案預設分支上的設定（D166）。
		longLivedBranches: projectId => workspaceSettings.longLivedBranches(projectId),
		// 還原合併變更集的備份時照簽章重新找外部 commit（23 §5.1〔推得：D180、D216〕）。
		mergeSigner: () => getPlatformConfig().secretKey.changeSetMerges,
		// 備份的簽章（D210）用平台設定的 `SPECDESK_SECRET_KEY` 導出的子金鑰；推或驗證備份時才讀。
		backupSigner: () => getPlatformConfig().secretKey.changeSetBackups,
		// 確認之後上游又被修改時自動開新的影響確認串（P1-14，D152）。
		// 內容換了，主張重新在背景算（D499）；不等它。
		afterWrite: async (projectId, changeSetId, actor, previousHead) => {
			claims.changed(projectId, changeSetId)
			await reviews.reconcileImpact(projectId, changeSetId, actor, previousHead)
		},
		// 同步、改目標之後：目標分支帶進來的新原因也要開影響確認串（P1-14，D302）。
		afterSync: async (projectId, changeSetId, actor) => {
			claims.changed(projectId, changeSetId)
			await reviews.reconcileImpact(projectId, changeSetId, actor)
		},
		afterRemoved: changeSetId => claims.closed(changeSetId),
		...lockWait,
		...(options.git ? { git: options.git } : {}),
		...(options.changeSetBackupDelayMs !== undefined ? { backupDelayMs: options.changeSetBackupDelayMs } : {}),
	})
	// 開啟中的變更集的主張在背景算（D499）。
	const claims: ClaimTracker = createClaimTracker({ changeSets: options.changeSetStore ?? getChangeSetStore, changeSetService: () => changeSets })
	const workspaceSettings: WorkspaceSettingsService = createWorkspaceSettingsService({
		projects: projectService,
		repositories,
		changeSets: () => changeSets,
		lastValidSettings: options.lastValidSettingsStore ?? getLastValidSettingsStore,
		dataDirectory,
		gitLock,
		// 政策改變時，token 服務重新計算這個專案的 token，開著的事件串流和編輯租約馬上照新的政策檢查（22 §1.2）。
		onPolicyChange: (projectId) => {
			void (options.tokens ?? getTokenService)().then(tokens => tokens.notifyPolicyChange(projectId)).catch((error: unknown) => diagnostics.warn(`specdesk: could not re-check the tokens of project ${projectId} after its Workspace policy changed: ${error instanceof Error ? error.message : String(error)}`))
		},
		...(options.git ? { git: options.git } : {}),
	})
	// 個人 token 政策的 Workspace 那一邊（D85、D166）：讀專案預設分支上的版本，讀不到時當成禁止。
	setWorkspacePersonalTokenPolicy((projectId, policyOptions) => workspaceSettings.personalTokenPolicy(projectId, policyOptions), (projectId, policyOptions) => workspaceSettings.personalTokenPolicyDetail(projectId, policyOptions))
	// 核准（P0-12）：和變更集共用變更集的鎖和寫入閘門。
	const approvals: ApprovalService = createApprovalService({
		projects: projectService,
		changeSets: options.changeSetStore ?? getChangeSetStore,
		approvals: options.approvalStore ?? getApprovalStore,
		tokens: options.tokens ?? getTokenService,
		changeSetService: () => changeSets,
		writeGate,
		// 規則讀目標分支上的 Workspace 設定（D166，讀不到或不合法時用最後一份有效設定，D225）；`rulesAt` 拿 git 鎖的共用區段，
		// 核准的各個路徑都不在 git 鎖裡呼叫。
		rules: options.approvalRules ?? workspaceApprovalRules(workspaceSettings),
	})
	// 已經歸檔的留言串從歸檔分支讀（P1-11，27 §4 第 8 點）。
	const archiveReader = createArchiveReader({ repositories, workspaceSettings: () => workspaceSettings, dataDirectory, gitLock, ...(options.git ? { git: options.git } : {}) })
	// Review 留言串（P1-10）：資料在平台資料庫；版本從變更集（`compareIndexes`）或長期分支的 Git 物件讀。
	const reviews: ReviewService = createReviewService({
		archive: archiveReader,
		// 只有正在進行的歸檔才擋新增刪除標記；清掉內容之後刪掉那些內容寫進 clone 的 blob（D297）。
		archiveClaims: { isActive: claim => reviewArchiver.isActiveClaim(claim), cleanup: projectId => reviewArchiver.cleanupObjects(projectId) },
		projects: projectService,
		changeSets: options.changeSetStore ?? getChangeSetStore,
		changeSetService: () => changeSets,
		reviews: options.reviewThreadStore ?? getReviewThreadStore,
		tokens: options.tokens ?? getTokenService,
		repositories,
		workspaceSettings: () => workspaceSettings,
		dataDirectory,
		gitLock,
		...(options.git ? { git: options.git } : {}),
	})
	// 交接（W-03h1）：內容從變更集的 head 或長期分支的 Git 物件讀，留言串和 Decision 從 Review 服務讀。
	const handoff: HandoffService = createHandoffService({
		projects: projectService,
		changeSets: options.changeSetStore ?? getChangeSetStore,
		tokens: options.tokens ?? getTokenService,
		repositories,
		workspaceSettings: () => workspaceSettings,
		reviews: () => reviews,
		dataDirectory,
		gitLock,
		...(options.git ? { git: options.git } : {}),
	})
	// Workbench 的語意規格畫面（W-03i1）：來源和交接相同，追溯矩陣的覆蓋和交接的 readiness 是同一份計算。
	const semanticViews: SemanticViewService = createSemanticViewService({
		projects: projectService,
		changeSets: options.changeSetStore ?? getChangeSetStore,
		tokens: options.tokens ?? getTokenService,
		repositories,
		workspaceSettings: () => workspaceSettings,
		reviews: () => reviews,
		dataDirectory,
		gitLock,
		...(options.git ? { git: options.git } : {}),
	})
	// MCP 讀內容的工具在長期分支上讀（Issue #265）：來源、誰能讀和拒絕的方式和交接、語意規格畫面相同（`spec-source.ts`，D84）。
	const branchContent: BranchContentReader = createBranchContentReader({
		projects: projectService,
		changeSets: options.changeSetStore ?? getChangeSetStore,
		tokens: options.tokens ?? getTokenService,
		repositories,
		workspaceSettings: () => workspaceSettings,
		reviews: () => reviews,
		dataDirectory,
		gitLock,
		...(options.git ? { git: options.git } : {}),
	})
	// 收件匣（P1-12）：mention 在留言時寫進資料庫，這裡只讀和標成已讀。
	const inbox: InboxService = createInboxService({
		projects: projectService,
		reviews: () => reviews,
		inbox: options.inboxStore ?? getInboxStore,
		tokens: options.tokens ?? getTokenService,
	})
	// merge（P0-13）：和變更集共用變更集的鎖、寫入閘門和 git 鎖；merge 前的 fetch 和定期的排隊。
	const merges: MergeService = createMergeService({
		projects: projectService,
		repositories,
		changeSets: options.changeSetStore ?? getChangeSetStore,
		tokens: options.tokens ?? getTokenService,
		changeSetService: () => changeSets,
		approvals: () => approvals,
		workspaceSettings: () => workspaceSettings,
		registry: () => projects,
		dataDirectory,
		writeGate,
		gitLock,
		allowLocalRemotes,
		fetchNow: projectId => fetcher.fetchFirst(projectId),
		...lockWait,
		// merge commit 的簽章（D216）用平台設定的 `SPECDESK_SECRET_KEY` 導出的另一把子金鑰；簽或驗證時才讀。
		mergeSigner: () => getPlatformConfig().secretKey.changeSetMerges,
		// 合併前的限制「沒有開著的阻擋性留言串」（P1-10，22 §3、D126）。
		reviewBlockers: (projectId, changeSetId) => reviews.mergeBlockers(projectId, changeSetId),
		// 合併前的限制「影響確認」（P1-14，22 §3、D149）。
		impactBlockers: (projectId, changeSetId) => reviews.impactMergeDiagnostics(projectId, changeSetId),
		// 合併前限制「沒有這個 merge 新造成的已知矛盾」的豁免（22 §3、11 §7.4，D472）。
		contradictionWaivers: (projectId, changeSetId, anchorIds, contains) => reviews.mergeWaivers(projectId, changeSetId, anchorIds, contains),
		...(options.git ? { git: options.git } : {}),
	})
	// 「算完後 merge」（D506）：等影響到的主張算完，再用同一個 merge 流程。
	const mergeWaits: MergeWaits = createMergeWaits({ projects: projectService, tokens: options.tokens ?? getTokenService, changeSets: options.changeSetStore ?? getChangeSetStore, changeSetService: () => changeSets, merges: () => merges })
	// 分支合併（P0-14）：排進 merge 的目的分支佇列（23 §5 第 6 點），合併變更集交給變更集服務。
	const branchMerges: BranchMergeService = createBranchMergeService({
		projects: projectService,
		repositories,
		changeSets: options.changeSetStore ?? getChangeSetStore,
		branchMerges: options.branchMergeStore ?? getBranchMergeStore,
		tokens: options.tokens ?? getTokenService,
		changeSetService: () => changeSets,
		workspaceSettings: () => workspaceSettings,
		merges: () => merges,
		dataDirectory,
		writeGate,
		gitLock,
		allowLocalRemotes,
		fetchNow: projectId => fetcher.fetchFirst(projectId),
		mergeSigner: () => getPlatformConfig().secretKey.changeSetMerges,
		contradictionWaivers: (projectId, changeSetId, anchorIds, contains) => reviews.mergeWaivers(projectId, changeSetId, anchorIds, contains),
		...(options.git ? { git: options.git } : {}),
	})
	// Review 的定期自動歸檔（P1-11，D74、D99）：排進歸檔分支的 merge 佇列（23 §5 第 6 點），簽章和 merge 同一把子金鑰（D216）。
	const reviewArchiver: ReviewArchiver = createReviewArchiver({
		projects: projectService,
		repositories,
		reviews: options.reviewThreadStore ?? getReviewThreadStore,
		workspaceSettings: () => workspaceSettings,
		merges: () => merges,
		dataDirectory,
		writeGate,
		gitLock,
		allowLocalRemotes,
		fetchNow: projectId => fetcher.fetchFirst(projectId),
		mergeSigner: () => getPlatformConfig().secretKey.changeSetMerges,
		...(options.git ? { git: options.git } : {}),
	})
	const projects = createProjectRuntimeRegistry({
		dataDirectory,
		lookup,
		...(options.ready ? { ready: options.ready } : {}),
		extensions: [changeSets.extension, ...(options.extensions ?? [])],
	})
	const fetcher = createProjectFetcher({
		projects: projectService,
		repositories,
		dataDirectory,
		allowLocalRemotes,
		gitLock,
		// 重新 clone 之後關掉舊的 context，下一次使用時開新的（23 §6），再從遠端備份重建變更集（D87）。
		onRecloned: async (projectId) => {
			await projects.unload(projectId)
			await changeSets.afterReclone(projectId)
		},
		// fetch 之後：先照遠端 Git 確定結果不明的 merge（P0-13，23 §5 第 5 點；同步之前，目標分支上已經有它的 merge 時不會被當成
		// 衝突），再看專案預設分支上有沒有出現 Workspace（未初始化 → 正常，P0-15）。先 fetch 的呼叫端等到這裡。
		// 失敗只記 log，不擋後面的步驟。這裡不能等變更集的鎖（`git-lock.ts` 的順序）。
		onFetched: async (projectId) => {
			await merges.afterFetch(projectId).catch((error: unknown) => diagnostics.warn(`specdesk: settling the merges of project ${projectId} after a fetch failed: ${error instanceof Error ? error.message : String(error)}`))
			await branchMerges.afterFetch(projectId).catch((error: unknown) => diagnostics.warn(`specdesk: settling the branch merges of project ${projectId} after a fetch failed: ${error instanceof Error ? error.message : String(error)}`))
			await workspaceSettings.afterFetch(projectId).catch((error: unknown) => diagnostics.warn(`specdesk: checking the Workspace of project ${projectId} after a fetch failed: ${error instanceof Error ? error.message : String(error)}`))
			await options.onFetched?.(projectId)
		},
		// 放掉 fetch 佇列之後同步目標分支前進的變更集（D133）：同步之後的影響確認串要等變更集的鎖，merge 可能正拿著那把鎖等 fetch。
		afterFetched: projectId => changeSets.afterFetch(projectId),
		...(options.waitLimits?.fetch ? { limits: options.waitLimits.fetch } : {}),
		...(options.fetchTickMs !== undefined ? { tickMs: options.fetchTickMs } : {}),
		...(options.git ? { git: options.git } : {}),
	})
	const extra = options.lifecycleHooks ?? {}
	const hooks: ProjectLifecycleHooks = {
		...extra,
		// 封存的順序（D185）：停止接受新的 merge → 等這個專案的 merge 佇列清空（P0-13）。
		stopMerges: async (projectId: string) => {
			merges.stopMerges(projectId)
			await extra.stopMerges?.(projectId)
		},
		resumeMerges: async (projectId: string) => {
			merges.resumeMerges(projectId)
			await extra.resumeMerges?.(projectId)
		},
		drainMergeQueue: async (projectId: string) => {
			await merges.drainMergeQueue(projectId)
			await extra.drainMergeQueue?.(projectId)
		},
		// 封存的第 3 步（D185）：把已經定案的留言串立刻歸檔（P1-11，不等等待時間，29 §7）。
		archiveFinalizedThreads: extra.archiveFinalizedThreads ?? (projectId => reviewArchiver.archiveFinalizedThreads(projectId)),
		stopFetch: async (projectId: string) => {
			await fetcher.stopFetch(projectId)
			await extra.stopFetch?.(projectId)
		},
		resumeFetch: async (projectId: string) => {
			fetcher.resumeFetch(projectId)
			await extra.resumeFetch?.(projectId)
		},
		// 以前的檔案名冊（`$SPECDESK_HOME/workspaces/<雜湊>/`，以 clone 裡 Workspace 的實際路徑為 key）也刪掉：裡面有舊憑證的
		// 雜湊和成員的暱稱，不留在資料目錄（29 §7）。
		removeProjectFiles: async (projectId: string) => {
			// merge 服務記在記憶體裡的掃描結果（目標分支上的 merge）也丟掉，歸檔的快取也是。
			merges.forgetProject(projectId)
			claims.forgetProject(projectId)
			archiveReader.forget(projectId)
			const repository = await (await repositories()).repository(projectId)
			if (repository) await removeLegacyRoster(dataDirectory, join(projectDataLayout(dataDirectory, projectId).clone, ...repository.workspacePath.split('/')))
			await extra.removeProjectFiles?.(projectId)
		},
		// 刪除專案時刪掉遠端的變更集備份（D87，刪不掉的列出來讓人手動清理，29 §7）。
		deleteRemoteBackups: async (projectId: string) => {
			const ours = await changeSets.deleteRemoteBackups(projectId)
			const theirs = await extra.deleteRemoteBackups?.(projectId)
			return { remaining: [...ours.remaining, ...(theirs?.remaining ?? [])] }
		},
		// 刪除專案時刪掉它的 token（P0-07）、mention 和收件匣（P1-12，只有專案的外鍵）、留言串、訊息、Decision 和刪除標記（P1-10、P1-11）、變更集（P0-11）、最後一份有效設定（D225），以及 repo 設定和 Git 認證（P0-09，之後
		// 同一個 repo 可以重新綁定，D136），29 §7。
		deleteTables: [deleteProjectTokens, deleteProjectInboxRows, deleteProjectReviewRows, deleteProjectChangeSetRows, deleteProjectBranchMergeRows, deleteProjectLastValidSettingsRows, deleteProjectRepositoryRows, ...(extra.deleteTables ?? [])],
		// 刪除專案先等進行中的 G0 步驟（驗證、clone）結束。
		holdSetup: (projectId, run) => setup.lock(projectId, run),
	}
	const lifecycle = createProjectLifecycle({ projects: projectService, registry: projects, dataDirectory, writeGate, hooks })
	const setup: ProjectSetup = createProjectSetup({
		projects: projectService,
		repositories,
		dataDirectory,
		writeGate,
		allowLocalRemotes,
		...(options.beforeClone ? { beforeClone: options.beforeClone } : {}),
		onCredentialsRecovered: async (projectId) => {
			await hooks.resumeFetch?.(projectId)
			// 認證失效期間沒推的變更集備份（D87）。
			await changeSets.flushBackups(projectId)
		},
		// 連線設定或認證換過：備份因為沒有寫入權限被拒的退避重來，馬上重試（D227）。
		onRepositoryChanged: projectId => changeSets.resetBackupBackoff(projectId),
		...(options.git ? { git: options.git } : {}),
	})
	current = Object.freeze({
		serverInstanceId,
		dataDirectory,
		projects,
		lifecycle,
		writeGate,
		projectService,
		tokens: options.tokens ?? getTokenService,
		repositories,
		setup,
		fetcher,
		changeSets,
		claims,
		workspaceSettings,
		approvals,
		merges,
		mergeWaits,
		branchMerges,
		// Asset（P1-07）：寫入都經過變更集服務；單檔大小上限是平台設定（D249），每次寫入讀一次。
		assets: createAssetService({ changeSets: () => changeSets, maxBytes: () => getPlatformConfig().policy.assetMaxBytes, branches: () => branchContent }),
		reviews,
		inbox,
		handoff,
		semanticViews,
		branchContent,
		reviewArchiver,
	})
	return current
}

function configuredLocalRemotes(): boolean {
	try { return getPlatformConfig().git.allowLocalRemotes }
	catch { return false }
}

/** 伺服器的 runtime；還沒啟動時丟出錯誤。 */
export function getServerRuntime(): ServerRuntime {
	if (!current) throw new Error('The server runtime has not been started.')
	return current
}

/** 伺服器的 runtime；還沒啟動時是 undefined。 */
export function peekServerRuntime(): ServerRuntime | undefined {
	return current
}

const closeHooks = new WeakMap<ServerRuntime, (() => Promise<void>)[]>()

/** runtime 關閉時（{@link closeServerRuntime}）最先執行，例如 P0-17 的 MCP handler 結束進行中的請求。 */
export function onServerRuntimeClose(runtime: ServerRuntime, close: () => Promise<void>): void {
	closeHooks.set(runtime, [...(closeHooks.get(runtime) ?? []), close])
}

/**
 * 開始關閉（同步，收到停止訊號的當下）：不再接新的工作，叫醒正在等 fetch 和檢查的，中斷建索引和驗證。runtime 還在，進行中的請求照樣
 * 做完或回錯誤；之後 {@link closeServerRuntime} 等它們結束。
 */
export function beginCloseServerRuntime(): void {
	const runtime = current
	if (!runtime) return
	runtime.claims.close()
	// 還在等檢查算完的 merge 留在資料庫，重啟之後接著等（D506）：要在中斷檢查和 merge 之前，才不會記成「停下來了」。
	runtime.mergeWaits.close()
	runtime.reviewArchiver.beginClose()
	runtime.merges.beginClose()
	runtime.fetcher.beginClose()
	runtime.changeSets.beginClose()
	interruptLongWork(closedError)
}

/** 停掉 git 之後，等進行中的工作收到失敗、結束的時間（毫秒）；包括 git 自己收尾的 `GIT_STOP_GRACE_MS`。 */
const HALT_GRACE_MS = 1000

/**
 * 停止定期 fetch，關掉所有專案的 context。
 *
 * `limitMs`（伺服器關閉時）：最多等進行中的工作這麼久，之後寫一筆 log、停掉它們的 git，不再等。push 被停掉和程序崩潰一樣是結果不明，
 * 下次啟動照遠端確定（23 §5 第 5 點），寫到一半的檔案由交易日誌復原；換來的是資料庫的租約一定釋放得了，下一個實例馬上可以啟動。沒給時
 * （測試）等到全部結束。
 */
export async function closeServerRuntime(options: Readonly<{ limitMs?: number }> = {}): Promise<void> {
	beginCloseServerRuntime()
	const runtime = current
	current = undefined
	if (!runtime) return
	const settled = settleRuntime(runtime)
	if (options.limitMs === undefined) {
		await settled
		// 同一個程序裡之後的測試照常計算。伺服器關閉時不恢復：連線已經斷了的請求可能還在算。
		interruptLongWork(undefined)
		return
	}
	const within = (work: Promise<unknown>, ms: number) => new Promise<boolean>((resolve, reject) => {
		const timer = setTimeout(() => resolve(false), ms)
		work.then(() => resolve(true), reject).finally(() => clearTimeout(timer))
	})
	const finished = await within(settled, options.limitMs).catch(async (error: unknown) => {
		await haltGit()
		throw error
	})
	// 都結束了也要停：釋放租約之後，沒有連線在等的請求也不能再改 clone。
	const halting = haltGit()
	if (finished) {
		await halting
		return
	}
	diagnostics.warn(`specdesk: work was still running ${options.limitMs} ms after the server began to shut down; its git processes were stopped, and an unfinished merge is settled from the remote at the next start.`)
	if (!await within(Promise.all([settled, halting]), HALT_GRACE_MS)) {
		settled.catch(() => {})
		// 前面的步驟還沒走到這裡：關掉儲存引擎，之後的寫入都會被拒絕。
		await within(runtime.projects.close(), HALT_GRACE_MS / 2)
	}
}

/** 依序等 runtime 裡進行中的工作結束，關掉所有專案的 context。 */
async function settleRuntime(runtime: ServerRuntime): Promise<void> {
	for (const close of closeHooks.get(runtime) ?? []) {
		await close().catch((error: unknown) => diagnostics.warn(`specdesk: closing ${close.name || 'a runtime hook'} failed: ${error instanceof Error ? error.message : String(error)}`))
	}
	// 進行中的 merge 先結束（push 到一半不中斷，結果才確定），之後才停 fetch 和變更集。merge 檢查個人 token 的權限時要用
	// Workspace 的個人 token 政策，所以政策在 merge 結束之後才拿掉。
	// 定期歸檔先停（進行中的那一次結束），再等 merge（歸檔也排在 merge 的佇列裡）。
	await runtime.reviewArchiver.close()
	await runtime.merges.close()
	await runtime.mergeWaits.settled()
	setWorkspacePersonalTokenPolicy(undefined)
	await runtime.fetcher.close()
	await runtime.changeSets.close()
	await runtime.projects.close()
}
