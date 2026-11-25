/**
 * 專案 runtime 查詢專案的窄介面。runtime 只需要知道專案的 ID，以及它的主要 worktree 和 Workspace 路徑；
 * 專案的其他資料（名稱、slug、成員、狀態）不經過 runtime。
 *
 * - 平台資料庫實作這個介面（`database-lookup.ts`）：不存在、已刪除或刪除進行中的專案找不到。
 * - 主要 worktree 是資料目錄裡的 clone（`projectDataLayout(...).clone`，P0-09 的 G0 建立），Workspace 路徑是
 *   G0 指定的路徑（D70）。
 * - 還沒有 clone 的專案（29 §8 的「設定中」）沒有主要 worktree：`find` 回傳 undefined。
 */
export type ProjectRuntimeRecord = Readonly<{
	/** 專案 ID，也是資料目錄裡的子目錄名稱（`layout.ts`）。 */
	id: string
	/** 專案的主要 worktree：worktree 根目錄和 Workspace 相對於它的路徑（`/` 分隔，D70）。 */
	mainWorktree: Readonly<{ root: string; workspacePath: string }>
}>

export interface ProjectLookup {
	/** 找不到（不存在、已刪除）時回傳 undefined。 */
	find(projectId: string): Promise<ProjectRuntimeRecord | undefined>
}

/** 沒有任何專案的查詢（沒有開平台資料庫的測試）。 */
export const NO_PROJECTS: ProjectLookup = Object.freeze({
	find: async () => undefined,
})
