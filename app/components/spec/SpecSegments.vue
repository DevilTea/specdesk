<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import { computed } from 'vue'
import { useI18n } from '#imports'
import type { NounHint, ReadingSegment } from '../../../src/platform/semantic/reading-text'
import { foldCopula, tightenReplaced } from '../../utils/spec-view'
import SpecNounHint from './SpecNounHint.vue'

/**
 * 分段的文字（11 §6〔共識：D435 (6)〕）：statement、定義和步驟。名詞的引用滑過或點一下顯示定義和型別（{@link SpecNounHint}）；步驟裡值的佔位
 * 有填值時顯示值（boolean 寫成是、否，沒有值寫成沒有值，D498 (1)），沒有給的佔位顯示欄名的小標籤。其餘照原樣，只用插值（`<bdi>`）。
 */
const props = defineProps<{
	segments: readonly ReadingSegment[]
	hints?: Readonly<Record<string, NounHint>>
	linkTo: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()
/**
 * 每段實際顯示的字：boolean 的值換成是、否，前面的「是」照 {@link foldCopula} 換成冒號（「滿足：否」，不寫成「滿足是否」），旁邊為
 * true／false 留的空格照 {@link tightenReplaced} 拿掉。
 */
const shown = computed(() => {
	const flags = props.segments.map(segment => segment.value !== undefined && segment.text !== '' && segment.flag !== undefined)
	const texts = props.segments.map((segment, index) => !flags[index] ? segment.text : segment.flag === null ? t('spec.table.none') : t(segment.flag ? 'spec.reading.yes' : 'spec.reading.no'))
	const locked = props.segments.map(segment => segment.noun !== undefined || segment.value !== undefined)
	return tightenReplaced(foldCopula(texts, flags, locked), flags, locked)
})
</script>

<template>
  <bdi>
    <template
      v-for="(segment, index) in props.segments"
      :key="index"
    >
      <SpecNounHint
        v-if="segment.noun !== undefined && props.hints?.[segment.noun]"
        :noun="segment.noun"
        :text="shown[index]!"
        :hint="props.hints[segment.noun]!"
        :link-to="props.linkTo"
      />
      <span
        v-else-if="segment.value !== undefined && segment.text === ''"
        class="mx-0.5 inline-flex items-center rounded-sm bg-elevated px-1 font-mono text-xs text-muted"
        :title="t('spec.reading.valueOf', { column: segment.value })"
        data-spec-step-value
      ><span class="sr-only">{{ t('spec.reading.valueOf', { column: segment.value }) }}</span><span aria-hidden="true">{{ segment.value }}</span></span>
      <span
        v-else-if="segment.value !== undefined"
        class="font-medium text-highlighted"
        :title="t('spec.reading.valueOf', { column: segment.value })"
        data-spec-step-filled
      >{{ shown[index] }}</span>
      <template v-else>{{ shown[index] }}</template>
    </template>
  </bdi>
</template>
