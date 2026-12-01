import type { Diagnostic } from '../../domain/validation'
import { matchesAnyBranchPattern, matchesBranchPattern } from './branch-patterns'
import type { BranchSettings } from './settings'

/**
 * 分支模型的規則（P0-14；23 §5.1，22 §3；D28、D83、D166、D189）。純函式；讀哪個分支上的設定由呼叫端決定（D166）：
 *
 * - 長期分支清單（`longLived`）以**專案預設分支**上的版本為準；
 * - merge 方向（`changeSetTargets`、`branchMerges`）以**目的分支**上的版本為準。來源分支或 merge 結果裡的設定不能放寬自己的方向。
 *
 * 分支合併的方向（23 §5.1〔推得：D83、D166〕）：來源和目的都要是長期分支、不是同一條，而且 `branchMerges` 裡有一條的 `from`
 * 符合來源、`to` 符合目的（樣式比對照 D189；多條規則重疊時任何一條符合就允許）。
 */

/** 分支合併的方向檢查沒通過的項目（每一項一個診斷碼；空的就是允許）。 */
export function branchMergeDirection(input: Readonly<{ source: string; target: string; longLived: readonly string[]; targetBranches: Pick<BranchSettings, 'branchMerges'> }>): readonly Diagnostic[] {
	const found: Diagnostic[] = []
	if (input.source === input.target)
		found.push({ code: 'branch_merge.same_branch', path: '/target', message: `A branch merge needs two different long-lived branches; ${input.source} cannot be merged into itself (23 §5.1).` })
	for (const [side, branch] of [['source', input.source], ['target', input.target]] as const) {
		if (!matchesAnyBranchPattern(input.longLived, branch))
			found.push({ code: 'branch_merge.not_long_lived', path: `/${side}`, message: `${branch} is not a long-lived branch in the Workspace settings on the project's default branch (${input.longLived.join(', ') || 'none'}; D83).` })
	}
	if (!input.targetBranches.branchMerges.some(rule => matchesBranchPattern(rule.from, input.source) && matchesBranchPattern(rule.to, input.target))) {
		const allowed = input.targetBranches.branchMerges.map(rule => `${rule.from} → ${rule.to}`).join(', ') || 'none'
		found.push({ code: 'branch_merge.direction', path: '/', message: `${input.source} → ${input.target} is not an allowed branch merge in the Workspace settings on ${input.target} (allowed: ${allowed}; D28, D83, D166).` })
	}
	return found
}
