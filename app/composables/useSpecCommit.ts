import { watch } from 'vue'

/**
 * 語意規格畫面上寫的 commit 要是畫面顯示的那一個（D84）。大綱、節點、關聯圖、矩陣各自讀取，來源在兩次讀取之間往前走了，它們讀到的
 * commit 就會不一樣。每一塊都用這個對齊：
 *
 * - 顯示的 commit 變了就回報給頁面（`report`）：頁面發現和它寫的不一樣，就重讀大綱。只有顯示的變了才回報；頁面寫的變了不必再報一次
 *   舊的，不然頁面會為了一個它已經超過的 commit 多讀一次大綱。
 * - 顯示的 commit 和頁面寫的（`expected`）不一樣時，這一塊自己也重讀一次。不管是哪一邊先讀到、哪一邊比較舊都會對齊：這一塊比較舊，
 *   重讀就跟上；頁面比較舊，頁面重讀之後 `expected` 會變成這一塊顯示的。
 *
 * 同一組（顯示的、頁面寫的）只重讀一次，來源只會往前走，所以會停下來。
 */
export function useSpecCommit(shown: () => Readonly<{ gitCommit: string }> | undefined, expected: () => string | undefined, refresh: () => unknown, report: (gitCommit: string) => void): void {
	const commitShown = (): string | undefined => shown()?.gitCommit
	watch(commitShown, (commit) => { if (commit !== undefined) report(commit) })
	let handled: string | undefined
	watch([commitShown, expected], ([commit, wanted]) => {
		if (commit === undefined || wanted === undefined || wanted === commit) return
		const pair = `${commit}\n${wanted}`
		if (handled === pair) return
		handled = pair
		void refresh()
	})
}
