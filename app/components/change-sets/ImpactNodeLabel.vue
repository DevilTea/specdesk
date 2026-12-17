<script setup lang="ts">
import { computed } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { OutlineName } from '../../utils/spec-view'

/**
 * Impact 裡的一個節點（P1-27）：種類和名稱；語意節點連到這個變更集的語意規格分頁。名稱來自變更集版本的大綱，
 * 大綱裡沒有的（還沒讀到、已刪除、不是語意節點）只顯示 ID。名稱是資料：只用插值顯示。例子列（D357，帶 `holder`）寫成「某個 Scenario
 * 的一列例子」，連到持有它的 Scenario。
 */
const props = defineProps<{
	id: string
	/** 伺服器給的資源種類；沒給時用大綱裡的。 */
	kind?: string
	names: ReadonlyMap<string, OutlineName>
	/** 內嵌元素（例子列）：持有它的資源。 */
	holder?: string
	/** 例子列是 Scenario 的哪一列：名稱，或沒有名稱時的位置（從 1 數）；讀不到時沒給。 */
	row?: Readonly<{ title: string } | { position: number }>
	/** 語意規格分頁上這個節點的位置；沒給就不連結。 */
	to?: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()
const KINDS = new Set(['story', 'feature', 'rule', 'scenario', 'noun', 'lifecycle'])
const name = computed(() => props.names.get(props.id))
const holderName = computed(() => props.holder === undefined ? undefined : props.names.get(props.holder))
const kind = computed(() => props.kind ?? name.value?.kind ?? 'other')
const kindLabel = computed(() => t(`spec.kind.${KINDS.has(kind.value) ? kind.value : 'other'}`))
</script>

<template>
  <span
    class="inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5"
    :data-impact-node="id"
  >
    <template v-if="holder !== undefined && holderName">
      <span class="shrink-0 text-xs text-muted">{{ t('changeSet.impact.exampleRow') }}</span>
      <NuxtLink
        v-if="to"
        :to="to(holder)"
        class="inline-flex min-h-(--wb-target) items-center break-words text-primary underline-offset-2 hover:underline"
        dir="auto"
        data-impact-row-holder
      >{{ holderName.title }}</NuxtLink>
      <span
        v-else
        class="break-words"
        dir="auto"
        data-impact-row-holder
      >{{ holderName.title }}</span>
      <span
        v-if="row"
        class="text-xs text-muted"
        dir="auto"
        data-impact-row-label
      >{{ 'title' in row ? t('changeSet.impact.rowTitle', { title: row.title }) : t('changeSet.impact.rowPosition', { n: row.position }) }}</span>
    </template>
    <template v-else>
      <span class="shrink-0 text-xs text-muted">{{ kindLabel }}</span>
      <template v-if="name">
        <NuxtLink
          v-if="to"
          :to="to(id)"
          class="inline-flex min-h-(--wb-target) items-center break-words text-primary underline-offset-2 hover:underline"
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
    </template>
  </span>
</template>
