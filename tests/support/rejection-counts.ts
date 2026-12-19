import type { RejectionReport } from '../../src/platform/rejections/counts'
import { getRejectionCountStore } from '../../src/server/platform-projects'
import { settleRefusalCounts } from '../../src/server/rejection-counts'

/** 伺服器的計數表（D283、D480）：先等還在寫的計數寫完（被拒時不等計數就回應），再讀。 */
export async function settledRejectionReport(): Promise<RejectionReport> {
	await settleRefusalCounts()
	return (await getRejectionCountStore()).report()
}
