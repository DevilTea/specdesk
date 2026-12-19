<script setup lang="ts">
import { computed, onMounted, shallowRef, useId, watch } from 'vue'
import { useI18n } from '#imports'
import type { ReviewAt, ReviewThreadView } from '../../../src/server/projects/reviews'
import WbChoiceGroup from '../workbench/WbChoiceGroup.vue'
import WbLoadError from '../workbench/WbLoadError.vue'
import MentionPicker from './MentionPicker.vue'
import ReviewThreadItem from './ReviewThreadItem.vue'
import SectionHelp from './SectionHelp.vue'
import { useAction } from '../../composables/useAction'
import type { MentionSource } from '../../composables/useMentionCandidates'
import { useResource } from '../../composables/useResource'
import { useWorkbenchFeedback } from '../../composables/useWorkbenchFeedback'
import { mentionsField, type MentionCandidate } from '../../utils/mention-targets'
import type { ThreadsTarget, ThreadViewer } from '../../utils/review-threads'

/**
 * Review 留言串面板（P1-27、D422；27 §2–§4，22 §3，D126）。兩個地方用（`target`，`utils/review-threads.ts`）：
 * - 變更集頁：列出屬於這個變更集的留言串（錨定在它上面，或在它的版本上開的；人和 Agent 開的都在）；開啟中的變更集可以在這裡開一個
 *   錨定在變更集上的留言串。還開著的阻擋性留言串擋 merge（22 §3），合併前的清單另外顯示。
 * - 語意規格分頁（D422）：列出錨定在這個節點和它的例子列上的留言串（不分在哪個版本開的，27 §1）；可以開錨定在節點上的留言串，
 *   Scenario 可以選例子表的一列（`{ node, row }`）。留言時看的版本（`at`）是畫面在看的那一份：開啟中的變更集上開的屬於那個變更集、
 *   擋它 merge；長期分支上開的擋交接（18 §2）。
 *
 * 兩邊用同一套動作：可以只看還開著的，開的時候選阻擋性或只是建議（人開的預設是阻擋性，D126），每個留言串的回覆、標成可以確認、
 * 解決（可以記 Decision）、駁回、改阻擋性都在 `ReviewThreadItem.vue`。
 *
 * - 影響確認串（`kind: 'impact'`）有自己的規則（27 §3.1），不列在這裡（27 §7：留在影響區塊）。變更集頁讀到影響確認串、卻沒有其他留言串時，
 *   空的說明寫「沒有其他留言串」和影響確認串在哪裡（`impactPanel`：這一頁有影響區塊），不寫成這個變更集沒有留言串。
 * - 留言串有任何改變（新訊息、狀態、阻擋性）都通知父元件（`changed`）：合併前的清單要重新讀擋 merge 的留言串。
 * - 變更集頁上錨定在節點、主題或資源上的留言串可以讀、回覆和定案；主題和資源的畫面還不能開留言串。
 * - 寫訊息時可以挑要 mention 的成員和職責（27 §5）：候選由頁面讀一次（`mentions`），傳給這裡和每個留言串，不是每串各讀一次。
 * - 變更集頁「改了什麼」裡節點上的 pin（D449 (3)）：節點的寫法帶 `changeSetId` 時只列屬於這個變更集的、錨定在這個節點上的留言串。
 *   右欄的「討論」用 `elsewhere` 傳有 pin 的節點：那些節點上的留言串不重複列，只寫一行另外有幾串。
 */
const props = defineProps<{
	/** `…/review-threads`。 */
	api: string
	/** 列哪些留言串、新的開在哪裡。 */
	target: ThreadsTarget
	/** 內容的版本（變更集的寫入序號、分支的 commit 等）；變了就重新讀。 */
	version: string
	/** 可以開新的留言串（變更集還開著；語意規格分頁一律可以，權限由伺服器判斷）。 */
	openable: boolean
	/** 留言時看的版本：開啟中的變更集，或長期分支（變更集關閉之後是它的目標分支）。 */
	at: ReviewAt
	viewer: ThreadViewer
	/** mention 的候選（頁面讀一次）。 */
	mentions: MentionSource
	/** 變更集頁：這些節點在「改了什麼」有自己的 pin，錨定在它們上面的留言串不列在這裡（D449 (3)）。 */
	elsewhere?: ReadonlySet<string>
	/** 標題的 ID（頁面要捲到這一塊時給）；沒給時自己產生。 */
	headingId?: string
	/** 變更集頁：這一頁有影響區塊（`ImpactPanel.vue`，開啟中的變更集），影響確認串列在那裡。 */
	impactPanel?: boolean
	/** `…/semantic/nodes`：解決錨定在節點上的留言串時，豁免要讀節點的已知矛盾（`ReviewThreadItem.vue`，Issue #264）。 */
	nodeApi?: string
}>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const feedback = useWorkbenchFeedback()

const onNode = computed(() => 'node' in props.target)
/** 只看例子表的一列（從列上的 pin 打開，D435 (7)）。 */
const focusRow = computed(() => 'node' in props.target ? props.target.row : undefined)
/**
 * 各處不同的文字：變更集頁在 `changeSet.threads`，變更集頁節點上的 pin 在 `changeSet.nodeThreads`，語意規格分頁在 `spec.threads`（只看一列時在
 * `spec.threads.row`）；其他共用 `changeSet.threads`。
 */
const copySpace = computed(() => {
	if (!('node' in props.target)) return 'changeSet.threads'
	if (focusRow.value !== undefined) return 'spec.threads.row'
	return props.target.changeSetId === undefined ? 'spec.threads' : 'changeSet.nodeThreads'
})
const copy = (key: string, values: Record<string, unknown> = {}): string => t(`${copySpace.value}.${key}`, values)
const targetKey = computed(() => 'node' in props.target ? `node:${props.target.node}:${props.target.row ?? ''}:${props.target.changeSetId ?? ''}` : `change-set:${props.target.changeSetId}`)
/** 同一頁可能有兩個面板（右欄和側邊），標題的 ID 不能重複；頁面要連到這一塊時自己給（`headingId`）。 */
const generatedId = useId()
const headingId = computed(() => props.headingId ?? generatedId)

type Filter = 'active' | 'all'
const filter = shallowRef<Filter>('active')
const filterItems = computed(() => (['active', 'all'] as const).map(value => ({ value, label: t(`changeSet.threads.filter.${value}`) })))

const PAGE = 100
type Listing = Readonly<{ threads: readonly ReviewThreadView[]; nextCursor?: string }>
const listedBy = (): Record<string, string> => {
	if (!('node' in props.target)) return { changeSetId: props.target.changeSetId }
	return { anchorKind: 'node', anchorId: props.target.node, ...(props.target.row === undefined ? {} : { anchorRow: props.target.row }), ...(props.target.changeSetId === undefined ? {} : { changeSetId: props.target.changeSetId }) }
}
const page = (cursor?: string) => $fetch<Listing>(props.api, { query: { ...listedBy(), limit: PAGE, ...(filter.value === 'active' ? { states: 'open,ready' } : {}), ...(cursor === undefined ? {} : { cursor }) }, cache: 'no-store' })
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
watch(() => [props.api, targetKey.value, filter.value], () => { pages.value = 1; void listing.refresh() })
watch(() => props.version, () => { void listing.refresh() })
const reviewThreads = computed(() => listing.data.value?.threads.filter(thread => thread.kind === 'review'))
const pinned = (thread: ReviewThreadView) => props.elsewhere !== undefined && 'node' in thread.anchor && props.elsewhere.has(thread.anchor.node)
const threads = computed(() => reviewThreads.value?.filter(thread => !pinned(thread)))
/** 讀到的留言串裡，在「改了什麼」節點的 pin 上的有幾串（照現在的篩選）。 */
const elsewhereCount = computed(() => reviewThreads.value?.filter(pinned).length ?? 0)
/** 讀到的影響確認串有幾串（照現在的篩選）：不列在這裡，但有的話不能說這個變更集沒有留言串。 */
const impactCount = computed(() => listing.data.value?.threads.filter(thread => thread.kind === 'impact').length ?? 0)
const emptyText = computed(() => {
	const active = filter.value === 'active'
	if (copySpace.value !== 'changeSet.threads' || impactCount.value === 0) return copy(active ? 'emptyActive' : 'empty')
	return t(`changeSet.threads.${active ? 'emptyActive' : 'empty'}${props.impactPanel ? 'ImpactHere' : 'ImpactHidden'}`)
})
function more(): void {
	pages.value += 1
	void listing.refresh()
}
async function changed(): Promise<void> {
	emit('changed')
	await listing.refresh()
}

// ---- 開留言串 ----
const canOpen = computed(() => props.openable && props.viewer.accountId !== undefined && !props.viewer.commentRefused)
const acting = useAction()
const body = shallowRef('')
type Blocking = 'blocking' | 'advisory'
const blocking = shallowRef<Blocking>('blocking')
const mentioned = shallowRef<readonly MentionCandidate[]>([])
/** 語意規格分頁：在變更集的預覽上開的擋那個變更集 merge，長期分支上開的擋交接（18 §2）。 */
const blockingKey = computed(() => !onNode.value ? 'changeSet.threads.open' : 'changeSetId' in props.at ? 'spec.threads.open.onChangeSet' : 'spec.threads.open.onBranch')
const blockingItems = computed(() => (['blocking', 'advisory'] as const).map(value => ({ value, label: t(`changeSet.threads.open.${value}`), description: t(`${blockingKey.value}.${value}Description`) })))
const openHelp = computed(() => !onNode.value ? t('changeSet.threads.open.help') : 'branch' in props.at ? t('spec.threads.open.helpBranch', { branch: `\u2068${props.at.branch}\u2069` }) : t('spec.threads.open.helpChangeSet'))

/**
 * 對象（D422）：整個節點，或 Scenario 例子表的一列。換節點時回到整個節點。選單的值不能是空字串，整個節點用一個不會是列 ID（內部 ID）的值。
 * 只看一列時對象固定是那一列，不給選。
 */
const WHOLE = '@node'
const where = shallowRef(WHOLE)
const rows = computed(() => 'node' in props.target && props.target.row === undefined ? props.target.rows : [])
const whereItems = computed(() => [{ value: WHOLE, label: t('spec.threads.open.whole') }, ...rows.value.map(row => ({ value: row.id, label: row.title ? t('spec.threads.open.rowTitled', { row: row.id, title: `\u2068${row.title}\u2069` }) : t('spec.threads.open.row', { row: row.id }) }))])
watch(targetKey, () => { where.value = WHOLE })
watch(rows, (list) => { if (where.value !== WHOLE && !list.some(row => row.id === where.value)) where.value = WHOLE })
function anchorOf(): Record<string, string> {
	if (!('node' in props.target)) return { changeSetId: props.target.changeSetId }
	const row = props.target.row ?? (where.value === WHOLE ? undefined : where.value)
	return { node: props.target.node, ...(row === undefined ? {} : { row }) }
}
async function open(): Promise<void> {
	const text = body.value.trim()
	if (!text) return
	// 錨定在變更集上的留言串看的就是那個變更集，不帶 `at`；節點上的帶畫面在看的那一份（27 §4）。
	const done = await acting.run(() => $fetch(props.api, { method: 'POST', body: { anchor: anchorOf(), ...(onNode.value ? { at: props.at } : {}), body: text, blocking: blocking.value === 'blocking', ...mentionsField(mentioned.value) } }), t('changeSet.threads.open.failed'))
	if (done !== undefined) {
		feedback.success(t('changeSet.threads.open.done'))
		body.value = ''
		blocking.value = 'blocking'
		where.value = WHOLE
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
    :aria-labelledby="headingId"
    data-review-threads-panel
  >
    <div class="space-y-1">
      <h3
        :id="headingId"
        tabindex="-1"
        data-threads-heading
        class="text-sm font-semibold text-highlighted"
      >
        {{ copy('title') }}
      </h3>
      <!-- 變更集的「討論」（D449 (4)）：副標一行，較長的說明收進「這是什麼？」；其他地方照舊一段說明。 -->
      <template v-if="copySpace === 'changeSet.threads'">
        <p class="text-xs text-muted">
          {{ copy('subtitle') }}
        </p>
        <SectionHelp :text="copy('description')" />
      </template>
      <p
        v-else
        class="text-xs text-muted"
      >
        {{ copy('description') }}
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
      v-else-if="threads && threads.length === 0 && elsewhereCount === 0"
      class="text-xs text-muted"
      data-threads-empty
    >
      {{ emptyText }}
    </p>
    <ul
      v-else-if="threads && threads.length"
      class="divide-y divide-default"
      :aria-label="copy('title')"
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
        :here="'node' in target ? { node: target.node, rows: target.rows } : undefined"
        :node-api="nodeApi"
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
    <p
      v-if="!listing.error.value && elsewhereCount > 0"
      class="text-xs text-muted"
      data-threads-elsewhere
    >
      {{ t(filter === 'active' ? 'changeSet.threads.elsewhereActive' : 'changeSet.threads.elsewhere', { n: elsewhereCount }, elsewhereCount) }}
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
        :label="copy('open.label')"
        :help="openHelp"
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
      <UFormField
        v-if="rows.length"
        :label="t('spec.threads.open.where')"
        name="thread-where"
      >
        <USelect
          v-model="where"
          :items="whereItems"
          class="min-w-48"
          data-thread-open-where
        />
      </UFormField>
      <WbChoiceGroup
        v-model="blocking"
        :legend="copy('open.blockingLegend')"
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
