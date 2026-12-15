import type { InboxItemView } from '../../src/server/projects/inbox'

/**
 * 收件匣畫面（P1-27；27 §5、D150）用的整理：為什麼收到、連到哪裡、分頁上的未讀數怎麼寫。只整理伺服器給的資料。
 */

/** 為什麼收到：直接 mention 我（`direct`）、經由我擁有的職責（`role`），或兩者都有（`both`）。 */
export function inboxReason(reasons: InboxItemView['reasons']): 'direct' | 'role' | 'both' {
	if (reasons.direct) return reasons.roleIds.length > 0 ? 'both' : 'direct'
	return 'role'
}

/**
 * 這則通知的留言串在 Workbench 的哪一頁：屬於變更集的連到變更集頁（留言串和影響確認串都在那裡）。在長期分支的內容上開的留言串
 * 還沒有畫面，讀不到的訊息也沒有地方連。
 */
export function inboxLink(slug: string, item: Pick<InboxItemView, 'thread'>): string | undefined {
	const changeSetId = item.thread?.changeSetId
	return changeSetId ? `/projects/${encodeURIComponent(slug)}/change-sets/${encodeURIComponent(changeSetId)}` : undefined
}

/** 分頁上的未讀數：0 不顯示，超過 99 寫成 `99+`。 */
export function unreadBadge(count: number | undefined): string | undefined {
	if (count === undefined || count <= 0) return undefined
	return count > 99 ? '99+' : String(count)
}
