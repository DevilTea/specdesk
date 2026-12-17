<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'

/**
 * 變更集頁「改了什麼」裡一個語意節點的留言 pin（D449 (3)，樣子和 D435 (7) 的 `SpecThreadPin.vue` 相同）：這個節點在這個變更集還開著的
 * 留言串有幾串。有的時候一直看得到；沒有時是開留言串的圖示，滑鼠滑過那一行（放 pin 的那一行加 `group/node`；用具名的 group，外層的 `group` 才不會讓整組 pin 一起出現）或鍵盤移到它上面才出現，觸控裝置
 * 一直顯示。pin 靠上，中心在目標大小的一半，和名稱的第一行對齊（名稱上下的留白讓第一行的中心也在那裡，換行也一樣）。不能開新的留言串（變更集關閉了、節點已經移除）又沒有留言串時不顯示。點了由頁面在側邊打開。
 */
const props = defineProps<{
	/** 節點的顯示名稱（念給螢幕閱讀器聽，一頁有很多個 pin）。 */
	name: string
	count: number
	/** 能不能開新的留言串。 */
	openable: boolean
}>()
const emit = defineEmits<{ open: [] }>()
const { t } = useI18n()
const label = computed(() => props.count
	? t('changeSet.nodeThreads.pin.show', { node: `\u2068${props.name}\u2069`, n: props.count }, props.count)
	: t('changeSet.nodeThreads.pin.open', { node: `\u2068${props.name}\u2069` }))
</script>

<template>
  <UButton
    v-if="count || openable"
    size="xs"
    :color="count ? 'primary' : 'neutral'"
    :variant="count ? 'soft' : 'ghost'"
    :icon="count ? 'i-lucide-message-square' : 'i-lucide-message-square-plus'"
    :label="count ? String(count) : undefined"
    :aria-label="label"
    :class="count ? 'shrink-0 self-start' : 'shrink-0 self-start opacity-0 group-hover/node:opacity-100 group-focus-within/node:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100'"
    data-change-node-pin
    :data-change-node-pin-count="count"
    @click="emit('open')"
  />
</template>
