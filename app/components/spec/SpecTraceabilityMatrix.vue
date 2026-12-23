<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { CoverageAnchorStatus, CoverageCheckMark, CoverageLevelCounts, EvidenceLevel } from '../../../src/platform/semantic/coverage'
import type { ExampleTargetCounts, ExampleTargetResult } from '../../../src/platform/semantic/example-targets'
import type { TraceabilityExampleTarget, TraceabilityOperationRow, TraceabilityRow } from '../../../src/platform/semantic/traceability-view'
import type { SemanticTraceabilityView } from '../../../src/server/projects/semantic-views'
import WbLoadError from '../workbench/WbLoadError.vue'
import { useAction } from '../../composables/useAction'
import { useProject } from '../../composables/useProject'
import { useResource } from '../../composables/useResource'
import { useWhilePending } from '../../composables/useWhilePending'
import { useSpecCommit } from '../../composables/useSpecCommit'
import { diagnosticText } from '../../utils/diagnostic-copy'
import type { SpecSource } from '../../utils/spec-view'

/**
 * 追溯矩陣（P1-26；11 §6〔共識：D116、D142、D264、D265、D312〕）：一列一條 Rule，欄只有伺服器給的那幾個（第 1 階段是 Scenario 和
 * Lifecycle；其他欄等對應的模組啟用，D46）。空格就是缺口，和 G2 的需求覆蓋是同一份計算（D84）。
 *
 * - **依據的種類和證據層級分開顯示**（D312）：每一筆依據兩個標籤，一個寫種類，一個寫層級。
 * - **檢查標示寫出實際檢查了什麼**（D265）：照標示的來源寫成畫面語言的一句話，沒有籠統的「經過檢查」；伺服器寫的主張和假設（英文）在
 *   每一列的「檢查的細節」裡。
 * - permission 錨點只顯示「事件可達」，不算依據（D264）。
 * - 可以用 Feature 篩選（`feature`，由頁面放在網址上）。語意節點不分前後台，沒有其他篩選（11 §6、D475）。
 * - 只顯示現在這個篩選讀到的列：換篩選時不留著上一個篩選的列，後面幾頁只接在同一輪、同一個 commit 的第一頁後面。
 * - **範例的目標、命中和斷言**（D455 第 (1) 點）：依據欄底下另外列這條規則的主張目標依結果分別幾個，沒有任何目標時寫「只有文字」；每個目標的結果和有關的情境列在
 *   「檢查的細節」裡。只是報告，不改變這一列算不算有依據。
 * - **操作的結果目標**（D491 (2)、D492 (1)）：摘要下面列整個 Workspace 的操作的結果目標依結果分別幾個、幾個是缺口（沒有預期相符而且通過的列，和 Rule 的目標同一組結果），展開後每個操作的每個結果一行，缺口標出來。
 *   操作不屬於 Feature，篩選 Feature 時照樣列全部。
 */
const props = defineProps<{
	source: SpecSource
	feature?: string
	/** 頁面上寫的 commit（大綱那一次讀的）；和這裡顯示的不一樣時重讀（`useSpecCommit`）。 */
	commit?: string
	linkTo: (id: string) => RouteLocationRaw
}>()
const emit = defineEmits<{ 'update:feature': [feature: string | undefined]; 'commit': [gitCommit: string] }>()
const { t, te } = useI18n()
const context = useProject()

const PAGE = 100
const fetchPage = (feature: string | undefined, offset: number) => $fetch<SemanticTraceabilityView>(context.api('/semantic/traceability'), {
	query: { ...props.source, ...(feature ? { feature } : {}), offset, limit: PAGE },
	cache: 'no-store',
})
/** 第一頁，連同它是用哪個篩選讀的。 */
type Loaded = Readonly<{ feature: string | undefined; view: SemanticTraceabilityView }>
const first = useResource(async (): Promise<Loaded> => {
	const feature = props.feature
	return { feature, view: await fetchPage(feature, 0) }
}, t('spec.matrix.loadError'))
onMounted(() => { void first.refresh() })
watch(() => props.feature, () => { void first.refresh() })

/** 重新讀取時 `useResource` 會留著上一份：只顯示現在這個篩選讀到的。 */
const loaded = computed(() => first.data.value?.feature === props.feature ? first.data.value : undefined)
const view = computed(() => loaded.value?.view)
/** 讀取失敗，而且沒有正在重讀。 */
const failed = computed(() => first.error.value !== undefined && !first.loading.value)
useSpecCommit(() => view.value, () => props.commit, first.refresh, commit => emit('commit', commit))

// 後面幾頁接在第一頁後面。第一頁重新讀、或換了篩選，就是新的一輪：從頭來，上一輪還沒回來的那一頁不接。
const extra = shallowRef<readonly TraceabilityRow[]>([])
const nextOffset = shallowRef<number>()
let round = 0
watch([first.data, () => props.feature], () => {
	round += 1
	extra.value = []
	nextOffset.value = view.value?.nextOffset
})
const loadingMore = useAction()
async function more(): Promise<void> {
	const base = loaded.value
	const offset = nextOffset.value
	if (!base || offset === undefined) return
	const mine = round
	const page = await loadingMore.run(() => fetchPage(base.feature, offset), t('spec.matrix.loadError'))
	if (!page || mine !== round) return
	// 每一頁都是重新讀一次來源：來源在兩頁之間往前走了，列會重複或漏掉，所以整份從第一頁重讀。
	if (page.gitCommit !== base.view.gitCommit) {
		await first.refresh()
		return
	}
	extra.value = [...extra.value, ...page.rows]
	nextOffset.value = page.nextOffset
}

// 還有主張在檢查時自己更新；載入過後面幾頁時不動，以免把看到一半的清單收回去。
useWhilePending(() => first.data.value, () => extra.value.length === 0 && view.value?.rows.some(row => row.checksPending) === true, first.refresh, () => `${props.feature ?? ''} ${props.commit ?? ''}`)

const rows = computed(() => [...(view.value?.rows ?? []), ...extra.value])
/** 每一列，連同它前面要不要放 Feature 的標題列（換了 Feature 才放）和它的「檢查的細節」。 */
const grouped = computed(() => rows.value.map((row, index) => ({ row, heading: index === 0 || rows.value[index - 1]!.feature.id !== row.feature.id, details: details(row) })))

const ALL = 'all'
/**
 * 篩選的選項用最近讀到的那一份（不管它是用哪個篩選讀的，清單都是整個 Workspace 的）：這個篩選讀不到時還能換別的。現在的篩選不在清單裡
 * （還沒讀到任何一份，或它不是這個來源裡的 Feature）時也列出來，寫它的 ID，選單才看得出現在選的是什麼、也才能換回「全部」。
 */
const filterItems = computed(() => {
	const features = (first.data.value?.view.features ?? []).map(feature => ({ value: feature.id, label: feature.title || feature.id }))
	const current = props.feature
	return [
		{ value: ALL, label: t('spec.matrix.filter.all') },
		...features,
		...(current !== undefined && !features.some(feature => feature.value === current) ? [{ value: current, label: current }] : []),
	]
})
const filter = computed({
	get: () => props.feature ?? ALL,
	set: (value: string) => emit('update:feature', value === ALL ? undefined : value),
})

const label = (prefix: string, value: string): string => te(`${prefix}.${value}`) ? t(`${prefix}.${value}`) : value
const markLabel = (mark: CoverageCheckMark): string => label('spec.mark', mark.source)
/** 依層級由弱到強列出每個層級的條數，給摘要列用；數量是零的也列，才看得出哪一層一條都沒有。 */
const LEVELS: readonly EvidenceLevel[] = ['structure', 'examples', 'sampled', 'proved']
const levelCounts = (counts: CoverageLevelCounts): string => LEVELS.map(level => t('spec.matrix.levelCount', { level: label('spec.level', level), count: counts[level] })).join(t('spec.matrix.levelSeparator'))

const EVIDENCE_ICONS: Readonly<Record<string, string>> = { scenario: 'i-lucide-list-checks', decision_table: 'i-lucide-table-2', invariant_anchor: 'i-lucide-route', accepted: 'i-lucide-user-check' }
/** 錨點狀態的語氣：算依據的、只是資訊的，其餘是要注意的。顏色之外一定有圖示和文字。 */
const POSITIVE: ReadonlySet<CoverageAnchorStatus> = new Set(['derived_path_evidence', 'examples_consistent', 'sampled_under_assume'])
const NEUTRAL: ReadonlySet<CoverageAnchorStatus> = new Set(['event_reachable', 'listed'])
const statusIcon = (status: CoverageAnchorStatus): string => POSITIVE.has(status) ? 'i-lucide-circle-check' : NEUTRAL.has(status) ? 'i-lucide-info' : 'i-lucide-circle-alert'
const statusTone = (status: CoverageAnchorStatus): string => POSITIVE.has(status) ? 'text-success' : NEUTRAL.has(status) ? 'text-muted' : 'text-warning'
/**
 * 最強層級的語氣（D451 第 (6) 點：讓人看得出一條 Rule 只到結構）：只到結構是中性、和只是資訊的錨點狀態同一個圖示；證明是成功；例子求值一致、
 * 抽樣通過在兩者之間。圖示照錨點狀態的用法，顏色之外文字寫出層級。
 */
const STRONGEST_BADGE: Readonly<Record<EvidenceLevel, Readonly<{ color: 'neutral' | 'info' | 'success'; icon: string }>>> = {
	structure: { color: 'neutral', icon: 'i-lucide-info' },
	examples: { color: 'info', icon: 'i-lucide-circle-check' },
	sampled: { color: 'info', icon: 'i-lucide-circle-check' },
	proved: { color: 'success', icon: 'i-lucide-circle-check' },
}

/** 主張目標的結果，問題在前：不符、無法判斷、求不出值、缺預期值、沒命中、還沒檢查、經證實走不到、通過。 */
const TARGET_RESULTS: readonly ExampleTargetResult[] = ['mismatch', 'inconclusive', 'not_evaluable', 'no_expected', 'not_hit', 'unchecked', 'unreachable', 'passed']
/** 只列數量不是零的結果。 */
const targetCounts = (counts: ExampleTargetCounts): string => TARGET_RESULTS.filter(result => counts[result] > 0).map(result => t('spec.matrix.targetCount', { result: label('spec.targetResult', result), count: counts[result] })).join(t('spec.matrix.levelSeparator'))
/** 結果的語氣：通過是成功，不符是錯誤，經證實走不到是中性，其餘是要注意的。顏色之外一定有圖示和文字。 */
const targetIcon = (result: ExampleTargetResult): string => result === 'passed' ? 'i-lucide-circle-check' : result === 'mismatch' ? 'i-lucide-circle-x' : result === 'unreachable' ? 'i-lucide-info' : 'i-lucide-circle-alert'
const targetTone = (result: ExampleTargetResult): string => result === 'passed' ? 'text-success' : result === 'mismatch' ? 'text-error' : result === 'unreachable' ? 'text-muted' : 'text-warning'
/** 目標的名稱：定義、門檻和分支寫 key，guard 寫條件事件，invariant 錨點寫錨定的位置，結果的錨點和 `effect` 寫操作和結果的 key；都沒有時寫在 Rule 裡的位置。 */
function targetName(target: TraceabilityExampleTarget): string {
	if (target.kind === 'guard') return target.eventKey ?? target.event ?? target.path
	if (target.kind === 'invariant_anchor' || target.kind === 'outcome' || target.kind === 'effect') return [target.display, target.key].filter(Boolean).join(' ') || target.path
	if (target.kind === 'threshold') return [target.key, target.operator].filter(Boolean).join(' ') || target.path
	return target.key ?? target.path
}
/**
 * 目標的結果：通過時依目標的種類寫實際檢查了什麼（D265）；公式、Predicate 只是上游經過時不寫成它自己的預期值一致。無法判斷寫出原因，其他照結果。
 */
function targetResultLabel(target: TraceabilityExampleTarget): string {
	if (target.result === 'passed') return target.passedVia === 'upstream' ? t('spec.matrix.targetPassedUpstream') : label('spec.targetPassed', target.kind)
	if (target.result === 'inconclusive') return t('spec.matrix.targetInconclusive')
	return label('spec.targetResult', target.result)
}
/** 有關的情境：每個情境一筆，寫情境的 title 和每一種結果的列數（問題在前）。 */
function targetScenarios(target: Pick<TraceabilityExampleTarget, 'scenarios'>): readonly Readonly<{ key: string; text: string }>[] {
	return target.scenarios.map(item => ({
		key: item.scenarioId,
		text: t('spec.matrix.targetScenario', {
			scenario: item.title || item.scenarioId,
			counts: TARGET_RESULTS.filter(result => (item.counts[result as keyof typeof item.counts] ?? 0) > 0).map(result => t('spec.matrix.targetRowCount', { result: label('spec.targetResult', result), count: item.counts[result as keyof typeof item.counts]! })).join(t('spec.matrix.levelSeparator')),
		}),
	}))
}
/** 操作的一個結果目標的結果：通過時寫實際檢查了什麼（列算出的結果和結果欄一致，D265），其他照結果。 */
const outcomeResultLabel = (outcome: TraceabilityOperationRow['outcomes'][number]): string => outcome.result === 'passed' ? t('spec.matrix.operationOutcomePassed') : outcome.result === 'no_expected' ? t('spec.matrix.operationOutcomeNoExpected') : label('spec.targetResult', outcome.result)
/** 沒命中的門檻：同一條 Rule 的邊界覆蓋診斷裡建議的例子列數（目標只指向那一筆，不另外帶一份）。 */
function targetSuggestions(row: TraceabilityRow, target: TraceabilityExampleTarget): number {
	if (!target.boundaryFinding) return 0
	return row.findings.find(finding => finding.code === 'example.boundary_uncovered' && finding.path === target.path && finding.target === target.definition)?.suggestions?.length ?? 0
}

type Detail = Readonly<{ key: string; heading: string; claim: string; assumptions: readonly string[] }>
/** 一列的「檢查的細節」：每一筆依據和每一個檢查標示，伺服器寫的主張和假設原樣列出（英文）。 */
function details(row: TraceabilityRow): readonly Detail[] {
	const list: Detail[] = []
	for (const [index, evidence] of row.evidence.entries()) list.push({ key: `e${index}`, heading: `${label('spec.evidence', evidence.kind)} · ${label('spec.level', evidence.level)}`, claim: evidence.claim, assumptions: evidence.assumptions })
	const marks: CoverageCheckMark[] = [...row.marks]
	for (const cell of row.scenarios) marks.push(...[cell.mark, cell.examplesMark].filter((mark): mark is CoverageCheckMark => mark !== undefined))
	for (const cell of row.lifecycle) if (cell.mark) marks.push(cell.mark)
	for (const [index, mark] of marks.entries()) list.push({ key: `m${index}`, heading: markLabel(mark), claim: mark.claim, assumptions: [] })
	if (row.boundaries) list.push({ key: 'b', heading: t('spec.matrix.boundaries', { thresholds: `${row.boundaries.thresholds.covered}/${row.boundaries.thresholds.total}`, ends: `${row.boundaries.domainEnds.covered}/${row.boundaries.domainEnds.total}` }), claim: row.boundaries.claim, assumptions: [] })
	return list
}
</script>

<template>
  <section
    class="space-y-4"
    aria-labelledby="spec-matrix-heading"
    data-spec-matrix
  >
    <div class="space-y-1">
      <h3
        id="spec-matrix-heading"
        class="text-title font-semibold text-highlighted"
      >
        {{ t('spec.matrix.title') }}
      </h3>
      <p class="text-sm text-muted">
        {{ t('spec.matrix.subtitle') }}
      </p>
    </div>

    <WbLoadError
      v-if="failed && first.error.value"
      :title="t('spec.matrix.loadError')"
      :error="first.error.value"
      @retry="first.refresh()"
    />

    <div
      v-if="first.data.value || props.feature"
      class="flex flex-wrap items-end gap-x-6 gap-y-3"
    >
      <UFormField
        :label="t('spec.matrix.filter.label')"
        name="feature"
      >
        <USelect
          v-model="filter"
          :items="filterItems"
          class="min-w-56"
          data-spec-matrix-filter
        />
      </UFormField>
      <p
        v-if="view"
        class="text-sm text-default"
        data-spec-matrix-summary
      >
        {{ t('spec.matrix.summary', { counted: view.summary.counted, covered: view.summary.covered, gaps: view.summary.gaps }) }}
        <span
          v-if="view.summary.undecided"
          data-spec-matrix-undecided-count
        >· {{ t('spec.matrix.undecided', { undecided: view.summary.undecided }) }}</span>
        <span
          v-if="props.feature"
          class="text-muted"
        >{{ t('spec.matrix.workspace', { counted: view.workspace.counted, covered: view.workspace.covered, gaps: view.workspace.gaps }) }}</span>
      </p>
      <p
        v-if="view"
        class="text-sm text-default"
        data-spec-matrix-levels
      >
        {{ t('spec.matrix.byLevel', { levels: levelCounts(view.summary.byLevel) }) }}
        <span
          v-if="props.feature"
          class="text-muted"
        >{{ t('spec.matrix.byLevelWorkspace', { levels: levelCounts(view.workspace.byLevel) }) }}</span>
      </p>
      <p
        v-if="view"
        class="text-sm text-default"
        data-spec-matrix-normalization
      >
        {{ t('spec.matrix.normalization', { counted: view.summary.normalization.counted, structured: view.summary.normalization.structured }) }}
        <span
          v-if="view.summary.normalization.notNeeded > 0"
          class="text-muted"
        >{{ t('spec.matrix.normalizationNotNeeded', { notNeeded: view.summary.normalization.notNeeded }) }}</span>
        <span
          v-if="props.feature"
          class="text-muted"
        >{{ t('spec.matrix.normalizationWorkspace', { counted: view.workspace.normalization.counted, structured: view.workspace.normalization.structured }) }}</span>
      </p>
      <p
        v-if="view"
        class="text-sm text-default"
        data-spec-matrix-targets-summary
      >
        {{ t('spec.matrix.targetsSummary', { counts: targetCounts(view.summary.exampleTargets.counts) || t('spec.matrix.targetsNone'), textOnly: view.summary.exampleTargets.textOnly }) }}
      </p>
      <details
        v-if="view && view.operations.length > 0"
        class="text-sm text-default"
        data-spec-matrix-operations
      >
        <summary class="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
          {{ t('spec.matrix.operationsSummary', { operations: view.workspace.operationOutcomes.operations, counts: targetCounts(view.workspace.operationOutcomes.counts) || t('spec.matrix.targetsNone'), gaps: view.workspace.operationOutcomes.gaps }, view.workspace.operationOutcomes.operations) }}
        </summary>
        <ul class="mt-2 space-y-2 text-xs text-muted">
          <li
            v-for="operation in view.operations"
            :key="operation.nodeId"
            :data-spec-matrix-operation="operation.key"
          >
            <code
              class="font-mono text-default"
              translate="no"
            >{{ operation.key }}</code>
            <ul class="mt-1 space-y-1 ps-4">
              <li
                v-for="outcome in operation.outcomes"
                :key="outcome.outcome"
                :data-spec-matrix-outcome="outcome.key"
                :data-spec-matrix-target-result="outcome.result"
              >
                <span class="flex items-start gap-1">
                  <UIcon
                    :name="targetIcon(outcome.result)"
                    class="mt-0.5 size-3.5 shrink-0"
                    :class="targetTone(outcome.result)"
                    aria-hidden="true"
                  />
                  <span><code
                    class="font-mono"
                    translate="no"
                  >{{ outcome.key }}</code>{{ t('spec.matrix.targetResultSeparator') }}<span class="text-default">{{ outcomeResultLabel(outcome) }}</span><template v-if="outcome.gap">{{ t('spec.matrix.targetResultSeparator') }}{{ t('spec.matrix.operationOutcomeGap') }}</template></span>
                </span>
                <span
                  v-for="group in targetScenarios(outcome)"
                  :key="group.key"
                  class="block"
                >{{ group.text }}</span>
              </li>
            </ul>
          </li>
        </ul>
      </details>
    </div>
    <p
      v-if="!view && !failed"
      class="text-sm text-muted"
      role="status"
    >
      {{ t('common.loading') }}
    </p>

    <template v-if="view">
      <p
        v-if="rows.length === 0"
        class="rounded-lg border border-default p-6 text-sm text-muted"
        data-spec-matrix-empty
      >
        {{ t('spec.matrix.empty') }}
      </p>
      <div
        v-else
        class="overflow-x-auto rounded-lg border border-default"
      >
        <table class="w-full min-w-[56rem] text-sm">
          <thead>
            <tr class="text-left text-xs text-muted">
              <th
                scope="col"
                class="w-[34%] px-3 py-2 font-medium"
                data-spec-matrix-column="rule"
              >
                {{ t('spec.matrix.columns.rule') }}
              </th>
              <th
                scope="col"
                class="px-3 py-2 font-medium"
                data-spec-matrix-column="evidence"
              >
                {{ t('spec.matrix.columns.evidence') }}
              </th>
              <th
                v-for="column in view.columns"
                :key="column"
                scope="col"
                class="px-3 py-2 font-medium"
                :data-spec-matrix-column="column"
              >
                {{ label('spec.matrix.columns', column) }}
              </th>
            </tr>
          </thead>
          <tbody class="divide-y divide-default">
            <template
              v-for="item in grouped"
              :key="item.row.rule.id"
            >
              <tr
                v-if="item.heading"
                class="bg-elevated/50"
                :data-spec-matrix-feature="item.row.feature.id"
              >
                <th
                  scope="colgroup"
                  :colspan="2 + view.columns.length"
                  class="px-3 py-1.5 text-left text-xs font-medium text-muted"
                >
                  <ULink
                    :to="props.linkTo(item.row.feature.id)"
                    class="underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  >
                    <bdi v-if="item.row.feature.title">{{ item.row.feature.title }}</bdi>
                    <code
                      v-else
                      class="font-mono"
                      translate="no"
                    >{{ item.row.feature.id }}</code>
                  </ULink>
                  <span v-if="item.row.feature.deleted || item.row.feature.missing"> · {{ item.row.feature.missing ? t('spec.missing') : t('spec.deleted') }}</span>
                </th>
              </tr>
              <tr
                class="align-top"
                :data-spec-matrix-row="item.row.rule.id"
                :data-spec-matrix-status="item.row.status"
              >
                <th
                  scope="row"
                  class="space-y-1 px-3 py-2 text-left font-normal"
                >
                  <ULink
                    :to="props.linkTo(item.row.rule.id)"
                    class="text-default underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    :data-spec-matrix-rule-link="item.row.rule.id"
                  >
                    <bdi v-if="item.row.rule.statement">{{ item.row.rule.statement }}</bdi>
                    <code
                      v-else
                      class="font-mono text-xs"
                      translate="no"
                    >{{ item.row.rule.id }}</code>
                  </ULink>
                  <UBadge
                    v-if="item.row.normalization.hint"
                    color="neutral"
                    variant="subtle"
                    icon="i-lucide-hash"
                    class="ms-2"
                    :label="t('spec.matrix.normalizationHint')"
                    data-spec-matrix-normalization-hint
                  />
                  <details
                    v-if="item.details.length || item.row.findings.length || item.row.exampleTargets.targets.length"
                    class="text-xs text-muted"
                    data-spec-matrix-details
                  >
                    <summary class="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
                      {{ t('spec.matrix.details') }}
                    </summary>
                    <ul class="mt-1 space-y-2">
                      <li
                        v-for="detail in item.details"
                        :key="detail.key"
                      >
                        <span class="block font-medium text-default">{{ detail.heading }}</span>
                        <span
                          class="block"
                          lang="en"
                          translate="no"
                        >{{ detail.claim }}</span>
                        <span
                          v-for="(assumption, index) in detail.assumptions"
                          :key="index"
                          class="block"
                        >
                          {{ t('spec.matrix.assumption') }}
                          <span
                            lang="en"
                            translate="no"
                          >{{ assumption }}</span>
                        </span>
                      </li>
                      <li
                        v-for="(finding, index) in item.row.findings"
                        :key="`f${index}`"
                        data-spec-matrix-finding
                      >
                        {{ diagnosticText(finding) }}
                      </li>
                      <li
                        v-for="(target, index) in item.row.exampleTargets.targets"
                        :key="`t${index}`"
                        :data-spec-matrix-target="target.kind"
                        :data-spec-matrix-target-result="target.result"
                      >
                        <span class="flex items-start gap-1">
                          <UIcon
                            :name="targetIcon(target.result)"
                            class="mt-0.5 size-3.5 shrink-0"
                            :class="targetTone(target.result)"
                            aria-hidden="true"
                          />
                          <!-- 種類、名稱和結果在同一行：結果一定跟著它說的是哪個目標（D265）。 -->
                          <span><span class="font-medium text-default">{{ label('spec.targetKind', target.kind) }}</span> <code
                            class="font-mono"
                            translate="no"
                          >{{ targetName(target) }}</code>{{ t('spec.matrix.targetResultSeparator') }}<span class="text-default">{{ targetResultLabel(target) }}</span></span>
                        </span>
                        <span
                          v-for="group in targetScenarios(target)"
                          :key="group.key"
                          class="block"
                        >{{ group.text }}</span>
                        <span
                          v-if="targetSuggestions(item.row, target) > 0"
                          class="block"
                        >{{ t('spec.matrix.targetSuggestions', { count: targetSuggestions(item.row, target) }) }}</span>
                      </li>
                    </ul>
                  </details>
                </th>
                <td class="px-3 py-2">
                  <UBadge
                    v-if="item.row.status === 'gap'"
                    color="warning"
                    variant="subtle"
                    icon="i-lucide-circle-dashed"
                    :label="t('spec.matrix.gap')"
                    data-spec-matrix-gap
                  />
                  <UBadge
                    v-else-if="item.row.status === 'undecided'"
                    color="warning"
                    variant="subtle"
                    icon="i-lucide-circle-dashed"
                    :label="item.row.checksPending ? t('spec.matrix.undecidedPending') : t('spec.matrix.undecidedUnavailable')"
                    data-spec-matrix-undecided
                  />
                  <ul
                    v-else
                    class="space-y-1.5"
                  >
                    <li
                      v-if="item.row.strongestLevel"
                      class="flex items-center gap-1.5"
                    >
                      <UBadge
                        :color="STRONGEST_BADGE[item.row.strongestLevel].color"
                        variant="subtle"
                        :icon="STRONGEST_BADGE[item.row.strongestLevel].icon"
                        :label="t('spec.matrix.strongest', { level: label('spec.level', item.row.strongestLevel) })"
                        :data-spec-matrix-strongest="item.row.strongestLevel"
                      />
                    </li>
                    <li
                      v-if="item.row.checksPending || item.row.checksUnavailable"
                      class="text-xs text-warning"
                      data-spec-matrix-more
                    >
                      {{ item.row.checksPending ? t('spec.matrix.morePending') : t('spec.matrix.moreUnavailable') }}
                    </li>
                    <li
                      v-for="(evidence, index) in item.row.evidence"
                      :key="index"
                      class="flex flex-wrap items-center gap-1.5"
                      data-spec-evidence
                    >
                      <UBadge
                        color="neutral"
                        variant="subtle"
                        :icon="EVIDENCE_ICONS[evidence.kind] ?? 'i-lucide-circle-check'"
                        :label="label('spec.evidence', evidence.kind)"
                        :data-spec-evidence-kind="evidence.kind"
                      />
                      <UBadge
                        color="neutral"
                        variant="outline"
                        :label="t('spec.matrix.level', { level: label('spec.level', evidence.level) })"
                        :data-spec-evidence-level="evidence.level"
                      />
                    </li>
                    <li
                      v-for="(mark, index) in item.row.marks"
                      :key="`m${index}`"
                      class="flex items-start gap-1 text-xs text-muted"
                      :data-spec-mark="mark.source"
                    >
                      <UIcon
                        name="i-lucide-circle-check"
                        class="mt-0.5 size-3.5 shrink-0 text-success"
                        aria-hidden="true"
                      />
                      {{ markLabel(mark) }}
                    </li>
                  </ul>
                  <p
                    class="mt-1.5 text-xs text-muted"
                    data-spec-matrix-targets
                  >
                    {{ item.row.exampleTargets.textOnly ? t('spec.matrix.textOnly') : t('spec.matrix.targets', { counts: targetCounts(item.row.exampleTargets.counts) }) }}
                  </p>
                </td>
                <td
                  class="px-3 py-2"
                  data-spec-matrix-cell="scenario"
                >
                  <ul
                    v-if="item.row.scenarios.length"
                    class="space-y-1.5"
                  >
                    <li
                      v-for="cell in item.row.scenarios"
                      :key="cell.scenarioId"
                      class="space-y-0.5"
                    >
                      <ULink
                        :to="props.linkTo(cell.scenarioId)"
                        class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                      >
                        <bdi v-if="cell.title">{{ cell.title }}</bdi>
                        <code
                          v-else
                          class="font-mono text-xs"
                          translate="no"
                        >{{ cell.scenarioId }}</code>
                      </ULink>
                      <span
                        v-for="mark in [cell.mark, cell.examplesMark].filter(found => found !== undefined)"
                        :key="mark.source"
                        class="flex items-start gap-1 text-xs text-muted"
                        :data-spec-mark="mark.source"
                      >
                        <UIcon
                          name="i-lucide-circle-check"
                          class="mt-0.5 size-3.5 shrink-0 text-success"
                          aria-hidden="true"
                        />
                        {{ markLabel(mark) }}
                      </span>
                    </li>
                  </ul>
                  <span
                    v-else
                    class="text-dimmed"
                  >
                    <span aria-hidden="true">—</span>
                    <span class="sr-only">{{ t('spec.matrix.emptyCell') }}</span>
                  </span>
                </td>
                <td
                  class="px-3 py-2"
                  data-spec-matrix-cell="lifecycle"
                >
                  <ul
                    v-if="item.row.lifecycle.length"
                    class="space-y-1.5"
                  >
                    <li
                      v-for="(cell, index) in item.row.lifecycle"
                      :key="index"
                      class="space-y-0.5"
                      :data-spec-anchor-status="cell.status"
                    >
                      <span class="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        <span class="text-xs text-muted">{{ label('spec.anchorKind', cell.kind) }}</span>
                        <ULink
                          :to="props.linkTo(cell.lifecycleId)"
                          class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                        >
                          <bdi v-if="cell.title">{{ cell.title }}</bdi>
                          <code
                            v-else
                            class="font-mono text-xs"
                            translate="no"
                          >{{ cell.lifecycleId }}</code>
                        </ULink>
                        <code
                          v-if="cell.display"
                          class="font-mono text-xs"
                          translate="no"
                        >{{ cell.display }}</code>
                        <code
                          v-if="cell.predicateKey"
                          class="font-mono text-xs text-muted"
                          translate="no"
                        >{{ cell.predicateKey }}</code>
                      </span>
                      <span
                        class="flex items-start gap-1 text-xs"
                        :class="statusTone(cell.status)"
                      >
                        <UIcon
                          :name="statusIcon(cell.status)"
                          class="mt-0.5 size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                        <span class="text-default">{{ label('spec.anchorStatus', cell.status) }}</span>
                      </span>
                      <span
                        v-if="cell.mark"
                        class="flex items-start gap-1 text-xs text-muted"
                        :data-spec-mark="cell.mark.source"
                      >
                        <UIcon
                          name="i-lucide-circle-check"
                          class="mt-0.5 size-3.5 shrink-0 text-success"
                          aria-hidden="true"
                        />
                        {{ markLabel(cell.mark) }}
                      </span>
                    </li>
                  </ul>
                  <span
                    v-else
                    class="text-dimmed"
                  >
                    <span aria-hidden="true">—</span>
                    <span class="sr-only">{{ t('spec.matrix.emptyCell') }}</span>
                  </span>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>

      <div
        v-if="nextOffset !== undefined"
        class="flex items-center gap-3"
      >
        <UButton
          color="neutral"
          variant="outline"
          :label="t('spec.matrix.more')"
          :loading="loadingMore.pending.value"
          data-spec-matrix-more
          @click="more"
        />
        <span class="text-xs text-muted">{{ t('spec.matrix.shown', { shown: rows.length, total: view.total }) }}</span>
      </div>
    </template>
  </section>
</template>
