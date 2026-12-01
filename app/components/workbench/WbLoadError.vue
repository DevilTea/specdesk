<script setup lang="ts">
import { useI18n } from '#imports'
import type { FetchErrorDetails } from '../../utils/fetch-error'
import WbErrorDescription from './WbErrorDescription.vue'

/**
 * 讀取失敗的提示（P0-18）：標題、伺服器的診斷（照介面語言）和「重試」。平台管理頁在純 HTTP 的區網 origin 上被拒絕時
 * （`platform.admin_origin_rejected`），診斷的句子會說明原因。
 */
defineProps<{ title: string; error: FetchErrorDetails }>()
const emit = defineEmits<{ retry: [] }>()
const { t } = useI18n()
</script>

<template>
  <UAlert
    color="error"
    variant="subtle"
    icon="i-lucide-circle-alert"
    role="alert"
    :title="title"
    :actions="[{ label: t('common.retry'), color: 'neutral', variant: 'outline', onClick: () => emit('retry') }]"
    data-load-error
  >
    <template #description>
      <WbErrorDescription
        :headline="error.message"
        :diagnostics="error.diagnostics"
        :status-code="error.statusCode"
      />
    </template>
  </UAlert>
</template>
