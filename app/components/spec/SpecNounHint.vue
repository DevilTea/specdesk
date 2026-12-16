<script setup lang="ts">
import { computed, onBeforeUnmount, shallowRef } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { NounHint } from '../../../src/platform/semantic/reading-text'
import { nounTypeLayout, scalarTypeText } from '../../utils/spec-structured'

/**
 * 文字裡一個名詞的引用（11 §6〔共識：D435 (6)〕）：滑鼠滑過或點一下，顯示名詞的定義和型別，和連到名詞頁的連結。觸控裝置沒有滑過，點一下打開、
 * 點外面關掉。內容只用插值顯示（`<bdi>`）。
 */
const props = defineProps<{
	/** 名詞的 ID。 */
	noun: string
	/** 文字裡顯示的字（名詞的 title）。 */
	text: string
	hint: NounHint
	linkTo: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()

const open = shallowRef(false)
let closing: ReturnType<typeof setTimeout> | undefined
const stay = () => {
	if (closing !== undefined) clearTimeout(closing)
	closing = undefined
}
/** 滑鼠滑進名詞或卡片時打開；滑出後稍等一下再關，讓滑鼠能移到卡片上。觸控和筆不走這裡（點一下打開）。 */
const enter = (event: PointerEvent) => {
	if (event.pointerType !== 'mouse') return
	stay()
	open.value = true
}
const leave = (event: PointerEvent) => {
	if (event.pointerType !== 'mouse') return
	stay()
	closing = setTimeout(() => { open.value = false }, 200)
}
onBeforeUnmount(stay)

const layout = computed(() => nounTypeLayout(props.hint.type))
const typeText = computed(() => scalarTypeText(props.hint.type) || layout.value?.kind || '')
const values = computed(() => (layout.value?.values ?? []).map(value => value.title ?? value.value).filter(Boolean))
</script>

<template>
  <UPopover
    v-model:open="open"
    :content="{ side: 'top', align: 'start', sideOffset: 4 }"
  >
    <button
      type="button"
      class="inline cursor-help rounded-sm text-start underline decoration-dotted decoration-1 underline-offset-4 hover:decoration-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      :data-spec-noun-hint="props.noun"
      @pointerenter="enter"
      @pointerleave="leave"
    >
      <bdi>{{ props.text }}</bdi>
    </button>
    <template #content>
      <div
        class="max-w-xs space-y-2 p-3 text-sm"
        data-spec-noun-hint-card
        @pointerenter="enter"
        @pointerleave="leave"
      >
        <p class="font-medium text-highlighted">
          <bdi>{{ props.hint.title }}</bdi>
          <code
            v-if="props.hint.key"
            class="ms-2 font-mono text-xs text-muted"
            translate="no"
          >{{ props.hint.key }}</code>
        </p>
        <p
          v-if="props.hint.definition"
          class="whitespace-pre-line text-default"
          data-spec-noun-hint-definition
        >
          <bdi>{{ props.hint.definition }}</bdi>
        </p>
        <p
          v-if="typeText"
          class="text-muted"
          data-spec-noun-hint-type
        >
          {{ t('spec.reading.noun.type') }}
          <code
            class="font-mono"
            translate="no"
          >{{ typeText }}</code>
        </p>
        <p
          v-if="values.length"
          class="text-muted"
          data-spec-noun-hint-values
        >
          {{ t('spec.reading.noun.values', { values: values.join(t('common.listSeparator')) }) }}
        </p>
        <ULink
          :to="props.linkTo(props.noun)"
          class="inline-block text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          :data-spec-node-link="props.noun"
        >
          {{ t('spec.reading.noun.open') }}
        </ULink>
      </div>
    </template>
  </UPopover>
</template>
