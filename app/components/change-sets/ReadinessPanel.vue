<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { ChangeSetImpact } from '../../../src/server/projects/impact'
import type { HandoffContextView } from '../../../src/server/projects/handoff'
import type { SemanticOutlineView } from '../../../src/server/projects/semantic-views'
import WbLoadError from '../workbench/WbLoadError.vue'
import SpecFindings from '../spec/SpecFindings.vue'
import ImpactNodeLabel from './ImpactNodeLabel.vue'
import { useResource } from '../../composables/useResource'
import { describeFetchError, type FetchErrorDetails } from '../../utils/fetch-error'
import {
	entryKindKey,
	isFresh,
	nextBatch,
	READINESS_BATCH_SIZE,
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
import { outlineNames } from '../../utils/spec-view'

/**
 * 變更集的交接準備度（`readiness`，P1-27；18 §2、§2.1，01 §3 的 G2，11 §7.4，D84、D265）。只在開啟中的變更集顯示，只能讀。
 *
 * - **範圍**：這個變更集改到的 Feature 和 Lifecycle；改到的 Rule、Scenario 算進它們的 Feature，對不到 Feature 的自己當範圍
 *   （`utils/readiness-view.ts`）。打開頁面時讀 Impact 的出發點（`…/impact`，第一頁一筆受影響的資源就夠，出發點不分頁、最多 500 個）和
 *   變更集版本的大綱（Feature、Scenario、Lifecycle，最多 10 頁），變更集的版本一變就重新讀。
 * - **按「檢查」才讀交接**（owner 2026-12-16 決定）：每個範圍各讀一次 `GET …/handoff?scope=…&changeSetId=…`，一個接一個，不並行；
 *   一次最多 {@link READINESS_BATCH_SIZE} 個，還有剩的時候再按一次讀下一批。一個範圍讀失敗只顯示在那個範圍，其他照讀。
 * - **預覽**：來源是開啟中的變更集，交接是預覽、標明「未核准」（D84）。`readiness` 不擋 merge，擋的是正式交接（G2，01 §3）。
 * - **過期**：變更集的版本在讀完之後變了，結果標成過期，不自動重讀，「檢查」再出現。留言串和 Decision 改了不會改變版本，所以全部讀過之後
 *   仍然可以「重新檢查」（從頭讀）。
 * - 標題和訊息都是資料：只用插值顯示（`<bdi>`）。訊息照 `SpecFindings` 的做法：照介面語言的句子，伺服器的原句收在「詳細資料」。
 */
const props = defineProps<{
	/** `…/change-sets/:id`（讀 Impact）。 */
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

// ---- 範圍 ----
/** 出發點不分頁（最多 500 個）；受影響的資源用不到，只要一筆。 */
const impact = useResource(() => $fetch<ChangeSetImpact>(`${props.api}/impact`, { query: { limit: 1 }, cache: 'no-store' }), t('changeSet.readiness.loadError'))
const outline = useResource(async () => {
	const entries: SemanticOutlineView['entries'][number][] = []
	let cursor: string | undefined
	for (let read = 0; read < READINESS_OUTLINE_PAGES; read++) {
		const page = await $fetch<SemanticOutlineView>(props.semanticApi, { query: { changeSetId: props.changeSetId, kinds: READINESS_OUTLINE_KINDS.join(','), limit: READINESS_OUTLINE_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) }, cache: 'no-store' })
		entries.push(...page.entries)
		cursor = page.nextCursor
		if (cursor === undefined) return { entries, truncated: false }
	}
	return { entries, truncated: true }
}, t('changeSet.readiness.loadError'))

function refreshScopes(): void {
	void impact.refresh()
	void outline.refresh()
}
onMounted(refreshScopes)
watch(() => [props.api, props.changeSetId, props.version], refreshScopes)

const listing = computed(() => impact.data.value && outline.data.value ? readinessScopes(impact.data.value.sources, outline.data.value.entries) : undefined)
const listError = computed(() => impact.error.value ?? outline.error.value)
const sourcesCut = computed(() => impact.data.value && impact.data.value.totalSources > impact.data.value.sources.length ? impact.data.value : undefined)
const names = computed(() => outlineNames(outline.data.value?.entries ?? []))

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

async function readOne(scope: ReadinessScope): Promise<Result> {
	const version = props.version
	try {
		const context = await $fetch<HandoffContextView>(props.handoffApi, { query: { scope: scope.id, changeSetId: props.changeSetId }, cache: 'no-store' })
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
	if (running.value) return
	const list = batch.value
	if (!list.length) return
	// 全部讀過、按的是「重新檢查」：清掉舊的結果，從頭讀。
	if (progress.value.remaining === 0) results.value = new Map()
	running.value = { done: 0, total: list.length }
	try {
		// 一個接一個讀（不並行）：交接每次從來源重算，一次讀很多會讓服務忙不過來。
		for (const [index, scope] of list.entries()) {
			const result = await readOne(scope)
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
	if (running.value) return
	running.value = { done: 0, total: 1 }
	try {
		const result = await readOne(scope)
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
type EntryFinding = ReadinessEntry & Readonly<{ code: string }>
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
	const groups = readinessGroups(result.readiness).map(group => ({ severity: group.severity, entries: group.entries.map(entry => ({ ...entry, code: entry.finding.code })) }))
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
        {{ t('changeSet.readiness.description') }}
      </p>
      <p
        class="text-xs text-muted"
        role="note"
        data-readiness-preview
      >
        {{ t('changeSet.readiness.preview') }}
      </p>
    </div>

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
        v-if="sourcesCut"
        class="text-xs text-warning"
        data-readiness-sources-cut
      >
        {{ t('changeSet.readiness.sourcesCut', { shown: sourcesCut.sources.length, total: sourcesCut.totalSources }) }}
      </p>
      <p
        v-if="outline.data.value?.truncated"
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
            :disabled="running !== undefined"
            data-readiness-check
            @click="check()"
          />
          <span class="text-xs text-muted">{{ t('changeSet.readiness.batchNote', { n: READINESS_BATCH_SIZE }, READINESS_BATCH_SIZE) }}</span>
        </div>
        <p
          v-if="running"
          class="text-xs text-muted"
          role="status"
          data-readiness-progress
        >
          {{ t('changeSet.readiness.progress', { done: running.done, total: running.total }) }}
        </p>
        <p
          v-else-if="progress.remaining > 0 && (progress.fresh > 0 || progress.stale > 0)"
          class="text-xs text-muted"
          role="status"
          data-readiness-remaining
        >
          {{ t('changeSet.readiness.remaining', { n: progress.remaining }, progress.remaining) }}
        </p>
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
                class="min-w-0 break-words text-primary underline-offset-2 hover:underline"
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
            <WbLoadError
              v-if="row.result && 'error' in row.result"
              :title="t('changeSet.readiness.scopeError')"
              :error="row.result.error"
              data-readiness-scope-error
              @retry="retry(row.scope)"
            />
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
                        <span class="text-muted">{{ t('changeSet.readiness.on') }}</span>
                        <ImpactNodeLabel
                          :id="entry.finding.node"
                          :names="names"
                          :to="nodeLink"
                        />
                        <UBadge
                          v-if="entry.waiver !== undefined"
                          color="neutral"
                          variant="outline"
                          size="sm"
                          icon="i-lucide-shield-check"
                          :label="t('changeSet.readiness.waiver')"
                          data-readiness-entry-waiver
                        />
                        <UBadge
                          v-if="entry.thread !== undefined"
                          color="neutral"
                          variant="outline"
                          size="sm"
                          icon="i-lucide-message-square"
                          :label="t('changeSet.readiness.thread')"
                          data-readiness-entry-thread
                        />
                      </div>
                    </template>
                  </SpecFindings>
                </div>
              </div>
            </template>
          </li>
        </ul>
      </template>
    </template>
    <p
      v-else
      class="text-xs text-muted"
      role="status"
    >
      {{ t('common.loading') }}
    </p>
  </section>
</template>
