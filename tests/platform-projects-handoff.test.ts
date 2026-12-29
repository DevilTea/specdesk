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
import mergeRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/merge.post'
import handoffRoute from '../server/api/projects/[slug]/handoff.get'
import handoffNodeRoute from '../server/api/projects/[slug]/handoff/node.get'
import reviewThreadsPostRoute from '../server/api/projects/[slug]/review-threads.post'
import reviewThreadResolveRoute from '../server/api/projects/[slug]/review-threads/[threadId]/resolve.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import projectMcpRoute from '../server/routes/projects/[slug]/mcp'
import type { JsonObject } from '../src/domain/validation'
import { FileNativePersistence } from '../src/persistence'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import type { DatabaseKind } from '../src/platform/database/connection'
import { closePlatformDatabase, getPlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { HANDOFF_AUTHORITY_STATEMENT } from '../src/platform/handoff/context'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { EXAMPLE_ROW_KIND } from '../src/product/workspace-impact'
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
import { revisionOf, stored, write } from './support/expressions'
import { createG0Project, type G0Project } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { keyViewOf } from './support/lifecycle-elements'
import { updateRule } from './support/semantic'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { createCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（W-03h1，docs/plan/phase-1.md 的 W-03h1 列和 P1-16；18 §2、§2.1，24 §1，29 §8）。這個檔案測接線：來源從 Git 讀、留言串從資料庫
// 和歸檔讀、專案狀態、HTTP 路由和 MCP 的 `get_spec_materials`（D461 之前叫 `get_implementation_context`）。範圍怎麼展開、`pinned` 和 `readiness` 的規則本身在
// handoff-context.test.ts。
// (1) 「從變更集產生的交接標明『未核准』」（D84）；長期分支的交接是已經 merge 的內容。HTTP 一次輸出整份，MCP 分頁加 `uri`（D78）。
// (2) 「範圍內有 open 的阻擋性留言串時 `readiness.blocking` 不是空的；範圍內有 unique 下矛盾的決策表時 `readiness.blocking` 不是空的；
//     未完成和檢查沒有完成的只在 `advisory`」（D265、D276）；留言串算哪些（D387）；Decision 進 `decisions[]`，歸檔之後還在（D76）。
// (3) 「`pinned` 的 revision 或節點 digest 不一致時標為過期」「展開的節點清單不同也算過期」（18 §2.1、D281）；「例子表一列一個 digest，
//     只有改到的那一列讓交接過期」（D357）；和交接無關的修改不過期。
// (4) 「設定中、未初始化的專案拒絕讀取交接」，認證失效、封存時開放（29 §8〔推得：D236〕、P1-32 第 5 點）；所有成員都能讀（D122）。
// Issue #263（18 §2「base 上就有的項目」，D459）：變更集的預覽裡，base 上就有的項目標 `preExisting`，和 `validate_change_set` 標的是同樣的
// 診斷；`readiness.base` 是變更集的 base，讀不到時是 null；長期分支沒有 `base`。比對規則本身在 handoff-context.test.ts。
// W-03h3（P1-25；18 §2.1，D362）：整份帶進來的 Lifecycle、展開的名詞和定義用 `uri` 讀得到內容，`detail: full` 直接帶；Lifecycle 的行為改了
// 交接過期。展開和 `pinned` 的規則本身在 handoff-context.test.ts。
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

/** 角色（名詞 role：admin、guest）× 允許的 unique 表。 */
const roleTable = (key: string, rules: JsonObject[]): JsonObject => ({ key, inputs: ['role'], outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }], hitPolicy: 'unique', rules })
const ADMIN = { key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }
const GUEST = { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }
const ADMIN_NO = { key: 'adminNo', when: { role: 'admin' }, then: { allowed: 'no' } }

const rule = (alias: string, parent: string, statement: string, extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent, statement, ...extra } })
const scenario = (alias: string, title: string, demonstrates: readonly string[], extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: { title, when: ['使用者刷卡'], then: ['門打開'], demonstrates: [...demonstrates], ...extra } })

const ACCESS_ROWS: readonly JsonObject[] = [
	{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'access.allowed': 'yes' } },
	{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'access.allowed': 'no' } },
]
const accessExamples = (rows: readonly JsonObject[] = ACCESS_ROWS): JsonObject => ({ inputs: ['role'], expects: ['access.allowed'], rows: rows as JsonObject[] })

/**
 * 遠端 main 一開始的規格。門禁（Feature f）：r1 只有文字、r2 是通過檢查的決策表、r3 的決策表有缺口（未完成）。共用政策（Feature c）：c1
 * `constrains` 門禁。訪客登記（Feature x）：x1 是有矛盾的 unique 表、x2 只有文字。Scenario：s1 示範 r1、s5 示範 r2（帶例子表）、s4 示範 x1。Story st 的
 * 動機是門禁。s1 的 `eventPath` 走門的 Lifecycle（closed —open→ opened —close→ closed）。
 */
const DOOR = { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }
const SEED: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
	{ op: 'create', kind: 'noun', alias: 'tmp:role', data: { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } } },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '誰能開門。' } },
	rule('tmp:r1', 'tmp:f', '鎖上的門不能直接打開。'),
	rule('tmp:r2', 'tmp:f', '管理員可以開門，訪客不行。', { decisionTable: roleTable('access', [ADMIN, GUEST]) }),
	rule('tmp:r3', 'tmp:f', '夜間只有管理員可以開門。', { decisionTable: roleTable('night', [ADMIN]) }),
	{ op: 'create', kind: 'feature', alias: 'tmp:c', data: { title: '共用政策', summary: '每個功能都要遵守。' } },
	rule('tmp:c1', 'tmp:c', '權限的判斷要能稽核。', { constrains: ['tmp:f'] }),
	{ op: 'create', kind: 'feature', alias: 'tmp:x', data: { title: '訪客登記', summary: '訪客的資料。' } },
	rule('tmp:x1', 'tmp:x', '登記過的訪客才能進門。', { decisionTable: roleTable('visitor', [ADMIN, ADMIN_NO, GUEST]) }),
	rule('tmp:x2', 'tmp:x', '訪客要留下聯絡方式。'),
	scenario('tmp:s1', '鎖上之後刷卡', ['tmp:r1'], { eventPath: { lifecycleId: 'tmp:door', events: ['open'] } }),
	scenario('tmp:s5', '依角色開門', ['tmp:r2'], { examples: accessExamples() }),
	scenario('tmp:s4', '訪客刷卡', ['tmp:x1']),
	{ op: 'create', kind: 'story', alias: 'tmp:st', data: { title: '管好出入口', actor: '管理員', goal: '控制誰能進門', value: '辦公室安全', motivates: ['tmp:f'] } },
]

const sorted = (list: readonly string[]) => [...list].sort()

describe.each(TEST_DATABASE_KINDS)('reading a handoff over HTTP and MCP on %s (W-03h1, P1-16)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind: DatabaseKind) => {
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
	/** 在遠端寫 Workspace 的儲存引擎用的資料目錄（不是伺服器的）。 */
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

	async function createToken(slug: string, headers: Record<string, string>, permissions: readonly string[]): Promise<string> {
		const created = await call('POST', `/api/projects/${slug}/tokens`, headers, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions })
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		return created.body.secret as string
	}

	async function connect(slug: string, secret: string): Promise<Client> {
		const client = new Client({ name: 'specdesk-w03h1-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
		await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/projects/${slug}/mcp`), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }))
		return client
	}

	async function tool(client: Client, name: string, args: Json = {}): Promise<Readonly<{ isError: boolean; body: Json }>> {
		const result = await client.callTool({ name, arguments: args })
		return { isError: result.isError === true, body: result.structuredContent as Json }
	}

	/** HTTP 讀整份交接。 */
	async function handoff(query: Readonly<Record<string, string>>, headers: Record<string, string> = adminHeaders, slug = spec.slug): Promise<Readonly<{ status: number; body: Json }>> {
		return call('GET', `/api/projects/${slug}/handoff?${new URLSearchParams(query).toString()}`, headers)
	}

	/** main 上以門禁為範圍的交接。 */
	async function onMainOf(scope: string, extra: Readonly<Record<string, string>> = {}): Promise<Json> {
		const read = await handoff({ scope, branch: 'main', ...extra })
		expect(read.status, JSON.stringify(read.body)).toBe(200)
		return read.body
	}

	function engineAt(workTree: string): FileNativePersistence {
		return new FileNativePersistence({ worktreeRoot: workTree, dataDirectory: engineHome, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, collections: PRODUCT_RESOURCE_COLLECTIONS })
	}

	/** 有人在遠端的 main 上改了規格（繞過服務），服務 fetch 之後看得到。回傳 main 的新 commit。 */
	async function pushToMain(mutate: (engine: FileNativePersistence) => Promise<unknown>): Promise<string> {
		const workTree = spec.remote.workTree
		git(workTree, 'checkout', '-q', 'main')
		git(workTree, 'fetch', '-q', 'origin')
		git(workTree, 'reset', '-q', '--hard', 'origin/main')
		await mutate(engineAt(workTree))
		git(workTree, 'add', '-A')
		git(workTree, 'commit', '-q', '-m', 'outside change')
		git(workTree, 'push', '-q', 'origin', 'main')
		await getServerRuntime().fetcher.fetchNow(spec.projectId)
		return git(workTree, 'rev-parse', 'HEAD').trim()
	}

	/** 一位新成員（給它範本建立的職責）和他的 session。 */
	async function member(project: G0Project, templates: readonly string[]): Promise<Record<string, string>> {
		const account = await createPasswordAccount({ accounts: await getAccountService() })
		const projects = await getProjectService()
		const roles = await projects.listRoles(project.projectId, cli)
		await projects.addMember(project.projectId, { accountId: account.id, roleIds: templates.map(template => roles.find(role => role.template === template)!.id) }, cli)
		return cookieOf(account)
	}

	async function openChangeSet(title: string): Promise<string> {
		const opened = await call('POST', `/api/projects/${spec.slug}/change-sets`, adminHeaders, { title })
		expect(opened.status, JSON.stringify(opened.body)).toBe(201)
		return opened.body.changeSet.id as string
	}

	/** 在變更集裡改一條 Rule 的主張（透過 MCP，和 Agent 一樣）。 */
	async function restate(client: Client, changeSetId: string, id: string, statement: string): Promise<void> {
		const node = await tool(client, 'get_semantic_node', { at: { changeSetId }, id })
		const written = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'update', id, data: { ...node.body.node.data, statement } }], expectedRevisions: { [id]: node.body.resource.revision } })
		expect(written, JSON.stringify(written.body)).toMatchObject({ isError: false, body: { written: true } })
	}

	async function openThread(anchor: Json, at: Json, body: string, extra: Json = {}): Promise<string> {
		const opened = await call('POST', `/api/projects/${spec.slug}/review-threads`, adminHeaders, { anchor, at, body, ...extra })
		expect(opened.status, JSON.stringify(opened.body)).toBe(201)
		return opened.body.thread.id as string
	}

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		await startPlatformDatabase(database.config)
		engineHome = await makeDirectoryOutsideGit('specdesk-handoff-engine-')
		admin = await createPasswordAccount({ accounts: await getAccountService() })
		const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
		fresh = await createG0Project(services, { adminAccountId: admin.id, prepare: workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
		spec = await createG0Project(services, { adminAccountId: admin.id, prepare: async (workTree) => {
			const engine = engineAt(workTree)
			// dev 也是長期分支，還有 `release/*` 這個樣式（D83）。
			await createCurrentWorkspace(engine, { branches: { longLived: ['main', 'dev', 'release/*'], changeSetTargets: ['main', 'dev'], branchMerges: [], defaultTarget: 'main', archive: 'main' } })
			const result = await write(engine, SEED)
			ids = Object.fromEntries(Object.entries(result.aliases).map(([alias, id]) => [alias.slice(4), id]))
		} })
		git(spec.remote.workTree, 'push', '-q', 'origin', 'main:dev')
		// 專案管理、專案設定（merge 變更集的權限）加上 PM（語意規格的撰寫和定案權限）。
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
		router.post('/api/projects/:slug/change-sets/:changeSetId/merge', mergeRoute)
		router.post('/api/projects/:slug/review-threads', reviewThreadsPostRoute)
		router.post('/api/projects/:slug/review-threads/:threadId/resolve', reviewThreadResolveRoute)
		router.get('/api/projects/:slug/handoff', handoffRoute)
		router.get('/api/projects/:slug/handoff/node', handoffNodeRoute)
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

	it('marks a handoff from a change set as unapproved and one from a long-lived branch as merged; HTTP gives the whole context, MCP pages it and reads content by uri (acceptance 1; D84, D78)', async () => {
		const main = git(spec.remote.workTree, 'rev-parse', 'origin/main').trim()
		const whole = await onMainOf(ids.f!)
		expect(whole).toMatchObject({
			scope: { ref: ids.f, kind: 'feature', title: '門禁' },
			authority: HANDOFF_AUTHORITY_STATEMENT,
			provenance: { source: { branch: 'main' }, gitCommit: main, preview: false, approval: 'merged' },
			pinned: { gitCommit: main },
		})
		expect(whole.contextId).toMatch(/^hc1-[0-9a-f]{32}$/u)
		// 門禁、它的三條 Rule、`constrains` 它的 c1，和示範這些 Rule 的 Scenario；c1 所屬的 Feature 只列參照（18 §2.1、D336）；訪客登記不在裡面。
		expect(sorted(whole.pinned.nodes)).toEqual(sorted([ids.f!, ids.r1!, ids.r2!, ids.r3!, ids.c1!, ids.s1!, ids.s5!]))
		expect(sorted(whole.items.map((item: Json) => item.ref))).toEqual(sorted(whole.pinned.nodes))
		expect(whole.totalItems).toBe(whole.items.length)
		expect(whole.references.map((reference: Json) => reference.ref)).toContain(ids.c)
		expect(whole.stories.map((story: Json) => story.ref)).toEqual([ids.st])
		const listed = [...whole.items, ...whole.references].map((item: Json) => item.ref)
		for (const outside of ['x', 'x1', 's4']) expect(listed, outside).not.toContain(ids[outside])
		expect(whole).not.toHaveProperty('stale')
		expect(whole.items.every((item: Json) => item.content === undefined)).toBe(true)
		// dev 停在一開始的 commit：同樣的內容，但來源不同就是另一份交接。
		const dev = (await handoff({ scope: ids.f!, branch: 'dev' })).body
		expect(dev).toMatchObject({ provenance: { source: { branch: 'dev' }, approval: 'merged' }, pinned: { nodes: whole.pinned.nodes } })
		expect(dev.contextId).not.toBe(whole.contextId)

		const secret = await createToken(spec.slug, adminHeaders, ['semantic.write'])
		const client = await connect(spec.slug, secret)
		try {
			// 變更集的預覽：標明「未核准」，內容是變更集的 head；main 的交接不受影響。
			const changeSetId = await openChangeSet('改門禁')
			await restate(client, changeSetId, ids.r1!, '鎖上的門要先解鎖才能打開。')
			const preview = (await handoff({ scope: ids.f!, changeSetId })).body
			expect(preview).toMatchObject({ provenance: { source: { changeSetId }, preview: true, approval: 'unapproved' } })
			expect(preview.provenance.gitCommit).not.toBe(main)
			expect(preview.contextId).not.toBe(whole.contextId)
			expect(preview.items.find((item: Json) => item.ref === ids.r1).summary).toContain('先解鎖')
			expect((await onMainOf(ids.f!)).items.find((item: Json) => item.ref === ids.r1).summary).toBe(whole.items.find((item: Json) => item.ref === ids.r1).summary)
			expect((await onMainOf(ids.f!)).contextId).toBe(whole.contextId)

			// MCP：第一頁帶整份的表頭和第一批項目，之後每一頁只帶項目；全部接起來和 HTTP 的那一份相同。
			expect((await client.listTools()).tools.map(item => item.name)).toContain('get_spec_materials')
			const first = await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, limit: 3 })
			expect(first.isError, JSON.stringify(first.body)).toBe(false)
			const { items: firstItems, nextCursor, ...header } = first.body
			const { items: wholeItems, ...wholeHeader } = whole
			expect(header).toEqual(wholeHeader)
			expect(firstItems).toEqual(wholeItems.slice(0, 3))
			const second = await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, limit: 3, cursor: nextCursor })
			expect(Object.keys(second.body).sort()).toEqual(['contextId', 'items', 'nextCursor', 'totalItems'])
			const third = await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, limit: 3, cursor: second.body.nextCursor })
			expect(third.body).toEqual({ contextId: whole.contextId, items: wholeItems.slice(6), totalItems: 7 })
			expect([...firstItems, ...second.body.items, ...third.body.items]).toEqual(wholeItems)
			// 變更集的預覽在 MCP 上也標明未核准。
			expect((await tool(client, 'get_spec_materials', { at: { changeSetId }, scope: ids.f })).body).toMatchObject({ contextId: preview.contextId, provenance: { approval: 'unapproved', preview: true } })

			// 內容用 `uri` 按需讀取（HTTP 和 MCP 同一個服務）；`detail: full` 直接帶內容。
			const r2 = wholeItems.find((item: Json) => item.ref === ids.r2)
			const read = await tool(client, 'get_spec_materials', { uri: r2.uri })
			expect(read).toMatchObject({ isError: false, body: { contextId: whole.contextId, gitCommit: main, ref: ids.r2, kind: 'rule', changed: false } })
			expect(read.body.digest).toBe(whole.pinned.resources.find((resource: Json) => resource.ref === ids.r2).digest)
			expect(read.body.content).toMatchObject({ revision: expect.any(String), data: { parent: ids.f, decisionTable: { key: 'access' } } })
			expect(read.body).not.toHaveProperty('stale')
			const overHttp = await call('GET', `/api/projects/${spec.slug}/handoff/node?${new URLSearchParams({ uri: r2.uri }).toString()}`, adminHeaders)
			expect(overHttp).toEqual({ status: 200, body: read.body })
			const full = (await handoff({ scope: ids.f!, branch: 'main', detail: 'full' })).body
			expect(full.items.find((item: Json) => item.ref === ids.r2).content).toEqual(read.body.content)
			// 整份帶進來的 Lifecycle、展開的名詞和定義（W-03h3）：各有摘要和 `uri`，內容按需讀取；`detail: full` 直接帶。
			expect(whole.lifecycles.map((lifecycle: Json) => [lifecycle.ref, lifecycle.relations, lifecycle.from])).toEqual([[ids.door, ['eventPath.lifecycle'], [ids.s1]]])
			expect(whole.lifecycles[0].assumptions.length).toBeGreaterThan(0)
			expect(whole.nouns.map((noun: Json) => [noun.ref, noun.key])).toEqual([[ids.role, 'role']])
			expect(whole.definitions.map((definition: Json) => [definition.key, definition.kind, definition.holder]).sort()).toEqual([['access', 'decisionTable', ids.r2], ['night', 'decisionTable', ids.r3]])
			expect(whole.assumptions).toHaveLength(3)
			const pinnedOf = (ref: string) => whole.pinned.resources.find((resource: Json) => resource.ref === ref)
			const door = await tool(client, 'get_spec_materials', { uri: whole.lifecycles[0].uri })
			expect(door).toMatchObject({ isError: false, body: { contextId: whole.contextId, ref: ids.door, kind: 'lifecycle', changed: false, digest: pinnedOf(ids.door!).digest } })
			expect(door.body.content).toMatchObject({ revision: expect.any(String), data: { root: 'door' }, lifecycle: { status: 'complete' }, lifecycleViews: { enabled: { events: ['open', 'close'], total: 2 }, derivedPaths: { status: 'complete' } } })
			expect(full.lifecycles[0].content).toEqual(door.body.content)
			const access = whole.definitions.find((definition: Json) => definition.key === 'access')
			expect(pinnedOf(access.ref)).toMatchObject({ kind: 'decisionTable', holder: ids.r2 })
			const table = await tool(client, 'get_spec_materials', { uri: access.uri })
			expect(table).toMatchObject({ isError: false, body: { ref: access.ref, kind: 'decisionTable', changed: false, digest: pinnedOf(access.ref).digest, content: { data: { decisionTable: { key: 'access' } }, diagnostics: [] } } })
			expect(table.body.content.analysis).toBeDefined()
			expect(full.definitions.find((definition: Json) => definition.key === 'access').content).toEqual(table.body.content)
			expect(await call('GET', `/api/projects/${spec.slug}/handoff/node?${new URLSearchParams({ uri: access.uri }).toString()}`, adminHeaders)).toEqual({ status: 200, body: table.body })
			expect(await tool(client, 'get_spec_materials', { uri: whole.nouns[0].uri })).toMatchObject({ isError: false, body: { ref: ids.role, kind: 'noun', changed: false, content: { noun: { type: 'enum(2)' } } } })
			expect(whole.lifecycles[0]).not.toHaveProperty('content')
			// 只列參照的節點、Story 也能用 `uri` 讀。
			const story = await tool(client, 'get_spec_materials', { uri: whole.stories[0].uri })
			expect(story).toMatchObject({ isError: false, body: { ref: ids.st, kind: 'story' } })
			const reference = whole.references.find((item: Json) => item.ref === ids.c)
			expect(await tool(client, 'get_spec_materials', { uri: reference.uri })).toMatchObject({ isError: false, body: { ref: ids.c, kind: 'feature' } })
			expect((await call('POST', `/api/projects/${spec.slug}/change-sets/${changeSetId}/abandon`, adminHeaders)).status).toBe(200)
		}
		finally { await client.close() }

		// 所有成員都能讀（D122）：沒有任何撰寫權限的成員、權限是空的 token；不是成員的人看不到專案。
		expect((await handoff({ scope: ids.f!, branch: 'main' }, await member(spec, ['qa']))).body.contextId).toBe(whole.contextId)
		const reader = await createToken(spec.slug, adminHeaders, [])
		expect((await handoff({ scope: ids.f!, branch: 'main' }, { authorization: `Bearer ${reader}` })).body.contextId).toBe(whole.contextId)
		const outsider = await cookieOf(await createPasswordAccount({ accounts: await getAccountService() }))
		expect(await handoff({ scope: ids.f!, branch: 'main' }, outsider)).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
		// 別的專案的 token 讀不到這個專案。
		const foreign = await createToken(fresh.slug, adminHeaders, [])
		expect((await handoff({ scope: ids.f!, branch: 'main' }, { authorization: `Bearer ${foreign}` })).status).toBeGreaterThanOrEqual(400)
	})

	it('marks what the change set\'s base already has in the readiness of a preview, the same diagnostics validate_change_set marks, and nothing on a long-lived branch (Issue #263; 18 §2, D459)', async () => {
		const secret = await createToken(spec.slug, adminHeaders, ['semantic.write'])
		const client = await connect(spec.slug, secret)
		try {
			// 變更集把 r2 的表寫成 unique 下矛盾的；r3 的缺口、x1 的矛盾 base 上就有。
			const changeSetId = await openChangeSet('r2 改壞')
			const node = await tool(client, 'get_semantic_node', { at: { changeSetId }, id: ids.r2 })
			const written = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'update', id: ids.r2, data: { ...node.body.node.data, decisionTable: roleTable('access', [ADMIN, ADMIN_NO, GUEST]) } }], expectedRevisions: { [ids.r2!]: node.body.resource.revision } })
			expect(written, JSON.stringify(written.body)).toMatchObject({ isError: false, body: { written: true } })
			const validation = (await tool(client, 'validate_change_set', { changeSetId })).body
			expect(validation.base).toMatch(/^[0-9a-f]{40}$/u)
			const rows = (entries: readonly Json[]) => entries.map(entry => [entry.kind, entry.finding.code, entry.finding.node, entry.preExisting === true])

			const preview = (await handoff({ scope: ids.f!, changeSetId })).body
			expect(preview.readiness.base).toBe(validation.base)
			expect(rows(preview.readiness.blocking)).toEqual([['knownContradiction', 'decision_table.contradiction', ids.r2, false]])
			expect(rows(preview.readiness.advisory)).toContainEqual(['unfinished', 'decision_table.gap', ids.r3, true])
			const visitors = (await handoff({ scope: ids.x!, changeSetId })).body
			expect(rows(visitors.readiness.blocking)).toEqual([['knownContradiction', 'decision_table.contradiction', ids.x1, true]])
			// 和 validate_change_set 標的是同樣的診斷。
			for (const entry of [...preview.readiness.blocking, ...preview.readiness.advisory, ...visitors.readiness.blocking].filter((item: Json) => item.kind !== 'coverageGap' && item.kind !== 'openBlockingThread')) {
				const same = validation.diagnostics.filter((item: Json) => item.code === entry.finding.code && item.node === entry.finding.node && item.path === entry.finding.path && item.message === entry.message)
				expect(same, JSON.stringify(entry)).toHaveLength(1)
				expect(entry.preExisting === true, JSON.stringify(entry)).toBe(same[0].preExisting === true)
			}
			// MCP 的第一頁帶同一份 `readiness`。
			expect((await tool(client, 'get_spec_materials', { at: { changeSetId }, scope: ids.x })).body.readiness).toEqual(visitors.readiness)

			// 長期分支：沒有 `base`，不標。
			const onMain = await onMainOf(ids.x!)
			expect(onMain.readiness).not.toHaveProperty('base')
			expect(rows(onMain.readiness.blocking)).toEqual([['knownContradiction', 'decision_table.contradiction', ids.x1, false]])

			// base 讀不到（Git 資料遺失）：`base` 是 null，都不標；validate 也一樣。
			const database = await getPlatformDatabase()
			const lost = '0'.repeat(40)
			await database.db.updateTable('change_sets').set({ base_commit: lost }).where('id', '=', changeSetId).execute()
			try {
				const unreadable = (await handoff({ scope: ids.x!, changeSetId })).body
				expect(unreadable.readiness.base).toBeNull()
				expect(rows(unreadable.readiness.blocking)).toEqual([['knownContradiction', 'decision_table.contradiction', ids.x1, false]])
				expect((await tool(client, 'validate_change_set', { changeSetId })).body).toMatchObject({ base: null, preExisting: null })
			}
			finally {
				await database.db.updateTable('change_sets').set({ base_commit: validation.base }).where('id', '=', changeSetId).execute()
			}
			expect((await call('POST', `/api/projects/${spec.slug}/change-sets/${changeSetId}/abandon`, adminHeaders)).status).toBe(200)
		}
		finally { await client.close() }
	})

	it('lists open blocking threads in scope and a contradictory unique table under blocking, unfinished work only under advisory; Decisions stay after the archive (acceptance 1; D265, D276, D387, D76)', async () => {
		const blockingOf = (context: Json) => context.readiness.blocking.map((entry: Json) => [entry.kind, entry.finding.code, entry.finding.node, entry.thread ?? null])
		// 門禁：r3 的決策表有缺口，是未完成，只在 advisory（D276）；沒有東西擋。
		const before = await onMainOf(ids.f!)
		expect(before.readiness.blocking).toEqual([])
		expect(before.readiness.advisory.map((entry: Json) => [entry.kind, entry.finding.code, entry.finding.node])).toContainEqual(['unfinished', 'decision_table.gap', ids.r3])
		expect(before.unresolved.openThreads).toEqual([])
		expect(before.decisions).toEqual([])
		// 訪客登記：unique 的表有矛盾，擋。
		expect(blockingOf(await onMainOf(ids.x!))).toEqual([['knownContradiction', 'decision_table.contradiction', ids.x1, null]])

		// 長期分支內容上的阻擋性留言串：擋；只是建議的留言串不擋，但列在還沒解決的清單裡。
		const blocker = await openThread({ node: ids.r1 }, { branch: 'main' }, '「直接」是什麼意思？')
		const suggestion = await openThread({ node: ids.r2 }, { branch: 'main' }, '表可以再簡化', { blocking: false })
		const withThreads = await onMainOf(ids.f!)
		expect(blockingOf(withThreads)).toEqual([['openBlockingThread', 'review.open_blocking_thread', ids.r1, blocker]])
		expect(withThreads.unresolved.openThreads.map((thread: Json) => [thread.ref, thread.blocking]).sort()).toEqual([[blocker, true], [suggestion, false]].sort())
		// 留言串不算進 digest：交接還是同一份。
		expect(withThreads.contextId).toBe(before.contextId)
		// 範圍外的留言串不算。
		const elsewhere = await openThread({ node: ids.x1 }, { branch: 'main' }, '訪客的規則要重寫')
		expect(blockingOf(await onMainOf(ids.f!))).toEqual([['openBlockingThread', 'review.open_blocking_thread', ids.r1, blocker]])
		expect((await onMainOf(ids.x!)).unresolved.openThreads.map((thread: Json) => thread.ref)).toEqual([elsewhere])

		// 變更集上開的留言串：只算進那個變更集的預覽，不算進長期分支的交接，也不算進別的變更集的預覽（D387）。
		const mine = await openChangeSet('我的變更集')
		const other = await openChangeSet('別人的變更集')
		const onMine = await openThread({ node: ids.r3 }, { changeSetId: mine }, '夜間的定義？')
		const refs = (context: Json) => context.unresolved.openThreads.map((thread: Json) => thread.ref).sort()
		expect(refs((await handoff({ scope: ids.f!, changeSetId: mine })).body)).toEqual([blocker, suggestion, onMine].sort())
		expect(refs((await handoff({ scope: ids.f!, changeSetId: other })).body)).toEqual([blocker, suggestion].sort())
		expect(refs(await onMainOf(ids.f!))).toEqual([blocker, suggestion].sort())
		expect(blockingOf((await handoff({ scope: ids.f!, changeSetId: mine })).body).map((entry: readonly unknown[]) => entry[3]).sort()).toEqual([blocker, onMine].sort())

		// resolve 並記錄 Decision：不再擋，Decision 進 `decisions[]`（D76）。
		const resolved = await call('POST', `/api/projects/${spec.slug}/review-threads/${blocker}/resolve`, adminHeaders, { at: { branch: 'main' }, decision: '鎖上後一律要先解鎖。' })
		expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
		const after = await onMainOf(ids.f!)
		expect(after.readiness.blocking).toEqual([])
		expect(refs(after)).toEqual([suggestion])
		expect(after.decisions).toEqual([{ ref: blocker, anchor: { node: ids.r1 }, text: '鎖上後一律要先解鎖。', recordedAt: expect.any(String), changeSetId: null }])
		// 歸檔之後留言串不在資料庫裡了，Decision 從歸檔讀出來，交接裡還是同一筆。
		const run = await getServerRuntime().reviewArchiver.runProject(spec.projectId, { immediate: true })
		expect(run, JSON.stringify(run)).toMatchObject({ kind: 'archived', archivedThreads: [blocker] })
		await getServerRuntime().fetcher.fetchNow(spec.projectId)
		const archived = await onMainOf(ids.f!)
		expect(archived.decisions).toEqual(after.decisions)
		expect(refs(archived)).toEqual([suggestion])
		// 歸檔的 commit 在 main 上，但和交接的內容無關：還是同一份。
		expect(archived.pinned.gitCommit).not.toBe(before.pinned.gitCommit)
		expect(archived.contextId).toBe(before.contextId)
		// 留言串不綁分支（27 §1，D32）：在另一條長期分支（dev）的內容上開的，一樣算進 main 的交接。
		const onDev = await openThread({ node: ids.r1 }, { branch: 'dev' }, '在 dev 上看到的問題')
		expect(blockingOf(await onMainOf(ids.f!))).toEqual([['openBlockingThread', 'review.open_blocking_thread', ids.r1, onDev]])
		expect((await call('POST', `/api/projects/${spec.slug}/review-threads/${onDev}/resolve`, adminHeaders, { at: { branch: 'dev' } })).status).toBe(200)
		expect((await onMainOf(ids.f!)).readiness.blocking).toEqual([])
		for (const id of [mine, other]) expect((await call('POST', `/api/projects/${spec.slug}/change-sets/${id}/abandon`, adminHeaders)).status).toBe(200)
	})

	it('marks a context read earlier as stale when a pinned digest or the node list differs, names what changed, and stays current for anything else (acceptance 1–3; 18 §2.1, D281, D357)', async () => {
		const secret = await createToken(spec.slug, adminHeaders, [])
		const client = await connect(spec.slug, secret)
		try {
			const first = await onMainOf(ids.f!)
			const known = { contextId: first.contextId as string, gitCommit: first.pinned.gitCommit as string }
			const page = await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, limit: 1 })
			const uriOf = (ref: string) => first.items.find((item: Json) => item.ref === ref).uri as string

			// 和交接無關的修改（訪客登記的 Rule）：commit 變了，交接還是同一份，不標過期。
			const unrelated = await pushToMain(engine => updateRule(engine, ids.x2!, data => ({ ...data, statement: [{ text: '訪客要留下電話。' }] })))
			const same = await onMainOf(ids.f!, known)
			expect(same).toMatchObject({ contextId: known.contextId, pinned: { gitCommit: unrelated } })
			expect(same).not.toHaveProperty('stale')
			expect((await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, limit: 1, cursor: page.body.nextCursor })).body).not.toHaveProperty('stale')

			// r1 的主張改了：digest 不同，之前那一份過期。只給 contextId 時只標過期；再給之前的 gitCommit 時列出差別。
			await pushToMain(engine => updateRule(engine, ids.r1!, data => ({ ...data, statement: [{ text: '鎖上的門要先解鎖。' }] })))
			const changed = await onMainOf(ids.f!, { contextId: known.contextId })
			expect(changed.contextId).not.toBe(known.contextId)
			expect(changed.stale).toEqual({ contextId: known.contextId })
			const r1Changed = { nodes: { added: [], removed: [] }, resources: { changed: [{ ref: ids.r1, kind: 'rule' }], added: [], removed: [] } }
			expect((await onMainOf(ids.f!, known)).stale).toEqual({ contextId: known.contextId, pinnedAt: known.gitCommit, changes: r1Changed })
			// 不帶之前的 contextId 就沒有東西可以比：不標。
			expect(await onMainOf(ids.f!)).not.toHaveProperty('stale')
			// 之前那一份的 cursor、`uri` 也帶著它的 contextId：一樣標過期；`uri` 另外說這個節點自己有沒有變。
			const stalePage = await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, limit: 1, cursor: page.body.nextCursor, gitCommit: known.gitCommit })
			expect(stalePage.body).toMatchObject({ contextId: changed.contextId, stale: { contextId: known.contextId, changes: r1Changed } })
			expect(await tool(client, 'get_spec_materials', { uri: uriOf(ids.r1!) })).toMatchObject({ isError: false, body: { ref: ids.r1, changed: true, contextId: changed.contextId, stale: { contextId: known.contextId } } })
			expect(await tool(client, 'get_spec_materials', { uri: uriOf(ids.r2!), gitCommit: known.gitCommit })).toMatchObject({ isError: false, body: { ref: ids.r2, changed: false, stale: { contextId: known.contextId, changes: r1Changed } } })
			// 讀不到的 commit、不是那一份的 commit：只標過期，不列差別；不是完整的 commit ID 是輸入錯誤。
			expect((await onMainOf(ids.f!, { contextId: known.contextId, gitCommit: '0'.repeat(40) })).stale).toEqual({ contextId: known.contextId })
			expect((await onMainOf(ids.f!, { contextId: 'hc1-00000000000000000000000000000000', gitCommit: known.gitCommit })).stale).toEqual({ contextId: 'hc1-00000000000000000000000000000000' })
			expect(await handoff({ scope: ids.f!, branch: 'main', contextId: known.contextId, gitCommit: 'main' })).toMatchObject({ status: 400, body: { code: 'handoff.invalid_input' } })

			// 例子表一列一個 digest：只改訪客那一列，只有那一列過期（D357）。
			const second = await onMainOf(ids.f!)
			await pushToMain(async (engine) => {
				const scenarioData = await stored(engine, 'scenario', ids.s5!)
				expect((scenarioData.examples as Json).rows).toHaveLength(2)
				await write(engine, [{ op: 'update', id: ids.s5!, data: { title: '依角色開門', when: ['使用者刷卡'], then: ['門打開'], demonstrates: [ids.r2!], examples: accessExamples([ACCESS_ROWS[0]!, { ...ACCESS_ROWS[1]!, expect: {} }]) } }], { [ids.s5!]: await revisionOf(engine, 'scenario', ids.s5!) })
			})
			const rows = second.pinned.resources.filter((resource: Json) => resource.kind === EXAMPLE_ROW_KIND)
			expect(rows).toHaveLength(2)
			const rowStale = (await onMainOf(ids.f!, { contextId: second.contextId, gitCommit: second.pinned.gitCommit })).stale
			expect(rowStale.changes).toEqual({ nodes: { added: [], removed: [] }, resources: { changed: [{ ref: expect.any(String), kind: EXAMPLE_ROW_KIND, holder: ids.s5 }], added: [], removed: [] } })
			expect(rows.map((row: Json) => row.ref)).toContain(rowStale.changes.resources.changed[0].ref)

			// 展開的節點清單不同也算過期（18 §2.1）：門禁多了一條 Rule，原本的節點 digest 都沒變。
			const third = await onMainOf(ids.f!)
			let added = ''
			await pushToMain(async (engine) => {
				added = (await write(engine, [rule('tmp:r4', ids.f!, '門打開超過一分鐘要發出警示。')])).aliases['tmp:r4']!
			})
			expect((await onMainOf(ids.f!, { contextId: third.contextId, gitCommit: third.pinned.gitCommit })).stale).toEqual({
				contextId: third.contextId,
				pinnedAt: third.pinned.gitCommit,
				changes: { nodes: { added: [added], removed: [] }, resources: { changed: [], added: [{ ref: added, kind: 'rule' }], removed: [] } },
			})
			// dev 沒有動：dev 的交接不過期。
			const dev = (await handoff({ scope: ids.f!, branch: 'dev' })).body
			expect((await handoff({ scope: ids.f!, branch: 'dev', contextId: dev.contextId })).body).not.toHaveProperty('stale')
		}
		finally { await client.close() }
	})

	// Issue #269（18 §2「材料種類」，D461）：工具改名為 `get_spec_materials`，舊名不列出、呼叫時拒絕並指向新名；`materials` 只帶選到的材料，
	// `uri` 記得材料清單，過期只看選到的材料。規則本身在 handoff-context.test.ts。
	it('serves get_spec_materials with optional materials, and refuses the old get_implementation_context with a pointer to the new name (Issue #269; D461)', async () => {
		const client = await connect(spec.slug, await createToken(spec.slug, adminHeaders, []))
		try {
			const names = (await client.listTools()).tools.map(item => item.name)
			expect(names).toContain('get_spec_materials')
			expect(names).not.toContain('get_implementation_context')
			const old = await tool(client, 'get_implementation_context', { at: { branch: 'main' }, scope: ids.f })
			expect(old).toMatchObject({ isError: true, body: { status: 'blocked', code: 'tool.renamed' } })
			expect(old.body.message).toContain('get_spec_materials')

			const whole = (await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f })).body
			const picked = await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials: ['scenarios', 'rules'], limit: 2 })
			expect(picked.isError, JSON.stringify(picked.body)).toBe(false)
			expect(Object.keys(picked.body).sort()).toEqual(['assumptions', 'authority', 'contextId', 'items', 'nextCursor', 'pinned', 'provenance', 'references', 'scope', 'stories', 'totalItems'])
			expect(picked.body).toMatchObject({ scope: whole.scope, provenance: whole.provenance, references: whole.references.map((reference: Json) => ({ ...reference, uri: expect.any(String) })), pinned: { gitCommit: whole.pinned.gitCommit, nodes: whole.pinned.nodes } })
			expect(picked.body.contextId).not.toBe(whole.contextId)
			// 門禁沒有範例資料；Lifecycle（s1 走的門）、名詞和決策表沒選，不 pin。
			const kept = whole.pinned.resources.filter((resource: Json) => !['lifecycle', 'noun', 'decisionTable', 'formula', 'predicate'].includes(resource.kind))
			expect(picked.body.pinned.resources).toEqual(kept)
			expect(picked.body.totalItems).toBe(whole.totalItems)
			const rest = await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials: ['rules', 'scenarios'], cursor: picked.body.nextCursor })
			expect(rest.body).not.toHaveProperty('stale')
			expect([...picked.body.items, ...rest.body.items].map((item: Json) => item.ref)).toEqual(whole.items.map((item: Json) => item.ref))
			const onlyRules = (await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials: ['rules'] })).body
			expect(onlyRules.items.map((item: Json) => item.kind)).not.toContain('scenario')
			expect((await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials: ['readiness'] })).body.readiness).toEqual(whole.readiness)

			// `uri` 帶著材料清單：讀回同一份、不標過期；沒選的材料的節點不在這份交接裡（HTTP 讀 `uri` 也一樣）。
			const rule = picked.body.items.find((item: Json) => item.kind === 'rule')
			expect(await tool(client, 'get_spec_materials', { uri: rule.uri })).toMatchObject({ isError: false, body: { contextId: picked.body.contextId, ref: rule.ref, changed: false } })
			expect((await tool(client, 'get_spec_materials', { uri: rule.uri })).body).not.toHaveProperty('stale')
			const door = new URL(rule.uri as string)
			door.searchParams.set('ref', ids.door!)
			door.searchParams.delete('digest')
			expect(await tool(client, 'get_spec_materials', { uri: door.toString() })).toMatchObject({ isError: true, body: { code: 'handoff.ref_not_in_context' } })
			expect(await call('GET', `/api/projects/${spec.slug}/handoff/node?${new URLSearchParams({ uri: door.toString() }).toString()}`, adminHeaders)).toMatchObject({ status: 404, body: { code: 'handoff.ref_not_in_context' } })
			const lifecycles = (await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials: ['lifecycles'] })).body
			expect(await tool(client, 'get_spec_materials', { uri: lifecycles.lifecycles[0].uri })).toMatchObject({ isError: false, body: { ref: ids.door, kind: 'lifecycle', changed: false } })

			// HTTP 也收 `materials`（D478），逗號分隔：回應、`contextId`、`uri` 和 MCP 相同（MCP 一次讀完時）；不給時照舊全給。
			const overHttp = await onMainOf(ids.f!, { materials: 'scenarios,rules' })
			const overMcp = (await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials: ['rules', 'scenarios'], limit: 200 })).body
			expect(overHttp).toEqual(overMcp)
			expect(overHttp.contextId).toBe(picked.body.contextId)
			expect(await call('GET', `/api/projects/${spec.slug}/handoff/node?${new URLSearchParams({ uri: overHttp.items[1].uri }).toString()}`, adminHeaders)).toMatchObject({ status: 200, body: { contextId: picked.body.contextId, ref: overHttp.items[1].ref, changed: false } })
			expect(Object.keys(await onMainOf(ids.f!)).sort()).toEqual(Object.keys(whole).filter((key: string) => key !== 'nextCursor').sort())
			// HTTP 和 MCP 拒絕同樣的輸入：不認得的種類得到同一個 body；空的清單都是輸入錯誤。
			for (const bad of ['bogus', 'tests', 'rules,bogus']) {
				const http = await handoff({ scope: ids.f!, branch: 'main', materials: bad })
				expect(http, bad).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
				expect((await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials: bad.split(',') })).body, bad).toEqual(http.body)
			}
			expect(await handoff({ scope: ids.f!, branch: 'main', materials: '' })).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })

			// 範圍是 Lifecycle 時展開到的 Feature 一律帶（D478）：Rule 的 `parent` 用 `uri` 讀得到。
			// main 上沒有 Rule 錨在門上：在變更集裡給 r1 加一個錨點，讀它的預覽。
			const writer = await connect(spec.slug, await createToken(spec.slug, adminHeaders, ['semantic.write']))
			const anchored = await openChangeSet('r1 錨在門上')
			try {
				const node = await tool(writer, 'get_semantic_node', { at: { changeSetId: anchored }, id: ids.r1 })
				const written = await tool(writer, 'write_semantic_nodes', { changeSetId: anchored, operations: [{ op: 'update', id: ids.r1, data: { ...node.body.node.data, anchors: [{ lifecycleId: ids.door, state: 'opened', kind: 'invariant' }] } }], expectedRevisions: { [ids.r1!]: node.body.resource.revision } })
				expect(written, JSON.stringify(written.body)).toMatchObject({ isError: false, body: { written: true } })
				const ofDoor = (await tool(client, 'get_spec_materials', { at: { changeSetId: anchored }, scope: ids.door, materials: ['rules'] })).body
				const r1 = ofDoor.items.find((item: Json) => item.ref === ids.r1)
				const parent = ofDoor.items.find((item: Json) => item.ref === r1.parent)
				expect(parent).toMatchObject({ ref: ids.f, kind: 'feature', role: 'expanded' })
				expect(ofDoor.pinned.resources.map((resource: Json) => resource.ref)).toContain(ids.f)
				expect(await tool(client, 'get_spec_materials', { uri: parent.uri })).toMatchObject({ isError: false, body: { ref: ids.f, kind: 'feature', changed: false } })
			}
			finally {
				await writer.close()
				expect((await call('POST', `/api/projects/${spec.slug}/change-sets/${anchored}/abandon`, adminHeaders)).status).toBe(200)
			}

			// 空陣列、不認得的種類（還沒有測試案例模組，所以 `tests` 也不認得）、和 `uri` 一起給：輸入錯誤。
			for (const materials of [[], ['bogus'], ['tests'], 'rules'])
				expect(await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials }), JSON.stringify(materials)).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(client, 'get_spec_materials', { uri: rule.uri, materials: ['rules'] })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })

			// 過期只看選到的材料：只要 Rule 時，Scenario 改了不過期；Rule 改了過期，差別只列 Rule。
			const known = { contextId: onlyRules.contextId as string, gitCommit: onlyRules.pinned.gitCommit as string }
			await pushToMain(async (engine) => {
				const data = await stored(engine, 'scenario', ids.s1!)
				await write(engine, [{ op: 'update', id: ids.s1!, data: { ...data, title: '鎖上之後再刷一次卡' } }], { [ids.s1!]: await revisionOf(engine, 'scenario', ids.s1!) })
			})
			const afterScenario = await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials: ['rules'], ...known })
			expect(afterScenario.body.contextId).toBe(known.contextId)
			expect(afterScenario.body).not.toHaveProperty('stale')
			expect((await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials: ['scenarios'], contextId: (await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials: ['scenarios'] })).body.contextId })).body).not.toHaveProperty('stale')
			await pushToMain(engine => updateRule(engine, ids.r3!, data => ({ ...data, statement: [{ text: '夜間只有管理員和保全可以開門。' }] })))
			expect((await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, materials: ['rules'], ...known })).body.stale).toEqual({ contextId: known.contextId, pinnedAt: known.gitCommit, changes: { nodes: { added: [], removed: [] }, resources: { changed: [{ ref: ids.r3, kind: 'rule' }], added: [], removed: [] } } })
		}
		finally { await client.close() }
	})

	it('follows the project state for reading, and refuses a bad source, scope, cursor or uri with the same code over HTTP and MCP (acceptance 1 and 4; 29 §8, D84)', async () => {
		const projects = await getProjectService()
		// 設定中、未初始化：拒絕讀取交接。
		const created = await projects.createProject({ name: 'setup-handoff', slug: `setup-handoff-${kind}`, assignments: [{ accountId: admin.id, templates: ['project-admin', 'project-settings'] }] }, cli)
		expect(await handoff({ scope: ids.f!, branch: 'main' }, adminHeaders, created.project.slug)).toMatchObject({ status: 409, body: { code: 'project.not_configured' } })
		expect(await handoff({ scope: ids.f!, branch: 'main' }, adminHeaders, fresh.slug)).toMatchObject({ status: 409, body: { code: 'project.uninitialized' } })
		expect(await call('GET', `/api/projects/${fresh.slug}/handoff/node?${new URLSearchParams({ uri: 'specdesk://handoff?branch=main' }).toString()}`, adminHeaders)).toMatchObject({ status: 409, body: { code: 'project.uninitialized' } })
		const freshClient = await connect(fresh.slug, await createToken(fresh.slug, adminHeaders, []))
		try {
			expect((await freshClient.listTools()).tools.map(item => item.name)).not.toContain('get_spec_materials')
			expect(await tool(freshClient, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f })).toMatchObject({ isError: true, body: { code: 'project.uninitialized' } })
		}
		finally { await freshClient.close() }

		const client = await connect(spec.slug, await createToken(spec.slug, adminHeaders, []))
		try {
			// 認證失效、封存：讀取照常開放。
			const current = (await onMainOf(ids.f!)).contextId
			await projects.setCredentialsFailed(spec.projectId, true, cli, 'auth')
			expect((await onMainOf(ids.f!)).contextId).toBe(current)
			expect((await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f })).body.contextId).toBe(current)
			await projects.setCredentialsFailed(spec.projectId, false, cli)
			await getServerRuntime().lifecycle.archive(spec.projectId, cli)
			expect((await client.listTools()).tools.map(item => item.name)).toContain('get_spec_materials')
			expect((await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f })).body.contextId).toBe(current)
			expect((await onMainOf(ids.f!)).contextId).toBe(current)
			await getServerRuntime().lifecycle.unarchive(spec.projectId, cli)

			/** HTTP 和 MCP 得到同一個拒絕。 */
			const refused = async (query: Readonly<Record<string, string>>, args: Json, status: number, code: string) => {
				const http = await handoff(query)
				expect(http, JSON.stringify(query)).toMatchObject({ status, body: { code } })
				const mcp = await tool(client, 'get_spec_materials', args)
				expect(mcp.isError, JSON.stringify(args)).toBe(true)
				expect(mcp.body).toEqual(http.body)
			}
			// 來源由呼叫端指定，沒有預設值（D84）：不給、兩個都給都是輸入錯誤。
			expect(await handoff({ scope: ids.f! })).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			expect(await handoff({ scope: ids.f!, branch: 'main', changeSetId: 'x' })).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			expect(await tool(client, 'get_spec_materials', { scope: ids.f })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(client, 'get_spec_materials', {})).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			// tag 還不能當來源（D390）：`at` 沒有 tag 的寫法；把 tag 的名字寫在 `branch` 裡，它不是長期分支。
			expect(await tool(client, 'get_spec_materials', { at: { tag: 'v1.0' }, scope: ids.f })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await handoff({ scope: ids.f!, tag: 'v1.0' })).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			expect(await tool(client, 'get_spec_materials', { uri: first(await onMainOf(ids.f!)).uri, scope: ids.f })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			// 不是長期分支、不在遠端上、不是開啟中的變更集。
			git(spec.remote.workTree, 'push', '-q', 'origin', 'main:feature/x')
			await getServerRuntime().fetcher.fetchNow(spec.projectId)
			await refused({ scope: ids.f!, branch: 'feature/x' }, { at: { branch: 'feature/x' }, scope: ids.f }, 404, 'handoff.source_not_found')
			// 分支要是分支名稱本身：`release/1~1` 符合長期分支的樣式 `release/*`，但它是 git 的 revision 寫法（`release/1` 的前一個 commit）。
			git(spec.remote.workTree, 'push', '-q', 'origin', 'main:release/1')
			await getServerRuntime().fetcher.fetchNow(spec.projectId)
			expect((await handoff({ scope: ids.f!, branch: 'release/1' })).body).toMatchObject({ contextId: expect.not.stringMatching(/^$/u), provenance: { approval: 'merged' }, pinned: { gitCommit: git(spec.remote.workTree, 'rev-parse', 'origin/main').trim() } })
			for (const branch of ['release/1~1', 'release/1^', 'release/1@{0}', 'refs/heads/main', ' main', 'v1.0'])
				await refused({ scope: ids.f!, branch }, { at: { branch }, scope: ids.f }, 404, 'handoff.source_not_found')
			const abandoned = await openChangeSet('放棄的')
			expect((await handoff({ scope: ids.f!, changeSetId: abandoned })).status).toBe(200)
			expect((await call('POST', `/api/projects/${spec.slug}/change-sets/${abandoned}/abandon`, adminHeaders)).status).toBe(200)
			await refused({ scope: ids.f!, changeSetId: abandoned }, { at: { changeSetId: abandoned }, scope: ids.f }, 404, 'handoff.source_not_found')
			await refused({ scope: ids.f!, changeSetId: 'no-such-change-set' }, { at: { changeSetId: 'no-such-change-set' }, scope: ids.f }, 404, 'handoff.source_not_found')
			// 範圍：找不到、不是能當範圍的種類。
			await refused({ scope: '01936b3e-7d2a-7c4e-8f00-0000000000ff', branch: 'main' }, { at: { branch: 'main' }, scope: '01936b3e-7d2a-7c4e-8f00-0000000000ff' }, 404, 'handoff.scope_not_found')
			await refused({ scope: ids.role!, branch: 'main' }, { at: { branch: 'main' }, scope: ids.role }, 400, 'handoff.scope_kind')
			// cursor 和 `uri`。
			expect(await tool(client, 'get_spec_materials', { at: { branch: 'main' }, scope: ids.f, cursor: 'no-mark' })).toMatchObject({ isError: true, body: { code: 'handoff.invalid_cursor' } })
			const node = (uri: string) => call('GET', `/api/projects/${spec.slug}/handoff/node?${new URLSearchParams({ uri }).toString()}`, adminHeaders)
			const badUri = await node('https://example.test/handoff')
			expect(badUri).toMatchObject({ status: 400, body: { code: 'handoff.invalid_uri' } })
			expect((await tool(client, 'get_spec_materials', { uri: 'https://example.test/handoff' })).body).toEqual(badUri.body)
			// 交接裡沒有的節點：拿範圍內節點的 `uri` 換成範圍外的節點。
			const good = new URL(first(await onMainOf(ids.f!)).uri as string)
			good.searchParams.set('ref', ids.x1!)
			const outside = await node(good.toString())
			expect(outside).toMatchObject({ status: 404, body: { code: 'handoff.ref_not_in_context' } })
			expect((await tool(client, 'get_spec_materials', { uri: good.toString() })).body).toEqual(outside.body)
		}
		finally { await client.close() }
	})

	it('counts the threads and Decisions of another change set by what became of it: a merged one counts where the source contains the merge, an abandoned one does not (D391, D394)', async () => {
		const runtime = getServerRuntime()
		const actor = { kind: 'account', accountId: admin.id } as const
		const client = await connect(spec.slug, await createToken(spec.slug, adminHeaders, ['semantic.write']))
		try {
			// 兩個變更集各有一串記了 Decision 的留言串（r2）和一串還開著、不阻擋的（r3）。
			const prepare = async (title: string, decision: string) => {
				const id = await openChangeSet(title)
				const settled = await openThread({ node: ids.r2 }, { changeSetId: id }, '訪客呢？')
				const resolved = await call('POST', `/api/projects/${spec.slug}/review-threads/${settled}/resolve`, adminHeaders, { at: { changeSetId: id }, decision })
				expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
				const open = await openThread({ node: ids.r3 }, { changeSetId: id }, '夜間的定義？', { blocking: false })
				return { id, settled, open }
			}
			const kept = await prepare('會 merge 的', '訪客一律不開放。')
			const dropped = await prepare('會放棄的', '訪客白天開放。')
			const decisionsOf = (context: Json) => context.decisions.map((decision: Json) => [decision.ref, decision.changeSetId, decision.text])
			const openOf = (context: Json) => context.unresolved.openThreads.map((thread: Json) => thread.ref)
			const others = [kept.settled, kept.open, dropped.settled, dropped.open]
			const listed = (context: Json) => [...decisionsOf(context).map((item: readonly unknown[]) => item[0]), ...openOf(context)].filter(ref => others.includes(ref as string)).sort()

			// 兩個都還開著：main 的交接都不算；各自的預覽只算自己的。
			expect(listed(await onMainOf(ids.f!))).toEqual([])
			expect(listed((await handoff({ scope: ids.f!, changeSetId: kept.id })).body)).toEqual([kept.settled, kept.open].sort())
			expect(listed((await handoff({ scope: ids.f!, changeSetId: dropped.id })).body)).toEqual([dropped.settled, dropped.open].sort())

			// 一個 merge（改的內容和門禁無關，不需要影響確認），一個放棄。
			const written = await tool(client, 'write_semantic_nodes', { changeSetId: kept.id, operations: [{ op: 'create', kind: 'feature', alias: 'tmp:parking', data: { title: '停車', summary: '停車場的規則。' } }] })
			expect(written, JSON.stringify(written.body)).toMatchObject({ isError: false, body: { written: true } })
			await runtime.changeSets.markReady(spec.projectId, kept.id, actor)
			const current = await runtime.changeSets.get(spec.projectId, kept.id, actor)
			const pm = (await (await getProjectService()).listRoles(spec.projectId, cli)).find(role => role.template === 'pm')!.id
			await runtime.approvals.approve(spec.projectId, kept.id, { writeSequence: current.writeSequence, targetGeneration: current.targetGeneration, roleIds: [pm] }, actor)
			const merged = await call('POST', `/api/projects/${spec.slug}/change-sets/${kept.id}/merge`, adminHeaders)
			expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
			// merge 之前開的變更集還沒有那次 merge 的內容：它的預覽只算自己的（D394）。
			expect(listed((await handoff({ scope: ids.f!, changeSetId: dropped.id })).body)).toEqual([dropped.settled, dropped.open].sort())
			expect((await call('POST', `/api/projects/${spec.slug}/change-sets/${dropped.id}/abandon`, adminHeaders)).status).toBe(200)
			await runtime.fetcher.fetchNow(spec.projectId)

			// merge 之後內容在長期分支上：Decision 和還開著的留言串都算進 main 的交接。被放棄的那個不算，Decision 也不列。
			const after = await onMainOf(ids.f!)
			expect(listed(after)).toEqual([kept.settled, kept.open].sort())
			expect(decisionsOf(after)).toContainEqual([kept.settled, kept.id, '訪客一律不開放。'])
			expect(after.readiness.blocking).toEqual([])
			// 別條長期分支還沒有那次 merge 的內容：dev 的交接不算（D394）。
			expect(listed((await handoff({ scope: ids.f!, branch: 'dev' })).body)).toEqual([])
			// merge 之後才開的變更集包含那次 merge：已經 merge 的算，被放棄的不算。
			const another = await openChangeSet('之後的變更集')
			expect(listed((await handoff({ scope: ids.f!, changeSetId: another })).body)).toEqual([kept.settled, kept.open].sort())
			expect((await call('POST', `/api/projects/${spec.slug}/change-sets/${another}/abandon`, adminHeaders)).status).toBe(200)

			// dev 之後有了那次 merge（這裡直接把 dev 推到 main 的位置）：dev 的交接也算。
			git(spec.remote.workTree, 'fetch', '-q', 'origin')
			git(spec.remote.workTree, 'push', '-q', 'origin', 'origin/main:refs/heads/dev')
			await runtime.fetcher.fetchNow(spec.projectId)
			expect(listed((await handoff({ scope: ids.f!, branch: 'dev' })).body)).toEqual([kept.settled, kept.open].sort())
		}
		finally { await client.close() }
	})

	// W-03h2（11 §6、§7.4〔共識：D76、D265、D278、D329〕〔推得：D353、D357〕，18 §2，27 §4）：接線。豁免和接受為驗證依據在 resolve 時記錄，
	// 綁定由系統在 `at` 的版本上算；歸檔之後從 Git 讀出來一樣有效；綁定的節點改了就失效。規則本身在 handoff-context.test.ts。
	it('records a waiver or accepted evidence with the resolve, binds the digests at that version, keeps it through the archive and ends it when a bound node changes (W-03h2; D265, D278, D329, D357)', async () => {
		// 新的 Feature「倉庫」：w1 的 unique 表有矛盾，w2 的表通過檢查，w3 只有文字、沒有驗證依據；Scenario w5 示範 w2，訪客那一列的預期和表不一致。
		let made: Readonly<Record<string, string>> = {}
		let rowIds: readonly string[] = []
		await pushToMain(async (engine) => {
			const result = await write(engine, [
				{ op: 'create', kind: 'feature', alias: 'tmp:w', data: { title: '倉庫', summary: '誰能進倉庫。' } },
				rule('tmp:w1', 'tmp:w', '登記過的人才能進倉庫。', { decisionTable: roleTable('stock', [ADMIN, ADMIN_NO, GUEST]) }),
				rule('tmp:w2', 'tmp:w', '管理員可以進倉庫，訪客不行。', { decisionTable: roleTable('store', [ADMIN, GUEST]) }),
				rule('tmp:w3', 'tmp:w', '進出倉庫要留下紀錄。'),
				scenario('tmp:w5', '依角色進倉庫', ['tmp:w2'], { examples: { inputs: ['role'], expects: ['store.allowed'], rows: [
					{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'store.allowed': 'yes' } },
					{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'store.allowed': 'yes' } },
				] } }),
			])
			made = Object.fromEntries(Object.entries(result.aliases).map(([alias, id]) => [alias.slice(4), id]))
			rowIds = ((await stored(engine, 'scenario', made.w5!)).examples as Json).rows.map((row: Json) => row.id as string)
		})
		const { w, w1, w2, w3, w5 } = made as Readonly<{ w: string; w1: string; w2: string; w3: string; w5: string }>
		const [adminRow, guestRow] = rowIds as [string, string]
		const role = ids.role!
		const contradictions = (entries: readonly Json[]) => entries.filter(entry => entry.kind === 'knownContradiction').map(entry => [entry.finding.code, entry.finding.node, entry.waiver ?? null]).sort()
		const gaps = (context: Json) => context.readiness.advisory.filter((entry: Json) => entry.kind === 'coverageGap' && entry.finding.code === 'coverage.no_evidence').map((entry: Json) => entry.finding.node)
		const itemOf = (context: Json, id: string) => context.items.find((item: Json) => item.ref === id)
		const resolve = (threadId: string, body: Json, headers = adminHeaders) => call('POST', `/api/projects/${spec.slug}/review-threads/${threadId}/resolve`, headers, body)
		const main = { branch: 'main' }

		const before = await onMainOf(w)
		expect(contradictions(before.readiness.blocking)).toEqual([['decision_table.contradiction', w1, null], ['example.mismatch', w5, null]])
		expect(gaps(before)).toContain(w3)
		expect(before.decisions).toEqual([])
		const mismatch = before.readiness.blocking.find((entry: Json) => entry.finding.code === 'example.mismatch').finding
		const table = before.readiness.blocking.find((entry: Json) => entry.finding.code === 'decision_table.contradiction').finding
		// 有矛盾的是第二列（訪客）。readiness 的位置用列的順序；Decision 裡存成列 ID（D353）。
		expect(mismatch.path).toMatch(/^\/examples\/rows\/1\/expect\//u)
		const stable = mismatch.path.replace('/rows/1/', `/rows/${guestRow}/`)
		expect(before.pinned.resources.filter((resource: Json) => resource.kind === EXAMPLE_ROW_KIND && resource.holder === w5).map((resource: Json) => resource.ref).sort()).toEqual([adminRow, guestRow].sort())

		// 記不下來的情況都是 400，留言串維持原狀：沒有 `at`、種類不對、多出欄位、沒有說明、牽涉別的節點卻沒寫 finding、那個版本沒有這個
		// 矛盾、finding 在別的節點或別的列上、接受為驗證依據記在 Scenario 上或帶 finding、變更集上的留言串。
		const onRow = await openThread({ node: w5, row: guestRow }, main, '訪客這一列和表不一致。')
		const onOtherRow = await openThread({ node: w5, row: adminRow }, main, '管理員這一列沒問題吧？', { blocking: false })
		const onScenario = await openThread({ node: w5 }, main, '整個 Scenario 要再看。', { blocking: false })
		for (const [why, target, body, message] of [
			['no at', onRow, { decision: { body: '先交付。', kind: 'waive', finding: mismatch } }, /at is required with a decision/u],
			['unknown kind', onRow, { at: main, decision: { body: '先交付。', kind: 'ignore' } }, undefined],
			['unknown field', onRow, { at: main, decision: { body: '先交付。', kind: 'waive', binds: [] } }, undefined],
			['no text', onRow, { at: main, decision: { kind: 'waive', finding: mismatch } }, undefined],
			['several nodes, no finding', onRow, { at: main, decision: { body: '先交付。', kind: 'waive' } }, /involves other nodes too/u],
			['no such contradiction', onRow, { at: main, decision: { body: '先交付。', kind: 'waive', finding: { ...mismatch, code: 'example.infeasible' } } }, /no known contradiction example\.infeasible/u],
			['finding on another node', onRow, { at: main, decision: { body: '先交付。', kind: 'waive', finding: table } }, /finding\.node must be the node this thread is anchored on/u],
			['finding on another row', onOtherRow, { at: main, decision: { body: '先交付。', kind: 'waive', finding: mismatch } }, /finding\.path must be on that row/u],
			['accepted evidence on a Scenario', onScenario, { at: main, decision: { body: '人工驗過。', kind: 'accept_as_evidence' } }, /anchored on a Rule/u],
			['accepted evidence with a finding', onScenario, { at: main, decision: { body: '人工驗過。', kind: 'accept_as_evidence', finding: mismatch } }, /takes no finding/u],
		] as const) {
			const refused = await resolve(target, body)
			expect(refused.status, `${why}: ${JSON.stringify(refused.body)}`).toBe(400)
			if (message) expect(refused.body, why).toMatchObject({ code: 'review.invalid_input', message: expect.stringMatching(message) })
		}
		const untouched = await onMainOf(w)
		expect(contradictions(untouched.readiness.blocking)).toEqual(contradictions(before.readiness.blocking))
		expect(untouched.unresolved.openThreads.map((thread: Json) => thread.ref).sort()).toEqual([onRow, onOtherRow, onScenario].sort())
		expect(untouched.decisions).toEqual([])
		expect((await resolve(onOtherRow, { at: main })).status).toBe(200)
		const changeSetId = await openChangeSet('倉庫的變更集')
		const onChangeSet = await openThread({ changeSetId }, { changeSetId }, '整個變更集的討論', { blocking: false })
		expect(await resolve(onChangeSet, { decision: { body: '先交付。', kind: 'waive', finding: mismatch } })).toMatchObject({ status: 400, body: { code: 'review.invalid_input', message: expect.stringMatching(/anchored on a semantic node or on a row/u) } })
		expect((await call('POST', `/api/projects/${spec.slug}/change-sets/${changeSetId}/abandon`, adminHeaders)).status).toBe(200)
		// 定案權限照舊（D125）：沒有的人記不了。
		expect((await resolve(onScenario, { at: main, decision: { body: '先交付。', kind: 'waive', finding: mismatch } }, await member(spec, ['qa']))).status).toBe(403)
		// Agent 的 token 記不了豁免，就算有寫入權限（27 §2，D122：定案是人的事）。
		const agent = { 'authorization': `Bearer ${await createToken(spec.slug, adminHeaders, ['semantic.write'])}`, 'content-type': 'application/json' }
		expect(await resolve(onScenario, { at: main, decision: { body: '先交付。', kind: 'waive', finding: mismatch } }, agent)).toMatchObject({ status: 403, body: { code: 'review.agent_not_allowed' } })
		expect((await onMainOf(w)).decisions).toEqual([])

		// 豁免例子列的矛盾：回應帶種類、綁定和 finding（位置存成列 ID）。綁定是那一列、它的 Scenario、持有那張表的 Rule 和表讀的名詞；
		// 交接有 pin 的資源，digest 就是 pin 的那一個（名詞不在 pin 裡，只看兩份豁免綁到同一個值）。
		const waived = await resolve(onRow, { at: main, decision: { body: '訪客的規則下一版才改，先照表交付。', kind: 'waive', finding: mismatch } })
		expect(waived.status, JSON.stringify(waived.body)).toBe(200)
		const digestOf = (id: string) => before.pinned.resources.find((resource: Json) => resource.ref === id).digest as string
		const roleDigest = waived.body.thread.decision.binds.find((bind: Json) => bind.node === role)?.digest as string
		expect(roleDigest).toMatch(/^sha256:[0-9a-f]{64}$/u)
		const rowBinds = [{ node: role, digest: roleDigest }, { node: w2, digest: digestOf(w2) }, { node: w5, digest: digestOf(w5) }, { node: w5, row: guestRow, digest: digestOf(guestRow) }].sort((a, b) => a.node < b.node ? -1 : a.node > b.node ? 1 : Number('row' in a) - Number('row' in b))
		expect(waived.body.thread).toMatchObject({ state: 'resolved', decision: { body: '訪客的規則下一版才改，先照表交付。', kind: 'waive', binds: rowBinds, finding: { code: 'example.mismatch', node: w5, path: stable } } })
		// 豁免決策表的矛盾（在錨定那條 Rule 的留言串上，寫明 finding）；接受 w3 的驗證依據。
		const onTable = await openThread({ node: w1 }, main, '這張表有矛盾。')
		const tableWaived = await resolve(onTable, { at: main, decision: { body: '登記的規則要重寫，這一版先不管。', kind: 'waive', finding: table } })
		expect(tableWaived, JSON.stringify(tableWaived.body)).toMatchObject({ status: 200, body: { thread: { decision: { kind: 'waive', binds: [{ node: role, digest: roleDigest }, { node: w1, digest: digestOf(w1) }].sort((a, b) => a.node < b.node ? -1 : 1), finding: table } } } })
		const onRule = await openThread({ node: w3 }, main, '這條怎麼驗？', { blocking: false })
		const accepted = await resolve(onRule, { at: main, decision: { body: '每季人工稽核進出紀錄。', kind: 'accept_as_evidence' } })
		expect(accepted, JSON.stringify(accepted.body)).toMatchObject({ status: 200, body: { thread: { decision: { kind: 'accept_as_evidence', binds: [{ node: w3, digest: digestOf(w3) }] } } } })
		expect(accepted.body.thread.decision).not.toHaveProperty('finding')
		// 一般的 Decision 照舊，沒有這些欄位。
		const plain = await resolve(onScenario, { at: main, decision: '這個 Scenario 先這樣。' })
		expect(plain.status, JSON.stringify(plain.body)).toBe(200)
		expect(Object.keys(plain.body.thread.decision).filter(key => ['kind', 'binds', 'finding'].includes(key))).toEqual([])

		// 交接：兩個矛盾都改列 advisory、帶 `waiver`，沒有東西擋；w3 有了接受的依據，不再是覆蓋缺口；Decision 列出種類和效力。
		const after = await onMainOf(w)
		expect(after.readiness.blocking).toEqual([])
		expect(contradictions(after.readiness.advisory)).toEqual([['decision_table.contradiction', w1, onTable], ['example.mismatch', w5, onRow]])
		expect(gaps(after)).not.toContain(w3)
		expect(itemOf(after, w3)).toMatchObject({ coverage: 'covered', evidence: [{ kind: 'accepted', decisionId: onRule }] })
		expect(itemOf(before, w3)).toMatchObject({ coverage: 'gap', evidence: [] })
		const listed = (context: Json) => context.decisions.filter((decision: Json) => [onRow, onTable, onRule, onScenario].includes(decision.ref)).map((decision: Json) => [decision.ref, decision.kind ?? null, decision.inEffect ?? null]).sort()
		expect(listed(after)).toEqual([[onRow, 'waive', true], [onTable, 'waive', true], [onRule, 'accept_as_evidence', true], [onScenario, null, null]].sort())
		expect(after.decisions.find((decision: Json) => decision.ref === onRow)).toEqual({ ref: onRow, anchor: { node: w5, row: guestRow }, text: '訪客的規則下一版才改，先照表交付。', recordedAt: expect.any(String), changeSetId: null, kind: 'waive', binds: rowBinds, finding: { code: 'example.mismatch', node: w5, path: stable }, inEffect: true })
		expect(after.contextId).toBe(before.contextId)
		// MCP 讀到的是同一份。
		const client = await connect(spec.slug, await createToken(spec.slug, adminHeaders, []))
		try {
			const overMcp = await tool(client, 'get_spec_materials', { at: main, scope: w })
			expect(overMcp.isError, JSON.stringify(overMcp.body)).toBe(false)
			expect(overMcp.body.readiness).toEqual(after.readiness)
			expect(overMcp.body.decisions).toEqual(after.decisions)
		}
		finally { await client.close() }

		// 歸檔之後留言串不在資料庫裡了：種類、綁定和 finding 從 Git 的歸檔讀出來，交接完全相同（27 §4）。
		const run = await getServerRuntime().reviewArchiver.runProject(spec.projectId, { immediate: true })
		expect(run, JSON.stringify(run)).toMatchObject({ kind: 'archived' })
		expect((run as Json).archivedThreads).toEqual(expect.arrayContaining([onRow, onTable, onRule, onScenario]))
		await getServerRuntime().fetcher.fetchNow(spec.projectId)
		const archived = await onMainOf(w)
		expect(archived.readiness).toEqual(after.readiness)
		expect(archived.decisions).toEqual(after.decisions)
		expect(itemOf(archived, w3).evidence).toEqual(itemOf(after, w3).evidence)
		expect(archived.pinned.gitCommit).not.toBe(after.pinned.gitCommit)

		// 綁定的節點改了（w2 的主張）：例子列的豁免失效、矛盾回到 blocking；沒綁到 w2 的另外兩份不受影響。
		await pushToMain(engine => updateRule(engine, w2, data => ({ ...data, statement: [{ text: '管理員可以進倉庫，訪客一律不行。' }] })))
		const changed = await onMainOf(w)
		expect(contradictions(changed.readiness.blocking)).toEqual([['example.mismatch', w5, null]])
		expect(contradictions(changed.readiness.advisory)).toEqual([['decision_table.contradiction', w1, onTable]])
		expect(listed(changed)).toEqual([[onRow, 'waive', false], [onTable, 'waive', true], [onRule, 'accept_as_evidence', true], [onScenario, null, null]].sort())
		// w3 改了：接受的依據失效，缺口回來。
		await pushToMain(engine => updateRule(engine, w3, data => ({ ...data, statement: [{ text: '進出倉庫要留下紀錄，保存一年。' }] })))
		const last = await onMainOf(w)
		expect(gaps(last)).toContain(w3)
		expect(itemOf(last, w3)).toMatchObject({ coverage: 'gap', evidence: [] })
		expect(listed(last)).toEqual([[onRow, 'waive', false], [onTable, 'waive', true], [onRule, 'accept_as_evidence', false], [onScenario, null, null]].sort())
		// 重新豁免（新的留言串、新的 digest）就又不擋了。
		const again = await openThread({ node: w5, row: guestRow }, main, '改完主張之後再看一次。')
		expect((await resolve(again, { at: main, decision: { body: '主張改清楚了，例子下一版再改。', kind: 'waive', finding: { ...mismatch, path: stable } } })).status).toBe(200)
		const rewaived = await onMainOf(w)
		expect(rewaived.readiness.blocking).toEqual([])
		expect(contradictions(rewaived.readiness.advisory)).toEqual([['decision_table.contradiction', w1, onTable], ['example.mismatch', w5, again]])
	})

	// E 級（21 §4、20 §2〔共識：D472〕）：覆蓋缺口預設不擋 G2；交接的來源上的 Workspace 設定 `handoff.blockingCoverageGaps` 列了的種類才擋。這一項最後跑，跑完把設定改回來。
	it('blocks G2 with the coverage gaps the Workspace settings on the source name, and with none by default (D472)', async () => {
		const gapsIn = (list: readonly Json[]) => list.filter(item => item.kind === 'coverageGap').map(item => [item.finding.code, item.finding.node])
		const before = await onMainOf(ids.f!)
		expect(gapsIn(before.readiness.blocking)).toEqual([])
		const advisory = gapsIn(before.readiness.advisory)
		expect(advisory.length).toBeGreaterThan(0)
		const setGaps = (kinds: readonly string[] | undefined) => pushToMain(async (engine) => {
			const current = (await engine.workspace.read('workspace'))!
			const resource = { ...current.resource as unknown as Record<string, unknown> }
			delete resource.handoff
			const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...resource, ...(kinds ? { handoff: { blockingCoverageGaps: kinds } } : {}) } as never })
			if (!result.ok) throw new Error('revision conflict')
		})
		await setGaps(['testBasis'])
		const strict = await onMainOf(ids.f!)
		expect(gapsIn(strict.readiness.blocking)).toEqual(advisory)
		expect(gapsIn(strict.readiness.advisory)).toEqual([])
		// 讀的是交接的來源上的設定：dev 沒有改，照舊不擋。
		expect(gapsIn((await handoff({ scope: ids.f!, branch: 'dev' })).body.readiness.blocking)).toEqual([])
		const reminders = (list: readonly Json[]) => list.filter(item => item.finding.code === 'handoff.settings_unreadable').map(item => [item.kind, 'node' in item.finding, item.finding.file, item.finding.path])
		expect(reminders(strict.readiness.advisory)).toEqual([])
		// 設定不合法時（D483 (4)）：覆蓋缺口照預設不擋，`advisory` 多一項提醒。
		await setGaps(['testBasis', 'noSuchGap'])
		const invalid = await onMainOf(ids.f!)
		expect(gapsIn(invalid.readiness.blocking)).toEqual([])
		expect(gapsIn(invalid.readiness.advisory)).toEqual(advisory)
		expect(reminders(invalid.readiness.advisory)).toEqual([['checkIncomplete', false, 'workspace.json', '/handoff/blockingCoverageGaps']])
		expect(reminders(invalid.readiness.blocking)).toEqual([])
		await setGaps(undefined)
		const restored = await onMainOf(ids.f!)
		expect(gapsIn(restored.readiness.blocking)).toEqual([])
		expect(reminders(restored.readiness.advisory)).toEqual([])
	})
})

function first(context: Json): Json {
	return context.items[0] as Json
}
