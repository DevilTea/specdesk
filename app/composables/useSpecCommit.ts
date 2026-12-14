import { watch } from 'vue'

/**
 * 語意規格畫面的每一塊（節點、關聯圖、矩陣）都是各自讀的，讀的時候來源可能已經往前走了（服務更新了長期分支，或 Agent 又寫了變更集）。
 * 頁面上寫的 commit 是大綱那一次讀的；這裡讓兩邊對齊，畫面寫的 commit 就是每一塊顯示的那一個：
 *
 * - 這一塊每讀到一份資料，就把它的 commit 告訴頁面（`report`）；頁面發現和大綱的不一樣時重讀大綱。
 * - 頁面的 commit（`expected`）換了、而且和這一塊顯示的不一樣時，這一塊重讀。
 *
 * 兩邊都只在資料或 commit 真的換了的時候才動，來源不再往前走就會停下來。
 */
export function useSpecCommit(shown: () => Readonly<{ gitCommit: string }> | undefined, expected: () => string | undefined, refresh: () => unknown, report: (gitCommit: string) => void): void {
	watch(shown, (view) => { if (view) report(view.gitCommit) })
	watch(expected, (commit) => {
		const view = shown()
		if (commit !== undefined && view && view.gitCommit !== commit) void refresh()
	})
}
