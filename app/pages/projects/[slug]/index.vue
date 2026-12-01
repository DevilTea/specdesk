<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import { useI18n, useRoute } from '#imports'
import type { Membership, ProjectView } from '../../../../src/platform/projects/service'
import WorkbenchPage from '../../../components/workbench/WorkbenchPage.vue'
import WbErrorDescription from '../../../components/workbench/WbErrorDescription.vue'
import ProjectStateBadges from '../../../components/projects/ProjectStateBadges.vue'
import { useResource } from '../../../composables/useResource'

/**
 * 專案頁（P0-18）：`GET /api/projects/:slug` 的專案和我的成員資格。成員看到自己在專案裡的職責數和權限 key（22 §1.1）；
 * 不是成員的平台管理員看得到專案存在，但看不到內容（29 §2）。不存在、已刪除或不是成員的人得到 404，畫面只說找不到，
 * 不分辨是哪一種。這一頁之後放 G0、成員、職責、token 和變更集的入口（P0-18 後續的 PR）。
 */
const { t } = useI18n()
const route = useRoute()
const slug = computed(() => typeof route.params.slug === 'string' ? route.params.slug : '')

type ProjectRead = Readonly<{ project: ProjectView; membership: Membership | null }>

const project = useResource(
	() => $fetch<ProjectRead>(`/api/projects/${encodeURIComponent(slug.value)}`, { cache: 'no-store' }),
	t('project.loadError'),
)
const notFound = computed(() => project.error.value?.statusCode === 404)

onMounted(() => { void project.refresh() })
watch(slug, () => { void project.refresh() })
</script>

<template>
  <WorkbenchPage
    id="project"
    :title="project.data.value?.project.name ?? slug"
  >
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-6xl space-y-4 px-4 pt-6 pb-8 sm:px-6">
        <UAlert
          v-if="notFound"
          color="neutral"
          variant="subtle"
          icon="i-lucide-search-x"
          role="status"
          :title="t('project.notFound.title')"
          :description="t('project.notFound.description')"
          data-project-not-found
        />
        <UAlert
          v-else-if="project.error.value"
          color="error"
          variant="subtle"
          icon="i-lucide-circle-alert"
          role="alert"
          :title="t('project.loadError')"
          :actions="[{ label: t('common.retry'), color: 'neutral', variant: 'outline', onClick: () => { void project.refresh() } }]"
        >
          <template #description>
            <WbErrorDescription
              :headline="project.error.value.message"
              :diagnostics="project.error.value.diagnostics"
              :status-code="project.error.value.statusCode"
            />
          </template>
        </UAlert>

        <template v-if="project.data.value && !project.error.value">
          <div class="space-y-2">
            <h1 class="text-headline font-semibold text-highlighted">
              <bdi>{{ project.data.value.project.name }}</bdi>
            </h1>
            <ProjectStateBadges :project="project.data.value.project" />
          </div>

          <UAlert
            v-if="!project.data.value.membership"
            color="info"
            variant="subtle"
            icon="i-lucide-user-round-x"
            :title="t('project.notMember.title')"
            :description="t('project.notMember.description')"
            data-project-not-member
          />

          <section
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
                {{ project.data.value.project.slug }}
              </dd>
              <template v-if="project.data.value.membership">
                <dt class="text-muted">
                  {{ t('project.roles') }}
                </dt>
                <dd class="text-default">
                  {{ t('project.roleCount', { n: project.data.value.membership.roleIds.length }, project.data.value.membership.roleIds.length) }}
                </dd>
                <dt class="text-muted">
                  {{ t('project.permissions') }}
                </dt>
                <dd data-project-permissions>
                  <ul
                    v-if="project.data.value.membership.permissions.length > 0"
                    class="flex flex-wrap gap-1.5"
                  >
                    <li
                      v-for="key in project.data.value.membership.permissions"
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
              </template>
            </dl>
          </section>
        </template>
      </div>
    </div>
  </WorkbenchPage>
</template>
