<script setup lang="ts">
import { computed } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import { referencingNodes, type ReferenceLike } from '../../utils/topic-fixture-view'

/**
 * 引用一個主題或一份範例資料的語意節點（P1-27：主題的 `derivedBy`、範例資料的 `referencedBy`，D142）：種類和 ID，連到這個變更集的
 * 語意規格分頁上那個節點。服務只給 ID（沒有名稱），這裡不為了名稱另外讀整份大綱；同一個節點引用好幾次時只列一次，標出次數。
 */
const props = defineProps<{
	references: readonly ReferenceLike[]
	nodeLink: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()
const KINDS = new Set(['story', 'feature', 'rule', 'scenario', 'noun', 'operation', 'lifecycle'])
const nodes = computed(() => referencingNodes(props.references))
const kindLabel = (kind: string) => t(`spec.kind.${KINDS.has(kind) ? kind : 'other'}`)
</script>

<template>
  <ul class="space-y-1 text-sm">
    <li
      v-for="node in nodes"
      :key="node.id"
      class="flex flex-wrap items-baseline gap-x-1.5"
      :data-reference-node="node.id"
      :data-reference-kind="node.kind"
    >
      <span class="shrink-0 text-xs text-muted">{{ kindLabel(node.kind) }}</span>
      <NuxtLink
        :to="nodeLink(node.id)"
        class="inline-flex min-h-(--wb-target) items-center font-mono text-xs break-all text-primary underline underline-offset-2"
        translate="no"
        data-reference-link
      >
        {{ node.id }}
      </NuxtLink>
      <span
        v-if="node.count > 1"
        class="text-xs text-muted"
      >{{ t('changeSet.referenceCount', { n: node.count }, node.count) }}</span>
    </li>
  </ul>
</template>
