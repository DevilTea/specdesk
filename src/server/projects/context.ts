import { FileNativePersistence, type FileNativePersistenceOptions, type RecoveryReport } from '../../persistence/file-native'
import { PRODUCT_RESOURCE_COLLECTIONS, PRODUCT_RESOURCE_DOCUMENTS } from '../../product/workspace-collections'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../../product/workspace-schema'
import { projectDataLayout, type ProjectDataLayout } from './layout'
import type { ProjectRuntimeRecord } from './lookup'

/**
 * 一個專案在伺服器程序裡的 runtime（P0-08）：取代原本單一 Workspace 的全域單例。每個專案各自擁有：
 *
 * - 主要 worktree 的儲存引擎實例，`dataDirectory` 是專案在資料目錄裡的子目錄（`layout.ts`），所以兩個專案的
 *   交易日誌和應用層鎖完全分開（鎖以狀態目錄為 key，D134）；
 * - 擴充（{@link ProjectContextExtension}）掛上的狀態，例如 P0-11 變更集 worktree 的儲存引擎。
 *
 * HTTP 路由和 MCP 不經過 context 本身：路由呼叫專案的服務（`runtime.ts`），P0-17 起每個專案的 MCP 端點共用一個 handler
 * （`src/server/mcp-http.ts`）。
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
	/**
	 * 儲存引擎的額外選項；只給測試（例如 `fault`、`lockWaitMilliseconds`）。`collections` 讓測試在產品的集合
	 * （`PRODUCT_RESOURCE_COLLECTIONS`）之外再登記測試用的 Workspace 資源（見 tests/support/test-resource.ts）。
	 */
	engine?: Partial<Pick<FileNativePersistenceOptions, 'fault' | 'lockWaitMilliseconds' | 'collections'>>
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
		// 產品的集合一律登記；測試的集合加在後面。
		collections: [...PRODUCT_RESOURCE_COLLECTIONS, ...options.engine?.collections ?? []],
		documents: PRODUCT_RESOURCE_DOCUMENTS,
	})
	const persistence = engineFor(record.mainWorktree.root)
	// 程序啟動後先依交易日誌復原，才做任何讀寫或 Git 操作（D115、23 §5.5、PR #7 的說明）。
	const startupRecovery = await persistence.recover()

	const context: ProjectContext = Object.freeze({
		projectId: record.id,
		layout,
		persistence,
		startupRecovery,
		openWorktreeEngine: engineFor,
	})

	const teardowns: (() => void | Promise<void>)[] = []
	let closed = false
	async function close(): Promise<void> {
		if (closed) return
		closed = true
		// 屏障：先拒絕新的讀寫、等進行中的讀寫結束，之後舊的 context 一律回 `persistence.closed`。
		await persistence.close()
		for (const teardown of teardowns.splice(0).reverse()) await teardown()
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
