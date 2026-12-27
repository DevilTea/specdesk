/** 處理請求的執行緒一次最多連續做多久（毫秒）。一步做完才看時間，所以實際的一段是這個值加上最後那一步。 */
const TURN_MS = 15

let interrupted: (() => Error) | undefined

/**
 * 伺服器關閉時中斷分段做的長工作（建索引、驗證、覆蓋）：正在做的和之後開始的都在下一次讓出時丟出 `error()`。這些工作只讀內容、算
 * 結果，中斷時什麼都沒改。傳 undefined 恢復（同一個程序再啟動 runtime 的測試）。
 */
export function interruptLongWork(error: (() => Error) | undefined): void {
	interrupted = error
}

function assertGoing(): void {
	if (interrupted) throw interrupted()
}

/**
 * 很長的同步工作分段做（D499）：每做完一步呼叫一次，連續做了 {@link TURN_MS} 就先讓別的請求做事。只決定什麼時候讓出，不影響算出來的結果；讓出的時候主張可能剛好算完，
 * 所以呼叫端不能假設前後兩步看到的狀態相同。伺服器正在關閉時丟出錯誤（{@link interruptLongWork}）。
 */
export function breather(): () => Promise<void> {
	let since = performance.now()
	return async () => {
		assertGoing()
		if (performance.now() - since < TURN_MS) return
		await new Promise<void>((resolve) => { setImmediate(resolve) })
		assertGoing()
		since = performance.now()
	}
}
