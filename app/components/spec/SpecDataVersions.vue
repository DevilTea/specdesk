<script setup lang="ts">
import { useI18n } from '#imports'
import type { DataVersions } from '../../../src/platform/semantic/text-patterns'

/** 結果用到的 Unicode 資料的版本（D500；11 §2）：公式、Predicate、性質、規則和例子表共用。 */
const props = defineProps<{ versions: DataVersions }>()
const { t } = useI18n()
</script>

<template>
  <p
    class="text-xs text-muted"
    data-spec-data-versions
  >
    {{ t('spec.dataVersions.unicode', { version: props.versions.unicode }) }}
  </p>
</template>
