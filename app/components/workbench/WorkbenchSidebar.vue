<script setup lang="ts">
import { computed } from 'vue'
import { useI18n, useRoute } from '#imports'
import type { NavigationMenuItem } from '@nuxt/ui'
import WorkspaceMenu from './WorkspaceMenu.vue'

/**
 * Sidebar content: the primary area and the secondary Workspace entry at the foot (brief a,
 * section 3). Flows、Reviews 和 View 導覽器隨後續階段的程式碼移出版控（D188）。
 */
const props = defineProps<{ collapsed?: boolean }>()

const { t } = useI18n()
const route = useRoute()

const primary = computed<NavigationMenuItem[]>(() => [
	{ label: t('nav.overview'), icon: 'i-lucide-layout-dashboard', to: '/', active: route.path === '/', 'aria-label': t('nav.overview') },
])

// The authoring side is secondary: one quiet entry at the foot. The Workspace pages carry their
// own sub-navigation. The collapsed rail hides labels, so the item carries an aria-label.
const secondary = computed<NavigationMenuItem[]>(() => [
	{ label: t('nav.workspace'), icon: 'i-lucide-settings-2', to: '/workspace', active: route.path.startsWith('/workspace'), 'aria-label': t('nav.workspace') },
])

const NAV_UI = {
	root: 'w-full',
	list: 'gap-0.5',
	label: 'text-xs font-medium text-muted px-2 pt-3',
	link: 'px-2 py-1.5 text-sm before:inset-x-0',
	linkLeadingIcon: 'size-4',
	linkTrailingBadge: 'font-medium',
}
const SECONDARY_NAV_UI = { ...NAV_UI, link: 'px-2 py-1.5 text-xs before:inset-x-0', linkLeadingIcon: 'size-3.5' }
</script>

<template>
  <!-- A named region, not a <nav>: the two menus below are the navigation landmarks (a wrapping
       <nav> made them nested, unnamed duplicates). F6 still cycles to it. -->
  <section
    data-landmark="navigation"
    :aria-label="t('shell.sidebar')"
    class="flex min-h-0 flex-1 flex-col"
  >
    <div
      v-if="!props.collapsed"
      class="shrink-0 border-b border-default px-2 pb-2 md:hidden"
    >
      <WorkspaceMenu />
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
      <UNavigationMenu
        :items="secondary"
        :aria-label="t('shell.secondaryNav')"
        orientation="vertical"
        :collapsed="props.collapsed"
        color="neutral"
        :tooltip="props.collapsed"
        :ui="SECONDARY_NAV_UI"
        class="pt-1"
      />
      <UTooltip :text="props.collapsed ? t('shell.expandSidebar') : t('shell.collapseSidebar')">
        <UDashboardSidebarCollapse
          class="mt-1 hidden md:inline-flex"
          :aria-label="props.collapsed ? t('shell.expandSidebar') : t('shell.collapseSidebar')"
        />
      </UTooltip>
    </div>
  </section>
</template>
