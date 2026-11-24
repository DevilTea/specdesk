<script setup lang="ts">
import { computed } from 'vue'
import { useI18n, useKbd } from '#imports'
import KitKbd from '~/components/kit/ui/Kbd.vue'
import { useWorkbenchShell } from '../../composables/useWorkbenchShell'

/** The `?` dialog listing the Workbench keyboard shortcuts (brief a, section 9). */
const { t } = useI18n()
const shell = useWorkbenchShell()
// The Kit shortcut hint takes literal text, where Nuxt UI's `UKbd` resolved key names such as `meta` itself.
const { getKbdKey } = useKbd()

const rows = computed(() => [
	{ keys: [['meta', 'K']], label: t('shortcuts.search') },
	{ keys: [['G', 'O']], label: t('shortcuts.goTo') },
	{ keys: [['[']], label: t('shortcuts.toggleSidebar') },
	{ keys: [['meta', '.']], label: t('shortcuts.toggleTheme') },
	{ keys: [['F6'], ['shift', 'F6']], label: t('shortcuts.landmarks') },
	{ keys: [['?']], label: t('shortcuts.help') },
])
</script>

<template>
  <UModal
    v-model:open="shell.shortcutsOpen.value"
    :title="t('shortcuts.title')"
    :description="shell.singleKeyShortcuts.value ? t('shortcuts.description') : t('shortcuts.singleKeyOff')"
  >
    <template #body>
      <dl class="divide-y divide-default text-sm">
        <div
          v-for="row in rows"
          :key="row.label"
          class="flex items-center justify-between gap-4 py-2"
        >
          <dt class="text-default">
            {{ row.label }}
          </dt>
          <dd class="flex flex-wrap items-center justify-end gap-1.5">
            <span
              v-for="(combo, index) in row.keys"
              :key="index"
              class="inline-flex items-center gap-0.5"
            >
              <KitKbd
                v-for="key in combo"
                :key="key"
                :keys="getKbdKey(key)"
              />
            </span>
          </dd>
        </div>
      </dl>
    </template>
  </UModal>
</template>
