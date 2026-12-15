import type { ImpactConfirmationResource, ImpactConfirmations, ImpactConfirmationThread } from '../../src/server/projects/reviews'

/**
 * 變更集頁的影響確認（P1-27；27 §3.1，22 §3，D148、D149、D151、D152、D302）：把伺服器的影響確認整理成畫面要的樣子。
 *
 * 這裡只整理 `impact-confirmations` 讀到的資料，不自己判斷誰受影響、確認還有沒有效（伺服器算好了）；合併前的那兩項照
 * `reviews.ts` 的 `impactMergeDiagnostics` 的條件讀同一份資料，merge 時伺服器照樣重新檢查。
 */

const ACTIVE = new Set(['open', 'ready'])

/** 這個節點還需要確認：這個變更集沒有改到它（D149），而且有一個上游原因沒有列在任何影響確認串裡，或列了它的確認已經不涵蓋（D152、D302）。 */
export function needsConfirmation(resource: ImpactConfirmationResource): boolean {
	return !resource.changed && resource.causes.some(cause => cause.status === 'unlisted' || cause.status === 'stale')
}

/**
 * 開影響確認串時伺服器會列進去的節點（`openImpact`）：有一個上游原因還沒被涵蓋的（沒列過，或確認已經失效）。這個變更集改到的節點
 * 也會列（確認時記成「已調整」，D151），所以這裡不看 `changed`。
 */
export function listableForThread(resource: ImpactConfirmationResource): boolean {
	return resource.causes.some(cause => cause.status === 'unlisted' || cause.status === 'stale')
}

export type ImpactCategoryGroup = Readonly<{
	/** 內容分類；沒有分類的節點是 null（沒有人能確認，D149）。 */
	category: string | null
	/** 有沒有啟用中的成員擁有這個分類的定案權限（D149）。 */
	finalizers: boolean
	resources: readonly ImpactConfirmationResource[]
	threads: readonly ImpactConfirmationThread[]
	/** 還需要確認的節點數。 */
	pending: number
	/** 現在開影響確認串會有東西可以列。 */
	canOpen: boolean
}>

/** 依分類分組：伺服器列的分類照它的順序，沒有分類的節點排在最後。 */
export function impactGroups(data: ImpactConfirmations): readonly ImpactCategoryGroup[] {
	const groups: ImpactCategoryGroup[] = data.categories.map((item) => {
		const resources = data.resources.filter(resource => resource.category === item.category)
		return {
			category: item.category,
			finalizers: item.finalizers,
			resources,
			threads: data.threads.filter(thread => thread.category === item.category),
			pending: resources.filter(needsConfirmation).length,
			canOpen: resources.some(listableForThread),
		}
	})
	const orphans = data.resources.filter(resource => resource.category === null)
	if (orphans.length > 0) groups.push({ category: null, finalizers: false, resources: orphans, threads: [], pending: orphans.filter(needsConfirmation).length, canOpen: false })
	return groups
}

/** 合併前清單的兩項（22 §3）：true 是會被擋下。 */
export type ImpactMergeState = Readonly<{ confirmations: boolean; finalizers: boolean }>

export function impactMergeState(data: ImpactConfirmations): ImpactMergeState {
	const affected = new Set(data.resources.map(resource => resource.category))
	return {
		// 開著的影響確認串一律擋（D148）；沒被這個變更集改到的節點，每個上游原因都要有還有效的確認（D149、D302）。
		confirmations: data.threads.some(thread => ACTIVE.has(thread.state)) || data.resources.some(needsConfirmation),
		// 受影響的分類都要有成員擁有定案權限，包括節點全部被這個變更集改到的分類；沒有分類的節點沒有人能確認（D149）。
		finalizers: affected.has(null) || data.categories.some(item => affected.has(item.category) && !item.finalizers),
	}
}

/** 確認一串影響確認串：要有這個分類的定案權限（27 §3.1；發起人自己 resolve 不適用）。只是提示，伺服器把關。 */
export function mayConfirmImpact(category: string, permissions: readonly string[]): boolean {
	return permissions.includes(`${category}.finalize`)
}

/** 一串裡被之後的影響確認串取代的節點（D152：「已被之後的修改取代」）。 */
export function supersededNodes(thread: Pick<ImpactConfirmationThread, 'superseded'>): ReadonlySet<string> {
	return new Set(thread.superseded.map(item => item.id))
}
