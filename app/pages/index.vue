<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import WorkbenchPage from '../components/workbench/WorkbenchPage.vue'
import WorkspaceFirstRun from '../components/workbench/WorkspaceFirstRun.vue'
import { useAccess } from '../composables/useAccess'

/**
 * Overview (brief f). View 清單、readiness、Checks、Activity 和交接匯出隨後續階段的程式碼移出版控
 * （D188），這裡只留標題和連接 Agent 的首次使用說明。
 *
 * P0-05：用平台帳號登入、但帳號還沒連結到這個 Workspace 名冊成員的人，看到怎麼請名冊管理者連結。
 */
const { t } = useI18n()
const access = useAccess()
const notMember = computed(() => access.account.value && !access.member.value ? access.account.value : undefined)
const linkCommand = computed(() => `specdesk project member add <project> ${notMember.value?.username ?? '<username>'}`)
</script>

<template>
  <WorkbenchPage
    id="overview"
    :title="t('overview.title')"
  >
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-6xl px-4 pt-6 pb-2 sm:px-6">
        <h1 class="text-headline font-semibold text-highlighted">
          {{ t('overview.title') }}
        </h1>
      </div>
      <div
        v-if="notMember"
        class="mx-auto w-full max-w-6xl px-4 pt-4 sm:px-6"
      >
        <UAlert
          color="info"
          variant="subtle"
          icon="i-lucide-user-round-x"
          :title="t('overview.notMember.title')"
          data-not-member
        >
          <template #description>
            <i18n-t
              keypath="overview.notMember.description"
              tag="p"
            >
              <template #username>
                <span
                  class="font-mono"
                  translate="no"
                >{{ notMember.username }}</span>
              </template>
              <template #command>
                <code class="font-mono">{{ linkCommand }}</code>
              </template>
            </i18n-t>
          </template>
        </UAlert>
      </div>
      <WorkspaceFirstRun v-else />
    </div>
  </WorkbenchPage>
</template>
