<script setup lang="ts">
import { onMounted } from 'vue'
import { useI18n } from '#imports'
import type { ProjectView } from '../../src/platform/projects/service'
import WorkbenchPage from '../components/workbench/WorkbenchPage.vue'
import WbErrorDescription from '../components/workbench/WbErrorDescription.vue'
import ProjectStateBadges from '../components/projects/ProjectStateBadges.vue'
import { useResource } from '../composables/useResource'
import { useAccess } from '../composables/useAccess'

/**
 * 我的專案（P0-18；29 §1、§2）：登入的帳號是成員的專案（`GET /api/projects`）。平台管理員不會自動看到專案內容
 * （29 §2），所以這裡只列自己是成員的專案；全部專案的清單在平台管理頁。平台設定允許的人看得到「建立專案」（D192）。
 */
const { t } = useI18n()
const access = useAccess()

const projects = useResource(
	async () => (await $fetch<{ projects: ProjectView[] }>('/api/projects', { cache: 'no-store' })).projects,
	t('projects.loadError'),
)

onMounted(() => { void projects.refresh() })
</script>

<template>
  <WorkbenchPage
    id="projects"
    :title="t('projects.title')"
  >
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-6xl space-y-4 px-4 pt-6 pb-8 sm:px-6">
        <div class="flex flex-wrap items-end justify-between gap-3">
          <div class="space-y-1">
            <h1 class="text-headline font-semibold text-highlighted">
              {{ t('projects.title') }}
            </h1>
            <p class="text-sm text-muted">
              {{ t('projects.subtitle') }}
            </p>
          </div>
          <UButton
            v-if="access.session.value?.capabilities.createProjects"
            icon="i-lucide-plus"
            :label="t('projects.create')"
            to="/new-project"
            data-project-create
          />
        </div>

        <UAlert
          v-if="projects.error.value"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          role="alert"
          :title="t('projects.loadError')"
          :actions="[{ label: t('common.retry'), color: 'neutral', variant: 'outline', onClick: () => { void projects.refresh() } }]"
          data-projects-error
        >
          <template #description>
            <WbErrorDescription
              :headline="projects.error.value.message"
              :diagnostics="projects.error.value.diagnostics"
              :status-code="projects.error.value.statusCode"
            />
          </template>
        </UAlert>

        <div
          v-if="projects.data.value && projects.data.value.length === 0"
          class="rounded-lg border border-default p-6"
          data-projects-empty
        >
          <h2 class="text-sm font-semibold text-highlighted">
            {{ t('projects.empty.title') }}
          </h2>
          <p class="mt-1 text-sm text-muted">
            {{ t('projects.empty.description') }}
          </p>
        </div>

        <ul
          v-else-if="projects.data.value"
          class="divide-y divide-default rounded-lg border border-default"
          :aria-label="t('projects.title')"
          data-projects-list
        >
          <li
            v-for="project in projects.data.value"
            :key="project.id"
          >
            <ULink
              :to="`/projects/${encodeURIComponent(project.slug)}`"
              class="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 hover:bg-elevated/50 focus-visible:bg-elevated/50"
              :data-project-link="project.slug"
            >
              <span class="min-w-0 flex-1">
                <span class="block truncate text-sm font-medium text-highlighted">
                  <bdi>{{ project.name }}</bdi>
                </span>
                <span
                  class="block truncate font-mono text-xs text-muted"
                  translate="no"
                >{{ project.slug }}</span>
              </span>
              <ProjectStateBadges :project="project" />
            </ULink>
          </li>
        </ul>
      </div>
    </div>
  </WorkbenchPage>
</template>
