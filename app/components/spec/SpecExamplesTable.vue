<script setup lang="ts">
import { computed } from 'vue'
import SpecDataVersions from './SpecDataVersions.vue'
import SpecSection from './SpecSection.vue'
import SpecThreadPin from './SpecThreadPin.vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { SemanticNodeSourceView } from '../../../src/server/projects/semantic-views'
import { useSpecThreadPins } from '../../composables/useSpecThreadPins'
import { exampleTableLayout, transportValueText, type ExampleExpectCell } from '../../utils/spec-structured'
import type { OutlineName } from '../../utils/spec-view'

/**
 * Scenario 的例子表（P1-26、W-03i2；11 §6）：一列一個例子，輸入欄和預期欄並排。每一格預期標出和算出來的值一致或矛盾（或落在不可能的
 * 組合、沒有列回答、求不出、沒有算完），不一致時寫出算出的值；每一列寫出它的位置（事件序列走到的狀態、狀態欄的狀態）、路上的條件事件
 * 有沒有發生，和它給齊輸入的決策表。例子表沒有求值時（情境已刪除、表格不合法）照實寫，不留白。
 *
 * 預期的值照例子表寫的顯示；狀態和算出的值照伺服器的求值結果。值是資料，只用插值顯示。
 */
const props = defineProps<{
	/** 例子表（key 檢視的 `data.examples`）。 */
	examples: unknown
	columns?: SemanticNodeSourceView['examplesColumns']
	results?: SemanticNodeSourceView['examples']
	names: ReadonlyMap<string, OutlineName>
	linkTo: (id: string) => RouteLocationRaw
}>()
const { t, te } = useI18n()
const layout = computed(() => exampleTableLayout(props.examples, props.columns ?? [], props.results?.rows))
const evaluated = computed(() => props.results?.rows !== undefined)
const text = (value: unknown): string => transportValueText(value, t('spec.table.none'))
const statusLabel = (status: string): string => te(`spec.examples.status.${status}`) ? t(`spec.examples.status.${status}`) : status
/** 已表達、模型不可驗（D464）和算不出來一樣是中性：不是矛盾。由環境決定的結果不比（D578），也是中性。 */
const neutral = (status: string): boolean => status === 'incomplete' || status === 'notEvaluable' || status === 'unverifiable' || status === 'notCompared'
const statusColor = (status: string): 'success' | 'warning' | 'neutral' => status === 'consistent' ? 'success' : neutral(status) ? 'neutral' : 'warning'
const statusIcon = (status: string): string => status === 'consistent' ? 'i-lucide-check' : status === 'notCompared' ? 'i-lucide-minus' : neutral(status) ? 'i-lucide-circle-help' : 'i-lucide-triangle-alert'
/** 算出的值和預期不同、或不是一致時才另外寫出來。 */
const showsActual = (cell: ExampleExpectCell): boolean => cell.actual !== undefined && cell.status !== 'consistent'
const sourceLabel = (source: string): string => te(`spec.examples.source.${source}`) ? t(`spec.examples.source.${source}`) : source
const columnTarget = (column: Readonly<{ kind: string; target?: string }>): string | undefined => column.kind === 'noun' || column.kind === 'lifecycle' ? column.target : undefined
const pins = useSpecThreadPins()
/** 這張表的列能不能開留言串（D435 (7)）：能的話多一欄放 pin。 */
const pinned = computed(() => pins?.kinds.has('scenario') ?? false)
const hasPosition = computed(() => (layout.value?.rows ?? []).some(row => row.reached.length || row.states.length || row.guards.length || row.tables.length))
</script>

<template>
  <SpecSection
    v-if="layout"
    name="scenario-examples"
    :title="t('spec.examples.title')"
    data-spec-examples
  >
    <p
      v-if="!evaluated"
      class="text-sm text-muted"
      data-spec-examples-not-evaluated
    >
      {{ t('spec.examples.notEvaluated') }}
    </p>
    <SpecDataVersions
      v-if="props.results?.dataVersions"
      :versions="props.results.dataVersions"
    />
    <div class="overflow-x-auto rounded-lg border border-default">
      <table class="w-full text-sm">
        <thead>
          <tr class="text-left text-xs text-muted">
            <th
              scope="col"
              class="px-3 py-2 font-medium"
            >
              {{ t('spec.examples.row') }}
            </th>
            <th
              v-if="pinned"
              scope="col"
              class="w-0 p-0"
            >
              <span class="sr-only">{{ t('spec.examples.threads') }}</span>
            </th>
            <th
              v-for="column in layout.inputs"
              :key="`in-${column.id}`"
              scope="col"
              class="px-3 py-2 font-medium"
              data-spec-examples-input
            >
              <span class="block font-normal">{{ t('spec.examples.input') }}</span>
              {{ ' ' }}
              <ULink
                v-if="columnTarget(column) && props.names.has(columnTarget(column)!)"
                :to="props.linkTo(columnTarget(column)!)"
                class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              >
                <bdi>{{ column.label || column.id }}</bdi>
              </ULink>
              <bdi
                v-else
                class="text-default"
              >{{ column.label || column.id }}</bdi>
            </th>
            <th
              v-for="column in layout.expects"
              :key="`out-${column.id}`"
              scope="col"
              class="border-s border-default px-3 py-2 font-medium"
              data-spec-examples-expect
            >
              <span class="block font-normal">{{ t('spec.examples.expect') }}</span>
              {{ ' ' }}
              <bdi class="text-default">{{ column.label || column.id }}</bdi>
            </th>
            <th
              v-if="hasPosition"
              scope="col"
              class="border-s border-default px-3 py-2 font-medium"
            >
              {{ t('spec.examples.position') }}
            </th>
          </tr>
        </thead>
        <tbody class="divide-y divide-default">
          <tr
            v-for="row in layout.rows"
            :key="row.id"
            class="group"
            data-spec-examples-row
          >
            <th
              scope="row"
              class="px-3 py-2 text-left align-top font-normal"
            >
              <span class="flex items-start gap-1">
                <bdi v-if="row.title">{{ row.title }}</bdi>
                <code
                  v-else
                  class="font-mono text-xs text-muted"
                  translate="no"
                >{{ row.id }}</code>
              </span>
              <span
                v-if="row.source"
                class="block text-xs text-muted"
              >{{ sourceLabel(row.source) }}</span>
            </th>
            <!-- 列上的留言 pin（D435 (7)，{ node, row }）：放在自己的格子，列名才不會把 pin 的名稱念進去。 -->
            <td
              v-if="pinned"
              class="py-2 pe-2 align-top"
            >
              <SpecThreadPin
                kind="scenario"
                :row="row.id"
              />
            </td>
            <td
              v-for="(value, index) in row.inputs"
              :key="`in-${index}`"
              class="px-3 py-2 align-top"
            >
              <bdi v-if="value !== undefined">{{ text(value) }}</bdi>
              <span
                v-else
                class="text-dimmed"
              >{{ t('spec.table.blank') }}</span>
            </td>
            <td
              v-for="(cell, index) in row.expects"
              :key="`out-${index}`"
              class="border-s border-default px-3 py-2 align-top"
              data-spec-examples-cell
              :data-spec-examples-status="cell.status"
            >
              <bdi v-if="cell.expected !== undefined">{{ text(cell.expected) }}</bdi>
              <span
                v-else
                class="text-dimmed"
              >{{ t('spec.table.blank') }}</span>
              <UBadge
                v-if="cell.status"
                class="ms-2"
                :color="statusColor(cell.status)"
                variant="subtle"
                :icon="statusIcon(cell.status)"
                :label="statusLabel(cell.status)"
              />
              <span
                v-if="showsActual(cell)"
                class="block text-xs text-muted"
                data-spec-examples-actual
              >
                {{ t('spec.examples.actual') }}
                <bdi class="text-default">{{ text(cell.actual) }}</bdi>
              </span>
              <code
                v-if="cell.code"
                class="block font-mono text-xs text-muted"
                translate="no"
              >{{ cell.code }}</code>
            </td>
            <td
              v-if="hasPosition"
              class="space-y-1 border-s border-default px-3 py-2 align-top text-xs"
              data-spec-examples-position
            >
              <p v-if="row.reached.length">
                <span class="text-muted">{{ t('spec.examples.reached') }}</span>
                <code
                  class="ms-1 font-mono"
                  translate="no"
                >{{ row.reached.join(' · ') }}</code>
              </p>
              <p
                v-for="state in row.states"
                :key="state.key"
              >
                <span class="text-muted">{{ t('spec.examples.stateColumn') }}</span>
                <bdi class="mx-1">{{ state.key }}</bdi>
                <code
                  class="font-mono"
                  translate="no"
                >{{ state.state }}</code>
              </p>
              <p
                v-for="(guard, index) in row.guards"
                :key="`guard-${index}`"
                data-spec-examples-guard
              >
                <span class="text-muted">{{ t('spec.examples.guard') }}</span>
                <code
                  class="mx-1 font-mono"
                  translate="no"
                >{{ guard.event }}</code>
                <template v-if="guard.produced !== undefined">
                  {{ guard.produced ? t('spec.examples.guardProduced') : t('spec.examples.guardAbsent') }}
                </template>
                <span class="ms-1">{{ statusLabel(guard.status) }}</span>
              </p>
              <p
                v-for="(item, index) in row.tables"
                :key="`table-${index}`"
                data-spec-examples-table
              >
                <span class="text-muted">{{ t('spec.table.title') }}</span>
                <code
                  class="mx-1 font-mono"
                  translate="no"
                >{{ item.table }}</code>
                <span>{{ t(`spec.examples.tableStatus.${item.status === 'consistent' ? 'feasible' : item.status === 'infeasible' ? 'infeasible' : 'unknown'}`) }}</span>
              </p>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </SpecSection>
</template>
