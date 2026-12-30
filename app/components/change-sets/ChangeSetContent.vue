<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { ChangeSetWorkspaceSettings, WorkspaceSettingsRead } from '../../../src/server/projects/workspace-settings'
import type { ChangeSetChanges } from '../../../src/server/projects/impact'
import type { SemanticOutlineView } from '../../../src/server/projects/semantic-views'
import WbLoadError from '../workbench/WbLoadError.vue'
import DiffLines from './DiffLines.vue'
import ReadingMore from './ReadingMore.vue'
import NodeThreadPin from './NodeThreadPin.vue'
import { useReadingLayer } from '../../composables/useReadingLayer'
import { describeFetchError, type FetchErrorDetails } from '../../utils/fetch-error'
import { foldUnchanged, lineDiff, stableJson, visibleSegments, type DiffLine } from '../../utils/line-diff'
import { diagnosticText } from '../../utils/diagnostic-copy'
import { READINESS_CHANGES_PAGE_SIZE, READINESS_CHANGES_PAGES, READINESS_OUTLINE_PAGE_SIZE, READINESS_OUTLINE_PAGES } from '../../utils/readiness-view'
import { nonNodePaths, outlineOrder, SUMMARY_OPEN_LIMIT, summarizeChanges, type SummaryItem, type SummaryKind, type SummaryStatus } from '../../utils/change-summary'
import { outlineNames, type OutlineName } from '../../utils/spec-view'
import { THREAD_NODE_KINDS, type NodeThreadsTarget } from '../../utils/review-threads'

/**
 * 改了什麼（D182：核准帶的是審閱的人看到的寫入序號）：變更集的 base 和變更集現在的內容比較，讓審查的人先看懂改了哪些規格節點。
 *
 * - **規格節點**：讀語意 diff（`GET …/change-sets/:id/changes`，一頁 500 個、最多 10 頁，和交接準備度相同），照
 *   `utils/change-summary.ts` 整理成各種類、各狀態的數量和依種類分組的清單。每個節點的名稱和組內的順序來自變更集版本的大綱
 *   （`GET …/semantic?changeSetId=…`，包括已軟刪除的節點）；大綱讀不到時只顯示 ID，不擋核准。節點連到語意規格分頁的閱讀模式。
 * - **Workspace 設定**：讀 `GET …/change-sets/:id/workspace`（變更集）和 `?at=base`（它記下的 base），權限和讀變更集相同；以 base 為
 *   基準，目標分支之後的新修改不會被看成變更集改回去。沒改時一行帶過。
 * - `version`（寫入序號、目標世代、base、head）一變就重新讀，舊的回應丟掉。讀的狀態（`state` 事件）交給父元件：語意 diff 和設定
 *   都讀到之前、或讀不到時不能核准。
 * - 合併變更集另外讀固定的來源 commit（`sourceApi`，`?at=source`）：顯示來源 → 這個變更集的設定差異，變更集和 base 相同、但來源不同時
 *   明確標出「merge 會捨棄來源的修改」（D127、D180：這正是要核准的原因）。
 * - 不是規格節點、也不是 Workspace 設定的檔案（Asset、主題、範例資料等）只寫數量，路徑收在可以展開的清單裡。
 * - 留言 pin（D449 (3)）：能開留言串的語意節點每一行有一個 pin，數量（`threadCounts`）由頁面讀，點了通知頁面（`threads`）在側邊打開。
 *   哪些節點有 pin 也通知頁面（`pinned`），右欄的「討論」就不重複列它們的留言串。
 * - 設定讀不到或不合法時照實顯示診斷，不猜。內容是資料，用 `<pre>` 純文字顯示；看不見的格式字元（bidi 控制字元等）換成看得見的
 *   記號。兩邊太長、算不了差異時改成並排顯示。名稱和路徑只用插值顯示。
 */
const props = defineProps<{
	changeSetApi: string
	baseApi: string
	sourceApi?: string
	/** `…/change-sets/:id/changes`。 */
	changesApi: string
	/** `…/semantic`（讀節點名稱）；專案狀態不開放讀取時是 undefined，不讀。 */
	semanticApi: string | undefined
	/** `…/change-sets/:id/assets`（「改了什麼」裡的 Asset 顯示名稱）；沒給時只顯示 ID。 */
	assetsApi?: string
	changeSetId: string
	version: string
	writeSequence: number
	/** 變更集改到的所有檔案（Workspace 裡的路徑）。 */
	paths: readonly string[]
	/** 語意規格分頁上一個節點的位置。 */
	nodeLink: (id: string) => RouteLocationRaw
	/** 變更集裡一個節點的讀取（`…/change-sets/:id/semantic/nodes/:nodeId`；加 `?at=base` 讀 base 的）；沒給時不顯示「改了哪裡」。 */
	nodeApi?: (id: string) => string
	/** 每個節點在這個變更集還開著的留言串有幾串（D449 (3)）；沒給時不顯示 pin。 */
	threadCounts?: ReadonlyMap<string, number>
	/** 能不能開新的留言串（變更集還開著）。 */
	threadsOpenable?: boolean
}>()
const emit = defineEmits<{
	state: [value: Readonly<{ version: string; status: 'loading' | 'loaded' | 'failed' }>]
	threads: [node: NodeThreadsTarget]
	pinned: [nodes: ReadonlySet<string>]
}>()
const { t } = useI18n()
const layer = useReadingLayer()

type Side = Readonly<{ text: string | null; state: string; diagnostics: readonly Readonly<{ code: string; path: string }>[] }>
type Changes = Readonly<{ nodes: ChangeSetChanges['nodes']; total: number }>
const loaded = shallowRef<Readonly<{ version: string; before: Side; after: Side; source?: Side; changes: Changes }>>()
const error = shallowRef<FetchErrorDetails>()
const loading = shallowRef(false)
let sequence = 0

function sideOf(read: ChangeSetWorkspaceSettings | WorkspaceSettingsRead): Side {
	if (read.state === 'valid') return { text: stableJson(read.settings), state: 'valid', diagnostics: [] }
	if (read.state === 'absent') return { text: '', state: 'absent', diagnostics: [] }
	return { text: null, state: read.state, diagnostics: 'diagnostics' in read ? read.diagnostics : [] }
}

async function readChanges(): Promise<Changes> {
	const nodes: ChangeSetChanges['nodes'][number][] = []
	let cursor: string | undefined
	let total = 0
	for (let read = 0; read < READINESS_CHANGES_PAGES; read++) {
		const page = await $fetch<ChangeSetChanges>(props.changesApi, { query: { limit: READINESS_CHANGES_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) }, cache: 'no-store' })
		nodes.push(...page.nodes)
		total = page.total
		cursor = page.nextCursor
		if (cursor === undefined) break
	}
	return { nodes, total }
}

async function load(): Promise<void> {
	const mine = ++sequence
	const version = props.version
	loading.value = true
	error.value = undefined
	emit('state', { version, status: 'loading' })
	void loadNames(mine)
	try {
		const [changeSet, base, source, changes] = await Promise.all([
			$fetch<{ workspace: ChangeSetWorkspaceSettings }>(props.changeSetApi, { cache: 'no-store' }),
			$fetch<{ workspace: WorkspaceSettingsRead }>(props.baseApi, { cache: 'no-store' }),
			props.sourceApi ? $fetch<{ workspace: WorkspaceSettingsRead }>(props.sourceApi, { cache: 'no-store' }) : Promise.resolve(undefined),
			readChanges(),
		])
		if (mine !== sequence) return
		loaded.value = { version, before: sideOf(base.workspace), after: sideOf(changeSet.workspace), ...(source ? { source: sideOf(source.workspace) } : {}), changes }
		emit('state', { version, status: 'loaded' })
	}
	catch (cause) {
		if (mine !== sequence) return
		error.value = describeFetchError(cause, t('changeSet.content.loadFailed'))
		emit('state', { version, status: 'failed' })
	}
	finally {
		if (mine === sequence) loading.value = false
	}
}

// ---- 節點名稱和順序（只是顯示用：讀不到時顯示 ID，不擋核准） ----
const names = shallowRef<ReadonlyMap<string, OutlineName>>(new Map())
const order = shallowRef<ReadonlyMap<string, number>>(new Map())
const namesFailed = shallowRef(false)
async function loadNames(mine: number): Promise<void> {
	try {
		const entries: SemanticOutlineView['entries'][number][] = []
		let chapters: SemanticOutlineView['chapters'] = []
		let cursor: string | undefined
		for (let read = 0; props.semanticApi !== undefined && read < READINESS_OUTLINE_PAGES; read++) {
			const page = await $fetch<SemanticOutlineView>(props.semanticApi, { query: { changeSetId: props.changeSetId, includeDeleted: 'true', limit: READINESS_OUTLINE_PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) }, cache: 'no-store' })
			entries.push(...page.entries)
			chapters = page.chapters ?? chapters
			cursor = page.nextCursor
			if (cursor === undefined) break
		}
		const assets = props.assetsApi === undefined ? [] : (await $fetch<{ assets: readonly Readonly<{ id: string; name: string }>[] }>(props.assetsApi, { query: { includeDeleted: 'true' }, cache: 'no-store' })).assets
		if (mine !== sequence) return
		const found = new Map(outlineNames(entries))
		for (const asset of assets) if (!found.has(asset.id)) found.set(asset.id, { kind: 'asset', title: asset.name })
		names.value = found
		chapterNames.value = new Map(chapters.map(chapter => [chapter.id, chapter.title]))
		order.value = outlineOrder(entries)
		namesFailed.value = false
	}
	catch {
		if (mine === sequence) namesFailed.value = true
	}
}
watch(() => props.version, () => { void load() }, { immediate: true })

const current = computed(() => loaded.value && loaded.value.version === props.version ? loaded.value : undefined)

// ---- 規格節點 ----
const summary = computed(() => current.value ? summarizeChanges(current.value.changes.nodes, order.value) : undefined)
/** 內容摘要的數量句：只改了 Asset 時寫「沒有改到語意節點。」。 */
const nodesSentence = computed(() => summary.value?.total ? t('changeSet.content.summary.total', { n: summary.value.total }, summary.value.total) : t('changeSet.content.summary.none'))
/** 語意 diff 太大、沒有全部讀到時，沒列出的節點數。 */
const cut = computed(() => current.value ? current.value.changes.total - current.value.changes.nodes.length : 0)
const STATUS_COLOR: Record<SummaryStatus, 'success' | 'info' | 'neutral' | 'warning' | 'error'> = { added: 'success', addedDeleted: 'warning', modified: 'info', minor: 'neutral', restored: 'info', deleted: 'warning', removed: 'error' }
const kindLabel = (kind: SummaryKind) => kind === 'asset' ? t('changeSet.content.summary.assetKind') : kind === 'chapters' ? t('changeSet.content.summary.chaptersKind') : t(`spec.kind.${kind}`)
const separator = computed(() => t('common.listSeparator'))
const statusLine = (status: SummaryStatus, kinds: readonly Readonly<{ kind: SummaryKind; count: number }>[]) => t('changeSet.content.summary.statusLine', {
	status: t(`changeSet.content.summary.status.${status}`),
	list: kinds.map(entry => t('changeSet.content.summary.kindCount', { kind: kindLabel(entry.kind), n: entry.count })).join(separator.value),
})
const groupCounts = (counts: readonly Readonly<{ status: SummaryStatus; count: number }>[]) => counts.map(entry => `${t(`changeSet.content.summary.status.${entry.status}`)} ${entry.count}`).join(separator.value)
/** 節點的名稱；大綱裡沒有（還沒讀到、已經移除）時是 undefined，畫面顯示 ID。 */
const titleOf = (id: string) => names.value.get(id)?.title
const isAsset = (id: string) => names.value.get(id)?.kind === 'asset' || summary.value?.groups.some(group => group.kind === 'asset' && group.items.some(item => item.id === id)) === true
/** 內容以外改了什麼：小修改是「只改了」，內容也改了是「也改了」。 */
function detailText(item: SummaryItem): string | undefined {
	if (!item.details.length) return undefined
	const list = item.details.map(detail => t(`changeSet.content.summary.detail.${detail}`)).join(separator.value)
	return item.status === 'minor' ? t('changeSet.content.summary.onlyChanged', { list }) : t('changeSet.content.summary.alsoChanged', { list })
}
/** 改了的例子列（D357）：Scenario 那一項寫「例子列：新增 1、移除 1」。 */
const rowsText = (item: SummaryItem) => item.rows?.length ? t('changeSet.content.summary.rows', { list: groupCounts(item.rows) }) : undefined
// ---- 改了哪裡：一個節點改前和改後的內容，點了才讀 ----
type NodeDiff = Readonly<{ state: 'loading' } | { state: 'failed' } | { state: 'tooLong' } | { state: 'loaded'; lines: readonly DiffLine[] }>
const DIFF_CONTEXT = 2
const diffs = shallowRef<ReadonlyMap<string, NodeDiff>>(new Map())
/** 版本變了就清掉：展開著的重新讀。 */
watch(() => props.version, () => {
	const open = new Set(diffs.value.keys())
	diffs.value = new Map()
	// 版本變了，節點的狀態也可能變了：等新的語意 diff 讀到，照它的狀態重新讀。
	if (open.size) pendingReload = open
})
let pendingReload: ReadonlySet<string> | undefined
watch(summary, (value) => {
	if (!value || !pendingReload) return
	const ids = pendingReload
	pendingReload = undefined
	for (const item of value.groups.flatMap(group => group.items)) if (ids.has(item.id)) void loadDiff(item)
})
/** 章的清單（D477）不是語意節點，沒有節點的內容可以比，也沒有分頁上的位置。 */
const isChapters = (id: string) => summary.value?.groups.some(group => group.kind === 'chapters' && group.items.some(item => item.id === id)) === true
const diffable = (id: string) => props.nodeApi !== undefined && !isAsset(id) && !isChapters(id)
const diffOf = (id: string) => diffs.value.get(id)
const setDiff = (id: string, value: NodeDiff | undefined) => {
	const next = new Map(diffs.value)
	if (value === undefined) next.delete(id)
	else next.set(id, value)
	diffs.value = next
}
/** 節點的內容（`data`）；這一邊沒有這個節點（新加的沒有 base、移除的沒有 head）時是空字串。 */
async function nodeText(url: string): Promise<string> {
	try {
		return stableJson((await $fetch<{ node: { data: unknown } }>(url, { cache: 'no-store' })).node.data)
	}
	catch (cause) {
		if ((cause as { statusCode?: number }).statusCode === 404) return ''
		throw cause
	}
}
/** 這個變更集加的節點 base 沒有，移除的 head 沒有：那一邊不讀，直接當成空的。 */
const NO_BASE: ReadonlySet<SummaryStatus> = new Set(['added', 'addedDeleted'])
async function loadDiff(item: SummaryItem): Promise<void> {
	const api = props.nodeApi
	if (!api) return
	const id = item.id
	const version = props.version
	setDiff(id, { state: 'loading' })
	try {
		const url = api(id)
		const [before, after] = await Promise.all([NO_BASE.has(item.status) ? '' : nodeText(`${url}?at=base`), item.status === 'removed' ? '' : nodeText(url)])
		if (version !== props.version || !diffs.value.has(id)) return
		const lines = lineDiff(before, after)
		setDiff(id, lines === undefined ? { state: 'tooLong' } : { state: 'loaded', lines: foldUnchanged(lines, DIFF_CONTEXT, n => t('changeSet.content.summary.diffFolded', { n })) })
	}
	catch {
		if (version === props.version && diffs.value.has(id)) setDiff(id, { state: 'failed' })
	}
}
const linesOf = (id: string): readonly DiffLine[] => {
	const diff = diffOf(id)
	return diff?.state === 'loaded' ? diff.lines : []
}
function toggleDiff(item: SummaryItem): void {
	if (diffs.value.has(item.id)) setDiff(item.id, undefined)
	else void loadDiff(item)
}

// ---- 留言 pin（D449 (3)）----
const pinnable = (kind: SummaryKind, id: string) => props.threadCounts !== undefined && THREAD_NODE_KINDS.has(kind) && !isAsset(id)
const pinCount = (id: string) => props.threadCounts?.get(id) ?? 0
const pinnedNodes = computed<ReadonlySet<string>>(() => new Set(props.threadCounts === undefined ? [] : (summary.value?.groups ?? []).filter(group => THREAD_NODE_KINDS.has(group.kind)).flatMap(group => group.items.filter(item => !isAsset(item.id)).map(item => item.id))))
watch(pinnedNodes, (nodes) => { emit('pinned', nodes) }, { immediate: true })
const openThreads = (kind: SummaryKind, item: SummaryItem) => emit('threads', { id: item.id, name: titleOf(item.id) ?? item.id, kind, removed: item.status === 'removed' })

/** Rule 分屬不只一個 Feature 時，每一條 Rule 標出它的 Feature（Feature 的 `parent` 是章，不標）。 */
const manyParents = computed(() => new Set(summary.value?.groups.find(group => group.kind === 'rule')?.items.map(item => item.parent) ?? []).size > 1)
const featureName = (id: string) => titleOf(id) ?? id
/**
 * 章的名稱：變更集版本的章清單；這個變更集拿掉的章用章的清單那一筆帶的 base 名稱（`removedTitles`）；都沒有時是 ID。
 */
const chapterNames = shallowRef<ReadonlyMap<string, string>>(new Map())
const removedChapterTitles = computed(() => summary.value?.groups.find(group => group.kind === 'chapters')?.items[0]?.chapterChanges?.removedTitles ?? {})
const chapterName = (id: string) => chapterNames.value.get(id) ?? removedChapterTitles.value[id] ?? id
/** Feature 搬章：原本在哪一章（D477）。 */
const movedFromText = (item: SummaryItem) => item.kind === 'feature'
	? (item.movedFrom === null ? t('changeSet.content.summary.movedFromUngrouped') : t('changeSet.content.summary.movedFromChapter', { chapter: chapterName(item.movedFrom!) }))
	: t('changeSet.content.summary.movedFrom', { feature: featureName(item.movedFrom!) })
/** 章的清單改了什麼：加、拿掉、改名的章數，和順序有沒有變。 */
function chapterChangesText(item: SummaryItem): string | undefined {
	const changes = item.chapterChanges
	if (!changes) return undefined
	const parts = [
		...(changes.added.length ? [t('changeSet.content.summary.chapters.added', { n: changes.added.length }, changes.added.length)] : []),
		...(changes.removed.length ? [t('changeSet.content.summary.chapters.removed', { n: changes.removed.length }, changes.removed.length)] : []),
		...(changes.renamed.length ? [t('changeSet.content.summary.chapters.renamed', { n: changes.renamed.length }, changes.renamed.length)] : []),
		...(changes.reordered ? [t('changeSet.content.summary.chapters.reordered')] : []),
	]
	return parts.length ? parts.join(separator.value) : undefined
}

// ---- Workspace 設定 ----
const diff = computed(() => {
	const value = current.value
	if (!value || value.before.text === null || value.after.text === null) return undefined
	return lineDiff(value.before.text, value.after.text)
})
const unchanged = computed(() => diff.value !== undefined && diff.value.every(line => line.kind === 'same'))
/** 合併變更集：來源 → 這個變更集。 */
const sourceDiff = computed(() => {
	const value = current.value
	if (!value?.source || value.source.text === null || value.after.text === null) return undefined
	return lineDiff(value.source.text, value.after.text)
})
const sameAsSource = computed(() => sourceDiff.value !== undefined && sourceDiff.value.every(line => line.kind === 'same'))
/** 變更集和 base 相同、來源卻不同：merge 之後來源的修改不會進目的分支。 */
const sourceDiscarded = computed(() => unchanged.value && sourceDiff.value !== undefined && !sameAsSource.value)

// ---- 其他檔案 ----
const otherPaths = computed(() => current.value ? nonNodePaths(props.paths, current.value.changes.nodes) : [])
</script>

<template>
  <section
    class="space-y-3 rounded-lg border border-default p-4"
    aria-labelledby="content-heading"
    data-change-set-content
  >
    <div class="space-y-1">
      <h3
        id="content-heading"
        class="text-sm font-semibold text-highlighted"
      >
        {{ t('changeSet.content.title') }}
      </h3>
      <p class="text-xs text-muted">
        {{ t('changeSet.content.subtitle') }}
      </p>
      <p
        v-if="layer.author.value"
        class="text-xs text-muted"
      >
        {{ t('changeSet.content.description', { sequence: writeSequence }) }}
      </p>
    </div>
    <p
      v-if="loading && !current"
      class="text-xs text-muted"
      role="status"
    >
      {{ t('common.loading') }}
    </p>
    <WbLoadError
      v-else-if="error"
      :title="t('changeSet.content.loadFailed')"
      :error="error"
      @retry="load()"
    />
    <template v-else-if="current && summary">
      <!-- 規格節點：先數量，再依種類分組 -->
      <div
        class="space-y-1 text-sm"
        data-change-summary
      >
        <p
          v-if="summary.total === 0 && summary.assets === 0"
          class="text-xs text-muted"
          data-change-summary-none
        >
          {{ t('changeSet.content.summary.none') }}
        </p>
        <template v-else>
          <p
            v-for="line in summary.byStatus"
            :key="line.status"
            :data-change-summary-status="line.status"
          >
            {{ statusLine(line.status, line.kinds) }}
          </p>
          <p
            class="text-xs text-muted"
            data-change-summary-total
          >
            <!-- 只改了 Asset 時不寫「共 0 個」：改寫成沒有改到語意節點，後面接 Asset 那一句。兩句之間 en 隔一個空格，中文不隔（`withAssets`）。 -->
            <template v-if="!summary.assets">
              {{ nodesSentence }}
            </template>
            <i18n-t
              v-else
              keypath="changeSet.content.summary.withAssets"
              tag="span"
            >
              <template #nodes>
                {{ nodesSentence }}
              </template>
              <template #assets>
                <span data-change-summary-assets>{{ t('changeSet.content.summary.assets', { n: summary.assets }, summary.assets) }}</span>
              </template>
            </i18n-t>
          </p>
        </template>
        <p
          v-if="cut > 0"
          class="text-xs text-warning"
          data-change-summary-cut
        >
          {{ t('changeSet.content.summary.cut', { n: cut }, cut) }}
        </p>
        <p
          v-if="namesFailed"
          class="text-xs text-warning"
          data-change-summary-names-error
        >
          {{ t('changeSet.content.summary.namesLoadError') }}
        </p>
      </div>
      <div
        v-if="summary.groups.length"
        class="divide-y divide-default rounded-md border border-default"
      >
        <details
          v-for="group in summary.groups"
          :key="group.kind"
          class="group px-3 py-2"
          :open="group.items.length <= SUMMARY_OPEN_LIMIT"
          :data-change-group="group.kind"
        >
          <summary class="flex min-h-(--wb-target) cursor-pointer list-none flex-wrap items-center gap-x-2 text-sm">
            <UIcon
              name="i-lucide-chevron-right"
              class="size-4 shrink-0 text-muted transition-transform group-open:rotate-90"
            />
            <span class="font-medium text-highlighted">{{ t('changeSet.content.summary.groupTitle', { kind: kindLabel(group.kind), n: group.items.length }) }}</span>
            <span class="text-xs text-muted">{{ groupCounts(group.counts) }}</span>
          </summary>
          <ul class="@container space-y-1 pt-1 pb-1 ps-6 text-sm">
            <li
              v-for="item in group.items"
              :key="item.id"
              :data-change-node="item.id"
              :data-change-status="item.status"
            >
              <!-- 滑過或鍵盤移到這一行時才出現 pin：用具名的 group（`group/node`），外層整組的 `group` 不會讓每一行的 pin 一起出現。
                   欄位：徽章、名稱、（清單夠寬時）改了哪裡、pin；清單窄時改了哪裡排到第二行的名稱底下。看清單本身的寬度，不看畫面：兩欄的平板上清單比手機還窄。 -->
              <div class="group/node grid grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-x-2 @md:grid-cols-[auto_minmax(0,1fr)_auto_auto]">
                <UBadge
                  :color="STATUS_COLOR[item.status]"
                  variant="subtle"
                  size="sm"
                  class="col-start-1 row-start-1"
                  :label="t(`changeSet.content.summary.status.${item.status}`)"
                />
                <!-- 名稱和說明在徽章右邊自己換行，徽章不會單獨佔一行。名稱上下各留（目標大小 − 一行高）÷ 2，單行時剛好一個目標大小高；換成多行時第一行的中心仍在目標大小的一半，和靠上的 pin 對齊。 -->
                <span class="col-start-2 row-start-1 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span
                    v-if="group.kind === 'chapters'"
                    class="min-w-0 break-words py-[calc((var(--wb-target)_-_1lh)/2)]"
                    data-change-chapters
                  >{{ chapterChangesText(item) ?? t('changeSet.content.summary.chaptersKind') }}</span>
                  <template v-else-if="titleOf(item.id) !== undefined">
                    <!-- Asset 沒有語意規格分頁上的位置，只顯示名稱。 -->
                    <NuxtLink
                      v-if="item.status !== 'removed' && !isAsset(item.id)"
                      :to="nodeLink(item.id)"
                      class="min-w-0 break-words py-[calc((var(--wb-target)_-_1lh)/2)] text-primary underline-offset-2 hover:underline"
                      dir="auto"
                    >
                      {{ titleOf(item.id) }}
                    </NuxtLink>
                    <span
                      v-else
                      class="min-w-0 break-words py-[calc((var(--wb-target)_-_1lh)/2)]"
                      dir="auto"
                    >{{ titleOf(item.id) }}</span>
                  </template>
                  <code
                    v-else
                    class="font-mono text-xs break-all py-[calc((var(--wb-target)_-_1lh)/2)]"
                    translate="no"
                  >{{ item.id }}</code>
                  <span
                    v-if="detailText(item)"
                    class="text-xs text-muted"
                    data-change-details
                  >{{ detailText(item) }}</span>
                  <span
                    v-if="rowsText(item)"
                    class="text-xs text-muted"
                    data-change-rows
                  >{{ rowsText(item) }}</span>
                  <span
                    v-if="item.movedFrom !== undefined"
                    class="text-xs text-muted"
                    dir="auto"
                    data-change-moved-from
                  >{{ movedFromText(item) }}</span>
                  <span
                    v-else-if="manyParents && item.kind === 'rule' && item.parent"
                    class="text-xs text-muted"
                    dir="auto"
                  >{{ t('changeSet.content.summary.parent', { feature: featureName(item.parent) }) }}</span>
                </span>
                <!-- 「改了哪裡」：清單至少 28rem 寬時在名稱右邊自成一欄；更窄時排到名稱下一行，不把名稱擠窄。 -->
                <UButton
                  v-if="diffable(item.id)"
                  size="xs"
                  color="neutral"
                  variant="link"
                  class="col-start-2 row-start-2 min-h-(--wb-target) justify-self-start px-0 @md:col-start-3 @md:row-start-1"
                  :icon="diffOf(item.id) ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
                  :label="t('changeSet.content.summary.whereChanged')"
                  :aria-expanded="Boolean(diffOf(item.id))"
                  :aria-controls="`change-diff-${item.id}`"
                  data-change-diff-toggle
                  @click="toggleDiff(item)"
                />
                <NodeThreadPin
                  v-if="pinnable(group.kind, item.id)"
                  class="col-start-3 row-start-1 @md:col-start-4"
                  :name="titleOf(item.id) ?? item.id"
                  :count="pinCount(item.id)"
                  :openable="Boolean(threadsOpenable) && item.status !== 'removed'"
                  @open="openThreads(group.kind, item)"
                />
              </div>
              <div
                v-if="diffOf(item.id)"
                :id="`change-diff-${item.id}`"
                class="space-y-1 pt-1 pb-2"
                data-change-diff
              >
                <p
                  v-if="diffOf(item.id)!.state === 'loading'"
                  class="text-xs text-muted"
                  role="status"
                >
                  {{ t('common.loading') }}
                </p>
                <p
                  v-else-if="diffOf(item.id)!.state === 'failed'"
                  class="text-xs text-warning"
                  data-change-diff-failed
                >
                  {{ t('changeSet.content.summary.diffFailed') }}
                  <UButton
                    size="xs"
                    color="neutral"
                    variant="link"
                    class="px-0"
                    :label="t('common.retry')"
                    @click="loadDiff(item)"
                  />
                </p>
                <p
                  v-else-if="diffOf(item.id)!.state === 'tooLong'"
                  class="text-xs text-muted"
                >
                  {{ t('changeSet.content.summary.diffTooLong') }}
                </p>
                <template v-else-if="diffOf(item.id)!.state === 'loaded'">
                  <p class="text-xs text-muted">
                    {{ t('changeSet.content.summary.diffCaption') }}
                  </p>
                  <p
                    v-if="!linesOf(item.id).length"
                    class="text-xs text-muted"
                    data-change-diff-none
                  >
                    {{ t('changeSet.content.summary.diffNone') }}
                  </p>
                  <DiffLines
                    v-else
                    :lines="linesOf(item.id)"
                  />
                </template>
              </div>
            </li>
          </ul>
        </details>
      </div>

      <!-- Workspace 設定：第 3 層（D449 (2)）；閱讀模式下有改時留一行，不讓人漏看。 -->
      <p
        v-if="!layer.full.value && !unchanged"
        class="text-xs text-warning"
        data-content-settings-changed
      >
        {{ diff ? t('changeSet.content.settingsChanged') : t('changeSet.content.settingsUnreadable') }}
      </p>
      <div
        v-if="layer.full.value"
        class="space-y-1"
        data-content-settings
      >
        <h4 class="text-xs font-semibold text-highlighted">
          {{ t('changeSet.content.settingsTitle') }}
        </h4>
        <p
          v-if="unchanged"
          class="text-xs text-muted"
          data-content-unchanged
        >
          {{ t('changeSet.content.unchanged') }}
        </p>
        <DiffLines
          v-else-if="diff"
          :lines="diff"
          data-content-diff
        />
        <div
          v-else
          class="grid gap-2 text-xs md:grid-cols-2"
          data-content-unreadable
        >
          <div
            v-for="[label, side] in ([[t('changeSet.content.base'), current.before], [t('changeSet.content.changeSet'), current.after]] as const)"
            :key="label"
            class="min-w-0 space-y-1"
          >
            <p class="font-medium text-highlighted">
              {{ label }}
            </p>
            <p
              v-if="side.text === null"
              class="text-warning"
            >
              {{ t(`changeSet.content.state.${side.state}`) }}
            </p>
            <ul
              v-if="side.text === null"
              class="space-y-0.5 text-muted"
            >
              <li
                v-for="(diagnostic, index) in side.diagnostics"
                :key="index"
              >
                {{ diagnosticText({ code: diagnostic.code }) }}
              </li>
            </ul>
            <pre
              v-else
              class="max-h-64 overflow-auto rounded-md bg-elevated p-2 font-mono whitespace-pre-wrap"
              translate="no"
            ><template
              v-for="(segment, part) in visibleSegments(side.text)"
              :key="part"
            ><mark
              v-if="segment.invisible"
              class="rounded-sm bg-warning/30 px-0.5 text-warning"
              data-invisible-char
            >{{ segment.text }}</mark><template v-else>{{ segment.text }}</template></template></pre>
          </div>
        </div>
      </div>
    </template>
    <div
      v-if="current?.source && layer.full.value"
      class="space-y-2 border-t border-default pt-2"
      data-content-source
    >
      <h4 class="text-xs font-semibold text-highlighted">
        {{ t('changeSet.content.sourceTitle') }}
      </h4>
      <UAlert
        v-if="sourceDiscarded"
        color="warning"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        :description="t('changeSet.content.sourceDiscarded')"
        data-content-source-discarded
      />
      <p
        v-if="sameAsSource"
        class="text-xs text-muted"
      >
        {{ t('changeSet.content.sameAsSource') }}
      </p>
      <DiffLines
        v-else-if="sourceDiff"
        :lines="sourceDiff"
        data-content-source-diff
      />
      <p
        v-else
        class="text-xs text-warning"
      >
        {{ t(`changeSet.content.state.${current.source.state}`) }}
      </p>
    </div>
    <details
      v-if="otherPaths.length && layer.full.value"
      class="group text-xs"
      data-content-other-paths
    >
      <summary class="flex min-h-(--wb-target) cursor-pointer list-none items-center gap-1 text-muted">
        <UIcon
          name="i-lucide-chevron-right"
          class="size-4 shrink-0 transition-transform group-open:rotate-90"
        />
        {{ t('changeSet.content.otherPaths', { n: otherPaths.length }, otherPaths.length) }}
      </summary>
      <ul class="font-mono">
        <li
          v-for="other in otherPaths"
          :key="other"
          translate="no"
        >
          <bdi>{{ other }}</bdi>
        </li>
      </ul>
    </details>
    <ReadingMore
      v-if="current"
      v-model="layer.expanded.value"
    />
  </section>
</template>
