/**
 * 程序內嚴格遞增的先後順序（P0-13）：判斷「這次 fetch 是不是在那次 push 結束之後才開始」（23 §5 第 5 點〔推得：D183〕）。
 * 不用時間戳記：同一毫秒裡先後發生的兩件事分不出先後。只在同一個程序裡有意義（伺服器是單一實例，D191、D194）。
 */
let last = 0

export function nextOrder(): number {
	last += 1
	return last
}
