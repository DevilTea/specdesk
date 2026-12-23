import type { Kysely } from 'kysely'

import { recordAudit, type AuditActor } from '../accounts/audit'
import type { PlatformSchema } from '../database/schema'
import { lockLiveProject } from '../projects/operation-log'

/**
 * 寫入和 merge 被拒的計數表（D270 的 dogfood 統計；26 §3〔共識：D283、D456、D462、D480〕）。
 *
 * - **只記次數**：維度是原因代碼 × 日期 × 專案（D283），不記請求、訊息、資源 ID 或是誰寫的。日期是被拒當下的 UTC 日期
 *   〔推得：D462 的例子把 23:11Z、23:47Z 的被拒算在 2026-12-17〕。
 * - **原因代碼兩層都記**（D480）：回應的頂層 `code` 算一次（`detail` 是空字串的那一列）；回應的診斷裡和頂層代碼不同的診斷碼，
 *   同一次被拒裡每種另外算一次（`detail` 是那個診斷碼）。例如 `semantic.invalid_node` 底下的 `semantic.expression_invalid`、
 *   `merge.restrictions` 底下沒有通過的限制。
 * - **算哪些被拒**（D480）：寫規格內容、設定（{@link COUNTED_WRITE_TOOLS} 和對應的 HTTP 路由）、merge 和分支合併被拒，而且只算
 *   規格內容或規則造成的拒絕：頂層代碼在 {@link REJECTION_CODE_RULES} 標成 `counted` 的才算。服務不分辨寫入是不是刻意的試寫
 *   （D462 (2)）。
 * - **報表**把寫入、merge、分支合併分成三組，不合併計數（D462 (1)、D480）。
 * - 只給平台管理員看（D283、D480 只有 HTTP）：`GET /api/platform/rejection-counts`（`src/server/accounts-http.ts` 的
 *   `rejectionCountsForHttp`）。
 * - 專案刪除時計數和回填紀錄一起刪（D480，29 §7；`ProjectService.finishDelete`）。記的時候先鎖住專案那一列
 *   （`lockLiveProject`），所以不會留下對不到專案的計數。
 * - 從轉移紀錄回填（D456 (3)）：{@link RejectionCountStore.applyBackfill}，資料在 `backfills.ts`，同一份只回填一次，記進平台 audit log。
 */

/** 計數表的三組（D480）：寫入、merge、分支合併。 */
export type RejectionOperation = 'write' | 'merge' | 'branch_merge'

/**
 * 計入統計的 MCP 寫入工具（24 §1 的寫入工具分組裡、寫 Workspace 內容的工具）。變更集的生命週期、留言串、核准和 merge 以外的
 * 操作不算寫入。`tests/rejection-counts.test.ts` 檢查這組名稱就是 content.write、config.write 的寫入工具。
 */
export const COUNTED_WRITE_TOOLS: ReadonlySet<string> = new Set([
	'write_semantic_nodes',
	'update_workspace_settings',
	'upload_asset',
	'replace_asset',
	'rename_asset',
	'delete_asset',
	'restore_asset',
	'create_fixture',
	'update_fixture',
	'delete_fixture',
	'restore_fixture',
	'create_topic',
	'update_topic',
	'delete_topic',
	'restore_topic',
])

/**
 * 頂層代碼的分類（D480「只算操作自己的代碼」：只算規格內容或規則造成的拒絕）。
 * - `counted`：寫入的內容或規則沒有通過（內容不合法、合併前的限制沒有通過、expected revision 不對）。
 * - `permission`：權限（例如 Agent token 不能 merge）。
 * - `input`：輸入的格式（服務層的 `*.invalid_input`、傳輸編碼 `asset.invalid_base64`；`malformed_payload` 本來就不在這些代碼族裡）。
 * - `not_found`：找不到要寫的資源。
 * - `state`：專案、Workspace、資源或變更集的狀態（未初始化、已刪除、讀不懂、封存中、已經是最新、有開啟中的合併變更集）。
 * - `transient`：暫時的失敗或和別人競爭（push 被拒、目標一直在動、結果不明、fetch 或 push 失敗、來源已經移動）。
 * - `read`：只有讀取會回的代碼。
 *
 * 這是允許清單：只有 `counted` 的代碼才算，表上沒有的代碼一律不算。`tests/rejection-counts.test.ts` 檢查每個服務的錯誤代碼表
 * （`*_ERROR_HTTP_STATUS`）的每個代碼都在這裡分過類，新增代碼時一定要決定算不算。
 *
 * 問題的分級（21 §4〔共識：D472〕）之後寫入只拒絕 A 級（無法存放）。頂層代碼沒有變：`semantic.invalid_node` 等照樣只在內容不能存時出現，所以照樣是
 * `counted`；B 級的診斷碼（{@link RETIRED_WRITE_DIAGNOSTICS}）不再出現在寫入被拒的回應裡，改由 validate 報、擋 merge。merge 和分支合併多了一項限制
 * （`merge.new_contradiction`、`branch_merge.new_contradiction`，C 級的新已知矛盾），是 `merge.restrictions`、`branch_merge.restrictions` 底下的診斷碼，
 * 是規則造成的拒絕，照樣算。
 */
export type RejectionCodeRule = 'counted' | 'permission' | 'input' | 'not_found' | 'state' | 'transient' | 'read'

export const REJECTION_CODE_RULES: Readonly<Record<string, RejectionCodeRule>> = Object.freeze({
	// 語意節點（`SEMANTIC_BATCH_ERROR_HTTP_STATUS`）
	'semantic.invalid_batch': 'counted',
	'semantic.invalid_node': 'counted',
	'semantic.revision_conflict': 'counted',
	'semantic.node_not_found': 'not_found',
	'semantic.resource_deleted': 'state',
	'semantic.unreadable_resource': 'state',
	'semantic.rank_conflicted': 'state',
	// Workspace 設定（`WORKSPACE_SETTINGS_ERROR_HTTP_STATUS`）
	'workspace.invalid_settings': 'counted',
	'workspace.invalid_change': 'counted',
	'workspace.revision_conflict': 'counted',
	'workspace.not_initialized': 'state',
	'workspace.already_initialized': 'state',
	'workspace.settings_unreadable': 'state',
	'workspace.schema_unsupported': 'state',
	'workspace.invalid_at': 'read',
	// Asset（`ASSET_ERROR_HTTP_STATUS`）
	'asset.invalid_name': 'counted',
	'asset.invalid_media_type': 'counted',
	'asset.invalid_base64': 'input',
	'asset.empty': 'counted',
	'asset.too_large': 'counted',
	'asset.media_type_mismatch': 'counted',
	'asset.revision_conflict': 'counted',
	'asset.invalid_input': 'input',
	'asset.not_found': 'not_found',
	'asset.deleted': 'state',
	'asset.not_deleted': 'state',
	'asset.unreadable': 'state',
	// 範例資料（`FIXTURE_ERROR_HTTP_STATUS`）
	'fixture.invalid': 'counted',
	'fixture.revision_conflict': 'counted',
	'fixture.invalid_input': 'input',
	'fixture.not_found': 'not_found',
	'fixture.deleted': 'state',
	'fixture.not_deleted': 'state',
	'fixture.unreadable': 'state',
	// 主題（`TOPIC_ERROR_HTTP_STATUS`）
	'topic.invalid': 'counted',
	'topic.revision_conflict': 'counted',
	'topic.invalid_input': 'input',
	'topic.not_found': 'not_found',
	'topic.deleted': 'state',
	'topic.not_deleted': 'state',
	'topic.unreadable': 'state',
	// merge（`MERGE_ERROR_HTTP_STATUS`）
	'merge.restrictions': 'counted',
	'merge.agent_token': 'permission',
	'merge.stopped': 'state',
	'merge.push_rejected': 'transient',
	'merge.target_moving': 'transient',
	'merge.push_failed': 'transient',
	'merge.result_unknown': 'transient',
	'merge.fetch_failed': 'transient',
	'merge.checks_pending': 'transient',
	'merge.checks_unavailable': 'transient',
	'merge.changed': 'transient',
	'merge.wait_needs_session': 'permission',
	// 分支合併（`BRANCH_MERGE_ERROR_HTTP_STATUS` 的 `branch_merge.*`；`branch.*` 是建立長期分支，不是合併）
	'branch_merge.restrictions': 'counted',
	'branch_merge.agent_token': 'permission',
	'branch_merge.invalid_input': 'input',
	'branch_merge.up_to_date': 'state',
	'branch_merge.merge_change_set_open': 'state',
	'branch_merge.stopped': 'state',
	'branch_merge.source_moved': 'transient',
	'branch_merge.push_rejected': 'transient',
	'branch_merge.target_moving': 'transient',
	'branch_merge.push_failed': 'transient',
	'branch_merge.result_unknown': 'transient',
	'branch_merge.fetch_failed': 'transient',
	'branch_merge.checks_pending': 'transient',
	'branch_merge.checks_unavailable': 'transient',
})

/**
 * 診斷碼的分類（D480）：頂層代碼是 `counted` 時，還要看它底下的診斷。診斷碼列在這裡（狀態、找不到、輸入的格式）的不是規格內容
 * 或規則造成的；一次被拒的診斷全部是這些時不算。沒有列在這裡的診斷碼當成內容或規則的問題（`counted` 的頂層代碼底下，絕大多數
 * 診斷是節點、設定的內容檢查）。頂層代碼本身也會出現在診斷裡（服務沒有更細的診斷時補一條同代碼的），照
 * {@link REJECTION_CODE_RULES} 是 `counted`，所以照樣算；例外是下面標成 `input` 的 `workspace.invalid_change`：它的內容問題都帶
 * 更細的診斷碼（`workspace.unknown_module`），只剩一條同代碼診斷的是輸入的形狀（`settings.ts` 的 `invalidChange`）。
 */
export const NON_CONTENT_DIAGNOSTIC_RULES: Readonly<Record<string, Exclude<RejectionCodeRule, 'counted'>>> = Object.freeze({
	// 語意節點
	'semantic.node_not_found': 'not_found',
	'semantic.unreadable_resource': 'state',
	'semantic.resource_deleted': 'state',
	'semantic.resource_not_deleted': 'state',
	'semantic.rank_conflicted': 'state',
	// 這個 Workspace 沒有章的清單（`batch.ts` 的 `chapters`）：診斷碼就是 `semantic.invalid_batch`，只有這一處。
	'semantic.invalid_batch': 'state',
	// 主張還沒算完、算過沒有結果（D499）：不是內容的問題
	'merge.checks_pending': 'state',
	'merge.checks_unavailable': 'state',
	'branch_merge.checks_pending': 'state',
	'branch_merge.checks_unavailable': 'state',
	'validation.check_unavailable': 'state',
	// Workspace 設定
	'workspace.invalid_change': 'input',
	'workspace.not_initialized': 'state',
	'workspace.already_initialized': 'state',
	'workspace.settings_unreadable': 'state',
	'workspace.schema_unsupported': 'state',
	// 範例資料、主題
	'fixture.unreadable_resource': 'state',
	'topic.unreadable_resource': 'state',
	'topic.unreadable_folder': 'state',
})

/**
 * D472 之後不再讓寫入被拒的診斷碼（B 級的資料不一致、D 級的未完成；只列整個診斷碼都不再拒絕的，A、B 兩級共用的診斷碼不在這裡）。報表裡這些
 * `detail` 只會出現在這次修改之前的日期（或回填的資料）；比較前後的統計時要知道這一點。`tests/severity-grading.test.ts` 檢查它們不在
 * {@link NON_CONTENT_DIAGNOSTIC_RULES}（舊的計數照樣是內容的問題）。
 */
export const RETIRED_WRITE_DIAGNOSTICS: ReadonlySet<string> = new Set([
	'semantic.relation_target_kind',
	'semantic.constrains_own_parent',
	'semantic.constrains_self',
	'semantic.decision_table_guard_unanchored',
	'lifecycle.unused_event',
])

/** 各組的代碼族：報表照頂層代碼分組，算不算還要看 {@link REJECTION_CODE_RULES}。 */
const FAMILIES: Readonly<Record<RejectionOperation, readonly string[]>> = Object.freeze({
	write: Object.freeze(['semantic.', 'workspace.', 'asset.', 'fixture.', 'topic.']),
	merge: Object.freeze(['merge.']),
	branch_merge: Object.freeze(['branch_merge.']),
})

/** 頂層代碼屬於哪一組；不屬於任何一組時是 undefined。 */
export function rejectionGroupOf(code: string): RejectionOperation | undefined {
	return (Object.keys(FAMILIES) as RejectionOperation[]).find(operation => FAMILIES[operation].some(family => code.startsWith(family)))
}

export type CountedRejection = Readonly<{ code: string; details: readonly string[] }>

/** 一次被拒的回應：HTTP 狀態和 body（`project-error-body.ts` 的形狀，MCP 的錯誤結果是同一個 body）。 */
export type RefusalReply = Readonly<{ status: number; body: Readonly<Record<string, unknown>> }>

/**
 * 這次被拒要不要算進統計，算的話是哪個代碼和哪些診斷碼。只算 4xx（服務決定拒絕的），頂層代碼要屬於這個操作的那一組、而且在
 * {@link REJECTION_CODE_RULES} 是 `counted`；權限（`auth.*`）、輸入的形狀（`malformed_payload`）、專案和變更集的狀態（`project.*`、
 * `change_set.*`）本來就不在這些代碼族裡。
 */
export function countedRejection(operation: RejectionOperation, reply: RefusalReply): CountedRejection | undefined {
	if (reply.status < 400 || reply.status >= 500) return undefined
	const code = reply.body.code
	if (typeof code !== 'string' || code === '') return undefined
	if (rejectionGroupOf(code) !== operation || REJECTION_CODE_RULES[code] !== 'counted') return undefined
	const diagnostics = Array.isArray(reply.body.diagnostics) ? reply.body.diagnostics as readonly unknown[] : []
	const codes = new Set<string>()
	for (const item of diagnostics) {
		const detail = typeof item === 'object' && item !== null ? (item as { code?: unknown }).code : undefined
		if (typeof detail === 'string' && detail !== '') codes.add(detail)
	}
	// 診斷全部是狀態、找不到或輸入的格式時不算（見 {@link NON_CONTENT_DIAGNOSTIC_RULES}）。沒有診斷時照頂層代碼。
	if (codes.size > 0 && [...codes].every(detail => NON_CONTENT_DIAGNOSTIC_RULES[detail] !== undefined)) return undefined
	return Object.freeze({ code, details: Object.freeze([...codes].filter(detail => detail !== code).sort()) })
}

/** 被拒的日期：UTC 的 `YYYY-MM-DD`。 */
export function utcDay(at: number): string {
	return new Date(at).toISOString().slice(0, 10)
}

/** 計數的代碼和診斷碼的形狀（回填資料用同一個檢查）。 */
const CODE_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/iu
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u

/** 一筆回填：某一天、某個代碼被拒幾次，以及其中各個診斷碼出現幾次。 */
export type RejectionBackfillRow = Readonly<{ date: string; code: string; count: number; details?: Readonly<Record<string, number>> }>

/** 一份回填：名稱不重複，同一份只回填一次（{@link RejectionCountStore.applyBackfill}）。 */
export type RejectionBackfill = Readonly<{ id: string; description: string; rows: readonly RejectionBackfillRow[] }>

/** 報表的一列：某一天、某個專案、某個代碼被拒的次數，和它底下各個診斷碼的次數。 */
export type RejectionReportRow = Readonly<{
	date: string
	project: Readonly<{ id: string; slug: string | null; name: string | null }>
	code: string
	count: number
	details: readonly Readonly<{ code: string; count: number }>[]
}>

/** 報表：寫入、merge、分支合併分成三組（D462 (1)、D480）。 */
export type RejectionReport = Readonly<{ writes: readonly RejectionReportRow[]; merges: readonly RejectionReportRow[]; branchMerges: readonly RejectionReportRow[] }>

/** 一份回填在資料庫裡的狀態：還沒加過，或已經加到哪個專案、什麼時候。 */
export type BackfillState
	= | Readonly<{ status: 'not_applied' }>
		| Readonly<{ status: 'already_applied'; projectId: string; appliedAt: number }>

export type BackfillResult = Readonly<{ status: 'applied'; rows: number }> | Extract<BackfillState, Readonly<{ status: 'already_applied' }>>

export class RejectionBackfillError extends Error {}

/** 檢查一份回填的資料；不合法時丟出 {@link RejectionBackfillError}。 */
export function checkRejectionBackfill(backfill: RejectionBackfill): void {
	const problems: string[] = []
	if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(backfill.id)) problems.push(`the name ${JSON.stringify(backfill.id)} is not lowercase letters, digits and -`)
	const seen = new Set<string>()
	for (const [index, row] of backfill.rows.entries()) {
		if (!DAY_PATTERN.test(row.date) || utcDay(Date.parse(`${row.date}T00:00:00Z`)) !== row.date) problems.push(`row ${index}: ${JSON.stringify(row.date)} is not a date such as 2026-12-17`)
		if (!CODE_PATTERN.test(row.code) || REJECTION_CODE_RULES[row.code] !== 'counted') problems.push(`row ${index}: ${JSON.stringify(row.code)} is not a code the rejection counts keep`)
		if (!Number.isSafeInteger(row.count) || row.count < 1) problems.push(`row ${index}: the count is not a positive whole number`)
		const key = `${row.date} ${row.code}`
		if (seen.has(key)) problems.push(`row ${index}: ${row.code} on ${row.date} is listed twice`)
		seen.add(key)
		for (const [detail, count] of Object.entries(row.details ?? {})) {
			if (!CODE_PATTERN.test(detail) || detail === row.code) problems.push(`row ${index}: ${JSON.stringify(detail)} is not a diagnostic code other than the code`)
			if (!Number.isSafeInteger(count) || count < 1 || count > row.count) problems.push(`row ${index}: ${detail} is counted ${count} times, outside 1 to ${row.count}`)
		}
	}
	if (problems.length > 0) throw new RejectionBackfillError(`The backfill ${backfill.id} is not valid: ${problems.join('; ')}.`)
}

type CountKey = Readonly<{ projectId: string; day: string; code: string; detail: string }>

async function increment(db: Kysely<PlatformSchema>, key: CountKey, by: number): Promise<void> {
	await db.insertInto('rejection_counts')
		.values({ project_id: key.projectId, day: key.day, code: key.code, detail: key.detail, count: by })
		.onConflict(conflict => conflict.columns(['project_id', 'day', 'code', 'detail']).doUpdateSet(eb => ({ count: eb(eb.ref('rejection_counts.count'), '+', by) })))
		.execute()
}

const compareText = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0

export class RejectionCountStore {
	readonly #db: Kysely<PlatformSchema>
	readonly #now: () => number

	constructor(options: Readonly<{ db: Kysely<PlatformSchema>; now?: () => number }>) {
		this.#db = options.db
		this.#now = options.now ?? Date.now
	}

	/**
	 * 記下一次被拒：頂層代碼加 1，每個不同的診斷碼各加 1，在同一個交易裡。專案用 ID 或 slug 指定（HTTP 的路由兩種都收，
	 * 和 `ProjectService` 找專案的方式相同）。先鎖住專案那一列：專案不存在或正在刪除時不記，回傳 false。
	 */
	async record(idOrSlug: string, rejection: CountedRejection, at: number = this.#now()): Promise<boolean> {
		if (idOrSlug === '') return false
		const day = utcDay(at)
		return this.#db.transaction().execute(async (trx) => {
			const project = await trx.selectFrom('projects').select('id').where(eb => eb.or([eb('id', '=', idOrSlug), eb('slug', '=', idOrSlug)])).executeTakeFirst()
			if (!project || !await lockLiveProject(trx, project.id)) return false
			await increment(trx, { projectId: project.id, day, code: rejection.code, detail: '' }, 1)
			for (const detail of new Set(rejection.details)) {
				if (detail !== '' && detail !== rejection.code) await increment(trx, { projectId: project.id, day, code: rejection.code, detail }, 1)
			}
			return true
		})
	}

	/** 整張計數表，寫入、merge、分支合併分開；依日期、專案、代碼排列。 */
	async report(): Promise<RejectionReport> {
		const rows = await this.#db.selectFrom('rejection_counts')
			.leftJoin('projects', 'projects.id', 'rejection_counts.project_id')
			.select(['rejection_counts.project_id', 'rejection_counts.day', 'rejection_counts.code', 'rejection_counts.detail', 'rejection_counts.count', 'projects.slug', 'projects.name'])
			.execute()
		type Group = { date: string; project: { id: string; slug: string | null; name: string | null }; code: string; count: number; details: { code: string; count: number }[] }
		const groups = new Map<string, Group>()
		for (const row of rows) {
			const key = JSON.stringify([row.day, row.project_id, row.code])
			let group = groups.get(key)
			if (!group) {
				group = { date: row.day, project: { id: row.project_id, slug: row.slug ?? null, name: row.name ?? null }, code: row.code, count: 0, details: [] }
				groups.set(key, group)
			}
			if (row.detail === '') group.count += Number(row.count)
			else group.details.push({ code: row.detail, count: Number(row.count) })
		}
		const sorted = [...groups.values()].sort((left, right) =>
			compareText(left.date, right.date) || compareText(left.project.slug ?? left.project.id, right.project.slug ?? right.project.id) || compareText(left.project.id, right.project.id) || compareText(left.code, right.code))
		const frozen = sorted.map(group => Object.freeze({ ...group, project: Object.freeze(group.project), details: Object.freeze(group.details.sort((left, right) => compareText(left.code, right.code)).map(item => Object.freeze(item))) }))
		const of = (operation: RejectionOperation) => Object.freeze(frozen.filter(group => (rejectionGroupOf(group.code) ?? 'write') === operation))
		return Object.freeze({ writes: of('write'), merges: of('merge'), branchMerges: of('branch_merge') })
	}

	/** 一份回填加過了沒有（`--dry-run` 用，不改任何東西）。 */
	async backfillState(id: string): Promise<BackfillState> {
		const existing = await this.#db.selectFrom('rejection_count_backfills').selectAll().where('id', '=', id).executeTakeFirst()
		return existing ? Object.freeze({ status: 'already_applied', projectId: existing.project_id, appliedAt: Number(existing.applied_at) }) : Object.freeze({ status: 'not_applied' })
	}

	/**
	 * 把一份回填加進計數表（D456 (3)）。同一份已經回填過（不論回填到哪個專案）時什麼都不改，回傳 `already_applied`；回填的紀錄、
	 * 計數和平台 audit log 的 `project.rejection_backfill_applied` 在同一個交易裡，所以重複執行、同時執行都只會加一次。專案不存在或
	 * 正在刪除時丟出 {@link RejectionBackfillError}。
	 */
	async applyBackfill(backfill: RejectionBackfill, projectId: string, actor: AuditActor): Promise<BackfillResult> {
		checkRejectionBackfill(backfill)
		const now = this.#now()
		return this.#db.transaction().execute(async (trx) => {
			if (!await lockLiveProject(trx, projectId)) throw new RejectionBackfillError(`The project ${projectId} does not exist or is being deleted.`)
			const marked = await trx.insertInto('rejection_count_backfills')
				.values({ id: backfill.id, project_id: projectId, applied_at: now })
				.onConflict(conflict => conflict.column('id').doNothing())
				.executeTakeFirst()
			if (Number(marked.numInsertedOrUpdatedRows ?? 0) !== 1) {
				const existing = await trx.selectFrom('rejection_count_backfills').selectAll().where('id', '=', backfill.id).executeTakeFirstOrThrow()
				return Object.freeze({ status: 'already_applied', projectId: existing.project_id, appliedAt: Number(existing.applied_at) }) satisfies BackfillResult
			}
			let rejections = 0
			for (const row of backfill.rows) {
				rejections += row.count
				await increment(trx, { projectId, day: row.date, code: row.code, detail: '' }, row.count)
				for (const [detail, count] of Object.entries(row.details ?? {})) await increment(trx, { projectId, day: row.date, code: row.code, detail }, count)
			}
			await recordAudit(trx, { actor, action: 'project.rejection_backfill_applied', projectId, target: { kind: 'project', id: projectId }, details: { backfill: backfill.id, rows: backfill.rows.length, rejections } }, now)
			return Object.freeze({ status: 'applied', rows: backfill.rows.length }) satisfies BackfillResult
		})
	}
}
