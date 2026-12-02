<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import { navigateTo, useI18n } from '#imports'
import type { ChangeSetView } from '../../../../../src/server/projects/change-sets'
import WbLoadError from '../../../../components/workbench/WbLoadError.vue'
import WbChoiceGroup from '../../../../components/workbench/WbChoiceGroup.vue'
import ChangeSetStateBadges from '../../../../components/change-sets/ChangeSetStateBadges.vue'
import { useProject } from '../../../../composables/useProject'
import { useResource } from '../../../../composables/useResource'
import { useAction } from '../../../../composables/useAction'
import { useWorkbenchFormat } from '../../../../composables/useWorkbenchFormat'

/**
 * 變更集清單（P0-18；23 §3、§4）：預設只列開啟中的，可以改看已 merge、已放棄或全部。所有成員都看得到（22 §1.1）。
 * 有任何分類的撰寫權限的成員可以開新的變更集（草稿，D132）：標題和目標分支（不填時是 Workspace 設定的預設目標，D166）。
 * 標題和分支名稱是資料，只用插值顯示（`<bdi>`），不當 HTML。
 */
const { t } = useI18n()
const context = useProject()
const format = useWorkbenchFormat()

type Filter = 'open' | 'merged' | 'abandoned' | 'all'
const filter = shallowRef<Filter>('open')
const listing = useResource(
	async () => (await $fetch<{ changeSets: ChangeSetView[] }>(context.api('/change-sets'), { query: { state: filter.value }, cache: 'no-store' })).changeSets,
	t('changeSets.loadError'),
)
onMounted(() => { void listing.refresh() })
watch(filter, () => { void listing.refresh() })

const filterItems = computed(() => (['open', 'merged', 'abandoned', 'all'] as const).map(value => ({ value, label: t(`changeSets.filter.${value}`) })))
const canWrite = computed(() => (context.membership.value?.permissions ?? []).some(key => key.endsWith('.write')))
const canOpen = computed(() => canWrite.value && !context.refusal('changeset.manage'))
// 只有分支合併權限的人也能列出合併變更集的備份（23 §5.1〔推得：D83〕）。
const canListBackups = computed(() => canWrite.value || context.can('branch.merge'))

// ---- 開新的變更集 ----
const openForm = shallowRef(false)
const title = shallowRef('')
const targetBranch = shallowRef('')
const opening = useAction()
function startOpen(): void {
	title.value = ''
	targetBranch.value = ''
	openForm.value = true
}
async function open(): Promise<void> {
	if (!title.value.trim()) return
	const body = { title: title.value.trim(), ...(targetBranch.value.trim() ? { targetBranch: targetBranch.value.trim() } : {}) }
	const done = await opening.run(() => $fetch<{ changeSet: ChangeSetView }>(context.api('/change-sets'), { method: 'POST', body }), t('changeSets.open.failed'))
	if (!done) return
	openForm.value = false
	await navigateTo(`/projects/${encodeURIComponent(context.slug.value)}/change-sets/${encodeURIComponent(done.changeSet.id)}`)
}
</script>

<template>
  <section
    class="space-y-4"
    aria-labelledby="change-sets-heading"
  >
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div class="space-y-1">
        <h2
          id="change-sets-heading"
          class="text-title font-semibold text-highlighted"
        >
          {{ t('changeSets.title') }}
        </h2>
        <p class="text-sm text-muted">
          {{ t('changeSets.subtitle') }}
        </p>
      </div>
      <div class="flex flex-wrap gap-2">
        <UButton
          v-if="canListBackups"
          color="neutral"
          variant="outline"
          icon="i-lucide-archive-restore"
          :label="t('backups.open')"
          :to="`/projects/${encodeURIComponent(context.slug.value)}/change-sets/backups`"
          data-backups-open
        />
        <UButton
          v-if="canWrite"
          icon="i-lucide-plus"
          :label="t('changeSets.open.button')"
          :disabled="!canOpen"
          data-change-set-open
          @click="startOpen"
        />
      </div>
    </div>

    <WbChoiceGroup
      v-model="filter"
      :legend="t('changeSets.filter.legend')"
      :items="filterItems"
      data-change-set-filter
    />

    <WbLoadError
      v-if="listing.error.value"
      :title="t('changeSets.loadError')"
      :error="listing.error.value"
      @retry="listing.refresh()"
    />

    <p
      v-if="listing.data.value && listing.data.value.length === 0"
      class="rounded-lg border border-default p-6 text-sm text-muted"
      data-change-sets-empty
    >
      {{ t('changeSets.empty') }}
    </p>
    <ul
      v-else-if="listing.data.value"
      class="divide-y divide-default rounded-lg border border-default"
      :aria-label="t('changeSets.title')"
      data-change-sets-list
    >
      <li
        v-for="changeSet in listing.data.value"
        :key="changeSet.id"
      >
        <ULink
          :to="`/projects/${encodeURIComponent(context.slug.value)}/change-sets/${encodeURIComponent(changeSet.id)}`"
          class="flex min-h-(--wb-target) flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 hover:bg-elevated/50 focus-visible:bg-elevated/50"
          :data-change-set-link="changeSet.id"
        >
          <span class="min-w-0 flex-1">
            <span class="block truncate text-sm font-medium text-highlighted">
              <bdi>{{ changeSet.title }}</bdi>
            </span>
            <span class="block truncate text-xs text-muted">
              {{ t('changeSets.target') }} <bdi class="font-mono">{{ changeSet.targetBranch }}</bdi>
              · <bdi>{{ changeSet.createdBy.displayName }}</bdi>
              · {{ format.dateTime(changeSet.updatedAt) }}
            </span>
          </span>
          <ChangeSetStateBadges :change-set="changeSet" />
        </ULink>
      </li>
    </ul>

    <UModal
      v-model:open="openForm"
      :title="t('changeSets.open.title')"
      :description="t('changeSets.open.description')"
    >
      <template #body>
        <form
          id="change-set-open-form"
          class="space-y-4"
          data-change-set-open-form
          @submit.prevent="open"
        >
          <UFormField
            :label="t('changeSets.open.titleLabel')"
            name="title"
            required
          >
            <UInput
              v-model="title"
              class="w-full"
              data-change-set-title
            />
          </UFormField>
          <UFormField
            :label="t('changeSets.open.target')"
            :help="t('changeSets.open.targetHelp')"
            name="target"
          >
            <UInput
              v-model="targetBranch"
              class="w-full font-mono"
              spellcheck="false"
              autocomplete="off"
            />
          </UFormField>
        </form>
      </template>
      <template #footer>
        <div class="flex w-full justify-end gap-2">
          <UButton
            color="neutral"
            variant="outline"
            :label="t('common.cancel')"
            @click="openForm = false"
          />
          <UButton
            type="submit"
            form="change-set-open-form"
            :label="t('changeSets.open.submit')"
            :loading="opening.pending.value"
            :disabled="!title.trim()"
            data-change-set-open-submit
          />
        </div>
      </template>
    </UModal>
  </section>
</template>
