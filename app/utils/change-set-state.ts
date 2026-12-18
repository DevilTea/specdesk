import type { ApprovalEvaluation } from '../../src/platform/change-sets/approvals'
import type { ChangeSetView } from '../../src/server/projects/change-sets'

/**
 * 變更集頁首的主要狀態標籤（23 §3 第 1 點、D132；D449 (2) 標題列第 1 層的狀態標籤）。
 *
 * 變更集的狀態是開啟、已 merge、已放棄，加上草稿旗標（D132）；核准不是一種狀態。開啟中、不是草稿的變更集再看核准規則滿足了沒有
 * （23 §5 第 1 點、D124），用語照右欄「誰要核准」的「符合規則」：
 * - `merged`、`abandoned`：終點，不看核准；
 * - `draft`：還不能核准（D145），就算沒有分類需要核准也寫草稿；
 * - `approvals-met`：讀到的核准計算說規則滿足，而且算的是頁面顯示的寫入序號和目標世代（之後寫入、解衝突、改目標讓核准作廢，
 *   D124、D182）；
 * - `ready`：其他情況，包括只滿足一部分分類、核准還沒讀到或讀不到（呼叫端在讀取失敗時不傳上一次讀到的結果）。
 *
 * 不用「已核准」：RFC 的「已核准」指 merge 進長期分支（22 §2、11 §4）。這裡只是顯示，merge 時伺服器重新計算核准（D177）。
 */
export type ChangeSetMainState = 'merged' | 'abandoned' | 'draft' | 'ready' | 'approvals-met'

export type ApprovalSummary = Pick<ApprovalEvaluation, 'satisfied' | 'writeSequence' | 'targetGeneration'>

export function changeSetMainState(changeSet: Pick<ChangeSetView, 'state' | 'draft' | 'writeSequence' | 'targetGeneration'>, approvals?: ApprovalSummary): ChangeSetMainState {
	if (changeSet.state === 'merged') return 'merged'
	if (changeSet.state === 'abandoned') return 'abandoned'
	if (changeSet.draft) return 'draft'
	const current = approvals !== undefined && approvals.writeSequence === changeSet.writeSequence && approvals.targetGeneration === changeSet.targetGeneration
	return current && approvals.satisfied ? 'approvals-met' : 'ready'
}
