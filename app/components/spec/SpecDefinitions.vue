<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import SpecDataVersions from './SpecDataVersions.vue'
import SpecPatterns from './SpecPatterns.vue'
import SpecSection from './SpecSection.vue'
import { useI18n } from '#imports'
import type { SemanticNodeSourceView } from '../../../src/server/projects/semantic-views'
import type { OutlineName } from '../../utils/spec-view'

/**
 * 一條 Rule 的公式、Predicate 和性質（P1-26、W-03i2；11 §6、D306）：由結構產生的文字和 Rule 的 statement 並排（人寫的句子和機器讀的
 * 結構說的是不是同一件事，一眼對得出來）；每個定義的型別、依賴，和每個主張檢查到哪裡（證明、抽樣通過、找到反例、沒有檢查完，D312、
 * D395）。在例子上的值另外讀（`SpecRuleExamples`）。
 *
 * 檢查的結果照主張和狀態寫成介面語言的句子；伺服器寫的原句（英文，說明用什麼方法、範圍到哪裡）收在「詳細資料」裡。
 */
type Definition = NonNullable<SemanticNodeSourceView['definitions']>[number]
type Check = NonNullable<Definition['checks']>[number]
const props = defineProps<{
	ruleId: string
	statement: string
	definitions: readonly Definition[]
	properties?: SemanticNodeSourceView['properties']
	names: ReadonlyMap<string, OutlineName>
	linkTo: (id: string) => RouteLocationRaw
	/** 閱讀模式（D435 (4)）：檢查結果、性質和定義的 key 是作者用的資訊，不顯示。 */
	reading?: boolean
}>()
const { t, te } = useI18n()
const claimLabel = (check: Check): string => te(`spec.definitions.claim.${check.claim}`) ? t(`spec.definitions.claim.${check.claim}`) : check.claim
/** 查完了幾筆、但那個大小碰不到前提或門檻的，照實寫在標籤上，和只有抽樣的分得出來（D496 (2)）。 */
const statusLabel = (check: Check): string => check.unreached !== undefined ? t(`spec.definitions.unreached.${check.unreached}`, { size: check.size ?? 0 }) : te(`spec.definitions.status.${check.status}`) ? t(`spec.definitions.status.${check.status}`, { size: check.size ?? 0 }) : check.status
const statusColor = (check: Check): 'success' | 'warning' | 'neutral' => check.status === 'proved' || check.status === 'bounded' || check.status === 'sampled' ? 'success' : check.status === 'counterexample' ? 'warning' : 'neutral'
/** 依賴要連到哪裡：名詞連到名詞；別條 Rule 的公式或 Predicate 連到那條 Rule；同一條 Rule 的不連。 */
const target = (dependency: Definition['dependencies']['direct'][number]): string | undefined =>
	dependency.kind === 'noun' ? dependency.id : dependency.rule !== undefined && dependency.rule !== props.ruleId ? dependency.rule : undefined
const dependencyTitle = (dependency: Definition['dependencies']['direct'][number]): string => dependency.kind === 'noun' ? props.names.get(dependency.id)?.title ?? '' : ''
const indirect = (definition: Definition): Definition['dependencies']['transitive'] => {
	const direct = new Set(definition.dependencies.direct.map(item => item.id))
	return definition.dependencies.transitive.filter(item => !direct.has(item.id))
}
</script>

<template>
  <SpecSection
    name="rule-definitions"
    :title="t('spec.definitions.title')"
    body-class="space-y-3"
    data-spec-definitions
  >
    <!-- 人寫的 statement 和由結構產生的文字並排（D306） -->
    <div
      class="grid gap-3 rounded-lg border border-default p-3 text-sm md:grid-cols-2"
      data-spec-definitions-compare
    >
      <div class="space-y-1">
        <h5 class="text-xs font-medium text-muted">
          {{ t('spec.definitions.statement') }}
        </h5>
        <p class="whitespace-pre-line">
          <bdi>{{ props.statement }}</bdi>
        </p>
      </div>
      <div class="space-y-1">
        <h5 class="text-xs font-medium text-muted">
          {{ t('spec.definitions.generated') }}
        </h5>
        <ul class="space-y-1">
          <li
            v-for="definition in props.definitions"
            :key="definition.id"
            data-spec-definition-text
          >
            <bdi v-if="definition.text">{{ definition.text }}</bdi>
            <span
              v-else
              class="text-dimmed"
            >{{ t('spec.definitions.noText', { key: definition.key }) }}</span>
          </li>
        </ul>
      </div>
    </div>

    <ul class="divide-y divide-default rounded-lg border border-default">
      <li
        v-for="definition in props.definitions"
        :key="definition.id"
        class="space-y-2 px-3 py-3 text-sm"
        data-spec-definition
        :data-spec-definition-kind="definition.kind"
      >
        <p class="flex flex-wrap items-center gap-2">
          <UBadge
            color="neutral"
            variant="subtle"
            :icon="definition.kind === 'formula' ? 'i-lucide-sigma' : 'i-lucide-binary'"
            :label="t(`spec.definitions.kind.${definition.kind}`)"
          />
          <bdi
            v-if="definition.title"
            class="font-medium text-highlighted"
          >{{ definition.title }}</bdi>
          <code
            v-if="!props.reading"
            class="font-mono text-xs text-muted"
            translate="no"
          >{{ definition.key }}</code>
        </p>
        <dl class="grid gap-x-4 gap-y-1 sm:grid-cols-[8rem_1fr]">
          <template v-if="definition.type">
            <dt class="text-muted">
              {{ t('spec.definitions.type') }}
            </dt>
            <dd>
              <code
                class="font-mono"
                translate="no"
                data-spec-definition-type
              >{{ definition.type }}</code>
            </dd>
          </template>
          <template
            v-for="group in [
              { key: 'direct', items: definition.dependencies.direct },
              { key: 'indirect', items: indirect(definition) },
            ].filter(item => item.items.length)"
            :key="group.key"
          >
            <dt class="text-muted">
              {{ t(`spec.definitions.depends.${group.key}`) }}
            </dt>
            <dd
              class="flex flex-wrap gap-x-3 gap-y-1"
              :data-spec-definition-depends="group.key"
            >
              <span
                v-for="dependency in group.items"
                :key="dependency.id"
              >
                <ULink
                  v-if="target(dependency)"
                  :to="props.linkTo(target(dependency)!)"
                  class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  :data-spec-node-link="target(dependency)"
                >
                  <bdi v-if="dependencyTitle(dependency)">{{ dependencyTitle(dependency) }}</bdi>
                  <code
                    class="font-mono"
                    :class="dependencyTitle(dependency) ? 'ms-1 text-xs' : ''"
                    translate="no"
                  >{{ dependency.key }}</code>
                </ULink>
                <code
                  v-else
                  class="font-mono"
                  translate="no"
                >{{ dependency.key }}</code>
                <span class="ms-1 text-xs text-muted">{{ t(`spec.definitions.dependencyKind.${dependency.kind}`) }}</span>
              </span>
            </dd>
          </template>
          <!-- 樣式的說明和例子（D497）：不會寫程式的人看這裡 -->
          <template v-if="definition.patterns?.length">
            <dt class="text-muted">
              {{ t('spec.pattern.title') }}
            </dt>
            <dd data-spec-definition-patterns>
              <SpecPatterns :patterns="definition.patterns" />
            </dd>
          </template>
          <template v-if="definition.dependencies.unresolved.length">
            <dt class="text-muted">
              {{ t('spec.definitions.unresolved') }}
            </dt>
            <dd>
              <code
                class="font-mono"
                translate="no"
              >{{ definition.dependencies.unresolved.join(', ') }}</code>
            </dd>
          </template>
        </dl>
        <SpecDataVersions
          v-if="definition.dataVersions"
          :versions="definition.dataVersions"
        />
        <ul
          v-if="!props.reading && definition.checks?.length"
          class="space-y-1"
          :aria-label="t('spec.definitions.checks')"
        >
          <li
            v-for="(check, index) in definition.checks"
            :key="index"
            class="space-y-1"
            data-spec-definition-check
            :data-spec-check-claim="check.claim"
            :data-spec-check-status="check.status"
          >
            <p class="flex flex-wrap items-center gap-2">
              <span>{{ claimLabel(check) }}</span>
              <UBadge
                :color="statusColor(check)"
                variant="subtle"
                :label="statusLabel(check)"
              />
            </p>
            <details class="text-xs text-muted">
              <summary class="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
                {{ t('common.details') }}
              </summary>
              <p
                class="mt-1"
                lang="en"
                translate="no"
              >
                <bdi>{{ check.text }}</bdi>
              </p>
            </details>
          </li>
        </ul>
        <p
          v-if="!props.reading && definition.checksSkipped"
          class="text-xs text-muted"
        >
          {{ t('spec.definitions.checksSkipped') }}
        </p>
        <p
          v-if="!props.reading && definition.checksPending"
          class="text-xs text-warning"
          data-spec-checks-pending
        >
          {{ t('spec.definitions.checksPending') }}
        </p>
        <p
          v-if="!props.reading && definition.checksUnavailable"
          class="text-xs text-warning"
          data-spec-checks-unavailable
        >
          {{ t('spec.definitions.checksUnavailable') }}
        </p>
      </li>
    </ul>

    <!-- 性質 -->
    <div
      v-if="!props.reading && props.properties?.length"
      class="space-y-2"
      data-spec-properties
    >
      <h5 class="text-xs font-medium text-muted">
        {{ t('spec.definitions.properties') }}
      </h5>
      <ul class="divide-y divide-default rounded-lg border border-default">
        <li
          v-for="property in props.properties"
          :key="property.id"
          class="space-y-1 px-3 py-2 text-sm"
          data-spec-property
        >
          <p>
            <bdi v-if="property.title">{{ property.title }}</bdi>
            <code
              class="font-mono text-xs text-muted"
              :class="property.title ? 'ms-1' : ''"
              translate="no"
            >{{ property.key }}</code>
          </p>
          <div
            v-if="property.patterns?.length"
            data-spec-property-patterns
          >
            <SpecPatterns :patterns="property.patterns" />
          </div>
          <SpecDataVersions
            v-if="property.dataVersions"
            :versions="property.dataVersions"
          />
          <div
            v-for="(check, index) in property.checks ?? []"
            :key="index"
            class="space-y-1"
            data-spec-definition-check
            :data-spec-check-claim="check.claim"
            :data-spec-check-status="check.status"
          >
            <p class="flex flex-wrap items-center gap-2">
              <span>{{ claimLabel(check) }}</span>
              <UBadge
                :color="statusColor(check)"
                variant="subtle"
                :label="statusLabel(check)"
              />
            </p>
            <details class="text-xs text-muted">
              <summary class="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
                {{ t('common.details') }}
              </summary>
              <p
                class="mt-1"
                lang="en"
                translate="no"
              >
                <bdi>{{ check.text }}</bdi>
              </p>
            </details>
          </div>
          <p
            v-if="property.checksSkipped"
            class="text-xs text-muted"
          >
            {{ t('spec.definitions.checksSkipped') }}
          </p>
          <p
            v-if="property.checksPending"
            class="text-xs text-warning"
            data-spec-checks-pending
          >
            {{ t('spec.definitions.checksPending') }}
          </p>
          <p
            v-if="property.checksUnavailable"
            class="text-xs text-warning"
            data-spec-checks-unavailable
          >
            {{ t('spec.definitions.checksUnavailable') }}
          </p>
        </li>
      </ul>
    </div>
  </SpecSection>
</template>
