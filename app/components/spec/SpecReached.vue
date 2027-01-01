<script setup lang="ts">
import SpecClaimPath from './SpecClaimPath.vue'
import { computed, useI18n } from '#imports'
import type { OutOfRangeView } from '../../../src/platform/semantic/claim-evidence'
import { reachedText } from '../../utils/spec-claims'

/**
 * 檢查主張時走到的不合規定的值（17 §5.4、§9.2）：哪個操作的哪個結果讓哪個名詞超出，和一步一步怎麼走到。主張、節點的診斷、交接準備度和豁免共用；沒有時什麼都不顯示。
 */
const props = defineProps<{ items?: readonly OutOfRangeView[] | undefined }>()
const { t, te } = useI18n()
const shown = computed(() => reachedText(props.items ?? [], { t: (key, named) => t(key, named ?? {}), has: te }))
</script>

<template>
  <div
    v-if="shown.length"
    class="space-y-1"
    data-spec-reached
  >
    <template
      v-for="(item, index) in shown"
      :key="index"
    >
      <SpecClaimPath
        v-if="item.path"
        :title="item.title"
        :path="item.path"
      />
      <p v-else>
        <bdi>{{ item.title }}</bdi>
      </p>
    </template>
  </div>
</template>
