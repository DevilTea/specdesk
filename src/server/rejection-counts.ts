import { diagnostics } from '../logging/diagnostics'
import { platformDatabaseReadiness } from '../platform/database/runtime'
import { countedRejection, type CountedRejection, type RefusalReply, type RejectionCountStore, type RejectionOperation } from '../platform/rejections/counts'
import { getRejectionCountStore } from './platform-projects'

/**
 * 寫入、merge 和分支合併被拒時記進計數表（D283、D462、D480；規則在 `src/platform/rejections/counts.ts`）。HTTP 的路由
 * （`runProjectRoute` 的 `countRejections`）和 MCP 的寫入工具（`src/mcp/server.ts`）共用：兩邊的錯誤 body 相同
 * （`project-error-body.ts`），所以同一種被拒不論從哪個介面來都記成同一個代碼。
 *
 * - **不卡住回應**：{@link countRefusal} 不等計數寫完就回來，被拒的回應照常送出；記不進去時只寫 log。
 * - **一次只跑一個計數交易**：計數排成一條佇列依序執行，所以一陣被拒不會佔滿 PostgreSQL 的連線池（最多佔一條連線）。SQLite 只有
 *   一條連線、`node:sqlite` 同步執行：計數的交易和其他寫入依序執行（`BEGIN IMMEDIATE`），commit 時佔用事件迴圈的時間是幾個小的
 *   upsert；回應不等它，但之後的請求可能排在它後面。
 * - 伺服器的平台資料庫還沒有啟動時（沒有資料庫的測試）不記。
 * - 關閉伺服器時，關資料庫之前先等佇列寫完（{@link settleRefusalCounts}，有逾時；`server/plugins/03-database.ts`）。測試要讀計數之前
 *   也先等它。
 */
export type RejectionCountProject = Readonly<{ idOrSlug: string }>

/** 佇列的尾端：下一個計數排在它後面。`count` 不會丟出錯誤，所以佇列不會斷。 */
let tail: Promise<void> = Promise.resolve()
let queued = 0

async function serverStore(): Promise<RejectionCountStore | undefined> {
	return platformDatabaseReadiness() === 'ready' ? getRejectionCountStore() : undefined
}

async function count(operation: RejectionOperation, project: RejectionCountProject, rejection: CountedRejection, store: (() => Promise<RejectionCountStore>) | undefined): Promise<void> {
	try {
		const counts = store ? await store() : await serverStore()
		if (counts) await counts.record(project.idOrSlug, rejection)
	}
	catch (error) {
		diagnostics.warn(`specdesk: could not count a refused ${operation} (${rejection.code}): ${error instanceof Error ? error.message : String(error)}`)
	}
}

/** 記下一次被拒：要算的話排進佇列，不等它寫完（見上面）。 */
export function countRefusal(operation: RejectionOperation, project: RejectionCountProject, reply: RefusalReply, store?: () => Promise<RejectionCountStore>): void {
	const rejection = countedRejection(operation, reply)
	if (!rejection) return
	queued += 1
	tail = tail.then(() => count(operation, project, rejection, store)).finally(() => { queued -= 1 })
}

/**
 * 等佇列裡的計數都寫完（計數的錯誤已經寫進 log，這裡不會丟出）。給了 `timeoutMs` 時最多等那麼久：寫完回傳 true，逾時回傳 false
 * （還沒寫的計數就不等了）。
 */
export async function settleRefusalCounts(timeoutMs?: number): Promise<boolean> {
	const drained = (async () => {
		while (queued > 0) await tail
		return true
	})()
	if (timeoutMs === undefined) return drained
	let timer: NodeJS.Timeout | undefined
	const timedOut = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs) })
	try {
		return await Promise.race([drained, timedOut])
	}
	finally {
		clearTimeout(timer)
	}
}

/** 關閉伺服器時等計數寫完的上限：之後就關資料庫，還沒寫的計數留 log。 */
export const REFUSAL_COUNT_SHUTDOWN_TIMEOUT_MS = 5_000

/** 關閉伺服器的工作（`server/plugins/03-database.ts` 在關資料庫之前執行）：等佇列寫完，逾時就寫 log 放棄。 */
export async function settleRefusalCountsForShutdown(timeoutMs = REFUSAL_COUNT_SHUTDOWN_TIMEOUT_MS): Promise<void> {
	if (!await settleRefusalCounts(timeoutMs)) diagnostics.warn(`specdesk: ${queued} refused write or merge count(s) were still being written after ${timeoutMs} ms at shutdown; they are dropped.`)
}
