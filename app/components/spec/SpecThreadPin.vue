<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import { useSpecThreadPins } from '../../composables/useSpecThreadPins'

/**
 * 目標上的留言 pin（11 §6〔共識：D435 (7)〕）：有還開著的留言串時是一個小 pin 和數量，一直看得到；沒有時是開留言串的圖示，滑鼠滑過目標
 * （放 pin 的元素加 `group`）或鍵盤移到它上面才出現，觸控裝置（沒有滑過）一直顯示。點了由頁面打開那個目標的留言串。
 */
const props = defineProps<{
	/** 節點的種類：不能開留言串的種類不顯示。 */
	kind: string
	/** 例子表的列 ID；沒給是整個節點。 */
	row?: string
}>()
const { t } = useI18n()
const pins = useSpecThreadPins()
const shown = computed(() => pins !== undefined && pins.kinds.has(props.kind))
const count = computed(() => pins?.count(props.row) ?? 0)
</script>

<template>
  <UButton
    v-if="shown"
    size="xs"
    :color="count ? 'primary' : 'neutral'"
    :variant="count ? 'soft' : 'ghost'"
    :icon="count ? 'i-lucide-message-square' : 'i-lucide-message-square-plus'"
    :label="count ? String(count) : undefined"
    :aria-label="count ? t('spec.threads.pin.show', count) : t('spec.threads.pin.open')"
    :class="count ? 'shrink-0' : 'shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100'"
    :data-spec-thread-pin="props.row ?? 'node'"
    :data-spec-thread-pin-count="count"
    @click="pins?.open(props.row)"
  />
</template>
