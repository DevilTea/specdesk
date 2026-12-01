<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import type { ProjectView } from '../../../src/platform/projects/service'
import KitBadge from '~/components/kit/ui/Badge.vue'

/**
 * 專案目前的狀態（29 §8、D181）：`states` 是伺服器算好的狀態名稱（封存和認證失效可以同時成立）。另外標出「沒有人管理」
 * （D187）。每個徽章都帶文字和圖示，不只靠顏色。
 */
const props = defineProps<{ project: Pick<ProjectView, 'states' | 'unmanaged'> }>()
const { t } = useI18n()

type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info'

const STYLE: Readonly<Record<string, Readonly<{ tone: Tone; icon: string }>>> = {
	setup: { tone: 'info', icon: 'cog' },
	uninitialized: { tone: 'info', icon: 'circle-dashed' },
	ready: { tone: 'success', icon: 'circle-check' },
	credentials_failed: { tone: 'danger', icon: 'key-round' },
	archived: { tone: 'warning', icon: 'archive' },
	deleted: { tone: 'neutral', icon: 'trash-2' },
}

const badges = computed(() => props.project.states.map(state => ({
	state,
	label: t(`projects.state.${state}`),
	...(STYLE[state] ?? { tone: 'neutral' as Tone, icon: 'circle' }),
})))
</script>

<template>
  <span class="inline-flex flex-wrap items-center gap-1.5">
    <KitBadge
      v-for="badge in badges"
      :key="badge.state"
      :tone="badge.tone"
      :icon="badge.icon"
      :data-project-state="badge.state"
    >
      {{ badge.label }}
    </KitBadge>
    <KitBadge
      v-if="project.unmanaged"
      tone="warning"
      icon="shield-alert"
      data-project-unmanaged
    >
      {{ t('projects.unmanaged') }}
    </KitBadge>
  </span>
</template>
