import type { McpHttpHandler } from '@modelcontextprotocol/server'

import { createLeaseManager, type LeaseManager } from '../../application/access/leases'
import { createChangeEventBus, publishCommits, publishLeaseChanges, type ChangeEventBus } from '../../application/services/change-events'
import { createWorkspaceApplicationSession, type WorkspaceApplicationSession } from '../../application/services/workspace-session'
import { createSpecdeskMcpHttpHandler } from '../../mcp/server'
import { FileNativePersistence, type FileNativePersistenceOptions, type RecoveryReport } from '../../persistence/file-native'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../../product/workspace-schema'
import type { AccountService } from '../../platform/accounts/service'
import { AccessService } from '../access/service'
import { AccessStore } from '../access/store'
import { createWorkspaceAccessPresetsReader } from '../access/workspace-presets'
import { createEventStreamHub, type EventStreamHub } from '../event-stream'
import { getAccountService } from '../platform-accounts'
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
	 * 名冊的人類成員用 `accountId` 連結帳號；P0-06 改成專案成員之後移除。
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
 * - P0-11：程序啟動後，對每個變更集的 worktree 呼叫 `recover()`（`openWorktreeEngine`）；
 * - P0-13：23 §5.5 的崩潰復原（以遠端 Git 為準標記已 merge、重設本機目標分支、復原後補 commit），以及同一個
 *   目標分支的 merge 佇列（D127）；
 * - P0-09：定期 fetch。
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
	/** 對平台帳號服務的訂閱；context 關閉時取消。 */
	let unsubscribeAccounts: (() => void) | undefined
	let closed = false
	const resolveAccounts = options.accounts ?? getAccountService
	const eventStreams = createEventStreamHub({
		bus: events,
		// 平台 session（P0-05）先看平台帳號那邊記得的 session 狀態，再看名冊成員是否還連結到這個帳號。
		credentialKeys: (principal) => {
			if (principal.credential === 'session' && !accountService?.sessionActive(principal.credentialId)) return undefined
			return accessService?.credentialKeys(principal)
		},
		// 租約是在讀取時才結束，CLI 也會直接改磁碟上的名冊和平台資料庫：每次心跳都看一次，讓到期的租約、伺服器外的
		// 名冊變更，以及在別的程序結束的 session 或停用的帳號一樣生效（停用帳號的名冊 token 會被撤銷，它們的串流
		// 跟著關閉）。
		onHeartbeat: async () => {
			leases.list()
			await accessService?.refresh()
			await accountService?.refreshSessions()
			await accessService?.reconcileAccountTokens()
		},
	})
	let pendingAccess: Promise<AccessService> | undefined
	function access(): Promise<AccessService> {
		pendingAccess ??= (async () => {
			const store = (await AccessStore.open({ workspaceRoot: persistence.root, home: options.dataDirectory, create: true }))!
			accessService = new AccessService({
				store,
				leases,
				presets: createWorkspaceAccessPresetsReader(persistence.root, persistence.layout),
				accountCredentials: async accountIds => (await resolveAccounts()).credentialStates(accountIds),
			})
			// 平台帳號的 session 或狀態被這個程序改變（登出、停用、重新產生連結）時，立刻重新檢查開著的串流；
			// 停用時同時撤銷連結成員的名冊 token（29 §2，恢復後不會回來）。
			void resolveAccounts().then((accounts) => {
				// context 已經關閉（例如開啟途中就 unload）時不訂閱，否則關閉的 context 還會被停用帳號喚起。
				if (closed) return
				accountService = accounts
				unsubscribeAccounts = accounts.onChange((change) => {
					eventStreams.revalidate()
					if (change.kind === 'deactivated') {
						void accessService?.reconcileAccountTokens().catch((error: unknown) => diagnostics.warn(`specdesk: could not revoke the roster tokens of a deactivated account: ${error instanceof Error ? error.message : String(error)}`))
					}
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
	const mcp = createSpecdeskMcpHttpHandler(app, { leases })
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

	const teardowns: (() => void | Promise<void>)[] = []
	async function close(): Promise<void> {
		if (closed) return
		closed = true
		unsubscribeAccounts?.()
		unsubscribeAccounts = undefined
		// 屏障：先拒絕新的讀寫、等進行中的讀寫結束，之後舊的 context 一律回 `persistence.closed`。
		await persistence.close()
		for (const teardown of teardowns.splice(0).reverse()) await teardown()
		eventStreams.close()
		stopCommitEvents()
		stopLeaseEvents()
		await accessService?.flushUsage()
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
