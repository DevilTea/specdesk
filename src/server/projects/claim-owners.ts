import type { HandoffSource } from '../../platform/handoff/pinned'

/**
 * 背景的主張記在誰身上（`claim-runner.ts` 的 `owner`）：同一個 owner 再要一次時，之前要的、這次沒有列的不再算在它身上，所以各自獨立的要求要用不同的名稱。
 *
 * - {@link changeSetOwner}：一個變更集現在的內容（寫入、同步之後在背景排隊，validate）。
 * - {@link mergeOwner}：一次 merge 影響到的。
 * - {@link waiverOwner}：記錄豁免時等的。
 * - {@link sourceOwner}：讀取和交接要的，後面接是哪一個讀取。帶 commit：兩個人同時讀不同的版本時不會互相取消。變更集的內容換了、關閉了，舊版本的一起放掉
 *   （{@link previewOwnersOf}）；長期分支前進時不放，讓它算完，之後的版本大多用得到同樣的結果。
 */
export const changeSetOwner = (changeSetId: string) => `change-set:${changeSetId}`
export const mergeOwner = (changeSetId: string) => `merge:${changeSetId}`

export function sourceOwner(projectId: string, source: HandoffSource, commit: string): string {
	return 'changeSetId' in source ? `preview:${source.changeSetId}:${commit}:` : `branch:${projectId}:${source.branch}:${commit}:`
}

/** 一個變更集的內容的讀取和交接。 */
export const previewOwnersOf = (changeSetId: string) => (owner: string) => owner.startsWith(`preview:${changeSetId}:`)
/** 在一個留言串上記錄豁免。 */
export const waiverOwner = (projectId: string, threadId: string) => `waiver:${projectId}:${threadId}`
/** 一個專案的長期分支的讀取和交接，和記錄豁免。 */
export const projectOwnersOf = (projectId: string) => (owner: string) => owner.startsWith(`branch:${projectId}:`) || owner.startsWith(`waiver:${projectId}:`)
