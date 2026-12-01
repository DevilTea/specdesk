<script setup lang="ts">
import { useI18n } from '#imports'
import type { ChecklistItem } from '../../utils/merge-checklist'
import { diagnosticText } from '../../utils/diagnostic-copy'

/**
 * 合併前的清單（22 §3；方案 A，`utils/merge-checklist.ts`）：每一項帶狀態的文字和圖示（不只靠顏色）。擋住的項目照介面語言顯示
 * 原因（伺服器的診斷碼）；「merge 時檢查」的項目在按過 merge 之後才知道結果。
 */
defineProps<{ items: readonly ChecklistItem[] }>()
const { t } = useI18n()

const ICON: Readonly<Record<ChecklistItem['status'], string>> = {
	ok: 'i-lucide-circle-check',
	blocked: 'i-lucide-circle-x',
	at_merge: 'i-lucide-circle-dashed',
	unknown: 'i-lucide-loader-circle',
}
const TONE: Readonly<Record<ChecklistItem['status'], string>> = {
	ok: 'text-success',
	blocked: 'text-error',
	at_merge: 'text-muted',
	unknown: 'text-muted',
}
</script>

<template>
  <ul
    class="divide-y divide-default rounded-lg border border-default text-sm"
    :aria-label="t('changeSet.checklist.title')"
    data-merge-checklist
  >
    <li
      v-for="item in items"
      :key="item.key"
      class="flex items-start gap-2 px-3 py-2"
      :data-checklist-item="item.key"
      :data-checklist-status="item.status"
    >
      <UIcon
        :name="ICON[item.status]"
        class="mt-0.5 size-4 shrink-0"
        :class="TONE[item.status]"
        aria-hidden="true"
      />
      <span class="min-w-0 flex-1">
        <span class="block text-default">{{ t(`changeSet.checklist.items.${item.key.replace('.', '_')}`) }}</span>
        <span
          v-if="item.status === 'blocked' && item.code"
          class="block text-xs text-error"
        >{{ diagnosticText({ code: item.code }, t('changeSet.checklist.blocked')) }}</span>
      </span>
      <span class="shrink-0 text-xs text-muted">{{ t(`changeSet.checklist.status.${item.status}`) }}</span>
    </li>
  </ul>
</template>
