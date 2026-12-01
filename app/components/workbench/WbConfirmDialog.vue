<script setup lang="ts">
import { computed, shallowRef, useId, watch } from 'vue'
import { useI18n } from '#imports'

/**
 * 破壞性或不可逆的動作之前的確認框（P0-18）。`confirmText` 給了時，要照打一次（例如刪除專案要輸入專案名稱，29 §7）
 * 才能確認。確認的結果交給父元件（`confirm`）；動作進行中（`pending`）不能再按，失敗時父元件不關閉這個框。預設的 slot
 * 放額外的說明，例如移除成員時受影響的 token（22 §1.2）。
 */
const props = defineProps<{
	title: string
	description?: string
	confirmLabel: string
	/** 確認按鈕用危險的樣式。 */
	danger?: boolean
	pending?: boolean
	/** 要照打的文字；空字串或沒給時不用打。 */
	confirmText?: string
	confirmTextLabel?: string
	/** 還不能確認（例如要列出的影響還沒讀好）。 */
	confirmDisabled?: boolean
}>()
const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{ confirm: [] }>()
const { t } = useI18n()

const formId = `wb-confirm-${useId()}`
const typed = shallowRef('')
watch(open, (value) => { if (value) typed.value = '' })
const canConfirm = computed(() => !props.pending && !props.confirmDisabled && (!props.confirmText || typed.value === props.confirmText))

function confirm(): void {
	if (canConfirm.value) emit('confirm')
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="title"
    :description="description"
    :dismissible="!pending"
  >
    <template #body>
      <form
        :id="formId"
        class="space-y-3"
        data-confirm-dialog
        @submit.prevent="confirm"
      >
        <slot />
        <UFormField
          v-if="confirmText"
          :label="confirmTextLabel"
          name="confirm-text"
        >
          <UInput
            v-model="typed"
            class="w-full"
            autocomplete="off"
            spellcheck="false"
            data-confirm-text
          />
        </UFormField>
      </form>
    </template>
    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton
          color="neutral"
          variant="outline"
          :label="t('common.cancel')"
          :disabled="pending"
          @click="open = false"
        />
        <UButton
          type="submit"
          :form="formId"
          :color="danger ? 'error' : 'primary'"
          :label="confirmLabel"
          :loading="pending"
          :disabled="!canConfirm"
          data-confirm-submit
        />
      </div>
    </template>
  </UModal>
</template>
