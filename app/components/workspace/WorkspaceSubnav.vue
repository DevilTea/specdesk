<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import type { NavigationMenuItem } from '@nuxt/ui'

/**
 * The Workspace pages' own sub-navigation (Rule 01a116f0-8a01-7cd2-807d-cc26f7bf8b16). The sidebar
 * keeps one secondary "Workspace" entry; the pages behind it are reached from here. Settings、
 * Product Kit、Locales 和 Assets 頁面隨後續階段的程式碼移出版控（D188），目前只剩 Access presets。
 */
const { t } = useI18n()

const items = computed<NavigationMenuItem[]>(() => [
	{ label: t('nav.accessPresets'), icon: 'i-lucide-key-square', to: '/workspace/access-presets' },
])
</script>

<template>
  <UDashboardToolbar :ui="{ root: 'min-h-0 gap-0 px-2 sm:px-4' }">
    <UNavigationMenu
      :items="items"
      :aria-label="t('nav.workspacePages')"
      orientation="horizontal"
      color="neutral"
      highlight
      highlight-color="primary"
      class="-mb-px"
      data-workspace-subnav
    />
  </UDashboardToolbar>
</template>
