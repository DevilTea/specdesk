import { rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import platformAuditRoute from '../server/api/platform/audit.get'
import projectAuditRoute from '../server/api/projects/[slug]/audit.get'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import type { DatabaseKind } from '../src/platform/database/connection'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { resolveSpecdeskHome } from '../src/server/access/store'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { getTokenService, resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { projectDataLayout } from '../src/server/projects/layout'
import { closeServerRuntime, startServerRuntime, transitionalProject } from '../src/server/runtime'
import { createG0Project, type G0Project } from './support/g0'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-16）：「不產生 commit 的事件都查得到」，透過既有的守衛（29 §3、D186）查詢：
// - 平台 audit log：平台管理員管理帳號和專案（29 §2），只有平台層級的紀錄；Bearer token 只屬於一個專案，不能讀平台的
//   紀錄（22 §1.2、29 §3）；
// - 專案的操作紀錄：所有成員都能讀取專案的全部內容（22 §1.1、D122），API 也接受這個專案的 Bearer token（22 §1.2 的
//   〔推得：D123〕）；平台管理員不會自動看到專案內容（29 §2），不是成員就和專案不存在一樣是 404；
// - token 的名稱是它在操作紀錄裡的顯示名稱，和擁有者一起顯示（22 §1.2、D129）。
// 既有的 `GET /api/platform/audit?limit=` 照舊回應 `events`（相容）。SQLite 和 PostgreSQL 跑同一份。

type Page = { events: { action: string; scope: string; actor: { accountId: string | null; token: { id: string; type: string | null; name?: string | null } | null }; target: { kind: string; id: string } | null }[]; nextCursor: string | null }

describe.each(TEST_DATABASE_KINDS)('querying the logs over HTTP on %s', (kind: DatabaseKind) => {
	let g0: G0Project
	let server: Server
	let origin: string
	let database: TestDatabaseTarget
	let slug: string
	let admin: { id: string; cookie: string }
	let owner: { id: string; cookie: string }
	let outsider: { id: string; cookie: string }
	let agentSecret: string
	let agentTokenId: string

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		await startPlatformDatabase(database.config)
		g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }, {
			prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk'), { i18n: { defaultLocale: 'en-US' }, adapters: [], viewports: {}, themes: {} }),
			templates: ['project-admin', 'ux'],
		})
		startServerRuntime({ projects: getProjectService, devProject: g0.slug })
		const app = createApp()
		app.use(createLoopbackGuardHandler({}))
		app.use(createAccessGuardHandler(() => transitionalProject().then(project => project.access())))
		const router = createRouter()
		router.post('/api/auth/sign-in', signInRoute)
		router.get('/api/platform/audit', platformAuditRoute)
		router.get('/api/projects/:slug/audit', projectAuditRoute)
		router.post('/api/projects/:slug/tokens', tokensPostRoute)
		app.use(router)
		server = createServer(toNodeListener(app))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		slug = g0.slug

		const accounts = await getAccountService()
		const signedIn = async (options: Readonly<{ admin?: boolean }> = {}) => {
			const account = await createPasswordAccount({ accounts, ...(options.admin ? { admin: true } : {}) })
			const cookie = await signIn(origin, account)
			return { id: account.id, cookie: `${cookie.name}=${cookie.value}` }
		}
		admin = await signedIn({ admin: true })
		outsider = await signedIn()
		// 專案管理：G0 建立的帳號沒有密碼，另外建一個登入的帳號加成專案管理。
		owner = await signedIn()
		const projects = await getProjectService()
		const roles = await projects.listRoles(g0.projectId, { kind: 'cli', label: 'test' })
		await projects.addMember(g0.projectId, { accountId: owner.id, roleIds: roles.filter(role => role.template === 'project-admin' || role.template === 'ux').map(role => role.id) }, { kind: 'cli', label: 'test' })
		const created = await fetch(`${origin}/api/projects/${slug}/tokens`, { method: 'POST', headers: { 'cookie': owner.cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'UX Agent', type: 'agent', expiresInDays: 30 }) })
		expect(created.status, await created.clone().text()).toBe(201)
		const body = await created.json() as { token: { id: string }; secret: string }
		agentSecret = body.secret
		agentTokenId = body.token.id
	}, 60_000)

	afterAll(async () => {
		await new Promise<void>(resolve => server.close(() => resolve()))
		await closeServerRuntime()
		await closePlatformDatabase()
		resetAccountService()
		resetProjectService()
		resetTokenService()
		resetTokenFailureLimiter()
		setPlatformConfig(undefined)
		await database.dispose()
		await rm(projectDataLayout(resolveSpecdeskHome(), g0.projectId).root, { recursive: true, force: true })
		await g0.remote.dispose()
	})

	const get = (path: string, headers: Record<string, string>) => fetch(`${origin}${path}`, { headers })
	const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` })

	describe('the project operation log', () => {
		it('is readable by every member, with the session or with the project\'s token, and names the token with its owner (22 §1.1, §1.2, D129)', async () => {
			const asOwner = await get(`/api/projects/${slug}/audit`, { cookie: owner.cookie })
			expect(asOwner.status).toBe(200)
			expect(asOwner.headers.get('cache-control')).toBe('no-store')
			const page = await asOwner.json() as Page
			expect(page.events.map(event => event.action)).toEqual(expect.arrayContaining(['project.token_created', 'project.member_added', 'project.repository_verified', 'project.state_changed', 'project.created']))
			expect(page.events.every(event => event.scope === 'project')).toBe(true)
			// Agent token 也能讀（所有成員都能讀取專案的全部內容），沒有任何權限 key 也一樣。
			const asAgent = await get(`/api/projects/${slug}/audit?action=project.token_created`, bearer(agentSecret))
			expect(asAgent.status).toBe(200)
			const created = (await asAgent.json() as Page).events
			expect(created).toEqual([expect.objectContaining({ target: { kind: 'token', id: agentTokenId }, actor: expect.objectContaining({ accountId: owner.id, token: null }) })])
		})

		it('is 404 to anyone who is not a member, platform administrators included (29 §2)', async () => {
			for (const who of [outsider, admin]) {
				const response = await get(`/api/projects/${slug}/audit`, { cookie: who.cookie })
				expect(response.status).toBe(404)
				expect(await response.json()).toMatchObject({ code: 'project.not_found' })
			}
			expect((await get('/api/projects/no-such-project/audit', { cookie: outsider.cookie })).status).toBe(404)
			expect((await get(`/api/projects/${slug}/audit`, {})).status).toBe(401)
		})

		it('pages with nextCursor and filters by actor, token, target and time; refuses an invalid query with audit.invalid_query', async () => {
			const first = await (await get(`/api/projects/${slug}/audit?limit=2`, { cookie: owner.cookie })).json() as Page
			expect(first.events).toHaveLength(2)
			expect(first.nextCursor).toEqual(expect.any(String))
			const second = await (await get(`/api/projects/${slug}/audit?limit=2&cursor=${first.nextCursor}`, { cookie: owner.cookie })).json() as Page
			const everything = await (await get(`/api/projects/${slug}/audit?limit=1000`, { cookie: owner.cookie })).json() as Page
			expect([...first.events, ...second.events]).toEqual(everything.events.slice(0, 4))
			const byOwner = await (await get(`/api/projects/${slug}/audit?actor=${owner.id}`, { cookie: owner.cookie })).json() as Page
			expect(byOwner.events.length).toBeGreaterThan(0)
			expect(byOwner.events.every(event => event.actor.accountId === owner.id)).toBe(true)
			const byTarget = await (await get(`/api/projects/${slug}/audit?targetKind=account&targetId=${owner.id}`, { cookie: owner.cookie })).json() as Page
			expect(byTarget.events.map(event => event.action)).toEqual(['project.member_added'])
			expect((await (await get(`/api/projects/${slug}/audit?until=2000-01-01`, { cookie: owner.cookie })).json() as Page).events).toEqual([])
			expect((await (await get(`/api/projects/${slug}/audit?token=${agentTokenId}`, { cookie: owner.cookie })).json() as Page).events).toEqual([])
			for (const [query, parameter] of [['action=Not+An+Event', 'action'], ['since=2026-02-30', 'since'], ['since=2026-11-26&until=2026-11-25', 'until'], [`project=${g0.projectId}`, 'project'], ['actor=%20', 'actor']] as const) {
				const refused = await get(`/api/projects/${slug}/audit?${query}`, { cookie: owner.cookie })
				expect(refused.status, query).toBe(400)
				expect(await refused.json()).toMatchObject({ code: 'audit.invalid_query', diagnostics: [{ path: `/query/${parameter}` }] })
			}
			const badCursor = await get(`/api/projects/${slug}/audit?cursor=bm90LWEtY3Vyc29y`, { cookie: owner.cookie })
			expect(badCursor.status).toBe(400)
			expect(await badCursor.json()).toMatchObject({ code: 'audit.invalid_cursor' })
		})
	})

	describe('which project a token reads, and projects that are archived or being deleted', () => {
		const ownerActor = () => ({ kind: 'account', accountId: owner.id }) as const

		it('refuses another project\'s token with 401, as if the project did not exist (22 §1.2, D123)', async () => {
			const projects = await getProjectService()
			const other = await projects.createProject({ name: 'Other', slug: `other-${kind}`, assignments: [{ accountId: owner.id, templates: ['project-admin'] }] }, { kind: 'cli', label: 'test' })
			const otherToken = await (await getTokenService()).create(other.project.slug, { name: 'Other agent', type: 'agent', expiresAt: Date.now() + 86_400_000 }, ownerActor())
			const refused = await get(`/api/projects/${slug}/audit`, bearer(otherToken.secret))
			expect(refused.status).toBe(401)
			expect(await refused.json()).toMatchObject({ code: 'auth.invalid_credential' })
			// 它自己的專案照樣讀得到。
			expect((await get(`/api/projects/${other.project.slug}/audit`, bearer(otherToken.secret))).status).toBe(200)
		})

		it('lets a token read the log of an archived project, which is read-only, not gone (29 §7)', async () => {
			const projects = await getProjectService()
			await projects.archive(slug, ownerActor())
			try {
				const response = await get(`/api/projects/${slug}/audit?action=project.state_changed&limit=1`, bearer(agentSecret))
				expect(response.status).toBe(200)
				expect((await response.json() as Page).events).toEqual([expect.objectContaining({ action: 'project.state_changed' })])
			}
			finally {
				await projects.unarchive(slug, ownerActor())
			}
		})

		it('answers a project being deleted as gone, to its members and to its tokens (29 §7)', async () => {
			const projects = await getProjectService()
			const leaving = await projects.createProject({ name: 'Leaving', slug: `leaving-${kind}`, assignments: [{ accountId: owner.id, templates: ['project-admin'] }] }, { kind: 'cli', label: 'test' })
			const leavingToken = await (await getTokenService()).create(leaving.project.slug, { name: 'Leaving agent', type: 'agent', expiresAt: Date.now() + 86_400_000 }, ownerActor())
			expect((await get(`/api/projects/${leaving.project.slug}/audit`, { cookie: owner.cookie })).status).toBe(200)
			await projects.archive(leaving.project.slug, ownerActor())
			await projects.beginDelete(leaving.project.slug, { confirmName: 'Leaving' }, { kind: 'account', accountId: admin.id })
			const asMember = await get(`/api/projects/${leaving.project.slug}/audit`, { cookie: owner.cookie })
			expect(asMember.status).toBe(404)
			expect(await asMember.json()).toMatchObject({ code: 'project.not_found' })
			// token：端點已經消失，和不存在的專案一樣回應（不能拿來探測專案）。
			const asToken = await get(`/api/projects/${leaving.project.slug}/audit`, bearer(leavingToken.secret))
			expect(asToken.status).toBe((await get('/api/projects/no-such-project/audit', bearer(leavingToken.secret))).status)
			expect([401, 404]).toContain(asToken.status)
		})

		it('clamps limit instead of refusing it, as before P0-16: below 1 is 1, above 1000 is 1000, not a number is the default 100', async () => {
			const count = async (limit: string) => (await (await get(`/api/projects/${slug}/audit?limit=${limit}`, { cookie: owner.cookie })).json() as Page).events.length
			const total = (await (await get(`/api/projects/${slug}/audit?limit=1000`, { cookie: owner.cookie })).json() as Page).events.length
			expect(total).toBeGreaterThan(2)
			expect(await count('0')).toBe(1)
			expect(await count('1')).toBe(1)
			expect(await count('99999')).toBe(Math.min(total, 1000))
			expect(await count('abc')).toBe(Math.min(total, 100))
			expect(await count('-5')).toBe(Math.min(total, 100))
		})
	})

	describe('the platform audit log', () => {
		it('is for platform administrators only, holds only platform-level entries, and keeps the events contract (29 §2, §3)', async () => {
			const response = await get(`/api/platform/audit?limit=1000`, { cookie: admin.cookie })
			expect(response.status).toBe(200)
			const page = await response.json() as Page
			expect(page.events.every(event => event.scope === 'platform')).toBe(true)
			expect(page.events.map(event => event.action)).toEqual(expect.arrayContaining(['account.created', 'project.created']))
			expect(page).toHaveProperty('nextCursor', null)
			// 一般帳號和 token 都不能讀；token 只屬於一個專案（29 §3）。
			expect((await get('/api/platform/audit', { cookie: owner.cookie })).status).toBe(403)
			const viaToken = await get('/api/platform/audit', bearer(agentSecret))
			expect(viaToken.status).toBe(403)
			expect(await viaToken.json()).toMatchObject({ code: 'auth.scope_denied' })
			expect((await get('/api/platform/audit', {})).status).toBe(401)
			// 權限先檢查：不是平台管理員的人帶不合法的參數也是 403。
			expect((await get('/api/platform/audit?since=nope', { cookie: owner.cookie })).status).toBe(403)
		})

		it('filters by project, event and target, and refuses an invalid query after the administrator check', async () => {
			const projectEvents = await (await get(`/api/platform/audit?project=${g0.projectId}`, { cookie: admin.cookie })).json() as Page
			expect(projectEvents.events.map(event => event.action)).toEqual(['project.unarchived', 'project.archived', 'project.created'])
			expect(projectEvents.events.every(event => event.scope === 'platform')).toBe(true)
			const accountEvents = await (await get(`/api/platform/audit?action=account.created&targetKind=account&targetId=${owner.id}`, { cookie: admin.cookie })).json() as Page
			expect(accountEvents.events).toEqual([expect.objectContaining({ action: 'account.created', target: { kind: 'account', id: owner.id } })])
			const refused = await get('/api/platform/audit?since=nope', { cookie: admin.cookie })
			expect(refused.status).toBe(400)
			expect(await refused.json()).toMatchObject({ code: 'audit.invalid_query', diagnostics: [{ path: '/query/since' }] })
		})
	})
})
