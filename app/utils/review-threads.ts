import type { ReviewThreadView } from '../../src/server/projects/reviews'

/**
 * 留言串在 Workbench 上能做的動作（P1-27；27 §2、§3，22 §1.1，D122、D125、D126、D288）。只用來顯示或停用按鈕：伺服器每個請求都
 * 重新檢查權限、狀態和專案狀態。
 *
 * - 回覆、標成 `ready`、退回 `ready`：所有成員，留言串還開著（`open`、`ready`）。
 * - resolve：有定案權限的人；人開的留言串，發起人本人也可以（D125）。
 * - dismiss、resolve 時記錄 Decision：只有定案權限（D125）。
 * - 改阻擋性：人開的留言串的發起人本人，或有定案權限的人（D126、D288）；Agent 開的留言串只有定案權限能改。
 *
 * 定案權限看錨點（D167）：節點是 `semantic.finalize`，主題是 `topic.finalize`。變更集和其他資源的分類要看變更集改到什麼、資源是
 * 哪一種，頁面不重算：有任何一個定案權限或 `changeset.merge` 就顯示，對不對由伺服器判斷（被拒絕時顯示原因）。
 * 影響確認串（`kind: 'impact'`）有自己的畫面，不在這裡處理。
 */

export type ThreadViewer = Readonly<{
	accountId: string | undefined
	permissions: readonly string[]
	/** 專案狀態擋住留言（`content.comment`）。 */
	commentRefused: boolean
	/** 專案狀態擋住定案（`thread.finalize`）。 */
	finalizeRefused: boolean
}>

/**
 * 留言串面板列哪些留言串、新的留言串開在哪裡（`ReviewThreadsPanel.vue`）：
 * - 變更集頁：屬於這個變更集的留言串，新的錨定在變更集上（P1-27）。
 * - 語意規格分頁：錨定在這個節點（和它的例子列）上的留言串，不分在哪個版本開的；新的錨定在節點上，例子表的一列用 `{ node, row }`（D422）。
 *   給了 `row` 時只看例子表的那一列：只列錨定在那一列的，新的也開在那一列（從列上的 pin 打開，D435 (7)）。
 * - 變更集頁「改了什麼」裡節點上的 pin（D449 (3)）：節點的寫法加上 `changeSetId`，只列屬於那個變更集的（錨定在這個節點和它的例子列上）。
 */
export type ThreadsTarget =
	| Readonly<{ changeSetId: string }>
	| Readonly<{ node: string; rows: readonly Readonly<{ id: string; title?: string }>[]; row?: string; changeSetId?: string }>

/** 可以開留言串的語意節點種類（27 §3；`src/server/projects/reviews.ts` 的 NODE_KINDS）：語意規格分頁和變更集頁的 pin 只放在這些節點上。 */
export const THREAD_NODE_KINDS: ReadonlySet<string> = new Set(['story', 'feature', 'rule', 'scenario', 'noun', 'operation', 'lifecycle'])

/** 變更集頁「改了什麼」裡按了 pin 的節點（D449 (3)）：名稱給側邊的標題用，已經移除的節點只能看、不能開新的留言串。 */
export type NodeThreadsTarget = Readonly<{ id: string; name: string; kind: string; removed: boolean }>

/**
 * 每個語意節點上還開著的留言串有幾串（變更集頁的 pin，D449 (3)）：只數人和 Agent 開的 Review 留言串（影響確認串在影響區塊），錨定在例子列上
 * 的算進它的節點（D382）。傳進來的應該已經只有 `open`、`ready`。
 */
export function nodeThreadCounts(threads: readonly Pick<ReviewThreadView, 'kind' | 'anchor'>[]): ReadonlyMap<string, number> {
	const counts = new Map<string, number>()
	for (const thread of threads) {
		if (thread.kind !== 'review' || !('node' in thread.anchor)) continue
		counts.set(thread.anchor.node, (counts.get(thread.anchor.node) ?? 0) + 1)
	}
	return counts
}

export type ThreadActions = Readonly<{
	reply: boolean
	markReady: boolean
	reopen: boolean
	resolve: boolean
	dismiss: boolean
	recordDecision: boolean
	setBlocking: boolean
}>

type ThreadLike = Pick<ReviewThreadView, 'anchor' | 'state' | 'openedBy'> & Readonly<{ kind?: ReviewThreadView['kind'] }>

/** 錨點的寫法（27 §3）。`ReviewThreadView.anchorKind` 是開的時候解析到的資源種類（`rule`、`topic`、`change-set`…），不是這個。 */
export type ThreadAnchorKind = 'node' | 'topic' | 'change_set' | 'resource'

export function threadAnchorKind(anchor: ReviewThreadView['anchor']): ThreadAnchorKind {
	if ('node' in anchor) return 'node'
	if ('topicId' in anchor) return 'topic'
	if ('changeSetId' in anchor) return 'change_set'
	return 'resource'
}

/** 錨點的 ID 和例子列（W-03f）；錨定在變更集上時沒有 ID（就是這個變更集）。 */
export function threadAnchorTarget(anchor: ReviewThreadView['anchor']): Readonly<{ id?: string; row?: string }> {
	const fields = anchor as Readonly<Record<string, string | undefined>>
	const id = fields.node ?? fields.topicId ?? fields.resourceId
	return { ...(id !== undefined ? { id } : {}), ...(fields.row !== undefined ? { row: fields.row } : {}) }
}

const NONE: ThreadActions = Object.freeze({ reply: false, markReady: false, reopen: false, resolve: false, dismiss: false, recordDecision: false, setBlocking: false })

/** 頁面看得出來的定案權限（見上面的說明）。 */
export function mayFinalizeThread(thread: Pick<ReviewThreadView, 'anchor'>, permissions: readonly string[]): boolean {
	const kind = threadAnchorKind(thread.anchor)
	if (kind === 'node') return permissions.includes('semantic.finalize')
	if (kind === 'topic') return permissions.includes('topic.finalize')
	return permissions.some(key => key.endsWith('.finalize') || key === 'changeset.merge')
}

export function threadActions(thread: ThreadLike, viewer: ThreadViewer): ThreadActions {
	const active = thread.state === 'open' || thread.state === 'ready'
	if (!active || viewer.accountId === undefined) return NONE
	const comment = !viewer.commentRefused
	const finalize = !viewer.finalizeRefused && mayFinalizeThread(thread, viewer.permissions)
	// 發起人本人：人開的才算（透過 Agent token 開的不適用，D125）。
	const opener = !thread.openedBy.agent && thread.openedBy.accountId === viewer.accountId
	// 影響確認串（27 §3.1）：確認在影響確認的面板做（要這個分類的定案權限，發起人自己 resolve 不適用）；不能駁回、一律是阻擋性。
	if (thread.kind === 'impact') return { ...NONE, reply: comment, markReady: comment && thread.state === 'open', reopen: comment && thread.state === 'ready' }
	return {
		reply: comment,
		markReady: comment && thread.state === 'open',
		reopen: comment && thread.state === 'ready',
		resolve: finalize || (!viewer.finalizeRefused && opener),
		dismiss: finalize,
		recordDecision: finalize,
		setBlocking: comment && (opener || mayFinalizeThread(thread, viewer.permissions)),
	}
}

/** 擋這個變更集 merge 的留言串數（22 §3、D126）：阻擋性、`open` 或 `ready`；影響確認串另外算（`merge.impact_confirmations`）。 */
export function blockingThreadCount(threads: readonly Pick<ReviewThreadView, 'kind' | 'state' | 'blocking'>[]): number {
	return threads.filter(thread => thread.kind === 'review' && thread.blocking && (thread.state === 'open' || thread.state === 'ready')).length
}
