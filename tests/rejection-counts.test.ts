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
import { MergeError } from '../src/platform/change-sets/merge'
import { ProjectError } from '../src/platform/projects/service'
import { findRejectionBackfill, REJECTION_BACKFILLS } from '../src/platform/rejections/backfills'
import { checkRejectionBackfill, COUNTED_WRITE_TOOLS, countedRejection, RejectionBackfillError, RejectionCountStore, type RejectionBackfill } from '../src/platform/rejections/counts'
import { SemanticBatchError } from '../src/platform/semantic/batch'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getRejectionCountStore, resetProjectService } from '../src/server/platform-projects'
import { projectErrorReply } from '../src/server/project-error-body'
import { countRefusal } from '../src/server/rejection-counts'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, RUNS_SQLITE, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'

// 驗收依據：26 §3「收集方式」〔共識：D283〕：服務在資料庫記一張計數表，只記「被拒原因代碼 × 日期 × 專案」，不記內容；只給平台管理者看。
// 「算哪些被拒」〔共識：D462〕：(1) merge 被拒（例如 409 `merge.restrictions`）也記，報表把 `merge.*` 和寫入分開列、不合併計數；(2) 服務
// 不分辨刻意的試寫。D456 (3)：轉移期間的被拒從 spec-migration-record.md §4.1 回填；D462：回填不算刻意的試寫、merge 被拒照回填，
// 2026-12-17 是寫入被拒 4 次、merge 被拒 2 次。29 §5（D120）：SQLite 和 PostgreSQL 都要。
// 「寫入工具」的範圍、只算操作自己的代碼族、頂層代碼加診斷碼的兩層是這個 PR 的判讀（等 owner 確認），測試照判讀寫。

const DAY_MS = 24 * 60 * 60 * 1000

/** 直接放一個專案的列：計數表只需要專案的 ID 和 slug。 */
async function insertProject(database: PlatformDatabase, slug: string): Promise<string> {
	const id = randomUUID()
	const now = Date.now()
	await database.db.insertInto('projects').values({ id, slug, name: `專案 ${slug}`, phase: 'ready', archived_at: null, credentials_failed_at: null, deleting_at: null, created_by: null, created_at: now, updated_at: now }).execute()
	return id
}

const refusal = (status: number, code: string, diagnostics: readonly string[] = []) => ({ status, body: { status: 'invalid', code, message: 'refused', diagnostics: diagnostics.map(item => ({ code: item, path: '/', message: 'x' })) } })

describe('which refusals are counted (D283, D462)', () => {
	it.runIf(RUNS_SQLITE)('counts refused writes in the write families and refused merges, and nothing that is not a refusal of the content', () => {
		// 寫入：語意節點、Workspace 設定、Asset、範例資料、主題的代碼，4xx。
		expect(countedRejection('write', refusal(400, 'semantic.invalid_node', ['semantic.expression_invalid', 'semantic.expression_invalid', 'semantic.step_value_invalid']))).toEqual({ code: 'semantic.invalid_node', details: ['semantic.expression_invalid', 'semantic.step_value_invalid'] })
		expect(countedRejection('write', refusal(409, 'semantic.revision_conflict', ['semantic.revision_conflict']))).toEqual({ code: 'semantic.revision_conflict', details: [] })
		for (const code of ['workspace.invalid_settings', 'asset.revision_conflict', 'fixture.invalid', 'topic.invalid'])
			expect(countedRejection('write', refusal(400, code))?.code).toBe(code)
		// 不算：權限、輸入的形狀、專案和變更集的狀態、5xx、merge 的代碼出現在寫入。
		for (const [status, code] of [[403, 'auth.scope_denied'], [400, 'malformed_payload'], [409, 'project.archived'], [409, 'change_set.closed'], [503, 'persistence.busy'], [500, 'request.internal_error'], [409, 'merge.restrictions']] as const)
			expect(countedRejection('write', refusal(status, code)), code).toBeUndefined()
		// merge：`merge.*`，不含結果不明；寫入的代碼出現在 merge 不算。
		expect(countedRejection('merge', refusal(409, 'merge.restrictions', ['merge.approvals', 'approval.category_unsatisfied']))).toEqual({ code: 'merge.restrictions', details: ['approval.category_unsatisfied', 'merge.approvals'] })
		expect(countedRejection('merge', refusal(403, 'merge.agent_token'))?.code).toBe('merge.agent_token')
		for (const [status, code] of [[409, 'merge.result_unknown'], [502, 'merge.fetch_failed'], [409, 'change_set.closed'], [400, 'semantic.invalid_node'], [404, 'change_set.not_found']] as const)
			expect(countedRejection('merge', refusal(status, code)), code).toBeUndefined()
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

	it('records by slug, and skips a slug that is no project', async () => {
		const project = await insertProject(db, `slug-${kind}`)
		const store = new RejectionCountStore({ db: db.db })
		expect(await store.recordForSlug(`slug-${kind}`, { code: 'asset.too_large', details: [] })).toBe(true)
		expect(await store.recordForSlug('no-such-project', { code: 'asset.too_large', details: [] })).toBe(false)
		expect((await store.report()).writes.filter(row => row.project.id === project).map(row => row.count)).toEqual([1])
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
		const results = await Promise.all([store.applyBackfill(backfill, project), new RejectionCountStore({ db: other.db }).applyBackfill(backfill, project)])
		expect(results.map(result => result.status).sort()).toEqual(['already_applied', 'applied'])
		expect(await store.applyBackfill(backfill, project)).toMatchObject({ status: 'already_applied', projectId: project })
		const report = await store.report()
		expect(report.writes.filter(row => row.project.id === project).map(row => [row.code, row.count, row.details])).toEqual([['semantic.invalid_node', 3, [{ code: 'semantic.expression_invalid', count: 1 }]]])
		expect(report.merges.filter(row => row.project.id === project).map(row => [row.code, row.count])).toEqual([['merge.restrictions', 2]])
		// 回填到別的專案也不再加（同一份只回填一次）。
		const elsewhere = await insertProject(db, `elsewhere-${kind}`)
		expect(await store.applyBackfill(backfill, elsewhere)).toMatchObject({ status: 'already_applied', projectId: project })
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
		const first = await cli('backfill', `cli-${kind}`, name)
		expect(first.status, first.err).toBe(0)
		expect(first.out).toContain(`Added the backfill ${name} to the rejection counts of cli-${kind}:`)
		expect(first.out).toMatch(/2026-12-17\s+semantic\.invalid_node\s+2\s+semantic\.step_value_invalid 1, semantic\.expression_invalid 1/u)
		const again = await cli('backfill', `cli-${kind}`, name)
		expect(again.status, again.err).toBe(0)
		expect(again.out).toContain(`The backfill ${name} was already added to cli-${kind} on `)
		const report = await new RejectionCountStore({ db: db.db }).report()
		const sum = (rows: typeof report.writes) => rows.filter(row => row.project.id === project).reduce((total, row) => total + row.count, 0)
		expect([sum(report.writes), sum(report.merges)]).toEqual([4, 2])
		expect(report.writes.filter(row => row.project.id === project).map(row => [row.date, row.code, row.count, row.details])).toEqual([
			['2026-12-17', 'semantic.invalid_node', 2, [{ code: 'semantic.expression_invalid', count: 1 }, { code: 'semantic.step_value_invalid', count: 1 }]],
			['2026-12-17', 'semantic.revision_conflict', 2, [{ code: 'semantic.expected_revision_required', count: 1 }]],
		])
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
		const report = await store.report()
		expect(report.writes.filter(row => row.project.id === project).map(row => [row.code, row.count, row.details])).toEqual([['semantic.invalid_node', 1, [{ code: 'semantic.expression_invalid', count: 1 }]]])
	})

	it('records through the server store from the HTTP routes: a refused merge by slug; nothing before the database starts', async () => {
		const project = await insertProject(db, `http-${kind}`)
		const store = new RejectionCountStore({ db: db.db })
		const reply = projectErrorReply(new MergeError('merge.restrictions', 'The change set cannot be merged yet.', { diagnostics: [{ code: 'merge.approvals', path: '/', message: 'x' }] }))!
		await countRefusal('merge', { slug: `http-${kind}` }, reply, async () => store)
		// 沒有給計數表、伺服器的平台資料庫也還沒有啟動：不記，也不丟出錯誤。
		await countRefusal('merge', { slug: `http-${kind}` }, reply)
		expect((await store.report()).merges.filter(row => row.project.id === project).map(row => [row.code, row.count, row.details])).toEqual([['merge.restrictions', 1, [{ code: 'merge.approvals', count: 1 }]]])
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

	it('answers writes and merges in two lists to a platform administrator; a member is refused, and nobody signed in', async () => {
		const opened = await database.open()
		const project = await insertProject(opened, `read-${kind}`)
		const store = await getRejectionCountStore()
		await store.record(project, { code: 'semantic.revision_conflict', details: ['semantic.expected_revision_required'] }, Date.parse('2026-12-17T12:58:33Z'))
		await store.record(project, { code: 'merge.restrictions', details: [] }, Date.parse('2026-12-17T16:57:37Z'))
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
		})
		expect(await get(member)).toMatchObject({ status: 403, body: { code: 'platform.admin_required' } })
		expect((await get()).status).toBe(401)
	})

	it('keeps the counts of a deleted project, without its slug and name', async () => {
		const store = await getRejectionCountStore()
		const gone = randomUUID()
		await store.record(gone, { code: 'merge.agent_token', details: [] }, Date.now() - DAY_MS)
		expect((await store.report()).merges.find(row => row.project.id === gone)).toMatchObject({ project: { id: gone, slug: null, name: null }, code: 'merge.agent_token', count: 1 })
	})
})
