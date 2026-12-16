<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { ReadingStateView, ScenarioPathView } from '../../../src/platform/semantic/feature-reading'
import type { SemanticNodeSourceView } from '../../../src/server/projects/semantic-views'
import { SPEC_KIND_ICONS } from '../../utils/spec-view'
import SpecProblemLine from './SpecProblemLine.vue'
import SpecRuleExample from './SpecRuleExample.vue'

/**
 * Feature 在閱讀模式的畫面（11 §6「節點檢視的分層和兩種模式」〔共識：D435 (3)、D436〕〔推得：D439〕）：整頁換成這個畫面，不另外加分頁。
 * 由上而下：功能的名稱、帶出它的 Story 的句子和 summary → 主情境（步驟和它在狀態圖上走過的狀態）→ 規則照 rank 排 → 其他情境各一行。
 * 檢查結果、診斷和識別碼在作者模式。資料是伺服器算好的 `reading`（`feature-reading.ts`）；內容只用插值顯示（`<bdi>`）。
 */
const props = defineProps<{
	view: SemanticNodeSourceView
	title: string
	linkTo: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()

const reading = computed(() => props.view.reading)
const summary = computed(() => typeof props.view.node.data.summary === 'string' ? props.view.node.data.summary : '')
const rules = computed(() => props.view.rules ?? [])
const main = computed(() => reading.value?.main)
const steps = computed(() => main.value?.steps ? (['given', 'when', 'then'] as const).map(section => ({ section, lines: main.value!.steps![section] })).filter(item => item.lines.length) : [])

/** 狀態的名稱：有 title 用 title（D437），沒有時用 `key`。 */
const stateName = (state: ReadingStateView) => state.title ?? state.key

/**
 * 路徑的每一步：第一步是初始狀態（全部 member），之後每一步是事件和變了的狀態（同一個 member 沒變的不重複寫）。
 */
const path = computed(() => {
	const found: ScenarioPathView | undefined = main.value?.path
	if (!found?.steps) return []
	let previous = new Map<string, string>()
	return found.steps.map((step, index) => {
		const now = new Map(step.states.map(state => [state.member ?? '', state.id]))
		const states = index === 0 ? step.states : step.states.filter(state => previous.get(state.member ?? '') !== state.id)
		previous = now
		return { index, event: step.event, states }
	})
})
/**
 * 按了路徑上的哪個狀態：它的說明（narrative）寫在路徑下面。滑鼠停著也看得到（提示框），但手機沒有滑鼠，要能點。
 * 換了主情境就收起來。
 */
const opened = shallowRef<string>()
watch(() => main.value?.id, () => { opened.value = undefined })
const stateKey = (state: ReadingStateView) => `${state.member ?? ''}=${state.id}`
const openedState = computed(() => {
	if (opened.value === undefined) return undefined
	for (const step of path.value) for (const state of step.states) if (stateKey(state) === opened.value) return state
	return undefined
})
const toggle = (state: ReadingStateView) => { opened.value = opened.value === stateKey(state) ? undefined : stateKey(state) }
const multiMember = computed(() => (main.value?.path?.steps?.[0]?.states.length ?? 0) > 1)
</script>

<template>
  <div
    class="space-y-6"
    data-spec-feature-reading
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
      <ul
        v-if="reading?.stories.length"
        class="max-w-measure space-y-1"
        data-spec-reading-stories
      >
        <li
          v-for="story in reading.stories"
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
      <p
        v-if="summary"
        class="max-w-measure text-sm whitespace-pre-line text-default"
        data-spec-reading-summary
      >
        <bdi>{{ summary }}</bdi>
      </p>
      <SpecProblemLine
        v-if="props.view.problems"
        :problems="props.view.problems"
      />
    </header>

    <!-- 主情境（D436） -->
    <section
      class="space-y-3"
      data-spec-reading-main
    >
      <h4 class="text-sm font-medium text-highlighted">
        {{ t('spec.reading.main') }}
      </h4>
      <p
        v-if="!main"
        class="text-sm text-muted"
      >
        {{ t('spec.reading.noScenario') }}
      </p>
      <div
        v-else
        class="space-y-3 rounded-lg border border-default p-4"
      >
        <p class="text-sm">
          <ULink
            :to="props.linkTo(main.id)"
            class="font-medium text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            :data-spec-node-link="main.id"
          >
            <bdi v-if="main.title">{{ main.title }}</bdi>
            <code
              v-else
              class="font-mono text-xs"
              translate="no"
            >{{ main.id }}</code>
          </ULink>
          <span
            v-if="main.chosen === 'fallback'"
            class="ms-2 text-xs text-muted"
            data-spec-reading-main-fallback
          >{{ t('spec.reading.mainFallback') }}</span>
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
              <bdi>{{ line }}</bdi>
            </li>
          </ol>
        </div>

        <!-- 在狀態圖上走過的狀態：事件編號，狀態滑過看敘述 -->
        <div
          v-if="main.path"
          class="space-y-2"
          data-spec-reading-path
          :data-spec-reading-path-status="main.path.status"
        >
          <h5 class="text-xs font-medium text-muted">
            <template v-if="main.path.lifecycleTitle">
              {{ t('spec.reading.pathOf', { lifecycle: main.path.lifecycleTitle }) }}
            </template>
            <template v-else>
              {{ t('spec.reading.path') }}
            </template>
          </h5>
          <p
            v-if="main.path.status !== 'walked'"
            class="text-sm text-muted"
          >
            {{ t(`spec.reading.pathStatus.${main.path.status}`) }}
          </p>
          <ol
            v-else
            class="flex flex-wrap items-center gap-x-2 gap-y-2 text-sm"
          >
            <li
              v-for="step in path"
              :key="step.index"
              class="flex flex-wrap items-center gap-2"
              data-spec-reading-path-step
            >
              <template v-if="step.event">
                <UIcon
                  name="i-lucide-arrow-right"
                  class="size-4 text-dimmed"
                  aria-hidden="true"
                />
                <span class="inline-flex items-center gap-1 text-muted">
                  <span
                    class="inline-flex size-5 items-center justify-center rounded-full bg-elevated text-xs tabular-nums"
                    :aria-label="t('spec.reading.stepNumber', { n: step.index })"
                  >{{ step.index }}</span>
                  <bdi>{{ step.event.title ?? step.event.key }}</bdi>
                </span>
                <UIcon
                  name="i-lucide-arrow-right"
                  class="size-4 text-dimmed"
                  aria-hidden="true"
                />
              </template>
              <template
                v-for="state in step.states"
                :key="stateKey(state)"
              >
                <UTooltip
                  v-if="state.narrative"
                  :text="state.narrative"
                >
                  <button
                    type="button"
                    class="inline-flex min-h-(--wb-target) items-center gap-1 rounded-md border px-2 py-0.5 hover:bg-elevated/50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    :class="state.final ? 'border-primary text-highlighted' : 'border-default text-default'"
                    :aria-expanded="opened === stateKey(state)"
                    aria-controls="spec-reading-state-narrative"
                    data-spec-reading-state
                    :data-spec-reading-state-final="state.final ? 'true' : undefined"
                    @click="toggle(state)"
                  >
                    <span
                      v-if="multiMember && (state.memberTitle || state.member)"
                      class="text-xs text-muted"
                    ><bdi>{{ state.memberTitle ?? state.member }}</bdi></span>
                    <bdi>{{ stateName(state) }}</bdi>
                    <UIcon
                      name="i-lucide-info"
                      class="size-3.5 text-dimmed"
                      aria-hidden="true"
                    />
                  </button>
                </UTooltip>
                <span
                  v-else
                  class="inline-flex items-center gap-1 rounded-md border px-2 py-0.5"
                  :class="state.final ? 'border-primary text-highlighted' : 'border-default text-default'"
                  data-spec-reading-state
                  :data-spec-reading-state-final="state.final ? 'true' : undefined"
                >
                  <span
                    v-if="multiMember && (state.memberTitle || state.member)"
                    class="text-xs text-muted"
                  ><bdi>{{ state.memberTitle ?? state.member }}</bdi></span>
                  <bdi>{{ stateName(state) }}</bdi>
                </span>
              </template>
            </li>
          </ol>
          <!-- 按了的狀態的說明 -->
          <p
            v-if="openedState?.narrative"
            id="spec-reading-state-narrative"
            class="max-w-measure rounded-md bg-elevated/50 px-3 py-2 text-sm whitespace-pre-line text-default"
            data-spec-reading-state-narrative
          >
            <bdi class="font-medium">{{ stateName(openedState) }}</bdi>
            <span class="mx-1 text-muted">{{ t('spec.reading.example.colon') }}</span>
            <bdi>{{ openedState.narrative }}</bdi>
          </p>
        </div>
      </div>
    </section>

    <!-- 規則，照 rank -->
    <section
      v-if="rules.length"
      class="space-y-2"
      data-spec-reading-rules
    >
      <h4 class="text-sm font-medium text-highlighted">
        {{ t('spec.node.feature.rules') }}
      </h4>
      <ol class="max-w-measure list-decimal space-y-2 ps-5 text-sm">
        <li
          v-for="rule in rules"
          :key="rule.id"
        >
          <ULink
            :to="props.linkTo(rule.id)"
            class="underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            :data-spec-node-link="rule.id"
            :data-spec-reading-rule="rule.id"
          >
            <bdi>{{ rule.statement }}</bdi>
          </ULink>
          <!-- 每條規則一個例子（D435 (3)、D439 (7)） -->
          <SpecRuleExample
            v-if="reading?.examples[rule.id]"
            class="mt-1"
            :example="reading.examples[rule.id]!"
            :link-to="props.linkTo"
          />
        </li>
      </ol>
    </section>

    <!-- 其他情境，各一行 -->
    <section
      v-if="reading?.scenarios.length"
      class="space-y-2"
      data-spec-reading-scenarios
    >
      <h4 class="text-sm font-medium text-highlighted">
        {{ t('spec.reading.otherScenarios') }}
      </h4>
      <ul class="divide-y divide-default rounded-lg border border-default">
        <li
          v-for="scenario in reading.scenarios"
          :key="scenario.id"
        >
          <ULink
            :to="props.linkTo(scenario.id)"
            class="flex min-h-(--wb-target) items-start gap-2 px-3 py-2 text-sm hover:bg-elevated/50 focus-visible:bg-elevated/50"
            :data-spec-node-link="scenario.id"
          >
            <UIcon
              :name="SPEC_KIND_ICONS.scenario"
              class="mt-0.5 size-4 shrink-0 text-dimmed"
              aria-hidden="true"
            />
            <bdi v-if="scenario.title">{{ scenario.title }}</bdi>
            <code
              v-else
              class="font-mono text-xs text-muted"
              translate="no"
            >{{ scenario.id }}</code>
          </ULink>
        </li>
      </ul>
    </section>
  </div>
</template>
