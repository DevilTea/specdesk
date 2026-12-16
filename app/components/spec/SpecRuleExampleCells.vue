<script setup lang="ts">
import { useI18n } from '#imports'

/**
 * Rule 例子裡的一串格（{@link SpecRuleExample}）：每格照它的句型寫（「欄是值」、「欄：是」、「「Predicate」成立」），格之間用「、」接。值只用插值
 * （`<bdi>`），中文和英數字相鄰時值的前後隔一個空格（`lead`、`trail`，「是 0」、「merged 時」；標點旁邊不隔）。`part` 標出這串是條件、結果還是
 * 算出的值（`data-spec-rule-example-<part>`）。
 */
const props = defineProps<{
	items: readonly Readonly<{ label: string; value: string; keypath: string; lead: boolean; trail: boolean }>[]
	part?: 'when' | 'then' | 'result'
}>()
const { t } = useI18n()
const marker = (): Record<string, string> => props.part ? { [`data-spec-rule-example-${props.part}`]: '' } : {}
</script>

<template>
  <template
    v-for="({ label, value, keypath, lead, trail }, index) in props.items"
    :key="index"
  >
    <span v-if="index > 0">{{ t('spec.reading.example.and') }}</span>
    <i18n-t
      :keypath="keypath"
      tag="span"
      v-bind="marker()"
    >
      <template #label>
        <bdi>{{ label }}</bdi>
      </template>
      <template #value>
        <template v-if="lead">
          {{ ' ' }}
        </template>
        <bdi class="font-medium">{{ value }}</bdi>
        <template v-if="trail">
          {{ ' ' }}
        </template>
      </template>
    </i18n-t>
  </template>
</template>
