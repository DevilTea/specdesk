import { readonly, shallowRef } from 'vue'
import type { MemberView } from '../../src/platform/projects/service'
import type { TokenView } from '../../src/platform/projects/tokens'
import { describeFetchError, type FetchErrorDetails } from '../utils/fetch-error'

/**
 * 某一位成員目前有效的 token（`GET /api/projects/:slug/members/:accountId/tokens`，22 §1.2、D200）。每個對話框各用一份：
 * 清單屬於 `target` 那位成員，換成另一位或關閉時，還在路上的舊回應一律丟掉，不會填進別人的清單。`tokens` 在讀完之前是
 * `undefined`，失敗時是 `undefined` 加上 `error`，所以呼叫端可以在清單讀好之前擋住確認。
 */
export function useMemberTokens(api: (rest: string) => string, fallback: string) {
	const target = shallowRef<MemberView>()
	const tokens = shallowRef<readonly TokenView[]>()
	const error = shallowRef<FetchErrorDetails>()
	const loading = shallowRef(false)
	let sequence = 0

	async function load(member: MemberView): Promise<void> {
		const mine = ++sequence
		target.value = member
		tokens.value = undefined
		error.value = undefined
		loading.value = true
		try {
			const listed = await $fetch<{ tokens: TokenView[] }>(api(`/members/${encodeURIComponent(member.accountId)}/tokens`), { cache: 'no-store' })
			if (mine === sequence) tokens.value = listed.tokens
		}
		catch (cause) {
			if (mine === sequence) error.value = describeFetchError(cause, fallback)
		}
		finally {
			if (mine === sequence) loading.value = false
		}
	}

	function clear(): void {
		sequence++
		target.value = undefined
		tokens.value = undefined
		error.value = undefined
		loading.value = false
	}

	async function reload(): Promise<void> {
		if (target.value) await load(target.value)
	}

	return { target: readonly(target), tokens: readonly(tokens), error: readonly(error), loading: readonly(loading), load, reload, clear }
}
