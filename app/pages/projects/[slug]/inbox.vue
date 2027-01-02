<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import { useI18n } from '#imports'
import type { InboxItemView, InboxPage } from '../../../../src/server/projects/inbox'
import WbChoiceGroup from '../../../components/workbench/WbChoiceGroup.vue'
import WbLoadError from '../../../components/workbench/WbLoadError.vue'
import { useAction } from '../../../composables/useAction'
import { useInboxUnread } from '../../../composables/useInboxUnread'
import { useProject } from '../../../composables/useProject'
import { useResource } from '../../../composables/useResource'
import { useWorkbenchFormat } from '../../../composables/useWorkbenchFormat'
import { inboxLink, inboxReason } from '../../../utils/inbox-view'

/**
 * 我在這個專案的收件匣（P1-27；27 §5、D150）：mention 到我（或我擁有的職責）的訊息，由新到舊。
 *
 * - 預設只看未讀；可以切到全部。每一則顯示為什麼收到、留言串的狀態、誰寫的、訊息內容，屬於變更集的連到變更集頁。
 * - 讀取不會標成已讀（伺服器的規則）：自己按「標成已讀」，或一次全部標成已讀；也可以標回未讀。標過之後分頁上的未讀數跟著更新。
 * - 訊息讀不到（例如歸檔分支暫時讀不到）時照樣列出、可以標成已讀；標記刪除的訊息顯示狀態。
 * - 專案的狀態不讓讀內容時（例如還沒初始化）外殼不顯示這個分頁；直接開網址會看到伺服器拒絕的原因。
 * - 訊息內容和名稱都是資料：只用插值顯示。
 */
const { t } = useI18n()
const context = useProject()
const format = useWorkbenchFormat()
const unread = useInboxUnread()

type Filter = 'unread' | 'all'
const filter = shallowRef<Filter>('unread')
const filterItems = computed(() => (['unread', 'all'] as const).map(value => ({ value, label: t(`inbox.filter.${value}`) })))

const PAGE = 50
/** 已經讀了幾頁：重新讀時讀回同樣多頁。 */
const pages = shallowRef(1)
/** 「載入更多」：接在這一份後面，只讀下一頁。 */
let extending: InboxPage | undefined
const listing = useResource(async (): Promise<InboxPage> => {
	const shown = extending
	extending = undefined
	const items: InboxItemView[] = [...shown?.items ?? []]
	let cursor = shown?.nextCursor
	let unreadCount = 0
	for (let read = shown ? pages.value - 1 : 0; read < pages.value; read++) {
		const page = await $fetch<InboxPage>(context.api('/inbox'), { query: { limit: PAGE, ...(filter.value === 'unread' ? { unread: 'true' } : {}), ...(cursor === undefined ? {} : { cursor }) }, cache: 'no-store' })
		items.push(...page.items)
		unreadCount = page.unreadCount
		cursor = page.nextCursor
		if (cursor === undefined) break
	}
	return { items, unreadCount, ...(cursor === undefined ? {} : { nextCursor: cursor }) }
}, t('inbox.loadError'))
onMounted(() => { void listing.refresh() })
watch([() => context.slug.value, filter], () => { pages.value = 1; void listing.refresh() })
const items = computed(() => listing.data.value?.items)
function more(): void {
	pages.value += 1
	// 上次讀取失敗時，留著的那一份可能是別的篩選或標記之前的：整份重讀。
	extending = listing.error.value ? undefined : listing.data.value
	void listing.refresh()
}

const acting = useAction()
async function mark(body: Record<string, unknown>): Promise<void> {
	const done = await acting.run(() => $fetch(context.api('/inbox/mark'), { method: 'POST', body }), t('inbox.markFailed'))
	if (done === undefined) return
	await Promise.all([listing.refresh(), unread.refresh()])
}
const link = (item: InboxItemView) => inboxLink(context.slug.value, item)
const STATE_COLOR = { open: 'warning', ready: 'info', resolved: 'success', dismissed: 'neutral' } as const
</script>

<template>
  <section
    class="space-y-4"
    aria-labelledby="inbox-heading"
    data-inbox
  >
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div class="space-y-1">
        <h2
          id="inbox-heading"
          class="text-lg font-semibold text-highlighted"
        >
          {{ t('inbox.title') }}
        </h2>
        <p class="text-sm text-muted">
          {{ t('inbox.description') }}
        </p>
      </div>
      <UButton
        size="sm"
        color="neutral"
        variant="outline"
        icon="i-lucide-check-check"
        :label="t('inbox.markAllRead')"
        :disabled="acting.pending.value || !listing.data.value || listing.data.value.unreadCount === 0"
        data-inbox-mark-all
        @click="mark({ all: true })"
      />
    </div>

    <WbChoiceGroup
      v-model="filter"
      :legend="t('inbox.filter.legend')"
      :items="filterItems"
      data-inbox-filter
    />

    <WbLoadError
      v-if="listing.error.value"
      :title="t('inbox.loadError')"
      :error="listing.error.value"
      @retry="listing.refresh()"
    />
    <p
      v-else-if="items && items.length === 0"
      class="text-sm text-muted"
      data-inbox-empty
    >
      {{ filter === 'unread' ? t('inbox.emptyUnread') : t('inbox.empty') }}
    </p>
    <ul
      v-else-if="items"
      class="divide-y divide-default rounded-lg border border-default"
      :aria-label="t('inbox.title')"
      data-inbox-list
    >
      <li
        v-for="entry in items"
        :key="entry.id"
        class="space-y-1.5 p-4"
        :data-inbox-item="entry.id"
        :data-inbox-read="entry.read ? 'true' : 'false'"
      >
        <div class="flex flex-wrap items-center gap-2 text-xs text-muted">
          <UBadge
            v-if="!entry.read"
            color="primary"
            variant="subtle"
            size="sm"
            :label="t('inbox.unread')"
            data-inbox-unread-badge
          />
          <span data-inbox-reason>{{ t(`inbox.reason.${inboxReason(entry.reasons)}`) }}</span>
          <template v-if="entry.thread">
            <UBadge
              :color="STATE_COLOR[entry.thread.state]"
              variant="subtle"
              size="sm"
              :label="t(`changeSet.threads.state.${entry.thread.state}`)"
            />
            <span v-if="entry.thread.kind === 'impact'">{{ t('inbox.impactThread') }}</span>
          </template>
          <span>{{ format.dateTime(entry.createdAt) }}</span>
        </div>
        <template v-if="entry.message">
          <p class="text-xs text-muted">
            <bdi class="font-medium text-default">{{ entry.message.author.displayName }}</bdi>
            <template v-if="entry.message.author.tokenName">
              · <bdi>{{ entry.message.author.tokenName }}</bdi>
            </template>
          </p>
          <p
            v-if="entry.message.withdrawn"
            class="text-xs text-muted"
          >
            {{ t('changeSet.threads.withdrawn') }}
          </p>
          <p
            v-else-if="entry.message.deleted"
            class="text-xs text-muted"
          >
            {{ t('changeSet.threads.deleted') }}
          </p>
          <p
            v-else-if="entry.message.body"
            class="break-words whitespace-pre-wrap text-sm text-default"
            dir="auto"
            data-inbox-body
          >
            {{ entry.message.body }}
          </p>
        </template>
        <p
          v-else
          class="text-xs text-muted"
          data-inbox-unavailable
        >
          {{ t('inbox.unavailable') }}
        </p>
        <div class="flex flex-wrap items-center gap-2">
          <UButton
            v-if="link(entry)"
            size="sm"
            color="neutral"
            variant="outline"
            icon="i-lucide-arrow-right"
            :to="link(entry)"
            :label="t('inbox.open')"
            data-inbox-open
          />
          <span
            v-else-if="entry.thread"
            class="text-xs text-muted"
          >{{ t('inbox.noScreen') }}</span>
          <UButton
            size="sm"
            color="neutral"
            variant="ghost"
            :label="entry.read ? t('inbox.markUnread') : t('inbox.markRead')"
            :disabled="acting.pending.value"
            data-inbox-mark
            @click="mark({ ids: [entry.id], read: !entry.read })"
          />
        </div>
      </li>
    </ul>
    <p
      v-else-if="listing.loading.value"
      class="text-sm text-muted"
      role="status"
    >
      {{ t('common.loading') }}
    </p>
    <UButton
      v-if="listing.data.value?.nextCursor"
      size="sm"
      color="neutral"
      variant="outline"
      :label="t('inbox.more')"
      :disabled="listing.loading.value"
      data-inbox-more
      @click="more()"
    />
  </section>
</template>
