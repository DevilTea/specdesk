<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { ChangeSetChanges } from '../../../src/server/projects/impact'
import type { HandoffContextView } from '../../../src/server/projects/handoff'
import type { SemanticOutlineView } from '../../../src/server/projects/semantic-views'
import WbLoadError from '../workbench/WbLoadError.vue'
import WbErrorDescription from '../workbench/WbErrorDescription.vue'
import SpecFindings from '../spec/SpecFindings.vue'
import SpecReached from '../spec/SpecReached.vue'
import ImpactNodeLabel from './ImpactNodeLabel.vue'
import ReadingMore from './ReadingMore.vue'
import SectionHelp from './SectionHelp.vue'
import { useReadingLayer } from '../../composables/useReadingLayer'
import { useResource } from '../../composables/useResource'
import { describeFetchError, type FetchErrorDetails } from '../../utils/fetch-error'
import {
	entryKindKey,
	entryLocation,
	isFresh,
	liveOutline,
	nextBatch,
	READINESS_BATCH_SIZE,
	READINESS_CHANGES_PAGE_SIZE,
	READINESS_CHANGES_PAGES,
	READINESS_OUTLINE_KINDS,
	READINESS_OUTLINE_PAGE_SIZE,
	READINESS_OUTLINE_PAGES,
	readinessGroups,
	readinessProgress,
	readinessScopes,
	summariseReadiness,
	type ReadinessResult,
	type ReadinessScope,
	type ReadinessSeverity,
	type ReadinessSummary,
} from '../../utils/readiness-view'
import type { ReadinessEntry } from '../../../src/platform/handoff/readiness'
import { reachedOf } from '../../utils/spec-claims'
import { outlineNames } from '../../utils/spec-view'

/**
 * 變更集的交接準備度（`readiness`，P1-27；18 §2、§2.1，01 §3 的 G2，11 §7.4，D84、D265）。只在開啟中的變更集顯示，只能讀。
 *
 * - **範圍**：這個變更集改到的 Feature 和 Lifecycle；改到的 Rule、Scenario（包括例子列）算進它們的 Feature，對不到 Feature 的自己當範圍
 *   （`utils/readiness-view.ts` 的 `readinessScopes`）。這個變更集刪掉的 Rule、Scenario 算進還在的 Feature；已刪除的節點不當範圍，只數有幾個。
 *   只因為用到被改的定義而受影響的 Feature 不列，這一點一直寫在說明裡（`indirect`）。打開頁面時讀變更集的語意 diff（`…/changes`，一頁 500 筆、最多 10 頁）和變更集
 *   版本的大綱（Feature、Scenario、Lifecycle，包括已軟刪除的，最多 10 頁），兩者放在同一份讀取裡，記下讀的時候變更集的版本；變更集的版本一變就重新讀。
 *   清單還在讀、或讀到的不是現在的版本時，「檢查」和「重試」都不能按，以免用舊的範圍清單把結果記成新版本的。
 * - **按「檢查」才讀交接**（owner 2026-12-16 決定）：每個範圍各讀一次 `GET …/handoff?scope=…&changeSetId=…`，一個接一個，不並行；
 *   一次最多 {@link READINESS_BATCH_SIZE} 個，還有剩的時候再按一次讀下一批。一個範圍讀失敗只顯示在那個範圍，其他照讀。
 * - **預覽**：來源是開啟中的變更集，交接是預覽、標明「未核准」（D84）。`readiness` 不擋 merge，擋的是正式交接（G2，01 §3）。
 * - **過期**：每一份結果照按下去時範圍清單的版本記；變更集的版本在讀完之後（或一批讀到一半時）變了，結果標成過期、這一批剩下的
 *   不讀，不自動重讀，「檢查」再出現。留言串和 Decision 改了不會改變版本，所以全部讀過之後
 *   仍然可以「重新檢查」（從頭讀）。
 * - 進度和完成用同一個一直在畫面上的 live region（`role="status"`）報讀。
 * - 標題、訊息和留言串 ID 都是資料：只用插值顯示（`<bdi>`）。訊息照 `SpecFindings` 的做法：照介面語言的句子，伺服器的原句收在「詳細資料」。
 */
const props = defineProps<{
	/** `…/change-sets/:id`（讀語意 diff）。 */
	api: string
	/** `…/semantic`（讀大綱）。 */
	semanticApi: string
	/** `…/handoff`。 */
	handoffApi: string
	changeSetId: string
	/** 變更集的版本；變了就重新列範圍，讀過的結果標成過期。 */
	version: string
	/** 語意規格分頁上一個節點的位置。 */
	nodeLink: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()
/** 分層（D449 (2)）：「只算間接影響」和「預覽」這兩段說明是第 3 層。 */
const layer = useReadingLayer()

// ---- 範圍 ----
type ChangedNodes = ChangeSetChanges['nodes'][number][]
type OutlineEntries = SemanticOutlineView['entries'][number][]

async function readChanges(): Promise<Readonly<{ nodes: ChangedNodes; total: number; cut: boolean }>> {
	const nodes: ChangedNodes = []
	let cursor: string | undefined
	let total = 0
	for (let read = 0; read < READINESS_CHANGES_PAGES; read++) {
		const page = await $fetch<ChangeSetChanges>(`${props.api}/changes`, { query: { limit: READINESS_CHANGES_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) }, cache: 'no-store' })
		nodes.push(...page.nodes)
		total = page.total
		cursor = page.nextCursor
		if (cursor === undefined) return { nodes, total, cut: false }
	}
	return { nodes, total, cut: true }
}

async function readOutline(): Promise<Readonly<{ entries: OutlineEntries; cut: boolean }>> {
	const entries: OutlineEntries = []
	let cursor: string | undefined
	for (let read = 0; read < READINESS_OUTLINE_PAGES; read++) {
		const page = await $fetch<SemanticOutlineView>(props.semanticApi, { query: { changeSetId: props.changeSetId, kinds: READINESS_OUTLINE_KINDS.join(','), includeDeleted: 'true', limit: READINESS_OUTLINE_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) }, cache: 'no-store' })
		entries.push(...page.entries)
		cursor = page.nextCursor
		if (cursor === undefined) return { entries, cut: false }
	}
	return { entries, cut: true }
}

/** 語意 diff 和大綱一起讀，記下開始讀的時候變更集的版本（`useResource` 只採用最新一次的結果）。 */
const source = useResource(async () => {
	const version = props.version
	const [changes, outline] = await Promise.all([readChanges(), readOutline()])
	return { version, changes, outline }
}, t('changeSet.readiness.loadError'))

function refreshScopes(): void {
	void source.refresh()
}
onMounted(refreshScopes)
watch(() => [props.api, props.changeSetId, props.version], refreshScopes)

const listing = computed(() => source.data.value ? readinessScopes(source.data.value.changes.nodes, source.data.value.outline.entries) : undefined)
/** 範圍清單是照現在的版本讀完的：只有這時候才能按「檢查」和「重試」。 */
const listingReady = computed(() => source.data.value !== undefined && source.data.value.version === props.version && !source.loading.value)
const listError = computed(() => source.error.value)
const changesCut = computed(() => source.data.value?.changes.cut ? { shown: source.data.value.changes.nodes.length, total: source.data.value.changes.total } : undefined)
// 已刪除的節點照樣只顯示 ID（ImpactNodeLabel 的約定）。
const names = computed(() => outlineNames(liveOutline(source.data.value?.outline.entries ?? [])))

// ---- 檢查 ----
type Result = ReadinessResult<FetchErrorDetails>
const results = shallowRef<ReadonlyMap<string, Result>>(new Map())
const running = shallowRef<Readonly<{ done: number; total: number }>>()
let alive = true
onBeforeUnmount(() => { alive = false })

const scopes = computed(() => listing.value?.scopes ?? [])
const progress = computed(() => readinessProgress(scopes.value, results.value, props.version))
const stale = computed(() => scopes.value.some(scope => results.value.has(scope.id) && !isFresh(results.value.get(scope.id), props.version)))
/** 按下去會讀的：還沒讀、過期或讀失敗的前一批；都讀過了就從頭重讀。 */
const batch = computed(() => {
	const pending = nextBatch(scopes.value, results.value, props.version)
	return pending.length ? pending : scopes.value.slice(0, READINESS_BATCH_SIZE)
})
const buttonLabel = computed(() => {
	if (progress.value.remaining === 0) return t('changeSet.readiness.checkAgain')
	if (progress.value.fresh > 0) return t('changeSet.readiness.checkNext', { n: batch.value.length }, batch.value.length)
	return t('changeSet.readiness.check')
})
const canRead = computed(() => listingReady.value && running.value === undefined)

/** live region 的文字：列範圍中、檢查中、還剩幾個或都檢查過了。 */
const statusText = computed(() => {
	if (listError.value) return ''
	if (!listingReady.value) return t('changeSet.readiness.listing')
	if (running.value) return t('changeSet.readiness.progress', { done: running.value.done, total: running.value.total })
	if (scopes.value.length === 0) return ''
	if (progress.value.remaining === 0) return t('changeSet.readiness.allChecked', { n: scopes.value.length }, scopes.value.length)
	if (progress.value.fresh > 0 || progress.value.stale > 0) return t('changeSet.readiness.remaining', { n: progress.value.remaining }, progress.value.remaining)
	return ''
})

/** `version` 是範圍清單讀到的版本：結果照它記，讀的途中版本變了時結果就是過期的。 */
async function readOne(scope: ReadinessScope, version: string): Promise<Result> {
	try {
		// 還有主張沒算完時，伺服器等到 40 秒才回 409（D499）。`$fetch` 預設會把 409 的 GET 自動再送一次，人就要等兩倍的時間才看到原因，所以不自動重試。
		const context = await $fetch<HandoffContextView>(props.handoffApi, { query: { scope: scope.id, changeSetId: props.changeSetId }, cache: 'no-store', retry: false })
		return { version, readiness: context.readiness }
	}
	catch (cause) {
		return { version, error: describeFetchError(cause, t('changeSet.readiness.scopeError')) }
	}
}

function store(id: string, result: Result): void {
	const next = new Map(results.value)
	next.set(id, result)
	results.value = next
}

async function check(): Promise<void> {
	if (!canRead.value) return
	const list = batch.value
	const version = props.version
	if (!list.length) return
	// 全部讀過、按的是「重新檢查」：清掉舊的結果，從頭讀。
	if (progress.value.remaining === 0) results.value = new Map()
	running.value = { done: 0, total: list.length }
	try {
		// 一個接一個讀（不並行）：交接每次從來源重算，一次讀很多會讓服務忙不過來。
		for (const [index, scope] of list.entries()) {
			// 版本變了：這一批的範圍來自舊的清單，剩下的不讀（不自動重讀，等人照新的清單再按）。
			if (props.version !== version) return
			const result = await readOne(scope, version)
			if (!alive) return
			store(scope.id, result)
			running.value = { done: index + 1, total: list.length }
		}
	}
	finally {
		running.value = undefined
	}
}

async function retry(scope: ReadinessScope): Promise<void> {
	if (!canRead.value) return
	running.value = { done: 0, total: 1 }
	try {
		const result = await readOne(scope, props.version)
		if (alive) store(scope.id, result)
	}
	finally {
		running.value = undefined
	}
}

// ---- 展開 ----
const expanded = shallowRef<ReadonlySet<string>>(new Set())
function toggle(id: string): void {
	const next = new Set(expanded.value)
	if (next.has(id)) next.delete(id)
	else next.add(id)
	expanded.value = next
}
const entriesId = (id: string) => `readiness-entries-${id}`

/** SpecFindings 的一筆：`code` 是診斷的代碼（照介面語言的句子依它）。 */
type EntryFinding = ReadinessEntry & Readonly<{ code: string; location: ReturnType<typeof entryLocation> }>
type Row = Readonly<{
	scope: ReadinessScope
	state: 'unchecked' | 'stale' | 'error' | 'checked'
	result?: Result
	summary?: ReadinessSummary
	groups: readonly Readonly<{ severity: ReadinessSeverity; entries: readonly EntryFinding[] }>[]
}>
const rows = computed((): readonly Row[] => scopes.value.map((scope) => {
	const result = results.value.get(scope.id)
	if (result === undefined) return { scope, state: 'unchecked', groups: [] }
	const state = !isFresh(result, props.version) ? 'stale' : 'error' in result ? 'error' : 'checked'
	if ('error' in result) return { scope, state, result, groups: [] }
	const groups = readinessGroups(result.readiness).map(group => ({ severity: group.severity, entries: group.entries.map(entry => ({ ...entry, code: entry.finding.code, location: entryLocation(entry) })) }))
	return { scope, state, result, summary: summariseReadiness(result.readiness), groups }
}))
const kindLabel = (scope: ReadinessScope) => t(`spec.kind.${scope.kind}`)
</script>

<template>
  <section
    class="space-y-3 rounded-lg border border-default p-4"
    aria-labelledby="readiness-heading"
    data-readiness-panel
  >
    <div class="space-y-1">
      <h3
        id="readiness-heading"
        class="text-sm font-semibold text-highlighted"
      >
        {{ t('changeSet.readiness.title') }}
      </h3>
      <p class="text-xs text-muted">
        {{ t('changeSet.readiness.subtitle') }}
      </p>
      <SectionHelp :text="t('changeSet.readiness.description')" />
      <p
        v-if="layer.full.value"
        class="text-xs text-muted"
        data-readiness-indirect
      >
        {{ t('changeSet.readiness.indirect') }}
      </p>
      <p
        v-if="layer.full.value"
        class="text-xs text-muted"
        role="note"
        data-readiness-preview
      >
        {{ t('changeSet.readiness.preview') }}
      </p>
    </div>

    <!-- 一直在畫面上的 live region：列範圍、檢查的進度和完成都在這裡報讀；沒有內容時只留給輔助技術。 -->
    <p
      class="text-xs text-muted"
      :class="statusText ? '' : 'sr-only'"
      role="status"
      data-readiness-status
    >
      {{ statusText }}
    </p>

    <WbLoadError
      v-if="listError"
      :title="t('changeSet.readiness.loadError')"
      :error="listError"
      @retry="refreshScopes()"
    />
    <template v-else-if="listing">
      <p
        v-if="listing.deleted"
        class="text-xs text-muted"
        data-readiness-deleted
      >
        {{ t('changeSet.readiness.deleted', { n: listing.deleted }, listing.deleted) }}
      </p>
      <p
        v-if="changesCut"
        class="text-xs text-warning"
        data-readiness-changes-cut
      >
        {{ t('changeSet.readiness.changesCut', { shown: changesCut.shown, total: changesCut.total }) }}
      </p>
      <p
        v-if="source.data.value?.outline.cut"
        class="text-xs text-warning"
        data-readiness-outline-cut
      >
        {{ t('changeSet.readiness.outlineCut') }}
      </p>

      <p
        v-if="scopes.length === 0"
        class="text-xs text-muted"
        data-readiness-empty
      >
        {{ t('changeSet.readiness.empty') }}
      </p>
      <template v-else>
        <div class="flex flex-wrap items-center gap-2">
          <UButton
            size="sm"
            icon="i-lucide-list-checks"
            :label="buttonLabel"
            :disabled="!canRead"
            :loading="!listingReady"
            data-readiness-check
            @click="check()"
          />
          <span
            v-if="scopes.length > READINESS_BATCH_SIZE"
            class="text-xs text-muted"
            data-readiness-batch-note
          >{{ t('changeSet.readiness.batchNote', { n: READINESS_BATCH_SIZE }, READINESS_BATCH_SIZE) }}</span>
        </div>
        <UAlert
          v-if="stale"
          color="warning"
          variant="subtle"
          icon="i-lucide-history"
          :title="t('changeSet.readiness.stale')"
          data-readiness-stale
        />

        <h4 class="text-xs font-semibold text-highlighted">
          {{ t('changeSet.readiness.scopes', { n: scopes.length }, scopes.length) }}
        </h4>
        <ul
          class="divide-y divide-default text-sm"
          :aria-label="t('changeSet.readiness.scopes', { n: scopes.length }, scopes.length)"
          data-readiness-scopes
        >
          <li
            v-for="row in rows"
            :key="row.scope.id"
            class="space-y-2 py-2"
            :data-readiness-scope="row.scope.id"
            :data-readiness-scope-kind="row.scope.kind"
            :data-readiness-state="row.state"
          >
            <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span class="shrink-0 text-xs text-muted">{{ kindLabel(row.scope) }}</span>
              <NuxtLink
                :to="nodeLink(row.scope.id)"
                class="inline-flex min-h-(--wb-target) min-w-0 items-center break-words text-primary underline-offset-2 hover:underline"
                data-readiness-scope-link
              >
                <bdi
                  v-if="row.scope.title !== undefined"
                  data-readiness-scope-title
                >{{ row.scope.title }}</bdi>
                <code
                  v-else
                  class="font-mono text-xs break-all"
                  translate="no"
                >{{ row.scope.id }}</code>
              </NuxtLink>
              <span
                v-if="row.scope.rules"
                class="text-xs text-muted"
              >{{ t('changeSet.readiness.viaRules', { n: row.scope.rules }, row.scope.rules) }}</span>
              <span
                v-if="row.scope.scenarios"
                class="text-xs text-muted"
              >{{ t('changeSet.readiness.viaScenarios', { n: row.scope.scenarios }, row.scope.scenarios) }}</span>
            </div>

            <p
              v-if="row.state === 'unchecked'"
              class="text-xs text-muted"
              data-readiness-unchecked
            >
              {{ t('changeSet.readiness.notChecked') }}
            </p>
            <UBadge
              v-if="row.state === 'stale'"
              color="warning"
              variant="subtle"
              size="sm"
              icon="i-lucide-history"
              :label="t('changeSet.readiness.staleBadge')"
              data-readiness-stale-badge
            />
            <!-- 不用 WbLoadError：範圍清單還在讀、或不是現在的版本時，「重試」要能停用。 -->
            <UAlert
              v-if="row.result && 'error' in row.result"
              color="error"
              variant="subtle"
              icon="i-lucide-circle-alert"
              role="alert"
              :title="t('changeSet.readiness.scopeError')"
              :actions="[{ label: t('common.retry'), color: 'neutral', variant: 'outline', disabled: !canRead, loading: !listingReady, onClick: () => { void retry(row.scope) } }]"
              data-load-error
              data-readiness-scope-error
            >
              <template #description>
                <WbErrorDescription
                  :headline="t('changeSet.readiness.scopeError')"
                  :diagnostics="row.result.error.diagnostics"
                  :status-code="row.result.error.statusCode"
                />
              </template>
            </UAlert>
            <template v-else-if="row.summary">
              <div class="flex flex-wrap items-center gap-2">
                <span
                  class="inline-flex items-center gap-1 text-xs font-medium"
                  :class="row.summary.blocking ? 'text-error' : 'text-muted'"
                  data-readiness-blocking-count
                  :data-count="row.summary.blocking"
                >
                  <UIcon
                    :name="row.summary.blocking ? 'i-lucide-octagon-x' : 'i-lucide-circle-check'"
                    class="size-4 shrink-0"
                  />
                  {{ t('changeSet.readiness.blockingCount', { n: row.summary.blocking }, row.summary.blocking) }}
                </span>
                <span
                  class="inline-flex items-center gap-1 text-xs text-muted"
                  data-readiness-advisory-count
                  :data-count="row.summary.advisory"
                >
                  <UIcon
                    name="i-lucide-info"
                    class="size-4 shrink-0"
                  />
                  {{ t('changeSet.readiness.advisoryCount', { n: row.summary.advisory }, row.summary.advisory) }}
                </span>
                <span
                  v-if="row.summary.waived"
                  class="text-xs text-muted"
                  data-readiness-waived-count
                >{{ t('changeSet.readiness.waivedCount', { n: row.summary.waived }, row.summary.waived) }}</span>
                <button
                  v-if="row.groups.length"
                  type="button"
                  class="inline-flex min-h-(--wb-target) items-center gap-1 rounded-sm px-1 text-xs text-primary underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  :aria-expanded="expanded.has(row.scope.id) ? 'true' : 'false'"
                  :aria-controls="expanded.has(row.scope.id) ? entriesId(row.scope.id) : undefined"
                  data-readiness-toggle
                  @click="toggle(row.scope.id)"
                >
                  <UIcon
                    :name="expanded.has(row.scope.id) ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
                    class="size-4 shrink-0"
                  />
                  {{ expanded.has(row.scope.id) ? t('changeSet.readiness.hideEntries') : t('changeSet.readiness.showEntries') }}
                </button>
              </div>

              <div
                v-if="expanded.has(row.scope.id)"
                :id="entriesId(row.scope.id)"
                class="space-y-3 ps-6"
                data-readiness-entries
              >
                <div
                  v-for="group in row.groups"
                  :key="group.severity"
                  class="space-y-1"
                  :data-readiness-group="group.severity"
                >
                  <h5 class="inline-flex items-center gap-1 text-xs font-semibold text-highlighted">
                    <UIcon
                      :name="group.severity === 'blocking' ? 'i-lucide-octagon-x' : 'i-lucide-info'"
                      class="size-4 shrink-0"
                      :class="group.severity === 'blocking' ? 'text-error' : 'text-muted'"
                    />
                    {{ t(`changeSet.readiness.group.${group.severity}`, { n: group.entries.length }, group.entries.length) }}
                  </h5>
                  <p class="text-xs text-muted">
                    {{ t(`changeSet.readiness.groupHint.${group.severity}`) }}
                  </p>
                  <SpecFindings :findings="group.entries">
                    <template #default="{ finding: entry }">
                      <div
                        class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
                        :data-readiness-entry="entry.code"
                        :data-readiness-entry-kind="entry.kind"
                        :data-readiness-entry-severity="group.severity"
                      >
                        <UBadge
                          :color="group.severity === 'blocking' ? 'error' : 'neutral'"
                          variant="subtle"
                          size="sm"
                          :label="t(`changeSet.readiness.kind.${entryKindKey(entry.kind)}`)"
                          data-readiness-entry-kind-label
                        />
                        <template v-if="entry.location">
                          <span class="text-muted">{{ t('changeSet.readiness.on') }}</span>
                          <ImpactNodeLabel
                            v-if="'node' in entry.location"
                            :id="entry.location.node"
                            :names="names"
                            :to="nodeLink"
                          />
                          <!-- 不屬於節點的項目（D483 (5)）只有檔名：照原樣顯示，不翻譯。 -->
                          <bdi
                            v-else
                            class="font-mono text-muted break-all"
                            translate="no"
                            data-readiness-entry-file
                          >{{ entry.location.file }}</bdi>
                        </template>
                        <template v-if="entry.waiver !== undefined">
                          <UBadge
                            color="neutral"
                            variant="outline"
                            size="sm"
                            icon="i-lucide-shield-check"
                            :label="t('changeSet.readiness.waiver')"
                            data-readiness-entry-waiver
                          />
                          <bdi
                            class="font-mono text-muted break-all"
                            translate="no"
                            data-readiness-entry-waiver-id
                          >{{ entry.waiver }}</bdi>
                        </template>
                        <template v-if="entry.thread !== undefined">
                          <UBadge
                            color="neutral"
                            variant="outline"
                            size="sm"
                            icon="i-lucide-message-square"
                            :label="t('changeSet.readiness.thread')"
                            data-readiness-entry-thread
                          />
                          <bdi
                            class="font-mono text-muted break-all"
                            translate="no"
                            data-readiness-entry-thread-id
                          >{{ entry.thread }}</bdi>
                        </template>
                      </div>
                      <SpecReached :items="reachedOf(entry.finding)" />
                    </template>
                  </SpecFindings>
                </div>
              </div>
            </template>
          </li>
        </ul>
      </template>
    </template>
    <!-- 和其他區塊一樣放在區塊最下面。 -->
    <ReadingMore v-model="layer.expanded.value" />
  </section>
</template>
