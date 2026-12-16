<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import { useSpecMode } from '../../composables/useSpecMode'

/**
 * 閱讀模式的「一行問題」（11 §6〔共識：D435 (2)〕〔推得：D439 (3)〕）：節點自己有已知矛盾或覆蓋缺口時，閱讀模式照樣用一行寫出有幾個，旁邊的按鈕
 * 切到作者模式看細節。未完成、檢查沒有完成和資訊只在作者模式。
 */
const props = defineProps<{
	problems: Readonly<{ knownContradiction: number; coverageGap: number }>
}>()
const { t } = useI18n()
const { setMode } = useSpecMode()

const parts = computed(() => [
	...(props.problems.knownContradiction > 0 ? [t('spec.reading.problems.contradictions', { n: props.problems.knownContradiction }, props.problems.knownContradiction)] : []),
	...(props.problems.coverageGap > 0 ? [t('spec.reading.problems.gaps', { n: props.problems.coverageGap }, props.problems.coverageGap)] : []),
])
</script>

<template>
  <p
    class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-warning"
    data-spec-problem-line
    :data-spec-problem-contradictions="props.problems.knownContradiction"
    :data-spec-problem-gaps="props.problems.coverageGap"
  >
    <UIcon
      name="i-lucide-triangle-alert"
      class="size-4 shrink-0"
      aria-hidden="true"
    />
    <span>{{ t('spec.reading.problems.line', { list: parts.join(t('spec.reading.example.listSeparator')) }) }}</span>
    <UButton
      size="xs"
      color="neutral"
      variant="link"
      :label="t('spec.reading.problems.details')"
      data-spec-problem-details
      @click="setMode('author')"
    />
  </p>
</template>
