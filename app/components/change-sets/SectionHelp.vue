<script setup lang="ts">
import { useI18n } from '#imports'

/**
 * 區塊標題下的「這是什麼？」（D449 (4)）：標題是讀的人的問題、副標一行說範圍，較長的說明收在這裡，按了才展開。用 `<details>`，
 * 鍵盤和觸控都能開，不需要另外的狀態。
 */
defineProps<{ text: string }>()
const { t } = useI18n()
</script>

<template>
  <details
    class="group text-xs text-muted"
    data-section-help
  >
    <summary class="inline-flex min-h-(--wb-target) cursor-pointer list-none items-center gap-1 text-primary underline-offset-2 hover:underline">
      <UIcon
        name="i-lucide-circle-help"
        class="size-3.5 shrink-0"
        aria-hidden="true"
      />
      {{ t('changeSet.help.label') }}
    </summary>
    <p
      class="pb-1"
      data-section-help-text
    >
      {{ text }}
    </p>
  </details>
</template>
