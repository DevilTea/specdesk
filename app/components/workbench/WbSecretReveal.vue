<script setup lang="ts">
import { shallowRef } from 'vue'
import { useI18n } from '#imports'
import { copyText } from '../../utils/copy-text'

/**
 * 只出現一次的機密（P0-18）：帳號的設定連結（29 §3）或 token 字串（22 §1.2）。值只放在父元件的區域狀態，關閉之後父元件
 * 丟掉它；這裡不寫進網址、儲存空間或 console。提醒「離開之後就看不到」，並提供複製。
 */
defineProps<{ value: string; label: string; notice: string }>()
const { t } = useI18n()
const copied = shallowRef<'idle' | 'copied' | 'failed'>('idle')

async function copy(value: string): Promise<void> {
	copied.value = await copyText(value) ? 'copied' : 'failed'
}
</script>

<template>
  <div
    class="space-y-2"
    data-secret-reveal
  >
    <UAlert
      color="warning"
      variant="subtle"
      icon="i-lucide-eye"
      :description="notice"
    />
    <p class="text-sm font-medium text-highlighted">
      {{ label }}
    </p>
    <div class="flex items-start gap-2">
      <code
        class="min-w-0 flex-1 rounded-md border border-default bg-elevated px-2 py-1.5 font-mono text-xs break-all text-default"
        translate="no"
        data-secret-value
      >{{ value }}</code>
      <UButton
        color="neutral"
        variant="outline"
        icon="i-lucide-copy"
        :label="t('common.copy')"
        @click="copy(value)"
      />
    </div>
    <p
      v-if="copied !== 'idle'"
      class="text-xs text-muted"
      role="status"
    >
      {{ copied === 'copied' ? t('common.copied') : t('common.copyFailed') }}
    </p>
  </div>
</template>
