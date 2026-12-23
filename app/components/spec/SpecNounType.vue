<script setup lang="ts">
import { computed } from 'vue'
import SpecPatterns from './SpecPatterns.vue'
import SpecSection from './SpecSection.vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { SemanticNodeSourceView } from '../../../src/server/projects/semantic-views'
import { nounElementNames, nounTypeLayout } from '../../utils/spec-structured'
import { RELATION_KIND_ICONS, relationNodeKind } from '../../utils/spec-view'

/**
 * 一個名詞的型別和誰引用它（P1-26、W-03i2；11 §2）：型別的摘要、幣別和單位、其他設定、清單和 `record` 的欄位、只有宣告的清單（D508）、enum 的值、文字的樣式的說明和例子（D497）、交接時給下游的
 * JSON Schema，以及引用它的節點（決策表的欄、例子表、公式和 Predicate…）和用到的是哪個欄位或哪個值。沒有型別的名詞只有「被誰引用」。
 */
const props = defineProps<{
	/** 名詞的型別（key 檢視的 `data.type`）。 */
	type: unknown
	noun?: SemanticNodeSourceView['noun']
	referencedBy?: SemanticNodeSourceView['referencedBy']
	linkTo: (id: string) => RouteLocationRaw
	/** 欄位沿用的名詞的名稱（型別裡是 ID）；查不到時照寫 ID。 */
	nounName?: (id: string) => string | undefined
}>()
const { t, te } = useI18n()
const layout = computed(() => nounTypeLayout(props.type, props.noun?.jsonSchema, props.nounName))
const elements = computed(() => nounElementNames(layout.value))
const schema = computed(() => props.noun?.jsonSchema === undefined ? '' : JSON.stringify(props.noun.jsonSchema, null, 2))
const usedIn = (relation: string): string => {
	const key = `spec.noun.usedIn.${relation.replaceAll('.', '_')}`
	return te(key) ? t(key) : t('spec.noun.usedIn.other')
}
/** 同樣的說法只寫一次（例如決策表的欄和例子表的欄各一種）。 */
const uses = (relations: readonly string[]): readonly string[] => [...new Set(relations.map(usedIn))]
</script>

<template>
  <div class="space-y-5">
    <SpecSection
      v-if="layout || props.noun?.type"
      name="noun-type"
      :title="t('spec.noun.type')"
      data-spec-noun-type
    >
      <dl class="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[8rem_1fr]">
        <template v-if="props.noun?.type || layout">
          <dt class="text-muted">
            {{ t('spec.noun.summary') }}
          </dt>
          <dd>
            <code
              class="font-mono"
              translate="no"
              data-spec-noun-summary
            >{{ props.noun?.type || layout?.kind }}</code>
          </dd>
        </template>
        <template v-if="layout?.loosened">
          <dt class="text-muted">
            {{ t('spec.noun.loosenedFrom') }}
          </dt>
          <dd data-spec-noun-loosened-from>
            <ULink
              :to="props.linkTo(layout.loosened.noun)"
              class="text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              :data-spec-node-link="layout.loosened.noun"
            >
              <bdi>{{ props.nounName?.(layout.loosened.noun) ?? layout.loosened.noun }}</bdi>
            </ULink>
          </dd>
          <dt class="text-muted">
            {{ t('spec.noun.loosenedFields') }}
          </dt>
          <dd data-spec-noun-loosened-fields>
            <code
              class="font-mono"
              translate="no"
            >{{ layout.loosened.fields.join(', ') }}</code>
            <p class="text-xs text-muted">
              {{ t('spec.noun.loosenedHint') }}
            </p>
          </dd>
        </template>
        <template v-if="layout?.optional">
          <dt class="text-muted">
            {{ t('spec.noun.given') }}
          </dt>
          <dd data-spec-noun-optional>
            {{ t('spec.noun.optionalHint') }}
          </dd>
        </template>
        <template v-if="props.noun?.currency">
          <dt class="text-muted">
            {{ t('spec.noun.currency') }}
          </dt>
          <dd>
            <code
              class="font-mono"
              translate="no"
            >{{ props.noun.currency }}</code>
          </dd>
        </template>
        <template v-if="props.noun?.unit">
          <dt class="text-muted">
            {{ t('spec.noun.unit') }}
          </dt>
          <dd>
            <code
              class="font-mono"
              translate="no"
            >{{ props.noun.unit }}</code>
          </dd>
        </template>
        <template
          v-for="setting in (layout?.settings ?? []).filter(item => !['currency', 'unit', ...(props.noun?.patterns?.length ? ['pattern'] : [])].includes(item.name))"
          :key="setting.name"
        >
          <dt class="text-muted">
            <code
              class="font-mono"
              translate="no"
            >{{ setting.name }}</code>
          </dt>
          <dd data-spec-noun-setting>
            <bdi>{{ setting.value }}</bdi>
          </dd>
        </template>
      </dl>

      <div
        v-if="layout?.values.length"
        class="space-y-1"
        data-spec-noun-values
      >
        <h5 class="text-xs font-medium text-muted">
          {{ t('spec.noun.values') }}
        </h5>
        <ul class="divide-y divide-default rounded-lg border border-default text-sm">
          <li
            v-for="value in layout.values"
            :key="value.id"
            class="px-3 py-1.5"
          >
            <code
              class="font-mono"
              translate="no"
            >{{ value.value }}</code>
            <bdi
              v-if="value.title"
              class="ms-2 text-muted"
            >{{ value.title }}</bdi>
          </li>
        </ul>
      </div>

      <div
        v-if="layout?.fields.length"
        class="space-y-1"
        data-spec-noun-fields
      >
        <h5 class="text-xs font-medium text-muted">
          {{ t(layout.kind === 'list' ? 'spec.noun.fields' : 'spec.noun.recordFields') }}
        </h5>
        <ul class="divide-y divide-default rounded-lg border border-default text-sm">
          <li
            v-for="field in layout.fields"
            :key="field.id"
            class="flex flex-wrap items-baseline gap-x-2 px-3 py-1.5"
          >
            <code
              class="font-mono"
              translate="no"
            >{{ field.key }}</code>
            <bdi
              v-if="field.title"
              class="text-muted"
            >{{ field.title }}</bdi>
            <code
              class="font-mono text-xs text-muted"
              translate="no"
            >{{ field.type }}</code>
            <span
              v-if="field.optional"
              class="text-xs text-muted"
              data-spec-noun-field-optional
            >{{ t('spec.noun.optional') }}</span>
            <span
              v-if="field.loosen"
              class="text-xs text-muted"
              data-spec-noun-field-loosen
            ><bdi>{{ t('spec.noun.loosen', { fields: field.loosen.join(t('common.listSeparator')) }) }}</bdi></span>
            <span
              v-if="field.onlyIf"
              class="text-xs text-muted"
              data-spec-noun-field-only-if
            ><bdi>{{ t('spec.noun.onlyIf', { field: field.onlyIf.field, values: field.onlyIf.values.join(t('common.listSeparator')) }) }}</bdi></span>
          </li>
        </ul>
        <p
          v-if="props.noun?.declaredOnly?.length"
          class="text-xs text-muted"
          data-spec-noun-declared-only
        >
          {{ t('spec.noun.declaredOnly') }}
          <code
            class="font-mono"
            translate="no"
          >{{ props.noun.declaredOnly.join(', ') }}</code>
        </p>
      </div>

      <div
        v-if="props.noun?.patterns?.length"
        class="space-y-1"
        data-spec-noun-patterns
      >
        <h5 class="text-xs font-medium text-muted">
          {{ t('spec.pattern.title') }}
        </h5>
        <SpecPatterns :patterns="props.noun.patterns" />
      </div>

      <details
        v-if="schema"
        class="text-sm"
        data-spec-noun-schema
      >
        <summary class="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
          {{ t('spec.noun.jsonSchema') }}
        </summary>
        <p class="mt-1 text-xs text-muted">
          {{ t('spec.noun.jsonSchemaHint') }}
        </p>
        <pre
          class="mt-1 overflow-x-auto rounded-lg border border-default p-3 font-mono text-xs"
          translate="no"
          tabindex="0"
        >{{ schema }}</pre>
      </details>
    </SpecSection>

    <SpecSection
      v-if="props.referencedBy"
      name="noun-referenced"
      :title="t('spec.noun.referencedBy')"
      data-spec-noun-referenced
    >
      <p
        v-if="props.referencedBy.nodes.length === 0"
        class="text-sm text-muted"
      >
        {{ t('spec.noun.referencedByEmpty') }}
      </p>
      <ul
        v-else
        class="divide-y divide-default rounded-lg border border-default"
      >
        <li
          v-for="node in props.referencedBy.nodes"
          :key="node.id"
          class="space-y-1 px-3 py-2 text-sm"
          :data-spec-noun-reference="node.id"
        >
          <ULink
            :to="props.linkTo(node.id)"
            class="flex items-start gap-2 text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            :data-spec-node-link="node.id"
          >
            <UIcon
              :name="RELATION_KIND_ICONS[relationNodeKind(node)]"
              class="mt-0.5 size-4 shrink-0 text-dimmed"
              aria-hidden="true"
            />
            <span class="sr-only">{{ t(`spec.kind.${relationNodeKind(node)}`) }}</span>
            <bdi v-if="node.title">{{ node.title }}</bdi>
            <code
              v-else
              class="font-mono text-xs"
              translate="no"
            >{{ node.id }}</code>
          </ULink>
          <p class="flex flex-wrap items-center gap-x-2 gap-y-1 ps-6 text-xs text-muted">
            <UBadge
              v-if="node.deleted"
              color="warning"
              variant="subtle"
              :label="t('spec.deleted')"
            />
            <span>{{ uses(node.relations).join(t('common.listSeparator')) }}</span>
            <span v-if="node.elements?.length">
              {{ t('spec.noun.elements') }}
              <code
                class="font-mono"
                translate="no"
              >{{ node.elements.map(element => elements.get(element.id) ?? element.id).join(', ') }}</code>
            </span>
          </p>
        </li>
      </ul>
      <p
        v-if="props.referencedBy.truncated"
        class="text-xs text-muted"
      >
        {{ t('spec.noun.referencedByTruncated') }}
      </p>
    </SpecSection>
  </div>
</template>
