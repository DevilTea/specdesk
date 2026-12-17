<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '#imports'
import type { ChangeSetView } from '../../../src/server/projects/change-sets'
import KitBadge from '~/components/kit/ui/Badge.vue'
import { changeSetMainState, type ApprovalSummary } from '../../utils/change-set-state'

/**
 * 變更集的狀態徽章（23 §3、§5）：開啟中（草稿或可以審查）、已 merge、已放棄；另外標出合併變更集、merge 結果不明（D183；
 * 放棄之後結果仍然不明的另外標成「之後可能變成已 merge」，D219、D245）、
 * 自稱的 merge（D216）、衝突和內容遺失（D208：內容整個回到目標版本，或可能少了部分內容）。每個徽章都帶文字和圖示，不只靠顏色。
 *
 * 給了核准的計算（`approvals`，詳細頁有讀）時，開啟中的變更集在核准規則滿足時寫「符合核准規則」，不再寫「待核准」
 * （`changeSetMainState`）；清單沒有讀核准，照舊寫「待核准」。
 */
const props = defineProps<{ changeSet: Pick<ChangeSetView, 'state' | 'draft' | 'kind' | 'mergePending' | 'mergeClaimCommit' | 'conflicts' | 'contentLostAt' | 'contentResetAt' | 'writeSequence' | 'targetGeneration'>; approvals?: ApprovalSummary | undefined }>()
const { t } = useI18n()

type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info'
const badges = computed(() => {
	const list: { key: string; tone: Tone; icon: string; label: string }[] = []
	const cs = props.changeSet
	const main = changeSetMainState(cs, props.approvals)
	if (main === 'merged') list.push({ key: 'merged', tone: 'success', icon: 'circle-check', label: t('changeSets.state.merged') })
	else if (main === 'abandoned') list.push({ key: 'abandoned', tone: 'neutral', icon: 'circle-x', label: t('changeSets.state.abandoned') })
	else if (main === 'draft') list.push({ key: 'draft', tone: 'neutral', icon: 'pencil', label: t('changeSets.state.draft') })
	else if (main === 'approvals-met') list.push({ key: 'approvals-met', tone: 'success', icon: 'circle-check', label: t('changeSets.state.approvalsMet') })
	else list.push({ key: 'ready', tone: 'info', icon: 'eye', label: t('changeSets.state.ready') })
	if (cs.kind === 'merge-change-set') list.push({ key: 'merge-change-set', tone: 'neutral', icon: 'layers', label: t('changeSets.kind.merge') })
	if (cs.state === 'open' && cs.mergePending) list.push({ key: 'pending', tone: 'warning', icon: 'clock', label: t('changeSets.state.pending') })
	// 結果不明時放棄的變更集：之後確認那次 merge 落地就改成已 merge（D219、D245）。
	if (cs.state === 'abandoned' && cs.mergePending) list.push({ key: 'abandoned-pending', tone: 'warning', icon: 'clock', label: t('changeSets.state.abandonedPending') })
	if (cs.state === 'open' && cs.mergeClaimCommit) list.push({ key: 'claimed', tone: 'warning', icon: 'shield-alert', label: t('changeSets.state.claimed') })
	if (cs.state === 'open' && cs.conflicts.length) list.push({ key: 'conflicts', tone: 'danger', icon: 'triangle-alert', label: t('changeSets.state.conflicts', { n: cs.conflicts.length }, cs.conflicts.length) })
	// 和詳細頁的橫幅一樣分兩種：內容整個回到目標分支的版本，或可能少了部分內容（D208）。
	if (cs.state === 'open' && cs.contentResetAt != null) list.push({ key: 'content-reset', tone: 'danger', icon: 'circle-alert', label: t('changeSets.state.contentReset') })
	else if (cs.state === 'open' && cs.contentLostAt != null) list.push({ key: 'content-lost', tone: 'warning', icon: 'circle-alert', label: t('changeSets.state.contentLost') })
	return list
})
</script>

<template>
  <span class="inline-flex flex-wrap items-center gap-1.5">
    <KitBadge
      v-for="badge in badges"
      :key="badge.key"
      :tone="badge.tone"
      :icon="badge.icon"
      :data-change-set-state="badge.key"
    >
      {{ badge.label }}
    </KitBadge>
  </span>
</template>
