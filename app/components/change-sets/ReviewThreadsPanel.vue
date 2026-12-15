<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import { useI18n } from '#imports'
import type { ReviewAt, ReviewThreadView } from '../../../src/server/projects/reviews'
import WbChoiceGroup from '../workbench/WbChoiceGroup.vue'
import WbLoadError from '../workbench/WbLoadError.vue'
import MentionPicker from './MentionPicker.vue'
import ReviewThreadItem from './ReviewThreadItem.vue'
import { useAction } from '../../composables/useAction'
import type { MentionSource } from '../../composables/useMentionCandidates'
import { useResource } from '../../composables/useResource'
import { useWorkbenchFeedback } from '../../composables/useWorkbenchFeedback'
import { mentionsField, type MentionCandidate } from '../../utils/mention-targets'
import type { ThreadViewer } from '../../utils/review-threads'

/**
 * 變更集的 Review 留言串（P1-27；27 §2–§4，22 §3，D126）：列出屬於這個變更集的留言串（錨定在它上面，或在它的版本上開的；
 * 人和 Agent 開的都在），可以只看還開著的；開啟中的變更集可以在這裡開一個錨定在變更集上的留言串，選阻擋性或只是建議
 * （人開的預設是阻擋性，D126）。還開著的阻擋性留言串擋 merge（22 §3），合併前的清單另外顯示。
 *
 * - 影響確認串（`kind: 'impact'`）有自己的規則（27 §3.1），不列在這裡。
 * - 留言串有任何改變（新訊息、狀態、阻擋性）都通知父元件（`changed`）：合併前的清單要重新讀擋 merge 的留言串。
 * - 錨定在節點、主題或資源上的留言串在這裡可以讀、回覆和定案；從那些內容的畫面開留言串還沒做。
 * - 寫訊息時可以挑要 mention 的成員和職責（27 §5）：候選由頁面讀一次（`mentions`），傳給這裡和每個留言串，不是每串各讀一次。
 */
const props = defineProps<{
	/** `…/review-threads`。 */
	api: string
	changeSetId: string
	/** 變更集的版本（寫入序號等）；變了就重新讀。 */
	version: string
	/** 變更集還開著：可以開新的留言串。 */
	changeSetOpen: boolean
	/** 留言時看的版本：開啟中的變更集，或關閉之後的目標分支。 */
	at: ReviewAt
	viewer: ThreadViewer
	/** mention 的候選（頁面讀一次）。 */
	mentions: MentionSource
}>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const feedback = useWorkbenchFeedback()

type Filter = 'active' | 'all'
const filter = shallowRef<Filter>('active')
const filterItems = computed(() => (['active', 'all'] as const).map(value => ({ value, label: t(`changeSet.threads.filter.${value}`) })))

const PAGE = 100
type Listing = Readonly<{ threads: readonly ReviewThreadView[]; nextCursor?: string }>
const page = (cursor?: string) => $fetch<Listing>(props.api, { query: { changeSetId: props.changeSetId, limit: PAGE, ...(filter.value === 'active' ? { states: 'open,ready' } : {}), ...(cursor === undefined ? {} : { cursor }) }, cache: 'no-store' })
/** 已經讀了幾頁：重新讀時讀回同樣多頁，「載入更多」之後的內容不會消失。 */
const pages = shallowRef(1)
const listing = useResource(async (): Promise<Listing> => {
	const threads: ReviewThreadView[] = []
	let cursor: string | undefined
	for (let read = 0; read < pages.value; read++) {
		const found = await page(cursor)
		threads.push(...found.threads)
		cursor = found.nextCursor
		if (cursor === undefined) break
	}
	return { threads, ...(cursor === undefined ? {} : { nextCursor: cursor }) }
}, t('changeSet.threads.loadError'))
onMounted(() => { void listing.refresh() })
watch(() => [props.api, props.changeSetId, filter.value], () => { pages.value = 1; void listing.refresh() })
watch(() => props.version, () => { void listing.refresh() })
const threads = computed(() => listing.data.value?.threads.filter(thread => thread.kind === 'review'))
function more(): void {
	pages.value += 1
	void listing.refresh()
}
async function changed(): Promise<void> {
	emit('changed')
	await listing.refresh()
}

// ---- 開留言串 ----
const canOpen = computed(() => props.changeSetOpen && props.viewer.accountId !== undefined && !props.viewer.commentRefused)
const acting = useAction()
const body = shallowRef('')
type Blocking = 'blocking' | 'advisory'
const blocking = shallowRef<Blocking>('blocking')
const mentioned = shallowRef<readonly MentionCandidate[]>([])
const blockingItems = computed(() => (['blocking', 'advisory'] as const).map(value => ({ value, label: t(`changeSet.threads.open.${value}`), description: t(`changeSet.threads.open.${value}Description`) })))
async function open(): Promise<void> {
	const text = body.value.trim()
	if (!text) return
	const done = await acting.run(() => $fetch(props.api, { method: 'POST', body: { anchor: { changeSetId: props.changeSetId }, body: text, blocking: blocking.value === 'blocking', ...mentionsField(mentioned.value) } }), t('changeSet.threads.open.failed'))
	if (done !== undefined) {
		feedback.success(t('changeSet.threads.open.done'))
		body.value = ''
		blocking.value = 'blocking'
		mentioned.value = []
	}
	// 失敗時選擇留著；對象可能已經不是成員或職責（`review.mention_not_found`），重讀候選，不再是候選的由 MentionPicker 拿掉並說明。
	else if (mentioned.value.length) void props.mentions.refresh()
	await changed()
}
</script>

<template>
  <section
    class="space-y-3 rounded-lg border border-default p-4"
    aria-labelledby="threads-heading"
    data-review-threads-panel
  >
    <div class="space-y-1">
      <h3
        id="threads-heading"
        class="text-sm font-semibold text-highlighted"
      >
        {{ t('changeSet.threads.title') }}
      </h3>
      <p class="text-xs text-muted">
        {{ t('changeSet.threads.description') }}
      </p>
    </div>

    <WbChoiceGroup
      v-model="filter"
      :legend="t('changeSet.threads.filter.legend')"
      :items="filterItems"
      data-thread-filter
    />

    <WbLoadError
      v-if="listing.error.value"
      :title="t('changeSet.threads.loadError')"
      :error="listing.error.value"
      @retry="listing.refresh()"
    />
    <p
      v-else-if="threads && threads.length === 0"
      class="text-xs text-muted"
      data-threads-empty
    >
      {{ filter === 'active' ? t('changeSet.threads.emptyActive') : t('changeSet.threads.empty') }}
    </p>
    <ul
      v-else-if="threads"
      class="divide-y divide-default"
      :aria-label="t('changeSet.threads.title')"
      data-thread-list
    >
      <ReviewThreadItem
        v-for="thread in threads"
        :key="thread.id"
        :thread="thread"
        :api="`${api}/${encodeURIComponent(thread.id)}`"
        :at="at"
        :viewer="viewer"
        :mentions="mentions"
        @changed="changed()"
      />
    </ul>
    <p
      v-else-if="listing.loading.value"
      class="text-xs text-muted"
      role="status"
    >
      {{ t('common.loading') }}
    </p>
    <UButton
      v-if="listing.data.value?.nextCursor"
      size="sm"
      color="neutral"
      variant="outline"
      :label="t('changeSet.threads.more')"
      :disabled="listing.loading.value"
      data-threads-more
      @click="more()"
    />

    <form
      v-if="canOpen"
      class="space-y-3 border-t border-default pt-3"
      data-thread-open-form
      @submit.prevent="open()"
    >
      <UFormField
        :label="t('changeSet.threads.open.label')"
        :help="t('changeSet.threads.open.help')"
        name="thread-body"
        required
      >
        <UTextarea
          v-model="body"
          class="w-full"
          :rows="3"
          autoresize
          :maxlength="20000"
          data-thread-open-body
        />
      </UFormField>
      <WbChoiceGroup
        v-model="blocking"
        :legend="t('changeSet.threads.open.blockingLegend')"
        :items="blockingItems"
        data-thread-open-blocking
      />
      <MentionPicker
        v-model="mentioned"
        :source="mentions"
        :disabled="acting.pending.value"
        data-thread-open-mentions
      />
      <UButton
        type="submit"
        size="sm"
        icon="i-lucide-message-circle-plus"
        :label="t('changeSet.threads.open.submit')"
        :disabled="acting.pending.value || !body.trim()"
        data-thread-open-submit
      />
    </form>
  </section>
</template>
