import { rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import changeSetsPostRoute from '../server/api/projects/[slug]/change-sets.post'
import abandonRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/abandon.post'
import handoffRoute from '../server/api/projects/[slug]/handoff.get'
import reviewThreadsPostRoute from '../server/api/projects/[slug]/review-threads.post'
import reviewThreadResolveRoute from '../server/api/projects/[slug]/review-threads/[threadId]/resolve.post'
import outlineRoute from '../server/api/projects/[slug]/semantic.get'
import nodeRoute from '../server/api/projects/[slug]/semantic/nodes/[nodeId].get'
import relationsRoute from '../server/api/projects/[slug]/semantic/relations/[nodeId].get'
import ruleExamplesRoute from '../server/api/projects/[slug]/semantic/rules/[nodeId]/examples.get'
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
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { ClaimRunError, setClaimExecutor } from '../src/platform/semantic/claim-runner'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { useSlicedClaims, write } from './support/expressions'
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
// (5) 結構化內文（W-03i2）：決策表的檢查結果和區域、名詞被誰引用、Lifecycle 的三種畫面、例子表每一格的狀態；Rule 的例子怎麼用到它
//     （公式在每一列上的值、邊界、建議的例子列，規格 mutation 只在要求時算，D306、D347、D360）。資料本身的細節在 semantic-structured-views.test.ts。
// (6) Agent 讀得到同一份（D425）：MCP 的 `get_semantic_node` 讀 Rule 帶決策表的檢查結果、讀 Scenario 帶邊界和建議的例子列、讀名詞帶被誰引用；
//     `get_coverage` 讀追溯矩陣的測試依據覆蓋，和 HTTP 的回應相同。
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

/** 讀到要等證明的內容都有結果為止（讀取不等，D499）。 */
const ready = <T>(read: () => Promise<T>): Promise<T> => vi.waitFor(async () => {
	const found = await read()
	expect(JSON.stringify(found)).not.toMatch(/"(?:suggestions|checks)Pending":true/u)
	return found
}, { timeout: 20_000 })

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
		router.get('/api/projects/:slug/semantic/rules/:nodeId/examples', ruleExamplesRoute)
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

	async function toolNamesOf(client: Client): Promise<readonly string[]> {
		return (await client.listTools()).tools.map(item => item.name)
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
		// Workbench 一次讀完整份（#427）。
		expect(await onMain('', { limit: '5000' })).toEqual(outline)
		expect(await call('GET', `/api/projects/${spec.slug}/semantic?branch=main&limit=5001`, adminHeaders)).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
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
		// 閱讀模式的第 2 層（D435 (4)）：決策表用第一條規則寫成一句，只有錨點的 Rule 用狀態圖的一小段。沒有矛盾和缺口時不帶 `problems`。
		expect((await onMain(`/nodes/${ids.r2}`)).example).toMatchObject({ kind: 'table', when: [{ label: '角色', value: 'admin' }], then: [{ value: 'yes' }] })
		expect(anchored.example).toMatchObject({ kind: 'anchor', fragments: [{ lifecycleId: ids.door, anchorKind: 'permission', at: 'event' }] })
		expect(anchored).not.toHaveProperty('problems')
		// Feature 帶它的 Rule；Lifecycle 和名詞也打得開。
		expect((await onMain(`/nodes/${ids.f}`)).rules.map((item: Json) => item.id)).toEqual([ids.r1, ids.r2, ids.r3, ids.r4])
		// Feature 頁（D457、D460）：Rule 照 rank，每條帶正確性標記（和追溯矩陣同一份覆蓋）；每個情境帶步驟的分段。
		const feature = await onMain(`/nodes/${ids.f}`)
		expect(feature.featurePage.rules.map((item: Json) => item.id)).toEqual([ids.r1, ids.r2, ids.r3, ids.r4])
		expect(feature.featurePage.rules.every((item: Json) => ['verified', 'mismatch', 'partial', 'text_only'].includes(item.mark as string))).toBe(true)
		const listed = [...feature.featurePage.keyScenarios, ...feature.featurePage.otherScenarios]
		expect(listed).toContain(ids.s1)
		expect(Object.keys(feature.readingText.scenarioSteps).sort()).toEqual([...listed].sort())
		expect(feature).not.toHaveProperty('reading')
		// Scenario 的閱讀畫面（D435 (5)）：走得通的 eventPath 帶路徑和那個 Lifecycle 的狀態圖；Lifecycle 列出經過它的 Scenario。
		const walked = (await onMain(`/nodes/${ids.s1}`)).scenarioReading
		expect(walked.path).toMatchObject({ lifecycleId: ids.door, status: 'walked' })
		expect(walked.diagrams).toHaveLength(1)
		expect(walked).not.toHaveProperty('firstRow')
		expect((await onMain(`/nodes/${ids.s5}`)).scenarioReading).not.toHaveProperty('path')
		expect((await onMain(`/nodes/${ids.door}`)).scenarios.map((item: Json) => [item.id, item.title, item.path?.status])).toEqual([[ids.s1, '住戶刷卡開門', 'walked']])
		expect(anchored).not.toHaveProperty('scenarioReading')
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
		// 每條有依據的 Rule 帶它最強的層級（D451 第 (6) 點）：r1 只有宣告的 Scenario（結構），r2 有決策表檢查（證明），r3 是 invariant 錨點（結構）；缺口沒有。
		expect(matrix.rows.map((row: Json) => [row.rule.id, row.strongestLevel])).toEqual([[ids.r1, 'structure'], [ids.r2, 'proved'], [ids.r3, 'structure'], [ids.r4, undefined], [ids.x1, undefined]])
		for (const id of [ids.r4!, ids.x1!]) expect(rowOf(matrix, id)).not.toHaveProperty('strongestLevel')
		expect(matrix.summary.byLevel).toEqual({ structure: 2, examples: 0, sampled: 0, bounded: 0, proved: 1 })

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
		// 範例的目標、命中和斷言（D455 第 (1) 點）：r2 的決策表每個分支都有列命中、預期值一致，有關的情境帶 title 和每一種結果的列數；其他 Rule 沒有例子檢查得了的目標，標成只有文字。
		expect(r2.exampleTargets.targets.map((target: Json) => [target.kind, target.result])).toEqual([['decision_branch', 'passed'], ['decision_branch', 'passed']])
		expect(r2.exampleTargets.targets.flatMap((target: Json) => target.scenarios.map((item: Json) => [item.scenarioId, item.title, item.counts]))).toEqual([[ids.s5, '依角色開門', { passed: 1 }], [ids.s5, '依角色開門', { passed: 1 }]])
		for (const id of [ids.r1!, ids.r3!, ids.r4!, ids.x1!]) expect(rowOf(matrix, id).exampleTargets).toMatchObject({ targets: [], textOnly: true })
		expect(matrix.summary.exampleTargets).toEqual({ counts: { not_hit: 0, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 2 }, textOnly: 4 })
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

	it('gives Agents the same coverage through get_coverage: the source named, filtered by Feature, paged, refused the same way (D425, D84)', async () => {
		// 沒有任何權限的 token 也讀得到（和交接一樣只看成員身分）。
		const client = await connect(spec.slug, await createToken(spec.slug, adminHeaders, []))
		try {
			expect(await toolNamesOf(client)).toContain('get_coverage')
			const whole = await tool(client, 'get_coverage', { at: { branch: 'main' } })
			expect(whole, JSON.stringify(whole.body)).toMatchObject({ isError: false })
			expect(whole.body).toEqual(await onMain('/traceability'))
			expect((await tool(client, 'get_coverage', { at: { branch: 'main' }, feature: ids.x })).body).toEqual(await onMain('/traceability', { feature: ids.x! }))
			const page = await tool(client, 'get_coverage', { at: { branch: 'main' }, limit: 2, offset: 2 })
			expect(page.body.rows.map((row: Json) => row.rule.id)).toEqual([ids.r3, ids.r4])
			expect(page.body).toMatchObject({ total: 5, nextOffset: 4 })
			expect(await tool(client, 'get_coverage', { at: { branch: 'main' }, feature: ids.r1 })).toMatchObject({ isError: true, body: { code: 'semantic.node_not_found' } })
			expect(await tool(client, 'get_coverage', {})).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(client, 'get_coverage', { at: { branch: 'main' }, limit: 501 })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(client, 'get_coverage', { at: { branch: 'feature/x' } })).toMatchObject({ isError: true, body: { code: 'semantic.source_not_found' } })
		}
		finally {
			await client.close()
		}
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

	it('gives the structured content of a node: the check of a decision table with its regions, who refers to a noun, the views of a Lifecycle (W-03i2, P1-26)', async () => {
		// 決策表：和 validate 同一份判斷的結果，區域用欄的 key 和傳輸值寫。這張表完整、沒有缺口也沒有矛盾。
		const tabled = await onMain(`/nodes/${ids.r2}`)
		const table = tabled.node.data.decisionTable
		expect(tabled.decisionTableCheck).toEqual({ findings: [], analysis: {
			status: 'complete', gap: { exists: false }, contradiction: { exists: false },
			gaps: { boxes: [], total: 0 }, overlaps: { groups: [], total: 0 }, contradictions: { groups: [], total: 0 }, unreachable: [], ineffective: [],
			rules: [
				{ id: table.rules[0].id, matches: { boxes: [{ role: 'admin' }], total: 1 }, decides: { boxes: [{ role: 'admin' }], total: 1 } },
				{ id: table.rules[1].id, matches: { boxes: [{ role: 'guest' }], total: 1 }, decides: { boxes: [{ role: 'guest' }], total: 1 } },
			],
			outputs: [{ output: table.outputs[0].id, total: 2, groups: [{ values: ['yes'], region: { boxes: [{ role: 'admin' }], total: 1 } }, { values: ['no'], region: { boxes: [{ role: 'guest' }], total: 1 } }] }],
			guards: [],
		} })
		expect(await onMain(`/nodes/${ids.r1}`)).not.toHaveProperty('decisionTableCheck')
		// 名詞：型別、JSON Schema，還有被誰引用（哪一種引用、引用到哪個 enum 值）。
		const noun = await onMain(`/nodes/${ids.role}`)
		expect(noun.noun).toMatchObject({ type: expect.any(String), jsonSchema: { enum: ['admin', 'guest'] } })
		const values = noun.node.data.type.values.map((item: Json) => item.id)
		expect(noun.referencedBy).toEqual({ truncated: false, nodes: [
			{ id: ids.r2, kind: 'rule', deleted: false, title: '管理員可以開門，訪客不行。', relations: ['decisionTable.noun'] },
			{ id: ids.s5, kind: 'scenario', deleted: false, title: '依角色開門', relations: ['examples.enumValue', 'examples.noun'], elements: [{ id: values[0], kind: 'enumValue' }, { id: values[1], kind: 'enumValue' }] },
		] })
		expect(tabled).not.toHaveProperty('referencedBy')
		// Lifecycle：要哪幾種畫面就給哪幾種（狀態圖、折疊圖、可用事件表）；FSM 沒有折疊圖。
		const door = await onMain(`/nodes/${ids.door}`, { lifecycleViews: 'diagrams,folded,enabled' })
		expect(door.lifecycleViews.diagrams).toMatchObject({ truncated: false, members: [{ initial: 'closed', states: [{ key: 'closed', final: false }, { key: 'opened', final: false }], transitions: [{ source: 'closed', event: 'open', target: 'opened' }, { source: 'opened', event: 'close', target: 'closed' }] }] })
		expect(door.lifecycleViews.folded).toBeNull()
		expect(door.lifecycleViews.enabled).toEqual({ status: 'complete', events: ['open', 'close'], total: 2, rows: [{ state: ['closed'], final: false, transitions: [{ event: 'open', target: ['opened'] }] }, { state: ['opened'], final: false, transitions: [{ event: 'close', target: ['closed'] }] }] })
		expect(await onMain(`/nodes/${ids.door}`)).not.toHaveProperty('lifecycleViews')
		// Workbench 讀每一種節點都帶這個參數：不是 Lifecycle 的節點照常回傳，沒有這個欄位。
		expect(await onMain(`/nodes/${ids.r1}`, { lifecycleViews: 'diagrams,folded' })).not.toHaveProperty('lifecycleViews')
		// 例子表：每一格和算出來的值一致或矛盾。
		const examples = (await onMain(`/nodes/${ids.s5}`)).examples
		expect(examples.rows.map((row: Json) => [row.title, row.expects.map((cell: Json) => [cell.display, cell.status, cell.actual]), row.tables])).toEqual([
			['管理員', [['access.allowed', 'consistent', 'yes']], [{ table: 'access', status: 'consistent' }]],
			['訪客', [['access.allowed', 'consistent', 'no']], [{ table: 'access', status: 'consistent' }]],
		])
		// 例子表每個欄的稱呼（只有 Workbench 的讀取帶）：key 對得上 key 檢視的 `values` 和 `expect`，`target` 是欄指到的節點或元素。
		const shown = await onMain(`/nodes/${ids.s5}`)
		const stored = shown.node.data.examples
		const output = (await onMain(`/nodes/${ids.r2}`)).node.data.decisionTable.outputs[0].id
		expect(shown.examplesColumns).toEqual([
			{ id: stored.inputs[0].id, key: 'role', display: 'role', kind: 'noun', target: ids.role },
			{ id: stored.expects[0].id, key: 'access.allowed', display: 'access.allowed', kind: 'output', target: output },
		])
		expect(Object.keys(stored.rows[0].values)).toEqual([shown.examplesColumns[0].key])
		expect(Object.keys(stored.rows[0].expect)).toEqual([shown.examplesColumns[1].key])
		// 沒有例子表的節點不帶。
		expect(await onMain(`/nodes/${ids.s1}`)).not.toHaveProperty('examplesColumns')
	})

	it('reads how the examples exercise a Rule: values on each row, boundaries, suggested rows, and spec mutation only on demand (W-03i2; D306, D347, D360)', async () => {
		// main 上的 r2 只有決策表：沒有公式，所以沒有值；規格 mutation 不要求就不算。
		const plain = await onMain(`/rules/${ids.r2}/examples`)
		expect(plain).toMatchObject({ source: { branch: 'main' }, rule: ids.r2, values: { scenarios: [], total: 0 }, findings: [] })
		expect(plain).not.toHaveProperty('mutation')
		expect((await onMain(`/rules/${ids.r2}/examples`, { mutation: 'true' })).mutation).toMatchObject({ rule: ids.r2, status: 'complete', truncated: false, findings: [] })
		// 不是 Rule、不存在：和節點的讀取同一種拒絕。
		expect(await view(`/rules/${ids.s5}/examples`, { branch: 'main' })).toMatchObject({ status: 404, body: { code: 'semantic.node_not_found' } })
		expect(await view('/rules/01a2755a-0000-7000-8000-000000000000/examples', { branch: 'main' })).toMatchObject({ status: 404, body: { code: 'semantic.node_not_found' } })
		expect(await view(`/rules/${ids.r2}/examples`, {})).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
		expect(await view(`/rules/${ids.r2}/examples`, { branch: 'main', mutation: 'maybe' })).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
		expect(await view(`/rules/${ids.r2}/examples`, { branch: 'feature/x' })).toMatchObject({ status: 404, body: { code: 'semantic.source_not_found' } })
		expect((await view(`/rules/${ids.r2}/examples`, { branch: 'main' }, { 'content-type': 'application/json' })).status).toBe(401)
		// 在變更集裡寫一條帶公式的 Rule 和它的例子：押金滿 500 元免收手續費。例子只有 500 和 0，門檻的另一邊（499）沒有例子。
		const client = await connect(spec.slug, await createToken(spec.slug, adminHeaders, ['semantic.write']))
		try {
			const changeSetId = await openChangeSet('訪客押金')
			const money = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } })
			const written = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [
				{ op: 'create', kind: 'noun', alias: 'tmp:deposit', data: { key: 'deposit', title: '押金', definition: '訪客押的金額。', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
				{ op: 'create', kind: 'rule', alias: 'tmp:fee', data: { parent: ids.x, statement: '押金滿 500 元免收手續費，否則收 100 元。', expression: {
					formulas: { fee: { title: '手續費', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, expression: { op: 'if', condition: { predicate: 'waived' }, then: money('0'), else: money('100') } } },
					predicates: { waived: { title: '免收', predicate: { op: 'gte', args: [{ noun: 'deposit' }, money('500')] } } },
				} } },
				{ op: 'create', kind: 'scenario', alias: 'tmp:fees', data: { title: '手續費的例子', when: ['訪客登記'], then: ['看到手續費'], demonstrates: ['tmp:fee'], examples: { inputs: ['deposit'], expects: ['fee'], rows: [
					{ title: '剛好免收', source: 'requirement', values: { deposit: '500' }, expect: { fee: '0' } },
					{ title: '要收', source: 'requirement', values: { deposit: '0' }, expect: { fee: '100' } },
				] } } },
			] })
			expect(written, JSON.stringify(written.body)).toMatchObject({ isError: false, body: { written: true } })
			const made = written.body.aliases as Record<string, string>
			const [fee, deposit, fees] = [made['tmp:fee']!, made['tmp:deposit']!, made['tmp:fees']!]
			// 主張沒有結果時（D499）：Rule 和 Feature 的內容照樣回，標明沒有結果，不是沒有問題；下一次讀就算得出來。
			// 寫入之後在背景算的可能已經有結果、跟著索引留著：等它排完，索引重建，這次讀取才真的拿不到。
			await getServerRuntime().claims.settled()
			clearDerivedIndexCache()
			setClaimExecutor(async () => { throw new ClaimRunError('the check worker stopped') })
			try {
				// 第一次讀馬上回，標「還在檢查」；死掉之後標「沒有結果」。
				expect((await view(`/nodes/${fee}`, { changeSetId })).body).toMatchObject({ checksPending: true, node: { id: fee } })
				const unchecked = await vi.waitFor(async () => {
					const found = await ready(() => view(`/nodes/${fee}`, { changeSetId }))
					expect(found, JSON.stringify(found.body)).toMatchObject({ status: 200, body: { checksUnavailable: true, node: { id: fee }, example: expect.anything() } })
					return found
				}, { timeout: 20_000 })
				expect(unchecked.body).not.toHaveProperty('checksPending')
				// 按了才算的規格 mutation 算到一半停了：說沒有結果，不是伺服器錯誤。
				expect((await view(`/rules/${fee}/examples`, { changeSetId, mutation: 'true' })).body.mutation).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('ask again') })
				expect(unchecked.body).not.toHaveProperty('problems')
				expect(unchecked.body.definitions.map((item: Json) => [item.key, item.checksUnavailable, item.checks, item.checksSkipped])).toEqual([['fee', true, undefined, undefined], ['waived', true, undefined, undefined]])
				const page = await ready(() => view(`/nodes/${ids.x}`, { changeSetId }))
				// Feature 自己沒有主張；這條 Rule 的依據（情境）不讀主張，所以照樣知道。
				expect(page).toMatchObject({ status: 200, body: { featurePage: { rules: expect.arrayContaining([expect.objectContaining({ id: fee, covered: true })]) } } })
				expect(page.body).not.toHaveProperty('checksUnavailable')
			}
			finally { useSlicedClaims() }
			const shown = await vi.waitFor(async () => {
				const { body } = await ready(() => view(`/nodes/${fee}`, { changeSetId }))
				expect(body).not.toHaveProperty('checksUnavailable')
				return body
			}, { timeout: 20_000 })
			const definition = Object.fromEntries(shown.definitions.map((item: Json) => [item.key, item.id])) as Record<string, string>
			const rows = (await ready(() => view(`/nodes/${fees}`, { changeSetId }))).body.node.data.examples.rows.map((row: Json) => row.id)
			const read = await ready(() => view(`/rules/${fee}/examples`, { changeSetId }))
			expect(read.status, JSON.stringify(read.body)).toBe(200)
			expect(read.body).toMatchObject({ source: { changeSetId }, rule: fee })
			// 公式和 Predicate 在每一列上的值（Predicate 只被公式讀，照樣有值）。
			expect(read.body.values).toEqual({ total: 2, scenarios: [{ id: fees, title: '手續費的例子', rows: [
				{ row: rows[0], title: '剛好免收', values: { [definition.fee!]: { value: '0' }, [definition.waived!]: { value: true } } },
				{ row: rows[1], title: '要收', values: { [definition.fee!]: { value: '100' }, [definition.waived!]: { value: false } } },
			] }] })
			// 邊界：門檻兩邊都要有例子，缺 499 那一邊；建議的例子列帶名詞的 key 和標題，不儲存（11 §6）。
			expect(read.body.boundaries).toMatchObject({ rows: 2, thresholds: { covered: 0, total: 1 }, domainEnds: { covered: 2, total: 2 }, claim: expect.stringContaining('thresholds with examples on both sides: 0/1') })
			expect(read.body.findings.map((finding: Json) => [finding.kind, finding.code, finding.target, finding.suggestions])).toEqual([
				['information', 'example.boundary_uncovered', definition.waived, [{ inputs: [{ noun: deposit, key: 'deposit', title: '押金', value: '499' }], reason: 'boundary', note: expect.any(String) }]],
			])
			expect(read.body).not.toHaveProperty('mutation')
			// 規格 mutation 按需計算（D360）：把 500 改成 499 沒有例子分得出來，是資訊，不是錯誤。
			const mutated = (await ready(() => view(`/rules/${fee}/examples`, { changeSetId, mutation: 'true' }))).body
			expect(mutated.values).toEqual(read.body.values)
			expect(mutated.mutation).toMatchObject({ rule: fee, status: 'complete', truncated: false, counts: { mutants: 6, killed: 5, equivalent: 0, survived: 1, unknown: 0 } })
			expect(mutated.mutation.findings.map((finding: Json) => [finding.kind, finding.code, finding.mutant, finding.suggestions.map((row: Json) => [row.reason, row.inputs])])).toEqual([
				['information', 'example.weak', { layer: 'expression', change: 'decrease', before: '500 TWD', after: '499 TWD' }, [['mutant', [{ noun: deposit, key: 'deposit', title: '押金', value: '499' }]]]],
			])
			// 名詞被公式和例子表引用；Rule 的節點讀取帶公式的文字（由結構產生）和檢查。
			expect((await view(`/nodes/${deposit}`, { changeSetId })).body.referencedBy.nodes.map((node: Json) => [node.id, node.relations])).toEqual([[fee, ['expression.noun']], [fees, ['examples.noun']]])
			expect(shown.definitions.map((item: Json) => [item.kind, item.key, item.text])).toEqual([['formula', 'fee', '手續費 = if 免收 then 0 TWD else 100 TWD'], ['predicate', 'waived', '免收 ⇔ 押金 ≥ 500 TWD']])
			// 變更集裡的 Rule 在 main 上不存在。
			expect(await view(`/rules/${fee}/examples`, { branch: 'main' })).toMatchObject({ status: 404, body: { code: 'semantic.node_not_found' } })
			// MCP 的節點讀取（D425，24 §1 結構化內容的「讀取」）：Scenario 附上它示範、例子列算到的 Rule 的邊界和建議的例子列，和 Workbench 的
			// Rule 檢視同一份；Rule 附上決策表的檢查結果、名詞附上被誰引用，和 Workbench 的節點檢視同一份。
			const scenarioNode = await ready(() => tool(client, 'get_semantic_node', { at: { changeSetId }, id: fees }))
			expect(scenarioNode, JSON.stringify(scenarioNode.body)).toMatchObject({ isError: false })
			expect(scenarioNode.body.boundaries).toEqual([{ rule: { id: fee, statement: '押金滿 500 元免收手續費，否則收 100 元。' }, via: ['demonstrates', 'examples'], boundaries: read.body.boundaries, findings: read.body.findings }])
			// 只有決策表、沒有門檻的 Rule 沒有邊界：有例子表的 Scenario 照樣帶（空的）；沒有例子表的 Scenario、其他種類的節點不帶。
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: ids.s5 })).body.boundaries).toEqual([])
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: ids.s1 })).body).not.toHaveProperty('boundaries')
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: fee })).body).not.toHaveProperty('boundaries')
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: fee })).body).not.toHaveProperty('decisionTableCheck')
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: ids.r2 })).body.decisionTableCheck).toEqual((await onMain(`/nodes/${ids.r2}`)).decisionTableCheck)
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: deposit })).body.referencedBy).toEqual((await view(`/nodes/${deposit}`, { changeSetId })).body.referencedBy)
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, key: 'deposit' })).body.referencedBy).toEqual((await view(`/nodes/${deposit}`, { changeSetId })).body.referencedBy)
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: fee })).body).not.toHaveProperty('referencedBy')
			// 測試依據覆蓋的讀取工具（D425）：和 Workbench 的追溯矩陣同一份，來源一樣由呼叫端指定。
			const coverage = await ready(() => tool(client, 'get_coverage', { at: { changeSetId }, feature: ids.x }))
			expect(coverage, JSON.stringify(coverage.body)).toMatchObject({ isError: false })
			expect(coverage.body).toEqual((await view('/traceability', { changeSetId, feature: ids.x! })).body)
			expect(rowOf(coverage.body, fee)).toMatchObject({ status: 'covered', boundaries: read.body.boundaries, findings: [{ code: 'example.boundary_uncovered', target: definition.waived }] })
			// 只被例子列算到、沒有被示範的 Rule 也帶，`via` 只有 examples（這張表示範的是 x1，x1 沒有門檻，所以不列）；邊界是整個 Workspace 的（兩張表一起算），和 Workbench 的 Rule 檢視一樣。
			// 標記刪除的 Scenario 不帶。
			const more = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [
				{ op: 'create', kind: 'scenario', alias: 'tmp:more', data: { title: '更多手續費的例子', when: ['訪客登記'], then: ['看到手續費'], demonstrates: [ids.x1], examples: { inputs: ['deposit'], expects: ['fee'], rows: [
					{ title: '差一元', source: 'requirement', values: { deposit: '499' }, expect: { fee: '100' } },
				] } } },
				{ op: 'delete', id: fees },
			], expectedRevisions: { [fees]: scenarioNode.body.resource.revision } })
			expect(more, JSON.stringify(more.body)).toMatchObject({ isError: false, body: { written: true } })
			const again = (await ready(() => view(`/rules/${fee}/examples`, { changeSetId }))).body
			expect(again.boundaries).toMatchObject({ rows: 1, thresholds: { covered: 0, total: 1 } })
			const moreNode = await ready(() => tool(client, 'get_semantic_node', { at: { changeSetId }, id: (more.body.aliases as Record<string, string>)['tmp:more']! }))
			expect(moreNode.body.boundaries).toEqual([{ rule: { id: fee, statement: '押金滿 500 元免收手續費，否則收 100 元。' }, via: ['examples'], boundaries: again.boundaries, findings: again.findings }])
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: fees })).body).not.toHaveProperty('boundaries')
			expect((await call('POST', `/api/projects/${spec.slug}/change-sets/${changeSetId}/abandon`, adminHeaders)).status).toBe(200)
		}
		finally {
			await client.close()
		}
	})

	it('previews an open change set and counts accepted evidence the same way as the handoff (D84, D387)', async () => {
		const client = await connect(spec.slug, await createToken(spec.slug, adminHeaders, ['semantic.write']))
		try {
			const changeSetId = await openChangeSet('改寫 r4')
			const node = await tool(client, 'get_semantic_node', { at: { changeSetId }, id: ids.r4 })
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
			const again = await tool(client, 'get_semantic_node', { at: { changeSetId }, id: ids.r4 })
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
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: ids.r4 })).body).not.toHaveProperty('decisionTableColumns')
			// 變更集裡新寫的決策表：MCP 的檢查結果和 Workbench 的節點檢視同一份（D425）。
			expect(shown.decisionTableCheck).toBeDefined()
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: ids.r4 })).body.decisionTableCheck).toEqual(shown.decisionTableCheck)
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: ids.s5 })).body).not.toHaveProperty('examplesColumns')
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
		expect(after.summary).toEqual({ counted: 1, covered: 1, gaps: 0, byLevel: { structure: 1, examples: 0, sampled: 0, bounded: 0, proved: 0 }, normalization: { counted: 1, structured: 0, notNeeded: 0, hints: 0 }, exampleTargets: { counts: { not_hit: 0, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 0 }, textOnly: 1 }, operationOutcomes: { operations: 0, counts: { not_hit: 0, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 0 }, gaps: 0 } })
		expect(rowOf(after, ids.x1!)).toMatchObject({ status: 'covered', evidence: [{ kind: 'accepted', decisionId: opened.body.thread.id }] })
		expect(after.workspace).toEqual({ counted: 5, covered: 4, gaps: 1, byLevel: { structure: 3, examples: 0, sampled: 0, bounded: 0, proved: 1 }, normalization: { counted: 5, structured: 3, notNeeded: 0, hints: 0 }, exampleTargets: { counts: { not_hit: 0, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 2 }, textOnly: 4 }, operationOutcomes: { operations: 0, counts: { not_hit: 0, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 0 }, gaps: 0 } })
	})

	it('names the source and refuses what it cannot read (D84): no default, long-lived branches and open change sets only, members only', async () => {
		for (const rest of ['', `/nodes/${ids.r1}`, '/traceability', `/relations/${ids.f}`, `/rules/${ids.r1}/examples`]) {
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
