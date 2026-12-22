<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import type { SemanticNodeSourceView } from '../../../src/server/projects/semantic-views'
import SpecDecisionRegion from './SpecDecisionRegion.vue'
import SpecFindings from './SpecFindings.vue'
import SpecSection from './SpecSection.vue'
import { decisionOutputNames, decisionRuleNames, type DecisionElementName } from '../../utils/spec-structured'
import { cellText, type DecisionColumnName, type DecisionTableLayout } from '../../utils/spec-view'

/**
 * 決策表的檢查結果（P1-26「決策表和檢查結果」、W-03i2；11 §8）：分析做到哪裡、有沒有缺口和矛盾（有的時候帶一個例子）、沒有列回答的
 * 區域、一起命中和互相矛盾的列、到不了和不會生效的列、每個結果的值在哪些區域、每一列命中和真的決定結果的區域、條件事件設定。
 * 區域都排在和決策表同一組輸入欄底下（`SpecDecisionRegion`）。
 *
 * 畫面寫的是檢查了什麼、結果是什麼；沒有分析（引用解析不到、表格不合法）或沒有算完時照實寫，不寫籠統的「檢查過」（P1-26）。
 */
type Check = NonNullable<SemanticNodeSourceView['decisionTableCheck']>
const props = defineProps<{
	check: Check
	layout: DecisionTableLayout
	names: readonly DecisionColumnName[]
	labels: readonly string[]
	/** 決策表（key 檢視），查列和輸出的名稱用。 */
	table: unknown
}>()
const { t } = useI18n()
const analysis = computed(() => props.check.analysis)
const ruleNames = computed(() => decisionRuleNames(props.table))
const outputNames = computed(() => decisionOutputNames(props.table))
const ruleName = (id: string): DecisionElementName => ruleNames.value.get(id) ?? { key: id }
const outputName = (id: string): DecisionElementName => outputNames.value.get(id) ?? { key: id }
const values = (list: readonly unknown[]): string => list.map(value => cellText(value, { or: t('spec.table.or'), none: t('spec.table.none'), some: t('spec.table.some') })).join(t('common.listSeparator'))
const existence = (value: Readonly<{ exists: boolean | 'unknown' }>): 'exists' | 'none' | 'unknown' => value.exists === true ? 'exists' : value.exists === false ? 'none' : 'unknown'
const witness = (value: Readonly<{ exists: boolean | 'unknown'; witness?: unknown }>): readonly unknown[] => value.exists === true ? [value.witness] : []
</script>

<template>
  <SpecSection
    name="rule-decision-check"
    :title="t('spec.tableCheck.title')"
    body-class="space-y-3"
    data-spec-decision-check
    :data-spec-decision-status="analysis?.status ?? 'none'"
  >
    <p
      v-if="!analysis"
      class="text-sm text-muted"
    >
      {{ t('spec.tableCheck.notAnalyzed') }}
    </p>
    <template v-else>
      <p class="text-sm">
        {{ t(`spec.tableCheck.status.${analysis.status}`) }}
      </p>
      <ul class="space-y-2 text-sm">
        <li
          v-for="item in ([{ key: 'gap', value: analysis.gap }, { key: 'contradiction', value: analysis.contradiction }] as const)"
          :key="item.key"
          class="space-y-1"
          :data-spec-decision-existence="item.key"
          :data-spec-decision-exists="existence(item.value)"
        >
          <p class="flex items-start gap-2">
            <UIcon
              :name="existence(item.value) === 'none' ? 'i-lucide-circle-check' : existence(item.value) === 'exists' ? 'i-lucide-triangle-alert' : 'i-lucide-circle-help'"
              class="mt-0.5 size-4 shrink-0"
              :class="existence(item.value) === 'none' ? 'text-success' : existence(item.value) === 'exists' ? 'text-warning' : 'text-dimmed'"
              aria-hidden="true"
            />
            <span>{{ t(`spec.tableCheck.${item.key}.${existence(item.value)}`) }}</span>
          </p>
          <div
            v-if="witness(item.value).length"
            class="space-y-1 ps-6"
          >
            <p class="text-xs text-muted">
              {{ t('spec.tableCheck.witness') }}
            </p>
            <SpecDecisionRegion
              :layout="props.layout"
              :names="props.names"
              :labels="props.labels"
              :boxes="witness(item.value)"
            />
          </div>
        </li>
      </ul>
    </template>

    <SpecFindings
      v-if="props.check.findings.length"
      :findings="props.check.findings"
    />

    <template v-if="analysis">
      <div
        v-if="analysis.gaps && analysis.gaps.total > 0"
        class="space-y-1"
        data-spec-decision-gaps
      >
        <h5 class="text-xs font-medium text-muted">
          {{ t('spec.tableCheck.gaps') }}
        </h5>
        <SpecDecisionRegion
          :layout="props.layout"
          :names="props.names"
          :labels="props.labels"
          :boxes="analysis.gaps.boxes"
          :total="analysis.gaps.total"
        />
      </div>

      <div
        v-for="group in ([{ key: 'contradictions', list: analysis.contradictions }, { key: 'overlaps', list: analysis.overlaps }] as const).filter(item => item.list && item.list.total > 0)"
        :key="group.key"
        class="space-y-2"
        :data-spec-decision-groups="group.key"
      >
        <h5 class="text-xs font-medium text-muted">
          {{ t(`spec.tableCheck.${group.key}`) }}
        </h5>
        <div
          v-for="(item, index) in group.list!.groups"
          :key="index"
          class="space-y-1"
        >
          <p class="text-sm">
            <template
              v-for="(id, position) in item.rules"
              :key="id"
            >
              <span v-if="position > 0">{{ t('common.listSeparator') }}</span>
              <code
                class="font-mono"
                translate="no"
              >{{ ruleName(id).key }}</code>
            </template>
          </p>
          <SpecDecisionRegion
            :layout="props.layout"
            :names="props.names"
            :labels="props.labels"
            :boxes="item.region.boxes"
            :total="item.region.total"
          />
        </div>
        <p
          v-if="group.list!.total > group.list!.groups.length"
          class="text-xs text-muted"
        >
          {{ t('spec.tableCheck.more', { shown: group.list!.groups.length, total: group.list!.total }) }}
        </p>
      </div>

      <p
        v-for="group in ([{ key: 'unreachable', list: analysis.unreachable }, { key: 'ineffective', list: analysis.ineffective }] as const).filter(item => item.list && item.list.length > 0)"
        :key="group.key"
        class="text-sm"
        :data-spec-decision-rules="group.key"
      >
        <span class="text-muted">{{ t(`spec.tableCheck.${group.key}`) }}</span>
        <template
          v-for="(id, position) in group.list!"
          :key="id"
        >
          <span v-if="position > 0">{{ t('common.listSeparator') }}</span>
          <code
            class="ms-1 font-mono"
            translate="no"
          >{{ ruleName(id).key }}</code>
        </template>
      </p>

      <details
        v-if="analysis.outputs?.length"
        class="space-y-2"
        data-spec-decision-outputs
      >
        <summary class="cursor-pointer rounded-sm text-sm text-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
          {{ t('spec.tableCheck.outputs') }}
        </summary>
        <div
          v-for="output in analysis.outputs"
          :key="output.output"
          class="mt-2 space-y-2"
        >
          <div
            v-for="(item, index) in output.groups"
            :key="index"
            class="space-y-1"
          >
            <p class="text-sm">
              <bdi>{{ outputName(output.output).title || outputName(output.output).key }}</bdi>
              <span class="mx-1 text-muted">=</span>
              <bdi v-if="item.values.length">{{ values(item.values) }}</bdi>
              <span
                v-else
                class="text-dimmed"
              >{{ t('spec.tableCheck.noValue') }}</span>
            </p>
            <SpecDecisionRegion
              :layout="props.layout"
              :names="props.names"
              :labels="props.labels"
              :boxes="item.region.boxes"
              :total="item.region.total"
            />
          </div>
          <p
            v-if="output.total > output.groups.length"
            class="text-xs text-muted"
          >
            {{ t('spec.tableCheck.more', { shown: output.groups.length, total: output.total }) }}
          </p>
        </div>
      </details>

      <details
        v-if="analysis.rules?.length"
        class="space-y-2"
        data-spec-decision-rule-regions
      >
        <summary class="cursor-pointer rounded-sm text-sm text-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
          {{ t('spec.tableCheck.rules') }}
        </summary>
        <div
          v-for="rule in analysis.rules"
          :key="rule.id"
          class="mt-2 space-y-1"
        >
          <p class="text-sm">
            <bdi v-if="ruleName(rule.id).title">{{ ruleName(rule.id).title }}</bdi>
            <code
              class="font-mono"
              :class="ruleName(rule.id).title ? 'ms-1 text-xs text-muted' : ''"
              translate="no"
            >{{ ruleName(rule.id).key }}</code>
          </p>
          <p class="text-xs text-muted">
            {{ t('spec.tableCheck.matches') }}
          </p>
          <SpecDecisionRegion
            :layout="props.layout"
            :names="props.names"
            :labels="props.labels"
            :boxes="rule.matches.boxes"
            :total="rule.matches.total"
          />
          <template v-if="rule.decides">
            <p class="text-xs text-muted">
              {{ t('spec.tableCheck.decides') }}
            </p>
            <SpecDecisionRegion
              :layout="props.layout"
              :names="props.names"
              :labels="props.labels"
              :boxes="rule.decides.boxes"
              :total="rule.decides.total"
            />
          </template>
        </div>
      </details>

      <details
        v-if="analysis.guards?.length"
        class="space-y-2"
        data-spec-decision-guards
      >
        <summary class="cursor-pointer rounded-sm text-sm text-default focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
          {{ t('spec.tableCheck.guards') }}
        </summary>
        <div
          v-for="guard in analysis.guards"
          :key="guard.index"
          class="mt-2 space-y-1"
        >
          <p class="text-sm">
            {{ t('spec.tableCheck.guard', { n: guard.index + 1 }) }}
          </p>
          <p class="text-xs text-muted">
            {{ t('spec.tableCheck.guardOccurs') }}
          </p>
          <SpecDecisionRegion
            :layout="props.layout"
            :names="props.names"
            :labels="props.labels"
            :boxes="guard.occurs.boxes"
            :total="guard.occurs.total"
          />
          <p class="text-xs text-muted">
            {{ t('spec.tableCheck.guardAbsent') }}
          </p>
          <SpecDecisionRegion
            :layout="props.layout"
            :names="props.names"
            :labels="props.labels"
            :boxes="guard.absent.boxes"
            :total="guard.absent.total"
          />
        </div>
      </details>
    </template>
  </SpecSection>
</template>
