import { createProjectWriteGate, type ProjectWriteGate } from './write-gate'

/**
 * 專案 clone 的 git 鎖（P0-11）：協調定期 fetch（`fetcher.ts`）和變更集的 git 操作（`change-sets.ts`）。以專案為單位的
 * 讀寫鎖，寫者優先，和寫入閘門同一種實作（程序內；伺服器是單一實例，D191、D194）。
 *
 * - **共用**：fetch、變更集的 commit、同步、worktree 的新增和移除、ref 的更新、備份的 push。它們改的是各自的 ref 和
 *   worktree，git 本身處理同時寫入物件和不同的 ref；自動 gc 已經關掉（`WRITE_CONFIG`、`fetchOrigin`），不會打包 ref。
 * - **獨占**：重新 clone（23 §6）。它把整個 clone 換掉，worktree 在 `.git/worktrees/` 的紀錄跟著消失，所以要等進行中的
 *   變更集操作結束，之後的操作看到的是新的 clone（由 `afterReclone` 重建 worktree）。
 *
 * 取得的順序固定是：變更集的鎖 → 寫入閘門 → git 鎖，不會互相等待。
 */
export type ProjectGitLock = ProjectWriteGate

export function createProjectGitLock(): ProjectGitLock {
	return createProjectWriteGate()
}
