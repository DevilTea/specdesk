<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { OutlineEntryView, SemanticNodeSourceView } from '../../../src/server/projects/semantic-views'
import SpecDecisionCheck from './SpecDecisionCheck.vue'
import SpecDataVersions from './SpecDataVersions.vue'
import SpecDefinitions from './SpecDefinitions.vue'
import SpecEffects from './SpecEffects.vue'
import SpecExamplesTable from './SpecExamplesTable.vue'
import SpecFeaturePage from './SpecFeaturePage.vue'
import SpecFindings from './SpecFindings.vue'
import SpecLifecycleViews from './SpecLifecycleViews.vue'
import SpecNounType from './SpecNounType.vue'
import SpecRuleExamples from './SpecRuleExamples.vue'
import SpecProblemLine from './SpecProblemLine.vue'
import SpecReached from './SpecReached.vue'
import SpecRuleExample from './SpecRuleExample.vue'
import SpecScenarioPath from './SpecScenarioPath.vue'
import SpecSegments from './SpecSegments.vue'
import SpecThreadPin from './SpecThreadPin.vue'
import SpecModeSwitch from './SpecModeSwitch.vue'
import SpecSection from './SpecSection.vue'
import SpecClaims from './SpecClaims.vue'
import SpecState from './SpecState.vue'
import WbLoadError from '../workbench/WbLoadError.vue'
import { useProject } from '../../composables/useProject'
import { useResource } from '../../composables/useResource'
import { useWhilePending } from '../../composables/useWhilePending'
import { useSpecCommit } from '../../composables/useSpecCommit'
import { useSpecMode } from '../../composables/useSpecMode'
import { useSpecThreadPins } from '../../composables/useSpecThreadPins'
import { diagnosticText } from '../../utils/diagnostic-copy'
import { reachedOf } from '../../utils/spec-claims'
import { specStateLayout } from '../../utils/spec-state'
import { exampleTableLayout } from '../../utils/spec-structured'
import { cellText, decisionTableLayout, outlineNames, specNodeKind, specStepGroups, SPEC_KIND_ICONS, type SpecSource } from '../../utils/spec-view'

/**
 * 一個語意規格節點的檢視（P1-26；11 §6）：唯讀（D9：規格內容由 Agent 透過 MCP 撰寫）。Rule 看得到 statement、錨點（連到哪份 Lifecycle 的
 * 哪個事件或狀態）和決策表；其他種類是它自己的欄位和關係。結構化的內文各有自己的元件（W-03i2）：Lifecycle 的模型檢查、狀態圖、折疊圖和
 * 可用事件表（`SpecLifecycleViews`），決策表的檢查結果和區域（`SpecDecisionCheck`），公式和 Predicate（`SpecDefinitions`）和它們在例子上的
 * 值（`SpecRuleExamples`），名詞的型別和被誰引用（`SpecNounType`），名詞和 Lifecycle 屬於誰、一開始和自己怎麼變（`SpecState`），Rule 的主張（`SpecClaims`），例子表
 * （`SpecExamplesTable`）。
 *
 * 節點讀到之後，頁面可以放這個節點的 Review 留言串（`threads` slot，D422），slot 帶節點的種類和例子表的列；頁面另外提供留言 pin
 * （`useSpecThreadPins`，D435 (7)），標題旁和例子表每一列上的 pin 由它決定顯示和打開什麼。
 *
 * **版面**：最上面是摘要（種類、名稱、所屬的功能和節點自己的簡短欄位，例如 Story 的角色、Feature 和 Lifecycle 的說明、名詞的定義），
 * 其餘每一塊是可以收合的區塊（`SpecSection`）。最常看的區塊（錨點、決策表和它的檢查、公式、步驟、例子表、名詞型別、狀態圖、關係）
 * 預設展開；分析的細節（例子怎麼用到這條 Rule、折疊圖、可用事件表）預設收合，標題旁邊照樣寫出要注意的地方。收合只是不顯示，
 * 內容都還在、照樣讀。
 *
 * **閱讀和作者模式**（11 §6〔共識：D435〕，`useSpecMode`）：最上面切換。Feature 在兩種模式都是 Feature 頁（`SpecFeaturePage`，D457、D460），
 * 作者模式另外顯示結果和提示，下面接著識別碼和診斷；其他種類在閱讀模式不顯示作者用的資訊（內容的診斷、沒有標示的數字、識別碼）。作者模式和原本的檢視相同。
 *
 * 內容是資料，只用插值顯示（`<bdi>`），不當 HTML。名稱從大綱查（`entries`）；查不到的（已刪除、不在這個來源）顯示 ID。
 */
const props = defineProps<{
	source: SpecSource
	nodeId: string
	entries: readonly OutlineEntryView[]
	/** 頁面上寫的 commit（大綱那一次讀的）；和這裡顯示的不一樣時重讀（`useSpecCommit`）。 */
	commit?: string
	linkTo: (id: string) => RouteLocationRaw
}>()
const emit = defineEmits<{ commit: [gitCommit: string] }>()
const { t, te } = useI18n()
const context = useProject()

/** 讀節點時一起要的 Lifecycle 畫面（不是 Lifecycle 的節點沒有影響）；可用事件表要列舉可達狀態，按了才另外讀。 */
const NODE_LIFECYCLE_VIEWS = 'diagrams,folded'

const read = useResource(
	() => $fetch<SemanticNodeSourceView>(context.api(`/semantic/nodes/${encodeURIComponent(props.nodeId)}`), { query: { ...props.source, lifecycleViews: NODE_LIFECYCLE_VIEWS }, cache: 'no-store' }),
	t('spec.node.loadError'),
)
onMounted(() => { void read.refresh() })
watch(() => props.nodeId, () => { void read.refresh() })

/** 重新讀取時 `useResource` 會留著上一筆：只顯示現在要看的這個節點的內容。 */
const view = computed(() => read.data.value?.node.id === props.nodeId ? read.data.value : undefined)
/** 讀取失敗，而且沒有正在重讀（換節點時上一個節點的錯誤不留在畫面上）。 */
const failed = computed(() => read.error.value !== undefined && !read.loading.value)
useSpecCommit(() => view.value, () => props.commit, read.refresh, commit => emit('commit', commit))
/** 節點、公式、性質或 Feature 頁的 Rule 有一個還在檢查（D499）。 */
const pending = computed(() => {
	const shown = view.value
	return shown !== undefined && (shown.checksPending === true || [...shown.definitions ?? [], ...shown.properties ?? [], ...shown.featurePage?.rules ?? [], ...shown.featurePage?.constraints ?? []].some(item => item.checksPending === true))
})
useWhilePending(() => read.data.value, () => pending.value, read.refresh, () => `${props.nodeId} ${props.commit ?? ''}`)
const node = computed(() => view.value?.node)
const kind = computed(() => specNodeKind(node.value?.kind ?? ''))
const data = computed<Readonly<Record<string, unknown>>>(() => node.value?.data ?? {})
const names = computed(() => outlineNames(props.entries))
const { reading } = useSpecMode()
/** Feature：兩種模式都是 Feature 頁（11 §6「Feature 頁」〔共識：D457〕）。 */
const featurePage = computed(() => kind.value === 'feature' && view.value?.featurePage !== undefined)
/** 閱讀模式的 Rule（D435 (4)）：第 1 層是陳述和一行問題，第 2 層是一個例子，第 3 層（完整的表、公式、全部例子和情境）按了才展開。 */
const ruleReading = computed(() => reading.value && kind.value === 'rule')
/**
 * 閱讀模式的 Scenario（D435 (5)）：第 1 層是 title 和它示範什麼，第 2 層是步驟（填第一列例子的值）和狀態圖上的路徑，第 3 層（完整的步驟、
 * 例子表）按了才展開。
 */
const scenarioReading = computed(() => reading.value && kind.value === 'scenario')
const fullOpen = shallowRef(false)
watch(() => props.nodeId, () => { fullOpen.value = false })
const pins = useSpecThreadPins()
/** 閱讀模式收起例子表時，例子列上還開著的留言串有幾串（homelab 比對 #215：列上的 pin 要展開細節才看得到，先在按鈕旁說一聲）。 */
const rowThreads = computed(() => {
	if (pins === undefined || kind.value !== 'scenario') return 0
	const rows = exampleTableLayout(data.value.examples)?.rows ?? []
	return rows.reduce((sum, row) => sum + pins.count(row.id), 0)
})
/** 第 3 層收著：閱讀模式的 Rule 或 Scenario 沒有按「看完整內容」時。 */
const folded = computed(() => (ruleReading.value || scenarioReading.value) && !fullOpen.value)
/** 閱讀模式第 2 層的步驟：有例子表時填第一列的值，沒有時是原本的步驟（分段，名詞滑過看定義，D435 (6)）。 */
const readingSteps = computed(() => specStepGroups(view.value?.readingText?.filledSteps ?? view.value?.readingText?.steps))
/** 第 2 層的步驟裡有沒有填進例子的值：沒有時不寫「取自例子…的值」。 */
const stepsHaveValues = computed(() => readingSteps.value.some(group => group.lines.some(line => line.some(segment => segment.value !== undefined && segment.text !== ''))))
/** 分段的文字裡名詞的提示（D435 (6)）。 */
const hints = computed(() => view.value?.nounHints)
/** Rule 的 statement 和名詞的定義分段（D435 (6)）；沒有時照原本的顯示字串。 */
const statementSegments = computed(() => kind.value === 'rule' && view.value?.readingText?.statement?.length ? view.value.readingText.statement : undefined)
const definitionSegments = computed(() => kind.value === 'noun' && view.value?.readingText?.definition?.length ? view.value.readingText.definition : undefined)

/** Lifecycle 頁：點了哪個經過它的 Scenario，狀態圖標出它的路徑（D435 (5)）。換了節點就清掉。 */
const throughId = shallowRef<string>()
watch(() => props.nodeId, () => { throughId.value = undefined })
const throughPath = computed(() => view.value?.scenarios?.find(item => item.id === throughId.value)?.path)

type Json = Readonly<Record<string, unknown>>
const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const str = (value: unknown): string => typeof value === 'string' ? value : ''
const ids = (value: unknown): readonly string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

const title = computed(() => {
	if (!node.value) return ''
	if (kind.value === 'rule') return node.value.statementText ?? ''
	if (kind.value === 'lifecycle') return isJson(data.value.subject) ? str(data.value.subject.title) : ''
	return str(data.value.title)
})

type Linked = Readonly<{ id: string; kind: ReturnType<typeof specNodeKind>; title: string }>
const linked = (id: string): Linked => {
	const found = names.value.get(id)
	return { id, kind: specNodeKind(found?.kind ?? ''), title: found?.title ?? '' }
}

// ---- 各種類自己的內容 ----
const parent = computed(() => kind.value === 'rule' && typeof data.value.parent === 'string' ? linked(data.value.parent) : undefined)
const motivates = computed(() => kind.value === 'story' ? ids(data.value.motivates).map(linked) : [])
const demonstrates = computed(() => kind.value === 'scenario' ? ids(data.value.demonstrates).map(linked) : [])
const rules = computed(() => view.value?.rules ?? [])
/** 示範這個節點的 Scenario（Rule 和 Feature 才有）。 */
const demonstratedBy = computed(() => kind.value === 'rule' || kind.value === 'feature'
	? props.entries.filter(entry => entry.kind === 'scenario' && (entry.demonstrates ?? []).includes(props.nodeId)).map(entry => linked(entry.id))
	: [])
const storyFields = computed(() => kind.value === 'story' ? (['actor', 'goal', 'value'] as const).map(field => ({ field, value: str(data.value[field]) })).filter(item => item.value) : [])
const steps = computed(() => specStepGroups(view.value?.readingText?.steps))
/** 讀回的名詞或事件：`{ id, key }`，寫回時用 ID（D463）。 */
type KeyedRef = Readonly<{ id: string; key: string }>
const keyedRef = (value: unknown): KeyedRef => isJson(value) ? { id: str(value.id), key: str(value.key) } : { id: str(value), key: '' }
/** 操作（D463）：`params` 和每個結果（照順序，順序是合成時的優先順序）。 */
const operationParams = computed(() => kind.value === 'operation' && Array.isArray(data.value.params) ? data.value.params.map(keyedRef) : [])
type OutcomeRow = Readonly<{ id: string; key: string; code: string; title: string; kind: string; environment: boolean; changes: readonly KeyedRef[]; returns: readonly KeyedRef[]; choices: readonly Readonly<KeyedRef & { fresh: boolean }>[]; events: readonly Readonly<{ lifecycle: Linked; event: KeyedRef; whenUnavailable: string }>[]; creates?: Linked; whenExists: string }>
const operationOutcomes = computed<readonly OutcomeRow[]>(() => {
	if (kind.value !== 'operation' || !Array.isArray(data.value.outcomes)) return []
	return data.value.outcomes.filter(isJson).map(outcome => ({
		id: str(outcome.id),
		key: str(outcome.key),
		code: str(outcome.code),
		title: str(outcome.title),
		kind: str(outcome.kind),
		environment: outcome.source === 'environment',
		changes: Array.isArray(outcome.changes) ? outcome.changes.map(keyedRef) : [],
		returns: Array.isArray(outcome.returns) ? outcome.returns.map(keyedRef) : [],
		choices: Array.isArray(outcome.choices) ? outcome.choices.filter(isJson).map(choice => ({ ...keyedRef(choice.noun), fresh: choice.fresh === true })) : [],
		events: Array.isArray(outcome.events) ? outcome.events.filter(isJson).map(event => ({ lifecycle: linked(str(event.lifecycleId)), event: keyedRef(event.event), whenUnavailable: str(event.whenUnavailable) })) : [],
		...(typeof outcome.creates === 'string' ? { creates: linked(outcome.creates) } : {}),
		whenExists: str(outcome.whenExists),
	}))
})
/** 名詞和 Lifecycle 的「屬於誰」「一開始」「自己怎麼變」（17 §9.4）；都沒有時不顯示。 */
const stateLayout = computed(() => kind.value === 'noun' || kind.value === 'lifecycle' ? specStateLayout(data.value, view.value?.initialUnknown === true) : undefined)
const lifecycleSummary = computed(() => kind.value === 'lifecycle' && isJson(data.value.subject) ? str(data.value.subject.summary) : '')

/** 錨點的一列：錨在 Lifecycle 上時 `target` 是 Lifecycle，錨在操作上（D463）時 `target` 是操作、`where` 是 `outcome`，`display` 是結果的 `key`；錨在名詞上（形狀）時 `target` 是名詞、`display` 是欄位。 */
type AnchorRow = Readonly<{ key: string; kind: string; target: Linked; where: 'event' | 'state' | 'whole' | 'outcome' | 'fields'; display: string; predicate: string }>
const anchors = computed<readonly AnchorRow[]>(() => {
	if (kind.value !== 'rule' || !Array.isArray(data.value.anchors)) return []
	return data.value.anchors.filter(isJson).map((anchor, index) => {
		const predicate = isJson(anchor.predicate) ? str(anchor.predicate.key) || str(anchor.predicate.id) : str(anchor.predicate)
		if (anchor.operationId !== undefined) {
			const outcome = str(anchor.outcome)
			return { key: String(index), kind: str(anchor.kind), target: linked(str(anchor.operationId)), where: outcome ? 'outcome' as const : 'whole' as const, display: view.value?.outcomes?.[outcome]?.key ?? outcome, predicate }
		}
		if (anchor.nounId !== undefined) {
			const fields = Array.isArray(anchor.fields) ? anchor.fields.map(field => Array.isArray(field) ? field.join('.') : str(field)) : []
			return { key: String(index), kind: str(anchor.kind), target: linked(str(anchor.nounId)), where: 'fields' as const, display: fields.join(', '), predicate }
		}
		const where = anchor.event !== undefined ? 'event' as const : anchor.state !== undefined ? 'state' as const : 'whole' as const
		return { key: String(index), kind: str(anchor.kind), target: linked(str(anchor.lifecycleId)), where, display: str(anchor.display), predicate }
	})
})
/** 沒有標示的數字（W-08，D413）：statement 文字片段裡還沒標成數值或純文字的數字，照出現的順序。 */
const unmarkedNumbers = computed(() => kind.value === 'rule' ? (view.value?.unmarkedNumbers ?? []).flatMap(item => item.numbers.map(number => number.text)) : [])
/** 例子表的列（Scenario 才有）：留言串可以錨定在一列上（`{ node, row }`，D422、D357）；只列有自己 ID 的列。 */
const exampleRows = computed(() => {
	if (kind.value !== 'scenario' || !isJson(data.value.examples) || !Array.isArray(data.value.examples.rows)) return []
	return data.value.examples.rows.filter(isJson).flatMap(row => typeof row.id === 'string' && row.id !== '' ? [{ id: row.id, ...(str(row.title) ? { title: str(row.title) } : {}) }] : [])
})
const anchorKindLabel = (value: string): string => te(`spec.anchorKind.${value}`) ? t(`spec.anchorKind.${value}`) : value

/** 操作的一個結果的 `effect`。 */
const effectsAfter = (outcome: string) => (view.value?.effects ?? []).filter(effect => effect.outcome === outcome)
const table = computed(() => kind.value === 'rule' && data.value.decisionTable !== undefined ? decisionTableLayout(data.value.decisionTable, view.value?.decisionTableColumns) : undefined)
const tableUnreadable = computed(() => kind.value === 'rule' && data.value.decisionTable !== undefined && !table.value)
const hitPolicyLabel = (value: string): string => {
	const key = `spec.table.hitPolicy.${value.replaceAll('-', '_')}`
	return te(key) ? t(key) : value
}
/** 表格的格子。閱讀模式把 true／false 寫成是／否（D435 (4)）。 */
const cell = (value: unknown): string => reading.value && typeof value === 'boolean'
	? t(value ? 'spec.reading.yes' : 'spec.reading.no')
	: cellText(value, { or: t('spec.table.or'), none: t('spec.table.none'), some: t('spec.table.some') })
const tableLabels = computed(() => (table.value?.inputs ?? []).map(columnLabel))
/** 這條 Rule 用到的 Unicode 資料的版本（D500），而且公式和性質的區塊沒有寫出來（只有效果或決策表用到、或那個區塊沒有顯示）。 */
const ownDataVersions = computed(() => {
	const definitions = view.value?.definitions ?? []
	const listed = definitions.length > 0 && [...definitions, ...(reading.value ? [] : view.value?.properties ?? [])].some(item => item.dataVersions !== undefined)
	return listed ? undefined : view.value?.dataVersions
})
/** 例子怎麼用到這條 Rule（在例子上的值、邊界、建議的例子列）：有公式、Predicate 或決策表的 Rule 才有。 */
const exercised = computed(() => kind.value === 'rule' && ((view.value?.definitions?.length ?? 0) > 0 || table.value !== undefined))
function columnLabel(column: Readonly<{ label: string; lifecycleId?: string; id: string }>): string {
	const lifecycle = column.lifecycleId === undefined ? '' : names.value.get(column.lifecycleId)?.title ?? ''
	if (lifecycle && column.label) return t('spec.table.lifecycleColumn', { lifecycle, member: column.label })
	return column.label || lifecycle || column.id
}
</script>

<template>
  <article
    class="space-y-6"
    :aria-label="t('spec.node.title')"
    data-spec-node
    :data-spec-node-id="props.nodeId"
  >
    <WbLoadError
      v-if="failed && read.error.value"
      :title="t('spec.node.loadError')"
      :error="read.error.value"
      @retry="read.refresh()"
    />
    <p
      v-else-if="!view"
      class="text-sm text-muted"
      role="status"
    >
      {{ t('common.loading') }}
    </p>

    <template v-if="view && node && !failed">
      <SpecModeSwitch />
      <SpecFeaturePage
        v-if="featurePage"
        :view="view"
        :title="title"
        :reading="reading"
        :link-to="props.linkTo"
      />
      <!-- Feature 頁的作者模式：識別碼和診斷接在下面 -->
      <template v-if="featurePage && !reading">
        <details
          class="text-xs text-muted"
        >
          <summary class="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
            {{ t('spec.node.identity') }}
          </summary>
          <code
            class="mt-1 block font-mono"
            translate="no"
            data-spec-node-identity
          >{{ node.id }}</code>
        </details>
        <UAlert
          v-if="view.diagnostics.length"
          color="warning"
          variant="subtle"
          icon="i-lucide-triangle-alert"
          :title="t('spec.node.diagnostics')"
          data-spec-node-diagnostics
        >
          <template #description>
            <ul class="list-disc space-y-1 ps-4">
              <li
                v-for="(diagnostic, index) in view.diagnostics"
                :key="index"
              >
                {{ diagnosticText(diagnostic) }}
                <SpecReached :items="reachedOf(diagnostic)" />
              </li>
            </ul>
          </template>
        </UAlert>
      </template>
      <template v-else-if="!featurePage">
        <!-- 摘要：節點是什麼、在哪裡，和它自己的簡短欄位 -->
        <header
          class="space-y-3 rounded-lg border border-default p-4"
          data-spec-node-summary
        >
          <div class="flex flex-wrap items-center gap-2">
            <UBadge
              color="neutral"
              variant="subtle"
              :icon="SPEC_KIND_ICONS[kind]"
              :label="t(`spec.kind.${kind}`)"
              data-spec-node-kind
            />
            <UBadge
              v-if="node.deleted"
              color="warning"
              variant="subtle"
              icon="i-lucide-trash-2"
              :label="node.parentDeleted ? t('spec.node.parentDeleted') : t('spec.deleted')"
            />
          </div>
          <div class="group flex items-start gap-2">
            <h3
              class="max-w-measure text-title font-semibold text-highlighted"
              data-spec-node-heading
            >
              <SpecSegments
                v-if="statementSegments"
                :segments="statementSegments"
                :hints="hints"
                :link-to="props.linkTo"
              />
              <bdi v-else-if="title">{{ title }}</bdi>
              <template v-else>
                {{ t('spec.node.untitled') }}
              </template>
            </h3>
            <!-- 節點上的留言 pin（D435 (7)） -->
            <SpecThreadPin
              class="mt-1"
              :kind="kind"
            />
          </div>
          <!-- Rule：所屬的 Feature -->
          <p
            v-if="parent"
            class="text-sm"
          >
            <span class="text-muted">{{ t('spec.node.rule.parent') }}</span>
            <ULink
              :to="props.linkTo(parent.id)"
              class="ms-2 text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              :data-spec-node-link="parent.id"
            >
              <bdi v-if="parent.title">{{ parent.title }}</bdi>
              <code
                v-else
                class="font-mono text-xs"
                translate="no"
              >{{ parent.id }}</code>
            </ULink>
          </p>
          <!-- Story -->
          <dl
            v-if="storyFields.length"
            class="grid max-w-measure gap-x-4 gap-y-1 text-sm sm:grid-cols-[8rem_1fr]"
          >
            <template
              v-for="item in storyFields"
              :key="item.field"
            >
              <dt class="text-muted">
                {{ t(`spec.node.story.${item.field}`) }}
              </dt>
              <dd><bdi>{{ item.value }}</bdi></dd>
            </template>
          </dl>
          <!-- Feature -->
          <p
            v-if="kind === 'feature' && data.summary"
            class="text-sm whitespace-pre-line text-default"
          >
            <bdi>{{ data.summary }}</bdi>
          </p>
          <!-- 名詞 -->
          <div
            v-if="kind === 'noun'"
            class="space-y-2 text-sm"
          >
            <p>
              <span class="text-muted">{{ t('spec.node.noun.key') }}</span>
              <code
                class="ms-2 font-mono"
                translate="no"
              >{{ data.key }}</code>
            </p>
            <p
              v-if="definitionSegments || node.definitionText"
              class="whitespace-pre-line text-default"
              data-spec-noun-definition
            >
              <SpecSegments
                v-if="definitionSegments"
                :segments="definitionSegments"
                :hints="hints"
                :link-to="props.linkTo"
              />
              <bdi v-else>{{ node.definitionText }}</bdi>
            </p>
          </div>
          <!-- 操作（D463） -->
          <div
            v-if="kind === 'operation'"
            class="space-y-2 text-sm"
            data-spec-operation
          >
            <p>
              <span class="text-muted">{{ t('spec.node.noun.key') }}</span>
              <code
                class="ms-2 font-mono"
                translate="no"
              >{{ data.key }}</code>
            </p>
            <p v-if="operationParams.length">
              <span class="text-muted">{{ t('spec.node.operation.params') }}</span>
              <template
                v-for="param in operationParams"
                :key="param.id"
              >
                <ULink
                  :to="props.linkTo(param.id)"
                  class="ms-2 font-mono text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  translate="no"
                  :data-spec-node-link="param.id"
                >
                  {{ param.key || param.id }}
                </ULink>
              </template>
            </p>
          </div>
          <!-- Lifecycle -->
          <p
            v-if="lifecycleSummary"
            class="text-sm whitespace-pre-line text-default"
          >
            <bdi>{{ lifecycleSummary }}</bdi>
          </p>
          <!-- 閱讀模式的 Scenario：第 1 層的一行，它示範什麼 -->
          <p
            v-if="scenarioReading && demonstrates.length"
            class="text-sm text-default"
            data-spec-reading-demonstrates
          >
            <i18n-t
              keypath="spec.reading.scenario.demonstrates"
              tag="span"
            >
              <template #list>
                <template
                  v-for="(item, index) in demonstrates"
                  :key="item.id"
                >
                  <span v-if="index > 0">{{ t('spec.reading.example.listSeparator') }}</span>
                  <ULink
                    :to="props.linkTo(item.id)"
                    class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    :data-spec-node-link="item.id"
                  >
                    「<bdi>{{ item.title || item.id }}</bdi>」
                  </ULink>
                </template>
              </template>
            </i18n-t>
          </p>
          <details
            v-if="!reading"
            class="text-xs text-muted"
          >
            <summary class="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
              {{ t('spec.node.identity') }}
            </summary>
            <code
              class="mt-1 block font-mono"
              translate="no"
              data-spec-node-identity
            >{{ node.id }}</code>
          </details>
        </header>

        <UAlert
          v-if="!reading && view.diagnostics.length"
          color="warning"
          variant="subtle"
          icon="i-lucide-triangle-alert"
          :title="t('spec.node.diagnostics')"
          data-spec-node-diagnostics
        >
          <template #description>
            <ul class="list-disc space-y-1 ps-4">
              <li
                v-for="(diagnostic, index) in view.diagnostics"
                :key="index"
              >
                {{ diagnosticText(diagnostic) }}
                <SpecReached :items="reachedOf(diagnostic)" />
              </li>
            </ul>
          </template>
        </UAlert>

        <!-- Rule：沒有標示的數字（W-08；11 §6〔共識：D413〕）。只是資訊，不是問題。 -->
        <section
          v-if="!reading && unmarkedNumbers.length"
          class="space-y-1 text-sm"
          data-spec-node-unmarked-numbers
        >
          <h3 class="text-muted">
            {{ t('spec.node.rule.unmarkedNumbers', unmarkedNumbers.length) }}
          </h3>
          <ul class="flex flex-wrap gap-1">
            <li
              v-for="(number, index) in unmarkedNumbers"
              :key="index"
            >
              <UBadge
                color="neutral"
                variant="subtle"
                size="sm"
              >
                <bdi translate="no">{{ number }}</bdi>
              </UBadge>
            </li>
          </ul>
          <p class="text-xs text-muted">
            {{ t('spec.node.rule.unmarkedNumbersHint') }}
          </p>
        </section>

        <!-- 閱讀模式：已知矛盾和覆蓋缺口照樣寫一行（D435 (2)、D439 (3)） -->
        <SpecProblemLine
          v-if="reading && view.problems"
          :problems="view.problems"
        />

        <!-- 檢查沒有結果（D499）：矛盾和缺口沒有列出來，不是沒有 -->
        <p
          v-if="view.checksPending"
          class="text-sm text-warning"
          role="status"
          data-spec-node-checks-pending
        >
          {{ t('spec.definitions.checksPending') }}
        </p>
        <p
          v-if="view.checksUnavailable"
          class="text-sm text-warning"
          role="status"
          data-spec-node-checks-unavailable
        >
          {{ t('spec.definitions.checksUnavailable') }}
        </p>

        <!-- 閱讀模式的 Rule：第 2 層一個例子，和展開第 3 層的按鈕 -->
        <section
          v-if="ruleReading && view.example"
          class="max-w-measure space-y-2"
          data-spec-reading-rule-example
        >
          <h4 class="text-sm font-medium text-highlighted">
            {{ t('spec.reading.example.title') }}
          </h4>
          <SpecRuleExample
            :example="view.example"
            :link-to="props.linkTo"
          />
        </section>
        <!-- 閱讀模式的 Scenario：第 2 層的步驟和路徑 -->
        <section
          v-if="scenarioReading"
          class="space-y-3"
          data-spec-reading-scenario
        >
          <div
            v-if="readingSteps.length"
            class="space-y-2"
            data-spec-reading-steps
          >
            <h4 class="text-sm font-medium text-highlighted">
              {{ t('spec.reading.scenario.steps') }}
            </h4>
            <p
              v-if="view.scenarioReading?.firstRow && stepsHaveValues"
              class="text-xs text-muted"
              data-spec-reading-steps-row
            >
              {{ t('spec.reading.scenario.fromRow', { row: view.scenarioReading.firstRow.row.title ?? '1' }) }}
            </p>
            <div
              v-for="group in readingSteps"
              :key="group.section"
              class="space-y-1"
            >
              <h5 class="text-xs font-medium text-muted">
                {{ t(`spec.node.scenario.${group.section}`) }}
              </h5>
              <ol class="max-w-measure list-decimal space-y-1 ps-5 text-sm">
                <li
                  v-for="(line, index) in group.lines"
                  :key="index"
                >
                  <SpecSegments
                    :segments="line"
                    :hints="hints"
                    :link-to="props.linkTo"
                  />
                </li>
              </ol>
            </div>
          </div>
          <SpecScenarioPath
            v-if="view.scenarioReading?.path"
            :path="view.scenarioReading.path"
            :diagrams="view.scenarioReading.diagrams"
          />
        </section>
        <UButton
          v-if="ruleReading || scenarioReading"
          size="sm"
          color="neutral"
          variant="outline"
          :icon="fullOpen ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
          :label="fullOpen ? t('spec.reading.full.hide') : t('spec.reading.full.show')"
          :aria-expanded="fullOpen"
          data-spec-reading-full
          @click="fullOpen = !fullOpen"
        />
        <p
          v-if="scenarioReading && !fullOpen && rowThreads"
          class="text-xs text-muted"
          data-spec-reading-row-threads
        >
          {{ t('spec.reading.full.rowThreads', rowThreads) }}
        </p>
        <p
          v-if="ruleReading && fullOpen"
          class="text-xs text-muted"
          data-spec-reading-author-hint
        >
          {{ t('spec.reading.full.authorHint') }}
        </p>



        <!-- 名詞、Lifecycle：屬於誰、一開始、自己怎麼變（17 §9.4） -->
        <SpecState
          v-if="stateLayout"
          :state="stateLayout"
          :link-to="props.linkTo"
          :title-of="id => names.get(id)?.title"
        />
        <SpecNounType
          v-if="kind === 'noun'"
          :type="data.type"
          :noun="view.noun"
          :referenced-by="view.referencedBy"
          :link-to="props.linkTo"
          :noun-name="id => names.get(id)?.title"
        />

        <!-- Lifecycle：經過這裡的 Scenario，點一個標出它的路徑（D435 (5)） -->
        <section
          v-if="kind === 'lifecycle' && view.scenarios?.length"
          class="space-y-2"
          data-spec-lifecycle-scenarios
        >
          <h4 class="text-sm font-medium text-highlighted">
            {{ t('spec.reading.scenario.through') }}
          </h4>
          <p class="text-xs text-muted">
            {{ t('spec.reading.scenario.throughHint') }}
          </p>
          <ul class="flex flex-wrap gap-2">
            <li
              v-for="item in view.scenarios"
              :key="item.id"
            >
              <UButton
                size="sm"
                :color="throughId === item.id ? 'primary' : 'neutral'"
                :variant="throughId === item.id ? 'soft' : 'outline'"
                :aria-pressed="throughId === item.id"
                :disabled="item.path?.status !== 'walked'"
                :data-spec-lifecycle-scenario="item.id"
                @click="throughId = throughId === item.id ? undefined : item.id"
              >
                <bdi>{{ item.title || item.id }}</bdi>
              </UButton>
            </li>
          </ul>
          <SpecScenarioPath
            v-if="throughPath"
            :path="throughPath"
          />
        </section>
        <SpecLifecycleViews
          v-if="kind === 'lifecycle'"
          :source="props.source"
          :node-id="props.nodeId"
          :commit="view.gitCommit"
          :check="view.lifecycle"
          :views="view.lifecycleViews"
          :path="throughPath"
          :reading="reading"
        />


        <!-- 操作的結果（D463）：照順序，順序是合成時的優先順序 -->
        <SpecSection
          v-if="operationOutcomes.length"
          name="operation-outcomes"
          :title="t('spec.node.operation.outcomes')"
          data-spec-operation-outcomes
        >
          <template #summary>
            {{ operationOutcomes.length }}
          </template>
          <ol class="divide-y divide-default rounded-lg border border-default">
            <li
              v-for="outcome in operationOutcomes"
              :key="outcome.id || outcome.key"
              class="space-y-1 px-3 py-2 text-sm"
              data-spec-operation-outcome
              :data-spec-outcome-kind="outcome.kind"
            >
              <p class="flex flex-wrap items-center gap-x-3 gap-y-1">
                <UBadge
                  :color="outcome.kind === 'success' ? 'success' : 'neutral'"
                  variant="subtle"
                  :label="t(outcome.kind === 'success' ? 'spec.node.operation.success' : 'spec.node.operation.failure')"
                />
                <bdi>{{ outcome.title }}</bdi>
                <code
                  class="font-mono text-xs text-muted"
                  translate="no"
                >{{ outcome.key }}</code>
                <code
                  class="font-mono text-xs"
                  translate="no"
                  data-spec-outcome-code
                >{{ outcome.code }}</code>
                <span
                  v-if="outcome.environment"
                  class="text-xs text-muted"
                >{{ t('spec.node.operation.environment') }}</span>
              </p>
              <p
                v-if="outcome.changes.length"
                class="text-xs"
              >
                <span class="text-muted">{{ t('spec.node.operation.changes') }}</span>
                <template
                  v-for="change in outcome.changes"
                  :key="change.id"
                >
                  <ULink
                    :to="props.linkTo(change.id)"
                    class="ms-2 font-mono text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    translate="no"
                    :data-spec-node-link="change.id"
                  >
                    {{ change.key || change.id }}
                  </ULink>
                </template>
              </p>
              <p
                v-if="outcome.returns.length"
                class="text-xs"
                data-spec-outcome-returns
              >
                <span class="text-muted">{{ t('spec.node.operation.returns') }}</span>
                <template
                  v-for="returned in outcome.returns"
                  :key="returned.id"
                >
                  <ULink
                    :to="props.linkTo(returned.id)"
                    class="ms-2 font-mono text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    translate="no"
                    :data-spec-node-link="returned.id"
                  >
                    {{ returned.key || returned.id }}
                  </ULink>
                </template>
              </p>
              <p
                v-if="outcome.choices.length"
                class="text-xs"
                data-spec-outcome-choices
              >
                <span class="text-muted">{{ t('spec.node.operation.choices') }}</span>
                <template
                  v-for="choice in outcome.choices"
                  :key="choice.id"
                >
                  <ULink
                    :to="props.linkTo(choice.id)"
                    class="ms-2 font-mono text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    translate="no"
                    :data-spec-node-link="choice.id"
                  >
                    {{ choice.key || choice.id }}
                  </ULink>
                  <span
                    v-if="choice.fresh"
                    class="ms-1 text-muted"
                    data-spec-choice-fresh
                  >{{ t('spec.node.operation.fresh') }}</span>
                </template>
              </p>
              <SpecEffects
                v-if="effectsAfter(outcome.id).length"
                class="text-xs"
                :effects="effectsAfter(outcome.id)"
                :link-to="props.linkTo"
                show-rule
                data-spec-outcome-effects
              />
              <p
                v-for="(event, index) in outcome.events"
                :key="index"
                class="text-xs"
              >
                <span class="text-muted">{{ t('spec.node.operation.event') }}</span>
                <ULink
                  :to="props.linkTo(event.lifecycle.id)"
                  class="ms-2 text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  :data-spec-node-link="event.lifecycle.id"
                >
                  <bdi>{{ event.lifecycle.title || event.lifecycle.id }}</bdi>
                </ULink>
                <code
                  class="ms-1 font-mono"
                  translate="no"
                >{{ event.event.key || event.event.id }}</code>
                <span
                  v-if="event.whenUnavailable"
                  class="ms-2 text-muted"
                >{{ t('spec.node.operation.whenUnavailable', { key: event.whenUnavailable }) }}</span>
              </p>
              <p
                v-if="outcome.creates"
                class="text-xs"
              >
                <span class="text-muted">{{ t('spec.node.operation.creates') }}</span>
                <ULink
                  :to="props.linkTo(outcome.creates.id)"
                  class="ms-2 text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  :data-spec-node-link="outcome.creates.id"
                >
                  <bdi>{{ outcome.creates.title || outcome.creates.id }}</bdi>
                </ULink>
                <span
                  v-if="outcome.whenExists"
                  class="ms-2 text-muted"
                  data-spec-outcome-when-exists
                >{{ t('spec.node.operation.whenExists', { key: outcome.whenExists }) }}</span>
              </p>
            </li>
          </ol>
        </SpecSection>

        <!-- Rule：錨點 -->
        <SpecSection
          v-if="!reading && anchors.length"
          name="rule-anchors"
          :title="t('spec.node.rule.anchors')"
          data-spec-anchors
        >
          <template #summary>
            {{ anchors.length }}
          </template>
          <ul class="divide-y divide-default rounded-lg border border-default">
            <li
              v-for="anchor in anchors"
              :key="anchor.key"
              class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm"
              data-spec-anchor
              :data-spec-anchor-kind="anchor.kind"
            >
              <UBadge
                color="neutral"
                variant="subtle"
                icon="i-lucide-map-pin"
                :label="anchorKindLabel(anchor.kind)"
              />
              <ULink
                :to="props.linkTo(anchor.target.id)"
                class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                :data-spec-node-link="anchor.target.id"
              >
                <bdi v-if="anchor.target.title">{{ anchor.target.title }}</bdi>
                <code
                  v-else
                  class="font-mono text-xs"
                  translate="no"
                >{{ anchor.target.id }}</code>
              </ULink>
              <span v-if="anchor.where !== 'whole'">
                <span class="text-muted">{{ t(`spec.node.rule.anchorAt.${anchor.where}`) }}</span>
                <code
                  class="ms-1 font-mono"
                  translate="no"
                  data-spec-anchor-display
                >{{ anchor.display }}</code>
              </span>
              <span v-if="anchor.predicate">
                <span class="text-muted">{{ t('spec.node.rule.anchorPredicate') }}</span>
                <code
                  class="ms-1 font-mono"
                  translate="no"
                >{{ anchor.predicate }}</code>
              </span>
            </li>
          </ul>
        </SpecSection>

        <!-- Rule：決策表 -->
        <SpecSection
          v-if="table && !folded"
          name="rule-decision-table"
          data-spec-decision-table
        >
          <template #title>
            {{ t('spec.table.title') }}
            <code
              v-if="!reading && table.key"
              class="ms-1 font-mono text-xs font-normal text-muted"
              translate="no"
            >{{ table.key }}</code>
          </template>
          <p
            v-if="table.hitPolicy"
            class="text-xs text-muted"
          >
            {{ t('spec.table.hitPolicyLabel') }} {{ hitPolicyLabel(table.hitPolicy) }}
          </p>
          <div class="overflow-x-auto rounded-lg border border-default">
            <table class="w-full text-sm">
              <thead>
                <tr class="text-left text-xs text-muted">
                  <th
                    scope="col"
                    class="px-3 py-2 font-medium"
                  >
                    {{ t('spec.table.row') }}
                  </th>
                  <th
                    v-for="column in table.inputs"
                    :key="`in-${column.id}`"
                    scope="col"
                    class="px-3 py-2 font-medium"
                    data-spec-table-input
                  >
                    <span class="block font-normal">{{ t('spec.table.when') }}</span>
                    {{ ' ' }}
                    <bdi class="text-default">{{ columnLabel(column) }}</bdi>
                  </th>
                  <th
                    v-for="output in table.outputs"
                    :key="`out-${output.key}`"
                    scope="col"
                    class="border-s border-default px-3 py-2 font-medium"
                    data-spec-table-output
                  >
                    <span class="block font-normal">{{ t('spec.table.then') }}</span>
                    {{ ' ' }}
                    <bdi class="text-default">{{ output.title || output.key }}</bdi>
                  </th>
                </tr>
              </thead>
              <tbody class="divide-y divide-default">
                <tr
                  v-for="row in table.rows"
                  :key="row.id"
                  data-spec-table-row
                >
                  <th
                    scope="row"
                    class="px-3 py-2 text-left font-normal"
                  >
                    <bdi v-if="row.title">{{ row.title }}</bdi>
                    <code
                      class="font-mono text-xs"
                      :class="row.title ? 'ms-1 text-muted' : 'text-default'"
                      translate="no"
                    >{{ row.key }}</code>
                  </th>
                  <td
                    v-for="(value, index) in row.when"
                    :key="`in-${index}`"
                    class="px-3 py-2"
                  >
                    <bdi v-if="value !== undefined">{{ cell(value) }}</bdi>
                    <span
                      v-else
                      class="text-dimmed"
                    >{{ t('spec.table.any') }}</span>
                  </td>
                  <td
                    v-for="(value, index) in row.then"
                    :key="`out-${index}`"
                    class="border-s border-default px-3 py-2"
                  >
                    <bdi v-if="value !== undefined">{{ cell(value) }}</bdi>
                    <span
                      v-else
                      class="text-dimmed"
                    >{{ t('spec.table.blank') }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </SpecSection>
        <p
          v-if="tableUnreadable && !folded"
          class="text-sm text-muted"
        >
          {{ t('spec.table.unreadable') }}
        </p>
        <!-- 表排不出來時，檢查找到的東西照樣要看得到。 -->
        <SpecFindings
          v-if="!reading && tableUnreadable && view.decisionTableCheck?.findings.length"
          :findings="view.decisionTableCheck.findings"
          data-spec-decision-findings
        />
        <SpecDecisionCheck
          v-if="!reading && table && view.decisionTableCheck"
          :check="view.decisionTableCheck"
          :layout="table"
          :names="view.decisionTableColumns ?? []"
          :labels="tableLabels"
          :table="data.decisionTable"
        />

        <!-- Rule：公式、Predicate，和例子怎麼用到它 -->
        <SpecDefinitions
          v-if="kind === 'rule' && view.definitions?.length && !folded"
          :rule-id="props.nodeId"
          :statement="node.statementText ?? ''"
          :definitions="view.definitions"
          :properties="view.properties"
          :names="names"
          :link-to="props.linkTo"
          :reading="reading"
        />
        <!-- Rule：主張，和性質排在一起（17 §9.4） -->
        <SpecSection
          v-if="kind === 'rule' && view.claims?.length && !folded"
          name="rule-claims"
          :title="t('spec.claims.title')"
        >
          <SpecClaims
            :claims="view.claims"
            :link-to="props.linkTo"
            :reading="reading"
          />
        </SpecSection>
        <!-- Rule：效果把名詞改成什麼（D463） -->
        <SpecSection
          v-if="kind === 'rule' && view.effects?.length && !folded"
          name="rule-effects"
          :title="t('spec.effects.title')"
          data-spec-rule-effects
        >
          <SpecEffects
            class="rounded-lg border border-default px-3 py-2 text-sm"
            :effects="view.effects"
            :outcomes="view.outcomes"
            :link-to="props.linkTo"
          />
        </SpecSection>
        <!-- 只有效果或決策表用到時，上面的公式和性質看不到版本（D500） -->
        <SpecDataVersions
          v-if="ownDataVersions && !folded"
          :versions="ownDataVersions"
        />
        <SpecRuleExamples
          v-if="exercised && !folded"
          :source="props.source"
          :node-id="props.nodeId"
          :commit="view.gitCommit"
          :definitions="view.definitions ?? []"
          :link-to="props.linkTo"
          :reading="reading"
        />

        <!-- Scenario：步驟 -->
        <SpecSection
          v-if="steps.length && !folded"
          name="scenario-steps"
          :title="t('spec.node.scenario.steps')"
          body-class="space-y-3"
          data-spec-steps
        >
          <div
            v-for="group in steps"
            :key="group.section"
            class="space-y-1"
          >
            <h5 class="text-xs font-medium text-muted">
              {{ t(`spec.node.scenario.${group.section}`) }}
            </h5>
            <ol class="max-w-measure list-decimal space-y-1 ps-5 text-sm">
              <li
                v-for="(line, index) in group.lines"
                :key="index"
              >
                <SpecSegments
                  :segments="line"
                  :hints="hints"
                  :link-to="props.linkTo"
                />
              </li>
            </ol>
          </div>
        </SpecSection>
        <SpecExamplesTable
          v-if="kind === 'scenario' && data.examples !== undefined && !folded"
          :examples="data.examples"
          :columns="view.examplesColumns"
          :results="view.examples"
          :names="names"
          :link-to="props.linkTo"
        />

        <!-- 關係：清單都是連結，打開對方的節點檢視 -->
        <SpecSection
          v-for="group in [
            { key: 'rules', title: t('spec.node.feature.rules'), items: rules.map(rule => ({ id: rule.id, kind: 'rule' as const, title: rule.statement })) },
            { key: 'motivates', title: t('spec.node.story.motivates'), items: motivates },
            { key: 'demonstrates', title: t('spec.node.scenario.demonstrates'), items: demonstrates },
            { key: 'demonstratedBy', title: t('spec.node.demonstratedBy'), items: demonstratedBy },
          ].filter(item => item.items.length && !folded)"
          :key="group.key"
          :name="`relations-${group.key}`"
          :title="group.title"
          :data-spec-node-group="group.key"
        >
          <template #summary>
            {{ group.items.length }}
          </template>
          <ul class="divide-y divide-default rounded-lg border border-default">
            <li
              v-for="item in group.items"
              :key="item.id"
            >
              <ULink
                :to="props.linkTo(item.id)"
                class="flex min-h-(--wb-target) items-start gap-2 px-3 py-2 text-sm hover:bg-elevated/50 focus-visible:bg-elevated/50"
                :data-spec-node-link="item.id"
              >
                <UIcon
                  :name="SPEC_KIND_ICONS[item.kind]"
                  class="mt-0.5 size-4 shrink-0 text-dimmed"
                  aria-hidden="true"
                />
                <span class="sr-only">{{ t(`spec.kind.${item.kind}`) }}</span>
                <bdi v-if="item.title">{{ item.title }}</bdi>
                <code
                  v-else
                  class="font-mono text-xs text-muted"
                  translate="no"
                >{{ item.id }}</code>
              </ULink>
            </li>
          </ul>
        </SpecSection>
      </template>

      <!-- 節點上的留言串（D422）：由頁面放進來，節點讀到之後才顯示，列出例子表的列給它選 -->
      <slot
        name="threads"
        :kind="kind"
        :rows="exampleRows"
      />
    </template>
  </article>
</template>
