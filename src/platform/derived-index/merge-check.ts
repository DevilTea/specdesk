import type { GitSession } from '../git/isolated-git'
import { indexWorld } from '../semantic/index-contributors'
import { claimGate, claimsIn, type OpenClaim } from '../semantic/claim-plan'
import { claimStatus } from '../semantic/claim-runner'
import { buildDerivedIndex, type DerivedIndex, type ValidationDiagnostic, type WorkspaceIndexConfig } from './index'
import { gitTreeSnapshot } from './snapshot'
import { diagnosticMatchKey, diagnosticMatchKeyIn, markPreExisting, stablePathIn, validateWith, vanishedNodes } from './validate'

/** merge 前驗證的結果（{@link validateMergeResult}）。 */
export type MergeValidation = Readonly<{
	/** merge 的結果全部的診斷（依等級），加上和目標分支比對資源檔的結果；擋 merge 的是 `error`（`validate.ts` 的 `blocksMerge`）。 */
	diagnostics: readonly ValidationDiagnostic[]
	/** 這個 merge 新造成的已知矛盾（{@link newKnownContradictions}）：還沒扣掉豁免涵蓋的。 */
	contradictions: readonly ValidationDiagnostic[]
	/** merge 的結果的衍生索引（判斷豁免的效力要用）。 */
	result: DerivedIndex
	/** 這個 merge 影響到、現在還沒有結果的主張（D499）：不是空的時候不能 merge，{@link diagnostics} 和 {@link contradictions} 也不是全部。 */
	open: readonly OpenClaim[]
}>

/**
 * merge 前的驗證（P1-04；22 §3「merge 之後的結果通過全部驗證：schema、圖完整性……沒有目標不存在的引用（D110）」、「指向已軟刪除
 * 資源的引用只警告」）：從 Git 物件讀 merge 的結果（`result`）建衍生索引、驗證，再和目標分支（`base`）比對資源檔
 * （21 §4〔共識：D321〕〔推得：D58〕：D321 之後 Rule 是自己的資源檔，原本內嵌節點 ID 的檢查併進這一條）。變更集的 merge（結果是同步之後的 head，base 是目標分支目前的 commit）、合併變更集和分支合併
 * （結果是以資源為單位合併的 commit，base 是目的分支）都呼叫這裡。呼叫端持有 repo 的鎖（`gitLock.shared`），
 * 或用 {@link checkMergeCommits}，只在讀 Git 時持有。
 *
 * 目標分支也照樣驗證，比出這個 merge 新造成的已知矛盾（21 §4「問題的分級」C 級〔共識：D472〕，22 §3）。成本是兩份 Workspace 的語意檔案各讀一次、
 * 各驗證一次（O(檔案數)）；索引照 tree 快取，驗證結果依索引快取（`validationOf`，22 §3「結果由衍生索引快取」），Asset 的 digest 依 blob OID 快取。
 */
export async function checkMergeResult(session: GitSession, cwd: string, input: MergeCheckInput): Promise<MergeValidation> {
	return checkMergeIndexes(await readMergeIndexes(session, cwd, input))
}

/**
 * {@link checkMergeResult}，但只在讀 Git 時拿 git 鎖（`inGitLock` 在鎖裡開一個 session）；證明和抽樣可能要算很久，在鎖外算（D499）。變更集、合併變更集的 merge 和分支合併都用它。
 */
export async function checkMergeCommits(inGitLock: (read: (session: GitSession) => Promise<MergeIndexes>) => Promise<MergeIndexes>, cwd: string, input: MergeCheckInput): Promise<MergeValidation> {
	return checkMergeIndexes(await inGitLock(session => readMergeIndexes(session, cwd, input)))
}

/** merge 的結果和目標分支的衍生索引。 */
export type MergeIndexes = Readonly<{ result: DerivedIndex; base: DerivedIndex }>

/** {@link checkMergeResult} 讀 Git 的部分：呼叫端持有 repo 的鎖（`gitLock.shared`）。讀完之後索引不再碰 Git，可以放掉鎖再 {@link checkMergeIndexes}。 */
async function readMergeIndexes(session: GitSession, cwd: string, input: MergeCheckInput): Promise<MergeIndexes> {
	const read = async (commit: string) => buildDerivedIndex(await gitTreeSnapshot(session, cwd, { commit, workspacePath: input.workspacePath }), input.config)
	return { result: await read(input.result), base: await read(input.base) }
}

/**
 * {@link checkMergeResult} 驗證和比對的部分：不讀 Git，也不等主張（D499）。算的是讀進來的那兩個 commit，中途目標分支前進或變更集又寫入都不影響結果；merge 只推同一個 commit。
 *
 * **影響到的主張**：讀到的內容（鍵，`claim-slice.ts`）和目標分支上任何一個主張都不同的。兩邊鍵相同的主張結果一定相同，不會是新造成的，所以有沒有結果都不影響這個 merge：
 * 目標分支上每次都算不出來的主張不擋不相干的 merge。影響到的主張沒有結果時記在 `open`。
 *
 * **目標分支那一邊**只在比「新造成的」時要：影響到的主張找到矛盾，而目標分支上同一個位置的主張還沒有結果時，不知道是不是本來就有，也記在 `open`；它算過、沒有結果時當成目標分支上沒有
 * 這個矛盾，照新造成的擋。所以把算不出來的主張改好的變更集能 merge，改了之後還是矛盾的不會放過。
 */
export async function checkMergeIndexes({ result, base }: MergeIndexes): Promise<MergeValidation> {
	const gate = claimGate('now')
	const found = await validateWith(result, gate)
	const baseGate = claimGate('now')
	const before = await validateWith(base, baseGate)
	const baseWorld = indexWorld(base)
	const unchanged = gate.open.length === 0 ? new Set<string>() : new Set(claimsIn(baseWorld).flatMap(item => claimStatus(baseWorld, item.subject)?.key ?? []))
	const open = gate.open.filter(item => !unchanged.has(item.key))
	const fresh = newKnownContradictions(found, before, { result, base })
	const [resultPath, basePath] = [stablePathIn(result), stablePathIn(base)]
	const waiting = new Map(baseGate.open.filter(item => item.status.state !== 'unavailable').map(item => [placeOf(item, basePath), item]))
	const unknown = fresh.flatMap(item => item.sampling && waiting.has(placeOf(item, resultPath)) ? [waiting.get(placeOf(item, resultPath))!] : [])
	return {
		diagnostics: [...found, ...vanishedNodes(base, result)],
		contradictions: unknown.length === 0 ? fresh : fresh.filter(item => !(item.sampling && waiting.has(placeOf(item, resultPath)))),
		result,
		open: [...open, ...new Set(unknown)],
	}
}

export type MergeCheckInput = Readonly<{ result: string; base: string; workspacePath: string; config: WorkspaceIndexConfig }>

/** {@link checkMergeResult} 的診斷部分（只看驗證結果的呼叫端和測試用）。 */
export async function validateMergeResult(session: GitSession, cwd: string, input: MergeCheckInput): Promise<readonly ValidationDiagnostic[]> {
	return (await checkMergeResult(session, cwd, input)).diagnostics
}

/**
 * 這個 merge 新造成的已知矛盾（21 §4「問題的分級」〔共識：D472〕，11 §7.4，22 §3）：merge 的結果有、目標分支 merge 前沒有的已知矛盾（`kind` 是
 * `knownContradiction`、帶節點的診斷）。比對照 D459（`markPreExisting`、`diagnosticMatchKey`：等級、診斷碼、檔案、位置、節點和目標，不比訊息；同一個鍵
 * base 上有幾筆就扣幾筆；D482 記下的推得）；給了兩邊的索引時，例子表的列索引換成列 ID 再比（`diagnosticMatchKeyIn`，D483 (2)）。不算的有：
 * - 抽樣找到的反例（`sampling.found` 是 `sample`）只擋 G2；證明層找到的（`proof`）照樣算〔共識：D472〕。
 * - 任一邊有預算用完而沒查完的例子表（那個節點上帶 `example.budgetExhausted` 的 `example.evaluation_incomplete`）：那張表上的矛盾（位置在
 *   `/examples` 底下）只擋 G2，理由同抽樣的反例，比不出是不是這次造成的（D483 (3)）。同一個診斷碼的其他來源（`maxListItems`、編譯和求值的上限、
 *   決策表沒查完）是每一列決定性的上限，兩邊算出來相同，不排除。
 * - 任一邊在同一個節點、同一個位置、同一個目標有抽樣預算用完而沒有檢查的結論衝突的比對（`sampling.budgetExhausted`，`operation-conclusions.ts`）：那個
 *   位置上的矛盾只擋 G2，理由同上（D483 (3) 比照，建模擴充第 7 步）。給了兩邊的索引時位置照 `stablePathIn` 比（結果 ID、錨點的 digest）。
 */
export function newKnownContradictions(result: readonly ValidationDiagnostic[], base: readonly ValidationDiagnostic[], indexes?: Readonly<{ result: DerivedIndex; base: DerivedIndex }>): readonly ValidationDiagnostic[] {
	const unchecked = new Set([...result, ...base].flatMap(item => item.code === EXAMPLE_EVALUATION_INCOMPLETE && item.example?.budgetExhausted === true && item.node !== undefined ? [item.node] : []))
	const onUncheckedTable = (item: ValidationDiagnostic) => unchecked.has(item.node!) && (item.path === '/examples' || item.path.startsWith('/examples/'))
	const resultPath = indexes ? stablePathIn(indexes.result) : (_node: string, path: string) => path
	const basePath = indexes ? stablePathIn(indexes.base) : (_node: string, path: string) => path
	const exhausted = new Set([...result.flatMap(item => item.sampling?.budgetExhausted === true && item.node !== undefined ? [placeOf(item, resultPath)] : []), ...base.flatMap(item => item.sampling?.budgetExhausted === true && item.node !== undefined ? [placeOf(item, basePath)] : [])])
	const counted = (item: ValidationDiagnostic) => item.kind === 'knownContradiction' && item.node !== undefined && item.sampling?.found !== 'sample'
	const candidates = result.filter(item => counted(item) && !onUncheckedTable(item) && !exhausted.has(placeOf(item, resultPath)))
	const before = indexes
		? markPreExisting(candidates, base.filter(counted), diagnosticMatchKeyIn(indexes.result), diagnosticMatchKeyIn(indexes.base))
		: markPreExisting(candidates, base.filter(counted), diagnosticMatchKey)
	return candidates.filter((_, position) => !before[position])
}

/** 一筆診斷或一個主張的位置，兩份索引之間比得起來的寫法。 */
function placeOf(item: Readonly<{ node?: string; path: string; target?: string }>, stable: (node: string, path: string) => string): string {
	return `${item.node}\u0000${stable(item.node!, item.path)}\u0000${item.target ?? ''}`
}

/** 例子表的檢查沒有完成（`examples-check.ts`，11 §7.4）；預算用完的那一種另外帶 `example.budgetExhausted`。 */
const EXAMPLE_EVALUATION_INCOMPLETE = 'example.evaluation_incomplete'
