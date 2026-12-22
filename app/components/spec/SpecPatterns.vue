<script setup lang="ts">
import { useI18n } from '#imports'
import type { PatternView } from '../../../src/platform/semantic/text-patterns'
import { patternText, visibleText } from '../../utils/spec-pattern'

/**
 * 文字的樣式（D497；11 §2）：樣式本身、由結構寫成的一句話，和工具產生的符合、不符合的例子。名詞的型別、公式和 Predicate 的 `matches` 共用。例子是資料，用插值顯示；
 * 空的文字和空白看不出來，空的另外寫明，頭尾有空白的加上引號，看不見的字元寫碼位。
 */
const props = defineProps<{ patterns: readonly PatternView[] }>()
const { t } = useI18n()
const shown = (value: string): string => value === '' ? t('spec.pattern.empty') : value.trim() === value ? visibleText(value) : t('spec.pattern.quoted', { text: visibleText(value) })
</script>

<template>
  <ul class="space-y-2">
    <li
      v-for="(item, index) in props.patterns"
      :key="index"
      class="space-y-0.5 text-sm"
      data-spec-pattern
    >
      <p class="flex flex-wrap items-baseline gap-x-2">
        <code
          v-if="item.field"
          class="font-mono text-muted"
          translate="no"
        >{{ item.field }}</code>
        <code
          class="font-mono break-all"
          translate="no"
          data-spec-pattern-source
        >{{ item.pattern }}</code>
      </p>
      <p data-spec-pattern-text>
        <bdi>{{ patternText(item.part, t) }}</bdi>
      </p>
      <p
        v-for="group in [
          { key: 'matching', label: t('spec.pattern.matching'), values: item.matching },
          { key: 'failing', label: t('spec.pattern.failing'), values: item.failing },
        ].filter(entry => entry.values.length)"
        :key="group.key"
        class="flex flex-wrap items-baseline gap-x-2 text-xs text-muted"
        :data-spec-pattern-examples="group.key"
      >
        <span>{{ group.label }}</span>
        <code
          v-for="value in group.values"
          :key="value"
          class="font-mono break-all"
          translate="no"
        ><bdi>{{ shown(value) }}</bdi></code>
      </p>
    </li>
  </ul>
</template>
