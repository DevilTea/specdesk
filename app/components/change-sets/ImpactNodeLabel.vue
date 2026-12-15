<script setup lang="ts">
import { computed } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { OutlineName } from '../../utils/spec-view'

/**
 * Impact 裡的一個節點（P1-27）：種類和名稱；語意節點連到這個變更集的語意規格分頁。名稱來自變更集版本的大綱，
 * 大綱裡沒有的（還沒讀到、已刪除、不是語意節點）只顯示 ID。名稱是資料：只用插值顯示。
 */
const props = defineProps<{
	id: string
	/** 伺服器給的資源種類；沒給時用大綱裡的。 */
	kind?: string
	names: ReadonlyMap<string, OutlineName>
	/** 語意規格分頁上這個節點的位置；沒給就不連結。 */
	to?: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()
const KINDS = new Set(['story', 'feature', 'rule', 'scenario', 'noun', 'lifecycle'])
const name = computed(() => props.names.get(props.id))
const kind = computed(() => props.kind ?? name.value?.kind ?? 'other')
const kindLabel = computed(() => t(`spec.kind.${KINDS.has(kind.value) ? kind.value : 'other'}`))
</script>

<template>
  <span
    class="inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5"
    :data-impact-node="id"
  >
    <span class="shrink-0 text-xs text-muted">{{ kindLabel }}</span>
    <template v-if="name">
      <NuxtLink
        v-if="to"
        :to="to(id)"
        class="break-words text-primary underline-offset-2 hover:underline"
        dir="auto"
      >{{ name.title }}</NuxtLink>
      <span
        v-else
        class="break-words"
        dir="auto"
      >{{ name.title }}</span>
    </template>
    <code
      v-else
      class="font-mono text-xs break-all"
      translate="no"
    >{{ id }}</code>
  </span>
</template>
