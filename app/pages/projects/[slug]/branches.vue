<script setup lang="ts">
import { computed, onMounted, shallowRef, watch } from 'vue'
import { useI18n } from '#imports'
import type { BranchOverview } from '../../../../src/server/projects/branch-merges'
import type { WorkspaceSettingsView } from '../../../../src/server/projects/workspace-settings'
import { branchMergeDirection } from '../../../../src/platform/workspace/branch-model'
import { matchesAnyBranchPattern } from '../../../../src/platform/workspace/branch-patterns'
import WbLoadError from '../../../components/workbench/WbLoadError.vue'
import WbConfirmDialog from '../../../components/workbench/WbConfirmDialog.vue'
import WbChoiceGroup from '../../../components/workbench/WbChoiceGroup.vue'
import WbErrorDetails from '../../../components/workbench/WbErrorDetails.vue'
import { useProject } from '../../../composables/useProject'
import { useResource } from '../../../composables/useResource'
import { useAction } from '../../../composables/useAction'
import { useWorkbenchFeedback } from '../../../composables/useWorkbenchFeedback'
import { useWorkbenchFormat } from '../../../composables/useWorkbenchFormat'
import { describeFetchError, type FetchErrorDetails, type FetchErrorDiagnostic } from '../../../utils/fetch-error'
import { diagnosticText } from '../../../utils/diagnostic-copy'

/**
 * 分支（P0-18；23 §5.1、§5 第 5 點，22 §1.1、§3；D28、D83、D166、D180、D183、D189、D225）。所有成員都看得到遠端的分支、哪些是長期
 * 分支，以及結果還不明的分支合併（`GET /branches`）。
 *
 * - 分支合併（`branch.merge`）：目的分支和來源分支都是長期分支；可以選的來源照**目的分支**上的 Workspace 設定（`branchMerges`，
 *   讀不到時用那個分支最後一份有效設定，D225）算出來，伺服器 merge 時照樣重新檢查。送出時帶畫面上的來源 commit
 *   （`expectedSourceCommit`），來源在那之後移動了伺服器就拒絕、頁面重新讀。沒有外部 commit 和衝突時直接推兩個 parent 的
 *   merge commit；否則開合併變更集（23 §5.1），這裡連到它。結果不明時再 merge 一次（〔推得：D183〕）：伺服器先從遠端更新，目的分支
 *   還是那次 push 的 base 就推同一個 commit；已經移到不含它的地方就算確定沒有落地，用記下的來源 commit 重新執行分支合併（可能推
 *   新的 merge commit，或開合併變更集）。這個程序正在 push 的不列成結果不明。
 * - 建立長期分支（`branch.create`）：名稱要符合長期分支的樣式，從長期分支或 tag 建立（tag 指到的 commit 要在某條長期分支的歷史裡，
 *   伺服器檢查）。specdesk 不刪除長期分支，所以先確認。
 *
 * 分支名稱和 commit 是資料：插值顯示（`<bdi>`；放進字串時用 Unicode 的隔離字元包起來）。
 */
const { t } = useI18n()
const context = useProject()
const feedback = useWorkbenchFeedback()
const format = useWorkbenchFormat()

const overview = useResource(() => $fetch<BranchOverview>(context.api('/branches'), { cache: 'no-store' }), t('branches.loadError'))
onMounted(() => { void overview.refresh() })

const isolate = (text: string) => `⁨${text}⁩`
const short = (sha: string) => sha.slice(0, 12)
const longLivedBranches = computed(() => (overview.data.value?.branches ?? []).filter(branch => branch.longLived))
const canMerge = computed(() => context.can('branch.merge') && !context.refusal('branch.merge'))
const canCreate = computed(() => context.can('branch.create') && !context.refusal('branch.create'))

// ---- 分支合併 ----
const target = shallowRef('')
const source = shallowRef('')
/**
 * 目的分支上允許的方向（D166：方向以目的分支上的設定為準；讀不到時用最後一份有效設定，D225）。只屬於 `forTarget` 那個目的分支：
 * 換了目的分支時，舊的回應丟掉。
 */
type Directions = Readonly<{
	forTarget: string
	rules: readonly Readonly<{ from: string; to: string }>[] | null
	lastValid: boolean
	/** 沒有規則時的原因：別的 schemaVersion（D62，要先升級）、分支不存在、讀不到也從來沒有有效的版本（D225）。 */
	unavailable?: 'unsupported' | 'missing_ref' | 'unreadable'
}>
const directions = shallowRef<Directions>()
const directionsError = shallowRef<FetchErrorDetails>()
let directionSequence = 0
async function loadDirections(branch: string): Promise<void> {
	const mine = ++directionSequence
	directions.value = undefined
	directionsError.value = undefined
	if (!branch) return
	try {
		const view = await $fetch<WorkspaceSettingsView>(context.api('/workspace'), { query: { branch }, cache: 'no-store' })
		if (mine !== directionSequence) return
		const settings = view.read.state === 'valid' ? view.read.settings : view.lastValid?.settings
		const unavailable = settings ? undefined : view.read.state === 'unsupported' ? 'unsupported' as const : view.read.state === 'missing_ref' ? 'missing_ref' as const : 'unreadable' as const
		directions.value = { forTarget: branch, rules: settings ? settings.branches.branchMerges : null, lastValid: view.read.state !== 'valid' && view.lastValid !== undefined, ...(unavailable ? { unavailable } : {}) }
	}
	catch (cause) {
		if (mine === directionSequence) directionsError.value = describeFetchError(cause, t('branches.merge.directionsFailed'))
	}
}
watch(target, (branch) => { source.value = ''; void loadDirections(branch) })

const currentDirections = computed(() => directions.value && directions.value.forTarget === target.value ? directions.value : undefined)
/** 可以合併進目的分支的來源（照目的分支上的方向和長期分支清單，`branchMergeDirection`）。 */
const allowedSources = computed(() => {
	const rules = currentDirections.value?.rules
	const longLived = overview.data.value?.longLived ?? []
	if (!rules || !target.value) return []
	return longLivedBranches.value.filter(branch => branchMergeDirection({ source: branch.name, target: target.value, longLived, targetBranches: { branchMerges: rules } }).length === 0)
})
const sourceBranch = computed(() => allowedSources.value.find(branch => branch.name === source.value))
const targetItems = computed(() => longLivedBranches.value.map(branch => ({ value: branch.name, label: branch.name })))
const sourceItems = computed(() => allowedSources.value.map(branch => ({ value: branch.name, label: branch.name, description: short(branch.commit) })))
/** 送出前要讀好：目的分支的方向、而且來源是允許的。 */
const mergeReady = computed(() => canMerge.value && Boolean(sourceBranch.value) && Boolean(currentDirections.value))

type MergeResult =
	| Readonly<{ kind: 'merged'; commit: string; sourceCommit: string; recovered: boolean }>
	| Readonly<{ kind: 'change_set'; changeSet: Readonly<{ id: string; title: string }>; externalCommits: readonly unknown[]; conflicts: readonly string[] }>
type Outcome =
	| Readonly<{ kind: 'merged'; source: string; target: string; commit: string; recovered: boolean }>
	| Readonly<{ kind: 'change_set'; changeSetId: string; external: number; conflicts: number }>
	| Readonly<{ kind: 'open'; changeSetId: string }>
	| Readonly<{ kind: 'restrictions'; diagnostics: readonly FetchErrorDiagnostic[] }>
	| Readonly<{ kind: 'unknown' }>
	| Readonly<{ kind: 'moved'; source: string }>
const outcome = shallowRef<Outcome>()
const merging = useAction()

/** 等確認的分支合併：來源、目的和畫面上的來源 commit（再 merge 一次時是記下的來源 commit）。 */
type PendingMerge = Readonly<{ source: string; target: string; sourceCommit: string; repush: boolean }>
const confirmingMerge = shallowRef<PendingMerge>()
const mergeConfirmOpen = computed({ get: () => confirmingMerge.value !== undefined, set: (open) => { if (!open) confirmingMerge.value = undefined } })
function askMerge(): void {
	if (!sourceBranch.value) return
	confirmingMerge.value = { source: sourceBranch.value.name, target: target.value, sourceCommit: sourceBranch.value.commit, repush: false }
}
function askRepush(pending: BranchOverview['pendingMerges'][number]): void {
	confirmingMerge.value = { source: pending.source, target: pending.target, sourceCommit: pending.sourceCommit, repush: true }
}

async function merge(): Promise<void> {
	const request = confirmingMerge.value
	if (!request || merging.pending.value) return
	let refused: unknown
	const done = await merging.run(async () => {
		try {
			return await $fetch<MergeResult>(context.api('/branch-merges'), { method: 'POST', body: { source: request.source, target: request.target, expectedSourceCommit: request.sourceCommit } })
		}
		catch (cause) {
			refused = cause
			throw cause
		}
	}, t('branches.merge.failed'))
	confirmingMerge.value = undefined
	if (done?.kind === 'merged') {
		outcome.value = { kind: 'merged', source: request.source, target: request.target, commit: done.commit, recovered: done.recovered }
		feedback.success(t('branches.merge.merged', { source: isolate(request.source), target: isolate(request.target) }))
	}
	else if (done?.kind === 'change_set') {
		outcome.value = { kind: 'change_set', changeSetId: done.changeSet.id, external: done.externalCommits.length, conflicts: done.conflicts.length }
	}
	else {
		const details = describeFetchError(refused, t('branches.merge.failed'))
		const body = (refused as { data?: { changeSetId?: unknown } } | undefined)?.data
		if (details.code === 'branch_merge.merge_change_set_open' && typeof body?.changeSetId === 'string') outcome.value = { kind: 'open', changeSetId: body.changeSetId }
		// 每一項照伺服器的診斷顯示（同一個 code 可能出現多次，例如兩邊各一個 not_long_lived、巢狀的設定診斷），細節（路徑、伺服器的訊息）在「詳細資料」。
		else if (details.code === 'branch_merge.restrictions') outcome.value = { kind: 'restrictions', diagnostics: details.diagnostics.filter(item => item.code !== 'branch_merge.restrictions') }
		else if (details.code === 'branch_merge.result_unknown') outcome.value = { kind: 'unknown' }
		// 來源在畫面載入之後移動了（伺服器 merge 前先從遠端更新）：重新讀到新的 commit，請人再確認一次。
		else if (details.code === 'branch_merge.source_moved') outcome.value = { kind: 'moved', source: request.source }
		else outcome.value = undefined
	}
	// 成功或失敗都重新讀（分支、結果不明的紀錄；來源移動了也看得到新的 commit）。
	await overview.refresh()
}
const changeSetPath = (id: string) => `/projects/${encodeURIComponent(context.slug.value)}/change-sets/${encodeURIComponent(id)}`

// ---- 建立長期分支 ----
const createOpen = shallowRef(false)
const newName = shallowRef('')
const fromKind = shallowRef<'branch' | 'tag'>('branch')
const fromBranch = shallowRef('')
const fromTag = shallowRef('')
const creating = useAction()
const createConfirmOpen = shallowRef(false)
const nameMatches = computed(() => newName.value.trim() !== '' && matchesAnyBranchPattern(overview.data.value?.longLived ?? [], newName.value.trim()))
const nameExists = computed(() => (overview.data.value?.branches ?? []).some(branch => branch.name === newName.value.trim()))
const fromReady = computed(() => fromKind.value === 'branch' ? fromBranch.value !== '' : fromTag.value.trim() !== '')
const createReady = computed(() => canCreate.value && nameMatches.value && !nameExists.value && fromReady.value)
const fromKindItems = computed(() => [{ value: 'branch' as const, label: t('branches.create.fromBranch') }, { value: 'tag' as const, label: t('branches.create.fromTag') }])
const fromBranchItems = computed(() => longLivedBranches.value.map(branch => ({ value: branch.name, label: branch.name, description: short(branch.commit) })))
function openCreate(): void {
	newName.value = ''
	fromKind.value = 'branch'
	fromBranch.value = ''
	fromTag.value = ''
	createOpen.value = true
}
async function create(): Promise<void> {
	const name = newName.value.trim()
	const from = fromKind.value === 'branch' ? { branch: fromBranch.value } : { tag: fromTag.value.trim() }
	const done = await creating.run(() => $fetch<{ branch: string; commit: string }>(context.api('/branches'), { method: 'POST', body: { name, from } }), t('branches.create.failed'))
	createConfirmOpen.value = false
	if (done) {
		createOpen.value = false
		feedback.success(t('branches.create.done', { name: isolate(done.branch) }))
	}
	await overview.refresh()
}
</script>

<template>
  <section
    class="space-y-4"
    aria-labelledby="branches-heading"
  >
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div class="space-y-1">
        <h2
          id="branches-heading"
          class="text-title font-semibold text-highlighted"
        >
          {{ t('branches.title') }}
        </h2>
        <p class="text-sm text-muted">
          {{ t('branches.subtitle') }}
        </p>
      </div>
      <UButton
        v-if="context.can('branch.create')"
        icon="i-lucide-git-branch-plus"
        :label="t('branches.create.open')"
        :disabled="!canCreate || !overview.data.value"
        data-branch-create
        @click="openCreate"
      />
    </div>

    <WbLoadError
      v-if="overview.error.value"
      :title="t('branches.loadError')"
      :error="overview.error.value"
      @retry="overview.refresh()"
    />

    <template v-if="overview.data.value">
      <!-- 結果不明的分支合併（〔推得：D183〕） -->
      <UAlert
        v-for="pending in overview.data.value.pendingMerges"
        :key="pending.id"
        color="warning"
        variant="subtle"
        icon="i-lucide-clock"
        :title="t('branches.pending.title', { source: isolate(pending.source), target: isolate(pending.target) })"
        :description="t(context.can('branch.merge') ? 'branches.pending.description' : 'branches.pending.descriptionReadOnly', { commit: short(pending.mergeCommit), date: format.dateTime(pending.since), target: isolate(pending.target) })"
        :actions="canMerge ? [{ label: t('branches.pending.repush'), color: 'neutral', variant: 'outline', onClick: () => askRepush(pending) }] : []"
        :data-branch-merge-pending="`${pending.source}→${pending.target}`"
      />

      <ul
        class="divide-y divide-default rounded-lg border border-default"
        :aria-label="t('branches.title')"
        data-branches-list
      >
        <li
          v-for="branch in overview.data.value.branches"
          :key="branch.name"
          class="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2 text-sm"
          :data-branch="branch.name"
        >
          <bdi class="min-w-0 flex-1 font-mono">{{ branch.name }}</bdi>
          <UBadge
            v-if="branch.longLived"
            color="neutral"
            variant="outline"
            :label="t('branches.longLived')"
          />
          <code
            class="font-mono text-xs text-muted"
            translate="no"
          >{{ short(branch.commit) }}</code>
        </li>
      </ul>
      <p class="text-xs text-muted">
        {{ t('branches.longLivedPatterns') }}
        <code
          class="font-mono"
          translate="no"
        >{{ overview.data.value.longLived.join(', ') }}</code>
      </p>

      <!-- 分支合併 -->
      <section
        v-if="context.can('branch.merge')"
        class="space-y-3 rounded-lg border border-default p-4"
        aria-labelledby="branch-merge-heading"
        data-branch-merge
      >
        <h3
          id="branch-merge-heading"
          class="text-sm font-semibold text-highlighted"
        >
          {{ t('branches.merge.title') }}
        </h3>
        <p class="text-xs text-muted">
          {{ t('branches.merge.description') }}
        </p>
        <WbChoiceGroup
          v-model="target"
          :legend="t('branches.merge.target')"
          :items="targetItems"
          :disabled="!canMerge"
          data-branch-merge-target
        />
        <template v-if="target">
          <p
            v-if="!currentDirections && !directionsError"
            class="text-xs text-muted"
            role="status"
          >
            {{ t('common.loading') }}
          </p>
          <WbLoadError
            v-else-if="directionsError"
            :title="t('branches.merge.directionsFailed')"
            :error="directionsError"
            @retry="loadDirections(target)"
          />
          <template v-else-if="currentDirections">
            <p
              v-if="currentDirections.lastValid"
              class="text-xs text-warning"
              data-branch-merge-last-valid
            >
              {{ t('branches.merge.lastValid', { target: isolate(target) }) }}
            </p>
            <p
              v-if="currentDirections.rules === null"
              class="text-xs text-warning"
              :data-branch-merge-unavailable="currentDirections.unavailable"
            >
              {{ t(`branches.merge.unavailable.${currentDirections.unavailable ?? 'unreadable'}`, { target: isolate(target) }) }}
            </p>
            <p
              v-else-if="allowedSources.length === 0"
              class="text-xs text-muted"
              data-branch-merge-no-sources
            >
              {{ t('branches.merge.noSources', { target: isolate(target) }) }}
            </p>
            <WbChoiceGroup
              v-else
              v-model="source"
              :legend="t('branches.merge.source')"
              :items="sourceItems"
              data-branch-merge-source
            />
          </template>
        </template>
        <UButton
          icon="i-lucide-git-merge"
          :label="t('branches.merge.submit')"
          :disabled="!mergeReady || merging.pending.value"
          data-branch-merge-submit
          @click="askMerge"
        />

        <div
          v-if="outcome"
          class="space-y-1 rounded-md border border-default p-3 text-sm"
          :data-branch-merge-outcome="outcome.kind"
          role="status"
        >
          <template v-if="outcome.kind === 'merged'">
            <p>{{ outcome.recovered ? t('branches.outcome.recovered', { target: isolate(outcome.target) }) : t('branches.outcome.merged', { source: isolate(outcome.source), target: isolate(outcome.target) }) }}</p>
            <code
              class="block font-mono text-xs break-all"
              translate="no"
            >{{ outcome.commit }}</code>
          </template>
          <template v-else-if="outcome.kind === 'change_set' || outcome.kind === 'open'">
            <p>{{ outcome.kind === 'change_set' ? t('branches.outcome.changeSet', { external: t('branches.outcome.externalCommits', { n: outcome.external }, outcome.external), conflicts: t('branches.outcome.conflicts', { n: outcome.conflicts }, outcome.conflicts) }) : t('branches.outcome.open') }}</p>
            <ULink
              :to="changeSetPath(outcome.changeSetId)"
              class="inline-flex min-h-(--wb-target) items-center font-medium underline"
              data-branch-merge-change-set
            >
              {{ t('branches.outcome.openChangeSet') }}
            </ULink>
          </template>
          <template v-else-if="outcome.kind === 'restrictions'">
            <p>{{ t('branches.outcome.restrictions') }}</p>
            <ul class="list-disc ps-5 text-xs">
              <li
                v-for="(diagnostic, index) in outcome.diagnostics"
                :key="index"
                :data-restriction="diagnostic.code"
              >
                {{ diagnosticText(diagnostic) }}
              </li>
            </ul>
            <WbErrorDetails :diagnostics="outcome.diagnostics" />
          </template>
          <p v-else-if="outcome.kind === 'moved'">
            {{ t('branches.outcome.moved', { source: isolate(outcome.source) }) }}
          </p>
          <p v-else>
            {{ t('branches.outcome.unknown') }}
          </p>
        </div>
      </section>
    </template>

    <WbConfirmDialog
      v-model:open="mergeConfirmOpen"
      :title="confirmingMerge ? t('branches.merge.confirmTitle', { source: isolate(confirmingMerge.source), target: isolate(confirmingMerge.target) }) : ''"
      :description="confirmingMerge ? (confirmingMerge.repush ? t('branches.merge.confirmRepush', { target: isolate(confirmingMerge.target), commit: short(confirmingMerge.sourceCommit) }) : t('branches.merge.confirmDescription', { source: isolate(confirmingMerge.source), target: isolate(confirmingMerge.target), commit: short(confirmingMerge.sourceCommit) })) : ''"
      :confirm-label="t('branches.merge.submit')"
      danger
      :pending="merging.pending.value"
      @confirm="merge"
    />

    <UModal
      v-model:open="createOpen"
      :title="t('branches.create.title')"
      :description="t('branches.create.description')"
    >
      <template #body>
        <form
          id="branch-create-form"
          class="space-y-4"
          data-branch-create-form
          @submit.prevent="createReady && (createConfirmOpen = true)"
        >
          <UFormField
            :label="t('branches.create.name')"
            :help="t('branches.create.nameHelp', { patterns: (overview.data.value?.longLived ?? []).join(', ') })"
            :error="newName.trim() && !nameMatches ? t('branches.create.notLongLived') : nameExists ? t('branches.create.exists') : undefined"
            name="name"
            required
          >
            <UInput
              v-model="newName"
              class="w-full font-mono"
              spellcheck="false"
              autocomplete="off"
              data-branch-create-name
            />
          </UFormField>
          <WbChoiceGroup
            v-model="fromKind"
            :legend="t('branches.create.from')"
            :items="fromKindItems"
            data-branch-create-from
          />
          <WbChoiceGroup
            v-if="fromKind === 'branch'"
            v-model="fromBranch"
            :legend="t('branches.create.fromBranch')"
            :items="fromBranchItems"
            data-branch-create-from-branch
          />
          <UFormField
            v-else
            :label="t('branches.create.tag')"
            :help="t('branches.create.tagHelp')"
            name="tag"
            required
          >
            <UInput
              v-model="fromTag"
              class="w-full font-mono"
              spellcheck="false"
              autocomplete="off"
              data-branch-create-tag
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
            @click="createOpen = false"
          />
          <UButton
            type="submit"
            form="branch-create-form"
            :label="t('branches.create.submit')"
            :disabled="!createReady"
            data-branch-create-submit
          />
        </div>
      </template>
    </UModal>

    <WbConfirmDialog
      v-model:open="createConfirmOpen"
      :title="t('branches.create.confirmTitle', { name: isolate(newName.trim()) })"
      :description="fromKind === 'branch' ? t('branches.create.confirmFromBranch', { name: isolate(newName.trim()), from: isolate(fromBranch) }) : t('branches.create.confirmFromTag', { name: isolate(newName.trim()), from: isolate(fromTag.trim()) })"
      :confirm-label="t('branches.create.submit')"
      :pending="creating.pending.value"
      @confirm="create"
    />
  </section>
</template>
