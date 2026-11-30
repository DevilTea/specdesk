import { mkdir } from 'node:fs/promises'

import type { McpHttpHandler } from '@modelcontextprotocol/server'

import { createLeaseManager, type LeaseManager } from '../../application/access/leases'
import { createChangeEventBus, publishCommits, publishLeaseChanges, type ChangeEventBus } from '../../application/services/change-events'
import { createWorkspaceApplicationSession, type WorkspaceApplicationSession } from '../../application/services/workspace-session'
import { createSpecdeskMcpHttpHandler } from '../../mcp/server'
import { FileNativePersistence, type FileNativePersistenceOptions, type RecoveryReport } from '../../persistence/file-native'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../../product/workspace-schema'
import type { AccountService } from '../../platform/accounts/service'
import type { ProjectService } from '../../platform/projects/service'
import type { Principal } from '../../application/access/principal'
import { AccessService } from '../access/service'
import { accountMemberId, projectMemberKeys } from '../access/project-members'
import { guardProjectWrite, principalPermissions, scopedWriteGuard, type ProjectWriteGate } from './write-gate'
import { AccessStore } from '../access/store'
import { createWorkspaceAccessPresetsReader } from '../access/workspace-presets'
import { createEventStreamHub, type EventStreamHub } from '../event-stream'
import { getAccountService } from '../platform-accounts'
import { getTokenService, tokenPrincipal, verifyProjectToken } from '../platform-tokens'
import type { TokenService } from '../../platform/projects/tokens'
import { diagnostics } from '../../logging/diagnostics'
import { projectDataLayout, type ProjectDataLayout } from './layout'
import type { ProjectRuntimeRecord } from './lookup'

/**
 * 一個專案在伺服器程序裡的 runtime（P0-08）：取代原本單一 Workspace 的全域單例。每個專案各自擁有：
 *
 * - 主要 worktree 的儲存引擎實例，`dataDirectory` 是專案在資料目錄裡的子目錄（`layout.ts`），所以兩個專案的
 *   交易日誌和應用層鎖完全分開（鎖以狀態目錄為 key，D134）；
 * - 應用層的 session、編輯租約、變更事件、`GET /api/events` 的串流、MCP handler。
 *
 * 開啟順序（`registry.ts`）：實例守衛完成 → 主要 worktree 的 `recover()` → 依序執行擴充的 `open`
 * （{@link ProjectContextExtension}）→ 交給呼叫端。關閉時反過來。
 */
export type ProjectContext = Readonly<{
	projectId: string
	layout: ProjectDataLayout
	/** 主要 worktree 的儲存引擎。 */
	persistence: FileNativePersistence
	/** 程序啟動後第一次 `recover()` 的結果（23 §5.5 的「復原後補 commit」看 `changed`，P0-13）。 */
	startupRecovery: RecoveryReport
	app: WorkspaceApplicationSession
	leases: LeaseManager
	events: ChangeEventBus
	eventStreams: EventStreamHub
	mcp: McpHttpHandler
	/**
	 * 過渡期：這個 Workspace 在 `$SPECDESK_HOME` 的檔案名冊（uiux 沿用）。人的登入已經改成平台帳號（P0-05），
	 * 誰是成員改由平台資料庫決定（P0-06），token 改成專案的 token（P0-07）；名冊只剩過渡期路由多給人的 key 和名冊的
	 * 管理，P0-17、P0-18 之後移除。`AccessService` 也負責驗證專案的 token（`src/server/access/service.ts`）。
	 */
	access(): Promise<AccessService>
	/**
	 * 同一個專案的另一個 worktree（例如 P0-11 變更集的 worktree）的儲存引擎實例：同樣的 `dataDirectory`、
	 * Workspace 路徑和 schema policy。呼叫端負責在第一次 Git 操作之前呼叫它的 `recover()`（PR #7 的說明），
	 * 也負責在擴充的 teardown 裡呼叫它的 `close()`，`unload` 才能等到這些 worktree 的讀寫也結束。
	 */
	openWorktreeEngine(worktreeRoot: string): FileNativePersistence
}>

/**
 * 專案 runtime 的擴充點，給之後的工作項目使用，這裡不實作它們：
 *
 * - P0-11：變更集的 worktree 在第一次用到時（`change-sets.ts` 的 `engineFor`）開引擎、`recover()`，再照 Git 補齊；
 *   不在程序啟動時一次全部做。動到 worktree 內容的操作都經過那裡，其他操作只讀 ref，所以沒有復原的交易日誌不會被讀到；
 *   保留到 `salvage/` 的 worktree 連同狀態目錄一起搬，併進變更集之前也先復原；
 * - P0-13 的 merge 沒有用這個擴充點：23 §5.5 的崩潰復原（以遠端 Git 為準標記已 merge、本機目標分支重設成遠端的位置）
 *   在服務啟動和每次 fetch 之後執行，同一個目標分支的 merge 佇列（D127）在程序裡（`merge.ts`）；復原後補 commit 是 P0-11 的
 *   `reconcile`；
 *
 * 定期 fetch（P0-09）不掛在這裡：它要涵蓋還沒被開啟的專案，由 `fetcher.ts` 依資料庫的狀態執行。
 *
 * `open` 在主要 worktree 的 `recover()` 之後、context 交給任何呼叫端之前依登記順序執行；它丟出錯誤時這次開啟
 * 失敗。回傳的函式在 context 關閉時以相反順序呼叫。擴充自己的狀態用 `WeakMap<ProjectContext, …>` 保存。
 */
export type ProjectContextExtension = Readonly<{
	name: string
	open(context: ProjectContext): Promise<void | (() => void | Promise<void>)>
}>

export type ProjectContextOptions = Readonly<{
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	/** 整個伺服器程序共用的實例 ID（`X-Specdesk-Server-Instance`、`hello`）。 */
	serverInstanceId: string
	/** 平台帳號服務；預設是伺服器共用的那一份（`getAccountService`，P0-05）。 */
	accounts?: () => Promise<AccountService>
	/**
	 * 專案服務（P0-06）：開著的事件串流依平台資料庫的專案成員檢查。沒有給時不檢查成員資格（沒有開
	 * 平台資料庫的測試）。
	 */
	projectService?: () => Promise<ProjectService>
	/** 專案寫入的閘門（`write-gate.ts`），和 `projectService` 一起給：MCP 的寫入在最後一刻重新檢查專案狀態和成員資格。 */
	writeGate?: ProjectWriteGate
	/**
	 * 專案的 token 服務（P0-07）；預設是伺服器共用的那一份（`getTokenService`）。平台資料庫沒有開時，bearer token 的驗證
	 * 失敗（沒有任何 token 能用）。
	 */
	tokenService?: () => Promise<TokenService>
	/** 儲存引擎的額外選項；只給測試（例如 `fault`、`lockWaitMilliseconds`）。 */
	engine?: Partial<Pick<FileNativePersistenceOptions, 'fault' | 'lockWaitMilliseconds'>>
}>

export type OpenedProjectContext = Readonly<{
	context: ProjectContext
	close(): Promise<void>
}>

/**
 * 建立並開啟一個專案的 context：建立儲存引擎、`recover()`、執行擴充。失敗時已經建立的部分會關掉。
 * 呼叫端（`registry.ts`）負責先等實例守衛完成。
 */
export async function openProjectContext(record: ProjectRuntimeRecord, options: ProjectContextOptions, extensions: readonly ProjectContextExtension[]): Promise<OpenedProjectContext> {
	const layout = projectDataLayout(options.dataDirectory, record.id)
	const engineFor = (worktreeRoot: string) => new FileNativePersistence({
		worktreeRoot,
		workspacePath: record.mainWorktree.workspacePath,
		dataDirectory: layout.root,
		schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY,
		...options.engine,
	})
	const persistence = engineFor(record.mainWorktree.root)
	// 程序啟動後先依交易日誌復原，才做任何讀寫或 Git 操作（D115、23 §5.5、PR #7 的說明）。
	const startupRecovery = await persistence.recover()

	const leases = createLeaseManager()
	const events = createChangeEventBus({ serverInstanceId: options.serverInstanceId })
	const app = createWorkspaceApplicationSession(persistence)
	// 每一次提交的寫入（HTTP 和 MCP 都一樣）和每一次租約變化都變成變更事件。
	const stopCommitEvents = publishCommits(events, persistence)
	const stopLeaseEvents = publishLeaseChanges(events, leases)
	let accessService: AccessService | undefined
	let accountService: AccountService | undefined
	/**
	 * 這個專案啟用中的成員（帳號 ID），給同步的串流檢查用：每次心跳和這個程序改變專案時從資料庫重新讀
	 * （P0-06）。還沒讀到時是 undefined，這時不擋（請求剛通過驗證）。
	 */
	let activeMembers: ReadonlySet<string> | undefined
	let unsubscribeProjects: (() => void) | undefined
	let unsubscribeTokens: (() => void) | undefined
	async function refreshMembers(): Promise<void> {
		if (!options.projectService || closed) return
		activeMembers = await (await options.projectService()).activeMemberAccountIds(record.id)
	}
	const memberAllowed = (accountId: string | undefined) => accountId === undefined || activeMembers === undefined || activeMembers.has(accountId)
	/** 對平台帳號服務的訂閱；context 關閉時取消。 */
	let unsubscribeAccounts: (() => void) | undefined
	let closed = false
	const resolveAccounts = options.accounts ?? getAccountService
	const resolveTokens = options.tokenService ?? getTokenService
	const eventStreams = createEventStreamHub({
		bus: events,
		// 平台 session（P0-05）先看平台帳號那邊記得的 session 狀態，再看名冊成員是否還連結到這個帳號。
		credentialKeys: (principal) => {
			if (principal.credential === 'session') {
				if (!accountService?.sessionActive(principal.credentialId)) return undefined
				// 專案成員（P0-06）：被移出專案或帳號停用時，開著的串流關閉。
				if (!memberAllowed(principal.account?.id)) return undefined
				// 沒有連結名冊成員的專案成員：只有基本的讀取 key（`project-members.ts`）。
				if (principal.account && principal.memberId === accountMemberId(principal.account.id)) return projectMemberKeys(undefined, principal.project)
				const rosterKeys = accessService?.credentialKeys(principal)
				return rosterKeys === undefined ? undefined : projectMemberKeys({ kind: 'human', keys: rosterKeys }, principal.project)
			}
			// 專案 token（P0-07）：最近一次重新計算的 key；擁有者被移出專案、帳號停用、token 撤銷或過期後是 undefined。
			if (principal.token && !memberAllowed(principal.token.accountId)) return undefined
			return accessService?.credentialKeys(principal)
		},
		// 租約是在讀取時才結束，CLI 也會直接改磁碟上的名冊和平台資料庫：每次心跳都看一次，讓到期的租約、伺服器外的
		// 名冊變更，以及在別的程序結束的 session、停用的帳號、撤銷或過期的 token 一樣生效（P0-07 重新計算記住的 token，
		// 失效的 token 的串流和租約跟著結束）。
		onHeartbeat: async () => {
			leases.list()
			await accessService?.refresh()
			await accountService?.refreshSessions()
			await refreshMembers()
			await accessService?.refreshTokens()
		},
	})
	let pendingAccess: Promise<AccessService> | undefined
	function access(): Promise<AccessService> {
		pendingAccess ??= (async () => {
			// 名冊以 Workspace 資料夾的實際路徑為 key，資料夾要存在。「未初始化」的專案（P0-09）clone 裡還沒有
			// Workspace，先建立空的資料夾：Git 不追蹤空資料夾，worktree 的內容不變。名冊是過渡期的，P0-07、P0-17 之後移除。
			await mkdir(persistence.root, { recursive: true })
			const store = (await AccessStore.open({ workspaceRoot: persistence.root, home: options.dataDirectory, create: true }))!
			accessService = new AccessService({
				store,
				leases,
				presets: createWorkspaceAccessPresetsReader(persistence.root, persistence.layout),
				tokens: {
					verify: (presented: string, clientAddress: string) => verifyProjectToken(presented, record.id, clientAddress, { tokens: resolveTokens }),
					recheck: async (tokenId: string) => (await resolveTokens()).recheck(tokenId, record.id),
					principal: tokenPrincipal,
				},
			})
			// token 被撤銷或調整、專案的成員或職責有變動（P0-07）：馬上重新計算記住的 token，失效的 token 的編輯租約和開著的
			// 串流跟著結束，不必等 heartbeat。
			void resolveTokens().then((tokens) => {
				if (closed) return
				unsubscribeTokens = tokens.onChange((change) => {
					if (change.projectId !== record.id) return
					void accessService?.refreshTokens()
						.then(() => eventStreams.revalidate())
						.catch((error: unknown) => diagnostics.warn(`specdesk: could not re-check the tokens of project ${record.id}: ${error instanceof Error ? error.message : String(error)}`))
				})
			}).catch(() => { /* 平台資料庫沒有開：沒有 token 可以檢查 */ })
			// 平台帳號的 session 或狀態被這個程序改變（登出、停用、重新產生連結）時，立刻重新檢查開著的串流；
			// 停用時重新計算記住的 token（29 §2，恢復後也不會回來）。
			void resolveAccounts().then((accounts) => {
				// context 已經關閉（例如開啟途中就 unload）時不訂閱，否則關閉的 context 還會被停用帳號喚起。
				if (closed) return
				accountService = accounts
				unsubscribeAccounts = accounts.onChange(() => {
					eventStreams.revalidate()
					// 帳號停用時，它的 token 一起失效（29 §2）：重新計算記住的 token，開著的串流和租約跟著結束。
					void accessService?.refreshTokens()
						.then(() => eventStreams.revalidate())
						.catch((error: unknown) => diagnostics.warn(`specdesk: could not re-check the tokens after an account change: ${error instanceof Error ? error.message : String(error)}`))
				})
			}).catch(() => { /* 平台資料庫沒有開：沒有平台 session 可以檢查 */ })
			// 名冊變更發出 `access.changed`；任何存取變更都重新檢查開著的串流。
			accessService.onChange((change) => {
				if (change.roster) events.publish({ type: 'access.changed' })
				eventStreams.revalidate()
			})
			return accessService
		})()
		return pendingAccess
	}
	// MCP 的寫入在寫入閘門裡、最後一刻重新檢查專案狀態和成員資格（P0-06，`write-gate.ts`）。
	const writeGate = options.writeGate
	const projectService = options.projectService
	const mcp = createSpecdeskMcpHttpHandler(app, {
		leases,
		...(writeGate && projectService
			? { writeGuard: (principal: Principal) => scopedWriteGuard(guardProjectWrite({ gate: writeGate, projects: projectService, projectId: record.id, permissionsOf: principalPermissions(principal, { projects: projectService, tokens: resolveTokens, projectId: record.id }) })) }
			: {}),
	})
	const context: ProjectContext = Object.freeze({
		projectId: record.id,
		layout,
		persistence,
		startupRecovery,
		app,
		leases,
		events,
		eventStreams,
		mcp,
		access,
		openWorktreeEngine: engineFor,
	})

	// 這個程序改變了專案的成員、職責或狀態（P0-06）：重新讀成員，馬上重新檢查開著的串流。
	if (options.projectService) {
		void options.projectService().then((projects) => {
			if (closed) return
			unsubscribeProjects = projects.onChange((change) => {
				if (change.projectId !== record.id) return
				void refreshMembers()
					.then(() => accessService?.refreshTokens())
					.then(() => eventStreams.revalidate())
					.catch((error: unknown) => diagnostics.warn(`specdesk: could not re-read the members of project ${record.id}: ${error instanceof Error ? error.message : String(error)}`))
			})
		}).catch(() => { /* 平台資料庫沒有開：沒有成員可以檢查 */ })
	}

	const teardowns: (() => void | Promise<void>)[] = []
	async function close(): Promise<void> {
		if (closed) return
		closed = true
		unsubscribeAccounts?.()
		unsubscribeAccounts = undefined
		unsubscribeProjects?.()
		unsubscribeProjects = undefined
		unsubscribeTokens?.()
		unsubscribeTokens = undefined
		// 屏障：先拒絕新的讀寫、等進行中的讀寫結束，之後舊的 context 一律回 `persistence.closed`。
		await persistence.close()
		for (const teardown of teardowns.splice(0).reverse()) await teardown()
		eventStreams.close()
		stopCommitEvents()
		stopLeaseEvents()
		await mcp.close()
	}

	try {
		for (const extension of extensions) {
			const teardown = await extension.open(context)
			if (typeof teardown === 'function') teardowns.push(teardown)
		}
	}
	catch (error) {
		await close().catch(() => {})
		throw error
	}
	return Object.freeze({ context, close })
}
