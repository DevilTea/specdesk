import type { ProjectService } from '../../platform/projects/service'
import type { ProjectRepositoryStore } from '../../platform/repositories/store'
import { projectDataLayout } from './layout'
import type { ProjectLookup } from './lookup'

/**
 * 用平台資料庫實作 {@link ProjectLookup}（P0-06、P0-09）：
 *
 * - 不存在、已刪除或刪除進行中的專案找不到，所以刪除開始之後 runtime 不會再開啟它。
 * - 「設定中」的專案還沒有 clone（29 §8），沒有主要 worktree，找不到。
 * - 其他專案的主要 worktree 是資料目錄裡的 clone（`layout.clone`，G0 建立，`setup.ts`），Workspace 路徑是 G0
 *   指定的路徑（D70）。「未初始化」的專案 clone 裡還沒有 Workspace 資料夾，儲存引擎照樣開得起來（Workspace
 *   可以還沒建立）。
 */
export function createDatabaseProjectLookup(options: Readonly<{ projects: () => Promise<ProjectService>; repositories: () => Promise<ProjectRepositoryStore>; dataDirectory: string }>): ProjectLookup {
	return Object.freeze({
		async find(projectId: string) {
			const state = await (await options.projects()).projectState(projectId)
			if (!state || state.deleted || state.phase === 'setup') return undefined
			const repository = await (await options.repositories()).repository(projectId)
			if (!repository) return undefined
			return Object.freeze({ id: projectId, mainWorktree: Object.freeze({ root: projectDataLayout(options.dataDirectory, projectId).clone, workspacePath: repository.workspacePath }) })
		},
	})
}
