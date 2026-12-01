<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import { useProject } from '../../../composables/useProject'

/**
 * 專案的總覽（P0-18）：我在專案裡的職責數和權限 key（22 §1.1）。專案和成員資格由外殼（`pages/projects/[slug].vue`）讀好，
 * 這一頁只顯示。變更集的入口在 P0-18 之後的 PR 加入。
 */
const { t } = useI18n()
const { project, membership } = useProject()
const roleCount = computed(() => membership.value?.roleIds.length ?? 0)
</script>

<template>
  <section
    v-if="project && membership"
    class="rounded-lg border border-default p-4"
    :aria-label="t('project.summary')"
  >
    <dl class="grid gap-3 text-sm sm:grid-cols-[10rem_1fr]">
      <dt class="text-muted">
        {{ t('project.slug') }}
      </dt>
      <dd
        class="font-mono text-default"
        translate="no"
      >
        {{ project.slug }}
      </dd>
      <dt class="text-muted">
        {{ t('project.roles') }}
      </dt>
      <dd class="text-default">
        {{ t('project.roleCount', { n: roleCount }, roleCount) }}
      </dd>
      <dt class="text-muted">
        {{ t('project.permissions') }}
      </dt>
      <dd data-project-permissions>
        <ul
          v-if="membership.permissions.length > 0"
          class="flex flex-wrap gap-1.5"
        >
          <li
            v-for="key in membership.permissions"
            :key="key"
            class="rounded-sm bg-elevated px-1.5 py-0.5 font-mono text-xs text-default"
            translate="no"
          >
            {{ key }}
          </li>
        </ul>
        <p
          v-else
          class="text-muted"
        >
          {{ t('project.noPermissions') }}
        </p>
      </dd>
    </dl>
  </section>
</template>
