<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import { useI18n } from '#imports'
import type { NounHint, ReadingSegment } from '../../../src/platform/semantic/reading-text'
import SpecNounHint from './SpecNounHint.vue'

/**
 * 分段的文字（11 §6〔共識：D435 (6)〕）：statement、定義和步驟。名詞的引用滑過或點一下顯示定義和型別（{@link SpecNounHint}）；步驟裡值的佔位
 * 有填值時顯示值（boolean 寫成是、否），沒有時顯示欄名的小標籤。其餘照原樣，只用插值（`<bdi>`）。
 */
const props = defineProps<{
	segments: readonly ReadingSegment[]
	hints?: Readonly<Record<string, NounHint>>
	linkTo: (id: string) => RouteLocationRaw
}>()
const { t } = useI18n()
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
        :text="segment.text"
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
      >{{ segment.flag === undefined ? segment.text : t(segment.flag ? 'spec.reading.yes' : 'spec.reading.no') }}</span>
      <template v-else>{{ segment.text }}</template>
    </template>
  </bdi>
</template>
