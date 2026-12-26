<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import type { ChangeSetView } from '../../../src/server/projects/change-sets'
import { useWorkbenchFormat } from '../../composables/useWorkbenchFormat'
import { diagnosticLines, diagnosticText } from '../../utils/diagnostic-copy'

/**
 * 「算完後 merge」的狀態（D506、23 §5）：誰按的、還在等、內容換了所以取消，或算完了但沒有 merge 和原因。取消和收起原因是同一個動作，
 * 由頁面送出。
 */
const props = defineProps<{ wait: NonNullable<ChangeSetView['mergeWait']>; branch: string; cancellable: boolean; busy: boolean }>()
const emit = defineEmits<{ cancel: [] }>()
const { t } = useI18n()
const format = useWorkbenchFormat()

const name = computed(() => `⁨${props.wait.by.displayName}⁩`)
const waiting = computed(() => props.wait.state === 'waiting')
const description = computed(() => {
	const values = { name: name.value, branch: props.branch, date: format.dateTime(props.wait.since) }
	if (props.wait.state === 'stopped') return t('changeSet.wait.stopped', values)
	return t(props.wait.state === 'waiting' ? 'changeSet.wait.waiting' : 'changeSet.wait.changed', values)
})
/** 沒有 merge 的原因：按的人現在不能 merge，或伺服器回報的項目。 */
const reasons = computed(() => {
	const stopped = props.wait.stopped
	if (!stopped) return []
	if (stopped.code === 'auth.scope_denied' || stopped.code === 'project.not_found') return [t('changeSet.wait.notAllowed', { name: name.value })]
	const lines = diagnosticLines('', stopped.diagnostics)
	return lines.length > 0 ? lines : [diagnosticText({ code: stopped.code }, t('changeSet.merge.failed'))]
})
</script>

<template>
  <UAlert
    :color="waiting ? 'info' : 'warning'"
    variant="subtle"
    :icon="waiting ? 'i-lucide-hourglass' : 'i-lucide-circle-alert'"
    :title="t(`changeSet.wait.${wait.state}Title`)"
    role="status"
    :data-change-set-merge-wait="wait.state"
  >
    <template #description>
      <p>{{ description }}</p>
      <ul
        v-if="reasons.length"
        class="mt-1 list-disc ps-5"
        data-change-set-merge-wait-reasons
      >
        <li
          v-for="reason in reasons"
          :key="reason"
        >
          {{ reason }}
        </li>
      </ul>
    </template>
    <template
      v-if="cancellable"
      #actions
    >
      <UButton
        color="neutral"
        variant="outline"
        :label="waiting ? t('changeSet.wait.cancel') : t('changeSet.wait.dismiss')"
        :disabled="busy"
        data-change-set-merge-wait-cancel
        @click="emit('cancel')"
      />
    </template>
  </UAlert>
</template>
