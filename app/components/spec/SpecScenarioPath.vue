<script setup lang="ts">
import { computed, shallowRef, useId, watch } from 'vue'
import { useI18n } from '#imports'
import type { ReadingStateView, ScenarioPathView } from '../../../src/platform/semantic/feature-reading'
import type { MemberDiagram } from '../../../src/platform/semantic/lifecycle-lint'
import SpecStateDiagram from './SpecStateDiagram.vue'
import { memberDiagramInput, pathHighlight } from '../../utils/spec-structured'

/**
 * 一個 Scenario 的 `eventPath` 在狀態圖上走過的狀態（11 §6〔共識：D435 (3)、(5)〕）：一串狀態，事件編號；有說明（narrative）的狀態是按鈕，
 * 按了在下面寫出說明（滑鼠停著也有提示框，手機要能點）。有 `diagrams` 時另外畫每個 member 的狀態圖，路徑上色、轉換寫第幾步（圖是輔助，
 * 同樣的內容就是上面那一串）。
 */
const props = defineProps<{
	path: ScenarioPathView
	diagrams?: readonly MemberDiagram[]
}>()
const { t } = useI18n()
const narrativeId = `spec-reading-state-narrative-${useId()}`

/** 狀態的名稱：有 title 用 title（D437），沒有時用 `key`。 */
const stateName = (state: ReadingStateView) => state.title ?? state.key

/**
 * 路徑的每一步：第一步是初始狀態（全部 member），之後每一步是事件和變了的狀態（同一個 member 沒變的不重複寫）。
 */
const path = computed(() => {
	const found: ScenarioPathView | undefined = props.path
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
watch(() => props.path, () => { opened.value = undefined })
const stateKey = (state: ReadingStateView) => `${state.member ?? ''}=${state.id}`
const openedState = computed(() => {
	if (opened.value === undefined) return undefined
	for (const step of path.value) for (const state of step.states) if (stateKey(state) === opened.value) return state
	return undefined
})
const toggle = (state: ReadingStateView) => { opened.value = opened.value === stateKey(state) ? undefined : stateKey(state) }
const multiMember = computed(() => (props.path?.steps?.[0]?.states.length ?? 0) > 1)

/** member 給人看的名稱（路徑上的狀態帶著）：圖的標題寫它，沒有時寫 member 路徑。 */
const memberTitles = computed(() => new Map((props.path.steps ?? []).flatMap(step => step.states.flatMap(state => state.member !== undefined && state.memberTitle ? [[state.member, state.memberTitle] as const] : []))))
/** 有路徑經過的 member 的圖：轉換寫公開事件的名稱，和上面那一串一樣。 */
const charts = computed(() => props.path.steps ? (props.diagrams ?? []).flatMap((diagram, index) => {
	const highlight = pathHighlight(props.path.steps!, diagram.member, (props.diagrams?.length ?? 0) > 1)
	return highlight ? [{ key: diagram.member ?? String(index), member: diagram.member, memberTitle: diagram.member === undefined ? undefined : memberTitles.value.get(diagram.member), input: memberDiagramInput(diagram, { eventTitles: true }), highlight }] : []
}) : [])
</script>

<template>
  <div
    class="space-y-2"
    data-spec-reading-path
    :data-spec-reading-path-status="props.path.status"
  >
    <h5 class="text-xs font-medium text-muted">
      <template v-if="props.path.lifecycleTitle">
        {{ t('spec.reading.pathOf', { lifecycle: props.path.lifecycleTitle }) }}
      </template>
      <template v-else>
        {{ t('spec.reading.path') }}
      </template>
    </h5>
    <p
      v-if="props.path.status !== 'walked'"
      class="text-sm text-muted"
    >
      {{ t(`spec.reading.pathStatus.${props.path.status}`) }}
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
              :aria-controls="narrativeId"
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
      :id="narrativeId"
      class="max-w-measure rounded-md bg-elevated/50 px-3 py-2 text-sm whitespace-pre-line text-default"
      data-spec-reading-state-narrative
    >
      <bdi class="font-medium">{{ stateName(openedState) }}</bdi>
      <span class="mx-1 text-muted">{{ t('spec.reading.example.colon') }}</span>
      <bdi>{{ openedState.narrative }}</bdi>
    </p>
    <!-- 狀態圖：路徑上色，轉換寫第幾步 -->
    <div
      v-for="chart in charts"
      :key="chart.key"
      class="space-y-1"
      data-spec-reading-path-diagram
    >
      <p
        v-if="chart.member"
        class="text-xs text-muted"
      >
        <bdi v-if="chart.memberTitle">{{ chart.memberTitle }}</bdi>
        <code
          v-else
          class="font-mono"
          translate="no"
        >{{ chart.member }}</code>
      </p>
      <SpecStateDiagram
        :states="chart.input.states"
        :transitions="chart.input.transitions"
        :initial="chart.input.initial"
        :highlight="chart.highlight"
      />
    </div>
  </div>
</template>
