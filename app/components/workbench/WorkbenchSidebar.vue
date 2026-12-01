<script setup lang="ts">
import { computed } from 'vue'
import { useI18n, useRoute } from '#imports'
import type { NavigationMenuItem } from '@nuxt/ui'
import PlatformMark from './PlatformMark.vue'

/**
 * Sidebar content: the primary navigation (brief a, section 3). P0-18：平台的外殼，主要入口是專案清單；專案裡的頁面在
 * 後續的工作項目加入。Flows、Reviews 和 View 導覽器隨後續階段的程式碼移出版控（D188）。
 */
const props = defineProps<{ collapsed?: boolean }>()

const { t } = useI18n()
const route = useRoute()

const primary = computed<NavigationMenuItem[]>(() => [
	// The collapsed rail hides labels, so the item carries an aria-label.
	{ label: t('nav.projects'), icon: 'i-lucide-folder-kanban', to: '/', active: route.path === '/' || route.path.startsWith('/projects/'), 'aria-label': t('nav.projects') },
])

const NAV_UI = {
	root: 'w-full',
	list: 'gap-0.5',
	label: 'text-xs font-medium text-muted px-2 pt-3',
	link: 'px-2 py-1.5 text-sm before:inset-x-0',
	linkLeadingIcon: 'size-4',
	linkTrailingBadge: 'font-medium',
}
</script>

<template>
  <!-- A named region, not a <nav>: the menu below is the navigation landmark (a wrapping
       <nav> made it a nested, unnamed duplicate). F6 still cycles to it. -->
  <section
    data-landmark="navigation"
    :aria-label="t('shell.sidebar')"
    class="flex min-h-0 flex-1 flex-col"
  >
    <div
      v-if="!props.collapsed"
      class="shrink-0 border-b border-default px-2 pb-2 md:hidden"
    >
      <PlatformMark />
    </div>
    <div
      class="shrink-0 pt-2"
      :class="props.collapsed ? 'px-1' : 'px-2'"
    >
      <UNavigationMenu
        :items="primary"
        :aria-label="t('shell.primaryNav')"
        orientation="vertical"
        :collapsed="props.collapsed"
        color="neutral"
        :tooltip="props.collapsed"
        :ui="NAV_UI"
      />
    </div>

    <div class="flex-1" />

    <div
      class="shrink-0 border-t border-default pb-2"
      :class="props.collapsed ? 'px-1' : 'px-2'"
    >
      <UTooltip :text="props.collapsed ? t('shell.expandSidebar') : t('shell.collapseSidebar')">
        <UDashboardSidebarCollapse
          class="mt-1 hidden md:inline-flex"
          :aria-label="props.collapsed ? t('shell.expandSidebar') : t('shell.collapseSidebar')"
        />
      </UTooltip>
    </div>
  </section>
</template>
