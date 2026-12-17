<script setup lang="ts">
import { computed, shallowRef } from 'vue'
import { useI18n } from '#imports'
import type { ConflictVersions } from '../../../src/server/projects/change-sets'
import WbLoadError from '../workbench/WbLoadError.vue'
import { describeFetchError, type FetchErrorDetails } from '../../utils/fetch-error'

/**
 * 衝突（23 §4 第 1、2 點）：還沒解決的衝突資源。打開一個衝突時讀雙方的版本（`GET …/conflicts`）；同一時間只看一個，換看別的或
 * 關掉時，還在路上的舊回應丟掉，不會填到別的衝突。內容是資料，用 `<pre>` 純文字顯示。採用目標分支的版本由父元件確認後執行
 * （算一次寫入，核准會作廢）。
 */
const props = defineProps<{
	conflicts: readonly Readonly<{ path: string; kind: string; key: string }>[]
	api: string
	canResolve: boolean
}>()
const emit = defineEmits<{ acceptTarget: [path: string] }>()
const { t } = useI18n()

const viewing = shallowRef<string>()
const versions = shallowRef<ConflictVersions>()
const error = shallowRef<FetchErrorDetails>()
const loading = shallowRef(false)
let sequence = 0

async function show(path: string): Promise<void> {
	if (viewing.value === path) {
		sequence++
		viewing.value = undefined
		return
	}
	const mine = ++sequence
	viewing.value = path
	versions.value = undefined
	error.value = undefined
	loading.value = true
	try {
		const read = await $fetch<{ conflicts: ConflictVersions[] }>(props.api, { cache: 'no-store' })
		if (mine === sequence) versions.value = read.conflicts.find(item => item.path === path)
	}
	catch (cause) {
		if (mine === sequence) error.value = describeFetchError(cause, t('changeSet.conflicts.loadFailed'))
	}
	finally {
		if (mine === sequence) loading.value = false
	}
}
const shown = computed(() => versions.value && versions.value.path === viewing.value ? versions.value : undefined)
</script>

<template>
  <section
    class="space-y-2 rounded-lg border border-error/40 p-4"
    aria-labelledby="conflicts-heading"
    data-conflict-panel
  >
    <h3
      id="conflicts-heading"
      tabindex="-1"
      class="text-sm font-semibold text-highlighted"
    >
      {{ t('changeSet.conflicts.title', { n: conflicts.length }, conflicts.length) }}
    </h3>
    <p class="text-xs text-muted">
      {{ t('changeSet.conflicts.description') }}
    </p>
    <ul class="divide-y divide-default text-sm">
      <li
        v-for="conflict in conflicts"
        :key="conflict.path"
        class="space-y-2 py-2"
        :data-conflict="conflict.path"
      >
        <div class="flex flex-wrap items-center gap-2">
          <code
            class="min-w-0 flex-1 font-mono text-xs break-all"
            translate="no"
          ><bdi>{{ conflict.path }}</bdi></code>
          <UButton
            size="sm"
            color="neutral"
            variant="outline"
            :label="viewing === conflict.path ? t('changeSet.conflicts.hide') : t('changeSet.conflicts.show')"
            :aria-expanded="viewing === conflict.path"
            data-conflict-show
            @click="show(conflict.path)"
          />
          <UButton
            v-if="canResolve"
            size="sm"
            color="warning"
            variant="outline"
            :label="t('changeSet.conflicts.acceptTarget')"
            data-conflict-accept
            @click="emit('acceptTarget', conflict.path)"
          />
        </div>
        <div v-if="viewing === conflict.path">
          <p
            v-if="loading"
            class="text-xs text-muted"
            role="status"
          >
            {{ t('common.loading') }}
          </p>
          <WbLoadError
            v-else-if="error"
            :title="t('changeSet.conflicts.loadFailed')"
            :error="error"
            @retry="viewing = undefined; show(conflict.path)"
          />
          <div
            v-else-if="shown"
            class="grid gap-2 md:grid-cols-2"
            data-conflict-versions
          >
            <div class="min-w-0 space-y-1">
              <p class="text-xs font-medium text-highlighted">
                {{ t('changeSet.conflicts.ours') }}
              </p>
              <pre
                class="max-h-64 overflow-auto rounded-md bg-elevated p-2 font-mono text-xs whitespace-pre-wrap"
                translate="no"
              >{{ shown.ours.exists ? (shown.ours.content ?? t('changeSet.conflicts.tooLarge')) : t('changeSet.conflicts.deleted') }}</pre>
            </div>
            <div class="min-w-0 space-y-1">
              <p class="text-xs font-medium text-highlighted">
                {{ t('changeSet.conflicts.theirs') }}
              </p>
              <pre
                class="max-h-64 overflow-auto rounded-md bg-elevated p-2 font-mono text-xs whitespace-pre-wrap"
                translate="no"
              >{{ shown.theirs.exists ? (shown.theirs.content ?? t('changeSet.conflicts.tooLarge')) : t('changeSet.conflicts.deleted') }}</pre>
            </div>
          </div>
        </div>
      </li>
    </ul>
  </section>
</template>
