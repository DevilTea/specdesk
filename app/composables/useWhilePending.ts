import { onScopeDispose, watch } from 'vue'

/** 每隔多久重新讀一次，和最多幾次（之後由人重新載入）。 */
export const PENDING_REFRESH_MS = 3000
export const PENDING_REFRESH_LIMIT = 40

/**
 * 畫面上還有檢查在背景算時（`checksPending`，D499），隔一段時間重新讀，算完自己顯示出來。每次讀完看新的資料還有沒有 `pending`；分頁在背景時不讀。`key` 換了（換節點、換版本）重新
 * 數次數。重新讀取時保留目前顯示的資料（`useResource`），不會閃動。
 */
export function useWhilePending(data: () => unknown, pending: () => boolean, refresh: () => unknown, key: () => unknown = () => undefined): void {
	let timer: ReturnType<typeof setTimeout> | undefined
	let left = PENDING_REFRESH_LIMIT
	const tick = () => {
		if (document.visibilityState === 'hidden') {
			timer = setTimeout(tick, PENDING_REFRESH_MS)
			return
		}
		left -= 1
		void refresh()
	}
	watch(key, () => { left = PENDING_REFRESH_LIMIT })
	// `pending` 也要看：等的時候可能不用再讀了（例如矩陣載入了後面幾頁），也可能又要讀了（那一頁載入失敗）。
	watch([data, pending], () => {
		clearTimeout(timer)
		if (pending() && left > 0) timer = setTimeout(tick, PENDING_REFRESH_MS)
	}, { immediate: true })
	onScopeDispose(() => clearTimeout(timer))
}
