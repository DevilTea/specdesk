import { rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import changeSetsPostRoute from '../server/api/projects/[slug]/change-sets.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import projectMcpRoute from '../server/routes/projects/[slug]/mcp'
import type { JsonObject } from '../src/domain/validation'
import { FileNativePersistence } from '../src/persistence'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import type { DatabaseKind } from '../src/platform/database/connection'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { FIXTURE_RESOURCE_KIND } from '../src/platform/fixtures/fixture'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { TOPIC_RESOURCE_KIND } from '../src/platform/topics/topic'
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

// 驗收依據：Issue #265（owner 2026-12-17 選定的 B3 a'，原文：「讀內容的工具統一收 `at: { changeSetId } | { branch }`，讀 main 就不用先開變更集。
// 以變更集為對象的工具（validate、`get_changes`、`get_impact`、寫入等）維持頂層 `changeSetId`，照 D223。……舊的頂層 `changeSetId` 在讀取工具上
// 暫時當成 `at` 的別名」）；24 §1（D165：工具的名稱和參數在實作時決定）；D84（來源由呼叫端指定、沒有預設值，長期分支或變更集）；D223。
// (1) 每個讀內容的工具用 `at: { branch: 'main' }` 讀得到 main 的內容，不用開變更集。
// (2) `at: { changeSetId }` 和舊的頂層 `changeSetId` 是同一件事：兩種寫法的回應完全相同；同步在 main 上、沒有寫入的變更集讀到的和 main 也
//     完全相同，包括 revision，所以在分支上讀到的 revision 可以當成那個變更集的 expectedRevision。
// (3) 長期分支照 D84 的規則：別的長期分支讀到自己的內容；不是長期分支的拒絕（和 `get_coverage` 同一個代碼）。
// (4) 什麼都不給、或 `at` 和頂層 `changeSetId` 都給（即使相同）時拒絕：和既有的二擇一參數相同。
// (5) 以變更集為對象的工具維持頂層 `changeSetId`，不收 `at`（D223）。
// SQLite 和 PostgreSQL 跑同一份。

// 回應的 JSON 只在測試裡讀，不另外寫型別。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const cli = { kind: 'cli' as const, label: 'test' }
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1])

/** SDK 可能用 SSE 回應（`event: message` 加 `data:`）。 */
function jsonOf(text: string): Json {
	const data = text.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? text
	return JSON.parse(data) as Json
}

const DOOR = { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }
const ACCESS_TABLE: JsonObject = {
	key: 'access',
	inputs: ['role'],
	outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
	hitPolicy: 'unique',
	rules: [{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }],
}
/** main 上的規格：一個 Lifecycle、一個名詞、一個 Feature 和它的兩條 Rule（一條帶決策表）、一個帶例子表的 Scenario。 */
const SEED: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
	{ op: 'create', kind: 'noun', alias: 'tmp:role', data: { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } } },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '誰能開門。' } },
	{ op: 'create', kind: 'rule', alias: 'tmp:r1', data: { parent: 'tmp:f', statement: '只有住戶能開門。', anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'permission' }] } },
	{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: 'tmp:f', statement: '管理員可以開門，訪客不行。', decisionTable: ACCESS_TABLE } },
	{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '依角色開門', when: ['使用者刷卡'], then: ['門打開'], demonstrates: ['tmp:r2'], examples: { inputs: ['role'], expects: ['access.allowed'], rows: [
		{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'access.allowed': 'yes' } },
		{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'access.allowed': 'no' } },
	] } } },
]

describe.each(TEST_DATABASE_KINDS)('MCP read tools take at on %s (Issue #265, B3 a\')', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind: DatabaseKind) => {
	let database: TestDatabaseTarget
	let server: Server
	let origin: string
	let adminHeaders: Record<string, string>
	/** main 上有 {@link SEED}、一份範例資料、一個主題和一個 Asset；`dev` 也是長期分支（停在還沒有內容的 commit）；`feature/x` 不是長期分支。 */
	let spec: G0Project
	let ids: Record<string, string>
	let engineHome: string
	let client: Client

	async function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Readonly<{ status: number; body: Json }>> {
		const response = await fetch(`${origin}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
		const text = await response.text()
		return { status: response.status, body: text === '' ? {} : jsonOf(text) }
	}

	async function tool(name: string, args: Json = {}): Promise<Readonly<{ isError: boolean; body: Json }>> {
		const result = await client.callTool({ name, arguments: args })
		return { isError: result.isError === true, body: result.structuredContent as Json }
	}

	/** 成功的回應。 */
	async function ok(name: string, args: Json): Promise<Json> {
		const result = await tool(name, args)
		expect(result.isError, `${name} ${JSON.stringify(args)}: ${JSON.stringify(result.body)}`).toBe(false)
		return result.body
	}

	/** 每個讀內容的工具和一組參數（不含來源）。 */
	function reads(): readonly (readonly [string, Json])[] {
		return [
			['get_semantic_outline', {}],
			['get_semantic_node', { id: ids.r2! }],
			['get_semantic_node', { id: ids.s! }],
			['get_semantic_node', { key: 'role' }],
			['search_semantic_nodes', { query: '開門' }],
			['find_semantic_names', { prefix: 'ro' }],
			['evaluate_expressions', { definitions: ['access'], inputs: { role: 'admin' } }],
			['get_derived_scenarios', { lifecycleId: ids.door! }],
			['replay_event_path', { lifecycleId: ids.door!, events: ['open'] }],
			['list_fixtures', {}],
			['get_fixture', { fixtureId: ids.fixture! }],
			['list_topics', {}],
			['get_topic', { topicId: ids.topic! }],
			['list_assets', {}],
			['list_assets', { unreferenced: true }],
			['get_asset', { assetId: ids.asset!, includeContent: true }],
		]
	}

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		await startPlatformDatabase(database.config)
		engineHome = await makeDirectoryOutsideGit('specdesk-mcp-read-at-engine-')
		const admin = await createPasswordAccount({ accounts: await getAccountService() })
		const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
		spec = await createG0Project(services, { adminAccountId: admin.id, prepare: async (workTree) => {
			const engine = new FileNativePersistence({ worktreeRoot: workTree, dataDirectory: engineHome, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, collections: PRODUCT_RESOURCE_COLLECTIONS })
			await createCurrentWorkspace(engine, { branches: { longLived: ['main', 'dev'], changeSetTargets: ['main', 'dev'], branchMerges: [], defaultTarget: 'main', archive: 'main' } })
			git(workTree, 'add', '-A')
			git(workTree, 'commit', '-q', '-m', 'workspace')
			git(workTree, 'branch', 'dev')
			const result = await write(engine, SEED)
			ids = Object.fromEntries(Object.entries(result.aliases).map(([alias, id]) => [alias.slice(4), id]))
			const asset = await engine.assets.create({ name: 'sketch.png', mediaType: 'image/png', content: PNG })
			ids.asset = asset.id
			ids.fixture = (await engine.collection(FIXTURE_RESOURCE_KIND).create({ name: '管理員', value: { role: 'admin' } })).id
			ids.topic = (await engine.collection(TOPIC_RESOURCE_KIND).create({ title: '門禁的想法', status: 'active', references: [asset.id] })).id
		} })
		// dev 停在還沒有規格的 commit；feature/x 是一般的分支，不是長期分支。
		git(spec.remote.workTree, 'push', '-q', 'origin', 'dev')
		git(spec.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/feature/x')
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
		router.use('/projects/:slug/mcp', projectMcpRoute)
		app.use(router)
		server = createServer(toNodeListener(app))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		const cookie = await signIn(origin, admin)
		adminHeaders = { 'cookie': `${cookie.name}=${cookie.value}`, origin, 'content-type': 'application/json' }
		const created = await call('POST', `/api/projects/${spec.slug}/tokens`, adminHeaders, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['semantic.write', 'topic.write'] })
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		client = new Client({ name: 'specdesk-i265-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
		await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/projects/${spec.slug}/mcp`), { requestInit: { headers: { authorization: `Bearer ${created.body.secret as string}` } } }))
	})

	afterAll(async () => {
		await client?.close()
		await new Promise<void>(resolve => server.close(() => resolve()))
		await closeServerRuntime()
		await closePlatformDatabase()
		resetProjectService()
		resetAccountService()
		resetTokenService()
		resetTokenFailureLimiter()
		setPlatformConfig(undefined)
		await spec.remote.dispose()
		await database.dispose()
		await rm(engineHome, { recursive: true, force: true })
	})

	it('reads main with at: { branch } without opening a change set (B3 a\')', async () => {
		expect((await ok('list_change_sets', {})).changeSets).toEqual([])
		const main = { at: { branch: 'main' } }
		const outline = await ok('get_semantic_outline', main)
		const listed = outline.entries.map((entry: Json) => entry.id)
		expect(listed).toEqual(expect.arrayContaining([ids.door, ids.role, ids.f, ids.s]))
		const feature = outline.entries.find((entry: Json) => entry.id === ids.f)
		expect(feature.rules.map((item: Json) => item.id)).toEqual([ids.r1, ids.r2])
		expect(feature.revision).toMatch(/^r_/u)
		const rule = await ok('get_semantic_node', { ...main, id: ids.r2 })
		expect(rule.node).toMatchObject({ id: ids.r2, kind: 'rule' })
		expect(rule.decisionTableCheck).toBeDefined()
		expect((await ok('get_semantic_node', { ...main, key: 'ROLE' })).node.id).toBe(ids.role)
		expect((await ok('get_semantic_node', { ...main, id: ids.s })).boundaries).toBeDefined()
		expect((await ok('search_semantic_nodes', { ...main, query: '開門' })).matches.map((match: Json) => match.id)).toEqual(expect.arrayContaining([ids.r2]))
		expect((await ok('find_semantic_names', { ...main, prefix: 'ro' })).names.map((name: Json) => name.id)).toEqual([ids.role])
		expect((await ok('evaluate_expressions', { ...main, definitions: ['access'], inputs: { role: 'admin' } })).results[0]).toMatchObject({ status: 'decided', outputs: { allowed: 'yes' } })
		expect((await ok('get_derived_scenarios', { ...main, lifecycleId: ids.door })).scenarios.length).toBeGreaterThan(0)
		expect(await ok('replay_event_path', { ...main, lifecycleId: ids.door, events: ['open'] })).toMatchObject({ status: 'walked' })
		expect((await ok('list_fixtures', main)).fixtures.map((item: Json) => item.id)).toEqual([ids.fixture])
		expect((await ok('get_fixture', { ...main, fixtureId: ids.fixture })).fixture).toMatchObject({ id: ids.fixture, value: { role: 'admin' } })
		expect((await ok('list_topics', main)).topics.map((item: Json) => item.id)).toEqual([ids.topic])
		expect((await ok('get_topic', { ...main, topicId: ids.topic })).topic).toMatchObject({ id: ids.topic, references: [ids.asset] })
		expect((await ok('list_assets', main)).assets.map((item: Json) => item.id)).toEqual([ids.asset])
		// 主題引用這個 Asset，所以它不在「沒有引用的 Asset」裡（D115）。
		expect((await ok('list_assets', { ...main, unreferenced: true })).assets).toEqual([])
		const asset = await ok('get_asset', { ...main, assetId: ids.asset, includeContent: true })
		expect(asset.asset).toMatchObject({ id: ids.asset, name: 'sketch.png' })
		expect(Buffer.from(asset.contentBase64 as string, 'base64').equals(PNG)).toBe(true)
		// 讀 main 沒有開任何變更集。
		expect((await ok('list_change_sets', { state: 'all' })).changeSets).toEqual([])
	})

	it('treats the top-level changeSetId as at: { changeSetId }, and a change set synced to main reads exactly like main, revisions included', async () => {
		const opened = await call('POST', `/api/projects/${spec.slug}/change-sets`, adminHeaders, { title: '只讀' })
		expect(opened.status, JSON.stringify(opened.body)).toBe(201)
		const changeSetId = opened.body.changeSet.id as string
		for (const [name, args] of reads()) {
			const legacy = await ok(name, { changeSetId, ...args })
			expect(await ok(name, { at: { changeSetId }, ...args }), name).toEqual(legacy)
			expect(await ok(name, { at: { branch: 'main' }, ...args }), name).toEqual(legacy)
		}
		// 在 main 上讀到的 revision 直接寫得進同步在 main 上的變更集（D230）。
		const topic = (await ok('get_topic', { at: { branch: 'main' }, topicId: ids.topic })).topic
		expect((await ok('update_topic', { changeSetId, topicId: ids.topic, expectedRevision: topic.revision, title: '門禁的想法（改）' })).topic.title).toBe('門禁的想法（改）')
		const rule = await ok('get_semantic_node', { at: { branch: 'main' }, id: ids.r1 })
		expect((await ok('write_semantic_nodes', { changeSetId, operations: [{ op: 'update', id: ids.r1, data: { ...rule.node.data, statement: '只有住戶和管理員能開門。' } }], expectedRevisions: { [ids.r1!]: rule.resource.revision } })).written).toBe(true)
		// 寫入之後兩種寫法照樣相同，main 不變。
		expect(await ok('get_semantic_node', { at: { changeSetId }, id: ids.r1 })).toEqual(await ok('get_semantic_node', { changeSetId, id: ids.r1 }))
		expect((await ok('get_semantic_node', { at: { changeSetId }, id: ids.r1 })).node.statementText).toBe('只有住戶和管理員能開門。')
		expect((await ok('get_semantic_node', { at: { branch: 'main' }, id: ids.r1 })).node.statementText).toBe('只有住戶能開門。')
		expect((await ok('get_topic', { at: { branch: 'main' }, topicId: ids.topic })).topic.title).toBe('門禁的想法')
	})

	it('reads another long-lived branch as it is, and refuses a branch that is not long-lived the way get_coverage does (D84)', async () => {
		const dev = { at: { branch: 'dev' } }
		expect((await ok('get_semantic_outline', dev)).entries).toEqual([])
		expect((await ok('list_topics', dev)).topics).toEqual([])
		const missing = await tool('get_semantic_node', { ...dev, id: ids.r1 })
		expect(missing).toMatchObject({ isError: true, body: { code: 'semantic.node_not_found' } })
		expect(missing.body.message).toContain('branch "dev"')
		expect(await tool('get_fixture', { ...dev, fixtureId: ids.fixture })).toMatchObject({ isError: true, body: { code: 'fixture.not_found' } })
		for (const branch of ['feature/x', 'nope']) {
			for (const [name, args] of reads()) expect(await tool(name, { at: { branch }, ...args }), `${name} ${branch}`).toMatchObject({ isError: true, body: { code: 'semantic.source_not_found' } })
			expect(await tool('get_coverage', { at: { branch } })).toMatchObject({ isError: true, body: { code: 'semantic.source_not_found' } })
		}
	})

	it('needs exactly one source: neither, or at with the top-level changeSetId (even the same one), is refused (D84)', async () => {
		const changeSetId = (await ok('list_change_sets', {})).changeSets[0].id as string
		for (const [name, args] of reads()) {
			expect(await tool(name, args), name).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(name, { at: { changeSetId }, changeSetId, ...args }), name).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(name, { at: { branch: 'main' }, changeSetId, ...args }), name).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(name, { at: { branch: 'main', changeSetId }, ...args }), name).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
		}
	})

	it('keeps the top-level changeSetId on the tools about a change set, which do not take at (D223)', async () => {
		const changeSetId = (await ok('list_change_sets', {})).changeSets[0].id as string
		for (const name of ['validate_change_set', 'get_changes', 'get_impact', 'get_impact_confirmations', 'get_change_set']) {
			expect(await tool(name, { changeSetId }), name).toMatchObject({ isError: false })
			expect(await tool(name, { at: { changeSetId } }), name).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
		}
		expect(await tool('write_semantic_nodes', { at: { changeSetId }, operations: [] })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
	})
})

