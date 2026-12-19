import type { Kysely } from 'kysely'

import type { PlatformSchema } from '../database/schema'

/**
 * 寫入和 merge 被拒的計數表（D270 的 dogfood 統計；26 §3〔共識：D283、D456、D462〕）。
 *
 * - **只記次數**：維度是原因代碼 × 日期 × 專案（D283），不記請求、訊息、資源 ID 或是誰寫的。日期是被拒當下的 UTC 日期
 *   〔推得：D462 的例子把 23:11Z、23:47Z 的被拒算在 2026-12-17〕。
 * - **原因代碼**：回應的頂層 `code` 算一次（`detail` 是空字串的那一列）；回應的診斷裡和頂層代碼不同的診斷碼，同一次被拒裡每種另外
 *   算一次（`detail` 是那個診斷碼）。例如 `semantic.invalid_node` 底下的 `semantic.expression_invalid`、`merge.restrictions` 底下沒有
 *   通過的限制。
 * - **算哪些被拒**由 {@link countedRejection} 決定：寫入工具被拒（{@link COUNTED_WRITE_TOOLS} 和對應的 HTTP 路由）和 merge 被拒
 *   （D462 (1)），代碼屬於那個操作自己的代碼族、HTTP 狀態是 4xx。服務不分辨寫入是不是刻意的試寫（D462 (2)）。
 * - **報表**把 `merge.*` 和寫入的代碼分開列，不合併計數（D462 (1)）。
 * - 只給平台管理員看（D283）：`GET /api/platform/rejection-counts`（`src/server/rejection-counts-http.ts`）。
 * - 從轉移紀錄回填（D456 (3)）：{@link RejectionCountStore.applyBackfill}，資料在 `backfills.ts`，同一份只回填一次。
 */

export type RejectionOperation = 'write' | 'merge'

/**
 * 計入統計的 MCP 寫入工具（24 §1 的寫入工具分組裡、寫 Workspace 內容的工具）。變更集的生命週期、留言串、核准和 merge 以外的
 * 操作不算寫入。`tests/rejection-counts.test.ts` 檢查每個名稱都是存在、不是唯讀的工具。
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

/** 寫入被拒時算進統計的代碼族：寫入的內容被服務的檢查拒絕（語意節點、Workspace 設定、Asset、範例資料、主題）。 */
export const WRITE_REJECTION_FAMILIES: readonly string[] = Object.freeze(['semantic.', 'workspace.', 'asset.', 'fixture.', 'topic.'])

/** merge 被拒時算進統計的代碼族。 */
export const MERGE_REJECTION_FAMILY = 'merge.'

/** merge 的結果不明（之後照遠端 Git 確定，23 §5 第 5 點），不是被拒。 */
const NOT_A_MERGE_REFUSAL: ReadonlySet<string> = new Set(['merge.result_unknown'])

export type CountedRejection = Readonly<{ code: string; details: readonly string[] }>

/** 一次被拒的回應：HTTP 狀態和 body（`project-error-body.ts` 的形狀，MCP 的錯誤結果是同一個 body）。 */
export type RefusalReply = Readonly<{ status: number; body: Readonly<Record<string, unknown>> }>

/**
 * 這次被拒要不要算進統計，算的話是哪個代碼和哪些診斷碼。只算服務決定拒絕的（4xx），不算失敗（5xx、`persistence.busy`）；
 * 代碼要是那個操作自己的代碼族，所以權限（`auth.*`）、輸入的形狀（`malformed_payload`）、專案和變更集的狀態（`project.*`、
 * `change_set.*`）不算，報表也就能只靠代碼分出 merge 和寫入（D462 (1)）。
 */
export function countedRejection(operation: RejectionOperation, reply: RefusalReply): CountedRejection | undefined {
	if (reply.status < 400 || reply.status >= 500) return undefined
	const code = reply.body.code
	if (typeof code !== 'string' || code === '') return undefined
	const counted = operation === 'merge'
		? code.startsWith(MERGE_REJECTION_FAMILY) && !NOT_A_MERGE_REFUSAL.has(code)
		: WRITE_REJECTION_FAMILIES.some(family => code.startsWith(family))
	if (!counted) return undefined
	const diagnostics = Array.isArray(reply.body.diagnostics) ? reply.body.diagnostics as readonly unknown[] : []
	const details = new Set<string>()
	for (const item of diagnostics) {
		const detail = typeof item === 'object' && item !== null ? (item as { code?: unknown }).code : undefined
		if (typeof detail === 'string' && detail !== '' && detail !== code) details.add(detail)
	}
	return Object.freeze({ code, details: Object.freeze([...details].sort()) })
}

/** 被拒的日期：UTC 的 `YYYY-MM-DD`。 */
export function utcDay(at: number): string {
	return new Date(at).toISOString().slice(0, 10)
}

/** 計數的代碼和診斷碼的形狀（回填資料用同一個檢查）。 */
const CODE_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/iu
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u

/** 一筆回填：某一天、某個代碼被拒幾次，以及其中各個診斷碼出現幾次（紀錄有寫的才填）。 */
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

/** 報表：`merge.*` 和寫入分開列（D462 (1)）。 */
export type RejectionReport = Readonly<{ writes: readonly RejectionReportRow[]; merges: readonly RejectionReportRow[] }>

export type BackfillResult
	= | Readonly<{ status: 'applied'; rows: number }>
		| Readonly<{ status: 'already_applied'; projectId: string; appliedAt: number }>

export class RejectionBackfillError extends Error {}

/** 檢查一份回填的資料；不合法時丟出 {@link RejectionBackfillError}。 */
export function checkRejectionBackfill(backfill: RejectionBackfill): void {
	const problems: string[] = []
	if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(backfill.id)) problems.push(`the name ${JSON.stringify(backfill.id)} is not lowercase letters, digits and -`)
	const seen = new Set<string>()
	for (const [index, row] of backfill.rows.entries()) {
		if (!DAY_PATTERN.test(row.date) || utcDay(Date.parse(`${row.date}T00:00:00Z`)) !== row.date) problems.push(`row ${index}: ${JSON.stringify(row.date)} is not a date such as 2026-12-17`)
		if (!CODE_PATTERN.test(row.code)) problems.push(`row ${index}: ${JSON.stringify(row.code)} is not a code`)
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
		.onConflict(conflict => conflict.columns(['project_id', 'day', 'code', 'detail']).doUpdateSet(eb => ({ count: eb('rejection_counts.count', '+', by) })))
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

	/** 記下一次被拒：頂層代碼加 1，每個不同的診斷碼各加 1，在同一個交易裡。 */
	async record(projectId: string, rejection: CountedRejection, at: number = this.#now()): Promise<void> {
		const day = utcDay(at)
		await this.#db.transaction().execute(async (trx) => {
			await increment(trx, { projectId, day, code: rejection.code, detail: '' }, 1)
			for (const detail of new Set(rejection.details)) {
				if (detail !== '' && detail !== rejection.code) await increment(trx, { projectId, day, code: rejection.code, detail }, 1)
			}
		})
	}

	/** 用 slug 找專案再記（HTTP 的路由只有 slug）；找不到專案時不記，回傳 false。 */
	async recordForSlug(slug: string, rejection: CountedRejection, at: number = this.#now()): Promise<boolean> {
		const project = await this.#db.selectFrom('projects').select('id').where('slug', '=', slug).executeTakeFirst()
		if (!project) return false
		await this.record(project.id, rejection, at)
		return true
	}

	/** 整張計數表，`merge.*` 和寫入分開；依日期、專案、代碼排列。 */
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
		return Object.freeze({
			writes: Object.freeze(frozen.filter(group => !group.code.startsWith(MERGE_REJECTION_FAMILY))),
			merges: Object.freeze(frozen.filter(group => group.code.startsWith(MERGE_REJECTION_FAMILY))),
		})
	}

	/**
	 * 把一份回填加進計數表（D456 (3)）。同一份已經回填過（不論回填到哪個專案）時什麼都不改，回傳 `already_applied`；回填的紀錄和
	 * 計數在同一個交易裡，所以重複執行、同時執行都只會加一次。
	 */
	async applyBackfill(backfill: RejectionBackfill, projectId: string): Promise<BackfillResult> {
		checkRejectionBackfill(backfill)
		const now = this.#now()
		return this.#db.transaction().execute(async (trx) => {
			const marked = await trx.insertInto('rejection_count_backfills')
				.values({ id: backfill.id, project_id: projectId, applied_at: now })
				.onConflict(conflict => conflict.column('id').doNothing())
				.executeTakeFirst()
			if (Number(marked.numInsertedOrUpdatedRows ?? 0) !== 1) {
				const existing = await trx.selectFrom('rejection_count_backfills').selectAll().where('id', '=', backfill.id).executeTakeFirstOrThrow()
				return Object.freeze({ status: 'already_applied', projectId: existing.project_id, appliedAt: Number(existing.applied_at) }) satisfies BackfillResult
			}
			for (const row of backfill.rows) {
				await increment(trx, { projectId, day: row.date, code: row.code, detail: '' }, row.count)
				for (const [detail, count] of Object.entries(row.details ?? {})) await increment(trx, { projectId, day: row.date, code: row.code, detail }, count)
			}
			return Object.freeze({ status: 'applied', rows: backfill.rows.length }) satisfies BackfillResult
		})
	}
}
