<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { useI18n } from '#imports'
import type { ProjectView } from '../../../../src/platform/projects/service'
import WbConfirmDialog from '../../../components/workbench/WbConfirmDialog.vue'
import { useProject } from '../../../composables/useProject'
import { useAction } from '../../../composables/useAction'
import { useWorkbenchFeedback } from '../../../composables/useWorkbenchFeedback'

/**
 * 專案設定（P0-18）：封存和解除封存（29 §7、D185、D197）。只有專案管理者看得到這一頁（平台管理員也可以封存，但要先成為
 * 成員才看得到專案）。封存會停止接受新的 merge、等 merge 佇列清空、歸檔已經定案的留言串，再設成唯讀並停止定期 fetch；
 * 歸檔失敗時封存照常完成，這裡列出還沒歸檔的留言串。刪除專案只能由平台管理員在平台管理頁進行。
 */
const { t } = useI18n()
const context = useProject()
const feedback = useWorkbenchFeedback()

type ArchiveOutcome = Readonly<{ project: ProjectView; unarchivedThreads: readonly string[]; archiveMergeError: string | null }>

const archived = computed(() => context.project.value?.archived === true)
const archiveOpen = shallowRef(false)
const archiving = useAction()
const leftover = shallowRef<ArchiveOutcome>()

async function archive(): Promise<void> {
	const done = await archiving.run(() => $fetch<ArchiveOutcome>(context.api('/archive'), { method: 'POST' }), t('projectSettings.archive.failed'))
	if (!done) return
	archiveOpen.value = false
	leftover.value = done.unarchivedThreads.length ? done : undefined
	feedback.success(t('projectSettings.archive.done'))
	await context.refresh()
}

const unarchiving = useAction()
async function unarchive(): Promise<void> {
	const done = await unarchiving.run(() => $fetch(context.api('/unarchive'), { method: 'POST' }), t('projectSettings.unarchive.failed'))
	if (!done) return
	leftover.value = undefined
	feedback.success(t('projectSettings.unarchive.done'))
	await context.refresh()
}
</script>

<template>
  <section
    class="space-y-4"
    aria-labelledby="project-settings-heading"
  >
    <h2
      id="project-settings-heading"
      class="text-title font-semibold text-highlighted"
    >
      {{ t('projectSettings.title') }}
    </h2>

    <UAlert
      v-if="!context.isProjectAdmin.value"
      color="neutral"
      variant="subtle"
      icon="i-lucide-lock"
      :description="t('projectSettings.adminOnly')"
    />

    <div
      v-else
      class="space-y-3 rounded-lg border border-default p-4"
      data-project-archive
    >
      <h3 class="text-sm font-semibold text-highlighted">
        {{ archived ? t('projectSettings.unarchive.title') : t('projectSettings.archive.title') }}
      </h3>
      <p class="text-sm text-muted">
        {{ archived ? t('projectSettings.unarchive.description') : t('projectSettings.archive.description') }}
      </p>
      <UAlert
        v-if="leftover"
        color="warning"
        variant="subtle"
        icon="i-lucide-message-square-warning"
        :title="t('projectSettings.archive.unarchivedThreads', { n: leftover.unarchivedThreads.length }, leftover.unarchivedThreads.length)"
        data-project-unarchived-threads
      >
        <template #description>
          <ul class="font-mono text-xs">
            <li
              v-for="thread in leftover.unarchivedThreads"
              :key="thread"
              translate="no"
            >
              {{ thread }}
            </li>
          </ul>
        </template>
      </UAlert>
      <UButton
        v-if="archived"
        color="neutral"
        variant="outline"
        icon="i-lucide-archive-restore"
        :label="t('projectSettings.unarchive.submit')"
        :loading="unarchiving.pending.value"
        data-project-unarchive
        @click="unarchive"
      />
      <UButton
        v-else
        color="warning"
        variant="outline"
        icon="i-lucide-archive"
        :label="t('projectSettings.archive.open')"
        data-project-archive-open
        @click="archiveOpen = true"
      />
    </div>

    <WbConfirmDialog
      v-model:open="archiveOpen"
      :title="t('projectSettings.archive.confirmTitle', { name: context.project.value?.name ?? '' })"
      :description="t('projectSettings.archive.confirmDescription')"
      :confirm-label="t('projectSettings.archive.submit')"
      danger
      :pending="archiving.pending.value"
      @confirm="archive"
    />
  </section>
</template>
