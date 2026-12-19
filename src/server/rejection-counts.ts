import { diagnostics } from '../logging/diagnostics'
import { platformDatabaseReadiness } from '../platform/database/runtime'
import { countedRejection, type RefusalReply, type RejectionCountStore, type RejectionOperation } from '../platform/rejections/counts'
import { getRejectionCountStore } from './platform-projects'

/**
 * 寫入和 merge 被拒時記進計數表（D283、D462；規則在 `src/platform/rejections/counts.ts`）。HTTP 的路由（`runProjectRoute` 的
 * `countRejections`）和 MCP 的寫入工具（`src/mcp/server.ts`）共用：兩邊的錯誤 body 相同（`project-error-body.ts`），所以同一種被拒
 * 不論從哪個介面來都記成同一個代碼。
 *
 * 計數是統計，不能影響回應：記不進去時只寫 log，被拒的回應照常送出。伺服器的平台資料庫還沒有啟動時（沒有資料庫的測試）不記。
 */
export type RejectionCountProject = Readonly<{ projectId: string }> | Readonly<{ slug: string }>

async function serverStore(): Promise<RejectionCountStore | undefined> {
	return platformDatabaseReadiness() === 'ready' ? getRejectionCountStore() : undefined
}

export async function countRefusal(operation: RejectionOperation, project: RejectionCountProject, reply: RefusalReply, store?: () => Promise<RejectionCountStore>): Promise<void> {
	const rejection = countedRejection(operation, reply)
	if (!rejection) return
	try {
		const counts = store ? await store() : await serverStore()
		if (!counts) return
		if ('projectId' in project) await counts.record(project.projectId, rejection)
		else await counts.recordForSlug(project.slug, rejection)
	}
	catch (error) {
		diagnostics.warn(`specdesk: could not count a refused ${operation} (${rejection.code}): ${error instanceof Error ? error.message : String(error)}`)
	}
}
