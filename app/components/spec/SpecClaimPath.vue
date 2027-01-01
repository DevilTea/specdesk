<script setup lang="ts">
import { useI18n } from '#imports'
import type { ClaimPathText } from '../../utils/spec-claims'

/**
 * 主張的走法畫成時間線（17 §9.4〔共識：D563〕）：一開始是什麼、每一步誰做了什麼、哪些值變了；不確定的那一步寫出原因。不成立時直接展開，其他的收起來。
 */
const props = defineProps<{ title: string; path: ClaimPathText; open?: boolean }>()
const { t } = useI18n()
</script>

<template>
  <details
    :open="props.open"
    data-spec-claim-path
  >
    <summary class="cursor-pointer rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
      {{ props.title }}
    </summary>
    <p
      v-if="props.path.given"
      class="mt-1 text-muted"
    >
      <bdi>{{ props.path.given }}</bdi>
    </p>
    <ol class="mt-2 space-y-3 border-s border-default ps-4">
      <li data-spec-claim-start>
        <p class="font-medium">
          {{ t('spec.claims.path.start') }}
          <span
            v-if="props.path.startWatched"
            class="ms-1 text-xs text-muted"
          >{{ t('spec.claims.path.watched') }}</span>
        </p>
        <bdi
          v-for="(line, index) in props.path.start"
          :key="index"
          class="block text-muted"
        >{{ line }}</bdi>
      </li>
      <li
        v-for="(step, index) in props.path.steps"
        :key="index"
        data-spec-claim-step
      >
        <p class="font-medium">
          <bdi>{{ step.title }}</bdi>
          <span
            v-if="step.watched"
            class="ms-1 text-xs text-muted"
          >{{ t('spec.claims.path.watched') }}</span>
        </p>
        <bdi
          v-for="(line, at) in step.details"
          :key="at"
          class="block text-muted"
        >{{ line }}</bdi>
        <p
          v-if="step.doubts.length"
          class="text-warning"
          data-spec-claim-doubt
        >
          {{ t('spec.claims.path.unsure') }}
          <bdi
            v-for="(line, at) in step.doubts"
            :key="at"
            class="block"
          >{{ line }}</bdi>
        </p>
      </li>
      <li
        class="font-medium"
        data-spec-claim-end
      >
        {{ props.path.end }}
      </li>
    </ol>
  </details>
</template>
