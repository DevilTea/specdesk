import type { ProjectService } from '../../platform/projects/service'
import type { ProjectLookup } from './lookup'
import type { TransitionalProject } from './transitional'

/**
 * 用平台資料庫的專案表格實作 {@link ProjectLookup}（P0-06）：
 *
 * - 不存在、已刪除或刪除進行中的專案找不到，所以刪除開始之後 runtime 不會再開啟它。
 * - 「設定中」的專案還沒有 clone（29 §8），沒有主要 worktree，找不到。
 * - 過渡期的單一 Workspace 專案（`transitional.ts`，P0-09 移除）登記在表格裡，主要 worktree 沿用 P0-08 從選定的
 *   Workspace 推導的結果。
 * - 其他專案的主要 worktree 是資料目錄裡的 clone，Workspace 路徑由 G0 指定（D70）；兩者都是 P0-09 加的，在那之前
 *   這裡找不到它們。
 */
export function createDatabaseProjectLookup(options: Readonly<{ projects: () => Promise<ProjectService>; transitional?: TransitionalProject }>): ProjectLookup {
	return Object.freeze({
		async find(projectId: string) {
			const state = await (await options.projects()).projectState(projectId)
			if (!state || state.deleted || state.phase === 'setup') return undefined
			if (options.transitional && projectId === options.transitional.projectId) return options.transitional.lookup.find(projectId)
			// P0-09：`projectDataLayout(dataDirectory, projectId).clone` 和 G0 指定的 Workspace 路徑。
			return undefined
		},
	})
}
