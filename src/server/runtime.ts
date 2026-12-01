import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import type { ApprovalRulesSource, ApprovalStore } from '../platform/change-sets/approvals'
import { deleteProjectChangeSetRows, type ChangeSetStore } from '../platform/change-sets/store'
import { getPlatformConfig, resolveSpecdeskHome } from '../platform/config'
import type { GitSessionOptions } from '../platform/git/isolated-git'
import type { ProjectService } from '../platform/projects/service'
import { deleteProjectTokens, type TokenService } from '../platform/projects/tokens'
import type { ProjectStateFlags } from '../platform/projects/state'
import { deleteProjectRepositoryRows, type ProjectRepositoryStore } from '../platform/repositories/store'
import { diagnostics } from '../logging/diagnostics'
import { accessStorePaths, realFuturePath } from './access/store'
import { deleteProjectLastValidSettingsRows, type LastValidSettingsStore } from '../platform/workspace/last-valid-settings'
import { getApprovalStore, getBranchMergeStore, getChangeSetStore, getLastValidSettingsStore, getProjectRepositoryStore, getProjectService } from './platform-projects'
import { createBranchMergeService, type BranchMergeService } from './projects/branch-merges'
import { deleteProjectBranchMergeRows, type BranchMergeStore } from '../platform/change-sets/branch-merges'
import { getTokenService, setWorkspacePersonalTokenPolicy } from './platform-tokens'
import { createApprovalService, workspaceApprovalRules, type ApprovalService } from './projects/approvals'
import { createChangeSetService, type ChangeSetService } from './projects/change-sets'
import { createProjectGitLock } from './projects/git-lock'
import { projectDataLayout } from './projects/layout'
import type { ProjectContext, ProjectContextExtension } from './projects/context'
import { createDatabaseProjectLookup } from './projects/database-lookup'
import { createProjectFetcher, type ProjectFetcher } from './projects/fetcher'
import { createProjectLifecycle, type ProjectLifecycle, type ProjectLifecycleHooks } from './projects/lifecycle'
import { createMergeService, type MergeService } from './projects/merge'
import { NO_PROJECTS } from './projects/lookup'
import { createProjectRuntimeRegistry, ProjectRuntimeError, type ProjectRuntimeRegistry } from './projects/registry'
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
 * 還沒有依專案區分的路由（`/api/events`、`/api/access/*`、`/api/resources/*`、`/api/locks`、
 * `/api/access-presets`，P0-18 改成依專案區分，29 §1；MCP 在 P0-17 改成 `/projects/<slug>/mcp`）在那之前服務 `specdesk dev --project <slug>`
 * 指定的專案（{@link transitionalProject}；伺服器從內部變數 `SPECDESK_DEV_PROJECT` 收到）。沒有指定、專案不存在或
 * 已刪除時，這些路由回 404 `project.not_found`；專案還在設定中時回 409 `project.not_configured`（29 §8）。
 */
export type ServerRuntime = Readonly<{
	/** 這個伺服器程序的 ID（`X-Specdesk-Server-Instance`、事件串流的 `hello`），每個專案共用。 */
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
	/** 核准（P0-12，`projects/approvals.ts`）。 */
	approvals: ApprovalService
	/** merge（P0-13，`projects/merge.ts`）：伺服器在實例守衛完成後呼叫 `recoverOnStartup`。 */
	merges: MergeService
	/** 分支合併和建立長期分支（P0-14，`projects/branch-merges.ts`）：伺服器在實例守衛完成後呼叫 `recoverOnStartup`。 */
	branchMerges: BranchMergeService
	/** 還沒有依專案區分的路由服務的專案（slug 或 ID）；沒有指定時是 undefined。 */
	devProject?: string
}>

export type ServerRuntimeOptions = Readonly<{
	/** `SPECDESK_HOME`；預設從環境變數解析。 */
	dataDirectory?: string
	/** 還沒有依專案區分的路由服務的專案（slug 或 ID，`SPECDESK_DEV_PROJECT`，P0-18 移除）。 */
	devProject?: string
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
	/** fetch 成功之後（P0-11、P0-13 的擴充點）。 */
	onFetched?: (projectId: string) => void | Promise<void>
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
	/**
	 * 核准規則的來源（測試用）；沒有給時讀目標分支上的 Workspace 設定（`workspaceSettings.rulesAt`，D124、D166、D225）。
	 */
	approvalRules?: ApprovalRulesSource
}>

let current: ServerRuntime | undefined

export function startServerRuntime(options: ServerRuntimeOptions = {}): ServerRuntime {
	if (current) throw new Error('The server runtime has already been started.')
	const dataDirectory = options.dataDirectory ?? resolveSpecdeskHome()
	const serverInstanceId = randomUUID()
	const projectService = options.projects ?? getProjectService
	const repositories = options.repositories ?? getProjectRepositoryStore
	const writeGate = createProjectWriteGate()
	const gitLock = createProjectGitLock()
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
		fetchNow: projectId => fetcher.fetchNow(projectId),
		// 新變更集的預設目標分支照專案預設分支上的 Workspace 設定（D83、D166，P0-15）。
		defaultTargetBranch: projectId => workspaceSettings.defaultTargetBranch(projectId),
		// 變更集的目標分支要是長期分支（23 §5.1〔推得：D83〕），清單照專案預設分支上的設定（D166）。
		longLivedBranches: projectId => workspaceSettings.longLivedBranches(projectId),
		// 還原合併變更集的備份時照簽章重新找外部 commit（23 §5.1〔推得：D180、D216〕）。
		mergeSigner: () => getPlatformConfig().secretKey.changeSetMerges,
		// 備份的簽章（D210）用平台設定的 `SPECDESK_SECRET_KEY` 導出的子金鑰；推或驗證備份時才讀。
		backupSigner: () => getPlatformConfig().secretKey.changeSetBackups,
		...(options.git ? { git: options.git } : {}),
		...(options.changeSetBackupDelayMs !== undefined ? { backupDelayMs: options.changeSetBackupDelayMs } : {}),
	})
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
	setWorkspacePersonalTokenPolicy((projectId, policyOptions) => workspaceSettings.personalTokenPolicy(projectId, policyOptions))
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
		fetchNow: projectId => fetcher.fetchNow(projectId),
		// merge commit 的簽章（D216）用平台設定的 `SPECDESK_SECRET_KEY` 導出的另一把子金鑰；簽或驗證時才讀。
		mergeSigner: () => getPlatformConfig().secretKey.changeSetMerges,
		...(options.git ? { git: options.git } : {}),
	})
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
		fetchNow: projectId => fetcher.fetchNow(projectId),
		mergeSigner: () => getPlatformConfig().secretKey.changeSetMerges,
		...(options.git ? { git: options.git } : {}),
	})
	const projects = createProjectRuntimeRegistry({
		dataDirectory,
		serverInstanceId,
		lookup,
		...(options.projects ? { projectService: options.projects } : {}),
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
		// 衝突），再看專案預設分支上有沒有出現 Workspace（未初始化 → 正常，P0-15），最後同步目標分支前進的變更集（D133）。
		// 失敗只記 log，不擋後面的步驟。
		onFetched: async (projectId) => {
			await merges.afterFetch(projectId).catch((error: unknown) => diagnostics.warn(`specdesk: settling the merges of project ${projectId} after a fetch failed: ${error instanceof Error ? error.message : String(error)}`))
			await branchMerges.afterFetch(projectId).catch((error: unknown) => diagnostics.warn(`specdesk: settling the branch merges of project ${projectId} after a fetch failed: ${error instanceof Error ? error.message : String(error)}`))
			await workspaceSettings.afterFetch(projectId).catch((error: unknown) => diagnostics.warn(`specdesk: checking the Workspace of project ${projectId} after a fetch failed: ${error instanceof Error ? error.message : String(error)}`))
			await changeSets.afterFetch(projectId)
			await options.onFetched?.(projectId)
		},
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
		stopFetch: async (projectId: string) => {
			await fetcher.stopFetch(projectId)
			await extra.stopFetch?.(projectId)
		},
		resumeFetch: async (projectId: string) => {
			fetcher.resumeFetch(projectId)
			await extra.resumeFetch?.(projectId)
		},
		// 過渡期的名冊（`$SPECDESK_HOME/workspaces/<雜湊>/`，以 clone 裡 Workspace 的實際路徑為 key）也刪掉：之後
		// 同一個路徑不會再出現（專案 ID 不重複），但名冊裡有 token 的雜湊，不留在資料目錄。clone 已經刪了，用
		// `realFuturePath` 從還存在的上層推回同一個路徑。
		removeProjectFiles: async (projectId: string) => {
			// merge 服務記在記憶體裡的掃描結果（目標分支上的 merge）也丟掉。
			merges.forgetProject(projectId)
			const repository = await (await repositories()).repository(projectId)
			if (repository) {
				const workspaceRoot = join(projectDataLayout(dataDirectory, projectId).clone, ...repository.workspacePath.split('/'))
				await rm(accessStorePaths(dataDirectory, realFuturePath(workspaceRoot)).dir, { recursive: true, force: true, maxRetries: 3 })
			}
			await extra.removeProjectFiles?.(projectId)
		},
		// 刪除專案時刪掉遠端的變更集備份（D87，刪不掉的列出來讓人手動清理，29 §7）。
		deleteRemoteBackups: async (projectId: string) => {
			const ours = await changeSets.deleteRemoteBackups(projectId)
			const theirs = await extra.deleteRemoteBackups?.(projectId)
			return { remaining: [...ours.remaining, ...(theirs?.remaining ?? [])] }
		},
		// 刪除專案時刪掉它的 token（P0-07）、變更集（P0-11）、最後一份有效設定（D225），以及 repo 設定和 Git 認證（P0-09，之後
		// 同一個 repo 可以重新綁定，D136），29 §7。
		deleteTables: [deleteProjectTokens, deleteProjectChangeSetRows, deleteProjectBranchMergeRows, deleteProjectLastValidSettingsRows, deleteProjectRepositoryRows, ...(extra.deleteTables ?? [])],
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
		workspaceSettings,
		approvals,
		merges,
		branchMerges,
		...(options.devProject ? { devProject: options.devProject } : {}),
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

/**
 * 還沒有依專案區分的路由的專案在存取守衛眼中的樣子：ID、目前的狀態（不存在時是 undefined）和專案服務。名稱沿用
 * P0-08 的「過渡期專案」，P0-18 依專案區分路由之後移除。
 */
export type TransitionalProjectGate = Readonly<{ projectId: string; state: ProjectStateFlags | undefined; projects: ProjectService }>

/**
 * `specdesk dev --project` 指定的專案目前的狀態（每次讀資料庫）：存取守衛依它判斷成員資格和開放的介面
 * （29 §8）。沒有指定或專案不存在時回傳 undefined。
 */
export async function transitionalProjectGate(): Promise<TransitionalProjectGate | undefined> {
	const runtime = peekServerRuntime()
	if (runtime?.devProject === undefined) return undefined
	const projects = await runtime.projectService()
	const projectId = await projects.resolveProjectId(runtime.devProject)
	if (projectId === undefined) return undefined
	return { projectId, state: await projects.projectState(projectId), projects }
}

/**
 * 還沒有依專案區分的路由使用的專案 context（`specdesk dev --project` 指定的專案，P0-18 之後移除）。沒有指定、
 * 專案不存在或還在設定中（沒有 clone）時 reject。
 */
export async function transitionalProject(): Promise<ProjectContext> {
	const runtime = getServerRuntime()
	if (runtime.devProject === undefined)
		throw new ProjectRuntimeError('project.not_found', 'No project is selected for these routes: start the server with specdesk dev --project <slug>.')
	const projectId = await (await runtime.projectService()).resolveProjectId(runtime.devProject)
	if (projectId === undefined) throw new ProjectRuntimeError('project.not_found', `There is no project ${JSON.stringify(runtime.devProject)}.`)
	return runtime.projects.open(projectId)
}

const closeHooks = new WeakMap<ServerRuntime, (() => Promise<void>)[]>()

/** runtime 關閉時（{@link closeServerRuntime}）最先執行，例如 P0-17 的 MCP handler 結束進行中的請求。 */
export function onServerRuntimeClose(runtime: ServerRuntime, close: () => Promise<void>): void {
	closeHooks.set(runtime, [...(closeHooks.get(runtime) ?? []), close])
}

/** 停止定期 fetch，關掉所有專案的 context。 */
export async function closeServerRuntime(): Promise<void> {
	const runtime = current
	current = undefined
	for (const close of (runtime ? closeHooks.get(runtime) : undefined) ?? []) {
		await close().catch((error: unknown) => diagnostics.warn(`specdesk: closing ${close.name || 'a runtime hook'} failed: ${error instanceof Error ? error.message : String(error)}`))
	}
	// 進行中的 merge 先結束（push 到一半不中斷，結果才確定），之後才停 fetch 和變更集。merge 檢查個人 token 的權限時要用
	// Workspace 的個人 token 政策，所以政策在 merge 結束之後才拿掉。
	await runtime?.merges.close()
	if (runtime) setWorkspacePersonalTokenPolicy(undefined)
	await runtime?.fetcher.close()
	await runtime?.changeSets.close()
	await runtime?.projects.close()
}
