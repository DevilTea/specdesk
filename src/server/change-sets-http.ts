import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'

import { CHANGE_SET_STATES, type ChangeSetState } from '../platform/change-sets/store'
import { lifecycleKeyViewOfFile } from '../platform/semantic/lifecycle-key-view'
import { LIFECYCLE_RESOURCE_KIND } from '../platform/semantic/schema'
import { projectPayload, routeParam, runProjectRoute } from './projects-http'
import { APPROVAL_ROLES_MAX, type ApprovalService } from './projects/approvals'
import { TITLE_MAX_LENGTH, type ChangeSetService } from './projects/change-sets'
import type { MergeService } from './projects/merge'
import type { MergeWaits } from './projects/merge-waits'
import { getServerRuntime } from './runtime'

/**
 * 變更集的 HTTP 介面（P0-11；23 §3–§4，22 §1.1）。給 P0-18 的 Workbench 和自動化使用，MCP 的變更集工具（`src/mcp/tools.ts`，P0-17）
 * 呼叫同一個服務、用同一份 body schema；內容寫入不在這裡（Workspace 配置的讀寫在 `workspace-settings-http.ts`，P0-15）。
 *
 * 和其他 `/api/projects/:slug/*` 一樣，接受 Workbench 的 session cookie（改變狀態的請求要帶 `Origin`），或那個專案的
 * Bearer token（29 §3、22 §1.2），權限照當下的權限判斷（`change-sets.ts`）。
 *
 * - `GET /api/projects/:slug/change-sets?state=open|merged|abandoned|all`：變更集清單（預設只列開啟中的）。
 * - `POST /api/projects/:slug/change-sets`：`{ title, targetBranch? }` 開變更集（有任何分類的撰寫權限；草稿，D132）。
 * - `GET /api/projects/:slug/change-sets/:changeSetId`：詳細資料（寫入者、改到的檔案、衝突）。
 * - `PATCH /api/projects/:slug/change-sets/:changeSetId`：`{ title }` 改標題（D128）。
 * - `POST /api/projects/:slug/change-sets/:changeSetId/ready`：標成可以審查（D132、D145）。
 * - `POST /api/projects/:slug/change-sets/:changeSetId/abandon`：放棄（建立者或 `changeset.merge`），刪掉遠端備份（D87）。
 * - `POST /api/projects/:slug/change-sets/:changeSetId/sync`：fetch 之後同步到目標分支的最新狀態（D133、D176）。
 * - `POST /api/projects/:slug/change-sets/:changeSetId/retarget`：`{ targetBranch }` 改目標（D83、D182）。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/conflicts`：衝突的資源和雙方的版本（23 §4 第 1 點）。
 * - `POST /api/projects/:slug/change-sets/:changeSetId/conflicts/accept-target`：`{ path }` 採用目標分支的版本解決一個衝突
 *   （包括目標分支刪掉了那個資源），算一次寫入（23 §4 第 2 點）。
 * - `POST /api/projects/:slug/change-sets/:changeSetId/backup/overwrite`：遠端的備份分歧（`backup.divergedAt`）時，由建立者或
 *   有 `changeset.merge` 的人決定用本機的內容重新備份，明確覆蓋遠端的備份（23 §3 第 7 點）。
 * - `GET /api/projects/:slug/change-sets/backups`：遠端的變更集備份（D87），標出能不能還原。
 * - `POST /api/projects/:slug/change-sets/backups/:changeSetId/restore`：還原成變更集（草稿、沒有核准，D184）。
 *
 * 核准（P0-12，22 §2.1、D177、D182；規則見 `projects/approvals.ts`）。只接受 session 和個人 token（Agent token 一律拒絕；
 * MCP 不提供核准的工具，22 §2）：
 * - `GET /api/projects/:slug/change-sets/:changeSetId/approvals`：核准的狀況（改到的分類、每個分類的條件、每份核准算進的分類）。
 * - `POST /api/projects/:slug/change-sets/:changeSetId/approvals`：`{ writeSequence, targetGeneration, headCommit?, roleIds }` 核准，帶審查人
 *   看到的寫入序號、目標世代和 `headCommit`、代表哪些職責；沒帶 `headCommit` 時只比前兩個，資料庫從備份還原之後序號可能重複；同一個人再核准一次就取代原本的核准。
 * - `DELETE /api/projects/:slug/change-sets/:changeSetId/approvals`：撤回自己的核准。
 *
 * merge（P0-13，23 §5、22 §3；流程見 `projects/merge.ts`）。只接受 session 和帶 `changeset.merge` 的個人 token（Agent token 一律
 * 拒絕；MCP 不提供 merge 的工具，22 §2）：
 * - `POST /api/projects/:slug/change-sets/:changeSetId/merge`：`{}`。fetch、同步、檢查合併前的限制、squash 成一個 commit 推到
 *   目標分支。成功時回應 `{ changeSet, commit, recovered }`；限制沒有通過時 409 `merge.restrictions`，`diagnostics` 列出每一項
 *   （Workbench 用清單顯示還沒達成的項目）；push 被權限或分支保護拒絕時 409 `merge.push_rejected`，訊息是設定指引。
 * - `POST /api/projects/:slug/change-sets/:changeSetId/merge-claim/dismiss`：`{ commit }` 解除自稱的 merge（D218）：建立者或有
 *   `changeset.merge` 的人看過那個 commit、確認不是這個變更集的 merge 之後；`commit` 不是目前標記的那一個時 409
 *   `change_set.merge_claim_changed`。
 * - `POST /api/projects/:slug/change-sets/:changeSetId/merge-wait`：`{ writeSequence, targetGeneration }`「算完後 merge」（D506，`projects/merge-waits.ts`），只接受 session。
 *   已經算完就直接 merge，回應 `{ changeSet, merged: { commit, recovered } }`；還沒算完時由伺服器等，回應 `{ changeSet, merged: null }`，之後看 `changeSet.mergeWait`。
 *   別的限制沒過時和 `merge` 相同。版本不是現在的時 409 `merge.changed`。
 * - `DELETE /api/projects/:slug/change-sets/:changeSetId/merge-wait`：取消，或收起停下來的原因。也接受 token，包括 Agent token（D547）：
 *   擁有者是按的人或建立者，或 token 自己帶著 `changeset.merge`；token 至少要有一個分類的撰寫權限或 `changeset.merge`。
 */

export type HttpChangeSetServices = Readonly<{ changeSets: () => ChangeSetService }>

const defaults: HttpChangeSetServices = { changeSets: () => getServerRuntime().changeSets }

/** 請求 body 的 schema（MCP 的變更集工具用同一份，`src/mcp/tools.ts`）。 */
export const openSchema = z.object({ title: z.string().max(TITLE_MAX_LENGTH * 4), targetBranch: z.string().max(1000).optional() }).strict()
export const renameSchema = z.object({ title: z.string().max(TITLE_MAX_LENGTH * 4) }).strict()
export const retargetSchema = z.object({ targetBranch: z.string().max(1000) }).strict()

function statesOf(event: H3Event): readonly ChangeSetState[] | undefined {
	const raw = getQuery(event).state
	if (raw === 'all') return undefined
	if (typeof raw === 'string' && (CHANGE_SET_STATES as readonly string[]).includes(raw)) return [raw as ChangeSetState]
	return ['open']
}

export function listChangeSetsForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	return runProjectRoute(event, async actor => ({ changeSets: await services.changeSets().list(routeParam(event, 'slug'), actor, { ...(statesOf(event) ? { states: statesOf(event) } : {}) }) }))
}

export async function openChangeSetForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	const body = await projectPayload(event, openSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => ({ changeSet: await services.changeSets().open(routeParam(event, 'slug'), body.data, actor) }), 201)
}

export function getChangeSetForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	return runProjectRoute(event, async actor => ({ changeSet: await services.changeSets().get(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor) }))
}

export async function renameChangeSetForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	const body = await projectPayload(event, renameSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => ({ changeSet: await services.changeSets().rename(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), body.data.title, actor) }))
}

export function markChangeSetReadyForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	return runProjectRoute(event, async actor => ({ changeSet: await services.changeSets().markReady(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor) }))
}

export function abandonChangeSetForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	return runProjectRoute(event, async actor => ({ changeSet: await services.changeSets().abandon(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor) }))
}

export function syncChangeSetForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	return runProjectRoute(event, async actor => ({ changeSet: await services.changeSets().sync(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor) }))
}

export async function retargetChangeSetForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	const body = await projectPayload(event, retargetSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => ({ changeSet: await services.changeSets().retarget(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), body.data, actor) }))
}

export function changeSetConflictsForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	return runProjectRoute(event, async actor => ({ conflicts: withLifecycleKeyViews(await services.changeSets().conflicts(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor)) }))
}

/**
 * 衝突的 Lifecycle 兩個版本另外附上 key 檢視（`keyView`，D352、D353）：`content` 是存放的元素格式，批次寫入收的是 key 檢視；把自己的
 * 版本寫回時直接把 `ours.keyView` 整份寫回（帶 `id`，引用不會斷）。讀不懂、不合法或不存在時是 `null`。其他種類原樣。
 */
export function withLifecycleKeyViews<T extends Readonly<{ kind: string; ours: Readonly<{ content: string | null }>; theirs: Readonly<{ content: string | null }> }>>(conflicts: readonly T[]): readonly T[] {
	return conflicts.map(conflict => conflict.kind !== LIFECYCLE_RESOURCE_KIND
		? conflict
		: { ...conflict, ours: { ...conflict.ours, keyView: lifecycleKeyViewOfFile(conflict.ours.content) }, theirs: { ...conflict.theirs, keyView: lifecycleKeyViewOfFile(conflict.theirs.content) } })
}

export const acceptTargetSchema = z.object({ path: z.string().max(1000) }).strict()

export async function acceptTargetForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	const body = await projectPayload(event, acceptTargetSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => ({ changeSet: await services.changeSets().acceptTarget(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), body.data, actor) }))
}

export function rebackupChangeSetForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	return runProjectRoute(event, async actor => ({ changeSet: await services.changeSets().rebackup(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor) }))
}

export function listChangeSetBackupsForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	return runProjectRoute(event, async actor => ({ backups: await services.changeSets().listBackups(routeParam(event, 'slug'), actor) }))
}

// ---- 核准（P0-12） ----

export type HttpApprovalServices = Readonly<{ approvals: () => ApprovalService }>

const approvalDefaults: HttpApprovalServices = { approvals: () => getServerRuntime().approvals }

const approveSchema = z.object({
	writeSequence: z.number().int().nonnegative(),
	targetGeneration: z.number().int().nonnegative(),
	headCommit: z.string().max(100).optional(),
	roleIds: z.array(z.string().max(100)).min(1).max(APPROVAL_ROLES_MAX),
}).strict()

export function changeSetApprovalsForHttp(event: H3Event, services: HttpApprovalServices = approvalDefaults) {
	return runProjectRoute(event, async actor => ({ evaluation: await services.approvals().status(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor) }))
}

export async function approveChangeSetForHttp(event: H3Event, services: HttpApprovalServices = approvalDefaults) {
	const body = await projectPayload(event, approveSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => services.approvals().approve(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), body.data, actor), 201)
}

export function withdrawApprovalForHttp(event: H3Event, services: HttpApprovalServices = approvalDefaults) {
	return runProjectRoute(event, async actor => services.approvals().withdraw(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor))
}

// ---- merge（P0-13） ----

export type HttpMergeServices = Readonly<{ merges: () => MergeService }>

const mergeDefaults: HttpMergeServices = { merges: () => getServerRuntime().merges }

const mergeSchema = z.object({}).strict()

export async function mergeChangeSetForHttp(event: H3Event, services: HttpMergeServices = mergeDefaults) {
	const body = await projectPayload(event, mergeSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => services.merges().merge(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor), 200, { countRejections: 'merge' })
}

const dismissClaimSchema = z.object({ commit: z.string().max(200) }).strict()

export async function dismissMergeClaimForHttp(event: H3Event, services: HttpMergeServices = mergeDefaults) {
	const body = await projectPayload(event, dismissClaimSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => ({ changeSet: await services.merges().dismissClaim(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), body.data, actor) }))
}

export type HttpMergeWaitServices = Readonly<{ mergeWaits: () => MergeWaits }>

const mergeWaitDefaults: HttpMergeWaitServices = { mergeWaits: () => getServerRuntime().mergeWaits }
const mergeWaitSchema = z.object({ writeSequence: z.number().int().min(0), targetGeneration: z.number().int().min(0) }).strict()

export async function startMergeWaitForHttp(event: H3Event, services: HttpMergeWaitServices = mergeWaitDefaults) {
	const body = await projectPayload(event, mergeWaitSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async (actor) => {
		const { changeSet, merged } = await services.mergeWaits().start(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), body.data, actor)
		return { changeSet, merged: merged ? { commit: merged.commit, recovered: merged.recovered } : null }
	}, 200, { countRejections: 'merge' })
}

export function cancelMergeWaitForHttp(event: H3Event, services: HttpMergeWaitServices = mergeWaitDefaults) {
	return runProjectRoute(event, async actor => ({ changeSet: await services.mergeWaits().cancel(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor) }))
}

export function restoreChangeSetBackupForHttp(event: H3Event, services: HttpChangeSetServices = defaults) {
	return runProjectRoute(event, async actor => ({ changeSet: await services.changeSets().restoreBackup(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor) }), 201)
}
