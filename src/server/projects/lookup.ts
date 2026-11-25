/**
 * 專案 runtime 查詢專案的窄介面。runtime 只需要知道專案的 ID，以及它的主要 worktree 和 Workspace 路徑；
 * 專案的其他資料（名稱、slug、成員、狀態）不經過 runtime。
 *
 * - P0-06 用平台資料庫的專案表格實作這個介面（`database-lookup.ts`）：不存在、已刪除或刪除進行中的專案找不到；
 *   `transitional.ts` 把 `specdesk dev --workspace` 選定的 Workspace 登記成一個專案，主要 worktree 沿用它推導的
 *   結果（P0-09 移除）。
 * - P0-09 起主要 worktree 是資料目錄裡的 clone（`projectDataLayout(...).clone`），Workspace 路徑是 G0 指定的
 *   路徑（D70）。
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

/** 沒有任何專案的查詢（伺服器沒有選定 Workspace 時）。 */
export const NO_PROJECTS: ProjectLookup = Object.freeze({
	find: async () => undefined,
})
