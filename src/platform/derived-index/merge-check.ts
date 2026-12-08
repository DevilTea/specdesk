import type { GitSession } from '../git/isolated-git'
import { buildDerivedIndex, type ValidationDiagnostic, type WorkspaceIndexConfig } from './index'
import { gitTreeSnapshot } from './snapshot'
import { validateDerivedIndex, vanishedNodes } from './validate'

/**
 * merge 前的驗證（P1-04；22 §3「merge 之後的結果通過全部驗證：schema、圖完整性……沒有目標不存在的引用（D110）」、「指向已軟刪除
 * 資源的引用只警告」）：從 Git 物件讀 merge 的結果（`result`）建衍生索引、驗證，再和目標分支（`base`）比對資源檔
 * （21 §4〔共識：D321〕〔推得：D58〕：D321 之後 Rule 是自己的資源檔，原本內嵌節點 ID 的檢查併進這一條）。變更集的 merge（結果是同步之後的 head，base 是目標分支目前的 commit）、合併變更集和分支合併
 * （結果是以資源為單位合併的 commit，base 是目的分支）都呼叫這裡。呼叫端持有 repo 的鎖（`gitLock.shared`）。
 *
 * 回傳全部的診斷（依等級）；擋 merge 的是 `error`（`validate.ts` 的 `blocksMerge`）。成本是兩份 Workspace 的語意檔案各讀一次
 * （O(檔案數)，同一個 tree 的索引快取起來，Asset 的 digest 依 blob OID 快取）。
 */
export async function validateMergeResult(session: GitSession, cwd: string, input: Readonly<{ result: string; base: string; workspacePath: string; config: WorkspaceIndexConfig }>): Promise<readonly ValidationDiagnostic[]> {
	const result = await buildDerivedIndex(await gitTreeSnapshot(session, cwd, { commit: input.result, workspacePath: input.workspacePath }), input.config)
	const base = await buildDerivedIndex(await gitTreeSnapshot(session, cwd, { commit: input.base, workspacePath: input.workspacePath }), input.config)
	return [...await validateDerivedIndex(result), ...vanishedNodes(base, result)]
}
