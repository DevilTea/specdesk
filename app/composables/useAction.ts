import { readonly, shallowRef } from 'vue'
import { useWorkbenchFeedback } from './useWorkbenchFeedback'

/**
 * 一個會改變伺服器狀態的動作（P0-18）：進行中鎖住，同一個動作不會重複送出；失敗時用錯誤的 toast 顯示伺服器的診斷
 * （`useWorkbenchFeedback().error`，照介面語言）。成功時回傳結果，失敗或還在進行中時回傳 `undefined`，畫面維持原樣
 * （例如確認框不關閉）。伺服器才是權威：按鈕停用只是提示，每個請求伺服器都會重新檢查權限和專案狀態。
 */
export function useAction() {
	const feedback = useWorkbenchFeedback()
	const pending = shallowRef(false)

	async function run<T>(work: () => Promise<T>, fallback: string): Promise<T | undefined> {
		if (pending.value) return undefined
		pending.value = true
		try {
			return await work()
		}
		catch (cause) {
			feedback.error(cause, fallback)
			return undefined
		}
		finally {
			pending.value = false
		}
	}

	return { pending: readonly(pending), run }
}
