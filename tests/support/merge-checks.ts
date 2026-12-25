import type { ChangeSetStore } from '../../src/platform/change-sets/store'
import type { MergeContentChecks } from '../../src/server/projects/workspace-validation'

/**
 * 只測語意層的 harness 沒有 merge 服務：當成沒有豁免、merge 的其他內容檢查都通過，`mergeBlocked` 才會是 false（沒給時是 null）。真的檢查在
 * `platform-projects-merge-content-restrictions.test.ts`。
 */
export const noOtherRestrictions = (store: Pick<ChangeSetStore, 'get'>) => (): MergeContentChecks => ({
	waivedContradictions: async () => new Set(),
	contentRestrictions: async (projectId, changeSetId) => {
		const record = await store.get(projectId, changeSetId)
		return record && { record, listed: [] }
	},
})
