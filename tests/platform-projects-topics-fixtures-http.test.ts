import { rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import changeSetsPostRoute from '../server/api/projects/[slug]/change-sets.post'
import abandonRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/abandon.post'
import topicsGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/topics.get'
import topicGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/topics/[topicId].get'
import fixturesGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/fixtures.get'
import fixtureGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/fixtures/[fixtureId].get'
import type { DatabaseKind } from '../src/platform/database/connection'
import { loadPlatformConfig, resolveSpecdeskHome, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import type { ProjectActor } from '../src/platform/projects/service'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { createFixtureService } from '../src/server/projects/fixtures'
import { projectDataLayout } from '../src/server/projects/layout'
import { createSemanticService } from '../src/server/projects/semantic'
import { createTopicService } from '../src/server/projects/topics'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createG0Project, type G0Project } from './support/g0'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-27；第 1 階段結束條件 2 第 1 步：人在核准之前要能在 Workbench 看到 Agent 建立的主題）：主題和範例資料的讀取路由
// - 只有讀取（D9：撰寫只透過 MCP），回應就是 MCP 的 `list_topics`、`get_topic`、`list_fixtures`、`get_fixture` 呼叫的同一個服務的結果；
// - 所有成員都能讀（D122），包括沒有任何權限的成員和 token；不是成員的人（包括平台管理員）404，沒有登入 401；
// - 已軟刪除的只在 `includeDeleted=true` 時列出（D58），主題可以只列某個狀態（D64）；
// - 讀一個時附上引用（10 §4 的 `derivedBy`；D142：範例資料被哪些 Scenario 引用）；
// - 錯誤照服務的狀態碼對應：不存在的主題或範例資料、不存在或已關閉的變更集；查詢參數的值不對 400。
// SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
const MISSING = '01936b3e-7d2a-7c4e-8f00-0000000000ff'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
type Reply = Readonly<{ status: number; body: Json }>

describe.each(TEST_DATABASE_KINDS)('Topics and example data over HTTP on %s (P1-27)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS * 3 }, (kind: DatabaseKind) => {
	let database: TestDatabaseTarget
	let g0: G0Project
	let server: Server
	let origin: string
	let admin: Record<string, string>
	let base: string
	/** 有主題、範例資料和語意規格撰寫權限的成員（Agent 的寫入走同一個服務）。 */
	let author: ProjectActor

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		await startPlatformDatabase(database.config)
		const owner = await createPasswordAccount({ accounts: await getAccountService() })
		g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }, {
			adminAccountId: owner.id,
			prepare: async (workTree) => { await writeCurrentWorkspace(join(workTree, '.specdesk')) },
		})
		startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 60_000 })
		const app = createApp()
		app.use(createLoopbackGuardHandler({}))
		app.use(createAccessGuardHandler())
		const router = createRouter()
		router.post('/api/auth/sign-in', signInRoute)
		router.post('/api/projects/:slug/tokens', tokensPostRoute)
		router.post('/api/projects/:slug/change-sets', changeSetsPostRoute)
		router.post('/api/projects/:slug/change-sets/:changeSetId/abandon', abandonRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/topics', topicsGetRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/topics/:topicId', topicGetRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/fixtures', fixturesGetRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/fixtures/:fixtureId', fixtureGetRoute)
		app.use(router)
		server = createServer(toNodeListener(app))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		admin = await cookieOf(owner)
		base = `/api/projects/${g0.slug}`
		const projects = await getProjectService()
		const role = await projects.createRole(g0.projectId, { name: 'author', permissions: ['topic.write', 'fixture.write', 'semantic.write'] }, CLI)
		const account = await createPasswordAccount({ accounts: await getAccountService() })
		await projects.addMember(g0.projectId, { accountId: account.id, roleIds: [role.id] }, CLI)
		author = { kind: 'account', accountId: account.id }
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
		await rm(projectDataLayout(resolveSpecdeskHome(), g0.projectId).root, { recursive: true, force: true })
		await g0.remote.dispose()
		await database.dispose()
	})

	async function cookieOf(account: Readonly<{ username: string; password: string }>): Promise<Record<string, string>> {
		const cookie = await signIn(origin, account)
		return { cookie: `${cookie.name}=${cookie.value}`, origin }
	}

	async function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
		const response = await fetch(`${origin}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
		const text = await response.text()
		return { status: response.status, body: text === '' ? {} : JSON.parse(text) as Json }
	}

	const get = (path: string, headers: Record<string, string> = admin) => call('GET', path, headers)

	async function openChangeSet(title = 'Topics'): Promise<string> {
		const opened = await call('POST', `${base}/change-sets`, admin, { title })
		expect(opened.status, JSON.stringify(opened.body)).toBe(201)
		return opened.body.changeSet.id as string
	}

	const services = () => {
		const changeSets = () => getServerRuntime().changeSets
		return { topics: createTopicService({ changeSets }), fixtures: createFixtureService({ changeSets }), semantic: createSemanticService({ changeSets }) }
	}

	/** Agent 寫進變更集的內容：一個進行中、一個已封存、一個已軟刪除的主題，一份被 Scenario 引用的範例資料和一份已軟刪除的。 */
	async function seed(id: string) {
		const { topics, fixtures, semantic } = services()
		const active = (await topics.create(g0.projectId, id, { title: '專案收藏', summary: '收藏常用的專案', userStories: ['身為 PM，我想要收藏專案，以便快速打開'], links: ['https://example.com/research'] }, author)).topic
		const archived = (await topics.create(g0.projectId, id, { title: '舊想法', status: 'archived' }, author)).topic
		const gone = (await topics.create(g0.projectId, id, { title: '不要了' }, author)).topic
		await topics.remove(g0.projectId, id, gone.id, { expectedRevision: gone.revision }, author)
		const dataset = (await fixtures.create(g0.projectId, id, { name: '三個專案', value: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] }, author)).fixture
		const removed = (await fixtures.create(g0.projectId, id, { name: '舊資料', value: 1 }, author)).fixture
		await fixtures.remove(g0.projectId, id, removed.id, { expectedRevision: removed.revision }, author)
		const written = await semantic.write(g0.projectId, id, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '收藏', summary: '收藏專案', derivedFrom: [active.id] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '列出專案', given: [{ text: [{ text: '有三個專案' }] }], when: [{ text: [{ text: '打開列表' }] }], then: [{ text: [{ text: '看到三個' }] }], demonstrates: ['tmp:f'], fixtures: [dataset.id] } },
		] }, author)
		return { active, archived, gone, dataset, removed, feature: written.aliases['tmp:f']!, scenario: written.aliases['tmp:s']! }
	}

	it('lists and reads the topics and example data of an open change set for every member, deleted ones only when asked (D122, D58, D64, D142)', async () => {
		const id = await openChangeSet()
		const s = await seed(id)

		const listed = await get(`${base}/change-sets/${id}/topics`)
		expect(listed.status, JSON.stringify(listed.body)).toBe(200)
		expect(listed.body.diagnostics).toEqual([])
		expect(listed.body.topics.map((item: Json) => item.id).sort()).toEqual([s.active.id, s.archived.id].sort())
		// 列表不帶想法簡述和草稿。
		expect(listed.body.topics.find((item: Json) => item.id === s.active.id)).toEqual({ id: s.active.id, title: '專案收藏', status: 'active', revision: expect.any(String), deleted: false })
		const withDeleted = await get(`${base}/change-sets/${id}/topics?includeDeleted=true`)
		expect(withDeleted.body.topics).toContainEqual(expect.objectContaining({ id: s.gone.id, deleted: true }))
		expect(withDeleted.body.topics).toHaveLength(3)
		expect((await get(`${base}/change-sets/${id}/topics?includeDeleted=false`)).body.topics).toHaveLength(2)
		expect((await get(`${base}/change-sets/${id}/topics?status=archived`)).body.topics.map((item: Json) => item.id)).toEqual([s.archived.id])
		expect((await get(`${base}/change-sets/${id}/topics?status=active&includeDeleted=true`)).body.topics.map((item: Json) => item.id).sort()).toEqual([s.active.id, s.gone.id].sort())

		const topic = await get(`${base}/change-sets/${id}/topics/${s.active.id}`)
		expect(topic).toEqual({ status: 200, body: {
			topic: { id: s.active.id, title: '專案收藏', status: 'active', revision: expect.any(String), deleted: false, summary: '收藏常用的專案', userStories: ['身為 PM，我想要收藏專案，以便快速打開'], links: ['https://example.com/research'] },
			derivedBy: [{ kind: 'feature', id: s.feature, file: `semantic/features/${s.feature}.json`, path: '/derivedFrom/0' }],
			diagnostics: [],
		} })
		// 已軟刪除的也讀得到。
		expect(await get(`${base}/change-sets/${id}/topics/${s.gone.id}`)).toMatchObject({ status: 200, body: { topic: { id: s.gone.id, deleted: true } } })

		const fixtures = await get(`${base}/change-sets/${id}/fixtures`)
		expect(fixtures).toEqual({ status: 200, body: { fixtures: [{ id: s.dataset.id, name: '三個專案', revision: expect.any(String), deleted: false }], diagnostics: [] } })
		expect((await get(`${base}/change-sets/${id}/fixtures?includeDeleted=true`)).body.fixtures.map((item: Json) => [item.id, item.deleted]).sort()).toEqual([[s.dataset.id, false], [s.removed.id, true]].sort())
		expect(await get(`${base}/change-sets/${id}/fixtures/${s.dataset.id}`)).toEqual({ status: 200, body: {
			fixture: { id: s.dataset.id, name: '三個專案', revision: expect.any(String), deleted: false, value: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] },
			referencedBy: [{ kind: 'scenario', id: s.scenario, file: `semantic/scenarios/${s.scenario}.json`, path: '/fixtures/0' }],
			diagnostics: [],
		} })
		expect(await get(`${base}/change-sets/${id}/fixtures/${s.removed.id}`)).toMatchObject({ status: 200, body: { fixture: { id: s.removed.id, deleted: true, value: 1 } } })

		// 沒有任何權限的成員（session）和沒有任何權限的 Agent token（Bearer）都讀得到（D122）。
		const projects = await getProjectService()
		const empty = await projects.createRole(g0.projectId, { name: 'reader', permissions: [] }, CLI)
		const plain = await createPasswordAccount({ accounts: await getAccountService() })
		await projects.addMember(g0.projectId, { accountId: plain.id, roleIds: [empty.id] }, CLI)
		const member = await cookieOf(plain)
		const created = await call('POST', `${base}/tokens`, admin, { name: 'Reader', type: 'agent', expiresInDays: 30, permissions: [] })
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		const agent = { authorization: `Bearer ${created.body.secret as string}` }
		for (const reader of [member, agent]) {
			expect((await get(`${base}/change-sets/${id}/topics`, reader)).body.topics).toHaveLength(2)
			expect(await get(`${base}/change-sets/${id}/topics/${s.active.id}`, reader)).toMatchObject({ status: 200, body: { topic: { id: s.active.id } } })
			expect((await get(`${base}/change-sets/${id}/fixtures`, reader)).body.fixtures).toHaveLength(1)
			expect(await get(`${base}/change-sets/${id}/fixtures/${s.dataset.id}`, reader)).toMatchObject({ status: 200, body: { fixture: { id: s.dataset.id } } })
		}
	})

	it('answers non-members 404 and nobody signed in 401, like the other project reads', async () => {
		const id = await openChangeSet('Strangers')
		const { topics } = services()
		const topic = (await topics.create(g0.projectId, id, { title: '主題' }, author)).topic
		const outsider = await cookieOf(await createPasswordAccount({ accounts: await getAccountService() }))
		const platformAdmin = await cookieOf(await createPasswordAccount({ admin: true, accounts: await getAccountService() }))
		const paths = [`topics`, `topics/${topic.id}`, `fixtures`, `fixtures/${MISSING}`]
		for (const stranger of [outsider, platformAdmin]) {
			for (const path of paths)
				expect(await get(`${base}/change-sets/${id}/${path}`, stranger), path).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
		}
		for (const path of paths) expect((await get(`${base}/change-sets/${id}/${path}`, {})).status, path).toBe(401)
	})

	it('maps a missing topic or dataset, and a missing or closed change set, to the services\' errors', async () => {
		const id = await openChangeSet('Errors')
		for (const missing of [MISSING, 'not-an-id']) {
			expect(await get(`${base}/change-sets/${id}/topics/${missing}`), missing).toMatchObject({ status: 404, body: { code: 'topic.not_found' } })
			expect(await get(`${base}/change-sets/${id}/fixtures/${missing}`), missing).toMatchObject({ status: 404, body: { code: 'fixture.not_found' } })
		}
		for (const path of ['topics', `topics/${MISSING}`, 'fixtures', `fixtures/${MISSING}`])
			expect(await get(`${base}/change-sets/${MISSING}/${path}`), path).toMatchObject({ status: 404, body: { code: 'change_set.not_found' } })
		// 關閉之後讀不到（服務只讀開啟中的變更集）。
		const { topics } = services()
		const topic = (await topics.create(g0.projectId, id, { title: '主題' }, author)).topic
		expect((await call('POST', `${base}/change-sets/${id}/abandon`, admin)).status).toBe(200)
		for (const path of ['topics', `topics/${topic.id}`, 'fixtures', `fixtures/${MISSING}`])
			expect(await get(`${base}/change-sets/${id}/${path}`), path).toMatchObject({ status: 409, body: { code: 'change_set.closed' } })
	})

	it('refuses query values it cannot read with 400, before reading the change set', async () => {
		const id = await openChangeSet('Queries')
		for (const query of ['includeDeleted=maybe', 'includeDeleted=true&includeDeleted=true', 'status=closed', 'status=active&status=archived', 'status='])
			expect(await get(`${base}/change-sets/${id}/topics?${query}`), query).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
		for (const query of ['includeDeleted=1', 'includeDeleted=yes'])
			expect(await get(`${base}/change-sets/${id}/fixtures?${query}`), query).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
		// 和身分無關：不存在的變更集也一樣先回 400。
		expect(await get(`${base}/change-sets/${MISSING}/topics?status=closed`)).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
	})
})
