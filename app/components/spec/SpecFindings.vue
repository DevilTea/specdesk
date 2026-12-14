<script setup lang="ts" generic="T extends Readonly<{ code?: string; message?: string }>">
import { useI18n } from '#imports'
import { diagnosticText } from '../../utils/diagnostic-copy'

/**
 * 一串檢查找到的東西（P1-26、W-03i2）：每一筆是照介面語言寫的句子（`diagnosticText`，依診斷的代碼）；伺服器寫的原句（英文，帶具體的
 * 名稱和值）收在「詳細資料」裡。訊息是資料，只用插值顯示。
 */
const props = defineProps<{
	findings: readonly T[]
}>()
defineSlots<{ default?: (props: { finding: T }) => unknown }>()
const { t } = useI18n()
const detail = (finding: T): string => {
	const message = finding.message?.trim() ?? ''
	return message && message !== diagnosticText(finding) ? message : ''
}
</script>

<template>
  <ul
    class="divide-y divide-default rounded-lg border border-default text-sm"
    data-spec-findings
  >
    <li
      v-for="(finding, index) in props.findings"
      :key="index"
      class="space-y-1 px-3 py-2"
      :data-spec-finding="finding.code"
    >
      <p>{{ diagnosticText(finding) }}</p>
      <slot :finding="finding" />
      <details
        v-if="detail(finding)"
        class="text-xs text-muted"
      >
        <summary class="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
          {{ t('common.details') }}
        </summary>
        <p
          class="mt-1"
          lang="en"
          translate="no"
        >
          <bdi>{{ detail(finding) }}</bdi>
        </p>
      </details>
    </li>
  </ul>
</template>
