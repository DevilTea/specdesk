/** 處理請求的執行緒一次最多連續做多久（毫秒）。一步做完才看時間，所以實際的一段是這個值加上最後那一步。 */
const TURN_MS = 15

/**
 * 很長的同步工作分段做（D499）：每做完一步呼叫一次，連續做了 {@link TURN_MS} 就先讓別的請求做事。只決定什麼時候讓出，不影響算出來的結果；讓出的時候主張可能剛好算完，
 * 所以呼叫端不能假設前後兩步看到的狀態相同。
 */
export function breather(): () => Promise<void> {
	let since = performance.now()
	return async () => {
		if (performance.now() - since < TURN_MS) return
		await new Promise<void>((resolve) => { setImmediate(resolve) })
		since = performance.now()
	}
}
