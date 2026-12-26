<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { SemanticNodeSourceView, SemanticRuleExamplesView } from '../../../src/server/projects/semantic-views'
import SpecFindings from './SpecFindings.vue'
import SpecSection from './SpecSection.vue'
import WbLoadError from '../workbench/WbLoadError.vue'
import { useAction } from '../../composables/useAction'
import { useProject } from '../../composables/useProject'
import { useResource } from '../../composables/useResource'
import { useWhilePending } from '../../composables/useWhilePending'
import { transportValueText } from '../../utils/spec-structured'
import type { SpecSource } from '../../utils/spec-view'

/**
 * 一條 Rule 的例子怎麼用到它（P1-26、W-03i2；11 §6，D306、D328、D347、D360）：公式和 Predicate 在每一列例子上的值、邊界有沒有例子、
 * 例子還沒涵蓋的地方和建議的例子列。建議的列只顯示、不儲存（預期的值要照需求填）。Spec mutation（把定義改一小處，看例子分不分得出來）
 * 比較花時間，按了才算。
 *
 * 值是伺服器用同一個求值器算的（和試算同一份）；求不出值的格寫出原因的代碼。
 */
type Definition = NonNullable<SemanticNodeSourceView['definitions']>[number]
type Suggestion = NonNullable<SemanticRuleExamplesView['findings'][number]['suggestions']>[number]
const props = defineProps<{
	source: SpecSource
	nodeId: string
	/** 節點這次顯示的 commit：換了就重讀。 */
	commit?: string
	definitions: readonly Definition[]
	linkTo: (id: string) => RouteLocationRaw
	/** 閱讀模式（D435 (4)）：只留每一列例子的值；邊界、沒涵蓋的地方和 Spec mutation 是作者用的檢查，不顯示。 */
	reading?: boolean
}>()
const { t, te } = useI18n()
const context = useProject()
const path = (): string => context.api(`/semantic/rules/${encodeURIComponent(props.nodeId)}/examples`)

const read = useResource(() => $fetch<SemanticRuleExamplesView>(path(), { query: props.source, cache: 'no-store' }), t('spec.ruleExamples.loadError'))
const mutation = shallowRef<SemanticRuleExamplesView['mutation']>()
onMounted(() => { void read.refresh() })
/**
 * 換了節點或 commit 之後，手上那一份是舊的，在新的一份讀回來之前都不顯示：重讀失敗、按「再試一次」的那一段時間也一樣。
 * `read.data` 只有在最新的一次讀取成功時才會換，所以它一換就表示手上的是新的。
 */
const stale = shallowRef(false)
watch(read.data, () => { stale.value = false }, { flush: 'sync' })
watch(() => [props.nodeId, props.commit], () => {
	mutation.value = undefined
	stale.value = true
	void read.refresh()
})
const view = computed(() => !stale.value && read.data.value?.rule === props.nodeId ? read.data.value : undefined)
useWhilePending(() => read.data.value, () => view.value?.findings.some(finding => finding.suggestionsPending) === true, read.refresh, () => [props.nodeId, props.commit].join(' '))
const failed = computed(() => read.error.value !== undefined && !read.loading.value)

/** 一個 Scenario 一組（表格裡一個 `tbody`，Scenario 的名稱是那一組的列標頭）。 */
const groups = computed(() => (view.value?.values.scenarios ?? []).map(scenario => ({ scenario, rows: scenario.rows.map((row, index) => ({ key: `${scenario.id}:${row.row}`, first: index === 0, row })) })))
const rows = computed(() => groups.value.flatMap(group => group.rows))
/** 有值的定義才有欄，順序照 Rule 的定義。 */
const columns = computed(() => props.definitions.filter(definition => rows.value.some(item => Object.hasOwn(item.row.values, definition.id))))
const valueOf = (item: (typeof rows.value)[number], id: string) => item.row.values[id]
const boundaries = computed(() => view.value?.boundaries)

const reasonLabel = (suggestion: Suggestion): string => te(`spec.ruleExamples.reason.${suggestion.reason}`) ? t(`spec.ruleExamples.reason.${suggestion.reason}`) : suggestion.reason
const text = (value: unknown): string => transportValueText(value, t('spec.table.none'))

// ---- Spec mutation：按了才算 ----
const computing = useAction()
async function loadMutation(): Promise<void> {
	const id = props.nodeId
	const commit = props.commit
	const found = await computing.run(() => $fetch<SemanticRuleExamplesView>(path(), { query: { ...props.source, mutation: 'true' }, cache: 'no-store' }), t('spec.ruleExamples.mutation.loadError'))
	// 等的時候換了節點或換了 commit：這份結果是舊的，不放上去。
	if (found && id === props.nodeId && commit === props.commit) mutation.value = found.mutation
}
</script>

<template>
  <SpecSection
    name="rule-examples"
    :title="t('spec.ruleExamples.title')"
    :default-open="false"
    body-class="space-y-3"
    data-spec-rule-examples
  >
    <!-- 預設收合：例子還有沒涵蓋的地方時，收起來也寫在標題旁邊。 -->
    <template #summary>
      <span
        v-if="!props.reading && view && !failed && view.findings.length"
        class="text-warning"
        data-spec-rule-examples-summary
      >{{ t('spec.ruleExamples.collapsedFindings', { n: view.findings.length }, view.findings.length) }}</span>
    </template>
    <WbLoadError
      v-if="failed && read.error.value"
      :title="t('spec.ruleExamples.loadError')"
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

    <template v-if="view && !failed">
      <!-- 在例子上的值 -->
      <p
        v-if="rows.length === 0"
        class="text-sm text-muted"
        data-spec-rule-examples-empty
      >
        {{ t('spec.ruleExamples.empty') }}
      </p>
      <template v-else>
        <p class="text-xs text-muted">
          {{ t('spec.ruleExamples.hint') }}
        </p>
        <div class="overflow-x-auto rounded-lg border border-default">
          <table
            class="w-full text-sm"
            data-spec-rule-examples-values
          >
            <thead>
              <tr class="text-left text-xs text-muted">
                <th
                  scope="col"
                  class="px-3 py-2 font-medium"
                >
                  {{ t('spec.kind.scenario') }}
                </th>
                <th
                  scope="col"
                  class="px-3 py-2 font-medium"
                >
                  {{ t('spec.examples.row') }}
                </th>
                <th
                  v-for="definition in columns"
                  :key="definition.id"
                  scope="col"
                  class="border-s border-default px-3 py-2 font-medium"
                >
                  <bdi class="text-default">{{ definition.title || definition.key }}</bdi>
                  <template v-if="definition.title">
                    {{ ' ' }}
                  </template>
                  <code
                    v-if="definition.title"
                    class="block font-mono font-normal"
                    translate="no"
                  >{{ definition.key }}</code>
                </th>
              </tr>
            </thead>
            <tbody
              v-for="(group, position) in groups"
              :key="group.scenario.id"
              class="divide-y divide-default"
              :class="position > 0 ? 'border-t border-default' : ''"
            >
              <tr
                v-for="item in group.rows"
                :key="item.key"
                data-spec-rule-examples-row
              >
                <th
                  v-if="item.first"
                  scope="rowgroup"
                  :rowspan="group.rows.length"
                  class="px-3 py-2 text-left align-top font-normal"
                >
                  <ULink
                    :to="props.linkTo(group.scenario.id)"
                    class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    :data-spec-node-link="group.scenario.id"
                  >
                    <bdi v-if="group.scenario.title">{{ group.scenario.title }}</bdi>
                    <code
                      v-else
                      class="font-mono text-xs"
                      translate="no"
                    >{{ group.scenario.id }}</code>
                  </ULink>
                </th>
                <th
                  scope="row"
                  class="px-3 py-2 text-left font-normal"
                >
                  <bdi v-if="item.row.title">{{ item.row.title }}</bdi>
                  <code
                    v-else
                    class="font-mono text-xs text-muted"
                    translate="no"
                  >{{ item.row.row }}</code>
                </th>
                <td
                  v-for="definition in columns"
                  :key="definition.id"
                  class="border-s border-default px-3 py-2"
                  data-spec-rule-examples-value
                >
                  <template v-if="valueOf(item, definition.id) === undefined">
                    <span class="text-dimmed">{{ t('spec.ruleExamples.notGiven') }}</span>
                  </template>
                  <template v-else-if="'failed' in valueOf(item, definition.id)!">
                    <span class="text-warning">{{ t('spec.ruleExamples.failed') }}</span>
                    <code
                      class="ms-1 font-mono text-xs text-muted"
                      translate="no"
                    >{{ (valueOf(item, definition.id) as { failed: string }).failed }}</code>
                  </template>
                  <bdi v-else>{{ text((valueOf(item, definition.id) as { value: string | boolean | readonly string[] | null }).value) }}</bdi>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p
          v-if="view.values.total > rows.length"
          class="text-xs text-muted"
        >
          {{ t('spec.ruleExamples.truncated', { shown: rows.length, total: view.values.total }) }}
        </p>
      </template>

      <!-- 邊界 -->
      <p
        v-if="!props.reading && boundaries"
        class="text-sm"
        data-spec-rule-examples-boundaries
      >
        <span class="text-muted">{{ t('spec.ruleExamples.boundaries.title') }}</span>
        {{ t('spec.ruleExamples.boundaries.summary', { rows: boundaries.rows, thresholds: `${boundaries.thresholds.covered}/${boundaries.thresholds.total}`, ends: `${boundaries.domainEnds.covered}/${boundaries.domainEnds.total}` }) }}
        <span
          v-if="boundaries.leftOut"
          data-spec-rule-examples-left-out
        >{{ t('spec.ruleExamples.boundaries.leftOut', { thresholds: boundaries.leftOut.thresholds, ends: boundaries.leftOut.domainEnds }) }}</span>
      </p>

      <!-- 例子還沒涵蓋的地方，和建議的例子列 -->
      <div
        v-if="!props.reading && view.findings.length"
        class="space-y-1"
        data-spec-rule-examples-findings
      >
        <h5 class="text-xs font-medium text-muted">
          {{ t('spec.ruleExamples.findings') }}
        </h5>
        <SpecFindings :findings="view.findings">
          <template #default="{ finding }">
            <ul
              v-if="finding.suggestions?.length"
              class="space-y-1"
              :aria-label="t('spec.ruleExamples.suggested')"
            >
              <li
                v-for="(suggestion, index) in finding.suggestions"
                :key="index"
                class="rounded-md bg-elevated/50 px-2 py-1"
                data-spec-suggested-row
              >
                <span class="text-xs text-muted">{{ t('spec.ruleExamples.suggestedWith', { reason: reasonLabel(suggestion) }) }}</span>
                <span
                  v-for="input in suggestion.inputs"
                  :key="input.noun"
                  class="ms-2"
                >
                  <bdi>{{ input.title || input.key || input.noun }}</bdi>
                  <span class="mx-1 text-muted">=</span>
                  <bdi class="font-medium">{{ text(input.value) }}</bdi>
                </span>
              </li>
            </ul>
            <p
              v-if="finding.suggestions?.length"
              class="text-xs text-muted"
            >
              {{ t('spec.ruleExamples.suggestedHint') }}
            </p>
            <p
              v-else-if="finding.suggestionsPending || finding.suggestionsUnavailable"
              class="text-xs text-muted"
              :data-spec-suggestions="finding.suggestionsPending ? 'pending' : 'unavailable'"
            >
              {{ finding.suggestionsPending ? t('spec.ruleExamples.suggestionsPending') : t('spec.ruleExamples.suggestionsUnavailable') }}
            </p>
          </template>
        </SpecFindings>
      </div>

      <!-- Spec mutation -->
      <div
        v-if="!props.reading"
        class="space-y-2"
        data-spec-rule-examples-mutation
      >
        <h5 class="text-xs font-medium text-muted">
          {{ t('spec.ruleExamples.mutation.title') }}
        </h5>
        <p class="text-xs text-muted">
          {{ t('spec.ruleExamples.mutation.hint') }}
        </p>
        <UButton
          v-if="!mutation"
          size="sm"
          color="neutral"
          variant="outline"
          icon="i-lucide-flask-conical"
          :label="t('spec.ruleExamples.mutation.run')"
          :loading="computing.pending.value"
          data-spec-rule-examples-mutation-run
          @click="loadMutation()"
        />
        <template v-else>
          <p
            class="text-sm"
            :data-spec-mutation-status="mutation.status"
          >
            {{ t(`spec.ruleExamples.mutation.status.${mutation.status}`) }}
            <template v-if="mutation.status === 'complete' || mutation.status === 'incomplete'">
              {{ t('spec.ruleExamples.mutation.counts', mutation.counts) }}
            </template>
          </p>
          <SpecFindings
            v-if="mutation.findings.length"
            :findings="mutation.findings"
          >
            <template #default="{ finding }">
              <p class="text-xs">
                <span class="text-muted">{{ t('spec.ruleExamples.mutation.change') }}</span>
                <code
                  class="mx-1 font-mono"
                  translate="no"
                >{{ finding.mutant.before }}</code>
                <span class="text-muted">{{ t('spec.lifecycle.to') }}</span>
                <code
                  class="ms-1 font-mono"
                  translate="no"
                >{{ finding.mutant.after }}</code>
              </p>
              <ul
                v-if="finding.suggestions?.length"
                class="space-y-1"
                :aria-label="t('spec.ruleExamples.suggested')"
              >
                <li
                  v-for="(suggestion, index) in finding.suggestions"
                  :key="index"
                  class="rounded-md bg-elevated/50 px-2 py-1"
                  data-spec-suggested-row
                >
                  <span class="text-xs text-muted">{{ t('spec.ruleExamples.suggestedWith', { reason: reasonLabel(suggestion) }) }}</span>
                  <span
                    v-for="input in suggestion.inputs"
                    :key="input.noun"
                    class="ms-2"
                  >
                    <bdi>{{ input.title || input.key || input.noun }}</bdi>
                    <span class="mx-1 text-muted">=</span>
                    <bdi class="font-medium">{{ text(input.value) }}</bdi>
                  </span>
                </li>
              </ul>
            </template>
          </SpecFindings>
          <p
            v-if="mutation.truncated"
            class="text-xs text-muted"
          >
            {{ t('spec.ruleExamples.mutation.truncated') }}
          </p>
        </template>
      </div>
    </template>
  </SpecSection>
</template>
