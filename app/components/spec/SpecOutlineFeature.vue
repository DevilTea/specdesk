<script setup lang="ts">
import { useI18n } from '#imports'
import type { OutlineFeatureNode } from '../../utils/spec-view'
import SpecOutlineRow from './SpecOutlineRow.vue'

/**
 * 規格大綱裡的一個 Feature（11 §6「規格大綱」〔共識：D457〕）：底下是它的 Rule（照 `rank`）。Scenario 不在大綱裡，從 Feature 頁看。
 * `path` 是它在樹上的位置（展開的狀態照它記）。
 */
const props = defineProps<{
	feature: OutlineFeatureNode
	path: string
	open: ReadonlySet<string>
	selected?: string
	hrefOf: (id: string) => string
}>()
const emit = defineEmits<{ toggle: [path: string], open: [id: string] }>()
const { t } = useI18n()
</script>

<template>
  <li :data-spec-outline-feature="props.feature.id">
    <SpecOutlineRow
      kind="feature"
      :node-id="props.feature.id"
      :title="props.feature.title"
      :href="props.hrefOf(props.feature.id)"
      :current="props.selected === props.feature.id"
      :open="props.open.has(props.path)"
      :deleted="props.feature.deleted"
      @toggle="emit('toggle', props.path)"
      @open="emit('open', props.feature.id)"
    />
    <ul
      v-if="props.open.has(props.path)"
      class="ms-4 border-s border-default ps-2"
    >
      <li
        v-for="rule in props.feature.rules"
        :key="rule.id"
        :data-spec-outline-rule="rule.id"
      >
        <SpecOutlineRow
          kind="rule"
          :node-id="rule.id"
          :title="rule.statement"
          :href="props.hrefOf(rule.id)"
          :current="props.selected === rule.id"
          :deleted="rule.deleted"
          @open="emit('open', rule.id)"
        />
      </li>
      <li
        v-if="props.feature.rules.length === 0"
        class="px-2 py-1.5 text-xs text-muted"
      >
        {{ t('spec.outline.noRules') }}
      </li>
    </ul>
  </li>
</template>
