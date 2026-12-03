<script setup lang="ts">
import { computed, shallowRef, useId, watch } from 'vue'
import { useI18n } from '#imports'
import { useWorkbenchFormat } from '../../composables/useWorkbenchFormat'
import { DECLARABLE_MEDIA_TYPES, inferMediaType } from '../../utils/asset-media-type'

/**
 * 選一個檔案上傳或替換 Asset 的對話框（D251）。上傳時另外填名稱（預設是檔名）；替換時名稱不變。選好的檔案超過大小上限（D249，
 * 列表帶的 `maxBytes`）或是空的時先在這裡說，不送出；伺服器照樣重新檢查大小、類型和權限。送出的動作由父元件執行（`submit`），
 * 失敗時父元件不關閉這個框。
 *
 * 宣告的類型（D249）：瀏覽器給的類型，沒有時照副檔名推斷（`utils/asset-media-type.ts`）；都推斷不出來時要使用者選，選了才能送出。
 */
const props = defineProps<{
	title: string
	description: string
	submitLabel: string
	/** 上傳時要填名稱；替換時不改名稱。 */
	withName: boolean
	maxBytes: number | undefined
	pending: boolean
}>()
const open = defineModel<boolean>('open', { required: true })
const emit = defineEmits<{ submit: [Readonly<{ file: File; name: string; mediaType: string }>] }>()
const { t } = useI18n()
const format = useWorkbenchFormat()

const formId = `asset-file-${useId()}`
const file = shallowRef<File>()
const name = shallowRef('')
/** 推斷不出類型時使用者選的類型。 */
const chosenType = shallowRef<string>()
watch(open, (value) => {
	if (!value) return
	file.value = undefined
	name.value = ''
	chosenType.value = undefined
})

function pick(event: Event): void {
	const picked = (event.target as HTMLInputElement).files?.[0]
	file.value = picked
	chosenType.value = undefined
	if (picked && props.withName) name.value = picked.name
}

const inferredType = computed(() => file.value ? inferMediaType(file.value) : undefined)
const mediaType = computed(() => inferredType.value ?? chosenType.value)
const typeItems = DECLARABLE_MEDIA_TYPES.map(value => ({ label: value, value }))

const problem = computed(() => {
	const picked = file.value
	if (!picked) return undefined
	if (picked.size === 0) return t('changeSet.assets.emptyFile')
	if (props.maxBytes !== undefined && picked.size > props.maxBytes) {
		// 四捨五入之後看起來一樣大（例如都是 2 MB）時改用位元組數，不然看不出差在哪裡。
		const [size, max] = [format.bytes(picked.size), format.bytes(props.maxBytes)]
		return size !== max ? t('changeSet.assets.tooLarge', { size, max }) : t('changeSet.assets.tooLarge', { size: `${format.number(picked.size)} B`, max: `${format.number(props.maxBytes)} B` })
	}
	return undefined
})
const ready = computed(() => Boolean(file.value) && !problem.value && Boolean(mediaType.value) && (!props.withName || name.value.trim() !== '') && !props.pending)

function submit(): void {
	if (!ready.value || !file.value || !mediaType.value) return
	emit('submit', { file: file.value, name: name.value.trim(), mediaType: mediaType.value })
}
</script>

<template>
  <UModal
    v-model:open="open"
    :title="title"
    :description="description"
  >
    <template #body>
      <form
        :id="formId"
        class="space-y-4"
        data-asset-file-form
        @submit.prevent="submit"
      >
        <UFormField
          :label="t('changeSet.assets.file')"
          name="file"
          required
          :error="problem"
        >
          <input
            type="file"
            class="block min-h-(--wb-target) w-full cursor-pointer rounded-md border border-default text-sm file:me-3 file:min-h-(--wb-target) file:cursor-pointer file:border-0 file:bg-elevated file:px-3 file:text-sm file:text-highlighted"
            data-asset-file-input
            @change="pick"
          >
          <p
            v-if="inferredType"
            class="mt-1 text-xs text-muted"
            data-asset-type-detected
          >
            {{ t('changeSet.assets.typeDetected') }} <code
              class="font-mono"
              translate="no"
            >{{ inferredType }}</code>
          </p>
        </UFormField>
        <UFormField
          v-if="file && !inferredType"
          :label="t('changeSet.assets.type')"
          :description="t('changeSet.assets.typeHelp')"
          name="mediaType"
          required
        >
          <USelect
            v-model="chosenType"
            :items="typeItems"
            class="w-full font-mono"
            data-asset-type-select
          />
        </UFormField>
        <UFormField
          v-if="withName"
          :label="t('changeSet.assets.name')"
          name="name"
          required
        >
          <UInput
            v-model="name"
            class="w-full"
            autocomplete="off"
            spellcheck="false"
            data-asset-name-input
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
          @click="open = false"
        />
        <UButton
          type="submit"
          :form="formId"
          :label="submitLabel"
          :loading="pending"
          :disabled="!ready"
          data-asset-file-submit
        />
      </div>
    </template>
  </UModal>
</template>
