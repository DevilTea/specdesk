import { computed, type ComputedRef } from 'vue'
import type { MemberView, RoleView } from '../../src/platform/projects/service'
import type { FetchErrorDetails } from '../utils/fetch-error'
import { mentionCandidates, type MentionCandidate } from '../utils/mention-targets'
import { useResource, type Resource } from './useResource'

/** 寫留言時可以 mention 的對象（P1-27；27 §5）：一頁讀一次，傳給這一頁每個寫訊息的表單。 */
export type MentionSource = Readonly<{
	/** 還沒讀到時是 undefined；重讀失敗時保留上一次讀到的。 */
	candidates: ComputedRef<readonly MentionCandidate[] | undefined>
	error: ComputedRef<FetchErrorDetails | undefined>
	loading: ComputedRef<boolean>
	/** 重讀成員和職責。 */
	refresh: () => Promise<void>
}>

/**
 * 從專案的成員（`GET members`）和職責（`GET roles`，每個成員都讀得到）組出 mention 的候選。職責由頁面傳進來（頁面本來就讀，
 * 例如核准要用），不另外再讀一次；成員在這裡讀。讀不到時寫訊息照樣可以，只是不能挑對象（`MentionPicker.vue` 顯示錯誤和重試）。
 */
export function useMentionCandidates(membersUrl: () => string, roles: Resource<readonly RoleView[]>, fallback: string): MentionSource {
	const members = useResource(async () => (await $fetch<{ members: MemberView[] }>(membersUrl(), { cache: 'no-store' })).members, fallback)
	const candidates = computed(() => members.data.value && roles.data.value ? mentionCandidates(members.data.value, roles.data.value) : undefined)
	const error = computed(() => members.error.value ?? roles.error.value)
	const loading = computed(() => members.loading.value || roles.loading.value)
	async function refresh(): Promise<void> {
		await Promise.all([members.refresh(), roles.refresh()])
	}
	return { candidates, error, loading, refresh }
}
