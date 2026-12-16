<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import { useI18n } from '#imports'
import type { ScenarioPathView } from '../../../src/platform/semantic/feature-reading'
import type { SemanticNodeSourceView } from '../../../src/server/projects/semantic-views'
import SpecFindings from './SpecFindings.vue'
import SpecStateDiagram from './SpecStateDiagram.vue'
import SpecSection from './SpecSection.vue'
import { useAction } from '../../composables/useAction'
import { useProject } from '../../composables/useProject'
import { foldedDiagramInput, memberDiagramInput, pathHighlight } from '../../utils/spec-structured'
import type { SpecSource } from '../../utils/spec-view'

/**
 * 一份 Lifecycle 的結構化內容（P1-26、W-03i2；11 §7.2、§7.5）：模型檢查做到哪裡和找到什麼、每個 member 的狀態圖、折疊圖、可用事件表。
 * 每張圖底下都有同樣內容的表格（圖是輔助）。可用事件表要列舉可達狀態，按了才算（`lifecycleViews=enabled`）。
 *
 * 畫面寫的是做了哪一項檢查、結果是什麼，不寫籠統的「檢查過」（P1-26）。
 */
type Views = NonNullable<SemanticNodeSourceView['lifecycleViews']>
const props = defineProps<{
	source: SpecSource
	nodeId: string
	/** 節點這次顯示的 commit：換了，按出來的可用事件表就是舊的，收起來。 */
	commit?: string
	check?: SemanticNodeSourceView['lifecycle']
	views?: Views
	/** 選了的 Scenario 的路徑（D435 (5)）：每個 member 的狀態圖把它上色、轉換寫第幾步。 */
	path?: ScenarioPathView
	/** 閱讀模式：狀態圖的轉換寫公開事件的名稱（作者模式寫 member 內部的事件名稱）。 */
	reading?: boolean
}>()
const { t, te } = useI18n()
const context = useProject()

/** 表格裡狀態一律寫 `key`（和列標頭同一個寫法）；`keys` 是狀態的名稱對到 `key`。 */
const members = computed(() => {
	const all = props.views?.diagrams?.members ?? []
	return all.map((member, index) => ({
		key: member.member ?? String(index),
		member,
		input: memberDiagramInput(member, { eventTitles: props.reading }),
		keys: new Map(member.states.map(state => [state.name, state.key])),
		highlight: props.path?.steps ? pathHighlight(props.path.steps, member.member, all.length > 1) : undefined,
	}))
})
const folded = computed(() => props.views?.folded)
const foldedInput = computed(() => folded.value?.status === 'complete' ? foldedDiagramInput(folded.value) : undefined)
const merges = computed(() => folded.value?.status === 'complete' ? Object.entries(folded.value.merge).map(([fine, coarse]) => ({ fine, coarse })) : [])
const unavailable = (reason: string): string => te(`spec.lifecycle.unavailable.${reason}`) ? t(`spec.lifecycle.unavailable.${reason}`) : reason

// ---- 可用事件表：按了才算 ----
const enabled = shallowRef<Views['enabled']>()
const loading = useAction()
watch(() => [props.nodeId, props.source, props.commit], () => { enabled.value = undefined })
async function loadEnabled(): Promise<void> {
	const id = props.nodeId
	const commit = props.commit
	const found = await loading.run(
		() => $fetch<SemanticNodeSourceView>(context.api(`/semantic/nodes/${encodeURIComponent(id)}`), { query: { ...props.source, lifecycleViews: 'enabled' }, cache: 'no-store' }),
		t('spec.lifecycle.enabled.loadError'),
	)
	// 等的時候換了節點或換了 commit：這份結果是舊的，不放上去。
	if (found && id === props.nodeId && commit === props.commit) enabled.value = found.lifecycleViews?.enabled
}
const enabledTable = computed(() => enabled.value && enabled.value.status !== 'unavailable' ? enabled.value : undefined)
const targetOf = (row: Readonly<{ transitions: readonly Readonly<{ event: string; target: readonly string[] }>[] }>, event: string): string | undefined => {
	const found = row.transitions.find(item => item.event === event)
	return found ? found.target.join(' · ') : undefined
}
</script>

<template>
  <div class="space-y-5">
    <!-- 模型檢查 -->
    <SpecSection
      v-if="props.check"
      name="lifecycle-check"
      :title="t('spec.lifecycle.check.title')"
      data-spec-lifecycle-check
      :data-spec-lifecycle-status="props.check.status"
    >
      <p class="text-sm">
        {{ t(`spec.lifecycle.check.status.${props.check.status}`) }}
        <template v-if="props.check.status === 'complete' && props.check.findings.length === 0">
          {{ t('spec.lifecycle.check.clean') }}
        </template>
      </p>
      <SpecFindings
        v-if="props.check.findings.length"
        :findings="props.check.findings"
      />
    </SpecSection>

    <!-- 狀態圖：每個 member 一張 -->
    <SpecSection
      v-for="item in members"
      :key="item.key"
      name="lifecycle-diagram"
      data-spec-lifecycle-diagram
    >
      <template #title>
        {{ t('spec.lifecycle.diagram.title') }}
        <code
          v-if="item.member.member"
          class="ms-1 font-mono text-xs font-normal text-muted"
          translate="no"
        >{{ item.member.member }}</code>
      </template>
      <SpecStateDiagram
        :states="item.input.states"
        :transitions="item.input.transitions"
        :initial="item.input.initial"
        :highlight="item.highlight"
      />
      <div class="overflow-x-auto rounded-lg border border-default">
        <table class="w-full text-sm">
          <caption class="sr-only">
            {{ item.member.member ? t('spec.lifecycle.diagram.captionOf', { member: item.member.member }) : t('spec.lifecycle.diagram.caption') }}
          </caption>
          <thead>
            <tr class="text-left text-xs text-muted">
              <th
                scope="col"
                class="px-3 py-2 font-medium"
              >
                {{ t('spec.lifecycle.state') }}
              </th>
              <th
                scope="col"
                class="px-3 py-2 font-medium"
              >
                {{ t('spec.lifecycle.transitions') }}
              </th>
            </tr>
          </thead>
          <tbody class="divide-y divide-default">
            <tr
              v-for="state in item.member.states"
              :key="state.name"
              data-spec-lifecycle-state
            >
              <th
                scope="row"
                class="px-3 py-2 text-left align-top font-normal"
              >
                <code
                  class="font-mono"
                  translate="no"
                >{{ state.key }}</code>
                <UBadge
                  v-if="state.name === item.member.initial"
                  class="ms-2"
                  color="primary"
                  variant="subtle"
                  :label="t('spec.lifecycle.initial')"
                />
                <UBadge
                  v-if="state.final"
                  class="ms-2"
                  color="neutral"
                  variant="subtle"
                  :label="t('spec.lifecycle.final')"
                />
              </th>
              <td class="px-3 py-2">
                <ul
                  v-if="item.member.transitions.some(transition => transition.source === state.name)"
                  class="space-y-0.5"
                >
                  <li
                    v-for="(transition, index) in item.member.transitions.filter(transition => transition.source === state.name)"
                    :key="index"
                    data-spec-lifecycle-transition
                  >
                    <code
                      class="font-mono"
                      translate="no"
                    >{{ transition.event }}</code>
                    <span class="mx-1 text-muted">{{ t('spec.lifecycle.to') }}</span>
                    <code
                      class="font-mono"
                      translate="no"
                    >{{ item.keys.get(transition.target) ?? transition.target }}</code>
                  </li>
                </ul>
                <span
                  v-else
                  class="text-dimmed"
                >{{ t('spec.lifecycle.noTransitions') }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </SpecSection>
    <p
      v-if="props.views?.diagrams?.truncated"
      class="text-xs text-muted"
    >
      {{ t('spec.lifecycle.diagram.truncated') }}
    </p>

    <!-- 折疊圖 -->
    <SpecSection
      v-if="folded !== undefined"
      name="lifecycle-folded"
      :title="t('spec.lifecycle.folded.title')"
      :default-open="false"
      data-spec-lifecycle-folded
    >
      <p
        v-if="folded === null"
        class="text-sm text-muted"
        data-spec-lifecycle-folded-none
      >
        {{ t('spec.lifecycle.folded.none') }}
      </p>
      <p
        v-else-if="folded.status === 'unavailable'"
        class="text-sm text-muted"
      >
        {{ unavailable(folded.reason) }}
      </p>
      <template v-else-if="foldedInput">
        <p class="text-xs text-muted">
          {{ t('spec.lifecycle.folded.hint') }}
        </p>
        <SpecStateDiagram
          :states="foldedInput.states"
          :transitions="foldedInput.transitions"
          :initial="foldedInput.initial"
        />
        <!-- 圖是輔助：粗狀態和哪一個是初始狀態，這裡用文字列一次。 -->
        <div class="space-y-1">
          <h5 class="text-xs font-medium text-muted">
            {{ t('spec.lifecycle.folded.states') }}
          </h5>
          <ul class="flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <li
              v-for="state in folded.states"
              :key="state"
              data-spec-lifecycle-folded-state
            >
              <code
                class="font-mono"
                translate="no"
              >{{ state }}</code>
              <UBadge
                v-if="state === folded.initial"
                class="ms-2"
                color="primary"
                variant="subtle"
                :label="t('spec.lifecycle.initial')"
              />
            </li>
          </ul>
        </div>
        <ul
          class="divide-y divide-default rounded-lg border border-default text-sm"
          :aria-label="t('spec.lifecycle.folded.edges')"
        >
          <li
            v-for="(edge, index) in folded.edges"
            :key="index"
            class="px-3 py-2"
            data-spec-lifecycle-folded-edge
          >
            <code
              class="font-mono"
              translate="no"
            >{{ edge.source }}</code>
            <span class="mx-1 text-muted">{{ t('spec.lifecycle.to') }}</span>
            <code
              class="font-mono"
              translate="no"
            >{{ edge.target }}</code>
            <span class="mx-1 text-muted">{{ t('spec.lifecycle.folded.by') }}</span>
            <code
              class="font-mono"
              translate="no"
            >{{ edge.events.join(', ') }}</code>
          </li>
        </ul>
        <div
          v-if="merges.length"
          class="space-y-1"
        >
          <h5 class="text-xs font-medium text-muted">
            {{ t('spec.lifecycle.folded.merge') }}
          </h5>
          <ul class="text-sm">
            <li
              v-for="item in merges"
              :key="item.fine"
            >
              <code
                class="font-mono"
                translate="no"
              >{{ item.fine }}</code>
              <span class="mx-1 text-muted">{{ t('spec.lifecycle.folded.into') }}</span>
              <code
                class="font-mono"
                translate="no"
              >{{ item.coarse }}</code>
            </li>
          </ul>
        </div>
        <div
          v-if="folded.nondeterministic.length"
          class="space-y-1"
        >
          <h5 class="text-xs font-medium text-muted">
            {{ t('spec.lifecycle.folded.nondeterministic') }}
          </h5>
          <ul class="text-sm">
            <li
              v-for="(item, index) in folded.nondeterministic"
              :key="index"
            >
              <code
                class="font-mono"
                translate="no"
              >{{ item.source }}</code>
              <span class="mx-1 text-muted">{{ t('spec.lifecycle.folded.by') }}</span>
              <code
                class="font-mono"
                translate="no"
              >{{ item.event }}</code>
              <span class="mx-1 text-muted">{{ t('spec.lifecycle.to') }}</span>
              <code
                class="font-mono"
                translate="no"
              >{{ item.targets.join(', ') }}</code>
            </li>
          </ul>
        </div>
      </template>
    </SpecSection>

    <!-- 可用事件表 -->
    <SpecSection
      v-if="props.views"
      name="lifecycle-enabled"
      :title="t('spec.lifecycle.enabled.title')"
      :default-open="false"
      data-spec-lifecycle-enabled
    >
      <p class="text-xs text-muted">
        {{ t('spec.lifecycle.enabled.hint') }}
      </p>
      <UButton
        v-if="!enabled"
        size="sm"
        color="neutral"
        variant="outline"
        icon="i-lucide-table"
        :label="t('spec.lifecycle.enabled.load')"
        :loading="loading.pending.value"
        data-spec-lifecycle-enabled-load
        @click="loadEnabled()"
      />
      <p
        v-else-if="enabled.status === 'unavailable'"
        class="text-sm text-muted"
      >
        {{ unavailable(enabled.reason) }}
      </p>
      <template v-else-if="enabledTable">
        <div class="overflow-x-auto rounded-lg border border-default">
          <table
            class="w-full text-sm"
            data-spec-lifecycle-enabled-table
          >
            <thead>
              <tr class="text-left text-xs text-muted">
                <th
                  scope="col"
                  class="px-3 py-2 font-medium"
                >
                  {{ t('spec.lifecycle.state') }}
                </th>
                <th
                  v-for="event in enabledTable.events"
                  :key="event"
                  scope="col"
                  class="px-3 py-2 font-medium"
                >
                  <code
                    class="font-mono text-default"
                    translate="no"
                  >{{ event }}</code>
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-default">
              <tr
                v-for="(row, index) in enabledTable.rows"
                :key="index"
                data-spec-lifecycle-enabled-row
              >
                <th
                  scope="row"
                  class="px-3 py-2 text-left font-normal"
                >
                  <code
                    class="font-mono"
                    translate="no"
                  >{{ row.state.join(' · ') }}</code>
                  <UBadge
                    v-if="row.final"
                    class="ms-2"
                    color="neutral"
                    variant="subtle"
                    :label="t('spec.lifecycle.final')"
                  />
                </th>
                <td
                  v-for="event in enabledTable.events"
                  :key="event"
                  class="px-3 py-2"
                >
                  <template v-if="targetOf(row, event) !== undefined">
                    <span class="sr-only">{{ t('spec.lifecycle.to') }}</span>
                    <code
                      class="font-mono"
                      translate="no"
                    >{{ targetOf(row, event) }}</code>
                  </template>
                  <span
                    v-else
                    class="text-dimmed"
                  >{{ t('spec.lifecycle.enabled.cannot') }}</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p
          v-if="enabledTable.status === 'truncated'"
          class="text-xs text-muted"
        >
          {{ t('spec.lifecycle.enabled.truncated', { shown: enabledTable.rows.length, total: enabledTable.total }) }}
        </p>
      </template>
    </SpecSection>
  </div>
</template>
