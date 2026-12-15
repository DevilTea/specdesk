import { inject, provide, type InjectionKey } from 'vue'
import type { ProjectContext } from './useProject'
import { useResource, type Resource } from './useResource'

/**
 * 我在這個專案的收件匣未讀數（P1-27；27 §5、D150）：專案的外殼讀（分頁上顯示），收件匣頁標成已讀或未讀之後呼叫 `refresh()`。
 * 不會自己讀：外殼在知道我是成員、專案不在設定中之後才讀。
 */
const INBOX_UNREAD: InjectionKey<Resource<number>> = Symbol('specdesk.inbox-unread')

export function provideInboxUnread(context: ProjectContext, loadError: string): Resource<number> {
	const unread = useResource(async () => (await $fetch<{ unreadCount: number }>(context.api('/inbox/unread-count'), { cache: 'no-store' })).unreadCount, loadError)
	provide(INBOX_UNREAD, unread)
	return unread
}

export function useInboxUnread(): Resource<number> {
	const unread = inject(INBOX_UNREAD)
	if (!unread) throw new Error('useInboxUnread() must be used below the project shell.')
	return unread
}
