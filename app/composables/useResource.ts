import { onScopeDispose, shallowRef, type ShallowRef } from 'vue'
import { describeFetchError, type FetchErrorDetails } from '../utils/fetch-error'
import { useConnectivity } from './useConnectivity'

export type Resource<T> = Readonly<{
	data: Readonly<ShallowRef<T | undefined>>
	/** 最近一次讀取失敗的原因；成功之後清掉。 */
	error: Readonly<ShallowRef<FetchErrorDetails | undefined>>
	loading: Readonly<ShallowRef<boolean>>
	/** 重新讀取；較早開始、較晚回來的讀取不會蓋掉較新的結果。 */
	refresh: () => Promise<void>
	/** 重新讀取，但是讀回來時 `stale` 成立就丟掉結果（成功或失敗），畫面維持原樣。 */
	refreshUnless: (stale: () => boolean) => Promise<void>
}>

/**
 * 一頁要讀的一份伺服器資料（P0-18）：載入中、錯誤和資料三個狀態，加上重新讀取。
 *
 * - 讀取依序編號，只採用最新一次的結果，避免慢的舊回應蓋掉新的資料；
 * - 重新讀取時保留目前顯示的資料，不清空畫面；
 * - 伺服器重新連上時（`useConnectivity().onRecover`）自動重新讀一次，元件卸載時取消訂閱。
 *
 * 伺服器才是權威：這裡只保存讀到的結果，任何動作都由伺服器重新檢查權限和專案狀態。
 */
export function useResource<T>(fetcher: () => Promise<T>, fallbackMessage: string): Resource<T> {
	const data = shallowRef<T>()
	const error = shallowRef<FetchErrorDetails>()
	const loading = shallowRef(false)
	let sequence = 0

	async function read(stale: () => boolean): Promise<void> {
		const mine = ++sequence
		loading.value = true
		try {
			const value = await fetcher()
			if (mine !== sequence || stale()) return
			data.value = value
			error.value = undefined
		}
		catch (cause) {
			if (mine !== sequence || stale()) return
			error.value = describeFetchError(cause, fallbackMessage)
		}
		finally {
			if (mine === sequence) loading.value = false
		}
	}

	const refresh = () => read(() => false)
	const stop = useConnectivity().onRecover(() => { void refresh() })
	onScopeDispose(stop)

	return { data, error, loading, refresh, refreshUnless: read }
}
