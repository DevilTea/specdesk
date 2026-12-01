<script setup lang="ts">
import { computed, onMounted, shallowRef } from 'vue'
import { useI18n } from '#imports'
import type { PlatformProjectView } from '../../../src/platform/projects/service'
import WorkbenchPage from '../../components/workbench/WorkbenchPage.vue'
import WbLoadError from '../../components/workbench/WbLoadError.vue'
import WbConfirmDialog from '../../components/workbench/WbConfirmDialog.vue'
import ProjectStateBadges from '../../components/projects/ProjectStateBadges.vue'
import { useAccess } from '../../composables/useAccess'
import { useResource } from '../../composables/useResource'
import { useAction } from '../../composables/useAction'
import { useWorkbenchFeedback } from '../../composables/useWorkbenchFeedback'

/**
 * 平台上全部的專案（P0-18；29 §2、§7，D187）。只有狀態、現在的專案管理和成員數，不含任何規格內容。平台管理員可以：
 *
 * - 指派專案管理（自己或別人，填完整的帳號名稱；「沒有人管理」的專案靠這個補救），記進平台 audit log；
 * - 刪除已經封存的專案（要輸入專案名稱確認，29 §7）；刪除進行中的專案可以再刪一次。
 */
const { t } = useI18n()
const access = useAccess()
const feedback = useWorkbenchFeedback()

const projects = useResource(async () => (await $fetch<{ projects: PlatformProjectView[] }>('/api/platform/projects', { cache: 'no-store' })).projects, t('adminProjects.loadError'))
onMounted(() => { void projects.refresh() })

const apiOf = (project: PlatformProjectView, rest: string) => `/api/platform/projects/${encodeURIComponent(project.slug)}${rest}`

// ---- 指派專案管理 ----
const assigning = shallowRef<PlatformProjectView>()
const assignUsername = shallowRef('')
const assignOpen = computed({ get: () => assigning.value !== undefined, set: (open) => { if (!open) assigning.value = undefined } })
const assignment = useAction()
function openAssign(project: PlatformProjectView): void {
	assignUsername.value = access.account.value?.username ?? ''
	assigning.value = project
}
async function assign(): Promise<void> {
	const project = assigning.value
	const account = assignUsername.value.trim()
	if (!project || !account) return
	const done = await assignment.run(() => $fetch(apiOf(project, '/admins'), { method: 'POST', body: { account } }), t('adminProjects.assign.failed'))
	if (!done) return
	assigning.value = undefined
	feedback.success(t('adminProjects.assign.done', { name: account, project: project.name }))
	await projects.refresh()
}

// ---- 刪除 ----
const deleting = shallowRef<PlatformProjectView>()
const deleteOpen = computed({ get: () => deleting.value !== undefined, set: (open) => { if (!open) deleting.value = undefined } })
const removal = useAction()
async function remove(): Promise<void> {
	const project = deleting.value
	if (!project) return
	const done = await removal.run(() => $fetch(apiOf(project, '/delete'), { method: 'POST', body: { confirmName: project.name } }), t('adminProjects.delete.failed'))
	if (!done) return
	deleting.value = undefined
	feedback.success(t('adminProjects.delete.done', { name: project.name }))
	await projects.refresh()
}
</script>

<template>
  <WorkbenchPage
    id="admin-projects"
    :title="t('adminProjects.title')"
  >
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-6xl space-y-4 px-4 pt-6 pb-8 sm:px-6">
        <div class="flex flex-wrap items-end justify-between gap-3">
          <div class="space-y-1">
            <h1 class="text-headline font-semibold text-highlighted">
              {{ t('adminProjects.title') }}
            </h1>
            <p class="text-sm text-muted">
              {{ t('adminProjects.subtitle') }}
            </p>
          </div>
          <UButton
            icon="i-lucide-plus"
            :label="t('projects.create')"
            to="/new-project"
          />
        </div>

        <WbLoadError
          v-if="projects.error.value"
          :title="t('adminProjects.loadError')"
          :error="projects.error.value"
          @retry="projects.refresh()"
        />

        <p
          v-if="projects.data.value && projects.data.value.length === 0"
          class="rounded-lg border border-default p-6 text-sm text-muted"
        >
          {{ t('adminProjects.empty') }}
        </p>
        <ul
          v-else-if="projects.data.value"
          class="divide-y divide-default rounded-lg border border-default"
          :aria-label="t('adminProjects.title')"
          data-admin-projects-list
        >
          <li
            v-for="project in projects.data.value"
            :key="project.id"
            class="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
            :data-admin-project="project.slug"
          >
            <span class="min-w-0 flex-1 space-y-0.5">
              <ULink
                :to="`/projects/${encodeURIComponent(project.slug)}`"
                class="flex min-h-(--wb-target) items-center truncate text-sm font-medium text-highlighted hover:underline"
              >
                <bdi>{{ project.name }}</bdi>
              </ULink>
              <span
                class="block truncate font-mono text-xs text-muted"
                translate="no"
              >{{ project.slug }}</span>
              <span class="block text-xs text-muted">
                {{ t('adminProjects.memberCount', { n: project.memberCount }, project.memberCount) }}
                ·
                <template v-if="project.admins.length">
                  {{ t('adminProjects.admins') }}
                  <bdi
                    v-for="(admin, index) in project.admins"
                    :key="admin.accountId"
                  >{{ index ? t('common.listSeparator') : '' }}{{ admin.displayName }}</bdi>
                </template>
                <template v-else>{{ t('adminProjects.noAdmins') }}</template>
              </span>
            </span>
            <ProjectStateBadges :project="project" />
            <span class="flex gap-1">
              <UButton
                v-if="!project.deleting"
                size="sm"
                color="neutral"
                variant="ghost"
                icon="i-lucide-user-cog"
                :label="t('adminProjects.assign.open')"
                data-admin-project-assign
                @click="openAssign(project)"
              />
              <UButton
                v-if="project.archived || project.deleting"
                size="sm"
                color="error"
                variant="ghost"
                icon="i-lucide-trash-2"
                :label="t('adminProjects.delete.open')"
                data-admin-project-delete
                @click="deleting = project"
              />
            </span>
          </li>
        </ul>
      </div>
    </div>

    <UModal
      v-model:open="assignOpen"
      :title="t('adminProjects.assign.title', { project: assigning?.name ?? '' })"
      :description="t('adminProjects.assign.description')"
    >
      <template #body>
        <form
          id="admin-assign-form"
          @submit.prevent="assign"
        >
          <UFormField
            :label="t('adminProjects.assign.username')"
            name="username"
            required
          >
            <UInput
              v-model="assignUsername"
              class="w-full"
              autocomplete="off"
              autocapitalize="none"
              spellcheck="false"
            />
          </UFormField>
        </form>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton
            color="neutral"
            variant="outline"
            :label="t('common.cancel')"
            @click="assignOpen = false"
          />
          <UButton
            type="submit"
            form="admin-assign-form"
            :label="t('adminProjects.assign.submit')"
            :loading="assignment.pending.value"
            :disabled="!assignUsername.trim()"
          />
        </div>
      </template>
    </UModal>

    <WbConfirmDialog
      v-model:open="deleteOpen"
      :title="t('adminProjects.delete.title', { name: deleting?.name ?? '' })"
      :description="t('adminProjects.delete.description')"
      :confirm-label="t('adminProjects.delete.submit')"
      :confirm-text="deleting?.name"
      :confirm-text-label="t('adminProjects.delete.typeName', { name: deleting?.name ?? '' })"
      danger
      :pending="removal.pending.value"
      @confirm="remove"
    />
  </WorkbenchPage>
</template>
