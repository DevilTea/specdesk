import { diagnostics } from '../logging/diagnostics'
import { platformDatabaseReadiness } from '../platform/database/runtime'
import { countedRejection, type RefusalReply, type RejectionCountStore, type RejectionOperation } from '../platform/rejections/counts'
import { getRejectionCountStore } from './platform-projects'

/**
 * 寫入、merge 和分支合併被拒時記進計數表（D283、D462、D480；規則在 `src/platform/rejections/counts.ts`）。HTTP 的路由
 * （`runProjectRoute` 的 `countRejections`）和 MCP 的寫入工具（`src/mcp/server.ts`）共用：兩邊的錯誤 body 相同
 * （`project-error-body.ts`），所以同一種被拒不論從哪個介面來都記成同一個代碼。
 *
 * - **不卡住回應**：{@link countRefusal} 不等計數寫完就回來，被拒的回應照常送出；記不進去時只寫 log。PostgreSQL 上計數是另一條連線的
 *   小交易。SQLite 只有一條連線、`node:sqlite` 同步執行：計數的交易排在這條連線上，和其他寫入依序執行（`BEGIN IMMEDIATE`），
 *   commit 時佔用事件迴圈的時間是幾個小的 upsert；回應不等它，但之後的請求可能排在它後面。
 * - 伺服器的平台資料庫還沒有啟動時（沒有資料庫的測試）不記。
 * - 測試要讀計數之前先等 {@link settleRefusalCounts}。
 */
export type RejectionCountProject = Readonly<{ idOrSlug: string }>

const pending = new Set<Promise<void>>()

async function serverStore(): Promise<RejectionCountStore | undefined> {
	return platformDatabaseReadiness() === 'ready' ? getRejectionCountStore() : undefined
}

async function count(operation: RejectionOperation, project: RejectionCountProject, reply: RefusalReply, store: (() => Promise<RejectionCountStore>) | undefined): Promise<void> {
	const rejection = countedRejection(operation, reply)
	if (!rejection) return
	try {
		const counts = store ? await store() : await serverStore()
		if (counts) await counts.record(project.idOrSlug, rejection)
	}
	catch (error) {
		diagnostics.warn(`specdesk: could not count a refused ${operation} (${rejection.code}): ${error instanceof Error ? error.message : String(error)}`)
	}
}

/** 記下一次被拒；不等它寫完（見上面）。 */
export function countRefusal(operation: RejectionOperation, project: RejectionCountProject, reply: RefusalReply, store?: () => Promise<RejectionCountStore>): void {
	const running = count(operation, project, reply, store)
	pending.add(running)
	void running.finally(() => pending.delete(running))
}

/** 等目前還在寫的計數都寫完（測試用；計數的錯誤已經寫進 log，這裡不會丟出）。 */
export async function settleRefusalCounts(): Promise<void> {
	while (pending.size > 0) await Promise.all([...pending])
}
