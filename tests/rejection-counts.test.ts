import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import signInRoute from '../server/api/auth/sign-in.post'
import rejectionCountsRoute from '../server/api/platform/rejection-counts.get'
import { runProjectCommand } from '../src/cli/projects'
import { createSpecdeskMcpHttpHandler, mcpAuthInfo } from '../src/mcp/server'
import { MCP_TOOLS, type McpCallContext, type McpServices, type McpTool } from '../src/mcp/tools'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { BRANCH_MERGE_ERROR_HTTP_STATUS, BranchMergeError } from '../src/platform/change-sets/branch-merges'
import { MERGE_ERROR_HTTP_STATUS, MergeError } from '../src/platform/change-sets/merge'
import { ProjectError } from '../src/platform/projects/service'
import { findRejectionBackfill, REJECTION_BACKFILLS } from '../src/platform/rejections/backfills'
import { queryAudit } from '../src/platform/accounts/audit'
import { checkRejectionBackfill, COUNTED_WRITE_TOOLS, countedRejection, NON_CONTENT_DIAGNOSTIC_RULES, REJECTION_CODE_RULES, RejectionBackfillError, rejectionGroupOf, RejectionCountStore, type RejectionBackfill } from '../src/platform/rejections/counts'
import { SEMANTIC_BATCH_ERROR_HTTP_STATUS, SemanticBatchError } from '../src/platform/semantic/batch'
import { WORKSPACE_SETTINGS_ERROR_HTTP_STATUS } from '../src/platform/workspace/settings'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectService, getRejectionCountStore, resetProjectService } from '../src/server/platform-projects'
import { projectErrorReply } from '../src/server/project-error-body'
import { ASSET_ERROR_HTTP_STATUS } from '../src/server/projects/assets'
import { FIXTURE_ERROR_HTTP_STATUS } from '../src/server/projects/fixtures'
import { TOPIC_ERROR_HTTP_STATUS } from '../src/server/projects/topics'
import { countRefusal, settleRefusalCounts, settleRefusalCountsForShutdown } from '../src/server/rejection-counts'
import { onServerShutdown, runServerShutdown } from '../src/server/shutdown'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, RUNS_SQLITE, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'

// 驗收依據：26 §3「收集方式」〔共識：D283〕：服務在資料庫記一張計數表，只記「被拒原因代碼 × 日期 × 專案」，不記內容；只給平台管理者看。
// 「算哪些被拒」〔共識：D462〕：(1) merge 被拒（例如 409 `merge.restrictions`）也記，報表把 `merge.*` 和寫入分開列、不合併計數；(2) 服務
// 不分辨刻意的試寫。D456 (3)：轉移期間的被拒從 spec-migration-record.md §4.1 回填；D462：回填不算刻意的試寫、merge 被拒照回填，
// 2026-12-17 是寫入被拒 4 次、merge 被拒 2 次。29 §5（D120）：SQLite 和 PostgreSQL 都要。
// D480（owner 2026-12-19）：算「寫規格內容、設定和 merge」，分支合併也記、報表另列一組；「只算操作自己的代碼」：只算規格內容或規則造成的
// 拒絕，權限、狀態、找不到、暫時的失敗或競爭都不算；原因代碼「兩層都記」；讀取「先只有 HTTP」；專案刪除時計數「一起刪」。

const DAY_MS = 24 * 60 * 60 * 1000

/** 直接放一個專案的列：計數表只需要專案的 ID 和 slug。 */
async function insertProject(database: PlatformDatabase, slug: string): Promise<string> {
	const id = randomUUID()
	const now = Date.now()
	await database.db.insertInto('projects').values({ id, slug, name: `專案 ${slug}`, phase: 'ready', archived_at: null, credentials_failed_at: null, deleting_at: null, created_by: null, created_at: now, updated_at: now }).execute()
	return id
}

type RejectionOperationName = 'write' | 'merge' | 'branch_merge'

const refusal = (status: number, code: string, diagnostics: readonly string[] = []) => ({ status, body: { status: 'invalid', code, message: 'refused', diagnostics: diagnostics.map(item => ({ code: item, path: '/', message: 'x' })) } })

describe('which refusals are counted (D283, D462)', () => {
	it.runIf(RUNS_SQLITE)('counts only refusals caused by the content or a rule, each in its own group (D480)', () => {
		// 寫入：內容或規則沒有通過，4xx。
		expect(countedRejection('write', refusal(400, 'semantic.invalid_node', ['semantic.expression_invalid', 'semantic.expression_invalid', 'semantic.step_value_invalid']))).toEqual({ code: 'semantic.invalid_node', details: ['semantic.expression_invalid', 'semantic.step_value_invalid'] })
		expect(countedRejection('write', refusal(409, 'semantic.revision_conflict', ['semantic.revision_conflict']))).toEqual({ code: 'semantic.revision_conflict', details: [] })
		for (const code of ['semantic.invalid_batch', 'workspace.invalid_settings', 'workspace.invalid_change', 'asset.too_large', 'asset.revision_conflict', 'fixture.invalid', 'topic.invalid'])
			expect(countedRejection('write', refusal(400, code))?.code, code).toBe(code)
		// merge 和分支合併：合併前的限制沒有通過。
		expect(countedRejection('merge', refusal(409, 'merge.restrictions', ['merge.approvals', 'approval.category_unsatisfied']))).toEqual({ code: 'merge.restrictions', details: ['approval.category_unsatisfied', 'merge.approvals'] })
		expect(countedRejection('branch_merge', refusal(409, 'branch_merge.restrictions', ['merge.conflicts']))).toEqual({ code: 'branch_merge.restrictions', details: ['merge.conflicts'] })
		// owner 舉的不算：登入、權限、輸入格式、變更集不存在；權限（agent token）、狀態、找不到、暫時的失敗或競爭。
		const notCounted: readonly (readonly [RejectionOperationName, number, string])[] = [
			['write', 401, 'auth.required'], ['write', 403, 'auth.scope_denied'], ['write', 400, 'malformed_payload'], ['write', 404, 'change_set.not_found'],
			['write', 409, 'project.archived'], ['write', 409, 'change_set.closed'], ['write', 503, 'persistence.busy'], ['write', 500, 'request.internal_error'],
			['write', 409, 'workspace.not_initialized'], ['write', 409, 'workspace.schema_unsupported'], ['write', 409, 'workspace.settings_unreadable'],
			['write', 422, 'asset.unreadable'], ['write', 422, 'fixture.unreadable'], ['write', 422, 'topic.unreadable'], ['write', 409, 'semantic.unreadable_resource'],
			['write', 404, 'semantic.node_not_found'], ['write', 404, 'asset.not_found'], ['write', 404, 'fixture.not_found'], ['write', 404, 'topic.not_found'], ['write', 404, 'workspace.partition_not_found'],
			['write', 400, 'asset.invalid_input'], ['write', 400, 'asset.invalid_base64'], ['write', 409, 'workspace.module_disabled'],
			['merge', 403, 'merge.agent_token'], ['merge', 409, 'merge.stopped'], ['merge', 409, 'merge.target_moving'], ['merge', 409, 'merge.push_rejected'], ['merge', 409, 'merge.result_unknown'], ['merge', 502, 'merge.fetch_failed'],
			['branch_merge', 403, 'branch_merge.agent_token'], ['branch_merge', 409, 'branch_merge.stopped'], ['branch_merge', 409, 'branch_merge.up_to_date'], ['branch_merge', 409, 'branch_merge.source_moved'], ['branch_merge', 409, 'branch_merge.result_unknown'], ['branch_merge', 400, 'branch_merge.invalid_input'],
			// 別組的代碼不算進這一組。
			['write', 409, 'merge.restrictions'], ['merge', 400, 'semantic.invalid_node'], ['merge', 409, 'branch_merge.restrictions'], ['branch_merge', 409, 'merge.restrictions'],
		]
		for (const [operation, status, code] of notCounted) expect(countedRejection(operation, refusal(status, code)), `${operation} ${code}`).toBeUndefined()
		// 狀態碼不是 4xx 時，代碼對了也不算。
		expect(countedRejection('write', refusal(500, 'semantic.invalid_node'))).toBeUndefined()
		// 媒體類型的寫法不對算內容（D480 第二輪審查：只有傳輸編碼 base64 算輸入格式）。
		expect(countedRejection('write', refusal(400, 'asset.invalid_media_type', ['asset.invalid_media_type']))?.code).toBe('asset.invalid_media_type')
	})

	it.runIf(RUNS_SQLITE)('does not count a refusal whose diagnostics are all about state, a missing resource or the input format (D480)', () => {
		// semantic.invalid_batch 只帶讀不懂的名詞檔（`batch.ts` 的 resolveKeys）、沒有章的清單（`chapters`）、expectedRevisions 指到不存在的 ID。
		for (const diagnostics of [['semantic.unreadable_resource'], ['semantic.invalid_batch'], ['semantic.node_not_found'], ['semantic.node_not_found', 'semantic.unreadable_resource']])
			expect(countedRejection('write', refusal(400, 'semantic.invalid_batch', diagnostics)), diagnostics.join()).toBeUndefined()
		// workspace.invalid_change 只有同代碼的診斷（服務補的）：輸入的形狀。
		expect(countedRejection('write', refusal(400, 'workspace.invalid_change', ['workspace.invalid_change']))).toBeUndefined()
		// 只要有一個內容或規則的診斷就算；不算的診斷碼照樣記成細項。
		expect(countedRejection('write', refusal(400, 'semantic.invalid_batch', ['semantic.node_not_found', 'semantic.alias_undefined']))).toEqual({ code: 'semantic.invalid_batch', details: ['semantic.alias_undefined', 'semantic.node_not_found'] })
		expect(countedRejection('write', refusal(400, 'workspace.invalid_change', ['workspace.unknown_module']))).toEqual({ code: 'workspace.invalid_change', details: ['workspace.unknown_module'] })
		// 服務沒有更細的診斷、只補一條同代碼的：照頂層代碼算。
		for (const code of ['asset.empty', 'fixture.invalid', 'semantic.revision_conflict', 'merge.restrictions'])
			expect(countedRejection(rejectionGroupOf(code)!, refusal(400, code, [code]))?.code, code).toBe(code)
		// 算的頂層代碼不在不算的診斷碼裡，否則服務補的同代碼診斷會讓它不算；例外只有上面說明的兩個。
		const counted = Object.entries(REJECTION_CODE_RULES).filter(([, rule]) => rule === 'counted').map(([code]) => code)
		expect(counted.filter(code => NON_CONTENT_DIAGNOSTIC_RULES[code] !== undefined).sort()).toEqual(['semantic.invalid_batch', 'workspace.invalid_change'])
	})

	it.runIf(RUNS_SQLITE)('has decided, for every code the write, merge and branch merge services answer, whether it is counted (D480)', () => {
		// 允許清單：服務的錯誤代碼表裡的每個代碼都分過類，新增的代碼要先決定算不算。
		const codes = [SEMANTIC_BATCH_ERROR_HTTP_STATUS, WORKSPACE_SETTINGS_ERROR_HTTP_STATUS, ASSET_ERROR_HTTP_STATUS, FIXTURE_ERROR_HTTP_STATUS, TOPIC_ERROR_HTTP_STATUS, MERGE_ERROR_HTTP_STATUS]
			.flatMap(table => Object.keys(table))
			.concat(Object.keys(BRANCH_MERGE_ERROR_HTTP_STATUS).filter(code => code.startsWith('branch_merge.')))
		expect(codes.filter(code => REJECTION_CODE_RULES[code] === undefined)).toEqual([])
		expect(Object.keys(REJECTION_CODE_RULES).filter(code => !codes.includes(code))).toEqual([])
		// 算的代碼都是 4xx，而且各自屬於一組。
		const statuses: Record<string, number> = Object.assign({}, SEMANTIC_BATCH_ERROR_HTTP_STATUS, WORKSPACE_SETTINGS_ERROR_HTTP_STATUS, ASSET_ERROR_HTTP_STATUS, FIXTURE_ERROR_HTTP_STATUS, TOPIC_ERROR_HTTP_STATUS, MERGE_ERROR_HTTP_STATUS, BRANCH_MERGE_ERROR_HTTP_STATUS)
		const counted = Object.entries(REJECTION_CODE_RULES).filter(([, rule]) => rule === 'counted').map(([code]) => code)
		for (const code of counted) {
			expect(statuses[code], code).toBeGreaterThanOrEqual(400)
			expect(statuses[code], code).toBeLessThan(500)
			expect(rejectionGroupOf(code), code).toBeDefined()
		}
		expect(counted.filter(code => rejectionGroupOf(code) !== 'write')).toEqual(['merge.restrictions', 'branch_merge.restrictions'])
	})

	it.runIf(RUNS_SQLITE)('lists only MCP tools that exist and write (24 §1 write tools), and every Workspace content writer among them', () => {
		const byName = new Map(MCP_TOOLS.map(tool => [tool.name, tool]))
		for (const name of COUNTED_WRITE_TOOLS) {
			expect(byName.get(name), name).toBeDefined()
			expect(byName.get(name)!.readOnly, name).toBe(false)
		}
		// 寫 Workspace 內容（`content.write`、`config.write`）的工具剛好是這份清單；其他不是唯讀的工具是變更集和留言串的操作。
		const writers = MCP_TOOLS.filter(tool => !tool.readOnly && (tool.operation === 'content.write' || tool.operation === 'config.write')).map(tool => tool.name)
		expect(new Set(writers)).toEqual(COUNTED_WRITE_TOOLS)
		expect(new Set(MCP_TOOLS.filter(tool => !tool.readOnly && !COUNTED_WRITE_TOOLS.has(tool.name)).map(tool => tool.operation))).toEqual(new Set(['changeset.manage', 'content.comment']))
	})

	it.runIf(RUNS_SQLITE)('checks a backfill before adding it', () => {
		const good: RejectionBackfill = { id: 'x-1', description: 'test', rows: [{ date: '2026-12-17', code: 'semantic.invalid_node', count: 2, details: { 'semantic.expression_invalid': 1 } }] }
		expect(() => checkRejectionBackfill(good)).not.toThrow()
		for (const rows of [
			[{ date: '2026-02-30', code: 'semantic.invalid_node', count: 1 }],
			[{ date: '2026-12-17', code: 'not a code', count: 1 }],
			[{ date: '2026-12-17', code: 'semantic.invalid_node', count: 0 }],
			[{ date: '2026-12-17', code: 'semantic.invalid_node', count: 1 }, { date: '2026-12-17', code: 'semantic.invalid_node', count: 1 }],
			[{ date: '2026-12-17', code: 'semantic.invalid_node', count: 1, details: { 'semantic.expression_invalid': 2 } }],
			// 不算的代碼不能回填。
			[{ date: '2026-12-17', code: 'merge.agent_token', count: 1 }],
		])
			expect(() => checkRejectionBackfill({ ...good, rows }), JSON.stringify(rows)).toThrow(RejectionBackfillError)
		for (const backfill of REJECTION_BACKFILLS) expect(() => checkRejectionBackfill(backfill)).not.toThrow()
	})

	it.runIf(RUNS_SQLITE)('backfills the migration record: 4 refused writes and 2 refused merges on 2026-12-17, without the 3 deliberate tries (D456 (3), D462)', () => {
		const backfill = findRejectionBackfill('spec-migration-2026-12-17')!
		const total = (merge: boolean) => backfill.rows.filter(row => row.code.startsWith('merge.') === merge).reduce((sum, row) => sum + row.count, 0)
		expect(total(false)).toBe(4)
		expect(total(true)).toBe(2)
		expect(backfill.rows.every(row => row.date === '2026-12-17')).toBe(true)
		// 刻意的試寫的三個診斷碼（13:30:43–13:30:59）不在回填裡。
		const codes = backfill.rows.flatMap(row => [row.code, ...Object.keys(row.details ?? {})])
		for (const deliberate of ['semantic.batch_conflicting_operations', 'semantic.main_scenario_kind', 'semantic.invalid_batch']) expect(codes).not.toContain(deliberate)
		// 23:47:39 的 semantic.expression_invalid 是真的被拒，13:30:43 同一個代碼的試寫不回填：只算 1 次。
		expect(backfill.rows.find(row => row.code === 'semantic.invalid_node')?.details?.['semantic.expression_invalid']).toBe(1)
		// merge 被拒的診斷碼照紀錄寫的原因：16:57:37 Story 檔案衝突、23:11:56 Rule 不在影響確認串裡。
		expect(backfill.rows.find(row => row.code === 'merge.restrictions')?.details).toEqual({ 'merge.conflicts': 1, 'merge.impact_confirmations': 1 })
	})
})

describe.each(TEST_DATABASE_KINDS)('the rejection count table on %s (D283, D462, D456)', (kind) => {
	let database: TestDatabaseTarget
	let db: PlatformDatabase

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		db = await database.open()
		await migrateToLatest(db, PLATFORM_MIGRATIONS)
	})

	afterAll(async () => {
		await database.dispose()
	})

	it('keeps only a count per reason code, UTC date and project: no content (D283)', async () => {
		const project = await insertProject(db, `counts-${kind}`)
		const other = await insertProject(db, `other-${kind}`)
		const store = new RejectionCountStore({ db: db.db })
		const night = Date.parse('2026-12-17T23:59:59.999Z')
		await store.record(project, { code: 'semantic.invalid_node', details: ['semantic.expression_invalid'] }, night)
		await store.record(project, { code: 'semantic.invalid_node', details: ['semantic.step_value_invalid', 'semantic.expression_invalid'] }, night - 1000)
		await store.record(project, { code: 'semantic.invalid_node', details: [] }, night + 1)
		await store.record(other, { code: 'semantic.invalid_node', details: [] }, night)
		await store.record(project, { code: 'merge.restrictions', details: ['merge.approvals'] }, night)
		await store.record(project, { code: 'branch_merge.restrictions', details: ['merge.conflicts'] }, night)
		const report = await store.report()
		const mine = (rows: typeof report.writes) => rows.filter(row => row.project.id === project)
		expect(mine(report.writes)).toEqual([
			{ date: '2026-12-17', project: { id: project, slug: `counts-${kind}`, name: `專案 counts-${kind}` }, code: 'semantic.invalid_node', count: 2, details: [{ code: 'semantic.expression_invalid', count: 2 }, { code: 'semantic.step_value_invalid', count: 1 }] },
			{ date: '2026-12-18', project: { id: project, slug: `counts-${kind}`, name: `專案 counts-${kind}` }, code: 'semantic.invalid_node', count: 1, details: [] },
		])
		expect(report.writes.filter(row => row.project.id === other).map(row => [row.date, row.count])).toEqual([['2026-12-17', 1]])
		// merge 被拒分開列，不混進寫入（D462 (1)）。
		expect(mine(report.merges)).toEqual([{ date: '2026-12-17', project: { id: project, slug: `counts-${kind}`, name: `專案 counts-${kind}` }, code: 'merge.restrictions', count: 1, details: [{ code: 'merge.approvals', count: 1 }] }])
		expect(report.writes.some(row => row.code.startsWith('merge.'))).toBe(false)
		// 分支合併另列一組（D480）。
		expect(mine(report.branchMerges)).toEqual([{ date: '2026-12-17', project: { id: project, slug: `counts-${kind}`, name: `專案 counts-${kind}` }, code: 'branch_merge.restrictions', count: 1, details: [{ code: 'merge.conflicts', count: 1 }] }])
		expect([...report.writes, ...report.merges].some(row => row.code.startsWith('branch_merge.'))).toBe(false)
		// 表格只有維度和次數這幾欄。
		const columns = (await db.db.introspection.getTables()).find(table => table.name === 'rejection_counts')!.columns.map(column => column.name).sort()
		expect(columns).toEqual(['code', 'count', 'day', 'detail', 'project_id'])
	})

	it('counts every refusal the same way, including concurrent ones and deliberate tries (D462 (2))', async () => {
		const project = await insertProject(db, `parallel-${kind}`)
		const store = new RejectionCountStore({ db: db.db })
		const at = Date.parse('2026-12-19T08:00:00Z')
		// PostgreSQL 用第二條連線並行；SQLite 在同一個程序裡只有一條連線（`connection.ts`），交易依序執行。
		const second = new RejectionCountStore({ db: (kind === 'postgres' ? await database.open() : db).db })
		await Promise.all(Array.from({ length: 10 }, (_, index) => (index % 2 === 0 ? store : second).record(project, { code: 'semantic.revision_conflict', details: [] }, at)))
		const rows = (await store.report()).writes.filter(row => row.project.id === project)
		expect(rows.map(row => [row.code, row.count])).toEqual([['semantic.revision_conflict', 10]])
	})

	it('records by project ID or slug, like the project routes; not for a project that is gone or being deleted (29 §7)', async () => {
		const project = await insertProject(db, `slug-${kind}`)
		const store = new RejectionCountStore({ db: db.db })
		expect(await store.record(`slug-${kind}`, { code: 'asset.too_large', details: [] })).toBe(true)
		expect(await store.record(project, { code: 'asset.too_large', details: [] })).toBe(true)
		expect(await store.record('no-such-project', { code: 'asset.too_large', details: [] })).toBe(false)
		expect(await store.record(randomUUID(), { code: 'asset.too_large', details: [] })).toBe(false)
		expect((await store.report()).writes.filter(row => row.project.id === project).map(row => row.count)).toEqual([2])
		// 刪除進行中的專案（`deleting_at`）：不再記，刪除完成時不會留下對不到專案的計數。
		await db.db.updateTable('projects').set({ deleting_at: Date.now() }).where('id', '=', project).execute()
		expect(await store.record(project, { code: 'asset.too_large', details: [] })).toBe(false)
		expect((await store.report()).writes.filter(row => row.project.id === project).map(row => row.count)).toEqual([2])
		await expect(store.applyBackfill({ id: `deleting-${kind}`, description: 'test', rows: [{ date: '2026-12-17', code: 'semantic.invalid_node', count: 1 }] }, project, { kind: 'cli', label: 'test' })).rejects.toThrow(RejectionBackfillError)
		expect(await store.backfillState(`deleting-${kind}`)).toEqual({ status: 'not_applied' })
	})

	it('adds a backfill once: running it again, or twice at the same time, adds nothing more (D456 (3))', async () => {
		const project = await insertProject(db, `backfill-${kind}`)
		const store = new RejectionCountStore({ db: db.db })
		const backfill: RejectionBackfill = { id: `test-${kind}-once`, description: 'test', rows: [
			{ date: '2026-12-17', code: 'semantic.invalid_node', count: 2, details: { 'semantic.expression_invalid': 1 } },
			{ date: '2026-12-17', code: 'merge.restrictions', count: 2 },
		] }
		// 回填之前，服務已經記過同一天同一個代碼：回填加上去，不蓋掉。
		await store.record(project, { code: 'semantic.invalid_node', details: [] }, Date.parse('2026-12-17T10:00:00Z'))
		const other = kind === 'postgres' ? await database.open() : db
		const actor = { kind: 'cli', label: 'operator' } as const
		expect(await store.backfillState(backfill.id)).toEqual({ status: 'not_applied' })
		const results = await Promise.all([store.applyBackfill(backfill, project, actor), new RejectionCountStore({ db: other.db }).applyBackfill(backfill, project, actor)])
		expect(results.map(result => result.status).sort()).toEqual(['already_applied', 'applied'])
		expect(await store.applyBackfill(backfill, project, actor)).toMatchObject({ status: 'already_applied', projectId: project })
		expect(await store.backfillState(backfill.id)).toMatchObject({ status: 'already_applied', projectId: project })
		// 平台 audit log 記一筆（只有真的加進去的那一次）。
		const audited = await queryAudit(db.db, { projectId: project, actions: ['project.rejection_backfill_applied'] })
		expect(audited.events).toHaveLength(1)
		expect(audited.events[0]).toMatchObject({ scope: 'platform', projectId: project, details: { backfill: backfill.id, rows: 2, rejections: 4 } })
		const report = await store.report()
		expect(report.writes.filter(row => row.project.id === project).map(row => [row.code, row.count, row.details])).toEqual([['semantic.invalid_node', 3, [{ code: 'semantic.expression_invalid', count: 1 }]]])
		expect(report.merges.filter(row => row.project.id === project).map(row => [row.code, row.count])).toEqual([['merge.restrictions', 2]])
		// 回填到別的專案也不再加（同一份只回填一次）。
		const elsewhere = await insertProject(db, `elsewhere-${kind}`)
		expect(await store.applyBackfill(backfill, elsewhere, actor)).toMatchObject({ status: 'already_applied', projectId: project })
		expect((await store.report()).writes.some(row => row.project.id === elsewhere)).toBe(false)
	})

	it('backfills through the CLI on the host once; again it changes nothing; an unknown project or batch is refused (D193, D456 (3))', async () => {
		const project = await insertProject(db, `cli-${kind}`)
		const env = { SPECDESK_HOME: database.home, SPECDESK_SECRET_KEY: process.env.SPECDESK_SECRET_KEY, SPECDESK_DATABASE_URL: database.url }
		const cli = async (...argv: string[]) => {
			const out: string[] = []
			const err: string[] = []
			const status = await runProjectCommand({ argv: ['project', 'rejections', ...argv], env, stdout: line => out.push(line), stderr: line => err.push(line) })
			return { status, out: out.join('\n'), err: err.join('\n') }
		}
		const name = 'spec-migration-2026-12-17'
		// --dry-run：印出會加什麼，什麼都不寫。
		const dry = await cli('backfill', `cli-${kind}`, name, '--dry-run')
		expect(dry.status, dry.err).toBe(0)
		expect(dry.out).toContain(`Dry run: would add the backfill ${name} to the rejection counts of cli-${kind} (專案 cli-${kind}); nothing was written:`)
		expect(dry.out).toMatch(/2026-12-17\s+merge\.restrictions\s+2\s+merge\.conflicts 1, merge\.impact_confirmations 1/u)
		expect((await new RejectionCountStore({ db: db.db }).report()).writes.some(row => row.project.id === project)).toBe(false)
		expect(await new RejectionCountStore({ db: db.db }).backfillState(name)).toEqual({ status: 'not_applied' })
		const first = await cli('backfill', `cli-${kind}`, name)
		expect(first.status, first.err).toBe(0)
		expect(first.out).toContain(`Added the backfill ${name} to the rejection counts of cli-${kind}:`)
		expect(first.out).toMatch(/2026-12-17\s+semantic\.invalid_node\s+2\s+semantic\.step_value_invalid 1, semantic\.expression_invalid 1/u)
		const again = await cli('backfill', `cli-${kind}`, name)
		expect(again.status, again.err).toBe(0)
		expect(again.out).toContain(`The backfill ${name} was already added to cli-${kind} on `)
		expect((await cli('backfill', `cli-${kind}`, name, '--dry-run')).out).toContain(`The backfill ${name} was already added to cli-${kind} on `)
		expect((await queryAudit(db.db, { projectId: project, actions: ['project.rejection_backfill_applied'] })).events.map(event => [event.actor.kind, event.details])).toEqual([['cli', { backfill: name, rows: 3, rejections: 6 }]])
		const report = await new RejectionCountStore({ db: db.db }).report()
		const sum = (rows: typeof report.writes) => rows.filter(row => row.project.id === project).reduce((total, row) => total + row.count, 0)
		expect([sum(report.writes), sum(report.merges)]).toEqual([4, 2])
		expect(report.writes.filter(row => row.project.id === project).map(row => [row.date, row.code, row.count, row.details])).toEqual([
			['2026-12-17', 'semantic.invalid_node', 2, [{ code: 'semantic.expression_invalid', count: 1 }, { code: 'semantic.step_value_invalid', count: 1 }]],
			['2026-12-17', 'semantic.revision_conflict', 2, [{ code: 'semantic.expected_revision_required', count: 1 }]],
		])
		expect(report.merges.filter(row => row.project.id === project).map(row => [row.code, row.count, row.details])).toEqual([['merge.restrictions', 2, [{ code: 'merge.conflicts', count: 1 }, { code: 'merge.impact_confirmations', count: 1 }]]])
		expect(await cli('backfill', 'no-such-project', name)).toMatchObject({ status: 1 })
		const unknown = await cli('backfill', `cli-${kind}`, 'no-such-batch')
		expect(unknown.status).toBe(2)
		expect(unknown.err).toContain('There is no rejection backfill named "no-such-batch". Backfills: spec-migration-2026-12-17.')
	})

	it('counts a write tool refused by the service through MCP, not a read tool, not a permission refusal, and never changes the answer (D283, D462)', async () => {
		const project = await insertProject(db, `mcp-${kind}`)
		const store = new RejectionCountStore({ db: db.db })
		const tool = (name: string, readOnly: boolean, error: Error): McpTool => ({ name, title: name, description: 'test', module: 'core', operation: readOnly ? 'content.read' : 'content.write', listing: 'everyone', readOnly, input: z.object({ which: z.string() }).strict(), run: async () => { throw error } })
		const invalid = new SemanticBatchError('semantic.invalid_node', 'Operation 0 is refused.', [{ code: 'semantic.expression_invalid', path: '/operations/0', message: 'mul takes 2 arguments' }])
		const catalog = [
			tool('write_semantic_nodes', false, invalid),
			tool('create_topic', false, new ProjectError('auth.scope_denied', 'No topic.write.')),
			tool('get_semantic_node', true, invalid),
		]
		const failing = { record: async () => { throw new Error('the database is gone') } } as unknown as RejectionCountStore
		const call: McpCallContext = {
			projectId: project,
			slug: `mcp-${kind}`,
			actor: { kind: 'account', accountId: 'account-1', via: { tokenId: 'token-1', projectId: project, permissions: ['content.write'] as never } },
			identity: { tokenId: 'token-1', type: 'agent', name: 'Agent', projectId: project, account: { id: 'account-1', username: 'mei', displayName: 'Mei' }, roleIds: null, memberRoleIds: [], permissions: ['content.write'] as never, expiresAt: Date.now() + 60_000 },
			state: { phase: 'ready', archived: false, credentialsFailed: false, deleted: false },
			modules: [],
		}
		const answers: unknown[] = []
		for (const services of [{ rejections: async () => store }, { rejections: async () => failing }] as McpServices[]) {
			const handler = createSpecdeskMcpHttpHandler(services, catalog)
			const client = new Client({ name: 'specdesk-rejection-counts-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
			await client.connect(new StreamableHTTPClientTransport(new URL(`http://specdesk.test/projects/mcp-${kind}/mcp`), {
				fetch: async (input, init) => {
					const request = new Request(input, init)
					let requestedTool: string | undefined
					try { requestedTool = (JSON.parse(await request.clone().text()) as { method?: string; params?: { name?: string } }).params?.name }
					catch { /* 沒有 body */ }
					return handler.fetch(request, { authInfo: mcpAuthInfo({ context: call, ...(requestedTool ? { requestedTool } : {}) }) })
				},
			}))
			try {
				const written = await client.callTool({ name: 'write_semantic_nodes', arguments: { which: 'a' } })
				expect(written).toMatchObject({ isError: true, structuredContent: { code: 'semantic.invalid_node' } })
				answers.push(written.structuredContent)
				expect(await client.callTool({ name: 'create_topic', arguments: { which: 'a' } })).toMatchObject({ isError: true, structuredContent: { code: 'auth.scope_denied' } })
				expect(await client.callTool({ name: 'get_semantic_node', arguments: { which: 'a' } })).toMatchObject({ isError: true, structuredContent: { code: 'semantic.invalid_node' } })
				// 輸入的形狀不對：服務沒有拒絕內容，不算。
				expect(await client.callTool({ name: 'write_semantic_nodes', arguments: { which: 1 } })).toMatchObject({ isError: true, structuredContent: { code: 'malformed_payload' } })
			}
			finally {
				await client.close()
				await handler.close()
			}
		}
		// 記不進去時回應一樣。
		expect(answers[1]).toEqual(answers[0])
		await settleRefusalCounts()
		const report = await store.report()
		expect(report.writes.filter(row => row.project.id === project).map(row => [row.code, row.count, row.details])).toEqual([['semantic.invalid_node', 1, [{ code: 'semantic.expression_invalid', count: 1 }]]])
	})

	it('writes one count at a time, so a burst of refusals takes at most one database connection; settling waits for them all (D480)', async () => {
		const project = await insertProject(db, `queue-${kind}`)
		const real = new RejectionCountStore({ db: db.db })
		let running = 0
		let most = 0
		const slow = { record: async (...args: Parameters<RejectionCountStore['record']>) => {
			running += 1
			most = Math.max(most, running)
			await new Promise(resolve => setTimeout(resolve, 5))
			try { return await real.record(...args) }
			finally { running -= 1 }
		} } as unknown as RejectionCountStore
		const reply = projectErrorReply(new SemanticBatchError('semantic.invalid_node', 'Refused.', [{ code: 'semantic.expression_invalid', path: '/', message: 'x' }]))!
		for (let index = 0; index < 8; index += 1) countRefusal('write', { idOrSlug: project }, reply, async () => slow)
		expect(await settleRefusalCounts()).toBe(true)
		expect(most).toBe(1)
		expect((await real.report()).writes.filter(row => row.project.id === project).map(row => row.count)).toEqual([8])
	})

	it('waits for the counts before the database closes at shutdown, and gives up after the time limit (D480)', async () => {
		const project = await insertProject(db, `shutdown-${kind}`)
		const store = new RejectionCountStore({ db: db.db })
		const reply = projectErrorReply(new MergeError('merge.restrictions', 'Not yet.'))!
		const order: string[] = []
		let release: () => void = () => {}
		const held = new Promise<void>((resolve) => { release = resolve })
		countRefusal('merge', { idOrSlug: project }, reply, async () => { await held; order.push('counted'); return store })
		// 關閉的順序和 `server/plugins/03-database.ts` 相同：先登記關資料庫，後登記等計數（後登記的先執行）。
		onServerShutdown('the platform database', () => { order.push('database closed') })
		onServerShutdown('the rejection counts', () => settleRefusalCountsForShutdown())
		setTimeout(release, 20)
		await runServerShutdown()
		expect(order).toEqual(['counted', 'database closed'])
		// 一直寫不完：逾時就放棄，關閉照常往下走（寫 log）。
		let unblock: () => void = () => {}
		const stuck = new Promise<void>((resolve) => { unblock = resolve })
		countRefusal('merge', { idOrSlug: project }, reply, async () => { await stuck; return store })
		const started = Date.now()
		await settleRefusalCountsForShutdown(50)
		expect(Date.now() - started).toBeLessThan(2_000)
		expect(await settleRefusalCounts(10)).toBe(false)
		unblock()
		expect(await settleRefusalCounts()).toBe(true)
		expect((await store.report()).merges.filter(row => row.project.id === project).map(row => row.count)).toEqual([2])
	})

	it('records from the routes without holding up the answer: by slug or ID, branch merges apart; nothing before the database starts', async () => {
		const project = await insertProject(db, `http-${kind}`)
		const store = new RejectionCountStore({ db: db.db })
		const reply = projectErrorReply(new MergeError('merge.restrictions', 'The change set cannot be merged yet.', { diagnostics: [{ code: 'merge.approvals', path: '/', message: 'x' }] }))!
		// 計數表還沒有回來時，`countRefusal` 已經回來了（不等計數寫完，D480 的審查）。
		let release: () => void = () => {}
		const held = new Promise<void>((resolve) => { release = resolve })
		expect(countRefusal('merge', { idOrSlug: `http-${kind}` }, reply, async () => { await held; return store })).toBeUndefined()
		countRefusal('merge', { idOrSlug: project }, reply, async () => store)
		countRefusal('branch_merge', { idOrSlug: project }, projectErrorReply(new BranchMergeError('branch_merge.restrictions', 'Not yet.', { diagnostics: [{ code: 'merge.conflicts', path: '/', message: 'x' }] }))!, async () => store)
		// 沒有給計數表、伺服器的平台資料庫也還沒有啟動：不記，也不丟出錯誤。
		countRefusal('merge', { idOrSlug: `http-${kind}` }, reply)
		release()
		await settleRefusalCounts()
		const report = await store.report()
		expect(report.merges.filter(row => row.project.id === project).map(row => [row.code, row.count, row.details])).toEqual([['merge.restrictions', 2, [{ code: 'merge.approvals', count: 2 }]]])
		expect(report.branchMerges.filter(row => row.project.id === project).map(row => [row.code, row.count, row.details])).toEqual([['branch_merge.restrictions', 1, [{ code: 'merge.conflicts', count: 1 }]]])
	})
})

describe.each(TEST_DATABASE_KINDS)('reading the rejection counts over HTTP on %s: platform administrators only (D283)', (kind) => {
	let database: TestDatabaseTarget
	let server: Server
	let origin: string

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home, ...(kind === 'postgres' ? { SPECDESK_DATABASE_URL: database.url } : {}) }))
		await startPlatformDatabase(database.config)
		const app = createApp()
		app.use(createLoopbackGuardHandler({}))
		app.use(createAccessGuardHandler())
		const router = createRouter()
		router.post('/api/auth/sign-in', signInRoute)
		router.get('/api/platform/rejection-counts', rejectionCountsRoute)
		app.use(router)
		server = createServer(toNodeListener(app))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})

	afterAll(async () => {
		await new Promise<void>(resolve => server.close(() => resolve()))
		await closePlatformDatabase()
		resetAccountService()
		resetProjectService()
		setPlatformConfig(undefined)
		await database.dispose()
	})

	it('answers writes, merges and branch merges in three lists to a platform administrator; a member is refused, and nobody signed in', async () => {
		const opened = await database.open()
		const project = await insertProject(opened, `read-${kind}`)
		const store = await getRejectionCountStore()
		await store.record(project, { code: 'semantic.revision_conflict', details: ['semantic.expected_revision_required'] }, Date.parse('2026-12-17T12:58:33Z'))
		await store.record(project, { code: 'merge.restrictions', details: [] }, Date.parse('2026-12-17T16:57:37Z'))
		await store.record(project, { code: 'branch_merge.restrictions', details: [] }, Date.parse('2026-12-18T01:00:00Z'))
		const admin = await createPasswordAccount({ admin: true, accounts: await getAccountService() })
		const member = await createPasswordAccount({ admin: false, accounts: await getAccountService() })
		const get = async (account?: Readonly<{ username: string; password: string }>) => {
			const headers: Record<string, string> = { origin }
			if (account) {
				const cookie = await signIn(origin, account)
				headers.cookie = `${cookie.name}=${cookie.value}`
			}
			const response = await fetch(`${origin}/api/platform/rejection-counts`, { headers })
			return { status: response.status, body: await response.json() as Record<string, unknown> }
		}
		const answered = await get(admin)
		expect(answered.status).toBe(200)
		const projectRef = { id: project, slug: `read-${kind}`, name: `專案 read-${kind}` }
		expect(answered.body).toEqual({
			writes: [{ date: '2026-12-17', project: projectRef, code: 'semantic.revision_conflict', count: 1, details: [{ code: 'semantic.expected_revision_required', count: 1 }] }],
			merges: [{ date: '2026-12-17', project: projectRef, code: 'merge.restrictions', count: 1, details: [] }],
			branchMerges: [{ date: '2026-12-18', project: projectRef, code: 'branch_merge.restrictions', count: 1, details: [] }],
		})
		expect(await get(member)).toMatchObject({ status: 403, body: { code: 'platform.admin_required' } })
		expect((await get()).status).toBe(401)
	})

	it('deletes the counts and the backfill record of a project with the project (D480, 29 §7)', async () => {
		const store = await getRejectionCountStore()
		const projects = await getProjectService()
		const admin = await createPasswordAccount({ admin: true, accounts: await getAccountService() })
		const actor = { kind: 'account', accountId: admin.id } as const
		const { project } = await projects.createProject({ name: `Gone ${kind}`, slug: `gone-${kind}` }, actor)
		const kept = await insertProject(await database.open(), `kept-${kind}`)
		for (const id of [project.id, kept]) expect(await store.record(id, { code: 'merge.restrictions', details: ['merge.approvals'] }, Date.now() - DAY_MS)).toBe(true)
		const backfill: RejectionBackfill = { id: `gone-${kind}`, description: 'test', rows: [{ date: '2026-12-17', code: 'semantic.invalid_node', count: 1 }] }
		expect(await store.applyBackfill(backfill, project.id, { kind: 'cli', label: 'test' })).toMatchObject({ status: 'applied' })
		await projects.archive(project.slug, actor)
		await projects.beginDelete(project.slug, { confirmName: `Gone ${kind}` }, actor)
		await projects.finishDelete(project.id, actor)
		const report = await store.report()
		expect([...report.writes, ...report.merges, ...report.branchMerges].filter(row => row.project.id === project.id)).toEqual([])
		expect(report.merges.filter(row => row.project.id === kept).map(row => row.count)).toEqual([1])
		expect(await store.backfillState(backfill.id)).toEqual({ status: 'not_applied' })
	})
})
