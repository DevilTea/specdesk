<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { useI18n } from '#imports'
import type { ConfigCategory, PlatformConfigEntry } from '../../../src/platform/config'
import WorkbenchPage from '../../components/workbench/WorkbenchPage.vue'
import WbLoadError from '../../components/workbench/WbLoadError.vue'
import { useResource } from '../../composables/useResource'

/**
 * 平台設定（P0-18；29 §4）：目前生效的設定，唯讀。設定來自環境變數或設定檔，改了要重新啟動；在 Workbench 修改列入 backlog。
 * 機密金鑰只顯示有沒有設定，資料庫網址遮掉密碼（`GET /api/platform/settings`，只給平台管理員）。
 */
const { t } = useI18n()
const settings = useResource(async () => (await $fetch<{ settings: PlatformConfigEntry[] }>('/api/platform/settings', { cache: 'no-store' })).settings, t('adminSettings.loadError'))
onMounted(() => { void settings.refresh() })

const CATEGORIES: readonly ConfigCategory[] = ['infrastructure', 'secrets', 'sign-in', 'policy']
/** 一列的值：機密照介面語言說有沒有設定（舊金鑰附上數量），其他照原文顯示。 */
function shown(entry: PlatformConfigEntry): Readonly<{ text: string; literal: boolean }> {
	// 機密金鑰只有 set、unset 或 set (n keys)；資料庫網址也是機密，但值是遮掉密碼的網址，照原文顯示。
	const marker = entry.secret ? /^(set|unset)(?: \((\d+) keys?\))?$/u.exec(entry.value) : null
	if (marker) {
		const count = Number(marker[2] ?? 0)
		if (count > 0) return { text: t('adminSettings.secret.setKeys', { n: count }, count), literal: false }
		return { text: t(marker[1] === 'set' ? 'adminSettings.secret.set' : 'adminSettings.secret.unset'), literal: false }
	}
	return entry.value ? { text: entry.value, literal: true } : { text: t('adminSettings.empty'), literal: false }
}
const groups = computed(() => CATEGORIES.map(category => ({ category, entries: (settings.data.value ?? []).filter(entry => entry.category === category) })).filter(group => group.entries.length))
</script>

<template>
  <WorkbenchPage
    id="admin-settings"
    :title="t('adminSettings.title')"
  >
    <div class="min-h-0 flex-1 overflow-y-auto">
      <div class="mx-auto w-full max-w-6xl space-y-4 px-4 pt-6 pb-8 sm:px-6">
        <div class="space-y-1">
          <h1 class="text-headline font-semibold text-highlighted">
            {{ t('adminSettings.title') }}
          </h1>
          <p class="text-sm text-muted">
            {{ t('adminSettings.subtitle') }}
          </p>
        </div>

        <WbLoadError
          v-if="settings.error.value"
          :title="t('adminSettings.loadError')"
          :error="settings.error.value"
          @retry="settings.refresh()"
        />

        <section
          v-for="group in groups"
          :key="group.category"
          class="space-y-2"
          :aria-labelledby="`settings-${group.category}`"
          :data-settings-category="group.category"
        >
          <h2
            :id="`settings-${group.category}`"
            class="text-title font-semibold text-highlighted"
          >
            {{ t(`adminSettings.category.${group.category}`) }}
          </h2>
          <dl class="divide-y divide-default rounded-lg border border-default">
            <div
              v-for="entry in group.entries"
              :key="entry.name"
              class="grid gap-1 px-4 py-2 text-sm sm:grid-cols-[minmax(0,22rem)_1fr_auto] sm:items-center sm:gap-4"
              :data-setting="entry.name"
            >
              <dt
                class="font-mono text-xs text-default"
                translate="no"
              >
                {{ entry.name }}
              </dt>
              <dd
                class="text-xs break-all text-highlighted"
                :class="shown(entry).literal ? 'font-mono' : ''"
                :translate="shown(entry).literal ? 'no' : undefined"
              >
                {{ shown(entry).text }}
              </dd>
              <dd class="text-xs text-muted">
                {{ t(`adminSettings.source.${entry.source}`) }}
              </dd>
            </div>
          </dl>
        </section>
      </div>
    </div>
  </WorkbenchPage>
</template>
