<script setup lang="ts">
import { computed, onMounted, shallowRef } from 'vue'
import { navigateTo, useI18n, useRoute } from '#imports'
import type { ChangeSetView, RemoteBackup } from '../../../../../src/server/projects/change-sets'
import WbLoadError from '../../../../components/workbench/WbLoadError.vue'
import WbConfirmDialog from '../../../../components/workbench/WbConfirmDialog.vue'
import { useProject } from '../../../../composables/useProject'
import { useResource } from '../../../../composables/useResource'
import { useAction } from '../../../../composables/useAction'
import { useWorkbenchFeedback } from '../../../../composables/useWorkbenchFeedback'

/**
 * 遠端的變更集備份（P0-18；23 §3 第 7 點，D87、D184、D209、D210，23 §5.1）。誰能列出和還原：和開變更集相同，有任何一個分類「撰寫」
 * 權限的人（23 §3）；合併變更集的備份另外要 `branch.merge`（23 §5.1），還原時伺服器先從遠端更新、重新找出外部 commit。
 * 只有 `branch.merge`、沒有撰寫權限的人，伺服器只列出合併變更集的備份和還沒讀的備份（23 §5.1〔推得：D83〕），頁面說明這一點。
 * 還沒讀的（`skipped`，超過一次列出的上限）不知道是哪一種：確認框照實說，並說明缺哪一種權限時會被拒絕（伺服器照種類檢查）。
 *
 * - 狀態：可以還原、這個專案已經有這個變更集（開啟中或已經關閉）、trailer 不完整、超過一次列出的上限（還原時才讀）。
 * - 還原成草稿、沒有任何核准（D184），先確認。還原之後打開新的變更集。
 * - \`?changeSet=<id>\`：從變更集的頁面連過來時，標出那一個。
 *
 * 標題、分支和名字是資料，插值顯示（\`<bdi>\`；放進字串時用 Unicode 的隔離字元包起來）。
 */
const { t } = useI18n()
const route = useRoute()
const context = useProject()
const feedback = useWorkbenchFeedback()

const backups = useResource(async () => (await $fetch<{ backups: RemoteBackup[] }>(context.api('/change-sets/backups'), { cache: 'no-store' })).backups, t('backups.loadError'))
onMounted(() => { void backups.refresh() })

const highlighted = computed(() => typeof route.query.changeSet === 'string' ? route.query.changeSet : undefined)
const canRestore = computed(() => !context.refusal('changeset.manage'))
const canMergeBranches = computed(() => context.can('branch.merge'))
const mergeOnly = computed(() => canMergeBranches.value && !(context.membership.value?.permissions ?? []).some(key => key.endsWith('.write')))
const isolate = (text: string) => `⁨${text}⁩`
const restorable = (backup: RemoteBackup) => backup.status === 'restorable' || backup.status === 'skipped'

const restoring = shallowRef<RemoteBackup>()
const restoreOpen = computed({ get: () => restoring.value !== undefined, set: (open) => { if (!open) restoring.value = undefined } })
const restoration = useAction()
async function restore(): Promise<void> {
	const backup = restoring.value
	if (!backup) return
	const done = await restoration.run(() => $fetch<{ changeSet: ChangeSetView }>(context.api(`/change-sets/backups/${encodeURIComponent(backup.id)}/restore`), { method: 'POST' }), t('backups.restore.failed'))
	restoring.value = undefined
	if (done) {
		feedback.success(t('backups.restore.done'))
		await navigateTo(`/projects/${encodeURIComponent(context.slug.value)}/change-sets/${encodeURIComponent(done.changeSet.id)}`)
		return
	}
	// 失敗時重新讀：備份的狀態可能已經變了（例如別人剛還原）。
	await backups.refresh()
}
</script>

<template>
  <section
    class="space-y-4"
    aria-labelledby="backups-heading"
  >
    <div class="space-y-1">
      <h2
        id="backups-heading"
        class="text-title font-semibold text-highlighted"
      >
        {{ t('backups.title') }}
      </h2>
      <p class="text-sm text-muted">
        {{ t('backups.subtitle') }}
      </p>
      <p
        v-if="mergeOnly"
        class="text-sm text-muted"
        data-backups-merge-only
      >
        {{ t('backups.mergeOnly') }}
      </p>
    </div>

    <WbLoadError
      v-if="backups.error.value"
      :title="t('backups.loadError')"
      :error="backups.error.value"
      @retry="backups.refresh()"
    />

    <p
      v-if="backups.data.value && backups.data.value.length === 0"
      class="rounded-lg border border-default p-6 text-sm text-muted"
      data-backups-empty
    >
      {{ mergeOnly ? t('backups.emptyMergeOnly') : t('backups.empty') }}
    </p>
    <ul
      v-else-if="backups.data.value"
      class="divide-y divide-default rounded-lg border border-default"
      :aria-label="t('backups.title')"
      data-backups-list
    >
      <li
        v-for="backup in backups.data.value"
        :key="backup.id"
        class="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-sm"
        :class="highlighted === backup.id ? 'bg-primary/10' : ''"
        :data-backup="backup.id"
        :aria-current="highlighted === backup.id ? 'true' : undefined"
      >
        <span class="min-w-0 flex-1 space-y-0.5">
          <span class="block truncate font-medium text-highlighted">
            <bdi>{{ backup.title ?? t('backups.untitled') }}</bdi>
          </span>
          <span class="block text-xs text-muted">
            <template v-if="backup.targetBranch">{{ t('backups.target') }} <bdi class="font-mono">{{ backup.targetBranch }}</bdi></template>
            <template v-if="backup.createdBy"> · <bdi>{{ backup.createdBy.displayName }}</bdi></template>
            <template v-if="backup.conflicts.length"> · {{ t('backups.conflicts', { n: backup.conflicts.length }, backup.conflicts.length) }}</template>
          </span>
          <span
            v-if="backup.status === 'skipped'"
            class="block text-xs text-muted"
            data-backup-unknown-kind
          >
            {{ t('backups.unknownKind') }}
          </span>
          <span
            v-if="backup.source"
            class="block text-xs text-muted"
            data-backup-source
          >
            {{ t('backups.mergeChangeSet') }} <bdi class="font-mono">{{ backup.source.branch }}</bdi>
            <template v-if="!canMergeBranches"> · {{ t('backups.needsBranchMerge') }}</template>
          </span>
        </span>
        <UBadge
          color="neutral"
          variant="subtle"
          :label="t(`backups.status.${backup.status}`)"
          :data-backup-status="backup.status"
        />
        <UButton
          v-if="restorable(backup)"
          size="sm"
          color="neutral"
          variant="outline"
          icon="i-lucide-archive-restore"
          :label="t('backups.restore.button')"
          :disabled="!canRestore || (backup.source !== null && !canMergeBranches) || restoration.pending.value"
          data-backup-restore
          @click="restoring = backup"
        />
      </li>
    </ul>

    <WbConfirmDialog
      v-model:open="restoreOpen"
      :title="t('backups.restore.confirmTitle', { title: isolate(restoring?.title ?? t('backups.untitled')) })"
      :description="restoring?.status === 'skipped' ? t('backups.restore.confirmSkipped') : restoring?.source ? t('backups.restore.confirmMerge', { source: isolate(restoring.source.branch) }) : t('backups.restore.confirmDescription')"
      :confirm-label="t('backups.restore.submit')"
      :pending="restoration.pending.value"
      @confirm="restore"
    >
      <p
        v-if="restoring?.status === 'skipped' && (!canMergeBranches || mergeOnly)"
        class="text-sm text-warning"
        data-backup-restore-unknown-kind
      >
        {{ canMergeBranches ? t('backups.restore.skippedNeedsWrite') : t('backups.restore.skippedNeedsBranchMerge') }}
      </p>
    </WbConfirmDialog>
  </section>
</template>
