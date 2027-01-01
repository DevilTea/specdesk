import type { GitSession } from '../git/isolated-git'
import { claimGate, claimMark, type ClaimGate, type OpenClaim } from '../semantic/claim-plan'
import { buildDerivedIndex, type DerivedIndex, type ValidationDiagnostic, type WorkspaceIndexConfig } from './index'
import { gitTreeSnapshot } from './snapshot'
import { replayedOn } from './new-contradictions'
import { coveredRanges, diagnosticMatchKey, diagnosticMatchKeyIn, indexClaimMarks, markPreExisting, stablePathIn, validateWith, vanishedNodes } from './validate'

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
 * 各驗證一次（O(檔案數)）；索引照 tree 快取，不是主張的檢查依索引快取，主張照讀到的內容快取（`validateWith`，22 §3「結果由衍生索引快取」），Asset 的 digest 依 blob OID 快取。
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
 * **影響到的主張**：目標分支上沒有這個主張，或它讀到的內容不同（`claimMark`）。兩邊都有、讀到的內容也相同的結果一定相同，不會是新造成的，所以有沒有結果都不影響這個 merge：
 * 目標分支上每次都算不出來的主張不擋不相干的 merge。只有內容和別的主張相同的（例如複製一條 Rule）照樣是新的。影響到的主張沒有結果時記在 `open`。
 *
 * **目標分支那一邊**只在比「新造成的」時要。目標分支的同一個位置上沒有的矛盾，先把反例拿到目標分支重放（`new-contradictions.ts`，D505）：那裡也不成立就是本來就有的。重放不出來、而目標分支自己
 * 對同一個主張也沒有查完（檢查沒有完成）時分不出來，不算新造成的，只擋 G2（D483 (3)）。重放還沒算完、或算過沒有結果時記在 `open`；
 * 目標分支上那個主張自己也算過沒有結果時不等重放，照下面的當成新造成的。重放之後那裡成立，而目標分支上同一個位置的主張還沒有結果時，它可能有別的反例，也記在 `open`；它算過、沒有結果時當成目標分支上沒有這個矛盾，照新造成的擋。所以把算不出來的主張
 * 改好的變更集能 merge，改了之後還是矛盾的不會放過。
 */
export async function checkMergeIndexes({ result, base }: MergeIndexes): Promise<MergeValidation> {
	return compareForMerge(await checkedNow(result), await checkedNow(base))
}

/** 一份索引用現在有的結果驗證過的樣子（`validateWith`，閘門是 `now`）；`gate` 記著它的主張哪些有結果，不含重放的。 */
export type CheckedIndex = Readonly<{ index: DerivedIndex; diagnostics: readonly ValidationDiagnostic[]; gate: ClaimGate }>

export async function checkedNow(index: DerivedIndex): Promise<CheckedIndex> {
	const gate = claimGate('now')
	return { index, diagnostics: await validateWith(index, gate), gate }
}

/** {@link checkMergeIndexes} 比對的部分。`validate_change_set` 的 `mergeBlocked` 用同一份：兩邊各驗證一次的結果還要拿去標 `preExisting`，所以分開（`workspace-validation.ts`）。 */
export async function compareForMerge({ index: result, diagnostics: found, gate }: CheckedIndex, { index: base, diagnostics: before, gate: baseGate }: CheckedIndex): Promise<MergeValidation> {
	const unchanged = gate.open.length === 0 ? new Set<string>() : await indexClaimMarks(base)
	const open = gate.open.filter(item => !unchanged.has(claimMark(item)))
	const fresh = newKnownContradictions(found, before, { result, base })
	const replays = claimGate('now')
	const origins = await replayedOn(base, result, fresh, replays)
	const [resultPath, basePath] = [stablePathIn(result), stablePathIn(base)]
	const waiting = new Map(baseGate.open.filter(item => item.status.state !== 'unavailable').map(item => [placeOf(item, basePath), item]))
	// 已經算完、只是分不出反例走不走得到的（D525），那裡確定不是已知矛盾，不算沒查完（D527）。
	const incomplete = before.filter(item => item.kind === 'checkIncomplete' && item.sampling && !item.sampling.settled && item.node !== undefined)
	const unsettled = (item: ValidationDiagnostic) => incomplete.some(other => sameClaim(item, other) && placeOf(other, basePath) === placeOf(item, resultPath))
	const dead = new Set(baseGate.open.filter(item => item.status.state === 'unavailable').map(item => placeOf(item, basePath)))
	const deadToo = (item: ValidationDiagnostic) => dead.has(placeOf(item, resultPath))
	const caused = fresh.filter((item, position) => {
		const origin = origins[position]
		return origin === 'new' || (origin === 'unknown' && !unsettled(item)) || (origin === 'unavailable' && deadToo(item))
	})
	// 重放沒有結果時也要目標分支自己的主張：它也算不出來，才知道不用再等重放。
	const stuck = fresh.filter((_, position) => origins[position] === 'unavailable')
	const awaited = new Set(fresh.flatMap((item, position) => origins[position] === 'pending' || (origins[position] === 'unavailable' && !deadToo(item)) ? [placeOf(item, resultPath)] : []))
	const waitingFor = (item: ValidationDiagnostic) => item.sampling ? waiting.get(placeOf(item, resultPath)) : undefined
	// 既有的診斷說過、所以沒有列出來的走得到的不合型別（17 §9.2〔共識：D594〕）：說過的那幾筆都不是新造成的，走得到卻是時，另外列出來擋。
	const told = new Set(fresh.filter(item => caused.includes(item) || awaited.has(placeOf(item, resultPath))))
	const quiet = coveredRanges(found).filter(({ by }) => !by.some(item => told.has(item))).map(({ item }) => item)
	const known = markPreExisting(quiet, [...before, ...coveredRanges(before).map(({ item }) => item)], diagnosticMatchKeyIn(result), diagnosticMatchKeyIn(base))
	const unmatched = quiet.filter((_, position) => !known[position])
	const ranges = claimGate('now')
	const quietOrigins = await replayedOn(base, result, unmatched, ranges)
	const reached = unmatched.filter((_, position) => quietOrigins[position] === 'new')
	const reachedLater = new Set(unmatched.filter((_, position) => quietOrigins[position] === 'pending').map(item => placeOf(item, resultPath)))
	return {
		diagnostics: [...found, ...reached, ...vanishedNodes(base, result)],
		contradictions: [...caused.filter(item => !waitingFor(item)), ...reached],
		result,
		open: [...open, ...replays.open.filter(item => awaited.has(placeOf(item, resultPath))), ...ranges.open.filter(item => reachedLater.has(placeOf(item, resultPath))), ...new Set([...caused, ...stuck].flatMap(item => waitingFor(item) ?? []))],
	}
}

export type MergeCheckInput = Readonly<{ result: string; base: string; workspacePath: string; config: WorkspaceIndexConfig }>

/** {@link checkMergeResult} 的診斷部分（只看驗證結果的呼叫端和測試用）。 */
export async function validateMergeResult(session: GitSession, cwd: string, input: MergeCheckInput): Promise<readonly ValidationDiagnostic[]> {
	return (await checkMergeResult(session, cwd, input)).diagnostics
}

/**
 * 目標分支的同一個位置上沒有的已知矛盾（21 §4「問題的分級」〔共識：D472〕，11 §7.4，22 §3）；主張找到的反例還要重放（{@link checkMergeIndexes}）才知道是不是這個 merge 新造成的（`kind` 是
 * `knownContradiction`、帶節點的診斷）。比對照 D459（`markPreExisting`、`diagnosticMatchKey`：等級、診斷碼、檔案、位置、節點和目標，不比訊息；同一個鍵
 * base 上有幾筆就扣幾筆；D482 記下的推得）；給了兩邊的索引時，例子表的列索引換成列 ID 再比（`diagnosticMatchKeyIn`，D483 (2)）。不算的有：
 * - 任一邊有預算用完而沒查完的例子表（那個節點上帶 `example.budgetExhausted` 的 `example.evaluation_incomplete`）：那張表上的矛盾（位置在
 *   `/examples` 底下）只擋 G2，例子表的矛盾沒有反例可以重放，比不出是不是這次造成的（D483 (3)）。同一個診斷碼的其他來源（`maxListItems`、編譯和求值的上限、
 *   決策表沒查完）是每一列決定性的上限，兩邊算出來相同，不排除。
 * 證明和抽樣找到的反例都算〔共識：D505〕；目標分支那一邊沒有查完的位置也算，由重放分新舊。
 */
export function newKnownContradictions(result: readonly ValidationDiagnostic[], base: readonly ValidationDiagnostic[], indexes?: Readonly<{ result: DerivedIndex; base: DerivedIndex }>): readonly ValidationDiagnostic[] {
	const unchecked = new Set([...result, ...base].flatMap(item => item.code === EXAMPLE_EVALUATION_INCOMPLETE && item.example?.budgetExhausted === true && item.node !== undefined ? [item.node] : []))
	const onUncheckedTable = (item: ValidationDiagnostic) => unchecked.has(item.node!) && (item.path === '/examples' || item.path.startsWith('/examples/'))
	const counted = (item: ValidationDiagnostic) => item.kind === 'knownContradiction' && item.node !== undefined
	const candidates = result.filter(item => counted(item) && !onUncheckedTable(item))
	const before = indexes
		? markPreExisting(candidates, base.filter(counted), diagnosticMatchKeyIn(indexes.result), diagnosticMatchKeyIn(indexes.base))
		: markPreExisting(candidates, base.filter(counted), diagnosticMatchKey)
	return candidates.filter((_, position) => !before[position])
}

/**
 * 另一邊的「檢查沒有完成」（同一個位置）說的是不是這筆矛盾的主張：公式的範圍和求不求得出值在同一個位置，分開算。超過主張數量的上限時全部都沒有查；範圍沒有查完時只報範圍，
 * 所以求值時才發現的超出範圍（`defined`）看到哪一種都算。
 */
export function sameClaim(item: ValidationDiagnostic, incomplete: ValidationDiagnostic): boolean {
	const [claim, other] = [item.sampling?.claim, incomplete.sampling]
	return other?.budgetExhausted === true || claim === 'defined' || other?.claim === claim
}

/** 一筆診斷或一個主張的位置，兩份索引之間比得起來的寫法。 */
function placeOf(item: Readonly<{ node?: string; path: string; target?: string }>, stable: (node: string, path: string) => string): string {
	return `${item.node}\u0000${stable(item.node!, item.path)}\u0000${item.target ?? ''}`
}

/** 例子表的檢查沒有完成（`examples-check.ts`，11 §7.4）；預算用完的那一種另外帶 `example.budgetExhausted`。 */
const EXAMPLE_EVALUATION_INCOMPLETE = 'example.evaluation_incomplete'
