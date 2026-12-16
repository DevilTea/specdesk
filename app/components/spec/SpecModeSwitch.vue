<script setup lang="ts">
import { useI18n } from '#imports'
import { useSpecMode, type SpecMode } from '../../composables/useSpecMode'

/**
 * 閱讀模式和作者模式的切換（11 §6〔共識：D435 (2)〕〔推得：D439 (1)〕）：兩個按鈕，按下的那個是現在的模式（`aria-pressed`）。選擇記在瀏覽器，
 * 所有節點共用（`useSpecMode`）。
 */
const { t } = useI18n()
const { mode, setMode } = useSpecMode()
const MODES: readonly SpecMode[] = ['reading', 'author']
const ICONS: Readonly<Record<SpecMode, string>> = { reading: 'i-lucide-glasses', author: 'i-lucide-wrench' }
</script>

<template>
  <div
    class="flex justify-end"
    data-spec-mode-switch
  >
    <div
      role="group"
      :aria-label="t('spec.mode.label')"
      class="inline-flex rounded-md border border-default p-0.5"
    >
      <UButton
        v-for="item in MODES"
        :key="item"
        size="sm"
        :color="mode === item ? 'primary' : 'neutral'"
        :variant="mode === item ? 'soft' : 'ghost'"
        :icon="ICONS[item]"
        :label="t(`spec.mode.${item}`)"
        :aria-pressed="mode === item"
        :data-spec-mode="item"
        @click="setMode(item)"
      />
    </div>
  </div>
</template>
