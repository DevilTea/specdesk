import { onScopeDispose, watch } from 'vue'

/** 第一次隔多久重新讀，和最久隔多久。 */
export const PENDING_REFRESH_MS = 3000
export const PENDING_REFRESH_MAX_MS = 30_000
/** 每讀一次還沒算完，下一次多隔的倍數：大多很快就算完，前 2 分鐘讀約 12 次，之後每 30 秒一次。 */
const SLOWER = 1.25

/**
 * 畫面上還有檢查在背景算時（`checksPending`，D499），隔一段時間重新讀，算完自己顯示出來；一直讀到算完，越隔越久（D506）。每次讀完看新的資料還有沒有 `pending`；分頁在背景時不讀，
 * 回來就讀。讀取失敗也照樣再試。`key` 換了（換節點、換版本）從最短的間隔重新開始。重新讀取時保留目前顯示的資料（`useResource`），不會閃動。
 */
export function useWhilePending(data: () => unknown, pending: () => boolean, refresh: () => unknown, key: () => unknown = () => undefined): void {
	let timer: ReturnType<typeof setTimeout> | undefined
	let delay = PENDING_REFRESH_MS
	let stopped = false
	const schedule = (wait = delay) => {
		clearTimeout(timer)
		if (!stopped && pending()) timer = setTimeout(tick, wait)
	}
	async function tick(): Promise<void> {
		if (document.visibilityState === 'hidden') return schedule(PENDING_REFRESH_MS)
		delay = Math.min(delay * SLOWER, PENDING_REFRESH_MAX_MS)
		try { await refresh() }
		catch { /* 讀的地方自己顯示錯誤；下一次再試。 */ }
		schedule()
	}
	watch(key, () => {
		delay = PENDING_REFRESH_MS
		schedule()
	})
	// `pending` 也要看：等的時候可能不用再讀了（例如矩陣載入了後面幾頁），也可能又要讀了（那一頁載入失敗）。
	// 算完之後又開始算，從最短的間隔重新開始。
	watch([data, pending], ([, now], [, before]) => {
		if (now && !before) delay = PENDING_REFRESH_MS
		schedule()
	}, { immediate: true })
	onScopeDispose(() => {
		stopped = true
		clearTimeout(timer)
	})
}
