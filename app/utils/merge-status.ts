import type { ChecklistItem } from './merge-checklist'

/**
 * 變更集頁右欄最上面的一句狀態（D449 (4)）：合併前的清單裡第一個還沒達成的項目，照「草稿、影響確認、核准、阻擋性留言串、其他」
 * 的順序挑（其他照清單的順序），再說另外還有幾項沒達成。清單只是顯示，伺服器 merge 時每一項都重新檢查（`merge-checklist.ts`）。
 *
 * - `blocked`：有項目沒達成，`key` 是要先說的那一項，`more` 是其餘沒達成的項目數。
 * - `loading`：沒有項目沒達成，但頁面還有項目沒讀到。
 * - `ready`：頁面知道的項目都達成了；`atMerge` 是還有「merge 時檢查」的項目。
 */
export type MergeStatus =
	| Readonly<{ kind: 'blocked'; key: string; more: number }>
	| Readonly<{ kind: 'loading' }>
	| Readonly<{ kind: 'ready'; atMerge: boolean }>

/** 先說的順序（D449 (4)）；不在這裡的項目排在後面，照清單的順序。 */
export const MERGE_STATUS_ORDER: readonly string[] = Object.freeze(['merge.draft', 'merge.impact_confirmations', 'merge.impact_finalizers', 'merge.approvals', 'merge.review_threads'])

/** 有自己那句話的項目；其他項目用清單的文字。 */
export const MERGE_STATUS_SENTENCES: ReadonlySet<string> = new Set(MERGE_STATUS_ORDER)

export function mergeStatus(items: readonly ChecklistItem[]): MergeStatus {
	const rank = (key: string) => {
		const found = MERGE_STATUS_ORDER.indexOf(key)
		return found === -1 ? MERGE_STATUS_ORDER.length : found
	}
	const blocked = items
		.map((item, index) => ({ item, index }))
		.filter(entry => entry.item.status === 'blocked')
		.sort((a, b) => rank(a.item.key) - rank(b.item.key) || a.index - b.index)
	if (blocked.length) return { kind: 'blocked', key: blocked[0]!.item.key, more: blocked.length - 1 }
	if (items.some(item => item.status === 'unknown')) return { kind: 'loading' }
	return { kind: 'ready', atMerge: items.some(item => item.status === 'at_merge') }
}
