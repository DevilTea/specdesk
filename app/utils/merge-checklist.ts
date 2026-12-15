import type { MergeRestrictionCode } from '../../src/platform/change-sets/merge'
import type { ChangeSetKind } from '../../src/platform/change-sets/store'
import type { ImpactMergeState } from './impact-view'

/**
 * 合併前的清單（22 §3，第 0 階段生效的部分；`src/platform/change-sets/merge.ts` 的表格）。照 stage-1 決定的方案 A：
 *
 * - 頁面自己就知道的項目（專案狀態、草稿、衝突、核准、阻擋性留言串、影響確認、自稱的 merge、暫時無法使用，合併變更集另外是
 *   內容整個回到目的分支）一開始就顯示；影響確認讀不到時退回「merge 時檢查」；
 * - 只有伺服器能判斷的項目（方向、長期分支、只改 Workspace、不是空的、結果驗證、schema、目標分支讀不到、Workspace 以外的衝突、
 *   來源已經 merge 過）先標成「merge 時檢查」；按過 merge、伺服器回 409 `merge.restrictions` 之後，回應的 `diagnostics` 列出所有
 *   沒有通過的項目（一次全部回傳），沒有列出的就是通過了。伺服器的結果只對它檢查的那個版本有效：呼叫端在變更集、目標或專案
 *   狀態改變時丟掉它（`serverRestrictions` 傳 undefined）。伺服器的結果只填「只有伺服器能判斷」的項目。
 *
 * 這只是顯示；merge 時伺服器每一項都重新檢查。結果不明（`mergePending`）時再按一次 merge 推同一個 commit，伺服器不重新檢查這些
 * 限制（23 §5 第 5 點），所以呼叫端那時不照這份清單停用（D219）。
 */

export type ChecklistStatus = 'ok' | 'blocked' | 'at_merge' | 'unknown'

export type ChecklistItem = Readonly<{
	/** 清單項目的代碼：`project.state`，或合併前限制的診斷碼。 */
	key: string
	status: ChecklistStatus
	/** 擋住時的診斷碼（照介面語言顯示，`diagnosticText`）。 */
	code?: string
}>

export type ChecklistInput = Readonly<{
	kind: ChangeSetKind
	draft: boolean
	conflictCount: number
	available: boolean
	/**
	 * 內容整個回到目標分支的版本（`contentResetAt`，D208）。只擋合併變更集（23 §5.1：merge 會把來源記成已 merge、卻沒有它的
	 * Workspace 變更）；一般的變更集由人重寫或放棄，重寫之後可以 merge，內容遺失只是提示。
	 */
	contentReset: boolean
	mergeClaimCommit: string | null
	/** 專案狀態擋住 merge 時的代碼（`projectRefusal(…, 'changeset.merge')`）；沒擋時 undefined。 */
	projectRefusal?: string
	/** 核准規則：undefined 是還沒讀到。 */
	approvalsSatisfied?: boolean
	/**
	 * 屬於這個變更集、還開著（`open`、`ready`）的阻擋性留言串數（22 §3、27 §3、D126）：undefined 是還沒讀到。
	 */
	blockingThreads?: number
	/**
	 * 影響確認的兩項（22 §3、27 §3.1、D148、D149；`impactMergeState`）：undefined 是還沒讀到；null 是讀不到，這兩項退回
	 * 「merge 時檢查」。
	 */
	impact?: ImpactMergeState | null
	/** 最近一次 merge 回 `merge.restrictions` 時的診斷碼；還沒按過 merge 時是 undefined。 */
	serverRestrictions?: readonly string[]
}>

/** 只有伺服器能判斷的項目，一般變更集和合併變更集各自適用的（22 §3）。 */
const SERVER_ONLY: Readonly<Record<ChangeSetKind, readonly MergeRestrictionCode[]>> = Object.freeze({
	'change-set': ['merge.direction', 'merge.not_long_lived', 'merge.outside_workspace', 'merge.empty', 'merge.invalid_result', 'merge.target_schema', 'merge.target_unreadable'],
	'merge-change-set': ['merge.direction', 'merge.not_long_lived', 'merge.outside_workspace', 'merge.invalid_result', 'merge.target_schema', 'merge.target_unreadable', 'merge.outside_conflict', 'merge.source_merged'],
})

/** 影響確認的兩項：頁面讀得到影響確認時自己知道，讀不到時只有伺服器能判斷。 */
const IMPACT_ITEMS = ['merge.impact_confirmations', 'merge.impact_finalizers'] as const

export function mergeChecklist(input: ChecklistInput): readonly ChecklistItem[] {
	const known = (key: string, blocked: boolean, code = key): ChecklistItem => blocked ? { key, status: 'blocked', code } : { key, status: 'ok' }
	const items: ChecklistItem[] = [
		input.projectRefusal ? { key: 'project.state', status: 'blocked', code: input.projectRefusal } : { key: 'project.state', status: 'ok' },
		known('change_set.unavailable', !input.available),
		known('merge.draft', input.draft),
		known('merge.conflicts', input.conflictCount > 0),
		input.approvalsSatisfied === undefined ? { key: 'merge.approvals', status: 'unknown' } : known('merge.approvals', !input.approvalsSatisfied),
		input.blockingThreads === undefined ? { key: 'merge.review_threads', status: 'unknown' } : known('merge.review_threads', input.blockingThreads > 0),
		known('merge.claimed', input.mergeClaimCommit !== null),
		...(input.kind === 'merge-change-set' ? [known('merge.content_lost', input.contentReset)] : []),
	]
	const reported = input.serverRestrictions === undefined ? undefined : new Set(input.serverRestrictions)
	for (const code of SERVER_ONLY[input.kind])
		items.push(reported === undefined ? { key: code, status: 'at_merge' } : known(code, reported.has(code)))
	const impact = input.impact
	for (const code of IMPACT_ITEMS) {
		if (impact === undefined) items.push({ key: code, status: 'unknown' })
		else if (impact === null) items.push(reported === undefined ? { key: code, status: 'at_merge' } : known(code, reported.has(code)))
		else items.push(known(code, code === 'merge.impact_confirmations' ? impact.confirmations : impact.finalizers))
	}
	// 頁面知道的項目一律照頁面重新讀到的資料（不會比伺服器檢查的版本舊）：409 之後才到的核准、解除等，不能被舊的結果蓋掉。
	return items
}

/**
 * 頁面已經知道會被擋下：merge 按鈕停用（伺服器反正會拒絕）。「merge 時檢查」和還沒讀到的不算。`impactKnown`：影響確認是頁面自己讀到的
 * （不是上一次 merge 回報的）。
 */
export function blockedBeforeMerge(items: readonly ChecklistItem[], impactKnown = false): boolean {
	const serverOnly = new Set<string>([...SERVER_ONLY['change-set'], ...SERVER_ONLY['merge-change-set'], ...(impactKnown ? [] : IMPACT_ITEMS)])
	return items.some(item => item.status === 'blocked' && !serverOnly.has(item.key))
}
