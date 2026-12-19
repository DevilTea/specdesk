import type { GitSession } from '../git/isolated-git'
import { buildDerivedIndex, type DerivedIndex, type ValidationDiagnostic, type WorkspaceIndexConfig } from './index'
import { gitTreeSnapshot } from './snapshot'
import { diagnosticMatchKey, markPreExisting, validateDerivedIndex, vanishedNodes } from './validate'

/** merge 前驗證的結果（{@link validateMergeResult}）。 */
export type MergeValidation = Readonly<{
	/** merge 的結果全部的診斷（依等級），加上和目標分支比對資源檔的結果；擋 merge 的是 `error`（`validate.ts` 的 `blocksMerge`）。 */
	diagnostics: readonly ValidationDiagnostic[]
	/** 這個 merge 新造成的已知矛盾（{@link newKnownContradictions}）：還沒扣掉豁免涵蓋的。 */
	contradictions: readonly ValidationDiagnostic[]
	/** merge 的結果的衍生索引（判斷豁免的效力要用）。 */
	result: DerivedIndex
}>

/**
 * merge 前的驗證（P1-04；22 §3「merge 之後的結果通過全部驗證：schema、圖完整性……沒有目標不存在的引用（D110）」、「指向已軟刪除
 * 資源的引用只警告」）：從 Git 物件讀 merge 的結果（`result`）建衍生索引、驗證，再和目標分支（`base`）比對資源檔
 * （21 §4〔共識：D321〕〔推得：D58〕：D321 之後 Rule 是自己的資源檔，原本內嵌節點 ID 的檢查併進這一條）。變更集的 merge（結果是同步之後的 head，base 是目標分支目前的 commit）、合併變更集和分支合併
 * （結果是以資源為單位合併的 commit，base 是目的分支）都呼叫這裡。呼叫端持有 repo 的鎖（`gitLock.shared`）。
 *
 * 目標分支也照樣驗證，比出這個 merge 新造成的已知矛盾（21 §4「問題的分級」C 級〔共識：D472〕，22 §3）。成本是兩份 Workspace 的語意檔案各讀一次、
 * 各驗證一次（O(檔案數)，同一個 tree 的索引快取起來，Asset 的 digest 依 blob OID 快取）。
 */
export async function checkMergeResult(session: GitSession, cwd: string, input: MergeCheckInput): Promise<MergeValidation> {
	const result = await buildDerivedIndex(await gitTreeSnapshot(session, cwd, { commit: input.result, workspacePath: input.workspacePath }), input.config)
	const base = await buildDerivedIndex(await gitTreeSnapshot(session, cwd, { commit: input.base, workspacePath: input.workspacePath }), input.config)
	const found = await validateDerivedIndex(result)
	return { diagnostics: [...found, ...vanishedNodes(base, result)], contradictions: newKnownContradictions(found, await validateDerivedIndex(base)), result }
}

export type MergeCheckInput = Readonly<{ result: string; base: string; workspacePath: string; config: WorkspaceIndexConfig }>

/** {@link checkMergeResult} 的診斷部分（只看驗證結果的呼叫端和測試用）。 */
export async function validateMergeResult(session: GitSession, cwd: string, input: MergeCheckInput): Promise<readonly ValidationDiagnostic[]> {
	return (await checkMergeResult(session, cwd, input)).diagnostics
}

/**
 * 這個 merge 新造成的已知矛盾（21 §4「問題的分級」〔共識：D472〕，11 §7.4，22 §3）：merge 的結果有、目標分支 merge 前沒有的已知矛盾（`kind` 是
 * `knownContradiction`、帶節點的診斷）。比對照 D459（`markPreExisting`、`diagnosticMatchKey`：等級、診斷碼、檔案、位置、節點和目標，不比訊息；同一個鍵
 * base 上有幾筆就扣幾筆）。抽樣找到的反例（`sampling.found` 是 `sample`）只擋 G2，不在這裡；證明層找到的（`proof`）照樣算〔共識：D472〕。
 */
export function newKnownContradictions(result: readonly ValidationDiagnostic[], base: readonly ValidationDiagnostic[]): readonly ValidationDiagnostic[] {
	const counted = (item: ValidationDiagnostic) => item.kind === 'knownContradiction' && item.node !== undefined && item.sampling?.found !== 'sample'
	const candidates = result.filter(counted)
	const before = markPreExisting(candidates, base.filter(counted), diagnosticMatchKey)
	return candidates.filter((_, position) => !before[position])
}
