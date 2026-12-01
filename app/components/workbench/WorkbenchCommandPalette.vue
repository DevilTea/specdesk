<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import type { CommandPaletteGroup, CommandPaletteItem } from '@nuxt/ui'
import { useWorkbenchShell } from '../../composables/useWorkbenchShell'

/**
 * ⌘K: go to an area or run a Workbench action (brief a). View、Flow、Review thread 和畫布的指令
 * 隨後續階段的程式碼移出版控（D188）。
 */
const { t } = useI18n()
const shell = useWorkbenchShell()

const groups = computed<CommandPaletteGroup<CommandPaletteItem>[]>(() => {
	const result: CommandPaletteGroup<CommandPaletteItem>[] = [
		{
			id: 'goto',
			label: t('palette.goTo'),
			items: [
				{ label: t('nav.projects'), icon: 'i-lucide-folder-kanban', to: '/', kbds: ['g', 'o'] },
			],
		},
	]
	const actions: CommandPaletteItem[] = [
		{ label: t('palette.toggleTheme'), icon: 'i-lucide-sun-moon', kbds: ['meta', '.'], onSelect: () => shell.toggleWorkbenchTheme() },
		{ label: t('palette.switchLanguage'), icon: 'i-lucide-languages', onSelect: () => shell.switchWorkbenchLanguage() },
		{ label: t('prefs.shortcuts'), icon: 'i-lucide-keyboard', kbds: ['?'], onSelect: () => { shell.shortcutsOpen.value = true } },
	]
	result.push({ id: 'actions', label: t('palette.actions'), items: actions })
	return result.filter(group => group.items?.length)
})
</script>

<template>
  <UDashboardSearch
    v-model:open="shell.searchOpen.value"
    :groups="groups"
    :color-mode="false"
    :placeholder="t('shell.search')"
    :title="t('shell.search')"
    :description="t('palette.description')"
  />
</template>
