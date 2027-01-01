<script setup lang="ts" generic="T extends string">
import { computed, useId } from 'vue'

/**
 * 一組選項（P0-18）：每個選項是一整列的按鈕（`aria-pressed` 表示選了沒有），標籤和說明都在按鈕裡。整列都是點擊目標，
 * 桌面至少 24px、觸控至少 44px 高（Rule 01a116f0-9461-77fe-8ce2-ee89ba0d4ef0；Nuxt UI 的單選鈕和勾選框只有 16px）。
 * `multiple` 時可以選多個（v-model 是陣列），否則只選一個（v-model 是值）。
 */
const props = defineProps<{
	legend: string
	description?: string
	items: readonly Readonly<{ value: T; label: string; description?: string }>[]
	multiple?: boolean
	disabled?: boolean
}>()
const model = defineModel<T | T[]>({ required: true })
const describedBy = `wb-choice-${useId()}`

const chosen = computed(() => new Set<string>(Array.isArray(model.value) ? model.value : [model.value]))

function choose(value: T): void {
	if (!props.multiple) {
		model.value = value
		return
	}
	const current = Array.isArray(model.value) ? model.value : []
	model.value = current.includes(value) ? current.filter(item => item !== value) : [...current, value]
}
</script>

<template>
  <fieldset
    class="space-y-2"
    :aria-describedby="description ? describedBy : undefined"
  >
    <legend class="text-sm font-medium text-highlighted">
      {{ legend }}
    </legend>
    <p
      v-if="description"
      :id="describedBy"
      class="text-xs text-muted"
    >
      {{ description }}
    </p>
    <div class="grid gap-2 sm:grid-cols-2">
      <button
        v-for="item in items"
        :key="item.value"
        type="button"
        class="flex min-h-(--wb-target) w-full items-start gap-2 rounded-md border px-3 py-2 text-left text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-60"
        :class="chosen.has(item.value) ? 'border-primary bg-primary/10 text-highlighted' : 'border-default hover:bg-elevated/50'"
        :aria-pressed="chosen.has(item.value)"
        :disabled="disabled"
        :data-choice="item.value"
        @click="choose(item.value)"
      >
        <UIcon
          :name="chosen.has(item.value) ? (multiple ? 'i-lucide-square-check' : 'i-lucide-circle-dot') : (multiple ? 'i-lucide-square' : 'i-lucide-circle')"
          class="mt-0.5 size-4 shrink-0"
          :class="chosen.has(item.value) ? 'text-primary' : 'text-dimmed'"
          aria-hidden="true"
        />
        <span class="min-w-0 wrap-anywhere">
          <span class="block font-medium">{{ item.label }}</span>
          <span
            v-if="item.description"
            class="block text-xs text-muted"
          >{{ item.description }}</span>
        </span>
      </button>
    </div>
  </fieldset>
</template>
