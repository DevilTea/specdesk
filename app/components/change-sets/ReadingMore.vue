<script setup lang="ts">
import { useI18n } from '#imports'
import { useSpecMode } from '../../composables/useSpecMode'

/**
 * 閱讀模式下展開或收起一個區塊的第 3 層（D449 (2)）。作者模式什麼都全部顯示，這個按鈕不出現。
 */
const expanded = defineModel<boolean>({ required: true })
defineProps<{ controls?: string }>()
const { t } = useI18n()
const { reading } = useSpecMode()
</script>

<template>
  <UButton
    v-if="reading"
    size="sm"
    color="neutral"
    variant="link"
    class="px-0"
    :icon="expanded ? 'i-lucide-chevron-up' : 'i-lucide-chevron-down'"
    :label="expanded ? t('spec.reading.full.hide') : t('spec.reading.full.show')"
    :aria-expanded="expanded"
    :aria-controls="controls"
    data-reading-more
    @click="expanded = !expanded"
  />
</template>
