<script setup lang="ts">
import { computed, onMounted, onScopeDispose, shallowRef, watch } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { definePageMeta, useI18n, useRoute } from '#imports'
import type { ChangeSetDetail, ChangeSetView } from '../../../../../src/server/projects/change-sets'
import type { ApprovalEvaluation } from '../../../../../src/platform/change-sets/approvals'
import type { RoleView } from '../../../../../src/platform/projects/service'
import type { ImpactConfirmations, ReviewAt, ReviewThreadView } from '../../../../../src/server/projects/reviews'
import WbLoadError from '../../../../components/workbench/WbLoadError.vue'
import WbConfirmDialog from '../../../../components/workbench/WbConfirmDialog.vue'
import ChangeSetStateBadges from '../../../../components/change-sets/ChangeSetStateBadges.vue'
import MergeChecklist from '../../../../components/change-sets/MergeChecklist.vue'
import MergeWaitBanner from '../../../../components/change-sets/MergeWaitBanner.vue'
import SectionHelp from '../../../../components/change-sets/SectionHelp.vue'
import ApprovalPanel from '../../../../components/change-sets/ApprovalPanel.vue'
import ImpactPanel from '../../../../components/change-sets/ImpactPanel.vue'
import ReadinessPanel from '../../../../components/change-sets/ReadinessPanel.vue'
import ConflictPanel from '../../../../components/change-sets/ConflictPanel.vue'
import ChangeSetContent from '../../../../components/change-sets/ChangeSetContent.vue'
import AssetPanel from '../../../../components/change-sets/AssetPanel.vue'
import TopicPanel from '../../../../components/change-sets/TopicPanel.vue'
import FixturePanel from '../../../../components/change-sets/FixturePanel.vue'
import ReviewThreadsPanel from '../../../../components/change-sets/ReviewThreadsPanel.vue'
import ReadingMore from '../../../../components/change-sets/ReadingMore.vue'
import SpecModeSwitch from '../../../../components/spec/SpecModeSwitch.vue'
import { useProject } from '../../../../composables/useProject'
import { useResource } from '../../../../composables/useResource'
import { useWhilePending } from '../../../../composables/useWhilePending'
import { useAction } from '../../../../composables/useAction'
import { useMentionCandidates } from '../../../../composables/useMentionCandidates'
import { useAccess } from '../../../../composables/useAccess'
import { useWorkbenchFeedback } from '../../../../composables/useWorkbenchFeedback'
import { useWorkbenchFormat } from '../../../../composables/useWorkbenchFormat'
import { useReadingLayer } from '../../../../composables/useReadingLayer'
import { impactMergeState } from '../../../../utils/impact-view'
import { blockedBeforeMerge, mergeChecklist } from '../../../../utils/merge-checklist'
import { readScenarioRows } from '../../../../utils/scenario-rows'
import { MERGE_STATUS_SENTENCES, mergeStatus } from '../../../../utils/merge-status'
import { blockingThreadCount, nodeThreadCounts, type NodeThreadsTarget, type ThreadViewer } from '../../../../utils/review-threads'
import { describeFetchError } from '../../../../utils/fetch-error'
import { copyText } from '../../../../utils/copy-text'

/**
 * 變更集的詳細頁（P0-18；22 §2–§4，23 §3–§5、§5.1）：P0-18 的驗收「人在 Workbench 完成核准和 merge」在這一頁。
 *
 * - 橫幅照優先順序：merge 結果不明（D183、D219：寫入、核准和撤回暫停；可以再按一次 merge 推同一個 commit，也可以放棄）、自稱的
 *   merge（D216、D218：確認不是這個變更集的 merge 之後解除）、內容遺失（D208，只是提示）、遠端備份分歧（23 §3 第 7 點、D209：重新
 *   備份）、暫時無法使用。結果不明時每 15 秒（分頁看得到時）重新讀一次。
 * - 合併前的清單照方案 A（`utils/merge-checklist.ts`）：頁面知道的先顯示，其他按過 merge 之後照伺服器的診斷填。伺服器的結果只對它
 *   檢查的那個版本有效：寫入序號、目標、base/head、草稿、自稱的 merge、衝突或專案狀態一變就丟掉。
 * - 結果不明時「再 merge 一次」只要 merge 權限：伺服器推同一個 commit，不重新檢查限制、不重算核准（23 §5 第 5 點）。
 * - 動作照 stage-1 的表格只用來顯示或停用，伺服器每個請求都重新檢查權限和狀態。破壞性的動作先確認並寫出後果；動作失敗時重新讀，
 *   讓畫面照最新的狀態（例如自稱的 merge 換了 commit、變更集已經關閉）。
 * - 改了什麼（D182）：這個變更集改了哪些規格節點（各種類的數量和依種類分組的清單）和 Workspace 設定的差異，照目前的寫入序號；
 *   核准帶的就是這裡看到的序號（`ChangeSetContent.vue`）。頁面的順序是先看改了什麼、影響到誰，再核准。
 * - 提早提示（23 §4 第 3 點）：同一個目標分支上也改到同一個檔案的其他變更集，只是提示，不擋 merge。
 * - 合併變更集（23 §5.1）另外列出來源、外部 commit 和要核准的資源（`reviewPaths`，對不到分類的標出來）。
 * - Review 留言串（P1-27；27 §2–§4）：屬於這個變更集的留言串（`ReviewThreadsPanel.vue`），變更集關閉之後照樣可以讀、回覆和定案。
 *   還開著的阻擋性留言串擋 merge（22 §3、D126）：合併前的清單照頁面讀到的顯示，留言串一有改變就重新讀。
 * - Impact 和影響確認（P1-27；21 §5、27 §3.1）：開啟中的變更集顯示影響到誰、每個分類的影響確認串和兩組清單
 *   （`ImpactPanel.vue`）。合併前清單的影響確認兩項照頁面讀到的顯示；讀不到時退回「merge 時檢查」。
 * - 交接準備度（P1-27；18 §2、01 §3、D84）：開著的變更集列出它改到的交接範圍，按「檢查」才逐一讀交接的 `readiness`（預覽、未核准；
 *   不擋 merge），變更集的內容變了就把結果標成過期（`ReadinessPanel.vue`）。
 * - Asset（D251）：開著的變更集列出 Asset；有任何一個內容分類撰寫權限的人（D154）可以上傳、替換、改名、軟刪除和復原
 *   （`AssetPanel.vue`），和其他寫入一樣在結果不明時暫停。
 * - 主題和範例資料（P1-27；10 §2–§4、19 §4、D142）：開著的變更集列出 Agent 寫的主題（`TopicPanel.vue`）和範例資料
 *   （`FixturePanel.vue`），展開一個時才讀內容；只能讀（D9）。服務只讀得到開啟中的變更集，關閉之後不顯示。
 *
 * 版面（D449 (1)、(5)）：用滿內容區的寬度。左欄照審閱的順序放內容（衝突、改了什麼、影響到誰、交接準備度、提早提示、Asset、主題、
 * 範例資料、檔案）；右欄固定在旁邊，放現在的狀態（一句話；作者的草稿在這裡標成待核准）、核准、合併前的清單、merge 和留言串。
 * 結果不明時「再 merge 一次」在橫幅裡。改標題、同步、改目標和放棄收在標題旁的「⋯」裡。小螢幕右欄排在內容後面，頁面上方先有一句
 * 狀態。
 *
 * 標題、分支、路徑和 commit 訊息都是資料：只用插值顯示（`<bdi>`；放進字串的分支名稱用 Unicode 的隔離字元包起來），不當 HTML，
 * 不產生到 Git 平台的連結（D22）。
 */
definePageMeta({ projectWidth: 'full' })
const { t } = useI18n()
const route = useRoute()
const context = useProject()
const access = useAccess()
const feedback = useWorkbenchFeedback()
const format = useWorkbenchFormat()
const changeSetId = computed(() => typeof route.params.changeSetId === 'string' ? route.params.changeSetId : '')
const path = (rest = '') => context.api(`/change-sets/${encodeURIComponent(changeSetId.value)}${rest}`)

const detail = useResource(async () => (await $fetch<{ changeSet: ChangeSetDetail }>(path(), { cache: 'no-store' })).changeSet, t('changeSet.loadError'))
const evaluation = useResource(async () => (await $fetch<{ evaluation: ApprovalEvaluation }>(path('/approvals'), { cache: 'no-store' })).evaluation, t('changeSet.approvals.loadError'))
const roles = useResource(async () => (await $fetch<{ roles: RoleView[] }>(context.api('/roles'), { cache: 'no-store' })).roles, t('roles.loadError'))
/** 寫留言時 mention 的候選（27 §5）：成員和職責，整頁讀一次，傳給留言串和影響確認的每個表單。 */
const mentions = useMentionCandidates(() => context.api('/members'), roles, t('changeSet.mentions.loadError'))
/**
 * 未初始化的專案只開放初始化變更集需要的介面，讀取內容、留言和交接都關閉（29 §8、D236）：不讀留言串、影響確認和大綱，也不顯示它們的區塊。
 */
const contentClosed = computed(() => context.refusal('content.read') !== undefined)
/** 擋 merge 的留言串（22 §3、D126）：屬於這個變更集、阻擋性、`open` 或 `ready`。只要知道有幾個，讀一頁就夠。 */
const blockers = useResource(async () => {
	const id = changeSetId.value
	const found = await $fetch<{ threads: ReviewThreadView[] }>(context.api('/review-threads'), { query: { changeSetId: id, blocking: 'true', states: 'open,ready', limit: 500 }, cache: 'no-store' })
	return { changeSetId: id, count: blockingThreadCount(found.threads) }
}, t('changeSet.threads.loadError'))
/** 還沒讀到（或讀到的是另一個變更集的）時是 undefined：清單顯示載入中，不猜。讀取關閉時留言也關閉，不會有留言串。 */
const blockingThreads = computed(() => contentClosed.value ? 0 : blockers.data.value?.changeSetId === changeSetId.value ? blockers.data.value.count : undefined)
const cs = computed(() => detail.data.value)
/**
 * 影響確認（27 §3.1、22 §3）：`ImpactPanel.vue` 顯示，合併前的清單也用。只有開啟中的變更集讀得到。讀到的是另一個變更集的、
 * 或還沒讀到時是 undefined；讀不到（例如沒有 `content.read`）時清單的那兩項退回「merge 時檢查」。
 */
const impactConfirmations = useResource(async () => {
	const id = changeSetId.value
	return { changeSetId: id, data: await $fetch<ImpactConfirmations>(path('/impact-confirmations'), { cache: 'no-store' }) }
}, t('changeSet.impact.confirmationsLoadError'))
const impactData = computed(() => impactConfirmations.data.value?.changeSetId === changeSetId.value ? impactConfirmations.data.value.data : undefined)
/**
 * 讀到的影響確認是不是變更集現在這個版本的：寫入序號、比較的起點和 head 都一樣（沒有衝突的同步不加寫入序號，但會換起點和 head，
 * D182）。不是的話清單當成還沒讀到。
 */
const impactCurrent = computed(() => {
	const read = impactData.value?.changeSet
	const shown = cs.value
	return read !== undefined && shown !== undefined && read.writeSequence === shown.writeSequence && read.baseCommit === shown.baseCommit && read.headCommit === shown.headCommit
})
/** 合併前清單的影響確認兩項：undefined 還沒讀到，null 讀不到（包括讀取關閉）。 */
const impactState = computed(() => contentClosed.value ? null : impactCurrent.value ? impactMergeState(impactData.value!) : impactConfirmations.error.value && !impactConfirmations.loading.value ? null : undefined)
const open = computed(() => cs.value?.state === 'open')
/**
 * 影響確認讀到的比頁面上的變更集新（兩次讀取之間有人寫入）：重新讀變更集，不然清單的那兩項會一直停在「還沒讀到」。每個寫入序號
 * 只補讀一次，不會打轉。
 */
let caughtUpTo = -1
watch(() => [impactData.value?.changeSet.writeSequence, cs.value?.writeSequence, detail.loading.value, impactConfirmations.loading.value] as const, ([read, shown, loadingDetail, loadingImpact]) => {
	if (read === undefined || shown === undefined || loadingDetail || loadingImpact || read <= shown || read <= caughtUpTo) return
	caughtUpTo = read
	void refreshAll()
})
const notFound = computed(() => detail.error.value?.statusCode === 404)

async function refreshAll(): Promise<void> {
	await detail.refresh()
	if (open.value) await Promise.all([evaluation.refresh(), ...(contentClosed.value ? [] : [blockers.refresh(), impactConfirmations.refresh(), nodePins.refresh()])])
}
// 初始化變更集 merge 之後專案變成正常（例如結果不明的 merge 後來確認、別人 merge 的）：重新讀專案，讀取才會打開。
watch(() => contentClosed.value && cs.value?.state === 'merged', (outdated) => { if (outdated) void context.refresh() })
onMounted(() => { void refreshAll(); void mentions.refresh() })
watch(changeSetId, () => { serverResult.value = undefined; checksPendingAt.value = undefined; void refreshAll() })

// 結果不明時，分頁看得到就每 15 秒重新讀一次。
const POLL_MS = 15_000
let timer: ReturnType<typeof setInterval> | undefined
watch(() => Boolean(cs.value?.mergePending && open.value), (pending) => {
	if (timer) clearInterval(timer)
	timer = pending ? setInterval(() => { if (document.visibilityState === 'visible') void refreshAll() }, POLL_MS) : undefined
}, { immediate: true })
onScopeDispose(() => { if (timer) clearInterval(timer) })

/** 「算完後 merge」（D506）：伺服器還在等時自己重新讀；結束了整頁重新讀，merge 了就說一聲。 */
const mergeWaiting = computed(() => open.value && cs.value?.mergeWait?.state === 'waiting')
useWhilePending(() => detail.data.value, () => mergeWaiting.value, detail.refresh, () => `${changeSetId.value} ${cs.value?.mergeWait?.since ?? ''}`)
watch(() => ({ id: cs.value?.id, waiting: mergeWaiting.value }), async (now, before) => {
	if (!before.waiting || now.waiting || now.id !== before.id) return
	if (cs.value?.state === 'merged') {
		feedback.success(t('changeSet.merge.done', { branch: isolate(cs.value.targetBranch) }))
		await context.refresh()
	}
	else {
		await refreshAll()
	}
})

// ---- 我能做什麼（只用來顯示或停用） ----
const me = computed(() => access.account.value?.id)
const permissions = computed(() => context.membership.value?.permissions ?? [])
const canWrite = computed(() => permissions.value.some(key => key.endsWith('.write')))
const isCreator = computed(() => cs.value?.createdBy.accountId === me.value)
const isAuthor = computed(() => isCreator.value || (cs.value?.authors.some(author => author.accountId === me.value) ?? false))
const canMergePermission = computed(() => context.can('changeset.merge'))
const pending = computed(() => Boolean(cs.value?.mergePending))
const manageable = computed(() => open.value && !context.refusal('changeset.manage'))
/** 結果不明時寫入、改標題、標成待核准、同步、改目標、採用目標版本和重新備份都暫停（D183、D212）。 */
const writable = computed(() => manageable.value && !pending.value)
const touchedApprovable = computed(() => (evaluation.data.value?.changedCategories ?? []).some(category => permissions.value.includes(`${category}.approve`)))
const approveBlocked = computed(() => {
	if (!open.value) return undefined
	if (cs.value?.draft) return t('changeSet.approvals.blockedDraft')
	if (pending.value) return t('changeSet.approvals.blockedPending')
	const refusal = context.refusal('changeset.approve')
	if (refusal) return t('changeSet.approvals.blockedProject')
	if (!touchedApprovable.value) return t('changeSet.approvals.blockedPermission')
	if (contentState.value?.version === contentVersion.value && contentState.value.status === 'failed') return t('changeSet.approvals.blockedContentFailed')
	if (!contentShown.value) return t('changeSet.approvals.blockedContentLoading')
	return undefined
})
/**
 * 要核准的內容的版本（D182）：內容、版本的標示和送出的寫入序號都要是同一個。內容還沒讀到、讀不到，或讀到的不是現在這個版本時
 * 不能核准。
 */
const contentVersion = computed(() => cs.value ? `${cs.value.writeSequence}:${cs.value.targetGeneration}:${cs.value.baseCommit}:${cs.value.headCommit}:${cs.value.source?.commit ?? ''}` : '')
const contentState = shallowRef<Readonly<{ version: string; status: 'loading' | 'loaded' | 'failed' }>>()
const contentShown = computed(() => contentState.value?.version === contentVersion.value && contentState.value.status === 'loaded')
/** 變更集改到的所有檔案（「改了什麼」用來找不是規格節點的檔案）。 */
const contentPaths = computed(() => {
	const value = cs.value
	if (!value) return []
	const all = new Set<string>([...value.changedPaths, ...value.reviewPaths.map(item => item.path), ...value.externalCommits.flatMap(commit => commit.paths)])
	return [...all].sort()
})

/** 留言串上我能做什麼（`utils/review-threads.ts`）和留言時看的版本（27 §4 第 2 點）：開啟中的變更集，關閉之後是目標分支。 */
const threadViewer = computed<ThreadViewer>(() => ({ accountId: context.membership.value ? me.value : undefined, permissions: permissions.value, commentRefused: Boolean(context.refusal('content.comment')), finalizeRefused: Boolean(context.refusal('thread.finalize')) }))
/** 影響確認串有改變：影響確認和擋 merge 的留言串都重新讀（影響確認串一律是阻擋性的，D148）。 */
async function threadsChanged(): Promise<void> {
	await Promise.all([impactConfirmations.refresh(), blockers.refresh()])
}
const specNodeLink = (id: string): RouteLocationRaw => ({ path: `/projects/${encodeURIComponent(context.slug.value)}/spec`, query: { changeSetId: changeSetId.value, node: id } })
/** 照畫面上顯示的那個變更集（不是網址上的）：換頁時舊的內容還在畫面上的那一小段，動作不會帶到新的變更集。 */
const threadAt = computed<ReviewAt>(() => !cs.value ? { changeSetId: changeSetId.value } : open.value ? { changeSetId: cs.value.id } : { branch: cs.value.targetBranch })

/**
 * 「改了什麼」裡節點上的留言 pin（D449 (3)）：數屬於這個變更集、還開著的 Review 留言串，錨定在節點（和它的例子列）上的算進那個節點。
 * 一頁 100 串、最多讀 10 頁；讀不到時 pin 照舊顯示（數量當成 0），錯誤由側邊的面板顯示。點了 pin 在側邊打開那個節點在這個變更集的留言串，
 * 有改變或關起來時重數。有 pin 的節點不在右欄的「討論」重複列（`pinnedNodes`）。
 */
const PIN_PAGES = 10
type PinListing = Readonly<{ threads: readonly ReviewThreadView[]; nextCursor?: string }>
const nodePins = useResource(async () => {
	const id = changeSetId.value
	const threads: ReviewThreadView[] = []
	let cursor: string | undefined
	for (let page = 0; page < PIN_PAGES; page++) {
		const found = await $fetch<PinListing>(context.api('/review-threads'), { query: { changeSetId: id, states: 'open,ready', limit: 100, ...(cursor === undefined ? {} : { cursor }) }, cache: 'no-store' })
		threads.push(...found.threads)
		cursor = found.nextCursor
		if (cursor === undefined) break
	}
	return { changeSetId: id, counts: nodeThreadCounts(threads) }
}, t('changeSet.threads.loadError'))
const pinCounts = computed<ReadonlyMap<string, number>>(() => nodePins.data.value?.changeSetId === changeSetId.value ? nodePins.data.value.counts : new Map())
const pinnedNodes = shallowRef<ReadonlySet<string>>(new Set())
const nodeThreads = shallowRef<NodeThreadsTarget>()
const nodeThreadsOpen = shallowRef(false)
watch(nodeThreadsOpen, (shown) => { if (!shown) void nodePins.refresh() })
watch(changeSetId, () => { nodeThreadsOpen.value = false })
function openNodeThreads(node: NodeThreadsTarget): void {
	nodeThreads.value = node
	nodeThreadsOpen.value = true
	void readNodeRows(node)
}
/** Scenario 的例子列（給側邊的面板寫列的名稱、選要開在哪一列）：讀這個變更集版本的節點；讀不到時只用 ID。 */
const nodeRows = shallowRef<Readonly<{ node: string; rows: readonly Readonly<{ id: string; title?: string }>[] }>>()
async function readNodeRows(node: NodeThreadsTarget): Promise<void> {
	if (node.kind !== 'scenario' || node.removed || !cs.value) return
	const rows = await readScenarioRows(context.api('/semantic/nodes'), node.id, cs.value.id)
	if (nodeThreads.value?.id === node.id) nodeRows.value = { node: node.id, rows }
}
const nodeThreadRows = computed(() => nodeRows.value !== undefined && nodeRows.value.node === nodeThreads.value?.id ? nodeRows.value.rows : [])
async function discussionChanged(): Promise<void> {
	await Promise.all([nodePins.refresh(), blockers.refresh()])
}
/** 側邊的串有改變時，右欄的「討論」也重新讀（它寫節點上另外有幾串）。 */
const sheetChanges = shallowRef(0)
async function nodeThreadsChanged(): Promise<void> {
	sheetChanges.value += 1
	await Promise.all([nodePins.refresh(), blockers.refresh()])
}

/** 我寫過的分類（D23、D178：規則不允許核准自己的修改時，預設不勾只能核准這些分類的職責）。 */
const authoredCategories = computed(() => (cs.value?.authors ?? []).filter(author => author.accountId === me.value).flatMap(author => author.categories))

// ---- 合併前的清單 ----
/** 伺服器檢查時的版本：這些有任何一個變了，上一次 merge 回報的結果就不再適用。 */
const snapshot = computed(() => {
	const value = cs.value
	if (!value) return ''
	return JSON.stringify([value.writeSequence, value.targetGeneration, value.targetBranch, value.baseCommit, value.headCommit, value.draft, value.mergeClaimCommit, value.conflicts.length, value.state, context.refusal('changeset.merge')?.code ?? null, evaluation.data.value?.satisfied ?? null, blockingThreads.value ?? null, impactState.value === undefined ? null : impactState.value === null ? 'unreadable' : [impactState.value.confirmations, impactState.value.finalizers]])
})
const serverResult = shallowRef<Readonly<{ snapshot: string; restrictions: readonly string[] }>>()
/** 上一次 merge 只差檢查還沒算完（`merge.checks_pending`）時的版本：同一個版本時按鈕變成「算完後 merge」。 */
const checksPendingAt = shallowRef<string>()
const canWait = computed(() => checksPendingAt.value !== undefined && checksPendingAt.value === snapshot.value)
const serverRestrictions = computed(() => serverResult.value && serverResult.value.snapshot === snapshot.value ? serverResult.value.restrictions : undefined)
/**
 * 分層（D449 (2)），閱讀模式和作者模式和語意規格共用（D435 (2)）：標題列的建立者和來源是第 3 層，寫入序號、commit、備份是第 4 層；
 * 合併前的清單閱讀模式只列擋住的和還在讀的，其他的一行帶過；檔案和作者整段是第 3 層。
 */
const headerLayer = useReadingLayer()
const checklistLayer = useReadingLayer()
/** 擋住的項目連到處理它的區塊的標題（D449 (4)）。 */
const CHECKLIST_TARGETS: Readonly<Record<string, string>> = Object.freeze({
	'merge.draft': 'status-heading',
	'merge.conflicts': 'conflicts-heading',
	'merge.approvals': 'approvals-heading',
	'merge.review_threads': 'discussion-heading',
	'merge.impact_confirmations': 'impact-heading',
	'merge.impact_finalizers': 'impact-heading',
})
const filesLayer = useReadingLayer()
const checklistShown = computed(() => checklistLayer.full.value ? checklist.value : checklist.value.filter(item => item.status === 'blocked' || item.status === 'unknown'))
const checklistRest = computed(() => checklist.value.length - checklistShown.value.length)
const checklist = computed(() => {
	const value = cs.value
	if (!value) return []
	return mergeChecklist({
		kind: value.kind,
		draft: value.draft,
		conflictCount: value.conflicts.length,
		available: value.available,
		contentReset: value.contentResetAt != null,
		mergeClaimCommit: value.mergeClaimCommit,
		...(context.refusal('changeset.merge') ? { projectRefusal: context.refusal('changeset.merge')!.code } : {}),
		...(evaluation.data.value ? { approvalsSatisfied: evaluation.data.value.satisfied } : {}),
		...(blockingThreads.value !== undefined ? { blockingThreads: blockingThreads.value } : {}),
		...(impactState.value !== undefined ? { impact: impactState.value } : {}),
		...(serverRestrictions.value ? { serverRestrictions: serverRestrictions.value } : {}),
	})
})
/** 右欄最上面的一句狀態（D449 (4)）。 */
const status = computed(() => mergeStatus(checklist.value))
const statusSentence = computed(() => {
	if (pending.value) return t('changeSet.status.pending')
	if (mergeWaiting.value) return t('changeSet.status.waiting')
	const value = status.value
	if (value.kind === 'loading') return t('changeSet.status.loading')
	if (value.kind === 'ready') return value.atMerge ? t('changeSet.status.readyAtMerge') : t('changeSet.status.ready')
	if (MERGE_STATUS_SENTENCES.has(value.key)) return t(`changeSet.status.blocked.${value.key.replace('.', '_')}`)
	return t('changeSet.status.blocked.other', { item: t(`changeSet.checklist.items.${value.key.replace('.', '_')}`) })
})
const statusMore = computed(() => !pending.value && !mergeWaiting.value && status.value.kind === 'blocked' ? status.value.more : 0)

/** 結果不明時再 merge 一次只要 merge 權限和專案狀態（23 §5 第 5 點），不照清單停用。 */
const canMerge = computed(() => open.value && canMergePermission.value && (pending.value ? !context.refusal('changeset.merge') : !blockedBeforeMerge(checklist.value, Boolean(impactState.value))))

// ---- 動作 ----
const acting = useAction()
/** 執行動作：成功或失敗都重新讀（失敗多半是狀態變了，例如變更集已經關閉、自稱的 merge 換了 commit）。 */
async function act<T>(work: () => Promise<T>, fallback: string, success?: string): Promise<T | undefined> {
	const done = await acting.run(work, fallback)
	if (done !== undefined && success) feedback.success(success)
	await refreshAll()
	return done
}

// 「⋯」裡的動作（D449 (5)）：按了就先關掉選單。
const moreOpen = shallowRef(false)
const canRename = computed(() => writable.value && (isAuthor.value || canMergePermission.value))
const canAbandon = computed(() => isCreator.value || canMergePermission.value)
const hasMore = computed(() => open.value && (canRename.value || canWrite.value || canAbandon.value))
function fromMore(work: () => unknown): void {
	moreOpen.value = false
	work()
}

// 改標題
const renaming = shallowRef(false)
const newTitle = shallowRef('')
function startRename(): void {
	newTitle.value = cs.value?.title ?? ''
	renaming.value = true
}
async function rename(): Promise<void> {
	if (!newTitle.value.trim()) return
	const done = await act(() => $fetch(path(), { method: 'PATCH', body: { title: newTitle.value.trim() } }), t('changeSet.rename.failed'))
	if (done) renaming.value = false
}

const markReady = () => act(() => $fetch(path('/ready'), { method: 'POST' }), t('changeSet.ready.failed'), t('changeSet.ready.done'))
const sync = () => act(() => $fetch(path('/sync'), { method: 'POST' }), t('changeSet.sync.failed'), t('changeSet.sync.done'))

/** 放進字串（對話框標題、橫幅）的分支名稱和路徑用 FSI…PDI 隔離，不讓 bidi 字元影響周圍的文字。 */
const isolate = (text: string) => `⁨${text}⁩`

// 確認框：同一時間只有一個動作在等確認（記住是哪一個，和它需要的資料）。
type Pending =
	| Readonly<{ kind: 'merge' | 'merge-wait' | 'abandon' | 'rebackup' }>
	| Readonly<{ kind: 'dismiss'; commit: string }>
	| Readonly<{ kind: 'accept'; path: string }>
const confirming = shallowRef<Pending>()
const confirmOpen = computed({ get: () => confirming.value !== undefined, set: (value) => { if (!value) confirming.value = undefined } })
const confirmCopy = computed(() => {
	const target = confirming.value
	const value = cs.value
	if (!target || !value) return undefined
	const branch = isolate(value.targetBranch)
	switch (target.kind) {
		case 'merge': return {
			title: t('changeSet.merge.confirmTitle', { branch }),
			description: pending.value ? t('changeSet.merge.confirmRepush', { branch }) : value.kind === 'merge-change-set' ? t('changeSet.merge.confirmMergeChangeSet', { branch, source: isolate(value.source?.branch ?? '') }) : t('changeSet.merge.confirmDescription', { branch }),
			label: t('changeSet.merge.submit'),
			danger: false,
		}
		case 'merge-wait': return { title: t('changeSet.wait.confirmTitle', { branch }), description: t('changeSet.wait.confirmDescription'), label: t('changeSet.wait.button'), danger: false }
		case 'abandon': return { title: t('changeSet.abandon.confirmTitle'), description: pending.value ? t('changeSet.abandon.confirmPending') : t('changeSet.abandon.confirmDescription'), label: t('changeSet.abandon.submit'), danger: true }
		case 'rebackup': return { title: t('changeSet.rebackup.confirmTitle'), description: t('changeSet.rebackup.confirmDescription'), label: t('changeSet.rebackup.submit'), danger: true }
		case 'dismiss': return { title: t('changeSet.claim.confirmTitle'), description: t('changeSet.claim.confirmDescription', { commit: target.commit }), label: t('changeSet.claim.submit'), danger: true }
		case 'accept': return { title: t('changeSet.conflicts.confirmTitle'), description: t('changeSet.conflicts.confirmDescription', { path: isolate(target.path) }), label: t('changeSet.conflicts.acceptTarget'), danger: true }
	}
	return undefined
})

async function confirmAction(): Promise<void> {
	const target = confirming.value
	if (!target) return
	if (target.kind === 'merge') {
		await merge()
	}
	else if (target.kind === 'merge-wait') {
		await waitAndMerge()
	}
	else if (target.kind === 'abandon') {
		await act(() => $fetch(path('/abandon'), { method: 'POST' }), t('changeSet.abandon.failed'), t('changeSet.abandon.done'))
	}
	else if (target.kind === 'rebackup') {
		await act(() => $fetch(path('/backup/overwrite'), { method: 'POST' }), t('changeSet.rebackup.failed'), t('changeSet.rebackup.done'))
	}
	else if (target.kind === 'dismiss') {
		const commit = target.commit
		await act(() => $fetch(path('/merge-claim/dismiss'), { method: 'POST', body: { commit } }), t('changeSet.claim.failed'), t('changeSet.claim.done'))
	}
	else if (target.kind === 'accept') {
		const conflictPath = target.path
		await act(() => $fetch(path('/conflicts/accept-target'), { method: 'POST', body: { path: conflictPath } }), t('changeSet.conflicts.acceptFailed'), t('changeSet.conflicts.accepted'))
	}
	// 成功或失敗都關掉：頁面已經重新讀，確認框裡的資料（例如自稱的 commit）可能已經不對，要重新打開再確認。
	confirming.value = undefined
}

/**
 * merge（23 §5）：成功時變更集關閉，專案也重新讀（初始化變更集 merge 之後專案變成正常）。合併前的限制沒過（409
 * `merge.restrictions`）時，把每一項診斷和當時的版本一起記下，填進清單（方案 A）。結果不明時頁面照 `mergePending` 顯示。
 * 進行中鎖住，連點只會送一次。
 */
async function merge(): Promise<void> {
	if (acting.pending.value) return
	let refused: unknown
	let unfinished = false
	const asked = changeSetId.value
	const done = await acting.run(async () => {
		try {
			return await $fetch<{ changeSet: ChangeSetView; commit: string; recovered: boolean }>(path('/merge'), { method: 'POST', body: {} })
		}
		catch (cause) {
			refused = cause
			unfinished = describeFetchError(cause, '').code === 'merge.checks_pending'
			// 內容沒有問題，只是還沒算完：不當成失敗，按鈕變成「算完後 merge」。
			if (unfinished) return undefined
			throw cause
		}
	}, t('changeSet.merge.failed'))
	if (unfinished) {
		serverResult.value = undefined
		await refreshAll()
		// 讀的時候已經換到別的變更集。
		if (cs.value?.id !== asked) return
		checksPendingAt.value = snapshot.value
		feedback.notice(t('changeSet.wait.offerTitle'), t('changeSet.wait.offer'))
		return
	}
	if (done) {
		serverResult.value = undefined
		feedback.success(done.recovered ? t('changeSet.merge.recovered') : t('changeSet.merge.done', { branch: isolate(done.changeSet.targetBranch) }))
		await refreshAll()
		await context.refresh()
		return
	}
	serverResult.value = undefined
	await refreshAll()
	recordRestrictions(refused)
}

/** 合併前的限制沒過時填進清單。merge 先同步再檢查：伺服器檢查的是同步之後的版本，也就是重新讀到的這一個，結果記在這個版本上。 */
function recordRestrictions(refused: unknown): void {
	if (refused === undefined) return
	const details = describeFetchError(refused, t('changeSet.merge.failed'))
	if (details.code === 'merge.restrictions') serverResult.value = { snapshot: snapshot.value, restrictions: details.diagnostics.map(item => item.code ?? '').filter(code => code.startsWith('merge.')) }
}

/** 「算完後 merge」（D506）：帶畫面上這個版本；內容已經換了時伺服器拒絕，頁面重新讀。 */
async function waitAndMerge(): Promise<void> {
	const value = cs.value
	if (!value) return
	let refused: unknown
	const done = await act(async () => {
		try { return await $fetch<{ changeSet: ChangeSetView; merged: { commit: string } | null }>(path('/merge-wait'), { method: 'POST', body: { writeSequence: value.writeSequence, targetGeneration: value.targetGeneration } }) }
		catch (cause) {
			refused = cause
			throw cause
		}
	}, t('changeSet.merge.failed'))
	checksPendingAt.value = undefined
	recordRestrictions(refused)
	if (!done?.merged) return
	feedback.success(t('changeSet.merge.done', { branch: isolate(done.changeSet.targetBranch) }))
	await context.refresh()
}
const cancelWait = () => act(() => $fetch(path('/merge-wait'), { method: 'DELETE' }), t('changeSet.wait.cancelFailed'))

// 改目標（D83、D182：已經給出的核准全部作廢；合併變更集不能改目標）
const retargeting = shallowRef(false)
const newTarget = shallowRef('')
async function retarget(): Promise<void> {
	if (!newTarget.value.trim()) return
	const done = await act(() => $fetch(path('/retarget'), { method: 'POST', body: { targetBranch: newTarget.value.trim() } }), t('changeSet.retarget.failed'), t('changeSet.retarget.done'))
	if (done) retargeting.value = false
}

// 核准
async function approve(roleIds: string[]): Promise<void> {
	const shown = evaluation.data.value
	const value = cs.value
	if (!shown || !value) return
	// D182：核准帶審閱的人看到的版本（核准區和內容顯示的寫入序號）。詳細資料、核准的狀況和內容不一致時先重新讀，不送出。
	if (shown.writeSequence !== value.writeSequence || shown.targetGeneration !== value.targetGeneration || !contentShown.value) {
		await refreshAll()
		feedback.notice(t('changeSet.approvals.reloaded'))
		return
	}
	await act(() => $fetch(path('/approvals'), { method: 'POST', body: { writeSequence: shown.writeSequence, targetGeneration: shown.targetGeneration, headCommit: value.headCommit, roleIds } }), t('changeSet.approvals.failed'), t('changeSet.approvals.done'))
}
const withdraw = () => act(() => $fetch(path('/approvals'), { method: 'DELETE' }), t('changeSet.approvals.withdrawFailed'), t('changeSet.approvals.withdrawn'))

const viaLabel = (via: string) => via.startsWith('agent-token:') ? t('changeSet.via.agent') : via.startsWith('personal-token:') ? t('changeSet.via.personal') : ''
const short = (sha: string | null | undefined) => sha ? sha.slice(0, 12) : ''
const claimCopied = shallowRef(false)
async function copyClaim(commit: string): Promise<void> {
	claimCopied.value = await copyText(commit)
}
</script>

<template>
  <div class="space-y-4">
    <UAlert
      v-if="notFound"
      color="neutral"
      variant="subtle"
      icon="i-lucide-search-x"
      role="status"
      :title="t('changeSet.notFound')"
      data-change-set-not-found
    />
    <WbLoadError
      v-else-if="detail.error.value"
      :title="t('changeSet.loadError')"
      :error="detail.error.value"
      @retry="refreshAll()"
    />

    <!-- 重讀失敗時留著這個變更集已經讀到的內容（背景重讀失敗不能把打到一半的留言收掉），錯誤列在上面。 -->
    <template v-if="cs && !notFound && (!detail.error.value || cs.id === changeSetId)">
      <!-- 標題列 -->
      <section
        class="space-y-2"
        data-change-set-header
      >
        <!-- 手機上標題自己佔一列，切換和按鈕換到下一列，標題不會被擠窄。 -->
        <div class="flex flex-wrap items-start gap-2">
          <h2
            v-if="!renaming"
            class="min-w-0 basis-full text-title font-semibold text-highlighted sm:flex-1"
            data-change-set-heading
          >
            <bdi>{{ cs.title }}</bdi>
          </h2>
          <form
            v-else
            class="flex min-w-0 basis-full flex-wrap gap-2 sm:flex-1"
            @submit.prevent="rename"
          >
            <UInput
              v-model="newTitle"
              class="min-w-64 flex-1"
              :aria-label="t('changeSet.rename.label')"
              data-change-set-rename-input
            />
            <UButton
              type="submit"
              :label="t('common.save')"
              :loading="acting.pending.value"
              :disabled="!newTitle.trim()"
            />
            <UButton
              color="neutral"
              variant="outline"
              :label="t('common.cancel')"
              @click="renaming = false"
            />
          </form>
          <SpecModeSwitch v-if="!renaming" />
          <!-- 開啟中的變更集可以預覽它的語意規格（P1-26；讀的是變更集的 head，D84）。 -->
          <UButton
            v-if="!renaming && cs.state === 'open'"
            size="sm"
            color="neutral"
            variant="outline"
            icon="i-lucide-list-tree"
            :label="t('changeSet.specPreview')"
            :to="{ path: `/projects/${encodeURIComponent(context.slug.value)}/spec`, query: { changeSetId: cs.id } }"
            data-change-set-spec-preview
          />
          <!-- 不常用的動作收在「⋯」裡（D449 (5)）：改標題、同步、改目標，放棄分開放在最後。 -->
          <UPopover
            v-if="!renaming && hasMore"
            v-model:open="moreOpen"
            :content="{ align: 'end', sideOffset: 6 }"
          >
            <UButton
              size="sm"
              color="neutral"
              variant="outline"
              icon="i-lucide-ellipsis"
              :aria-label="t('changeSet.more.button')"
              data-change-set-more
            />
            <template #content>
              <div
                class="flex min-w-48 flex-col p-1"
                data-change-set-more-menu
              >
                <UButton
                  v-if="canRename"
                  color="neutral"
                  variant="ghost"
                  class="justify-start"
                  icon="i-lucide-pencil"
                  :label="t('changeSet.rename.button')"
                  data-change-set-rename
                  @click="fromMore(startRename)"
                />
                <UButton
                  v-if="canWrite"
                  color="neutral"
                  variant="ghost"
                  class="justify-start"
                  icon="i-lucide-refresh-cw"
                  :label="t('changeSet.sync.button')"
                  :disabled="!writable || acting.pending.value"
                  data-change-set-sync
                  @click="fromMore(sync)"
                />
                <UButton
                  v-if="canWrite && cs.kind === 'change-set'"
                  color="neutral"
                  variant="ghost"
                  class="justify-start"
                  icon="i-lucide-git-compare-arrows"
                  :label="t('changeSet.retarget.button')"
                  :disabled="!writable || acting.pending.value"
                  data-change-set-retarget
                  @click="fromMore(() => { newTarget = cs!.targetBranch; retargeting = true })"
                />
                <template v-if="canAbandon">
                  <USeparator
                    v-if="canRename || canWrite"
                    class="my-1"
                  />
                  <UButton
                    color="error"
                    variant="ghost"
                    class="justify-start"
                    icon="i-lucide-circle-x"
                    :label="t('changeSet.abandon.button')"
                    :disabled="!manageable || acting.pending.value"
                    data-change-set-abandon
                    @click="fromMore(() => { confirming = { kind: 'abandon' } })"
                  />
                </template>
              </div>
            </template>
          </UPopover>
        </div>
        <ChangeSetStateBadges
          :change-set="cs"
          :approvals="evaluation.error.value ? undefined : evaluation.data.value"
        />
        <dl class="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-[10rem_1fr]">
          <dt class="text-muted">
            {{ t('changeSet.fields.target') }}
          </dt>
          <dd>
            <bdi class="font-mono">{{ cs.targetBranch }}</bdi>
          </dd>
          <template v-if="cs.source && headerLayer.full.value">
            <dt class="text-muted">
              {{ t('changeSet.fields.source') }}
            </dt>
            <dd>
              <bdi class="font-mono">{{ cs.source.branch }}</bdi>
              <code
                class="ms-1 font-mono text-muted"
                translate="no"
              >{{ short(cs.source.commit) }}</code>
            </dd>
          </template>
          <template v-if="headerLayer.full.value">
            <dt class="text-muted">
              {{ t('changeSet.fields.createdBy') }}
            </dt>
            <dd data-change-set-created-by>
              <bdi>{{ cs.createdBy.displayName }}</bdi>
              <span v-if="viaLabel(cs.createdBy.via)"> · {{ viaLabel(cs.createdBy.via) }}</span>
              · {{ format.dateTime(cs.createdAt) }}
            </dd>
          </template>
          <template v-if="headerLayer.author.value">
            <dt class="text-muted">
              {{ t('changeSet.fields.sequence') }}
            </dt>
            <dd data-change-set-sequence>
              {{ t('changeSet.fields.sequenceValue', { sequence: cs.writeSequence, generation: cs.targetGeneration }) }}
            </dd>
            <dt class="text-muted">
              {{ t('changeSet.fields.commits') }}
            </dt>
            <dd>
              <code
                class="font-mono"
                translate="no"
              >{{ short(cs.baseCommit) }} → {{ short(cs.headCommit) }}</code>
            </dd>
          </template>
          <template v-if="cs.state === 'open' && headerLayer.author.value">
            <dt class="text-muted">
              {{ t('changeSet.fields.backup') }}
            </dt>
            <dd data-change-set-backup>
              {{ cs.backup.backedUpAt ? t('changeSet.fields.backedUpAt', { date: format.dateTime(cs.backup.backedUpAt) }) : t('changeSet.fields.notBackedUp') }}
              <ULink
                v-if="canWrite || (cs.kind === 'merge-change-set' && context.can('branch.merge'))"
                :to="`/projects/${encodeURIComponent(context.slug.value)}/change-sets/backups?changeSet=${encodeURIComponent(cs.id)}`"
                class="ms-2 inline-flex min-h-(--wb-target) items-center underline"
                data-change-set-backups-link
              >
                {{ t('changeSet.fields.backupsLink') }}
              </ULink>
            </dd>
          </template>
          <template v-if="cs.mergedCommit && headerLayer.author.value">
            <dt class="text-muted">
              {{ t('changeSet.fields.mergedCommit') }}
            </dt>
            <dd>
              <code
                class="font-mono"
                translate="no"
                data-change-set-merged-commit
              >{{ cs.mergedCommit }}</code>
            </dd>
          </template>
        </dl>
        <ReadingMore v-model="headerLayer.expanded.value" />
      </section>

      <!-- 橫幅，照優先順序 -->
      <UAlert
        v-if="open && cs.mergePending"
        color="warning"
        variant="subtle"
        icon="i-lucide-clock"
        :title="t('changeSet.banner.pendingTitle')"
        :description="t('changeSet.banner.pending', { branch: isolate(cs.mergePending.targetBranch), commit: short(cs.mergePending.commit), date: format.dateTime(cs.mergePending.since) })"
        data-change-set-pending
      >
        <template
          v-if="canMergePermission"
          #actions
        >
          <UButton
            icon="i-lucide-git-merge"
            :label="t('changeSet.merge.repush')"
            :disabled="!canMerge || acting.pending.value"
            data-change-set-merge
            @click="confirming = { kind: 'merge' }"
          />
        </template>
      </UAlert>
      <!-- 結果不明時上面那一條比較急，不重複。 -->
      <MergeWaitBanner
        v-if="open && cs.mergeWait && !cs.mergePending"
        :wait="cs.mergeWait"
        :branch="isolate(cs.targetBranch)"
        :cancellable="!context.refusal('changeset.cancel_merge') && (isCreator || canMergePermission || cs.mergeWait.by.accountId === me)"
        :busy="acting.pending.value"
        @cancel="cancelWait()"
      />
      <UAlert
        v-if="open && cs.mergeClaimCommit"
        color="warning"
        variant="subtle"
        icon="i-lucide-shield-alert"
        :title="t('changeSet.banner.claimTitle')"
        :actions="manageable && (isCreator || canMergePermission) ? [{ label: t('changeSet.claim.button'), color: 'neutral', variant: 'outline', onClick: () => { confirming = { kind: 'dismiss', commit: cs!.mergeClaimCommit! } } }] : []"
        data-change-set-claim
      >
        <template #description>
          <p>{{ t('changeSet.banner.claim', { branch: isolate(cs.targetBranch) }) }}</p>
          <!-- D218：看過完整的 commit 才解除；完整的 SHA 可以複製到 Git 主機上查。 -->
          <div class="mt-1 flex flex-wrap items-center gap-2">
            <code
              class="font-mono text-xs break-all"
              translate="no"
              data-change-set-claim-commit
            >{{ cs.mergeClaimCommit }}</code>
            <UButton
              size="xs"
              color="neutral"
              variant="outline"
              icon="i-lucide-copy"
              :label="claimCopied ? t('common.copied') : t('common.copy')"
              @click="copyClaim(cs.mergeClaimCommit)"
            />
          </div>
        </template>
      </UAlert>
      <UAlert
        v-if="open && cs.contentLostAt"
        color="error"
        variant="subtle"
        icon="i-lucide-circle-alert"
        :title="cs.contentResetAt != null ? t('changeSet.banner.contentResetTitle') : t('changeSet.banner.contentLostTitle')"
        :description="cs.contentResetAt != null
          ? (cs.kind === 'merge-change-set' ? t('changeSet.banner.contentResetMerge', { date: format.dateTime(cs.contentResetAt) }) : t('changeSet.banner.contentReset', { date: format.dateTime(cs.contentResetAt) }))
          : t('changeSet.banner.contentLost', { date: format.dateTime(cs.contentLostAt) })"
        :data-change-set-content-lost="cs.contentResetAt != null ? 'reset' : 'partial'"
      />
      <UAlert
        v-if="open && cs.backup.divergedAt"
        color="warning"
        variant="subtle"
        icon="i-lucide-cloud-alert"
        :title="t('changeSet.banner.divergedTitle')"
        :description="t('changeSet.banner.diverged', { date: format.dateTime(cs.backup.divergedAt) })"
        :actions="writable && (isCreator || canMergePermission) ? [{ label: t('changeSet.rebackup.button'), color: 'neutral', variant: 'outline', onClick: () => { confirming = { kind: 'rebackup' } } }] : []"
        data-change-set-diverged
      />
      <UAlert
        v-if="open && !cs.available"
        color="neutral"
        variant="subtle"
        icon="i-lucide-cloud-off"
        :title="t(cs.mergePending ? 'changeSet.banner.unavailablePending' : 'changeSet.banner.unavailable')"
        data-change-set-unavailable
      />
      <UAlert
        v-if="cs.state === 'merged'"
        color="success"
        variant="subtle"
        icon="i-lucide-circle-check"
        :title="t('changeSet.banner.merged', { branch: isolate(cs.targetBranch) })"
        data-change-set-merged
      />
      <!-- 結果不明時放棄：之後確認那次 merge 落地就改成已 merge（D219、D245）。 -->
      <UAlert
        v-if="cs.state === 'abandoned' && cs.mergePending"
        color="warning"
        variant="subtle"
        icon="i-lucide-clock"
        :title="t('changeSet.banner.abandonedPendingTitle')"
        :description="t('changeSet.banner.abandonedPending', { branch: isolate(cs.mergePending.targetBranch), commit: short(cs.mergePending.commit), date: format.dateTime(cs.mergePending.since) })"
        data-change-set-abandoned="pending"
      />
      <UAlert
        v-else-if="cs.state === 'abandoned'"
        color="neutral"
        variant="subtle"
        icon="i-lucide-circle-x"
        :title="t('changeSet.banner.abandoned')"
        data-change-set-abandoned
      />

      <!-- 小螢幕：右欄排在內容後面，這裡先說一句狀態。 -->
      <p
        v-if="open"
        class="text-sm text-default lg:hidden"
        data-change-set-status-compact
      >
        {{ statusSentence }}
      </p>
      <div
        class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(18rem,24rem)]"
        data-change-set-layout
      >
        <!-- 左欄：照審閱的順序（D449 (5)）。 -->
        <div
          class="min-w-0 space-y-4"
          data-change-set-main
        >
          <ConflictPanel
            v-if="open && cs.conflicts.length"
            :conflicts="cs.conflicts"
            :api="path('/conflicts')"
            :can-resolve="writable && canWrite"
            @accept-target="(conflictPath: string) => { confirming = { kind: 'accept', path: conflictPath } }"
          />
          <ChangeSetContent
            v-if="open"
            :key="`content-${cs.id}`"
            :change-set-api="path('/workspace')"
            :base-api="path('/workspace?at=base')"
            :source-api="cs.kind === 'merge-change-set' ? path('/workspace?at=source') : undefined"
            :changes-api="path('/changes')"
            :semantic-api="contentClosed ? undefined : context.api('/semantic')"
            :assets-api="path('/assets')"
            :change-set-id="cs.id"
            :version="contentVersion"
            :write-sequence="cs.writeSequence"
            :paths="contentPaths"
            :node-link="specNodeLink"
            :node-api="(id: string) => path(`/semantic/nodes/${encodeURIComponent(id)}`)"
            :thread-counts="pinCounts"
            :threads-openable="open && !threadViewer.commentRefused && threadViewer.accountId !== undefined"
            @state="(value) => { contentState = value }"
            @threads="openNodeThreads"
            @pinned="(nodes) => { pinnedNodes = nodes }"
          />
          <ImpactPanel
            v-if="open && !contentClosed"
            :key="`impact-${cs.id}`"
            :api="path()"
            :threads-api="context.api('/review-threads')"
            :semantic-api="context.api('/semantic')"
            :change-set-id="cs.id"
            :version="contentVersion"
            :confirmations="impactData"
            :confirmations-error="impactConfirmations.error.value"
            :at="threadAt"
            :viewer="threadViewer"
            :node-link="specNodeLink"
            :mentions="mentions"
            @changed="threadsChanged()"
            @retry="impactConfirmations.refresh()"
          />
          <ReadinessPanel
            v-if="open && !contentClosed"
            :key="`readiness-${cs.id}`"
            :api="path()"
            :semantic-api="context.api('/semantic')"
            :handoff-api="context.api('/handoff')"
            :change-set-id="cs.id"
            :version="contentVersion"
            :node-link="specNodeLink"
          />
          <!-- 提早提示（23 §4 第 3 點）：一行，展開才看是哪些（D449 (5)）。 -->
          <UAlert
            v-if="open && cs.overlaps.length"
            color="info"
            variant="subtle"
            icon="i-lucide-git-fork"
            :title="t('changeSet.overlaps.title', { n: cs.overlaps.length }, cs.overlaps.length)"
            data-change-set-overlaps
          >
            <template #description>
              <details class="group">
                <summary class="flex min-h-(--wb-target) cursor-pointer list-none items-center gap-1">
                  <UIcon
                    name="i-lucide-chevron-right"
                    class="size-4 shrink-0 transition-transform group-open:rotate-90"
                  />
                  {{ t('changeSet.overlaps.show') }}
                </summary>
                <p>{{ t('changeSet.overlaps.description') }}</p>
                <ul class="mt-1 space-y-1">
                  <li
                    v-for="overlap in cs.overlaps"
                    :key="overlap.changeSetId"
                  >
                    <ULink
                      :to="`/projects/${encodeURIComponent(context.slug.value)}/change-sets/${encodeURIComponent(overlap.changeSetId)}`"
                      class="inline-flex min-h-(--wb-target) items-center font-medium underline"
                    >
                      <bdi>{{ overlap.title }}</bdi>
                    </ULink>
                    <span
                      class="ms-1 font-mono text-xs"
                      translate="no"
                    >{{ overlap.paths.join(', ') }}</span>
                  </li>
                </ul>
              </details>
            </template>
          </UAlert>
          <AssetPanel
            v-if="open"
            :api="path('/assets')"
            :version="contentVersion"
            :can-write="writable && canWrite"
            @changed="refreshAll()"
          />
          <TopicPanel
            v-if="open"
            :key="`topics-${cs.id}`"
            :api="path('/topics')"
            :assets-api="path('/assets')"
            :version="contentVersion"
            :node-link="specNodeLink"
          />
          <FixturePanel
            v-if="open"
            :key="`fixtures-${cs.id}`"
            :api="path('/fixtures')"
            :version="contentVersion"
            :node-link="specNodeLink"
          />
          <!-- 檔案和作者 -->
          <section
            class="space-y-2 rounded-lg border border-default p-4"
            aria-labelledby="files-heading"
            data-change-set-files
          >
            <h3
              id="files-heading"
              class="text-sm font-semibold text-highlighted"
            >
              {{ t('changeSet.files.heading') }}
            </h3>
            <!-- 讀不到檔案清單（例如已放棄的變更集的 head 已經被清掉）時不寫成改到 0 個檔案。 -->
            <p
              v-if="cs.changedPathsAvailable"
              class="text-xs text-muted"
            >
              {{ t('changeSet.files.title', { n: cs.changedPaths.length }, cs.changedPaths.length) }}
            </p>
            <p
              v-else
              class="text-xs text-muted"
              data-change-set-files-unavailable
            >
              {{ t('changeSet.files.unavailable') }}
            </p>
            <ReadingMore v-model="filesLayer.expanded.value" />
            <template v-if="filesLayer.full.value">
              <!-- 路徑是給要查檔案的人看的：「改了什麼」已經列出改了哪些節點，這裡預設收起來。 -->
              <details
                v-if="cs.changedPaths.length"
                class="group text-xs"
                data-change-set-file-list
              >
                <summary class="flex min-h-(--wb-target) cursor-pointer list-none items-center gap-1 text-muted">
                  <UIcon
                    name="i-lucide-chevron-right"
                    class="size-4 shrink-0 transition-transform group-open:rotate-90"
                  />
                  {{ t('changeSet.files.show') }}
                </summary>
                <ul class="space-y-0.5 font-mono">
                  <li
                    v-for="changed in cs.changedPaths"
                    :key="changed"
                    translate="no"
                  >
                    <bdi>{{ changed }}</bdi>
                  </li>
                </ul>
              </details>
              <p
                v-else-if="cs.changedPathsAvailable"
                class="text-xs text-muted"
              >
                {{ open ? t('changeSet.files.none') : t('changeSet.files.noneClosed') }}
              </p>
              <template v-if="cs.kind === 'merge-change-set'">
                <h4 class="pt-2 text-xs font-semibold text-highlighted">
                  {{ t('changeSet.files.reviewPaths') }}
                </h4>
                <ul
                  class="space-y-0.5 text-xs"
                  data-change-set-review-paths
                >
                  <li
                    v-for="item in cs.reviewPaths"
                    :key="item.path"
                    class="flex flex-wrap gap-2"
                  >
                    <bdi
                      class="font-mono"
                      translate="no"
                    >{{ item.path }}</bdi>
                    <code
                      v-if="item.category"
                      class="font-mono text-muted"
                      translate="no"
                    >{{ item.category }}</code>
                    <span
                      v-else
                      class="text-error"
                      data-review-path-unclassified
                    >{{ t('changeSet.files.unclassified') }}</span>
                  </li>
                </ul>
                <h4
                  v-if="cs.externalCommits.length"
                  class="pt-2 text-xs font-semibold text-highlighted"
                >
                  {{ t('changeSet.files.externalCommits') }}
                </h4>
                <ul class="space-y-0.5 text-xs">
                  <li
                    v-for="external in cs.externalCommits"
                    :key="external.commit"
                  >
                    <code
                      class="font-mono"
                      translate="no"
                    >{{ short(external.commit) }}</code>
                    <span
                      class="ms-1 font-mono text-muted"
                      translate="no"
                    >{{ external.paths.join(', ') }}</span>
                  </li>
                </ul>
              </template>
              <h4 class="pt-2 text-xs font-semibold text-highlighted">
                {{ t('changeSet.files.authors') }}
              </h4>
              <ul class="space-y-0.5 text-xs">
                <li
                  v-for="author in cs.authors"
                  :key="`${author.accountId}:${author.via}`"
                >
                  <bdi>{{ author.displayName }}</bdi>
                  <span v-if="viaLabel(author.via)"> · {{ viaLabel(author.via) }}</span>
                  <span> · </span><code
                    class="font-mono text-muted"
                    translate="no"
                  >{{ author.categories.join(', ') }}</code>
                </li>
              </ul>
            </template>
          </section>
        </div>
        <!-- 右欄：狀態、核准、合併前的清單和留言串，捲動內容時留在旁邊（D449 (1)）。 -->
        <aside
          class="min-w-0 space-y-4 lg:sticky lg:top-4 lg:max-h-[calc(100dvh-9rem)] lg:self-start lg:overflow-y-auto lg:pe-1"
          :aria-label="t('changeSet.side.label')"
          data-change-set-side
        >
          <!-- 現在的狀態（D449 (4)）：一句話；作者的草稿在這裡標成待核准。 -->
          <section
            v-if="open"
            class="space-y-3 rounded-lg border border-default p-4"
            aria-labelledby="status-heading"
            data-change-set-actions
          >
            <h3
              id="status-heading"
              tabindex="-1"
              class="text-sm font-semibold text-highlighted"
            >
              {{ t('changeSet.status.title') }}
            </h3>
            <p
              class="text-sm text-default"
              :data-change-set-status="pending ? 'pending' : status.kind"
              :data-change-set-status-key="status.kind === 'blocked' && !pending ? status.key : undefined"
              aria-live="polite"
            >
              {{ statusSentence }}
              <span
                v-if="statusMore"
                class="text-muted"
                data-change-set-status-more
              >{{ t('changeSet.status.more', { n: statusMore }, statusMore) }}</span>
            </p>
            <UButton
              v-if="cs.draft && isAuthor"
              icon="i-lucide-eye"
              :label="t('changeSet.ready.button')"
              :disabled="!writable || acting.pending.value"
              data-change-set-ready
              @click="markReady"
            />
          </section>
          <WbLoadError
            v-if="open && evaluation.error.value"
            :title="t('changeSet.approvals.loadError')"
            :error="evaluation.error.value"
            @retry="evaluation.refresh()"
          />
          <WbLoadError
            v-if="open && roles.error.value"
            :title="t('roles.loadError')"
            :error="roles.error.value"
            data-approval-roles-error
            @retry="roles.refresh()"
          />
          <ApprovalPanel
            v-if="open && evaluation.data.value"
            :evaluation="evaluation.data.value"
            :my-account-id="me"
            :held-role-ids="context.membership.value?.roleIds ?? []"
            :roles="roles.data.value ?? []"
            :authored-categories="authoredCategories"
            :can-approve="!approveBlocked && !roles.error.value"
            :approve-blocked-reason="approveBlocked"
            :can-withdraw="open && !pending && !context.refusal('changeset.approve') && Boolean(context.membership.value)"
            :pending="acting.pending.value"
            @approve="approve"
            @withdraw="withdraw"
          />
          <section
            v-if="open"
            class="space-y-2"
            aria-labelledby="checklist-heading"
          >
            <h3
              id="checklist-heading"
              class="text-sm font-semibold text-highlighted"
            >
              {{ t('changeSet.checklist.title') }}
            </h3>
            <p class="text-xs text-muted">
              {{ serverRestrictions ? t('changeSet.checklist.afterMerge') : t('changeSet.checklist.subtitle') }}
            </p>
            <SectionHelp
              v-if="!serverRestrictions"
              :text="t('changeSet.checklist.beforeMerge')"
            />
            <MergeChecklist
              v-if="checklistShown.length"
              :items="checklistShown"
              :targets="CHECKLIST_TARGETS"
            />
            <p
              v-if="checklistRest > 0"
              class="text-xs text-muted"
              data-checklist-rest
            >
              {{ t('changeSet.checklist.rest', { n: checklistRest }, checklistRest) }}
            </p>
            <ReadingMore v-model="checklistLayer.expanded.value" />
          </section>
          <!-- merge 在清單下面，不能按時寫出第一個原因（D449 (5)）；結果不明時「再 merge 一次」在上方的橫幅裡。 -->
          <div
            v-if="open && canMergePermission && !pending && !mergeWaiting"
            class="space-y-1"
            data-change-set-merge-area
          >
            <UButton
              icon="i-lucide-git-merge"
              :variant="canMerge ? 'solid' : 'outline'"
              :color="canMerge ? 'primary' : 'neutral'"
              :label="canWait ? t('changeSet.wait.button') : t('changeSet.merge.button')"
              :disabled="!canMerge || acting.pending.value"
              :data-change-set-merge="canWait ? 'wait' : ''"
              @click="confirming = { kind: canWait ? 'merge-wait' : 'merge' }"
            />
            <p
              v-if="canMerge && canWait"
              class="text-xs text-muted"
            >
              {{ t('changeSet.wait.offer') }}
            </p>
            <p
              v-if="!canMerge && status.kind === 'blocked'"
              class="text-xs text-muted"
              data-change-set-merge-reason
            >
              {{ statusSentence }}
            </p>
          </div>
          <ReviewThreadsPanel
            v-if="!contentClosed"
            :key="cs.id"
            :api="context.api('/review-threads')"
            :target="{ changeSetId: cs.id }"
            :version="`${contentVersion}:${sheetChanges}`"
            :openable="open"
            :at="threadAt"
            :viewer="threadViewer"
            :node-api="context.api('/semantic/nodes')"
            :mentions="mentions"
            :elsewhere="pinnedNodes"
            :impact-panel="open"
            heading-id="discussion-heading"
            @changed="discussionChanged()"
          />
        </aside>
      </div>
    </template>

    <!-- 「改了什麼」裡節點上的 pin 打開的留言串（D449 (3)） -->
    <USlideover
      v-if="cs && nodeThreads"
      v-model:open="nodeThreadsOpen"
      :title="t('spec.threads.sheet')"
      :description="nodeThreads.name"
    >
      <template #body>
        <!-- USlideover 不把屬性傳到畫面上，標記放在內容上。 -->
        <div
          class="space-y-3"
          data-change-node-threads-sheet
        >
          <NuxtLink
            v-if="!nodeThreads.removed"
            :to="specNodeLink(nodeThreads.id)"
            class="inline-flex items-center gap-1 text-sm text-primary underline-offset-2 hover:underline"
            data-change-node-threads-spec
          >
            <UIcon
              name="i-lucide-arrow-up-right"
              class="size-4"
            />
            {{ t('changeSet.nodeThreads.specLink') }}
          </NuxtLink>
          <p
            v-else
            class="text-xs text-muted"
            data-change-node-threads-removed
          >
            {{ t('changeSet.nodeThreads.removed') }}
          </p>
          <ReviewThreadsPanel
            :key="`${cs.id}:${nodeThreads.id}`"
            :api="context.api('/review-threads')"
            :target="{ node: nodeThreads.id, rows: nodeThreadRows, changeSetId: cs.id }"
            :version="contentVersion"
            :openable="open && !nodeThreads.removed"
            :at="threadAt"
            :viewer="threadViewer"
            :node-api="context.api('/semantic/nodes')"
            :mentions="mentions"
            @changed="nodeThreadsChanged()"
          />
        </div>
      </template>
    </USlideover>

    <WbConfirmDialog
      v-model:open="confirmOpen"
      :title="confirmCopy?.title ?? ''"
      :description="confirmCopy?.description"
      :confirm-label="confirmCopy?.label ?? ''"
      :danger="confirmCopy?.danger"
      :pending="acting.pending.value"
      @confirm="confirmAction"
    />

    <UModal
      v-model:open="retargeting"
      :title="t('changeSet.retarget.title')"
      :description="t('changeSet.retarget.description')"
    >
      <template #body>
        <form
          id="change-set-retarget-form"
          @submit.prevent="retarget"
        >
          <UFormField
            :label="t('changeSet.retarget.label')"
            name="target"
            required
          >
            <UInput
              v-model="newTarget"
              class="w-full font-mono"
              spellcheck="false"
              autocomplete="off"
              data-change-set-retarget-input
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
            @click="retargeting = false"
          />
          <UButton
            type="submit"
            form="change-set-retarget-form"
            color="warning"
            :label="t('changeSet.retarget.submit')"
            :loading="acting.pending.value"
            :disabled="!newTarget.trim() || newTarget.trim() === cs?.targetBranch"
            data-change-set-retarget-submit
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
