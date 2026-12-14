import { rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import changeSetsPostRoute from '../server/api/projects/[slug]/change-sets.post'
import abandonRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/abandon.post'
import handoffRoute from '../server/api/projects/[slug]/handoff.get'
import reviewThreadsPostRoute from '../server/api/projects/[slug]/review-threads.post'
import reviewThreadResolveRoute from '../server/api/projects/[slug]/review-threads/[threadId]/resolve.post'
import outlineRoute from '../server/api/projects/[slug]/semantic.get'
import nodeRoute from '../server/api/projects/[slug]/semantic/nodes/[nodeId].get'
import relationsRoute from '../server/api/projects/[slug]/semantic/relations/[nodeId].get'
import traceabilityRoute from '../server/api/projects/[slug]/semantic/traceability.get'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import projectMcpRoute from '../server/routes/projects/[slug]/mcp'
import type { JsonObject } from '../src/domain/validation'
import { FileNativePersistence } from '../src/persistence'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import type { DatabaseKind } from '../src/platform/database/connection'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { write } from './support/expressions'
import { createG0Project, type G0Project } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { keyViewOf } from './support/lifecycle-elements'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { createCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（W-03i1，docs/plan/phase-1.md 的 W-03i1 列和 P1-26；11 §6，D116、D142、D264、D265、D312）。這個檔案測 Workbench 的語意規格畫面讀的
// 資料和接線：來源從 Git 讀（長期分支或開啟中的變更集，D84）、HTTP 路由、權限和專案狀態。畫面本身在 workbench-spec-browser.test.ts。
// (1) 大綱樹：Story → Feature → Rule，Scenario 在它 `demonstrates` 的 Rule 底下讀得出來；名詞出現在大綱。
// (2) 從大綱打開 Rule，讀得到它的錨點（帶顯示字串）和決策表。
// (3) 追溯矩陣：一列一條 Rule，欄只有 Scenario 和 Lifecycle（沒啟用的模組沒有欄，D46）；能用 Feature 篩選；依據的種類和證據層級分開（D312）；
//     每個檢查標示寫出實際檢查了什麼，沒有籠統的「經過檢查」（D265）；空格就是缺口，和交接的需求覆蓋是同一份計算（D84）。
// (4) 局部關聯圖：以一個節點為中心一到兩層，和 Impact 共用衍生索引（D142）。
// SQLite 和 PostgreSQL 跑同一份。

// 回應的 JSON 只在測試裡讀，不另外寫型別。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const cli = { kind: 'cli' as const, label: 'test' }

/** SDK 可能用 SSE 回應（`event: message` 加 `data:`）。 */
function jsonOf(text: string): Json {
	const data = text.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? text
	return JSON.parse(data) as Json
}

const rule = (alias: string, parent: string, statement: string, extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent, statement, ...extra } })
const scenario = (alias: string, title: string, demonstrates: readonly string[], extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: { title, when: ['使用者刷卡'], then: ['門打開'], demonstrates: [...demonstrates], ...extra } })

/**
 * 遠端 main 一開始的規格。門禁（Feature f）：r1 只有文字，permission 錨點在門的 `open` 事件；r2 是通過檢查的決策表（角色 × 允許）；r3 只有文字，
 * invariant 錨點在門的 `opened` 狀態；r4 只有文字，什麼依據都沒有。訪客登記（Feature x）：x1 只有文字。Scenario：s1 示範 r1（`eventPath` 走門的
 * Lifecycle），s5 示範 r2（帶例子表）。Story st 的動機是門禁。
 */
const DOOR = { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }
const ACCESS_TABLE: JsonObject = {
	key: 'access',
	inputs: ['role'],
	outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
	hitPolicy: 'unique',
	rules: [{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }],
}
const SEED: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
	{ op: 'create', kind: 'noun', alias: 'tmp:role', data: { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } } },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '誰能開門。' } },
	rule('tmp:r1', 'tmp:f', '只有住戶能開門。', { anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'permission' }] }),
	rule('tmp:r2', 'tmp:f', '管理員可以開門，訪客不行。', { decisionTable: ACCESS_TABLE }),
	rule('tmp:r3', 'tmp:f', '門開著時才回報可通過。', { anchors: [{ lifecycleId: 'tmp:door', state: 'opened', kind: 'invariant' }] }),
	rule('tmp:r4', 'tmp:f', '進出要留下紀錄。'),
	{ op: 'create', kind: 'feature', alias: 'tmp:x', data: { title: '訪客登記', summary: '訪客的資料。' } },
	rule('tmp:x1', 'tmp:x', '訪客要留下聯絡方式。'),
	scenario('tmp:s1', '住戶刷卡開門', ['tmp:r1'], { eventPath: { lifecycleId: 'tmp:door', events: ['open'] } }),
	scenario('tmp:s5', '依角色開門', ['tmp:r2'], { examples: { inputs: ['role'], expects: ['access.allowed'], rows: [
		{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'access.allowed': 'yes' } },
		{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'access.allowed': 'no' } },
	] } }),
	{ op: 'create', kind: 'story', alias: 'tmp:st', data: { title: '管好出入口', actor: '管理員', goal: '控制誰能進門', value: '辦公室安全', motivates: ['tmp:f'] } },
]

describe.each(TEST_DATABASE_KINDS)('reading the specification screens over HTTP on %s (W-03i1, P1-26)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind: DatabaseKind) => {
	let database: TestDatabaseTarget
	let server: Server
	let origin: string
	let admin: Readonly<{ id: string; username: string; password: string }>
	let adminHeaders: Record<string, string>
	/** 未初始化的專案（repo 裡只有 README）。 */
	let fresh: G0Project
	/** 正常的專案：main 上有 {@link SEED}，`dev` 也是長期分支（停在一開始的 commit）。 */
	let spec: G0Project
	let ids: Readonly<Record<string, string>>
	let engineHome: string

	async function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Readonly<{ status: number; body: Json }>> {
		const response = await fetch(`${origin}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
		const text = await response.text()
		return { status: response.status, body: text === '' ? {} : jsonOf(text) }
	}

	async function cookieOf(account: Readonly<{ username: string; password: string }>): Promise<Record<string, string>> {
		const cookie = await signIn(origin, account)
		return { 'cookie': `${cookie.name}=${cookie.value}`, origin, 'content-type': 'application/json' }
	}

	/** 讀一個畫面的資料：`rest` 是 `/semantic` 之後的路徑。 */
	async function view(rest: string, query: Readonly<Record<string, string>>, headers: Record<string, string> = adminHeaders, slug = spec.slug): Promise<Readonly<{ status: number; body: Json }>> {
		return call('GET', `/api/projects/${slug}/semantic${rest}?${new URLSearchParams(query).toString()}`, headers)
	}

	async function onMain(rest: string, query: Readonly<Record<string, string>> = {}): Promise<Json> {
		const read = await view(rest, { branch: 'main', ...query })
		expect(read.status, JSON.stringify(read.body)).toBe(200)
		return read.body
	}

	function engineAt(workTree: string): FileNativePersistence {
		return new FileNativePersistence({ worktreeRoot: workTree, dataDirectory: engineHome, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, collections: PRODUCT_RESOURCE_COLLECTIONS })
	}

	async function openChangeSet(title: string): Promise<string> {
		const opened = await call('POST', `/api/projects/${spec.slug}/change-sets`, adminHeaders, { title })
		expect(opened.status, JSON.stringify(opened.body)).toBe(201)
		return opened.body.changeSet.id as string
	}

	const rowOf = (matrix: Json, id: string): Json => matrix.rows.find((row: Json) => row.rule.id === id)

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		await startPlatformDatabase(database.config)
		engineHome = await makeDirectoryOutsideGit('specdesk-semantic-views-engine-')
		admin = await createPasswordAccount({ accounts: await getAccountService() })
		const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
		fresh = await createG0Project(services, { adminAccountId: admin.id, prepare: workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
		spec = await createG0Project(services, { adminAccountId: admin.id, prepare: async (workTree) => {
			const engine = engineAt(workTree)
			await createCurrentWorkspace(engine, { branches: { longLived: ['main', 'dev'], changeSetTargets: ['main', 'dev'], branchMerges: [], defaultTarget: 'main', archive: 'main' } })
			git(workTree, 'add', '-A')
			git(workTree, 'commit', '-q', '-m', 'workspace')
			git(workTree, 'branch', 'dev')
			const result = await write(engine, SEED)
			ids = Object.fromEntries(Object.entries(result.aliases).map(([alias, id]) => [alias.slice(4), id]))
		} })
		// dev 停在還沒有規格的 commit。
		git(spec.remote.workTree, 'push', '-q', 'origin', 'dev')
		const roles = await services.projects.listRoles(spec.projectId, cli)
		await services.projects.setMemberRoles(spec.projectId, admin.id, roles.filter(role => ['project-admin', 'project-settings', 'pm'].includes(role.template ?? '')).map(role => role.id), cli)
		startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 60_000 })
		await getServerRuntime().fetcher.fetchNow(spec.projectId)
		const app = createApp()
		app.use(createLoopbackGuardHandler({}))
		app.use(createAccessGuardHandler())
		const router = createRouter()
		router.post('/api/auth/sign-in', signInRoute)
		router.post('/api/projects/:slug/tokens', tokensPostRoute)
		router.post('/api/projects/:slug/change-sets', changeSetsPostRoute)
		router.post('/api/projects/:slug/change-sets/:changeSetId/abandon', abandonRoute)
		router.post('/api/projects/:slug/review-threads', reviewThreadsPostRoute)
		router.post('/api/projects/:slug/review-threads/:threadId/resolve', reviewThreadResolveRoute)
		router.get('/api/projects/:slug/handoff', handoffRoute)
		router.get('/api/projects/:slug/semantic', outlineRoute)
		router.get('/api/projects/:slug/semantic/traceability', traceabilityRoute)
		router.get('/api/projects/:slug/semantic/nodes/:nodeId', nodeRoute)
		router.get('/api/projects/:slug/semantic/relations/:nodeId', relationsRoute)
		router.use('/projects/:slug/mcp', projectMcpRoute)
		app.use(router)
		server = createServer(toNodeListener(app))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		adminHeaders = await cookieOf(admin)
	})

	afterAll(async () => {
		await new Promise<void>(resolve => server.close(() => resolve()))
		await closeServerRuntime()
		await closePlatformDatabase()
		resetProjectService()
		resetAccountService()
		resetTokenService()
		resetTokenFailureLimiter()
		setPlatformConfig(undefined)
		await fresh.remote.dispose()
		await spec.remote.dispose()
		await database.dispose()
		await rm(engineHome, { recursive: true, force: true })
	})

	async function createToken(slug: string, headers: Record<string, string>, permissions: readonly string[]): Promise<string> {
		const created = await call('POST', `/api/projects/${slug}/tokens`, headers, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions })
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		return created.body.secret as string
	}

	async function connect(slug: string, secret: string): Promise<Client> {
		const client = new Client({ name: 'specdesk-w03i1-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
		await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/projects/${slug}/mcp`), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }))
		return client
	}

	async function tool(client: Client, name: string, args: Json = {}): Promise<Readonly<{ isError: boolean; body: Json }>> {
		const result = await client.callTool({ name, arguments: args })
		return { isError: result.isError === true, body: result.structuredContent as Json }
	}

	/** 一位新成員（給它範本建立的職責）和他的 session。 */
	async function member(project: G0Project, templates: readonly string[]): Promise<Record<string, string>> {
		const account = await createPasswordAccount({ accounts: await getAccountService() })
		const projects = await getProjectService()
		const roles = await projects.listRoles(project.projectId, cli)
		await projects.addMember(project.projectId, { accountId: account.id, roleIds: templates.map(template => roles.find(role => role.template === template)!.id) }, cli)
		return cookieOf(account)
	}

	it('reads the outline from a long-lived branch: Story, Feature with its Rules in order, Scenario under what it demonstrates, nouns and Lifecycles (11 §6)', async () => {
		const outline = await onMain('')
		expect(outline.source).toEqual({ branch: 'main' })
		expect(outline.gitCommit).toBe(git(spec.remote.workTree, 'rev-parse', 'origin/main').trim())
		expect(outline.diagnostics).toEqual([])
		const entry = (id: string): Json => outline.entries.find((item: Json) => item.id === id)
		expect(outline.entries.map((item: Json) => item.kind)).toEqual(['story', 'feature', 'feature', 'scenario', 'scenario', 'noun', 'lifecycle'])
		expect(entry(ids.st!)).toMatchObject({ kind: 'story', title: '管好出入口', motivates: [ids.f] })
		expect(entry(ids.f!)).toMatchObject({ kind: 'feature', title: '門禁' })
		expect(entry(ids.f!).rules.map((item: Json) => [item.id, item.statement])).toEqual([[ids.r1, '只有住戶能開門。'], [ids.r2, '管理員可以開門，訪客不行。'], [ids.r3, '門開著時才回報可通過。'], [ids.r4, '進出要留下紀錄。']])
		expect(entry(ids.x!).rules.map((item: Json) => item.id)).toEqual([ids.x1])
		// Scenario 帶它 `demonstrates` 的 Rule，畫面把它掛在那條 Rule 底下。
		expect(entry(ids.s1!)).toMatchObject({ kind: 'scenario', title: '住戶刷卡開門', demonstrates: [ids.r1] })
		expect(entry(ids.s5!)).toMatchObject({ kind: 'scenario', demonstrates: [ids.r2] })
		// 名詞出現在大綱。
		expect(entry(ids.role!)).toMatchObject({ kind: 'noun', title: '角色', key: 'role' })
		expect(entry(ids.door!)).toMatchObject({ kind: 'lifecycle', title: '門' })
		// 唯讀的畫面不帶 revision：這裡讀的是 Git 物件，不是能寫的工作目錄。
		expect(JSON.stringify(outline)).not.toContain('"revision"')
		// 種類篩選和分頁照既有的大綱讀取。
		const features = await onMain('', { kinds: 'feature', limit: '1' })
		expect(features.entries.map((item: Json) => item.id)).toEqual([ids.f])
		expect(features.nextCursor).toEqual(expect.any(String))
		expect((await onMain('', { kinds: 'feature', limit: '1', cursor: features.nextCursor })).entries.map((item: Json) => item.id)).toEqual([ids.x])
		// 另一條長期分支讀到的是那條分支的內容：dev 還沒有規格。
		const dev = await view('', { branch: 'dev' })
		expect(dev, JSON.stringify(dev.body)).toMatchObject({ status: 200, body: { source: { branch: 'dev' }, entries: [] } })
		expect(dev.body.gitCommit).not.toBe(outline.gitCommit)
	})

	it('opens a Rule from the outline with its anchors and its decision table (P1-26)', async () => {
		const anchored = await onMain(`/nodes/${ids.r1}`)
		expect(anchored).toMatchObject({ source: { branch: 'main' }, node: { kind: 'rule', id: ids.r1, statementText: '只有住戶能開門。', data: { parent: ids.f } }, diagnostics: [] })
		// 錨點帶顯示字串（讀的人看到的是事件的 key，不是 ID）。
		expect(anchored.node.data.anchors).toEqual([{ lifecycleId: ids.door, kind: 'permission', event: { id: expect.any(String), key: 'open' }, display: 'open' }])
		expect((await onMain(`/nodes/${ids.r3}`)).node.data.anchors).toEqual([{ lifecycleId: ids.door, kind: 'invariant', state: { id: expect.any(String), key: 'opened' }, display: 'opened' }])
		const table = (await onMain(`/nodes/${ids.r2}`)).node.data.decisionTable
		expect(table).toMatchObject({ key: 'access', hitPolicy: 'unique', inputs: [{ source: 'role' }], outputs: [{ key: 'allowed' }] })
		expect(table.rules.map((item: Json) => [item.key, item.when, item.then])).toEqual([['admin', { role: 'admin' }, { allowed: 'yes' }], ['guest', { role: 'guest' }, { allowed: 'no' }]])
		// 每個欄的稱呼（畫面排表用）：`when` 裡的 key 和欄頭的名稱。
		expect((await onMain(`/nodes/${ids.r2}`)).decisionTableColumns).toEqual([{ id: table.inputs[0].id, key: 'role', display: 'role' }])
		expect(anchored).not.toHaveProperty('decisionTableColumns')
		// Feature 帶它的 Rule；Lifecycle 和名詞也打得開。
		expect((await onMain(`/nodes/${ids.f}`)).rules.map((item: Json) => item.id)).toEqual([ids.r1, ids.r2, ids.r3, ids.r4])
		expect(await onMain(`/nodes/${ids.door}`)).toMatchObject({ node: { kind: 'lifecycle', id: ids.door } })
		expect(await onMain(`/nodes/${ids.role}`)).toMatchObject({ node: { kind: 'noun', id: ids.role } })
		expect(JSON.stringify(anchored)).not.toContain('"revision"')
		expect(await view('/nodes/01a2755a-0000-7000-8000-000000000000', { branch: 'main' })).toMatchObject({ status: 404, body: { code: 'semantic.node_not_found' } })
		// dev 上沒有這條 Rule。
		expect(await view(`/nodes/${ids.r1}`, { branch: 'dev' })).toMatchObject({ status: 404, body: { code: 'semantic.node_not_found' } })
	})

	it('builds the traceability matrix: one row per Rule, only the Scenario and Lifecycle columns, kinds and levels of evidence apart, each mark saying what was checked (D46, D264, D265, D312)', async () => {
		const matrix = await onMain('/traceability')
		// 沒啟用的模組沒有欄（D46）：第一階段只有這兩欄。
		expect(matrix.columns).toEqual(['scenario', 'lifecycle'])
		expect(matrix.features).toEqual([{ id: ids.f, title: '門禁' }, { id: ids.x, title: '訪客登記' }])
		// 列的順序：Feature，再照 Rule 在 Feature 裡的順序。
		expect(matrix.rows.map((row: Json) => [row.rule.id, row.feature.id, row.status])).toEqual([[ids.r1, ids.f, 'covered'], [ids.r2, ids.f, 'covered'], [ids.r3, ids.f, 'covered'], [ids.r4, ids.f, 'gap'], [ids.x1, ids.x, 'gap']])
		expect(matrix).toMatchObject({ total: 5, summary: { counted: 5, covered: 3, gaps: 2 }, workspace: { counted: 5, covered: 3, gaps: 2 } })
		expect(matrix).not.toHaveProperty('nextOffset')

		// r1：Scenario 是結構層級的依據（宣告的關聯，沒有執行過）；Scenario 格的標示寫明重播了 eventPath；Lifecycle 格是錨定的事件走得到。
		const r1 = rowOf(matrix, ids.r1!)
		expect(r1.rule.statement).toBe('只有住戶能開門。')
		expect(r1.evidence).toEqual([{ kind: 'scenario', level: 'structure', scenarioId: ids.s1, claim: expect.stringMatching(/has not been executed/u), assumptions: [] }])
		expect(r1.scenarios).toEqual([{ scenarioId: ids.s1, title: '住戶刷卡開門', mark: { source: 'event_path_replay', claim: expect.stringMatching(/eventPath replayed/u) } }])
		expect(r1.lifecycle).toEqual([{ lifecycleId: ids.door, title: '門', kind: 'permission', event: expect.any(String), display: 'open', status: 'event_reachable', mark: { source: 'anchored_event_on_derived_path', claim: expect.any(String) } }])
		// r2：兩種依據各有各的層級（例子表是 examples，決策表檢查是 proved），不混成一個「檢查過」。
		const r2 = rowOf(matrix, ids.r2!)
		expect(r2.evidence.map((item: Json) => [item.kind, item.level])).toEqual([['scenario', 'examples'], ['decision_table', 'proved']])
		expect(r2.evidence[1].assumptions).toHaveLength(1)
		expect(r2.scenarios).toEqual([{ scenarioId: ids.s5, title: '依角色開門', examplesMark: { source: 'examples_consistent', claim: expect.stringMatching(/2 row\(s\)/u) } }])
		expect(r2.marks).toEqual([{ source: 'decision_table_checker', claim: expect.stringMatching(/no gap and no contradiction/u) }])
		expect(r2.lifecycle).toEqual([])
		// r3：invariant 錨點是從模型推出的路徑上的依據，帶它的假設。
		const r3 = rowOf(matrix, ids.r3!)
		expect(r3.evidence).toMatchObject([{ kind: 'invariant_anchor', level: 'structure', lifecycleId: ids.door }])
		expect(r3.evidence[0].assumptions.length).toBeGreaterThan(0)
		expect(r3.lifecycle).toMatchObject([{ lifecycleId: ids.door, title: '門', kind: 'invariant', display: 'opened', status: 'derived_path_evidence' }])
		// 空格就是缺口。
		for (const id of [ids.r4!, ids.x1!]) expect(rowOf(matrix, id)).toMatchObject({ status: 'gap', evidence: [], scenarios: [], lifecycle: [], marks: [] })
		// 每個標示都有來源和寫明實際檢查內容的句子；整份輸出沒有籠統的「檢查過」（D265）。
		const marks = matrix.rows.flatMap((row: Json) => [...row.marks, ...row.scenarios.flatMap((cell: Json) => [cell.mark, cell.examplesMark]), ...row.lifecycle.map((cell: Json) => cell.mark)]).filter((mark: Json | undefined) => mark !== undefined)
		expect(marks.length).toBeGreaterThanOrEqual(4)
		for (const mark of marks) {
			expect(['event_path_replay', 'anchored_event_on_derived_path', 'decision_table_checker', 'examples_consistent']).toContain(mark.source)
			expect(mark.claim.length).toBeGreaterThan(30)
		}
		expect(JSON.stringify(matrix)).not.toMatch(/"(?:checked|verified)":\s*true/u)
		expect(JSON.stringify(matrix)).not.toContain('"revision"')

		// 缺口和交接的需求覆蓋是同一份計算（D84）。
		const handoff = await call('GET', `/api/projects/${spec.slug}/handoff?${new URLSearchParams({ scope: ids.f!, branch: 'main' }).toString()}`, adminHeaders)
		expect(handoff.status, JSON.stringify(handoff.body)).toBe(200)
		const handoffGaps = handoff.body.readiness.advisory.filter((item: Json) => item.kind === 'coverageGap' && item.finding.code === 'coverage.no_evidence').map((item: Json) => item.finding.node)
		expect(handoffGaps).toEqual([ids.r4])
	})

	it('filters the matrix by Feature and pages it (P1-26)', async () => {
		const filtered = await onMain('/traceability', { feature: ids.x! })
		expect(filtered.rows.map((row: Json) => row.rule.id)).toEqual([ids.x1])
		// 摘要是篩選後的列；整個 Workspace 的另外給。篩選用的 Feature 清單不跟著縮。
		expect(filtered).toMatchObject({ total: 1, summary: { counted: 1, covered: 0, gaps: 1 }, workspace: { counted: 5, covered: 3, gaps: 2 } })
		expect(filtered.features.map((item: Json) => item.id)).toEqual([ids.f, ids.x])
		expect((await onMain('/traceability', { feature: ids.f! })).rows.map((row: Json) => row.rule.id)).toEqual([ids.r1, ids.r2, ids.r3, ids.r4])
		const page = await onMain('/traceability', { limit: '2' })
		expect(page.rows.map((row: Json) => row.rule.id)).toEqual([ids.r1, ids.r2])
		expect(page).toMatchObject({ total: 5, nextOffset: 2 })
		const last = await onMain('/traceability', { limit: '2', offset: '4' })
		expect(last.rows.map((row: Json) => row.rule.id)).toEqual([ids.x1])
		expect(last).not.toHaveProperty('nextOffset')
		// 不是 Feature 的 ID 不能拿來篩。
		expect(await view('/traceability', { branch: 'main', feature: ids.r1! })).toMatchObject({ status: 404, body: { code: 'semantic.node_not_found' } })
		expect(await view('/traceability', { branch: 'main', limit: '0' })).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
		expect(await view('/traceability', { branch: 'main', limit: '501' })).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
	})

	it('draws the local relation graph one or two hops around a node (D142)', async () => {
		const near = await onMain(`/relations/${ids.f}`)
		expect(near).toMatchObject({ source: { branch: 'main' }, center: ids.f, depth: 1, truncated: false })
		expect(near.nodes.map((node: Json) => [node.id, node.kind, node.distance, node.title])).toEqual([
			[ids.f, 'feature', 0, '門禁'],
			[ids.r1, 'rule', 1, '只有住戶能開門。'],
			[ids.r2, 'rule', 1, '管理員可以開門，訪客不行。'],
			[ids.r3, 'rule', 1, '門開著時才回報可通過。'],
			[ids.r4, 'rule', 1, '進出要留下紀錄。'],
			[ids.st, 'story', 1, '管好出入口'],
		])
		expect(near.edges.map((edge: Json) => [edge.from, edge.relation, edge.to])).toEqual([[ids.r1, 'parent', ids.f], [ids.r2, 'parent', ids.f], [ids.r3, 'parent', ids.f], [ids.r4, 'parent', ids.f], [ids.st, 'motivates', ids.f]])
		// 兩層：從 Feature 走到 Rule 的 Scenario、Lifecycle 和名詞。
		const far = await onMain(`/relations/${ids.f}`, { depth: '2' })
		expect(far.depth).toBe(2)
		const distance = Object.fromEntries(far.nodes.map((node: Json) => [node.id, node.distance]))
		expect(distance).toMatchObject({ [ids.f!]: 0, [ids.r1!]: 1, [ids.s1!]: 2, [ids.s5!]: 2, [ids.door!]: 2, [ids.role!]: 2 })
		expect(distance).not.toHaveProperty(ids.x!)
		const around = await onMain(`/relations/${ids.r1}`)
		expect(around.nodes.map((node: Json) => node.id).sort()).toEqual([ids.r1, ids.f, ids.s1, ids.door].sort())
		expect(around.edges).toContainEqual({ from: ids.s1, to: ids.r1, relation: 'demonstrates', category: 'relation' })
		expect(around.edges).toContainEqual({ from: ids.r1, to: ids.door, relation: 'anchors.lifecycle', category: 'structural' })
		// 指到資源裡面的元素（決策表的輸出、名詞的列舉值）的參照，畫成指到持有它的資源，帶上元素；同一對節點之間不同的元素各是一條。
		const table = await onMain(`/relations/${ids.s5}`)
		expect(table.nodes.map((node: Json) => [node.id, node.kind]).sort()).toEqual([[ids.s5, 'scenario'], [ids.r2, 'rule'], [ids.role, 'noun']].sort())
		expect(table.edges).toContainEqual({ from: ids.s5, to: ids.r2, relation: 'examples.output', category: 'structural', element: { id: expect.any(String), kind: 'decisionTableOutput' } })
		expect(table.edges.filter((edge: Json) => edge.from === ids.s5 && edge.to === ids.role && edge.element?.kind === 'enumValue')).toHaveLength(2)
		// 每條邊至少有一端比 `depth` 近：一層時只畫碰到中心的邊，兩層時第一層節點之間的關聯也畫出來（Rule 的決策表讀名詞）。
		const direct = { from: ids.r2, to: ids.role, relation: 'decisionTable.noun', category: 'structural' }
		expect(table.edges).not.toContainEqual(direct)
		expect((await onMain(`/relations/${ids.s5}`, { depth: '2' })).edges).toContainEqual(direct)
		// 節點太多時截斷並標明，不默默少畫。
		const cut = await onMain(`/relations/${ids.f}`, { depth: '2', limit: '3' })
		expect(cut.truncated).toBe(true)
		expect(cut.nodes).toHaveLength(3)
		const shown = new Set(cut.nodes.map((node: Json) => node.id))
		for (const edge of cut.edges) expect(shown.has(edge.from) && shown.has(edge.to)).toBe(true)
		expect(await view('/relations/01a2755a-0000-7000-8000-000000000000', { branch: 'main' })).toMatchObject({ status: 404, body: { code: 'semantic.node_not_found' } })
		expect(await view(`/relations/${ids.f}`, { branch: 'main', depth: '3' })).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
	})

	it('previews an open change set and counts accepted evidence the same way as the handoff (D84, D387)', async () => {
		const client = await connect(spec.slug, await createToken(spec.slug, adminHeaders, ['semantic.write']))
		try {
			const changeSetId = await openChangeSet('改寫 r4')
			const node = await tool(client, 'get_semantic_node', { changeSetId, id: ids.r4 })
			const written = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'update', id: ids.r4, data: { ...node.body.node.data, statement: '進出都要留下紀錄，保存一年。' } }], expectedRevisions: { [ids.r4!]: node.body.resource.revision } })
			expect(written, JSON.stringify(written.body)).toMatchObject({ isError: false, body: { written: true } })
			// 變更集的預覽看得到改過的主張；main 沒變。
			const preview = await view('', { changeSetId })
			expect(preview.status, JSON.stringify(preview.body)).toBe(200)
			expect(preview.body.source).toEqual({ changeSetId })
			const statementOf = (outline: Json) => outline.entries.find((item: Json) => item.id === ids.f).rules.find((item: Json) => item.id === ids.r4).statement
			expect(statementOf(preview.body)).toBe('進出都要留下紀錄，保存一年。')
			expect(statementOf(await onMain(''))).toBe('進出要留下紀錄。')
			expect((await view(`/nodes/${ids.r4}`, { changeSetId })).body.node.statementText).toBe('進出都要留下紀錄，保存一年。')
			const matrix = await view('/traceability', { changeSetId, feature: ids.f! })
			expect(rowOf(matrix.body, ids.r4!)).toMatchObject({ rule: { statement: '進出都要留下紀錄，保存一年。' }, status: 'gap' })
			expect((await view(`/relations/${ids.r4}`, { changeSetId })).body.nodes.map((item: Json) => item.id).sort()).toEqual([ids.r4, ids.f].sort())
			// 根是 FSM 的 Lifecycle 欄：顯示名稱是根機器的 key，表的資料裡沒有，所以另外給每個欄的稱呼；MCP 的讀取不帶這一份。
			const again = await tool(client, 'get_semantic_node', { changeSetId, id: ids.r4 })
			const logTable = {
				key: 'log',
				inputs: [{ lifecycleId: ids.door }, 'role'],
				outputs: [{ key: 'kept', type: { type: 'enum', values: ['yes', 'no'] } }],
				hitPolicy: 'first',
				rules: [{ key: 'open', when: { door: 'opened' }, then: { kept: 'yes' } }, { key: 'rest', then: { kept: 'no' } }],
			}
			const tabled = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'update', id: ids.r4, data: { ...again.body.node.data, decisionTable: logTable } }], expectedRevisions: { [ids.r4!]: again.body.resource.revision } })
			expect(tabled, JSON.stringify(tabled.body)).toMatchObject({ isError: false, body: { written: true } })
			const shown = (await view(`/nodes/${ids.r4}`, { changeSetId })).body
			expect(shown.node.data.decisionTable.rules[0].when).toEqual({ door: 'opened' })
			expect(shown.decisionTableColumns).toEqual([{ id: shown.node.data.decisionTable.inputs[0].id, key: 'door', display: 'door' }, { id: shown.node.data.decisionTable.inputs[1].id, key: 'role', display: 'role' }])
			expect((await tool(client, 'get_semantic_node', { changeSetId, id: ids.r4 })).body).not.toHaveProperty('decisionTableColumns')
			expect((await call('POST', `/api/projects/${spec.slug}/change-sets/${changeSetId}/abandon`, adminHeaders)).status).toBe(200)
			// 放棄之後不再是來源。
			expect(await view('', { changeSetId })).toMatchObject({ status: 404, body: { code: 'semantic.source_not_found' } })
		}
		finally {
			await client.close()
		}
		// 在 main 上接受 x1 的驗證依據（Decision，D387）：矩陣把它算成有依據，種類是 accepted，沒有層級以外的說法。
		const opened = await call('POST', `/api/projects/${spec.slug}/review-threads`, adminHeaders, { anchor: { node: ids.x1 }, at: { branch: 'main' }, body: '這條怎麼驗？', blocking: false })
		expect(opened.status, JSON.stringify(opened.body)).toBe(201)
		const accepted = await call('POST', `/api/projects/${spec.slug}/review-threads/${opened.body.thread.id}/resolve`, adminHeaders, { at: { branch: 'main' }, decision: { body: '櫃檯每天人工核對。', kind: 'accept_as_evidence' } })
		expect(accepted.status, JSON.stringify(accepted.body)).toBe(200)
		const after = await onMain('/traceability', { feature: ids.x! })
		expect(after.summary).toEqual({ counted: 1, covered: 1, gaps: 0 })
		expect(rowOf(after, ids.x1!)).toMatchObject({ status: 'covered', evidence: [{ kind: 'accepted', decisionId: opened.body.thread.id }] })
		expect(after.workspace).toEqual({ counted: 5, covered: 4, gaps: 1 })
	})

	it('names the source and refuses what it cannot read (D84): no default, long-lived branches and open change sets only, members only', async () => {
		for (const rest of ['', `/nodes/${ids.r1}`, '/traceability', `/relations/${ids.f}`]) {
			// 沒有預設來源；兩個都給也不行。
			expect(await view(rest, {}), rest).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			expect(await view(rest, { branch: 'main', changeSetId: 'x' }), rest).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			for (const branch of ['feature/x', 'main~1', 'refs/heads/main', ' main'])
				expect(await view(rest, { branch }), `${rest} ${branch}`).toMatchObject({ status: 404, body: { status: 'not_found', code: 'semantic.source_not_found', diagnostics: [{ code: 'semantic.source_not_found', path: '/' }] } })
			expect(await view(rest, { changeSetId: 'no-such-change-set' }), rest).toMatchObject({ status: 404, body: { code: 'semantic.source_not_found' } })
			// 未初始化的專案沒有規格可讀。
			expect(await view(rest, { branch: 'main' }, adminHeaders, fresh.slug), rest).toMatchObject({ status: 409, body: { code: 'project.uninitialized' } })
			// 不是成員：和專案不存在一樣。
			const outsider = await cookieOf(await createPasswordAccount({ accounts: await getAccountService() }))
			expect((await view(rest, { branch: 'main' }, outsider)).status, rest).toBe(404)
			expect((await view(rest, { branch: 'main' }, { 'content-type': 'application/json' })).status, rest).toBe(401)
		}
		// 任何成員都讀得到（和交接一樣只看成員身分）。
		expect((await view('/traceability', { branch: 'main' }, await member(spec, ['qa']))).status).toBe(200)
		// 專案的 token 讀自己的專案；別的專案的不行。
		const token = { 'authorization': `Bearer ${await createToken(spec.slug, adminHeaders, [])}`, 'content-type': 'application/json' }
		expect((await view('', { branch: 'main' }, token)).status).toBe(200)
		expect((await view('', { branch: 'main' }, token, fresh.slug)).status).toBe(401)
	})
})
