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
 * 取得的順序固定是（左邊的可以持有著等右邊的，反過來不行）：
 *
 * 變更集的鎖 → 目標分支的 merge 佇列 → 歸檔的物件（`review-archive.ts`）→ 專案的 fetch 佇列（`fetcher.ts`）→ 寫入閘門 → git 鎖 →
 * 儲存引擎的鎖。備份的佇列（`change-sets.ts`）在變更集的鎖裡面、寫入閘門外面。
 *
 * fetch 佇列裡的工作（包括 `onFetched`）因此不能等變更集的鎖，只能試（`tryWithChangeSetLock`）：merge 拿著變更集的鎖在等 fetch。
 * 要等變更集的鎖的放在 fetch 佇列外面（`afterFetched`）。目標分支的佇列裡只有一個例外會拿變更集的鎖：分支合併新開的合併變更集，
 * ID 是剛產生的，沒有別人拿得到。
 */
export type ProjectGitLock = ProjectWriteGate

export function createProjectGitLock(options: Readonly<{ waitMs?: number }> = {}): ProjectGitLock {
	return createProjectWriteGate({ what: 'the git lock of project', ...options })
}
