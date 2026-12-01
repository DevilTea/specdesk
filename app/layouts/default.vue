<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from '#imports'
import { useMediaQuery, WORKBENCH_BREAKPOINTS } from '../composables/useMediaQuery'
import { provideWorkbenchShell } from '../composables/useWorkbenchShell'
import { useConnectivity } from '../composables/useConnectivity'
import WorkbenchNavbar from '../components/workbench/WorkbenchNavbar.vue'
import WorkbenchSidebar from '../components/workbench/WorkbenchSidebar.vue'
import WorkbenchCommandPalette from '../components/workbench/WorkbenchCommandPalette.vue'
import WorkbenchShortcuts from '../components/workbench/WorkbenchShortcuts.vue'

/**
 * The Workbench application shell (brief a): a global 48px navbar, a collapsible and
 * resizable left sidebar carrying the IA, and the page panels. The shell state survives
 * navigation between areas. Kit 建置的提示、預覽 session 和手機底部導覽隨後續階段的程式碼
 * 移出版控（D188）。
 *
 * P0-18：外殼屬於平台，不屬於某一個 Workspace。每一頁自己讀需要的資料（專案清單、專案），這裡不再保存 Workspace 的
 * 狀態；即時更新的事件串流也拿掉了，頁面在動作之後和重新連上伺服器時重新讀取。
 */
const { t } = useI18n()
const shell = provideWorkbenchShell()

// Server unreachable (brief h): one persistent alert under the navbar with Retry.
const connectivity = useConnectivity()
const offline = computed(() => connectivity.state.value !== 'online')
const retrying = ref(false)
async function retryConnection(): Promise<void> {
	retrying.value = true
	try { await connectivity.retry() }
	finally { retrying.value = false }
}

const isDesktop = useMediaQuery(WORKBENCH_BREAKPOINTS.desktop)
const sidebarOpen = ref(false)

// Desktop keeps the user's own collapse choice (persisted). Tablet (768–1279) always shows the
// 56px icon rail; "expand" there opens the full sidebar as a slide-over above the canvas, so the
// canvas never loses width (DESIGN.md device classes). Phones use the ☰ menu.
const COLLAPSED_STORAGE_KEY = 'specdesk.workbench.sidebarCollapsed'
const desktopCollapsed = ref(false)
try { desktopCollapsed.value = globalThis.localStorage?.getItem(COLLAPSED_STORAGE_KEY) === '1' }
catch { /* storage unavailable */ }
const sidebarCollapsed = computed({
	get: () => isDesktop.value ? desktopCollapsed.value : true,
	set: (collapsed: boolean) => {
		if (!isDesktop.value) {
			if (!collapsed) sidebarOpen.value = true
			return
		}
		desktopCollapsed.value = collapsed
		try { globalThis.localStorage?.setItem(COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0') }
		catch { /* storage unavailable */ }
	},
})

shell.onToggleSidebar(() => {
	if (isDesktop.value) sidebarCollapsed.value = !sidebarCollapsed.value
	else sidebarOpen.value = !sidebarOpen.value
})


</script>

<template>
  <UDashboardGroup
    storage="local"
    storage-key="specdesk-shell"
    unit="px"
    class="flex h-dvh flex-col bg-default text-default"
  >
    <a
      href="#main"
      class="sr-only z-50 rounded-md bg-default px-3 py-2 text-sm font-medium text-highlighted shadow-overlay focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
    >
      {{ t('shell.skipToContent') }}
    </a>

    <WorkbenchNavbar />

    <UAlert
      v-if="offline"
      id="specdesk-server-unreachable"
      color="error"
      variant="subtle"
      icon="i-lucide-unplug"
      role="alert"
      :title="t('server.unreachable')"
      :description="connectivity.state.value === 'reconnecting' ? t('server.reconnecting') : t('server.unreachableHint')"
      :actions="[{ label: t('common.retry'), color: 'neutral', variant: 'outline', loading: retrying || connectivity.state.value === 'reconnecting', onClick: () => { void retryConnection() } }]"
      :ui="{ root: 'rounded-none border-b border-default' }"
      data-server-unreachable
    />


    <div class="flex min-h-0 flex-1">
      <UDashboardSidebar
        id="navigation"
        v-model:collapsed="sidebarCollapsed"
        v-model:open="sidebarOpen"
        side="left"
        collapsible
        resizable
        :min-size="220"
        :max-size="360"
        :default-size="264"
        :collapsed-size="56"
        :toggle="false"
        :menu="{ title: t('shell.primaryNav') }"
        :ui="{ root: 'min-h-0 h-auto min-w-14 bg-default md:flex', body: 'gap-0 p-0 overflow-x-hidden overflow-y-auto', footer: 'block p-0', content: 'max-w-72' }"
      >
        <template #default="{ collapsed }">
          <WorkbenchSidebar :collapsed="collapsed" />
        </template>
      </UDashboardSidebar>

      <slot />
    </div>


    <WorkbenchCommandPalette />
    <WorkbenchShortcuts />
  </UDashboardGroup>
</template>
