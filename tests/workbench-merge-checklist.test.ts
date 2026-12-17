import { describe, expect, it } from 'vitest'
import { blockedBeforeMerge, mergeChecklist, type ChecklistInput } from '../app/utils/merge-checklist'
import { mergeStatus } from '../app/utils/merge-status'
import { approvalRoleChoices, defaultApprovalRoles } from '../app/utils/approval-roles'
import { foldUnchanged, lineDiff, stableJson, visibleSegments } from '../app/utils/line-diff'

// 驗收依據：22 §3 合併前的限制（第 0 階段生效的部分，`src/platform/change-sets/merge.ts` 的表格）和 stage-1 的方案 A：頁面知道的
// 項目先顯示，其他「merge 時檢查」，按過 merge 之後照伺服器的診斷填（沒有列出的就是通過）。D219：結果不明不擋再按一次 merge。
// D177：核准預設勾我擁有、能核准改到的分類的職責。

const ready: ChecklistInput = { kind: 'change-set', draft: false, conflictCount: 0, available: true, contentReset: false, mergeClaimCommit: null, approvalsSatisfied: true, blockingThreads: 0, impact: null }
const statusOf = (items: ReturnType<typeof mergeChecklist>, key: string) => items.find(item => item.key === key)?.status

describe('the pre-merge checklist (22 §3, option A)', () => {
	it('shows what the page knows up front and leaves the rest to the merge', () => {
		const items = mergeChecklist(ready)
		expect(items.filter(item => item.status === 'blocked')).toEqual([])
		for (const key of ['merge.direction', 'merge.not_long_lived', 'merge.outside_workspace', 'merge.empty', 'merge.invalid_result', 'merge.target_schema', 'merge.target_unreadable', 'merge.impact_confirmations', 'merge.impact_finalizers'])
			expect(statusOf(items, key), key).toBe('at_merge')
		expect(blockedBeforeMerge(items)).toBe(false)
	})

	it('blocks on each item the page can see', () => {
		for (const [change, key] of [
			[{ draft: true }, 'merge.draft'],
			[{ conflictCount: 2 }, 'merge.conflicts'],
			[{ approvalsSatisfied: false }, 'merge.approvals'],
			[{ mergeClaimCommit: 'abc123' }, 'merge.claimed'],
			// P1-27：屬於這個變更集、還開著的阻擋性留言串（22 §3「沒有開著的阻擋性留言串」、D126）。
			[{ blockingThreads: 1 }, 'merge.review_threads'],
			[{ available: false }, 'change_set.unavailable'],
			[{ projectRefusal: 'project.archived' }, 'project.state'],
		] as const) {
			const items = mergeChecklist({ ...ready, ...change })
			expect(statusOf(items, key), key).toBe('blocked')
			expect(blockedBeforeMerge(items), key).toBe(true)
		}
		expect(mergeChecklist({ ...ready, projectRefusal: 'project.archived' }).find(item => item.key === 'project.state')?.code).toBe('project.archived')
	})

	it('blocks only a merge change set whose content went back to the target version (D208, 23 §5.1)', () => {
		// 一般的變更集：人重寫或放棄，內容遺失只是提示，不在清單裡擋。
		expect(statusOf(mergeChecklist({ ...ready, contentReset: true }), 'merge.content_lost')).toBeUndefined()
		expect(blockedBeforeMerge(mergeChecklist({ ...ready, contentReset: true }))).toBe(false)
		const merge = { ...ready, kind: 'merge-change-set' as const }
		expect(statusOf(mergeChecklist(merge), 'merge.content_lost')).toBe('ok')
		expect(statusOf(mergeChecklist({ ...merge, contentReset: true }), 'merge.content_lost')).toBe('blocked')
		expect(blockedBeforeMerge(mergeChecklist({ ...merge, contentReset: true }))).toBe(true)
	})

	it('waits for the approvals instead of guessing', () => {
		const items = mergeChecklist({ ...ready, approvalsSatisfied: undefined })
		expect(statusOf(items, 'merge.approvals')).toBe('unknown')
		expect(blockedBeforeMerge(items)).toBe(false)
	})

	it('shows the impact confirmations the page read, and falls back to the merge when it could not read them (P1-27; 22 §3, 27 §3.1, D148, D149)', () => {
		for (const kind of ['change-set', 'merge-change-set'] as const) {
			// 還沒讀到：不猜。
			const loading = mergeChecklist({ ...ready, impact: undefined, kind })
			expect(statusOf(loading, 'merge.impact_confirmations'), kind).toBe('unknown')
			expect(statusOf(loading, 'merge.impact_finalizers'), kind).toBe('unknown')
			expect(blockedBeforeMerge(loading, false), kind).toBe(false)
			// 讀到了：頁面自己知道，擋住時 merge 按鈕停用。
			const clear = mergeChecklist({ ...ready, kind, impact: { confirmations: false, finalizers: false } })
			expect(statusOf(clear, 'merge.impact_confirmations'), kind).toBe('ok')
			expect(statusOf(clear, 'merge.impact_finalizers'), kind).toBe('ok')
			expect(blockedBeforeMerge(clear, true), kind).toBe(false)
			const waiting = mergeChecklist({ ...ready, kind, impact: { confirmations: true, finalizers: false } })
			expect(waiting.find(item => item.key === 'merge.impact_confirmations'), kind).toEqual({ key: 'merge.impact_confirmations', status: 'blocked', code: 'merge.impact_confirmations' })
			expect(statusOf(waiting, 'merge.impact_finalizers'), kind).toBe('ok')
			expect(blockedBeforeMerge(waiting, true), kind).toBe(true)
			const nobody = mergeChecklist({ ...ready, kind, impact: { confirmations: false, finalizers: true } })
			expect(statusOf(nobody, 'merge.impact_finalizers'), kind).toBe('blocked')
			expect(blockedBeforeMerge(nobody, true), kind).toBe(true)
			// 頁面讀到的比上一次 merge 回報的新：不被舊的結果蓋掉。
			expect(statusOf(mergeChecklist({ ...ready, kind, impact: { confirmations: false, finalizers: false }, serverRestrictions: ['merge.impact_confirmations'] }), 'merge.impact_confirmations'), kind).toBe('ok')
			// 讀不到：照上一次 merge 回報的，而且不因此停用 merge 按鈕（伺服器的結果可能已經過時）。
			const refused = mergeChecklist({ ...ready, kind, impact: null, serverRestrictions: ['merge.impact_finalizers'] })
			expect(statusOf(refused, 'merge.impact_finalizers'), kind).toBe('blocked')
			expect(blockedBeforeMerge(refused, false), kind).toBe(false)
		}
	})

	it('waits for the blocking threads instead of guessing, and shows a refused impact confirmation (P1-27; 22 §3, 27 §3.1)', () => {
		const unread: ChecklistInput = { kind: 'change-set', draft: false, conflictCount: 0, available: true, contentReset: false, mergeClaimCommit: null, approvalsSatisfied: true }
		const items = mergeChecklist(unread)
		expect(statusOf(items, 'merge.review_threads')).toBe('unknown')
		expect(blockedBeforeMerge(items)).toBe(false)
		expect(statusOf(mergeChecklist(ready), 'merge.review_threads')).toBe('ok')
		// 影響確認只有伺服器能判斷：merge 被拒絕之後照診斷顯示，合併變更集也一樣。
		for (const kind of ['change-set', 'merge-change-set'] as const) {
			const refused = mergeChecklist({ ...ready, kind, serverRestrictions: ['merge.impact_confirmations'] })
			expect(statusOf(refused, 'merge.impact_confirmations'), kind).toBe('blocked')
			expect(statusOf(refused, 'merge.impact_finalizers'), kind).toBe('ok')
		}
	})

	it('fills the server-only items from the diagnostics of a refused merge: listed ones failed, the rest passed', () => {
		const items = mergeChecklist({ ...ready, serverRestrictions: ['merge.direction', 'merge.conflicts'] })
		expect(statusOf(items, 'merge.direction')).toBe('blocked')
		expect(statusOf(items, 'merge.empty')).toBe('ok')
		// 頁面知道的項目照頁面重新讀到的資料，不被伺服器的結果蓋掉（409 之後才到的核准、解除，review 第二輪）。
		expect(statusOf(items, 'merge.conflicts')).toBe('ok')
		// 只有伺服器能判斷的項目沒通過，不會讓頁面停用 merge（再按一次可能已經修好）。
		expect(blockedBeforeMerge(mergeChecklist({ ...ready, serverRestrictions: ['merge.direction'] }))).toBe(false)
	})

	it('lists the merge change set checks for a merge change set (22 §3)', () => {
		const items = mergeChecklist({ ...ready, kind: 'merge-change-set' })
		expect(statusOf(items, 'merge.source_merged')).toBe('at_merge')
		expect(statusOf(items, 'merge.outside_conflict')).toBe('at_merge')
		expect(statusOf(items, 'merge.empty')).toBeUndefined()
	})
})

describe('the roles an approval is given as (D177)', () => {
	const roles = [
		{ id: 'ux', name: 'UX', permissions: ['ui.write', 'ui.approve'] },
		{ id: 'settings', name: '專案設定', permissions: ['config.write', 'config.approve', 'changeset.merge'] },
		{ id: 'admin', name: '專案管理', permissions: ['project.admin'] },
		{ id: 'qa', name: 'QA', permissions: ['test.approve'] },
	]

	it('ticks the roles I hold that approve a category the change set changes', () => {
		const choices = approvalRoleChoices(['ux', 'settings', 'admin'], roles, ['config'])
		expect(choices.map(choice => choice.id)).toEqual(['ux', 'settings', 'admin'])
		expect(defaultApprovalRoles(choices)).toEqual(['settings'])
		expect(defaultApprovalRoles(approvalRoleChoices(['ux', 'settings'], roles, ['ui', 'config']))).toEqual(['ux', 'settings'])
		// 我沒有的職責不列。
		expect(approvalRoleChoices(['ux'], roles, ['test']).map(choice => choice.id)).toEqual(['ux'])
		expect(defaultApprovalRoles(approvalRoleChoices(['ux'], roles, ['test']))).toEqual([])
	})

	it('does not tick roles that only approve what I wrote when authors cannot approve their own changes (D23, D178)', () => {
		const held = ['ux', 'settings']
		expect(defaultApprovalRoles(approvalRoleChoices(held, roles, ['ui', 'config'], { selfApproval: 'deny', authoredCategories: ['config'] }))).toEqual(['ux'])
		expect(defaultApprovalRoles(approvalRoleChoices(held, roles, ['ui', 'config'], { selfApproval: 'allow', authoredCategories: ['config'] }))).toEqual(['ux', 'settings'])
		// 從備份還原、不知道寫過哪些分類的作者（`*`）：當成寫過全部。
		expect(defaultApprovalRoles(approvalRoleChoices(held, roles, ['ui', 'config'], { selfApproval: 'deny', authoredCategories: ['*'] }))).toEqual([])
	})
})

describe('the Workspace content shown for review (D182)', () => {
	it('shows what the change set adds and removes, line by line, on keys in a stable order', () => {
		const before = stableJson({ schemaVersion: 1, approvals: { config: 1 } })
		const after = stableJson({ approvals: { config: 2 }, schemaVersion: 1 })
		const lines = lineDiff(before, after)!
		expect(lines.filter(line => line.kind === 'removed').map(line => line.text.trim())).toEqual(['"config": 1'])
		expect(lines.filter(line => line.kind === 'added').map(line => line.text.trim())).toEqual(['"config": 2'])
		expect(lineDiff('', 'a\nb')).toEqual([{ kind: 'added', text: 'a' }, { kind: 'added', text: 'b' }])
		expect(lineDiff('x'.repeat(3), 'y', 0)).toBeUndefined()
		// 兩邊相乘太大時不算（改成並排顯示）。
		expect(lineDiff('a\nb\nc', 'd\ne\nf', 2_000, 8)).toBeUndefined()
	})

	it('folds long unchanged runs of a node\'s content, keeping two lines around each change', () => {
		const before = Array.from({ length: 10 }, (_, index) => `line ${index}`).join('\n')
		const after = before.replace('line 5', 'line five')
		const folded = foldUnchanged(lineDiff(before, after)!, 2, n => `⋯ ${n}`)
		expect(folded.map(line => line.folded ? `fold ${line.folded}` : `${line.kind} ${line.text}`)).toEqual([
			'fold 3', 'same line 3', 'same line 4', 'removed line 5', 'added line five', 'same line 6', 'same line 7', 'fold 2',
		])
		// 只收起 1 行時照原樣留著；整段都沒變時是空的。
		expect(foldUnchanged(lineDiff('a\nb\nc\nd', 'a\nb\nc\nD')!, 2, n => `⋯ ${n}`).some(line => line.folded)).toBe(false)
		expect(foldUnchanged(lineDiff('a\nb\nc\nd\ne\nf', 'a\nb\nc\nd\ne\nF')!, 2, n => `⋯ ${n}`)[0]).toEqual({ kind: 'same', text: '⋯ 3', folded: 3 })
		expect(foldUnchanged(lineDiff('a', 'a')!, 2, n => `⋯ ${n}`)).toEqual([])
	})

	it('shows invisible format characters as visible markers', () => {
		expect(visibleSegments('ok\u202Eevil\u200B')).toEqual([{ text: 'ok', invisible: false }, { text: '<U+202E>', invisible: true }, { text: 'evil', invisible: false }, { text: '<U+200B>', invisible: true }])
		expect(visibleSegments('plain')).toEqual([{ text: 'plain', invisible: false }])
		// 不是 Cf、但顯示成空白的填充字元也標出來。
		expect(visibleSegments('a\u3164b\u2800').filter(segment => segment.invisible).map(segment => segment.text)).toEqual(['<U+3164>', '<U+2800>'])
	})
})

describe('the status sentence on the change set page (D449 (4))', () => {
	it('names the first unmet item in the order draft, impact, approvals, blocking threads, then the rest', () => {
		const all = mergeChecklist({ ...ready, draft: true, conflictCount: 1, approvalsSatisfied: false, blockingThreads: 2, impact: { confirmations: true, finalizers: false } })
		expect(mergeStatus(all)).toEqual({ kind: 'blocked', key: 'merge.draft', more: 4 })
		expect(mergeStatus(mergeChecklist({ ...ready, conflictCount: 1, approvalsSatisfied: false, blockingThreads: 2, impact: { confirmations: true, finalizers: false } }))).toEqual({ kind: 'blocked', key: 'merge.impact_confirmations', more: 3 })
		expect(mergeStatus(mergeChecklist({ ...ready, conflictCount: 1, approvalsSatisfied: false, blockingThreads: 2 }))).toEqual({ kind: 'blocked', key: 'merge.approvals', more: 2 })
		expect(mergeStatus(mergeChecklist({ ...ready, conflictCount: 1, blockingThreads: 2 }))).toEqual({ kind: 'blocked', key: 'merge.review_threads', more: 1 })
		// 其他項目照清單的順序。
		expect(mergeStatus(mergeChecklist({ ...ready, conflictCount: 1, mergeClaimCommit: 'c'.repeat(40) }))).toEqual({ kind: 'blocked', key: 'merge.conflicts', more: 1 })
		expect(mergeStatus(mergeChecklist({ ...ready, serverRestrictions: ['merge.empty'] }))).toEqual({ kind: 'blocked', key: 'merge.empty', more: 0 })
	})

	it('waits for what the page has not read, and says whether anything is left to the merge', () => {
		const unread = Object.fromEntries(Object.entries(ready).filter(([key]) => key !== 'approvalsSatisfied')) as ChecklistInput
		expect(mergeStatus(mergeChecklist(unread))).toEqual({ kind: 'loading' })
		expect(mergeStatus(mergeChecklist(ready))).toEqual({ kind: 'ready', atMerge: true })
		expect(mergeStatus(mergeChecklist({ ...ready, impact: { confirmations: false, finalizers: false }, serverRestrictions: [] }))).toEqual({ kind: 'ready', atMerge: false })
	})
})
