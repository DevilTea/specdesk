<script setup lang="ts">
import { useI18n } from '#imports'
import WorkbenchPage from '../components/workbench/WorkbenchPage.vue'
import WorkspaceFirstRun from '../components/workbench/WorkspaceFirstRun.vue'

/**
 * Overview (brief f). View 清單、readiness、Checks、Activity 和交接匯出隨後續階段的程式碼移出版控
 * （D188），這裡只留標題和連接 Agent 的首次使用說明。
 */
const { t } = useI18n()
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
      <WorkspaceFirstRun />
    </div>
  </WorkbenchPage>
</template>
