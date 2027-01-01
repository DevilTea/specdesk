<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { definePageMeta, navigateTo, useI18n, useRoute } from '#imports'
import type { RoleView } from '../../../../src/platform/projects/service'
import type { BranchOverview } from '../../../../src/server/projects/branch-merges'
import type { OutlineEntryView, SemanticOutlineView } from '../../../../src/server/projects/semantic-views'
import ReviewThreadsPanel from '../../../components/change-sets/ReviewThreadsPanel.vue'
import SpecNodeView from '../../../components/spec/SpecNodeView.vue'
import SpecOutlineTree from '../../../components/spec/SpecOutlineTree.vue'
import SpecRelationGraph from '../../../components/spec/SpecRelationGraph.vue'
import SpecTraceabilityMatrix from '../../../components/spec/SpecTraceabilityMatrix.vue'
import WbLoadError from '../../../components/workbench/WbLoadError.vue'
import { useAccess } from '../../../composables/useAccess'
import { useMentionCandidates } from '../../../composables/useMentionCandidates'
import { useProject } from '../../../composables/useProject'
import { useResource } from '../../../composables/useResource'
import { useSpecSectionOpen } from '../../../composables/useSpecSections'
import { useSpecMode } from '../../../composables/useSpecMode'
import { provideSpecThreadPins } from '../../../composables/useSpecThreadPins'
import { diagnosticText } from '../../../utils/diagnostic-copy'
import { THREAD_NODE_KINDS, type ThreadViewer } from '../../../utils/review-threads'
import { buildOutlineTree, outlineNames, type SpecSource } from '../../../utils/spec-view'

/**
 * 語意規格畫面（P1-26、W-03i1；11 §6〔共識：D116、D142、D264、D265、D312〕）：大綱樹、節點檢視、追溯矩陣、局部關聯圖。所有成員都看得到
 * （D122）；唯讀（D9：規格內容由 Agent 透過 MCP 撰寫）。
 *
 * - **讀哪裡**（D84）：一條長期分支（服務最近一次從遠端更新時的位置），或一個開啟中的變更集（預覽，從變更集的詳細頁進來）。沒有指定時
 *   是新變更集的預設目標分支（D83），沒有就是第一條長期分支。畫面一律寫出看的是哪一份和它的 commit。
 * - 看哪裡、哪個檢視、哪個節點、矩陣的篩選都放在網址上（`branch`、`changeSetId`、`view`、`node`、`feature`），連結可以直接貼給別人。
 * - 名稱和內容是資料，只用插值顯示（`<bdi>`），不當 HTML。
 * - **節點上的留言串**（D422；27 §3）：節點標題和例子表每一列上有留言 pin（D435 (7)）：有還開著的串時寫出幾串，沒有時滑過才出現
 *   開留言串的圖示。點了在側邊打開那個目標的面板（和變更集頁用同一個，`ReviewThreadsPanel.vue`），成員可以在那裡開留言串、選阻擋性
 *   或只是建議。留言時看的版本是畫面在看的那一份（`at`）。
 * - **版面**：這一頁用滿內容區的寬度（`projectWidth: 'full'`），大綱、矩陣和關係圖才有空間；文字段落限制在 DESIGN.md 的行寬
 *   （`max-w-measure`；有框的提示方塊，和在一列裡撐開把後面的東西推到右邊的段落（`flex-1`，例如來源框的說明）除外）。寬螢幕（`lg` 以上）的大綱固定在畫面上，節點捲到下面還看得到自己在哪；大綱可以收合，收合的選擇記在瀏覽器。
 */
definePageMeta({ projectWidth: 'full' })

const { t } = useI18n()
const route = useRoute()
const context = useProject()
const access = useAccess()

const query = (name: string): string | undefined => {
	const value = route.query[name]
	return typeof value === 'string' && value !== '' ? value : undefined
}
const changeSetId = computed(() => query('changeSetId'))
const branchQuery = computed(() => query('branch'))
const mode = computed<'outline' | 'matrix'>(() => query('view') === 'matrix' ? 'matrix' : 'outline')
const nodeId = computed(() => query('node'))
const { reading } = useSpecMode()
/** 閱讀模式的關聯圖收著，按了才展開；換了節點就收起來。 */
const relationsOpen = shallowRef(false)
watch(nodeId, () => { relationsOpen.value = false })
const feature = computed(() => query('feature'))

// ---- 來源 ----
const branches = useResource(() => $fetch<BranchOverview>(context.api('/branches'), { cache: 'no-store' }), t('spec.source.loadError'))
onMounted(() => { void branches.refresh() })
const longLived = computed(() => (branches.data.value?.branches ?? []).filter(branch => branch.longLived).map(branch => branch.name))
/** 沒指定時看哪一條：新變更集的預設目標分支（D83；它得是遠端上有的長期分支），否則第一條長期分支。 */
const initialBranch = computed(() => {
	const preferred = branches.data.value?.defaultTarget
	return preferred !== undefined && longLived.value.includes(preferred) ? preferred : longLived.value[0]
})
const source = computed<SpecSource | undefined>(() => {
	if (changeSetId.value) return { changeSetId: changeSetId.value }
	const branch = branchQuery.value ?? initialBranch.value
	return branch === undefined ? undefined : { branch }
})
const sourceKey = computed(() => !source.value ? '' : 'branch' in source.value ? `branch:${source.value.branch}` : `change-set:${source.value.changeSetId}`)
const branchName = computed(() => source.value && 'branch' in source.value ? source.value.branch : undefined)

// 預覽變更集時顯示它的標題（讀不到時只是不顯示標題）。
const changeSet = useResource(async () => changeSetId.value
	? (await $fetch<{ changeSet: { id: string; title: string; state: string } }>(context.api(`/change-sets/${encodeURIComponent(changeSetId.value)}`), { cache: 'no-store' })).changeSet
	: undefined, t('changeSet.loadError'))
watch(changeSetId, () => { void changeSet.refresh() }, { immediate: true })
const changeSetTitle = computed(() => changeSet.data.value?.id === changeSetId.value ? changeSet.data.value?.title : undefined)
/** 留言串只能在長期分支或開著的變更集上開（已 merge、已放棄的變更集的預覽只能看）；變更集還沒讀到時先不給開。 */
const threadsOpenable = computed(() => !changeSetId.value || (changeSet.data.value?.id === changeSetId.value && changeSet.data.value.state === 'open'))

// ---- 大綱 ----
/** 一頁 500 筆，最多讀這麼多頁；還有更多時畫面寫出來，不假裝是全部。 */
const OUTLINE_PAGES = 10
/** 讀到一半來源往前走了，最多重讀幾次。 */
const OUTLINE_RETRIES = 2
type Outline = Readonly<{ key: string; entries: readonly OutlineEntryView[]; chapters: SemanticOutlineView['chapters']; gitCommit: string; diagnostics: SemanticOutlineView['diagnostics']; truncated: boolean }>
const outline = useResource(async (): Promise<Outline | undefined> => {
	const at = source.value
	const key = sourceKey.value
	if (!at) return undefined
	// 每一頁都是重新讀一次來源：來源在兩頁之間往前走了就整份重讀，不把兩個 commit 的內容接在一起。
	for (let attempt = 0; ; attempt += 1) {
		const entries: OutlineEntryView[] = []
		const diagnostics: SemanticOutlineView['diagnostics'][number][] = []
		let gitCommit: string | undefined
		let chapters: SemanticOutlineView['chapters'] = []
		let cursor: string | undefined
		let moved = false
		for (let page = 0; page < OUTLINE_PAGES; page += 1) {
			const part = await $fetch<SemanticOutlineView>(context.api('/semantic'), { query: { ...at, limit: 500, ...(cursor ? { cursor } : {}) }, cache: 'no-store' })
			if (gitCommit !== undefined && part.gitCommit !== gitCommit) {
				moved = true
				break
			}
			entries.push(...part.entries)
			diagnostics.push(...part.diagnostics)
			gitCommit = part.gitCommit
			// 每一頁的章清單相同（同一個 commit）。
			chapters = part.chapters ?? []
			cursor = part.nextCursor
			if (!cursor) break
		}
		if (!moved) return { key, entries, chapters, gitCommit: gitCommit ?? '', diagnostics, truncated: cursor !== undefined }
		// 一直讀不到同一個 commit 的完整一份：當成這次讀取失敗（畫面有「重試」），不拿半份出來顯示。
		if (attempt >= OUTLINE_RETRIES) throw new Error('The source kept moving while the outline was read.')
	}
}, t('spec.outline.loadError'))
watch(sourceKey, () => { void outline.refresh() }, { immediate: true })

/** 換來源時 `useResource` 會留著上一份：只顯示現在這個來源的大綱。 */
const current = computed(() => outline.data.value?.key === sourceKey.value ? outline.data.value : undefined)
const entries = computed(() => current.value?.entries ?? [])
const tree = computed(() => buildOutlineTree(entries.value, current.value?.chapters ?? []))
/** 讀取失敗，而且沒有正在重讀。 */
const outlineFailed = computed(() => outline.error.value !== undefined && !outline.loading.value)
const names = computed(() => outlineNames(entries.value))

/**
 * 畫面上寫的 commit 是大綱那一次讀的；節點、關聯圖、矩陣各自讀，讀到別的 commit（來源往前走了）時重讀大綱，那幾塊再跟著對齊
 * （`useSpecCommit`）。同一個 commit 只追一次。
 */
let chased: string | undefined
watch(sourceKey, () => { chased = undefined })
function onShownCommit(gitCommit: string): void {
	if (!current.value || current.value.gitCommit === gitCommit || chased === gitCommit) return
	chased = gitCommit
	void outline.refresh()
}

// ---- 節點上的留言串（D422）----
const threadViewer = computed<ThreadViewer>(() => ({
	accountId: context.membership.value ? access.account.value?.id : undefined,
	permissions: context.membership.value?.permissions ?? [],
	commentRefused: Boolean(context.refusal('content.comment')),
	finalizeRefused: Boolean(context.refusal('thread.finalize')),
}))
/**
 * 留言 pin（D435 (7)）：節點和例子列上還開著的留言串有幾串，讀這個節點的清單（D382：含它例子列上的）來數。點 pin 在側邊打開那個目標的
 * 留言串面板；面板有改變或關起來時重數。讀不到時 pin 照舊，錯誤由面板顯示。
 */
type PinListing = Readonly<{ threads: readonly Readonly<{ kind: string; anchor: Readonly<Record<string, string>> }>[]; nextCursor?: string }>
const PIN_WHOLE = '@node'
const PIN_PAGES = 10
const pinCounts = shallowRef<ReadonlyMap<string, number>>(new Map())
let pinsRead = 0
async function readPins(): Promise<void> {
	const id = nodeId.value
	const read = ++pinsRead
	if (!id || !source.value) {
		pinCounts.value = new Map()
		return
	}
	const counts = new Map<string, number>()
	const add = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1)
	let cursor: string | undefined
	try {
		for (let page = 0; page < PIN_PAGES; page++) {
			const found = await $fetch<PinListing>(context.api('/review-threads'), { query: { anchorKind: 'node', anchorId: id, states: 'open,ready', limit: 100, ...(cursor === undefined ? {} : { cursor }) }, cache: 'no-store' })
			for (const thread of found.threads.filter(item => item.kind === 'review')) {
				add(PIN_WHOLE)
				if (thread.anchor.row) add(thread.anchor.row)
			}
			cursor = found.nextCursor
			if (cursor === undefined) break
		}
	}
	catch { return }
	if (read === pinsRead) pinCounts.value = counts
}
watch(() => [nodeId.value, sourceKey.value, current.value?.gitCommit], () => { void readPins() }, { immediate: true })
const threadsOpen = shallowRef(false)
/** 側邊面板看的目標：例子表的一列，沒有時是整個節點。 */
const threadsRow = shallowRef<string>()
watch(nodeId, () => { threadsOpen.value = false })
watch(threadsOpen, (open) => { if (!open) void readPins() })
provideSpecThreadPins({
	kinds: THREAD_NODE_KINDS,
	count: row => pinCounts.value.get(row ?? PIN_WHOLE) ?? 0,
	open: (row) => {
		threadsRow.value = row
		threadsOpen.value = true
	},
})
const sheetDescription = (rows: readonly Readonly<{ id: string; title?: string }>[]): string => {
	if (threadsRow.value === undefined) return t('spec.threads.open.whole')
	const row = rows.find(item => item.id === threadsRow.value)
	return row?.title ? t('spec.threads.open.rowTitled', { title: `\u2068${row.title}\u2069` }) : t('spec.threads.open.row', { row: threadsRow.value })
}
const roles = useResource(async () => (await $fetch<{ roles: RoleView[] }>(context.api('/roles'), { cache: 'no-store' })).roles, t('roles.loadError'))
/** mention 的候選（27 §5）：第一次看節點時讀一次，給留言串的每個表單用。 */
const mentions = useMentionCandidates(() => context.api('/members'), roles, t('changeSet.mentions.loadError'))
let mentionsRead = false
watch(() => Boolean(nodeId.value && context.membership.value), (ready) => {
	if (!ready || mentionsRead) return
	mentionsRead = true
	void mentions.refresh()
}, { immediate: true })

// ---- 網址 ----
const path = computed(() => `/projects/${encodeURIComponent(context.slug.value)}/spec`)
const sourceQuery = computed((): Record<string, string> => {
	if (changeSetId.value) return { changeSetId: changeSetId.value }
	return branchName.value ? { branch: branchName.value } : {}
})
const nodeLink = (id: string): RouteLocationRaw => ({ path: path.value, query: { ...sourceQuery.value, node: id } })
const outlineLink = computed<RouteLocationRaw>(() => ({ path: path.value, query: { ...sourceQuery.value, ...(nodeId.value ? { node: nodeId.value } : {}) } }))
const matrixLink = computed<RouteLocationRaw>(() => ({ path: path.value, query: { ...sourceQuery.value, view: 'matrix', ...(feature.value ? { feature: feature.value } : {}) } }))

const branchItems = computed(() => {
	const listed = longLived.value
	return (branchName.value && !listed.includes(branchName.value) ? [branchName.value, ...listed] : listed).map(name => ({ value: name, label: name }))
})
const branchChoice = computed({
	get: () => branchName.value ?? '',
	set: (name: string) => { void navigateTo({ path: path.value, query: { branch: name, ...(mode.value === 'matrix' ? { view: 'matrix' } : {}) } }) },
})
function setFeature(next: string | undefined): void {
	void navigateTo({ path: path.value, query: { ...sourceQuery.value, view: 'matrix', ...(next ? { feature: next } : {}) } }, { replace: true })
}
const short = (commit: string): string => commit.slice(0, 8)

// ---- 大綱的開合 ----
const outlinePanel = useSpecSectionOpen(() => 'spec-outline', () => true)
const outlineOpen = outlinePanel.open
const outlineBodyId = 'spec-outline-body'
</script>

<template>
  <section
    class="space-y-5 [&_p:not(.border):not(.flex-1)]:max-w-measure"
    aria-labelledby="spec-heading"
    data-spec-page
  >
    <div class="space-y-1">
      <h2
        id="spec-heading"
        class="text-title font-semibold text-highlighted"
      >
        {{ t('spec.title') }}
      </h2>
      <p class="text-sm text-muted">
        {{ t('spec.subtitle') }}
      </p>
    </div>

    <!-- 看的是哪一份 -->
    <div
      class="flex flex-wrap items-end gap-x-6 gap-y-3 rounded-lg border border-default p-4"
      data-spec-source
      :data-spec-source-kind="changeSetId ? 'change-set' : 'branch'"
    >
      <template v-if="changeSetId">
        <div class="min-w-0 flex-1 basis-full space-y-1 sm:basis-0">
          <p class="flex flex-wrap items-center gap-2 text-sm">
            <UBadge
              color="info"
              variant="subtle"
              icon="i-lucide-eye"
              :label="t('spec.source.preview')"
            />
            <bdi
              v-if="changeSetTitle"
              class="font-medium text-highlighted"
              data-spec-source-change-set
            >{{ changeSetTitle }}</bdi>
          </p>
          <p
            class="text-xs text-muted"
            data-spec-source-help
          >
            {{ t('spec.source.previewHelp') }}
          </p>
        </div>
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-git-pull-request"
          :label="t('spec.source.backToChangeSet')"
          :to="`/projects/${encodeURIComponent(context.slug.value)}/change-sets/${encodeURIComponent(changeSetId)}`"
          data-spec-source-back
        />
        <UButton
          color="neutral"
          variant="ghost"
          icon="i-lucide-git-branch"
          :label="t('spec.source.toBranch')"
          :to="path"
          data-spec-source-to-branch
        />
      </template>
      <template v-else>
        <UFormField
          v-if="branchItems.length > 1"
          :label="t('spec.source.branch')"
          name="branch"
        >
          <USelect
            v-model="branchChoice"
            :items="branchItems"
            class="min-w-48 font-mono"
            data-spec-source-branch
          />
        </UFormField>
        <p
          v-else-if="branchName"
          class="text-sm"
        >
          <span class="text-muted">{{ t('spec.source.branch') }}</span>
          <bdi
            class="ms-2 font-mono text-highlighted"
            data-spec-source-branch-name
          >{{ branchName }}</bdi>
        </p>
        <p class="min-w-0 flex-1 text-xs text-muted">
          {{ t('spec.source.branchHelp') }}
        </p>
      </template>
      <p
        v-if="current"
        class="text-xs text-muted"
      >
        {{ t('spec.source.commit') }}
        <code
          class="font-mono"
          translate="no"
          data-spec-source-commit
        >{{ short(current.gitCommit) }}</code>
      </p>
    </div>

    <WbLoadError
      v-if="!source && branches.error.value"
      :title="t('spec.source.loadError')"
      :error="branches.error.value"
      @retry="branches.refresh()"
    />
    <p
      v-else-if="!source && branches.data.value"
      class="rounded-lg border border-default p-6 text-sm text-muted"
      data-spec-no-source
    >
      {{ t('spec.source.none') }}
    </p>

    <template v-if="source">
      <nav
        class="flex flex-wrap gap-2"
        :aria-label="t('spec.views.label')"
        data-spec-views
      >
        <UButton
          color="neutral"
          :variant="mode === 'outline' ? 'solid' : 'outline'"
          icon="i-lucide-list-tree"
          :label="t('spec.views.outline')"
          :to="outlineLink"
          :aria-current="mode === 'outline' ? 'page' : undefined"
          data-spec-view="outline"
        />
        <UButton
          color="neutral"
          :variant="mode === 'matrix' ? 'solid' : 'outline'"
          icon="i-lucide-table-2"
          :label="t('spec.views.matrix')"
          :to="matrixLink"
          :aria-current="mode === 'matrix' ? 'page' : undefined"
          data-spec-view="matrix"
        />
      </nav>

      <!--
        大綱會在背景重讀（來源往前走了、連線恢復），畫面寫的 commit 是它讀的：重讀失敗時寫出錯誤（兩個檢視都寫，矩陣檢視也靠它對齊 commit），
        已經讀到的那一份留在畫面上。
      -->
      <WbLoadError
        v-if="outlineFailed && outline.error.value"
        :title="t('spec.outline.loadError')"
        :error="outline.error.value"
        data-spec-outline-error
        @retry="outline.refresh()"
      />

      <SpecTraceabilityMatrix
        v-if="mode === 'matrix'"
        :key="sourceKey"
        :source="source"
        :feature="feature"
        :commit="current?.gitCommit"
        :link-to="nodeLink"
        @update:feature="setFeature"
        @commit="onShownCommit"
      />

      <template v-else>
        <p
          v-if="!current && !outlineFailed"
          class="text-sm text-muted"
          role="status"
        >
          {{ t('common.loading') }}
        </p>

        <div
          v-if="current"
          class="grid gap-6"
          :class="outlineOpen ? 'lg:grid-cols-[minmax(16rem,24rem)_minmax(0,1fr)]' : 'lg:grid-cols-[auto_minmax(0,1fr)]'"
        >
          <div
            class="space-y-3 lg:sticky lg:top-4 lg:max-h-[calc(100dvh-9rem)] lg:self-start lg:overflow-y-auto lg:pe-1"
            data-spec-outline-panel
            :data-spec-outline-panel-open="outlineOpen ? 'true' : 'false'"
          >
            <div class="flex items-center justify-between gap-2">
              <h3
                v-if="outlineOpen"
                class="text-sm font-medium text-highlighted"
              >
                {{ t('spec.outline.title') }}
              </h3>
              <UTooltip :text="outlineOpen ? t('spec.outline.hide') : t('spec.outline.show')">
                <UButton
                  color="neutral"
                  variant="ghost"
                  size="sm"
                  :icon="outlineOpen ? 'i-lucide-panel-left-close' : 'i-lucide-panel-left-open'"
                  :aria-label="outlineOpen ? t('spec.outline.hide') : t('spec.outline.show')"
                  :aria-expanded="outlineOpen"
                  :aria-controls="outlineBodyId"
                  data-spec-outline-panel-toggle
                  @click="outlinePanel.toggle()"
                >
                  <span
                    v-if="!outlineOpen"
                    class="lg:hidden"
                  >{{ t('spec.outline.show') }}</span>
                </UButton>
              </UTooltip>
            </div>
            <div
              v-show="outlineOpen"
              :id="outlineBodyId"
              class="space-y-3"
            >
              <UAlert
                v-if="current.truncated"
                color="warning"
                variant="subtle"
                icon="i-lucide-triangle-alert"
                :title="t('spec.outline.truncated', { n: current.entries.length }, current.entries.length)"
                data-spec-outline-truncated
              />
              <UAlert
                v-if="current.diagnostics.length"
                color="warning"
                variant="subtle"
                icon="i-lucide-triangle-alert"
                :title="t('spec.outline.skipped', { n: current.diagnostics.length }, current.diagnostics.length)"
                data-spec-outline-skipped
              >
                <template #description>
                  <ul class="list-disc space-y-1 ps-4">
                    <li
                      v-for="(diagnostic, index) in current.diagnostics"
                      :key="index"
                    >
                      {{ diagnosticText(diagnostic) }}
                    </li>
                  </ul>
                </template>
              </UAlert>
              <SpecOutlineTree
                :tree="tree"
                :selected="nodeId"
                :link-to="nodeLink"
              />
            </div>
          </div>

          <div
            v-if="nodeId"
            :key="sourceKey"
            class="min-w-0 space-y-8"
          >
            <SpecNodeView
              :source="source"
              :node-id="nodeId"
              :entries="entries"
              :commit="current?.gitCommit"
              :link-to="nodeLink"
              @commit="onShownCommit"
            >
              <!-- 留言串在側邊，點節點或例子列上的 pin 才打開（D435 (7)） -->
              <template #threads="{ kind, rows }">
                <USlideover
                  v-if="source && THREAD_NODE_KINDS.has(kind)"
                  v-model:open="threadsOpen"
                  :title="t('spec.threads.sheet')"
                  :description="sheetDescription(rows)"
                  data-spec-threads-sheet
                >
                  <template #body>
                    <ReviewThreadsPanel
                      :key="`${nodeId}:${threadsRow ?? ''}`"
                      :api="context.api('/review-threads')"
                      :target="{ node: nodeId, rows, ...(threadsRow === undefined ? {} : { row: threadsRow }) }"
                      :version="current?.gitCommit ?? ''"
                      :openable="threadsOpenable"
                      :at="source"
                      :viewer="threadViewer"
                      :node-api="context.api('/semantic/nodes')"
                      :mentions="mentions"
                      @changed="readPins()"
                    />
                  </template>
                </USlideover>
              </template>
            </SpecNodeView>
            <!-- 閱讀模式：局部關聯圖和直接關聯的清單是第 3 層，按了才看（D435 (2)）。 -->
            <UButton
              v-if="reading"
              size="sm"
              color="neutral"
              variant="outline"
              :icon="relationsOpen ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
              :label="relationsOpen ? t('spec.reading.relations.hide') : t('spec.reading.relations.show')"
              :aria-expanded="relationsOpen"
              data-spec-reading-relations
              @click="relationsOpen = !relationsOpen"
            />
            <SpecRelationGraph
              v-if="!reading || relationsOpen"
              :source="source"
              :node-id="nodeId"
              :names="names"
              :commit="current?.gitCommit"
              :link-to="nodeLink"
              @commit="onShownCommit"
            />
          </div>
          <p
            v-else
            class="rounded-lg border border-default p-6 text-sm text-muted"
            data-spec-node-hint
          >
            {{ t('spec.node.hint') }}
          </p>
        </div>
      </template>
    </template>
  </section>
</template>
