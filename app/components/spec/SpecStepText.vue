<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'

/**
 * Scenario 一步的文字（11 §6〔共識：D435 (5)〕）：值的佔位 `{{value:<欄>}}` 顯示成欄名的小標籤，其餘照原樣（只用插值，`<bdi>`）。
 * 閱讀模式第 2 層的步驟由伺服器填好第一列例子的值，不會有佔位。
 */
const props = defineProps<{ text: string }>()
const { t } = useI18n()

const PLACEHOLDER = /\{\{value:([^{}]*)\}\}/gu
const parts = computed(() => {
	const found: { kind: 'text' | 'value'; text: string }[] = []
	let last = 0
	for (const match of props.text.matchAll(PLACEHOLDER)) {
		if (match.index > last) found.push({ kind: 'text', text: props.text.slice(last, match.index) })
		found.push({ kind: 'value', text: match[1]! })
		last = match.index + match[0].length
	}
	if (last < props.text.length) found.push({ kind: 'text', text: props.text.slice(last) })
	return found
})
</script>

<template>
  <bdi>
    <template
      v-for="(part, index) in parts"
      :key="index"
    >
      <template v-if="part.kind === 'text'">{{ part.text }}</template>
      <span
        v-else
        class="mx-0.5 inline-flex items-center rounded-sm bg-elevated px-1 font-mono text-xs text-muted"
        :title="t('spec.reading.valueOf', { column: part.text })"
        data-spec-step-value
      ><span class="sr-only">{{ t('spec.reading.valueOf', { column: part.text }) }}</span><span aria-hidden="true">{{ part.text }}</span></span>
    </template>
  </bdi>
</template>
