<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { FeatureRuleView, RuleMark, ScenarioRuleResult } from '../../../src/platform/semantic/feature-page'
import type { SemanticNodeSourceView } from '../../../src/server/projects/semantic-views'
import { featureRelation, FEATURE_ALL, scenarioChoices, type FeatureItemKind, type FeatureRelation } from '../../utils/feature-page'
import { SPEC_KIND_ICONS, specStepGroups } from '../../utils/spec-view'
import SpecProblemLine from './SpecProblemLine.vue'
import SpecScenarioPath from './SpecScenarioPath.vue'
import SpecSegments from './SpecSegments.vue'

/**
 * Feature 頁（11 §6「Feature 頁」〔共識：D457、D460〕）：閱讀和作者模式都用這一頁，作者模式另外顯示結果和提示。
 *
 * - 頁首：名稱、summary、每個 `motivates` 它的 Story 一句（D460 (6)）；作者模式加上正確性摘要（四類，覆蓋放次要，D457 (6)、D460 (10)）和失效的
 *   關鍵情境（D460 (1)）。
 * - 情境切換器：「全部」和每個關鍵情境一個按鈕（`aria-pressed`），其他情境收進選單；窄畫面整個換成下拉選單。沒有情境時只有「全部」，寫「還沒有情境」。
 * - Rule（自己的照 rank，另一組「其他功能的約束」）、名詞、Lifecycle、操作（D550 (3)）全部列出。切到某個情境時，和它有關的項目亮起，其他變淡；「只看相關」把變淡的收起來。
 *   亮起和變淡不只靠顏色：有關的項目帶文字小標（「情境示範」「路徑經過」「這個情境用到」），變淡的項目帶給螢幕閱讀器的「和這個情境無關」。
 * - 每條 Rule 一個正確性標記（D460 (10)），圖示加文字；作者模式切到情境時，亮起的 Rule 旁寫這個情境的列的結果（D457 (6)），只有文字的 Rule 和沒有
 *   `eventPath` 的情境寫「為什麼檢查不了」（D457 (5)）。
 *
 * 資料是伺服器算好的 `featurePage`（`feature-page.ts`）；內容只用插值顯示（`<bdi>`）。
 */
const props = defineProps<{
	view: SemanticNodeSourceView
	title: string
	reading: boolean
	linkTo: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()

const page = computed(() => props.view.featurePage)
const summary = computed(() => typeof props.view.node.data.summary === 'string' ? props.view.node.data.summary : '')

/** 現在選的情境（`FEATURE_ALL` 是「全部」）；換節點時回到「全部」。 */
const selected = shallowRef<string>(FEATURE_ALL)
const onlyRelated = shallowRef(false)
watch(() => props.view.node.id, () => {
	selected.value = FEATURE_ALL
	onlyRelated.value = false
})
const choices = computed(() => page.value ? scenarioChoices(page.value) : { tabs: [], menu: [] })
const scenarioTitle = (id: string) => page.value?.scenarios[id]?.title || id
const scenario = computed(() => selected.value === FEATURE_ALL ? undefined : page.value?.scenarios[selected.value])
/** 選單（窄畫面）的選項：全部、關鍵情境、其他情境。 */
const selectItems = computed(() => [
	{ label: t('spec.featurePage.all'), value: FEATURE_ALL },
	...choices.value.tabs.map(id => ({ label: scenarioTitle(id), value: id })),
	...choices.value.menu.map(id => ({ label: t('spec.featurePage.otherOption', { title: scenarioTitle(id) }), value: id })),
])
const menuItems = computed(() => choices.value.menu.map(id => ({ label: scenarioTitle(id), onSelect: () => { selected.value = id } })))
const selectedInMenu = computed(() => choices.value.menu.includes(selected.value))

const relation = (kind: FeatureItemKind, id: string): FeatureRelation => featureRelation(scenario.value, kind, id)
const shown = (kind: FeatureItemKind, id: string) => !(onlyRelated.value && relation(kind, id) === 'none')
const rules = computed(() => (page.value?.rules ?? []).filter(rule => shown('rule', rule.id)))
const constraints = computed(() => (page.value?.constraints ?? []).filter(rule => shown('rule', rule.id)))
const nouns = computed(() => (page.value?.nouns ?? []).filter(noun => shown('noun', noun.id)))
const lifecycles = computed(() => (page.value?.lifecycles ?? []).filter(lifecycle => shown('lifecycle', lifecycle.id)))
const operations = computed(() => (page.value?.operations ?? []).filter(operation => shown('operation', operation.id)))
/**
 * 規則那兩組：「只看相關」把整組收起來時不留空的標題；這個 Feature 沒有自己的 Rule 時照樣寫「沒有規則」。
 */
const ruleGroups = computed(() => [
	{ key: 'rules', title: t('spec.node.feature.rules'), items: rules.value, all: page.value?.rules.length ?? 0 },
	{ key: 'constraints', title: t('spec.featurePage.constraints'), items: constraints.value, all: page.value?.constraints.length ?? 0 },
].filter(item => item.items.length > 0 || (item.key === 'rules' && item.all === 0)))
/** 頁上列了項目，但是「只看相關」之後一個都不剩。 */
const noneRelated = computed(() => {
	const all = page.value
	return all !== undefined && [all.rules, all.constraints, all.nouns, all.lifecycles, all.operations].some(items => items.length > 0)
		&& [rules, constraints, nouns, lifecycles, operations].every(items => items.value.length === 0)
})
const steps = computed(() => specStepGroups(scenario.value ? props.view.readingText?.scenarioSteps?.[scenario.value.id] : undefined))

const MARK_ICONS: Readonly<Record<RuleMark, string>> = { verified: 'i-lucide-circle-check', mismatch: 'i-lucide-circle-x', partial: 'i-lucide-circle-dashed', text_only: 'i-lucide-text' }
const MARK_TONES: Readonly<Record<RuleMark, string>> = { verified: 'text-success', mismatch: 'text-error', partial: 'text-warning', text_only: 'text-muted' }
const RELATION_ICONS: Readonly<Record<'strong' | 'weak', string>> = { strong: 'i-lucide-link', weak: 'i-lucide-route' }
/** 列的結果的顯示順序：先講不符和通過（正確性），再講缺的（D476 的排序，最後是還沒檢查）。 */
const RESULT_ORDER = ['mismatch', 'passed', 'inconclusive', 'not_evaluable', 'no_expected', 'unchecked'] as const
/** 這個情境的列對這條 Rule 的結果，以列為單位（D457 的例子「這個情境的兩列結果：一列通過、一列缺預期值」），沿用追溯矩陣的「{結果} {n} 列」。 */
function resultText(result: ScenarioRuleResult): string {
	const shown = RESULT_ORDER.filter(item => (result.counts[item] ?? 0) > 0)
	if (shown.length === 0) return t('spec.featurePage.noRows')
	const total = shown.reduce((sum, item) => sum + (result.counts[item] ?? 0), 0)
	const counts = shown.map(item => t('spec.matrix.targetRowCount', { result: t(`spec.targetResult.${item}`), count: result.counts[item] ?? 0 })).join(t('spec.reading.example.listSeparator'))
	return t('spec.featurePage.result', { total, counts })
}
const ruleResult = (rule: FeatureRuleView) => scenario.value?.results[rule.id]
const correctness = computed(() => page.value?.summary)
const KEY_PROBLEMS = ['missing', 'deleted', 'not_scenario', 'not_demonstrating'] as const
/**
 * 變淡的項目：文字、連結、圖示都換成 muted 的顏色（不用 opacity：疊在 muted 文字上會低於 WCAG 1.4.3 的 4.5:1），亮起的項目有左邊的框線；
 * 兩者都另外有文字（小標或給螢幕閱讀器的「和這個情境無關」），不只靠顏色。
 */
const itemClass = (kind: FeatureItemKind, id: string) => relation(kind, id) === 'none' ? '**:text-muted!' : relation(kind, id) === 'off' ? '' : 'border-s-2 border-primary ps-2'
</script>

<template>
  <div
    class="space-y-6"
    data-spec-feature-page
    :data-spec-feature-page-mode="props.reading ? 'reading' : 'author'"
  >
    <header class="space-y-3 rounded-lg border border-default p-4">
      <UBadge
        color="neutral"
        variant="subtle"
        :icon="SPEC_KIND_ICONS.feature"
        :label="t('spec.kind.feature')"
      />
      <h3
        class="max-w-measure text-title font-semibold text-highlighted"
        data-spec-node-heading
      >
        <bdi v-if="props.title">{{ props.title }}</bdi>
        <template v-else>
          {{ t('spec.node.untitled') }}
        </template>
      </h3>
      <p
        v-if="summary"
        class="max-w-measure text-sm whitespace-pre-line text-default"
        data-spec-reading-summary
      >
        <bdi>{{ summary }}</bdi>
      </p>
      <ul
        v-if="page?.stories.length"
        class="max-w-measure space-y-1"
        data-spec-reading-stories
      >
        <li
          v-for="story in page.stories"
          :key="story.id"
          class="text-sm text-default"
        >
          <!-- 整句用正文的顏色，只有角色是連到 Story 的連結（長句整句是連結色很難讀）。 -->
          <i18n-t
            keypath="spec.reading.storySentence"
            tag="span"
          >
            <template #actor>
              <ULink
                :to="props.linkTo(story.id)"
                class="font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                :data-spec-node-link="story.id"
              >
                <bdi>{{ story.actor }}</bdi>
              </ULink>
            </template>
            <template #goal>
              <bdi>{{ story.goal }}</bdi>
            </template>
            <template #value>
              <bdi>{{ story.value }}</bdi>
            </template>
          </i18n-t>
        </li>
      </ul>
      <SpecProblemLine
        v-if="props.reading && props.view.problems"
        :problems="props.view.problems"
      />
      <p
        v-if="props.view.checksPending"
        class="text-sm text-warning"
        role="status"
        data-spec-node-checks-pending
      >
        {{ t('spec.definitions.checksPending') }}
      </p>
      <p
        v-if="props.view.checksUnavailable"
        class="text-sm text-warning"
        role="status"
        data-spec-node-checks-unavailable
      >
        {{ t('spec.definitions.checksUnavailable') }}
      </p>
      <!-- 作者模式：先講正確性，覆蓋放次要（D457 (6)、D460 (10)） -->
      <div
        v-if="!props.reading && correctness"
        class="space-y-1 text-sm"
        data-spec-feature-summary
      >
        <p
          class="text-default"
          data-spec-feature-correctness
        >
          {{ t('spec.featurePage.correctness', { verified: correctness.verified, mismatch: correctness.mismatch, partial: correctness.partial, textOnly: correctness.text_only }) }}
        </p>
        <p
          class="text-xs text-muted"
          data-spec-feature-coverage
        >
          {{ t('spec.featurePage.coverage', { covered: correctness.covered, counted: correctness.counted }) }}
          <span
            v-if="correctness.undecided"
            data-spec-feature-undecided
          >{{ t('spec.matrix.undecided', { undecided: correctness.undecided }) }}</span>
        </p>
      </div>
      <!-- 作者模式：失效的關鍵情境（D460 (1)：切換器跳過它，閱讀模式不提） -->
      <UAlert
        v-if="!props.reading && page?.keyScenarioProblems.length"
        color="warning"
        variant="subtle"
        icon="i-lucide-triangle-alert"
        :title="t('spec.featurePage.keyProblems.title', page.keyScenarioProblems.length)"
        data-spec-feature-key-problems
      >
        <template #description>
          <ul class="list-disc space-y-1 ps-4">
            <li
              v-for="item in page.keyScenarioProblems"
              :key="item.id"
              :data-spec-feature-key-problem="item.problem"
            >
              {{ t(`spec.featurePage.keyProblems.${KEY_PROBLEMS.includes(item.problem) ? item.problem : 'missing'}`, { id: item.id }) }}
            </li>
          </ul>
        </template>
      </UAlert>
    </header>

    <!-- 情境切換器（D457 (3)） -->
    <section
      class="space-y-3"
      data-spec-feature-switcher
    >
      <div class="flex flex-wrap items-center gap-2">
        <div
          role="group"
          :aria-label="t('spec.featurePage.switcher')"
          class="hidden flex-wrap items-center gap-1 rounded-md border border-default p-0.5 sm:inline-flex"
          data-spec-feature-tabs
        >
          <UButton
            size="sm"
            :color="selected === FEATURE_ALL ? 'primary' : 'neutral'"
            :variant="selected === FEATURE_ALL ? 'soft' : 'ghost'"
            :label="t('spec.featurePage.all')"
            :aria-pressed="selected === FEATURE_ALL"
            :data-spec-feature-tab="FEATURE_ALL"
            @click="selected = FEATURE_ALL"
          />
          <UButton
            v-for="id in choices.tabs"
            :key="id"
            size="sm"
            :color="selected === id ? 'primary' : 'neutral'"
            :variant="selected === id ? 'soft' : 'ghost'"
            :aria-pressed="selected === id"
            :data-spec-feature-tab="id"
            @click="selected = id"
          >
            <bdi>{{ scenarioTitle(id) }}</bdi>
          </UButton>
          <UDropdownMenu
            v-if="menuItems.length"
            :items="menuItems"
            :content="{ align: 'start' }"
          >
            <UButton
              size="sm"
              :color="selectedInMenu ? 'primary' : 'neutral'"
              :variant="selectedInMenu ? 'soft' : 'ghost'"
              trailing-icon="i-lucide-chevron-down"
              data-spec-feature-menu
            >
              <template v-if="selectedInMenu">
                {{ t('spec.featurePage.otherSelected') }}<bdi>{{ scenarioTitle(selected) }}</bdi>
              </template>
              <template v-else>
                {{ t('spec.featurePage.other', { n: menuItems.length }, menuItems.length) }}
              </template>
            </UButton>
          </UDropdownMenu>
        </div>
        <!-- 窄畫面：整個換成下拉選單 -->
        <USelect
          v-model="selected"
          :items="selectItems"
          :aria-label="t('spec.featurePage.switcher')"
          class="min-w-56 sm:hidden"
          data-spec-feature-select
        />
        <UButton
          v-if="scenario"
          size="sm"
          color="neutral"
          :variant="onlyRelated ? 'soft' : 'ghost'"
          :icon="onlyRelated ? 'i-lucide-filter-x' : 'i-lucide-filter'"
          :label="t('spec.featurePage.onlyRelated')"
          :aria-pressed="onlyRelated"
          data-spec-feature-only-related
          @click="onlyRelated = !onlyRelated"
        />
      </div>
      <p
        v-if="choices.tabs.length + choices.menu.length === 0"
        class="text-sm text-muted"
        data-spec-feature-no-scenarios
      >
        {{ t('spec.reading.noScenario') }}
      </p>

      <!-- 選到的情境：步驟（有例子表時填第一列的值） -->
      <div
        v-if="scenario"
        class="space-y-3 rounded-lg border border-default p-4"
        data-spec-feature-scenario
        :data-spec-feature-scenario-id="scenario.id"
      >
        <p class="text-sm">
          <ULink
            :to="props.linkTo(scenario.id)"
            class="font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            :data-spec-node-link="scenario.id"
          >
            <bdi v-if="scenario.title">{{ scenario.title }}</bdi>
            <code
              v-else
              class="font-mono text-xs"
              translate="no"
            >{{ scenario.id }}</code>
          </ULink>
        </p>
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
                :hints="props.view.nounHints"
                :link-to="props.linkTo"
              />
            </li>
          </ol>
        </div>
        <p
          v-if="!props.reading && !scenario.eventPath"
          class="flex items-start gap-2 text-sm text-muted"
          data-spec-feature-hint="no-event-path"
        >
          <UIcon
            name="i-lucide-info"
            class="mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <span>{{ t('spec.featurePage.hint.noEventPath') }}</span>
        </p>
      </div>
    </section>

    <!-- 「只看相關」之後一個都不剩：元素一直都在，內容變了螢幕閱讀器才會念 -->
    <p
      role="status"
      :class="noneRelated ? 'text-sm text-muted' : 'sr-only'"
      data-spec-feature-none-related
    >
      {{ noneRelated ? t('spec.featurePage.noneRelated') : '' }}
    </p>

    <!-- 規則：自己的照 rank，和其他功能的約束 -->
    <section
      v-for="group in ruleGroups"
      :key="group.key"
      class="space-y-2"
      :data-spec-feature-group="group.key"
    >
      <h4 class="text-sm font-medium text-highlighted">
        {{ group.title }}
      </h4>
      <p
        v-if="group.all === 0"
        class="text-sm text-muted"
      >
        {{ t('spec.outline.noRules') }}
      </p>
      <ol class="max-w-measure space-y-2 text-sm">
        <li
          v-for="rule in group.items"
          :key="rule.id"
          class="space-y-1"
          :class="itemClass('rule', rule.id)"
          :data-spec-feature-rule="rule.id"
          :data-spec-feature-relation="relation('rule', rule.id)"
        >
          <div class="flex flex-wrap items-start gap-x-2 gap-y-1">
            <ULink
              :to="props.linkTo(rule.id)"
              class="underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              :data-spec-node-link="rule.id"
              :data-spec-reading-rule="rule.id"
            >
              <bdi>{{ rule.statement }}</bdi>
            </ULink>
            <span
              v-if="rule.mark"
              class="inline-flex items-center gap-1 text-xs"
              :class="MARK_TONES[rule.mark]"
              :data-spec-rule-mark="rule.mark"
            >
              <UIcon
                :name="MARK_ICONS[rule.mark]"
                class="size-3.5 shrink-0"
                aria-hidden="true"
              />
              {{ t(`spec.featurePage.mark.${rule.mark}`) }}
            </span>
            <span
              v-if="relation('rule', rule.id) === 'strong' || relation('rule', rule.id) === 'weak'"
              class="inline-flex items-center gap-1 rounded-sm bg-elevated px-1.5 text-xs text-highlighted"
              :data-spec-feature-tag="relation('rule', rule.id)"
            >
              <UIcon
                :name="RELATION_ICONS[relation('rule', rule.id) as 'strong' | 'weak']"
                class="size-3.5 shrink-0"
                aria-hidden="true"
              />
              {{ t(`spec.featurePage.relation.${relation('rule', rule.id)}`) }}
            </span>
            <span
              v-else-if="relation('rule', rule.id) === 'none'"
              class="sr-only"
            >{{ t('spec.featurePage.relation.none') }}</span>
          </div>
          <p
            v-if="rule.feature"
            class="text-xs text-muted"
          >
            <i18n-t
              keypath="spec.featurePage.constraintOf"
              tag="span"
            >
              <template #feature>
                <ULink
                  :to="props.linkTo(rule.feature.id)"
                  class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  :data-spec-node-link="rule.feature.id"
                >
                  <bdi>{{ rule.feature.title || rule.feature.id }}</bdi>
                </ULink>
              </template>
            </i18n-t>
          </p>
          <!-- 作者模式：這個情境的列對這條 Rule 的結果（D457 (6)），和為什麼檢查不了（D457 (5)） -->
          <p
            v-if="!props.reading && rule.mark === 'text_only'"
            class="text-xs text-muted"
            data-spec-feature-hint="text-only"
          >
            {{ t('spec.featurePage.hint.textOnly') }}
          </p>
          <p
            v-else-if="!props.reading && ruleResult(rule) && (relation('rule', rule.id) === 'strong' || relation('rule', rule.id) === 'weak')"
            class="text-xs text-default"
            data-spec-feature-result
          >
            {{ resultText(ruleResult(rule)!) }}
          </p>
        </li>
      </ol>
    </section>

    <!-- 名詞 -->
    <section
      v-if="nouns.length"
      class="space-y-2"
      data-spec-feature-group="nouns"
    >
      <h4 class="text-sm font-medium text-highlighted">
        {{ t('spec.featurePage.nouns') }}
      </h4>
      <ul class="flex flex-wrap gap-2 text-sm">
        <li
          v-for="noun in nouns"
          :key="noun.id"
          class="inline-flex items-center gap-1"
          :class="itemClass('noun', noun.id)"
          :data-spec-feature-noun="noun.id"
          :data-spec-feature-relation="relation('noun', noun.id)"
        >
          <ULink
            :to="props.linkTo(noun.id)"
            class="underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            :data-spec-node-link="noun.id"
          >
            <bdi>{{ noun.title || noun.key || noun.id }}</bdi>
          </ULink>
          <span
            v-if="relation('noun', noun.id) === 'used'"
            class="inline-flex items-center gap-1 rounded-sm bg-elevated px-1.5 text-xs text-highlighted"
            data-spec-feature-tag="used"
          >{{ t('spec.featurePage.relation.used') }}</span>
          <span
            v-else-if="relation('noun', noun.id) === 'none'"
            class="sr-only"
          >{{ t('spec.featurePage.relation.none') }}</span>
        </li>
      </ul>
    </section>

    <!-- Lifecycle：切到情境時，它走的路徑上色 -->
    <section
      v-if="page && lifecycles.length"
      class="space-y-2"
      data-spec-feature-group="lifecycles"
    >
      <h4 class="text-sm font-medium text-highlighted">
        {{ t('spec.featurePage.lifecycles') }}
      </h4>
      <ul class="space-y-3 text-sm">
        <li
          v-for="lifecycle in lifecycles"
          :key="lifecycle.id"
          class="space-y-2"
          :class="itemClass('lifecycle', lifecycle.id)"
          :data-spec-feature-lifecycle="lifecycle.id"
          :data-spec-feature-relation="relation('lifecycle', lifecycle.id)"
        >
          <div class="flex flex-wrap items-center gap-2">
            <ULink
              :to="props.linkTo(lifecycle.id)"
              class="underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              :data-spec-node-link="lifecycle.id"
            >
              <bdi>{{ lifecycle.title || lifecycle.id }}</bdi>
            </ULink>
            <span
              v-if="relation('lifecycle', lifecycle.id) === 'used'"
              class="inline-flex items-center gap-1 rounded-sm bg-elevated px-1.5 text-xs text-highlighted"
              data-spec-feature-tag="used"
            >{{ t('spec.featurePage.relation.used') }}</span>
            <span
              v-else-if="relation('lifecycle', lifecycle.id) === 'none'"
              class="sr-only"
            >{{ t('spec.featurePage.relation.none') }}</span>
          </div>
          <SpecScenarioPath
            v-if="scenario?.path && scenario.path.lifecycleId === lifecycle.id"
            :path="scenario.path"
            :diagrams="page.diagrams[lifecycle.id]"
          />
        </li>
      </ul>
    </section>

    <!-- 操作（D550 (3)） -->
    <section
      v-if="operations.length"
      class="space-y-2"
      data-spec-feature-group="operations"
    >
      <h4 class="text-sm font-medium text-highlighted">
        {{ t('spec.featurePage.operations') }}
      </h4>
      <ul class="flex flex-wrap gap-2 text-sm">
        <li
          v-for="operation in operations"
          :key="operation.id"
          class="inline-flex items-center gap-1"
          :class="itemClass('operation', operation.id)"
          :data-spec-feature-operation="operation.id"
          :data-spec-feature-relation="relation('operation', operation.id)"
        >
          <ULink
            :to="props.linkTo(operation.id)"
            class="underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            :data-spec-node-link="operation.id"
          >
            <bdi>{{ operation.title || operation.key || operation.id }}</bdi>
          </ULink>
          <span
            v-if="relation('operation', operation.id) === 'used'"
            class="inline-flex items-center gap-1 rounded-sm bg-elevated px-1.5 text-xs text-highlighted"
            data-spec-feature-tag="used"
          >{{ t('spec.featurePage.relation.used') }}</span>
          <span
            v-else-if="relation('operation', operation.id) === 'none'"
            class="sr-only"
          >{{ t('spec.featurePage.relation.none') }}</span>
        </li>
      </ul>
    </section>
  </div>
</template>
