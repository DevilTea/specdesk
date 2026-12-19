import { ApprovalStore } from '../platform/change-sets/approvals'
import { BranchMergeStore } from '../platform/change-sets/branch-merges'
import { ChangeSetStore } from '../platform/change-sets/store'
import { getPlatformConfig } from '../platform/config'
import type { PlatformDatabase } from '../platform/database/connection'
import { getPlatformDatabase } from '../platform/database/runtime'
import { ProjectService } from '../platform/projects/service'
import { ProjectRepositoryStore } from '../platform/repositories/store'
import { RejectionCountStore } from '../platform/rejections/counts'
import { InboxStore } from '../platform/reviews/mentions'
import { ReviewThreadStore } from '../platform/reviews/store'
import { LastValidSettingsStore } from '../platform/workspace/last-valid-settings'

/**
 * 伺服器程序共用的專案服務（P0-06）、G0 的資料（P0-09）、變更集的資料（P0-11）和核准的資料（P0-12）：用平台設定的政策、
 * `SPECDESK_SECRET_KEY` 的 Git 認證子金鑰和平台資料庫建立。資料庫還在 migration 時會等它完成（`getPlatformDatabase`）。
 * 同一個資料庫連線共用同一份；測試關掉再重新開啟資料庫時，會換成新連線的那一份（它們沒有自己的狀態，只有變更的監聽者）。
 */
let cached: Readonly<{ database: PlatformDatabase; service: ProjectService; repositories: ProjectRepositoryStore; changeSets: ChangeSetStore; approvals: ApprovalStore; branchMerges: BranchMergeStore; lastValidSettings: LastValidSettingsStore; reviews: ReviewThreadStore; inbox: InboxStore; rejections: RejectionCountStore }> | undefined

async function current() {
	const database = await getPlatformDatabase()
	if (cached?.database !== database) {
		const config = getPlatformConfig()
		cached = {
			database,
			service: new ProjectService({ db: database.db, policy: config.policy }),
			repositories: new ProjectRepositoryStore({ db: database.db, cipher: config.secretKey.gitCredentials }),
			changeSets: new ChangeSetStore({ db: database.db }),
			approvals: new ApprovalStore({ db: database.db }),
			branchMerges: new BranchMergeStore({ db: database.db }),
			lastValidSettings: new LastValidSettingsStore({ db: database.db }),
			reviews: new ReviewThreadStore({ db: database.db }),
			inbox: new InboxStore({ db: database.db }),
			rejections: new RejectionCountStore({ db: database.db }),
		}
	}
	return cached
}

export async function getProjectService(): Promise<ProjectService> {
	return (await current()).service
}

export async function getProjectRepositoryStore(): Promise<ProjectRepositoryStore> {
	return (await current()).repositories
}

export async function getChangeSetStore(): Promise<ChangeSetStore> {
	return (await current()).changeSets
}

export async function getApprovalStore(): Promise<ApprovalStore> {
	return (await current()).approvals
}

/** 分支合併的紀錄（P0-14）。 */
export async function getBranchMergeStore(): Promise<BranchMergeStore> {
	return (await current()).branchMerges
}

/** 每個分支最後一份有效的 Workspace 設定（D225）。 */
export async function getLastValidSettingsStore(): Promise<LastValidSettingsStore> {
	return (await current()).lastValidSettings
}

/** 進行中的 Review 留言串（P1-10）。 */
export async function getReviewThreadStore(): Promise<ReviewThreadStore> {
	return (await current()).reviews
}

/** 收件匣（P1-12）。 */
export async function getInboxStore(): Promise<InboxStore> {
	return (await current()).inbox
}

/** 寫入和 merge 被拒的計數表（D283、D462）。 */
export async function getRejectionCountStore(): Promise<RejectionCountStore> {
	return (await current()).rejections
}

/** 測試用：丟掉共用的實例（換了平台設定之後）。 */
export function resetProjectService(): void {
	cached = undefined
}
