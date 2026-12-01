<script setup lang="ts">
import { computed } from 'vue'
import { useI18n, useRoute } from '#imports'
import type { BreadcrumbItem } from '@nuxt/ui'
import { useWorkbenchShell } from '../../composables/useWorkbenchShell'
import KitButton from '~/components/kit/ui/Button.vue'
import WorkbenchPreferences from './WorkbenchPreferences.vue'
import AccountChip from './AccountChip.vue'
import PlatformMark from './PlatformMark.vue'

/** The 48px global top bar: location, search, the signed-in account and Workbench preferences. */
const { t } = useI18n()
const route = useRoute()
const shell = useWorkbenchShell()

const breadcrumb = computed<BreadcrumbItem[]>(() => {
	const path = route.path
	if (path === '/') return [{ label: t('nav.projects') }]
	const slug = typeof route.params.slug === 'string' ? route.params.slug : undefined
	if (path.startsWith('/projects/') && slug) return [{ label: t('nav.projects'), to: '/' }, { label: slug }]
	return []
})
</script>

<template>
  <header
    data-landmark="banner"
    class="box-content flex h-(--ui-header-height) shrink-0 items-center gap-2 border-b border-default bg-default ps-[max(0.5rem,env(safe-area-inset-left))] pe-[max(0.75rem,env(safe-area-inset-right))] pt-[env(safe-area-inset-top)]"
  >
    <KitButton
      variant="ghost"
      icon="menu"
      icon-only
      class="md:hidden!"
      :label="t('shell.toggleSidebar')"
      @click="shell.toggleSidebar()"
    />
    <!-- Phones keep the bar to ☰, the page title and global actions; the platform mark moves into the ☰ menu. -->
    <div class="hidden md:flex">
      <PlatformMark />
    </div>

    <USeparator
      orientation="vertical"
      class="hidden h-5 sm:block"
    />

    <!-- UBreadcrumb renders the <nav> landmark itself; it gets the translated name here. Ancestors
         keep their width; only the current page's label truncates. -->
    <UBreadcrumb
      :items="breadcrumb"
      :aria-label="t('shell.breadcrumb')"
      class="hidden min-w-0 flex-1 sm:block"
      color="neutral"
      separator-icon="i-lucide-chevron-right"
      :ui="{ item: 'shrink-0 last:shrink', link: 'text-sm min-h-(--wb-target) pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-center', linkLabel: 'truncate max-w-64', separatorIcon: 'size-3.5' }"
    />
    <p
      class="min-w-0 flex-1 truncate text-sm font-semibold text-highlighted sm:hidden"
      data-navbar-title
    >
      {{ breadcrumb.at(-1)?.label }}
    </p>

    <div class="flex shrink-0 items-center gap-1.5">
      <UDashboardSearchButton
        :label="t('shell.search')"
        :kbds="['meta', 'K']"
        :collapsed="false"
        class="hidden w-56 md:inline-flex"
        :ui="{ base: 'text-dimmed' }"
      />
      <UDashboardSearchButton
        collapsed
        class="md:hidden"
        :aria-label="t('shell.search')"
      />
      <AccountChip />
      <WorkbenchPreferences />
    </div>
  </header>
</template>
