<script setup lang="ts">
import { computed, nextTick, onMounted, shallowRef, useTemplateRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { ChangeSetImpact } from '../../../src/server/projects/impact'
import type { ImpactConfirmations, ReviewAt, ReviewThreadView } from '../../../src/server/projects/reviews'
import type { SemanticOutlineView } from '../../../src/server/projects/semantic-views'
import WbConfirmDialog from '../workbench/WbConfirmDialog.vue'
import WbLoadError from '../workbench/WbLoadError.vue'
import ImpactNodeLabel from './ImpactNodeLabel.vue'
import MentionPicker from './MentionPicker.vue'
import ReviewThreadItem from './ReviewThreadItem.vue'
import ReadingMore from './ReadingMore.vue'
import SectionHelp from './SectionHelp.vue'
import { useAction } from '../../composables/useAction'
import { useReadingLayer } from '../../composables/useReadingLayer'
import type { MentionSource } from '../../composables/useMentionCandidates'
import { useResource } from '../../composables/useResource'
import { useWorkbenchFeedback } from '../../composables/useWorkbenchFeedback'
import type { FetchErrorDetails } from '../../utils/fetch-error'
import { impactConfirmPayload, impactGroups, impactHeadline, impactRowHolders, mayConfirmImpact, needsConfirmation, supersededNodes, type ImpactCategoryGroup } from '../../utils/impact-view'
import { mentionsField, type MentionCandidate } from '../../utils/mention-targets'
import type { ThreadViewer } from '../../utils/review-threads'
import { outlineNames } from '../../utils/spec-view'
import { readScenarioRows, rowLabel, type ScenarioRow } from '../../utils/scenario-rows'

/**
 * 變更集的 Impact 和影響確認（P1-27；21 §5，27 §3.1，22 §3，D147–D152、D302）。只在開啟中的變更集顯示。
 *
 * - **影響到誰**：受影響的資源，依內容分類分組（改了哪些節點在頁面上方的「改了什麼」，`ChangeSetContent.vue`）。受影響的資源每個寫出
 *   它的上游原因和確認的狀態；「這個變更集也改了」的不用確認（D149），只寫數量、展開才列出；開影響確認串時照樣列進去（確認時記成「已調整」，D151）。
 * - **影響確認串**：每個分類一組。還開著的串顯示現在確認會記下的兩組清單（已調整、判定不受影響，D151）；確認過的顯示當時記下的。
 *   被之後的修改取代的節點標出來（D152）。確認要有這個分類的定案權限，送出時帶我看到的寫入序號：變更集在那之後又被寫入時伺服器
 *   會拒絕（`review.impact_stale`），重新讀之後再確認。確認框可以寫說明（選填，27 §2），記成確認的那則訊息。影響確認串不能駁回、不能改阻擋性（27 §3.1）。
 * - 每個分類的標題寫還沒確認的狀態（`impactHeadline`）：還要列進串的、在還開著的串裡等待確認的，或只剩開著的串（D148：開著的串一律擋 merge）。
 * - **行為差異**：決策表和 Lifecycle 的行為差異只是附加的資訊，不縮小受影響的範圍（D243、D326）。
 * - 影響確認的資料由頁面讀（合併前的清單也要用），從 `confirmations` 傳進來；這裡讀 Impact 的第一頁（找不到對象的引用和行為差異）、
 *   影響確認串和節點名稱。
 * - 伺服器每個請求重新檢查；這裡的按鈕只是提示。
 * - 開影響確認串時伺服器自動 mention 有這個分類定案權限的職責（27 §3.1）；這裡挑的是額外要通知的成員和職責（27 §5），候選由頁面
 *   讀一次傳進來。
 */
const props = defineProps<{
	/** `…/change-sets/:id`。 */
	api: string
	/** `…/review-threads`。 */
	threadsApi: string
	/** `…/semantic`（讀節點名稱）。 */
	semanticApi: string
	changeSetId: string
	/** 變更集的版本；變了就重新讀。 */
	version: string
	confirmations: ImpactConfirmations | undefined
	confirmationsError: FetchErrorDetails | undefined
	at: ReviewAt
	viewer: ThreadViewer
	/** 語意規格分頁上一個節點的位置。 */
	nodeLink: (id: string) => RouteLocationRaw
	/** mention 的候選（頁面讀一次）。 */
	mentions: MentionSource
}>()
const emit = defineEmits<{ changed: []; retry: [] }>()
const { t } = useI18n()
const feedback = useWorkbenchFeedback()

// ---- Impact ----
/** 這裡只用找不到對象的引用和決策表的行為差異（都不分頁）；受影響的資源讀影響確認，所以那份清單只要一筆。改了哪些節點在「改了什麼」。 */
const IMPACT_PAGE = 1
const impact = useResource(() => $fetch<ChangeSetImpact>(`${props.api}/impact`, { query: { limit: IMPACT_PAGE }, cache: 'no-store' }), t('changeSet.impact.loadError'))

// ---- 影響確認串 ----
const threadList = useResource(async () => (await $fetch<{ threads: ReviewThreadView[] }>(props.threadsApi, { query: { changeSetId: props.changeSetId, limit: 500 }, cache: 'no-store' })).threads.filter(thread => thread.kind === 'impact'), t('changeSet.threads.loadError'))
const threadViews = computed(() => new Map((threadList.data.value ?? []).map(thread => [thread.id, thread])))

// ---- 節點名稱 ----
const outline = useResource(async () => {
	const entries: SemanticOutlineView['entries'][number][] = []
	let cursor: string | undefined
	// 最多讀 10 頁（5000 個節點）；超過的節點只顯示 ID。
	for (let read = 0; read < 10; read++) {
		const page = await $fetch<SemanticOutlineView>(props.semanticApi, { query: { changeSetId: props.changeSetId, limit: 500, ...(cursor === undefined ? {} : { cursor }) }, cache: 'no-store' })
		entries.push(...page.entries)
		cursor = page.nextCursor
		if (cursor === undefined) break
	}
	return outlineNames(entries)
}, t('changeSet.impact.loadError'))
const names = computed(() => outline.data.value ?? new Map())

// ---- 例子列的名稱 ----
/**
 * 受影響的例子列（帶 `holder`）寫成「屬於哪個 Scenario 的哪一列」：同一個 Scenario 的幾列只寫 Scenario 會看起來一樣。讀持有它的
 * Scenario 在變更集版本的例子列；讀不到時只寫 Scenario。串的兩組清單和上游原因只有 ID，持有的 Scenario 從受影響的資源和每一串的清單
 * 找（`impactRowHolders`）。
 */
const rowHolders = computed(() => impactRowHolders(props.confirmations?.resources ?? [], (threadList.data.value ?? []).map(thread => thread.impact?.affected ?? [])))
const holderRows = shallowRef<ReadonlyMap<string, readonly ScenarioRow[]>>(new Map())
let rowsRead = 0
async function readHolderRows(): Promise<void> {
	const mine = ++rowsRead
	const holders = [...new Set(rowHolders.value.values())]
	if (!holders.length) {
		holderRows.value = new Map()
		return
	}
	const semanticNodes = `${props.semanticApi}/nodes`
	const read = await Promise.all(holders.map(async holder => [holder, await readScenarioRows(semanticNodes, holder, props.changeSetId)] as const))
	if (mine === rowsRead) holderRows.value = new Map(read)
}
const rowOf = (resource: Readonly<{ id: string; holder?: string }>) => resource.holder === undefined ? undefined : rowLabel(holderRows.value.get(resource.holder) ?? [], resource.id)
/** 只有 ID 的節點（串的清單、上游原因）：例子列的話是持有它的 Scenario。 */
const holderOf = (id: string) => rowHolders.value.get(id)
const rowOfId = (id: string) => rowOf({ id, holder: holderOf(id) })

function refresh(): void {
	void impact.refresh()
	void threadList.refresh()
	void outline.refresh()
}
onMounted(refresh)
watch(() => [props.api, props.changeSetId, props.version], refresh)
async function changed(): Promise<void> {
	emit('changed')
	await threadList.refresh()
}

const groups = computed(() => props.confirmations ? impactGroups(props.confirmations) : undefined)
watch(() => [[...rowHolders.value.values()].sort().join('\n'), props.version], () => { void readHolderRows() }, { immediate: true })
type Resource = NonNullable<typeof groups.value>[number]['resources'][number]
/** 要看的受影響資源：這個變更集沒改到的（要確認，或已經在影響確認串裡）。 */
const attention = (resources: readonly Resource[]) => resources.filter(resource => !resource.changed)
/** 間接影響的（17 §9.3）另外收起來，寫出數量。 */
const attentionSections = (resources: readonly Resource[]) => [
	{ indirect: false, resources: attention(resources).filter(resource => !resource.indirect) },
	{ indirect: true, resources: attention(resources).filter(resource => resource.indirect) },
].filter(section => section.resources.length > 0)
/** 這個變更集也改了的：照核准規則不用確認（D149），預設收起來。 */
const changedHere = (resources: readonly Resource[]) => resources.filter(resource => resource.changed)
/**
 * 分層（D449 (2)）：第 2 層是要確認的資源和還在進行的確認串；這個變更集也改了的資源、已經結束的確認串和行為差異是第 3 層。
 */
const layer = useReadingLayer()
type GroupThread = NonNullable<typeof groups.value>[number]['threads'][number]
const ACTIVE_THREAD_STATES: ReadonlySet<string> = new Set(['open', 'ready'])
const shownThreads = (threads: readonly GroupThread[]) => layer.full.value ? threads : threads.filter(thread => ACTIVE_THREAD_STATES.has(thread.state))
const hasMoreLayer = computed(() =>
	(groups.value ?? []).some(group => changedHere(group.resources).length > 0 || group.threads.some(thread => !ACTIVE_THREAD_STATES.has(thread.state)))
	|| Boolean(tables.value && (tables.value.changes.length || tables.value.truncated.length))
	|| Boolean(lifecycles.value && (shownLifecycles.value.length || lifecycles.value.truncated.length)))
const STATUS_COLOR = { unlisted: 'warning', pending: 'info', confirmed: 'success', stale: 'warning' } as const
/** 分類標題：還要列進串的、在串裡等待確認的、還開著的串，或都不用再確認（`impactHeadline`）。 */
function headline(group: ImpactCategoryGroup): string {
	const { key, n } = impactHeadline(group)
	return key === 'nonePending' ? t('changeSet.impact.nonePending') : t(`changeSet.impact.${key}`, { n }, n)
}

/** 一串的兩組清單：還開著的是「現在確認會記下的」，確認過的是當時記下的。 */
function outcome(threadId: string): Readonly<{ adjusted: readonly string[]; unaffected: readonly string[]; recorded: boolean }> | undefined {
	const recorded = threadViews.value.get(threadId)?.impact?.confirmation
	if (recorded) return { adjusted: recorded.adjusted, unaffected: recorded.unaffected, recorded: true }
	const current = props.confirmations?.threads.find(thread => thread.id === threadId)?.outcome
	return current ? { ...current, recorded: false } : undefined
}

// ---- 開影響確認串 ----
const acting = useAction()
const canComment = computed(() => props.viewer.accountId !== undefined && !props.viewer.commentRefused)
const openBody = shallowRef<Record<string, string>>({})
function setOpenBody(category: string, value: string): void {
	openBody.value = { ...openBody.value, [category]: value }
}
/** 每個分類的表單各自挑的額外 mention。 */
const openMentions = shallowRef<Record<string, readonly MentionCandidate[]>>({})
const NO_MENTIONS: readonly MentionCandidate[] = Object.freeze([])
function setOpenMentions(category: string, value: readonly MentionCandidate[]): void {
	openMentions.value = { ...openMentions.value, [category]: value }
}
/** 沒有要確認的資源、卻按了「仍要開確認串」的分類。 */
const optionalOpen = shallowRef<ReadonlySet<string>>(new Set())
const panel = useTemplateRef<HTMLElement>('panel')
/** 打開表單後把焦點放到輸入框：按的連結不見了，焦點不能掉回頁面開頭。 */
async function showOptional(category: string): Promise<void> {
	optionalOpen.value = new Set([...optionalOpen.value, category])
	await nextTick()
	const form = [...(panel.value?.querySelectorAll<HTMLElement>('[data-impact-open-form]') ?? [])].find(element => element.dataset.impactOpenForm === category)
	form?.querySelector<HTMLTextAreaElement>('textarea')?.focus()
}
async function open(category: string): Promise<void> {
	const text = (openBody.value[category] ?? '').trim()
	if (!text) return
	const mentioned = openMentions.value[category] ?? NO_MENTIONS
	const done = await acting.run(() => $fetch(`${props.api}/impact-threads`, { method: 'POST', body: { category, body: text, ...mentionsField(mentioned) } }), t('changeSet.impact.open.failed'))
	if (done !== undefined) {
		feedback.success(t('changeSet.impact.open.done'))
		setOpenBody(category, '')
		setOpenMentions(category, [])
	}
	// 失敗時選擇留著；對象可能已經不是成員或職責（`review.mention_not_found`），重讀候選，不再是候選的由 MentionPicker 拿掉並說明。
	else if (mentioned.length) void props.mentions.refresh()
	await changed()
}

// ---- 確認 ----
const confirming = shallowRef<Readonly<{ id: string; category: string }>>()
const confirmOpen = computed({ get: () => confirming.value !== undefined, set: (value) => { if (!value) confirming.value = undefined } })
/** 確認時寫的說明（選填，27 §2）：記成確認那一則訊息。失敗時留著，換一串確認時清掉。 */
const confirmNote = shallowRef<Readonly<{ thread: string; text: string }>>({ thread: '', text: '' })
function askConfirm(id: string, category: string): void {
	if (confirmNote.value.thread !== id) confirmNote.value = { thread: id, text: '' }
	confirming.value = { id, category }
}
const canConfirm = (category: string) => !props.viewer.finalizeRefused && props.viewer.accountId !== undefined && mayConfirmImpact(category, props.viewer.permissions)
async function confirm(): Promise<void> {
	const target = confirming.value
	const sequence = props.confirmations?.changeSet.writeSequence
	if (!target || sequence === undefined) return
	// 帶我看到的寫入序號（27 §3.1）：變更集在那之後又被寫入時伺服器拒絕，重新讀之後再確認。
	const done = await acting.run(() => $fetch(`${props.threadsApi}/${encodeURIComponent(target.id)}/resolve`, { method: 'POST', body: impactConfirmPayload(sequence, confirmNote.value.text) }), t('changeSet.impact.confirm.failed'))
	if (done !== undefined) {
		feedback.success(t('changeSet.impact.confirm.done'))
		confirmNote.value = { thread: '', text: '' }
	}
	confirming.value = undefined
	await changed()
}

// ---- 行為差異 ----
const tables = computed(() => impact.data.value?.decisionTables)
const lifecycles = computed(() => props.confirmations?.lifecycles ?? impact.data.value?.lifecycles)
const shownLifecycles = computed(() => (lifecycles.value?.changes ?? []).filter(change => change.status !== 'same' || change.digestChanged))
const BEHAVIOR_COLOR = { same: 'neutral', different: 'warning', incomplete: 'warning', not_comparable: 'neutral', unavailable: 'neutral', complete: 'warning' } as const
const refName = (ref: Readonly<{ id: string; key?: string }>) => ref.key ?? ref.id
</script>

<template>
  <section
    ref="panel"
    class="space-y-4 rounded-lg border border-default p-4"
    aria-labelledby="impact-heading"
    data-impact-panel
  >
    <div class="space-y-1">
      <h3
        id="impact-heading"
        tabindex="-1"
        class="text-sm font-semibold text-highlighted"
      >
        {{ t('changeSet.impact.title') }}
      </h3>
      <p class="text-xs text-muted">
        {{ t('changeSet.impact.subtitle') }}
      </p>
      <SectionHelp :text="t('changeSet.impact.description')" />
    </div>

    <!-- 改了哪些節點在「改了什麼」（ChangeSetContent.vue）；這裡只說 Impact 可能不完整的情況。 -->
    <WbLoadError
      v-if="impact.error.value"
      :title="t('changeSet.impact.loadError')"
      :error="impact.error.value"
      @retry="impact.refresh()"
    />
    <p
      v-else-if="impact.data.value?.unknownRefs.length"
      class="text-xs text-warning"
      data-impact-unknown-refs
    >
      {{ t('changeSet.impact.unknownRefs', { n: impact.data.value.unknownRefs.length }, impact.data.value.unknownRefs.length) }}
    </p>
    <!-- 受影響的資源和影響確認 -->
    <WbLoadError
      v-if="threadList.error.value"
      :title="t('changeSet.threads.loadError')"
      :error="threadList.error.value"
      data-impact-threads-error
      @retry="threadList.refresh()"
    />
    <WbLoadError
      v-if="confirmationsError"
      :title="t('changeSet.impact.confirmationsLoadError')"
      :error="confirmationsError"
      @retry="emit('retry')"
    />
    <p
      v-else-if="!groups"
      class="text-xs text-muted"
      role="status"
    >
      {{ t('common.loading') }}
    </p>
    <p
      v-else-if="groups.length === 0"
      class="text-xs text-muted"
      data-impact-empty
    >
      {{ t('changeSet.impact.empty') }}
    </p>
    <div
      v-for="group in groups ?? []"
      v-else
      :key="group.category ?? ''"
      class="space-y-3 border-t border-default pt-3"
      :data-impact-category="group.category ?? ''"
    >
      <div class="flex flex-wrap items-baseline gap-2">
        <h4 class="text-xs font-semibold text-highlighted">
          <template v-if="group.category">
            {{ t('changeSet.impact.category') }}
            <code
              class="font-mono"
              translate="no"
            >{{ group.category }}</code>
          </template>
          <template v-else>
            {{ t('changeSet.impact.noCategory') }}
          </template>
        </h4>
        <span
          class="text-xs"
          :class="impactHeadline(group).key === 'nonePending' ? 'text-success' : 'text-warning'"
          data-impact-pending
          :data-impact-headline="impactHeadline(group).key"
        >{{ headline(group) }}</span>
      </div>
      <UAlert
        v-if="!group.finalizers"
        color="warning"
        variant="subtle"
        icon="i-lucide-user-x"
        :title="group.category ? t('changeSet.impact.noFinalizers') : t('changeSet.impact.noCategoryHelp')"
        data-impact-no-finalizers
      />

      <component
        :is="section.indirect ? 'details' : 'div'"
        v-for="section in attentionSections(group.resources)"
        :key="String(section.indirect)"
        :data-impact-indirect="section.indirect ? '' : undefined"
      >
        <summary
          v-if="section.indirect"
          class="cursor-pointer rounded-sm text-sm text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
        >
          {{ t('changeSet.impact.indirectCount', { n: section.resources.length }, section.resources.length) }}
        </summary>
        <ul
          class="space-y-1.5 text-sm"
          :aria-label="t('changeSet.impact.affected')"
        >
          <li
            v-for="resource in section.resources"
            :key="resource.id"
            class="space-y-0.5"
            :data-impact-resource="resource.id"
            :data-impact-status="resource.status"
            :data-impact-needs="needsConfirmation(resource) ? 'true' : 'false'"
          >
            <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <ImpactNodeLabel
                :id="resource.id"
                :kind="resource.kind"
                :holder="resource.holder"
                :row="rowOf(resource)"
                :names="names"
                :to="resource.deleted ? undefined : nodeLink"
              />
              <UBadge
                :color="STATUS_COLOR[resource.status]"
                variant="subtle"
                size="sm"
                :label="t(`changeSet.impact.status.${resource.status}`)"
              />
              <span
                v-if="resource.deleted"
                class="text-xs text-muted"
              >{{ t('changeSet.impact.deleted') }}</span>
            </div>
            <ul class="ps-4 text-xs text-muted">
              <li
                v-for="cause in resource.causes"
                :key="cause.upstream"
                class="flex flex-wrap items-baseline gap-x-1.5"
                :data-impact-cause="cause.upstream"
              >
                {{ t('changeSet.impact.cause') }}
                <ImpactNodeLabel
                  :id="cause.upstream"
                  :holder="holderOf(cause.upstream)"
                  :row="rowOfId(cause.upstream)"
                  :names="names"
                  :to="nodeLink"
                />
                · {{ t(`changeSet.impact.status.${cause.status}`) }}
                <template v-if="cause.reason">
                  （{{ t(`changeSet.impact.reason.${cause.reason}`) }}）
                </template>
              </li>
            </ul>
          </li>
        </ul>
      </component>
      <!-- 這個變更集也改了的資源不用確認（D149）：只寫數量，展開才列出，不讓它們蓋過要處理的那幾個。 -->
      <details
        v-if="layer.full.value && changedHere(group.resources).length"
        class="group/here text-xs"
        data-impact-changed-here-list
      >
        <summary class="flex min-h-(--wb-target) cursor-pointer list-none items-center gap-1 text-muted">
          <UIcon
            name="i-lucide-chevron-right"
            class="size-4 shrink-0 transition-transform group-open/here:rotate-90"
          />
          {{ t('changeSet.impact.changedHereCount', { n: changedHere(group.resources).length }, changedHere(group.resources).length) }}
        </summary>
        <ul
          class="space-y-1.5 pt-1 text-sm"
          :aria-label="t('changeSet.impact.changedHereList')"
        >
          <li
            v-for="resource in changedHere(group.resources)"
            :key="resource.id"
            class="space-y-0.5"
            :data-impact-resource="resource.id"
            :data-impact-status="resource.status"
            :data-impact-needs="needsConfirmation(resource) ? 'true' : 'false'"
          >
            <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <ImpactNodeLabel
                :id="resource.id"
                :kind="resource.kind"
                :holder="resource.holder"
                :row="rowOf(resource)"
                :names="names"
                :to="resource.deleted ? undefined : nodeLink"
              />
              <UBadge
                :color="STATUS_COLOR[resource.status]"
                variant="subtle"
                size="sm"
                :label="t(`changeSet.impact.status.${resource.status}`)"
              />
              <span
                v-if="resource.deleted"
                class="text-xs text-muted"
              >{{ t('changeSet.impact.deleted') }}</span>
            </div>
            <ul class="ps-4 text-xs text-muted">
              <li
                v-for="cause in resource.causes"
                :key="cause.upstream"
                class="flex flex-wrap items-baseline gap-x-1.5"
                :data-impact-cause="cause.upstream"
              >
                {{ t('changeSet.impact.cause') }}
                <ImpactNodeLabel
                  :id="cause.upstream"
                  :holder="holderOf(cause.upstream)"
                  :row="rowOfId(cause.upstream)"
                  :names="names"
                  :to="nodeLink"
                />
                · {{ t(`changeSet.impact.status.${cause.status}`) }}
                <template v-if="cause.reason">
                  （{{ t(`changeSet.impact.reason.${cause.reason}`) }}）
                </template>
              </li>
            </ul>
          </li>
        </ul>
      </details>

      <!-- 這個分類的影響確認串 -->
      <ul
        v-if="shownThreads(group.threads).length"
        class="space-y-3"
        :aria-label="t('changeSet.impact.threads')"
      >
        <template
          v-for="summary in shownThreads(group.threads)"
          :key="summary.id"
        >
          <li
            class="space-y-2 rounded-md border border-default p-3"
            :data-impact-thread="summary.id"
            :data-impact-thread-state="summary.state"
          >
            <div
              v-if="outcome(summary.id)"
              class="grid gap-3 sm:grid-cols-2"
              data-impact-outcome
            >
              <div
                v-for="list in (['adjusted', 'unaffected'] as const)"
                :key="list"
                class="space-y-1"
                :data-impact-list="list"
              >
                <p class="text-xs font-semibold text-highlighted">
                  {{ t(`changeSet.impact.lists.${list}`, { n: outcome(summary.id)![list].length }) }}
                </p>
                <p
                  v-if="outcome(summary.id)![list].length === 0"
                  class="text-xs text-muted"
                >
                  {{ t('changeSet.impact.lists.none') }}
                </p>
                <ul
                  v-else
                  class="space-y-0.5 text-sm"
                >
                  <li
                    v-for="id in outcome(summary.id)![list]"
                    :key="id"
                    class="flex flex-wrap items-baseline gap-x-2"
                  >
                    <ImpactNodeLabel
                      :id="id"
                      :holder="holderOf(id)"
                      :row="rowOfId(id)"
                      :names="names"
                      :to="nodeLink"
                    />
                    <span
                      v-if="supersededNodes(summary).has(id)"
                      class="text-xs text-warning"
                      data-impact-superseded
                    >{{ t('changeSet.impact.superseded') }}</span>
                  </li>
                </ul>
              </div>
              <p class="text-xs text-muted sm:col-span-2">
                {{ outcome(summary.id)!.recorded ? t('changeSet.impact.lists.recorded') : t('changeSet.impact.lists.current') }}
              </p>
            </div>
            <p
              v-if="threadViews.get(summary.id)?.impact?.reopened"
              class="text-xs text-muted"
              data-impact-reopened
            >
              {{ t('changeSet.impact.reopened', { n: threadViews.get(summary.id)!.impact!.reopened!.modified.length }, threadViews.get(summary.id)!.impact!.reopened!.modified.length) }}
            </p>
            <ul v-if="threadViews.get(summary.id)">
              <ReviewThreadItem
                :thread="threadViews.get(summary.id)!"
                :api="`${threadsApi}/${encodeURIComponent(summary.id)}`"
                :at="at"
                :viewer="viewer"
                :mentions="mentions"
                @changed="changed()"
              />
            </ul>
            <div
              v-if="(summary.state === 'open' || summary.state === 'ready') && group.category"
              class="space-y-1"
            >
              <UButton
                v-if="canConfirm(group.category)"
                size="sm"
                icon="i-lucide-check-check"
                :label="t('changeSet.impact.confirm.button')"
                :disabled="acting.pending.value"
                data-impact-confirm
                @click="askConfirm(summary.id, group.category)"
              />
              <p
                v-else
                class="text-xs text-muted"
                data-impact-confirm-hint
              >
                {{ t('changeSet.impact.confirm.needsFinalize', { category: group.category }) }}
              </p>
            </div>
          </li>
        </template>
      </ul>

      <!-- 沒有要確認的資源時不必開確認串（27 §3.1）：表單收起來，只留一個連結（D449 (5)）。 -->
      <UButton
        v-if="group.category && group.canOpen && canComment && !group.pending && !optionalOpen.has(group.category)"
        size="sm"
        color="neutral"
        variant="link"
        icon="i-lucide-message-circle-plus"
        :label="t('changeSet.impact.open.more')"
        :data-impact-open-more="group.category"
        @click="showOptional(group.category)"
      />
      <form
        v-else-if="group.category && group.canOpen && canComment"
        class="space-y-2"
        :data-impact-open-form="group.category"
        @submit.prevent="open(group.category)"
      >
        <UFormField
          :label="t('changeSet.impact.open.label')"
          :help="t('changeSet.impact.open.help')"
          :name="`impact-open-${group.category}`"
          required
        >
          <UTextarea
            :model-value="openBody[group.category] ?? ''"
            class="w-full"
            :rows="2"
            autoresize
            :maxlength="20000"
            data-impact-open-body
            @update:model-value="setOpenBody(group.category, String($event ?? ''))"
          />
        </UFormField>
        <MentionPicker
          :model-value="openMentions[group.category] ?? NO_MENTIONS"
          :source="mentions"
          :disabled="acting.pending.value"
          :note="t('changeSet.impact.open.mentionsNote')"
          data-impact-open-mentions
          @update:model-value="setOpenMentions(group.category, $event)"
        />
        <UButton
          type="submit"
          size="sm"
          icon="i-lucide-message-circle-plus"
          :label="t('changeSet.impact.open.submit')"
          :disabled="acting.pending.value || !(openBody[group.category] ?? '').trim()"
          data-impact-open-submit
        />
      </form>
    </div>

    <!-- 決策表的行為差異 -->
    <div
      v-if="layer.full.value && tables && (tables.changes.length || tables.truncated.length)"
      class="space-y-2 border-t border-default pt-3"
      data-impact-tables
    >
      <h4 class="text-xs font-semibold text-highlighted">
        {{ t('changeSet.impact.tables.title') }}
      </h4>
      <p class="text-xs text-muted">
        {{ t('changeSet.impact.behaviorNote') }}
      </p>
      <ul class="space-y-2 text-sm">
        <li
          v-for="change in tables.changes"
          :key="change.rule"
          class="space-y-1"
          :data-impact-table="change.rule"
        >
          <div class="flex flex-wrap items-baseline gap-x-2">
            <ImpactNodeLabel
              :id="change.rule"
              kind="rule"
              :names="names"
              :to="nodeLink"
            />
            <UBadge
              :color="BEHAVIOR_COLOR[change.status]"
              variant="subtle"
              size="sm"
              :label="change.status === 'complete' ? t('changeSet.impact.tables.differences', { n: change.differences.length }, change.differences.length) : t(`changeSet.impact.behavior.${change.status}`)"
            />
          </div>
          <ul
            v-if="change.differences.length"
            class="ps-4 text-xs text-muted"
          >
            <li
              v-for="(difference, index) in change.differences"
              :key="index"
              dir="auto"
            >
              {{ difference.shown.join(t('common.listSeparator')) }}：
              {{ difference.before.status === 'decided' ? difference.before.shown : t(`changeSet.impact.tables.outcome.${difference.before.status}`) }}
              → {{ difference.after.status === 'decided' ? difference.after.shown : t(`changeSet.impact.tables.outcome.${difference.after.status}`) }}
            </li>
          </ul>
        </li>
      </ul>
      <p
        v-if="tables.truncated.length"
        class="text-xs text-muted"
      >
        {{ t('changeSet.impact.tables.truncated', { n: tables.truncated.length }) }}
      </p>
    </div>

    <!-- Lifecycle 的行為差異（P1-24） -->
    <div
      v-if="layer.full.value && lifecycles && (shownLifecycles.length || lifecycles.truncated.length)"
      class="space-y-2 border-t border-default pt-3"
      data-impact-lifecycles
    >
      <h4 class="text-xs font-semibold text-highlighted">
        {{ t('changeSet.impact.lifecycles.title') }}
      </h4>
      <p class="text-xs text-muted">
        {{ t('changeSet.impact.behaviorNote') }}
      </p>
      <ul class="space-y-2 text-sm">
        <li
          v-for="change in shownLifecycles"
          :key="change.lifecycle"
          class="space-y-1"
          :data-impact-lifecycle="change.lifecycle"
          :data-impact-lifecycle-status="change.status"
        >
          <div class="flex flex-wrap items-baseline gap-x-2">
            <ImpactNodeLabel
              :id="change.lifecycle"
              kind="lifecycle"
              :names="names"
              :to="nodeLink"
            />
            <UBadge
              :color="BEHAVIOR_COLOR[change.status]"
              variant="subtle"
              size="sm"
              :label="t(`changeSet.impact.behavior.${change.status}`)"
            />
          </div>
          <ul class="ps-4 text-xs text-muted">
            <li v-if="change.status === 'same'">
              {{ t('changeSet.impact.lifecycles.sameButChanged') }}
            </li>
            <li
              v-if="change.witness"
              data-impact-witness
            >
              {{ change.witness.events.length ? t('changeSet.impact.lifecycles.witness') : t('changeSet.impact.lifecycles.witnessInitial') }}
              <code
                v-if="change.witness.events.length"
                class="font-mono"
                translate="no"
              >{{ change.witness.events.map(refName).join(' → ') }}</code>
              ：<code
                class="font-mono"
                translate="no"
              >{{ change.witness.before.states.join(', ') }}</code>
              → <code
                class="font-mono"
                translate="no"
              >{{ change.witness.after.states.join(', ') }}</code>
            </li>
            <li
              v-if="change.anchors?.length"
              data-impact-anchors
            >
              {{ t('changeSet.impact.lifecycles.anchors', { n: change.anchors.length }, change.anchors.length) }}
              <template
                v-for="(anchor, index) in change.anchors"
                :key="index"
              >
                <template v-if="index > 0">
                  {{ t('common.listSeparator') }}
                </template>
                <ImpactNodeLabel
                  :id="anchor.rule"
                  kind="rule"
                  :names="names"
                  :to="nodeLink"
                />
              </template>
            </li>
            <li
              v-if="change.paths && change.paths.changedTotal"
              data-impact-paths
            >
              {{ t('changeSet.impact.lifecycles.paths', { changed: change.paths.changedTotal, blocked: change.paths.blockedTotal }) }}
            </li>
          </ul>
        </li>
      </ul>
      <p
        v-if="lifecycles.truncated.length"
        class="text-xs text-muted"
      >
        {{ t('changeSet.impact.lifecycles.truncated', { n: lifecycles.truncated.length }) }}
      </p>
    </div>

    <ReadingMore
      v-if="hasMoreLayer"
      v-model="layer.expanded.value"
    />

    <WbConfirmDialog
      v-model:open="confirmOpen"
      :title="t('changeSet.impact.confirm.title')"
      :description="t('changeSet.impact.confirm.description')"
      :confirm-label="t('changeSet.impact.confirm.confirm')"
      :pending="acting.pending.value"
      @confirm="confirm"
    >
      <UFormField
        :label="t('changeSet.impact.confirm.noteLabel')"
        :help="t('changeSet.impact.confirm.noteHelp')"
        name="impact-confirm-note"
      >
        <UTextarea
          :model-value="confirmNote.text"
          class="w-full"
          :rows="2"
          autoresize
          :maxlength="20000"
          :disabled="acting.pending.value"
          data-impact-confirm-note
          @update:model-value="confirmNote = { thread: confirmNote.thread, text: String($event ?? '') }"
        />
      </UFormField>
    </WbConfirmDialog>
  </section>
</template>
