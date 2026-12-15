import { computed, inject, provide, type ComputedRef, type InjectionKey } from 'vue'
import type { ProjectContext } from './useProject'
import { useResource } from './useResource'

/**
 * 我在這個專案的收件匣未讀數（P1-27；27 §5、D150）：專案的外殼讀（分頁上顯示），收件匣頁標成已讀或未讀之後呼叫 `refresh()`。
 *
 * - 讀不到收件匣時（不是成員、專案的狀態不讓讀內容）不送請求，`count` 是 `undefined`；
 * - 讀取失敗、或讀到的是另一個專案的數字（剛換專案）時 `count` 也是 `undefined`：寧可不顯示，不顯示舊的數字。
 */
export type InboxUnread = Readonly<{ count: ComputedRef<number | undefined>; refresh: () => Promise<void> }>

const INBOX_UNREAD: InjectionKey<InboxUnread> = Symbol('specdesk.inbox-unread')

export function provideInboxUnread(context: ProjectContext, readable: () => boolean, loadError: string): InboxUnread {
	const resource = useResource(async () => {
		const slug = context.slug.value
		if (!readable()) return { slug, count: undefined }
		return { slug, count: (await $fetch<{ unreadCount: number }>(context.api('/inbox/unread-count'), { cache: 'no-store' })).unreadCount }
	}, loadError)
	const count = computed(() => {
		const read = resource.data.value
		return readable() && !resource.error.value && read?.slug === context.slug.value ? read.count : undefined
	})
	const unread = { count, refresh: resource.refresh }
	provide(INBOX_UNREAD, unread)
	return unread
}

export function useInboxUnread(): InboxUnread {
	const unread = inject(INBOX_UNREAD)
	if (!unread) throw new Error('useInboxUnread() must be used below the project shell.')
	return unread
}
