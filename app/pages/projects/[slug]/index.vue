<script setup lang="ts">
import { computed } from 'vue'
import { navigateTo, useI18n } from '#imports'
import type { ChangeSetView } from '../../../../src/server/projects/change-sets'
import { useProject } from '../../../composables/useProject'
import { useAction } from '../../../composables/useAction'
import { useWorkbenchFeedback } from '../../../composables/useWorkbenchFeedback'

/**
 * 專案的總覽（P0-18）：我在專案裡的職責數和權限 key（22 §1.1）。專案和成員資格由外殼（`pages/projects/[slug].vue`）讀好。
 *
 * 未初始化的專案（29 §8、D181）：有「Workspace 配置：撰寫」（`config.write`）的成員可以在 Workbench 開初始化變更集（D56：配置
 * 也可以在 Workbench 修改，一樣落在變更集裡、要核准並 merge）：在預設分支上開變更集、寫入初始的 Workspace，再到變更集的頁面
 * 標成可以審查、核准、merge。
 */
const { t } = useI18n()
const context = useProject()
const { project, membership } = context
const feedback = useWorkbenchFeedback()
const roleCount = computed(() => membership.value?.roleIds.length ?? 0)

const uninitialized = computed(() => project.value?.phase === 'uninitialized')
const canInitialize = computed(() => context.can('config.write') && !context.refusal('config.write') && !context.refusal('changeset.manage'))
const initializing = useAction()
async function initialize(): Promise<void> {
	const opened = await initializing.run(() => $fetch<{ changeSet: ChangeSetView }>(context.api('/change-sets'), { method: 'POST', body: { title: t('changeSets.initialize.changeSetTitle') } }), t('changeSets.initialize.failed'))
	if (!opened) return
	const detail = `/projects/${encodeURIComponent(context.slug.value)}/change-sets/${encodeURIComponent(opened.changeSet.id)}`
	const written = await initializing.run(() => $fetch(context.api(`/change-sets/${encodeURIComponent(opened.changeSet.id)}/workspace`), { method: 'POST', body: { change: { op: 'initialize' } } }), t('changeSets.initialize.writeFailed'))
	if (written) feedback.success(t('changeSets.initialize.done'))
	// 寫入失敗時變更集已經開了：一樣打開它，讓人看到並決定重試或放棄。
	await navigateTo(detail)
}
</script>

<template>
  <section
    v-if="project && membership && uninitialized"
    class="space-y-2 rounded-lg border border-default p-4"
    data-project-initialize
  >
    <h2 class="text-sm font-semibold text-highlighted">
      {{ t('changeSets.initialize.heading') }}
    </h2>
    <p class="text-sm text-muted">
      {{ canInitialize ? t('changeSets.initialize.description') : t('changeSets.initialize.needsPermission') }}
    </p>
    <UButton
      v-if="canInitialize"
      icon="i-lucide-folder-plus"
      :label="t('changeSets.initialize.submit')"
      :loading="initializing.pending.value"
      data-project-initialize-submit
      @click="initialize"
    />
  </section>
  <section
    v-if="project && membership"
    class="rounded-lg border border-default p-4"
    :aria-label="t('project.summary')"
  >
    <dl class="grid gap-3 text-sm sm:grid-cols-[10rem_1fr]">
      <dt class="text-muted">
        {{ t('project.slug') }}
      </dt>
      <dd
        class="font-mono text-default"
        translate="no"
      >
        {{ project.slug }}
      </dd>
      <dt class="text-muted">
        {{ t('project.roles') }}
      </dt>
      <dd class="text-default">
        {{ t('project.roleCount', { n: roleCount }, roleCount) }}
      </dd>
      <dt class="text-muted">
        {{ t('project.permissions') }}
      </dt>
      <dd data-project-permissions>
        <ul
          v-if="membership.permissions.length > 0"
          class="flex flex-wrap gap-1.5"
        >
          <li
            v-for="key in membership.permissions"
            :key="key"
            class="rounded-sm bg-elevated px-1.5 py-0.5 font-mono text-xs text-default"
            translate="no"
          >
            {{ key }}
          </li>
        </ul>
        <p
          v-else
          class="text-muted"
        >
          {{ t('project.noPermissions') }}
        </p>
      </dd>
    </dl>
  </section>
</template>
