import { describe, expect, it } from 'vitest'
import { changeSetMainState, type ApprovalSummary } from '../app/utils/change-set-state'

// 驗收依據：變更集的狀態是開啟／已 merge／已放棄加上草稿旗標（23 §3 第 1 點、D132）；標成可以審查之後才能核准（D145）；之後寫入、
// 解衝突、改目標讓核准作廢，核准只對它帶的寫入序號和目標世代算數（D124、D182、23 §3 第 8 點）；核准規則滿足才能 merge（23 §5
// 第 1 點）。頁首的標籤在規則滿足時寫出來；只滿足一部分分類時 `satisfied` 是 false（D124：每個分類的條件全部滿足才算）。

const open = { state: 'open', draft: false, writeSequence: 3, targetGeneration: 0 } as const
const approvals = (satisfied: boolean, writeSequence = 3, targetGeneration = 0): ApprovalSummary => ({ satisfied, writeSequence, targetGeneration })

describe('the change set header state (23 §3, D124, D132, D182)', () => {
	it('says draft before the change set is marked ready, even when no approval is required', () => {
		expect(changeSetMainState({ ...open, draft: true })).toBe('draft')
		expect(changeSetMainState({ ...open, draft: true }, approvals(true))).toBe('draft')
	})

	it('says ready for approval until the approval rules are met', () => {
		expect(changeSetMainState(open, approvals(false))).toBe('ready')
		// 核准還沒讀到或讀不到：不猜。
		expect(changeSetMainState(open)).toBe('ready')
	})

	it('says the approval rules are met once the evaluation for the shown version is satisfied', () => {
		expect(changeSetMainState(open, approvals(true))).toBe('approvals-met')
	})

	it('goes back to ready for approval after a later write or a retarget (D124, D182)', () => {
		// 之後又寫入：伺服器刪掉核准，重新讀到的計算不滿足。
		expect(changeSetMainState({ ...open, writeSequence: 4 }, approvals(false, 4))).toBe('ready')
		// 讀到的計算還是舊的版本：不算。
		expect(changeSetMainState({ ...open, writeSequence: 4 }, approvals(true, 3))).toBe('ready')
		expect(changeSetMainState({ ...open, targetGeneration: 1 }, approvals(true, 3, 0))).toBe('ready')
	})

	it('says merged or abandoned whatever the approvals say', () => {
		for (const state of ['merged', 'abandoned'] as const) {
			expect(changeSetMainState({ ...open, state }, approvals(true))).toBe(state)
			expect(changeSetMainState({ ...open, state }, approvals(false))).toBe(state)
			expect(changeSetMainState({ ...open, state, draft: true })).toBe(state)
		}
	})
})
