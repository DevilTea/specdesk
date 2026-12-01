<script setup lang="ts">
import { computed, shallowRef, watch } from 'vue'
import { useI18n } from '#imports'
import type { ChangeSetWorkspaceSettings, WorkspaceSettingsRead } from '../../../src/server/projects/workspace-settings'
import WbLoadError from '../workbench/WbLoadError.vue'
import { describeFetchError, type FetchErrorDetails } from '../../utils/fetch-error'
import { lineDiff, stableJson, visibleSegments } from '../../utils/line-diff'
import { diagnosticText } from '../../utils/diagnostic-copy'

/**
 * 要核准的內容（D182：核准帶的是審閱的人看到的寫入序號）：變更集的 base 和變更集現在的 Workspace 設定（第 0 階段的內容）逐行比較。
 * 讀 `GET …/change-sets/:id/workspace`（變更集）和 `GET …/change-sets/:id/workspace?at=base`（它記下的 base），權限和讀變更集相同；
 * 以 base 為基準，目標分支之後的新修改不會被看成變更集改回去。`version`（寫入序號、目標世代、base、head）一變就重新讀，舊的回應丟掉。
 *
 * - 讀的狀態（`state` 事件：哪個版本、讀到了或失敗）交給父元件：內容還沒讀到、或讀不到時不能核准。
 * - 這裡只比較 Workspace 設定；其他改到的檔案（`otherPaths`）列出來，說明這裡沒有顯示它們的內容。
 * - 設定讀不到或不合法時照實顯示診斷，不猜。內容是資料，用 `<pre>` 純文字顯示；看不見的格式字元（bidi 控制字元等）換成看得見的
 *   記號。兩邊太長、算不了差異時改成並排顯示。
 */
const props = defineProps<{ changeSetApi: string; baseApi: string; version: string; writeSequence: number; otherPaths: readonly string[] }>()
const emit = defineEmits<{ state: [value: Readonly<{ version: string; status: 'loading' | 'loaded' | 'failed' }>] }>()
const { t } = useI18n()

type Side = Readonly<{ text: string | null; state: string; diagnostics: readonly Readonly<{ code: string; path: string }>[] }>
const loaded = shallowRef<Readonly<{ version: string; before: Side; after: Side }>>()
const error = shallowRef<FetchErrorDetails>()
const loading = shallowRef(false)
let sequence = 0

function sideOf(read: ChangeSetWorkspaceSettings | WorkspaceSettingsRead): Side {
	if (read.state === 'valid') return { text: stableJson(read.settings), state: 'valid', diagnostics: [] }
	if (read.state === 'absent') return { text: '', state: 'absent', diagnostics: [] }
	return { text: null, state: read.state, diagnostics: 'diagnostics' in read ? read.diagnostics : [] }
}

async function load(): Promise<void> {
	const mine = ++sequence
	const version = props.version
	loading.value = true
	error.value = undefined
	emit('state', { version, status: 'loading' })
	try {
		const [changeSet, base] = await Promise.all([
			$fetch<{ workspace: ChangeSetWorkspaceSettings }>(props.changeSetApi, { cache: 'no-store' }),
			$fetch<{ workspace: WorkspaceSettingsRead }>(props.baseApi, { cache: 'no-store' }),
		])
		if (mine !== sequence) return
		loaded.value = { version, before: sideOf(base.workspace), after: sideOf(changeSet.workspace) }
		emit('state', { version, status: 'loaded' })
	}
	catch (cause) {
		if (mine !== sequence) return
		error.value = describeFetchError(cause, t('changeSet.content.loadFailed'))
		emit('state', { version, status: 'failed' })
	}
	finally {
		if (mine === sequence) loading.value = false
	}
}
watch(() => props.version, () => { void load() }, { immediate: true })

const current = computed(() => loaded.value && loaded.value.version === props.version ? loaded.value : undefined)
const diff = computed(() => {
	const value = current.value
	if (!value || value.before.text === null || value.after.text === null) return undefined
	return lineDiff(value.before.text, value.after.text)
})
const unchanged = computed(() => diff.value !== undefined && diff.value.every(line => line.kind === 'same'))
</script>

<template>
  <section
    class="space-y-2 rounded-lg border border-default p-4"
    aria-labelledby="content-heading"
    data-change-set-content
  >
    <h3
      id="content-heading"
      class="text-sm font-semibold text-highlighted"
    >
      {{ t('changeSet.content.title') }}
    </h3>
    <p class="text-xs text-muted">
      {{ t('changeSet.content.description', { sequence: writeSequence }) }}
    </p>
    <p
      v-if="loading && !current"
      class="text-xs text-muted"
      role="status"
    >
      {{ t('common.loading') }}
    </p>
    <WbLoadError
      v-else-if="error"
      :title="t('changeSet.content.loadFailed')"
      :error="error"
      @retry="load()"
    />
    <template v-else-if="current">
      <p
        v-if="unchanged"
        class="text-xs text-muted"
        data-content-unchanged
      >
        {{ t('changeSet.content.unchanged') }}
      </p>
      <pre
        v-else-if="diff"
        class="max-h-96 overflow-auto rounded-md bg-elevated p-2 font-mono text-xs"
        translate="no"
        data-content-diff
      ><template
        v-for="(line, index) in diff"
        :key="index"
      ><span
        class="block whitespace-pre-wrap"
        :class="line.kind === 'added' ? 'bg-success/15 text-success' : line.kind === 'removed' ? 'bg-error/15 text-error' : 'text-muted'"
        :data-diff-line="line.kind"
      >{{ line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  ' }}<template
        v-for="(segment, part) in visibleSegments(line.text)"
        :key="part"
      ><mark
        v-if="segment.invisible"
        class="rounded-sm bg-warning/30 px-0.5 text-warning"
        data-invisible-char
      >{{ segment.text }}</mark><template v-else>{{ segment.text }}</template></template></span></template></pre>
      <div
        v-else
        class="grid gap-2 text-xs md:grid-cols-2"
        data-content-unreadable
      >
        <div
          v-for="[label, side] in ([[t('changeSet.content.base'), current.before], [t('changeSet.content.changeSet'), current.after]] as const)"
          :key="label"
          class="min-w-0 space-y-1"
        >
          <p class="font-medium text-highlighted">
            {{ label }}
          </p>
          <p
            v-if="side.text === null"
            class="text-warning"
          >
            {{ t(`changeSet.content.state.${side.state}`) }}
          </p>
          <ul
            v-if="side.text === null"
            class="space-y-0.5 text-muted"
          >
            <li
              v-for="(diagnostic, index) in side.diagnostics"
              :key="index"
            >
              {{ diagnosticText({ code: diagnostic.code }) }}
            </li>
          </ul>
          <pre
            v-else
            class="max-h-64 overflow-auto rounded-md bg-elevated p-2 font-mono whitespace-pre-wrap"
            translate="no"
          ><template
            v-for="(segment, part) in visibleSegments(side.text)"
            :key="part"
          ><mark
            v-if="segment.invisible"
            class="rounded-sm bg-warning/30 px-0.5 text-warning"
            data-invisible-char
          >{{ segment.text }}</mark><template v-else>{{ segment.text }}</template></template></pre>
        </div>
      </div>
    </template>
    <div
      v-if="otherPaths.length"
      class="space-y-1 text-xs"
      data-content-other-paths
    >
      <p class="text-muted">
        {{ t('changeSet.content.otherPaths') }}
      </p>
      <ul class="font-mono">
        <li
          v-for="other in otherPaths"
          :key="other"
          translate="no"
        >
          <bdi>{{ other }}</bdi>
        </li>
      </ul>
    </div>
  </section>
</template>
