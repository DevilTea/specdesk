import { realpath, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import mcpRoute from '../server/routes/mcp'
import eventsRoute from '../server/api/events.get'
import readResourceRoute from '../server/api/resources/[kind]/[key].get'
import accessPresetsPutRoute from '../server/api/access-presets/index.put'
import rosterMembersGetRoute from '../server/api/access/members.get'
import lockDeleteRoute from '../server/api/locks/[kind]/[key].delete'
import signInRoute from '../server/api/auth/sign-in.post'
import projectsGetRoute from '../server/api/projects.get'
import projectGetRoute from '../server/api/projects/[slug].get'
import membersGetRoute from '../server/api/projects/[slug]/members.get'
import membersPostRoute from '../server/api/projects/[slug]/members.post'
import platformProjectsGetRoute from '../server/api/platform/projects.get'
import platformAccountsGetRoute from '../server/api/platform/accounts.get'
import tokensGetRoute from '../server/api/projects/[slug]/tokens.get'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import tokenPatchRoute from '../server/api/projects/[slug]/tokens/[tokenId].patch'
import tokenDeleteRoute from '../server/api/projects/[slug]/tokens/[tokenId].delete'
import memberTokensRoute from '../server/api/projects/[slug]/members/[accountId]/tokens.get'
import archiveRoute from '../server/api/projects/[slug]/archive.post'
import { missingProjectKeys, transitionalKeysOf } from '../src/application/access/transitional-keys'
import { cliActor } from '../src/cli/platform-database'
import { PROJECT_PERMISSION_KEYS } from '../src/platform/projects/permissions'
import type { DatabaseKind } from '../src/platform/database/connection'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, getPlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { redactCredentials } from '../src/server/access/credentials'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { createProjectWriteGate, guardProjectWrite } from '../src/server/projects/write-gate'
import { closeServerRuntime, getServerRuntime, startServerRuntime, transitionalProject } from '../src/server/runtime'
import { resolveSpecdeskHome } from '../src/server/access/store'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { projectDataLayout } from '../src/server/projects/layout'
import { createG0Project, type G0Project } from './support/g0'
import { addWorkspaceProjectMember, createPasswordAccount, provisionAccount, signIn } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-07）：29 §3 與 D186（Workbench 用 session cookie；API 接受 Bearer token，或 cookie 加上 Origin 檢查；
// MCP 只接受 Bearer token）、22 §1.2（成員自己建立、調整、列出、撤銷 token；token 字串只顯示一次；移除成員之前列出受影響
// 的 token；Agent token 拿不到專案管理；專案的 API 接受那個專案的 token〔推得：D123〕；不能用 token 管理 token）、D198
// （調整）、D200（專案管理者撤銷成員的 token）、29 §8 與 D197（封存時不能發 token、可以撤銷），以及 P0-06 寫入閘門的
// 說明（寫入之前用當下的專案權限重新檢查）。SQLite 和 PostgreSQL 跑同一份。

type Member = Readonly<{ id: string; cookie: string }>
type Created = { token: { id: string; display: string; type: string; selected: string[]; permissions: string[]; status: string; name: string }; secret: string }

const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
const mcpHeaders = { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' }
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const day = (days: number) => new Date(Date.now() + days * 86_400_000)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe.each(TEST_DATABASE_KINDS)('project tokens over HTTP on %s', (kind: DatabaseKind) => {
	let root: string
	let g0: G0Project
	let server: Server
	let origin: string
	let database: TestDatabaseTarget
	let slug: string

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		await startPlatformDatabase(database.config)
		// P0-09：專案由 G0 建立（本機的 bare repo），Workspace 在資料目錄裡的 clone；還沒有依專案區分的路由服務它。
		g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }, {
			prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk'), { i18n: { defaultLocale: 'en-US' }, adapters: [], viewports: {}, themes: {} }),
		})
		root = await realpath(g0.workspaceRoot)
		startServerRuntime({ projects: getProjectService, devProject: g0.slug })
		const app = createApp()
		app.use(createLoopbackGuardHandler({}))
		app.use(createAccessGuardHandler(() => transitionalProject().then(project => project.access())))
		const router = createRouter()
		router.use('/mcp', mcpRoute)
		router.get('/api/events', eventsRoute)
		router.get('/api/resources/:kind/:key', readResourceRoute)
		router.put('/api/access-presets', accessPresetsPutRoute)
		router.get('/api/access/members', rosterMembersGetRoute)
		router.delete('/api/locks/:kind/:key', lockDeleteRoute)
		router.post('/api/auth/sign-in', signInRoute)
		router.get('/api/projects', projectsGetRoute)
		router.get('/api/projects/:slug', projectGetRoute)
		router.get('/api/projects/:slug/members', membersGetRoute)
		router.post('/api/projects/:slug/members', membersPostRoute)
		router.get('/api/platform/projects', platformProjectsGetRoute)
		router.get('/api/platform/accounts', platformAccountsGetRoute)
		router.get('/api/projects/:slug/tokens', tokensGetRoute)
		router.post('/api/projects/:slug/tokens', tokensPostRoute)
		router.patch('/api/projects/:slug/tokens/:tokenId', tokenPatchRoute)
		router.delete('/api/projects/:slug/tokens/:tokenId', tokenDeleteRoute)
		router.get('/api/projects/:slug/members/:accountId/tokens', memberTokensRoute)
		router.post('/api/projects/:slug/archive', archiveRoute)
		app.use(router)
		server = createServer(toNodeListener(app))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		slug = g0.slug
	})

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

	/** 專案成員：登入的帳號，給它這些範本的職責。 */
	async function member(templates: NonNullable<Parameters<typeof addWorkspaceProjectMember>[2]>['templates']): Promise<Member> {
		const accounts = await getAccountService()
		const account = await createPasswordAccount({ accounts })
		await addWorkspaceProjectMember(root, account.id, { accounts, ...(templates ? { templates } : {}) })
		const cookie = await signIn(origin, account)
		return { id: account.id, cookie: `${cookie.name}=${cookie.value}` }
	}

	const send = (method: string, path: string, headers: Record<string, string>, body?: unknown) => fetch(`${origin}${path}`, {
		method,
		headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	})
	const withOrigin = (who: Member) => ({ cookie: who.cookie, origin })
	const read = (headers: Record<string, string>) => fetch(`${origin}/api/resources/workspace/workspace`, { headers })

	async function createToken(who: Member, body: Readonly<Record<string, unknown>>): Promise<Created> {
		const response = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(who), { name: 'Claude Code', ...('expiresInDays' in body || 'expiresAt' in body ? {} : { expiresInDays: 30 }), ...body })
		expect(response.status, await response.clone().text()).toBe(201)
		expect(response.headers.get('cache-control')).toBe('no-store')
		return await response.json() as Created
	}

	/** `GET /api/events` 的串流：等到第一個 frame，之後可以等它結束。 */
	async function openStream(headers: Record<string, string>) {
		const controller = new AbortController()
		const response = await fetch(`${origin}/api/events`, { headers: { accept: 'text/event-stream', ...headers }, signal: controller.signal })
		expect(response.status).toBe(200)
		const reader = response.body!.getReader()
		await reader.read()
		let ended = false
		const done = (async () => {
			try {
				for (;;) if ((await reader.read()).done) break
			}
			catch { /* aborted */ }
			ended = true
		})()
		return {
			get ended() { return ended },
			async waitEnded(timeoutMs = 3000) {
				await Promise.race([done, sleep(timeoutMs)])
				return ended
			},
			close: () => controller.abort(),
		}
	}

	async function mcpCall(token: string, name: string, args: unknown): Promise<string> {
		const response = await fetch(`${origin}/mcp`, { method: 'POST', headers: { ...mcpHeaders, ...bearer(token) }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }) })
		return response.text()
	}

	describe('managing one\'s own tokens (22 §1.2, D198)', () => {
		it('creates a token with the session cookie, reveals it once, lists it masked, adjusts and revokes it', async () => {
			const ux = await member(['ux'])
			const created = await createToken(ux, { type: 'agent' })
			expect(created.secret).toMatch(/^specdesk_tk_[a-z2-7]{10}_[a-z2-7]{52}$/u)
			expect(created.token).toMatchObject({ type: 'agent', status: 'active' })
			expect(created.token.permissions).toEqual(['semantic.write', 'sketch.write', 'ui.write', 'design-system.write', 'dictionary.write'])
			const listed = await (await send('GET', `/api/projects/${slug}/tokens`, { cookie: ux.cookie })).text()
			expect(listed).toContain(created.token.display)
			expect(listed).not.toContain(created.secret)
			expect(listed).not.toContain('sha256:')
			const adjusted = await send('PATCH', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(ux), { name: 'UX Agent', permissions: ['ui.write'] })
			expect(adjusted.status).toBe(200)
			expect(await adjusted.json()).toMatchObject({ token: { name: 'UX Agent', selected: ['ui.write'], permissions: ['ui.write'] } })
			expect(await (await send('PATCH', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(ux), { type: 'personal' })).json()).toMatchObject({ code: 'token.type_immutable' })
			expect((await read(bearer(created.secret))).status).toBe(200)
			const revoked = await send('DELETE', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(ux))
			expect(revoked.status).toBe(200)
			expect(await revoked.json()).toMatchObject({ token: { id: created.token.id, status: 'revoked', revokedReason: 'owner' } })
			expect((await read(bearer(created.secret))).status).toBe(401)
		})

		it('parses expiresAt as an ISO date, with or without a time and offset, and refuses anything else', async () => {
			const ux = await member(['ux'])
			const iso = (date: Date) => date.toISOString()
			const dateOnly = iso(day(30)).slice(0, 10)
			const withOffset = iso(day(30)).replace('Z', '+00:00')
			for (const expiresAt of [iso(day(30)), dateOnly, withOffset, `${iso(day(30)).slice(0, 19)}+08:00`])
				expect((await createToken(ux, { type: 'agent', expiresAt })).token.status, expiresAt).toBe('active')
			const createdDateOnly = await createToken(ux, { type: 'agent', expiresAt: dateOnly })
			expect(createdDateOnly.token).toMatchObject({ status: 'active' })
			expect((createdDateOnly.token as unknown as { expiresAt: string }).expiresAt).toBe(`${dateOnly}T00:00:00.000Z`)
			// 未來一年內某個只有 30 天的月份的 31 日：不存在的日期（`Date.parse` 會把它當成下個月 1 日）。
			const impossible = (() => {
				const now = new Date()
				for (let offset = 1; ; offset++) {
					const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
					if (new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate() === 30) return `${first.toISOString().slice(0, 7)}-31`
				}
			})()
			for (const expiresAt of ['tomorrow', `${dateOnly} 10:00`, '2026-13-01', impossible, `${impossible}T00:00:00Z`, `${dateOnly}T24:00:00Z`, `${dateOnly}T10:00:00+25:00`, iso(day(-1)), iso(day(400)), '', '1764000000000']) {
				const refused = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(ux), { name: 'x', type: 'agent', expiresAt })
				expect(refused.status, expiresAt).toBe(400)
				expect(['token.invalid_expiry', 'token.expiry_too_long']).toContain(((await refused.json()) as { code: string }).code)
			}
			const both = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(ux), { name: 'x', type: 'agent', expiresAt: iso(day(3)), expiresInDays: 3 })
			expect(await both.json()).toMatchObject({ code: 'token.invalid_expiry' })
			const numeric = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(ux), { name: 'x', type: 'agent', expiresAt: Date.now() + 86_400_000 })
			expect(numeric.status).toBe(400)
		})

		it('refuses ungrantable keys on an Agent token and roles on a personal token; elevated keys only when chosen', async () => {
			const admin = await member(['project-admin', 'backend'])
			const elevated = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(admin), { name: 'x', type: 'agent', expiresInDays: 7, permissions: ['api.write', 'project.admin'] })
			expect(elevated.status).toBe(400)
			expect(await elevated.json()).toMatchObject({ code: 'token.agent_ungrantable' })
			const rolesOnPersonal = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(admin), { name: 'x', type: 'personal', expiresInDays: 7, roleIds: ['whatever'] })
			expect(await rolesOnPersonal.json()).toMatchObject({ code: 'token.invalid_roles' })
			expect((await createToken(admin, { type: 'personal' })).token.permissions).not.toContain('project.admin')
			expect((await createToken(admin, { type: 'personal', permissions: ['api.write', 'project.admin'] })).token.permissions).toEqual(['api.write', 'project.admin'])
		})

		it('lists another member\'s active tokens and revokes them only for a project administrator (D200)', async () => {
			const admin = await member(['project-admin'])
			const leaver = await member(['qa'])
			const created = await createToken(leaver, { type: 'personal' })
			expect((await send('GET', `/api/projects/${slug}/members/${admin.id}/tokens`, { cookie: leaver.cookie })).status).toBe(403)
			expect((await send('DELETE', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(await member(['qa'])))).status).toBe(404)
			const affected = await (await send('GET', `/api/projects/${slug}/members/${leaver.id}/tokens`, { cookie: admin.cookie })).json() as { tokens: { id: string }[] }
			expect(affected.tokens.map(token => token.id)).toEqual([created.token.id])
			expect(JSON.stringify(affected)).not.toContain(created.secret)
			const revoked = await send('DELETE', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(admin))
			expect(await revoked.json()).toMatchObject({ token: { status: 'revoked', revokedReason: 'project_admin' } })
			expect((await read(bearer(created.secret))).status).toBe(401)
		})
	})

	describe('credentials per interface (29 §3, D186, 22 §1.2)', () => {
		it('creates, adjusts and lists tokens only with the Workbench session, never with a bearer token', async () => {
			const admin = await member(['project-admin', 'ux'])
			const created = await createToken(admin, { type: 'personal', permissions: ['ui.write', 'project.admin'] })
			for (const [method, path, body] of [
				['GET', `/api/projects/${slug}/tokens`, undefined],
				['POST', `/api/projects/${slug}/tokens`, { name: 'x', type: 'agent', expiresInDays: 1 }],
				['PATCH', `/api/projects/${slug}/tokens/${created.token.id}`, { name: 'x' }],
			] as const) {
				const response = await send(method, path, bearer(created.secret), body)
				expect(response.status, `${method} ${path}`).toBe(403)
				expect(await response.json()).toMatchObject({ code: 'auth.scope_denied' })
			}
		})

		it('revokes and lists a member\'s tokens with a project-admin token, never one\'s own tokens with a plain token (D200, 22 §1.2)', async () => {
			const admin = await member(['project-admin', 'ux'])
			const worker = await member(['backend'])
			const adminToken = await createToken(admin, { type: 'personal', permissions: ['ui.write', 'project.admin'] })
			const plain = await createToken(admin, { type: 'agent' })
			const victim = await createToken(worker, { type: 'agent' })
			const workerToken = await createToken(worker, { type: 'agent' })
			// 沒有專案管理的 token：不能撤銷別人的，也不能撤銷自己的、列出成員的 token。
			for (const [token, target] of [[plain.secret, victim.token.id], [workerToken.secret, workerToken.token.id], [plain.secret, plain.token.id]] as const) {
				const refused = await send('DELETE', `/api/projects/${slug}/tokens/${target}`, bearer(token))
				expect(refused.status).toBe(403)
				expect(await refused.json()).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['project.admin'] })
			}
			expect((await send('GET', `/api/projects/${slug}/members/${worker.id}/tokens`, bearer(plain.secret))).status).toBe(403)
			// 帶專案管理的 token：列出、撤銷成員的 token（記成專案管理者撤銷）。
			const listed = await (await send('GET', `/api/projects/${slug}/members/${worker.id}/tokens`, bearer(adminToken.secret))).json() as { tokens: { id: string }[] }
			expect(listed.tokens.map(token => token.id)).toEqual(expect.arrayContaining([victim.token.id, workerToken.token.id]))
			const revoked = await send('DELETE', `/api/projects/${slug}/tokens/${victim.token.id}`, bearer(adminToken.secret))
			expect(revoked.status).toBe(200)
			expect(await revoked.json()).toMatchObject({ token: { status: 'revoked', revokedReason: 'project_admin' } })
			expect((await read(bearer(victim.secret))).status).toBe(401)
		})

		it('answers a non-member the same 404 for a missing slug, bad input and an archived project (no probing)', async () => {
			const outsider = await createPasswordAccount({ accounts: await getAccountService() })
			const cookie = await signIn(origin, outsider)
			const headers = { cookie: `${cookie.name}=${cookie.value}`, origin }
			const answers = []
			for (const [path, body] of [
				['/api/projects/no-such-project/tokens', { name: 'x', type: 'agent', expiresInDays: 1 }],
				[`/api/projects/${slug}/tokens`, { name: '', type: 'agent', expiresInDays: 1 }],
				[`/api/projects/${slug}/tokens`, { name: 'x', type: 'agent', expiresInDays: 1 }],
			] as const) {
				const response = await send('POST', path, headers, body)
				answers.push([response.status, ((await response.json()) as { code: string }).code])
			}
			const patch = await send('PATCH', `/api/projects/${slug}/tokens/x`, headers, { permissions: ['nope'] })
			answers.push([patch.status, ((await patch.json()) as { code: string }).code])
			expect(answers).toEqual(answers.map(() => [404, 'project.not_found']))
		})

		it('never gives a platform administrator\'s token the platform role: archiving needs project.admin in the token (22 §1.2)', async () => {
			const accounts = await getAccountService()
			const platformAdmin = await createPasswordAccount({ accounts, admin: true })
			await addWorkspaceProjectMember(root, platformAdmin.id, { accounts, templates: ['ux'] })
			const cookie = await signIn(origin, platformAdmin)
			const token = await createToken({ id: platformAdmin.id, cookie: `${cookie.name}=${cookie.value}` }, { type: 'personal', permissions: ['ui.write'] })
			const refused = await send('POST', `/api/projects/${slug}/archive`, bearer(token.secret))
			expect(refused.status).toBe(403)
			expect(await refused.json()).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['project.admin'] })
			expect((await (await getProjectService()).findProject(slug))?.archived).toBe(false)
		})

		it('answers 429 to guesses on /api/projects/:slug/* once the address reaches the limit, and still accepts a valid token', async () => {
			const ux = await member(['ux'])
			const created = await createToken(ux, { type: 'agent' })
			try {
				for (let index = 0; index < 12; index += 1) await send('GET', `/api/projects/${slug}/members`, bearer(`specdesk_tk_aaaaaaaaaa_${'b'.repeat(52)}`))
				const limited = await send('GET', `/api/projects/${slug}/members`, bearer(`specdesk_tk_aaaaaaaaaa_${'c'.repeat(52)}`))
				expect(limited.status).toBe(429)
				expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
				expect(await limited.json()).toMatchObject({ code: 'auth.rate_limited' })
				expect((await send('GET', `/api/projects/${slug}/members`, bearer(created.secret))).status).toBe(200)
			}
			finally { resetTokenFailureLimiter() }
		})

		it('accepts the project\'s bearer token on /api/projects/:slug/*, by the token\'s permissions; never on /api/projects or /api/platform/*', async () => {
			const admin = await member(['project-admin', 'ux'])
			const newcomer = await createPasswordAccount({ accounts: await getAccountService() })
			const personal = await createToken(admin, { type: 'personal', permissions: ['ui.write', 'project.admin'] })
			const agent = await createToken(admin, { type: 'agent' })
			expect((await send('GET', `/api/projects/${slug}`, bearer(agent.secret))).status).toBe(200)
			expect((await send('GET', `/api/projects/${slug}/members`, bearer(agent.secret))).status).toBe(200)
			// 加成員要 project.admin：Agent token 永遠拿不到；帶專案管理的個人 token 可以（22 §2）。
			const refused = await send('POST', `/api/projects/${slug}/members`, bearer(agent.secret), { account: newcomer.username })
			expect(refused.status).toBe(403)
			expect(await refused.json()).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['project.admin'] })
			const added = await send('POST', `/api/projects/${slug}/members`, bearer(personal.secret), { account: newcomer.username })
			expect(added.status).toBe(201)
			expect((await send('GET', `/api/projects/${slug}/members/${admin.id}/tokens`, bearer(personal.secret))).status).toBe(200)
			const audit = await (await getProjectService()).projectAudit(slug, cliActor(), { limit: 5 })
			expect(audit.find(event => event.action === 'project.member_added')).toMatchObject({ actor: { accountId: admin.id, label: `token:${personal.token.id}` } })
			// 平台層級的路由一律只接受 session：token 只屬於一個專案。
			for (const path of ['/api/projects', '/api/platform/projects', '/api/platform/accounts'])
				expect((await send('GET', path, bearer(personal.secret))).status, path).toBe(403)
			// 別的專案、不存在的 slug：同樣的 401。
			const other = await (await getProjectService()).createProject({ name: 'Other', slug: `other-${kind}`, assignments: [{ accountId: admin.id, templates: ['project-admin'] }] }, cliActor())
			expect((await send('GET', `/api/projects/${other.project.slug}/members`, bearer(personal.secret))).status).toBe(401)
			expect((await send('GET', '/api/projects/no-such-project/members', bearer(personal.secret))).status).toBe(401)
		})

		it('keeps transitional roster management to the cookie session, both ways (P0-07)', async () => {
			// 名冊上是 Owner（members.manage）、在專案裡有專案管理的人：cookie session 可以管名冊。
			const owner = await provisionAccount(root, { nickname: `roster-${kind}`, preset: 'owner', accounts: await getAccountService() })
			const cookie = await signIn(origin, owner)
			const session = { cookie: `${cookie.name}=${cookie.value}`, origin }
			expect((await send('GET', '/api/access/members', session)).status).toBe(200)
			// 同一個人帶專案管理的個人 token：名冊管理、強制放掉租約、Access presets 一律拒絕（humanOnly 的過渡期 key）。
			const personal = await createToken({ id: owner.id, cookie: session.cookie }, { type: 'personal', permissions: ['project.admin'] })
			const roster = await send('GET', '/api/access/members', bearer(personal.secret))
			expect(roster.status).toBe(403)
			expect(await roster.json()).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['members.manage'] })
			expect((await send('DELETE', '/api/locks/view/x', bearer(personal.secret))).status).toBe(403)
			expect(await (await send('PUT', '/api/access-presets', bearer(personal.secret), { expectedRevision: null, presets: [] })).json()).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['presets.manage'] })
			// 反過來：名冊連結給 cookie session 的 key（views.write 這類）不會給同一個人的 token。
			const plain = await createToken({ id: owner.id, cookie: session.cookie }, { type: 'agent', permissions: [] })
			const call = await mcpCall(plain.secret, 'acquire_lock', { resources: [{ kind: 'view', key: 'x' }] })
			expect(call).toContain('auth.scope_denied')
		})

		it('requires Origin on state-changing cookie requests, but not on bearer requests', async () => {
			const ux = await member(['ux'])
			const created = await createToken(ux, { type: 'agent' })
			for (const [method, path, body] of [
				['POST', `/api/projects/${slug}/tokens`, { name: 'x', type: 'agent', expiresInDays: 1 }],
				['PATCH', `/api/projects/${slug}/tokens/${created.token.id}`, { name: 'x' }],
				['DELETE', `/api/projects/${slug}/tokens/${created.token.id}`, undefined],
				['PUT', '/api/access-presets', { expectedRevision: null, presets: [] }],
			] as const) {
				const response = await send(method, path, { cookie: ux.cookie }, body)
				expect(response.status, `${method} ${path}`).toBe(403)
				expect(await response.json()).toMatchObject({ code: 'request.origin_required' })
			}
			expect((await read({ cookie: ux.cookie })).status).toBe(200)
			const scripted = await send('PUT', '/api/access-presets', bearer(created.secret), { expectedRevision: null, presets: [] })
			expect(await scripted.json()).not.toMatchObject({ code: 'request.origin_required' })
			expect((await read(bearer(created.secret))).status).toBe(200)
		})

		it('takes only a bearer token on /mcp: a session cookie is refused there', async () => {
			const ux = await member(['ux'])
			const created = await createToken(ux, { type: 'agent' })
			const cookieOnly = await fetch(`${origin}/mcp`, { method: 'POST', headers: { ...mcpHeaders, cookie: ux.cookie, origin }, body: initialize })
			expect(cookieOnly.status).toBe(401)
			expect(cookieOnly.headers.get('www-authenticate')).toBe('Bearer realm="specdesk"')
			expect(await cookieOnly.json()).toMatchObject({ code: 'auth.required' })
			expect((await fetch(`${origin}/mcp`, { method: 'POST', headers: { ...mcpHeaders, ...bearer(created.secret) }, body: initialize })).status).toBe(200)
			await send('DELETE', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(ux))
			expect((await fetch(`${origin}/mcp`, { method: 'POST', headers: { ...mcpHeaders, ...bearer(created.secret) }, body: initialize })).status).toBe(401)
		})

		it('maps no finalize permission to the category-less transitional resolve and decide keys', () => {
			// 定案以分類為單位（22 §1.1）：一個分類的定案不能變成不分分類的 resolve 或 decide。
			const allFinalize = PROJECT_PERMISSION_KEYS.filter(key => key.endsWith('.finalize'))
			for (const key of ['reviews.resolve', 'reviews.promote', 'decisions.decide'] as const) {
				expect(transitionalKeysOf([...PROJECT_PERMISSION_KEYS])).not.toContain(key)
				expect(missingProjectKeys([key], allFinalize)).toHaveLength(1)
			}
		})

		it('never writes a token into the log text', () => {
			const token = `specdesk_tk_abcdefghij_${'a'.repeat(52)}`
			expect(redactCredentials(`created ${token} for CI; header Authorization: Bearer ${token}`)).toBe('created <redacted> for CI; header Authorization: Bearer <redacted>')
		})
	})

	describe('revocation ends leases and streams at once (P0-07)', () => {
		it('ends the edit lease and the open stream of a token revoked over HTTP, by a removed member and by a deactivated account', async () => {
			const runtime = await transitionalProject()
			for (const how of ['revoke', 'remove', 'deactivate'] as const) {
				const settings = await member(['project-settings'])
				const created = await createToken(settings, { type: 'agent' })
				expect(await mcpCall(created.secret, 'acquire_lock', { resources: [{ kind: 'workspace', key: 'workspace' }] })).toContain('acquired')
				expect(runtime.leases.list().some(lease => lease.holder.memberId === `token:${created.token.id}`), how).toBe(true)
				const stream = await openStream(bearer(created.secret))
				try {
					if (how === 'revoke') expect((await send('DELETE', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(settings))).status).toBe(200)
					else if (how === 'remove') await (await getProjectService()).removeMember(slug, settings.id, cliActor())
					else await (await getAccountService()).deactivate(settings.id, { kind: 'system' })
					// 不手動重新檢查：撤銷的事件馬上讓伺服器重新計算記住的 token。
					expect(await stream.waitEnded(), how).toBe(true)
					expect(runtime.leases.list().some(lease => lease.holder.memberId === `token:${created.token.id}`), how).toBe(false)
					// 記住的 token 也清掉，不會一直留在記憶體裡。
					expect((await runtime.access()).trackedTokenIds, how).not.toContain(created.token.id)
				}
				finally { stream.close() }
			}
		})
	})

	describe('archived projects (D197) and the write gate (P0-06 note)', () => {
		it('refuses issuing a token in an archived project, and still revokes', async () => {
			const admin = await member(['project-admin', 'ux'])
			const created = await createToken(admin, { type: 'agent', permissions: ['ui.write'] })
			await getServerRuntime().lifecycle.archive(slug, { kind: 'account', accountId: admin.id })
			try {
				const refused = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(admin), { name: 'late', type: 'agent', expiresInDays: 1 })
				expect(refused.status).toBe(409)
				expect(await refused.json()).toMatchObject({ code: 'project.archived' })
				expect(await (await send('PATCH', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(admin), { permissions: ['ui.write', 'dictionary.write'] })).json()).toMatchObject({ code: 'project.archived' })
				expect((await send('PATCH', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(admin), { name: 'renamed' })).status).toBe(200)
				expect((await read(bearer(created.secret))).status).toBe(200)
				expect((await send('DELETE', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(admin))).status).toBe(200)
				expect((await read(bearer(created.secret))).status).toBe(401)
			}
			finally {
				await getServerRuntime().lifecycle.unarchive(slug, { kind: 'account', accountId: admin.id })
			}
		})

		it('deletes an archived project that has tokens through the server runtime: the tokens go with it (29 §7)', async () => {
			const accounts = await getAccountService()
			const platformAdmin = await createPasswordAccount({ accounts, admin: true })
			const owner = await member(['ux'])
			const projects = await getProjectService()
			const doomed = await projects.createProject({ name: `Doomed ${kind}`, slug: `doomed-${kind}`, assignments: [{ accountId: owner.id, templates: ['project-admin', 'ux'] }] }, cliActor())
			const tokenIds: string[] = []
			for (const type of ['agent', 'personal'] as const) {
				const created = await send('POST', `/api/projects/${doomed.project.slug}/tokens`, withOrigin(owner), { name: type, type, expiresInDays: 5, ...(type === 'personal' ? { permissions: ['ui.write', 'project.admin'] } : {}) })
				expect(created.status).toBe(201)
				const body = await created.json() as Created
				tokenIds.push(body.token.id)
				if (type === 'personal') expect((await send('GET', `/api/projects/${doomed.project.slug}/members`, bearer(body.secret))).status).toBe(200)
			}
			const admin = { kind: 'account' as const, accountId: platformAdmin.id }
			await getServerRuntime().lifecycle.archive(doomed.project.id, admin)
			await getServerRuntime().lifecycle.delete(doomed.project.id, { confirmName: doomed.project.name }, admin)
			const database_ = await getPlatformDatabase()
			expect(await database_.db.selectFrom('project_tokens').select('id').where('id', 'in', tokenIds).execute()).toEqual([])
			expect(await database_.db.selectFrom('project_token_permissions').select('token_id').where('token_id', 'in', tokenIds).execute()).toEqual([])
			expect(await projects.findProject(doomed.project.id)).toBeUndefined()
		})

		it('re-checks the operation\'s project permission from the database just before writing', async () => {
			let permissions: readonly string[] | undefined = ['config.write']
			const guard = guardProjectWrite({ gate: createProjectWriteGate(), projects: getProjectService, projectId: slug, permissionsOf: async () => permissions })
			const write = () => guard('content.write', async () => 'written', { rosterKeys: ['settings.write'] })
			expect(await write()).toEqual({ ok: true, value: 'written' })
			permissions = ['api.write']
			expect(await write()).toMatchObject({ ok: false, refusal: { code: 'auth.scope_denied', requiredKeys: ['config.write'] } })
			permissions = undefined
			expect(await write()).toMatchObject({ ok: false, refusal: { code: 'auth.scope_denied' } })
			permissions = ['config.write']
			expect(await guard('content.write', async () => 'written', { rosterKeys: ['not.a-key' as never] })).toMatchObject({ ok: false })
		})

		it('refuses an MCP lease whose project permission is gone', async () => {
			const settings = await member(['project-settings'])
			const created = await createToken(settings, { type: 'agent' })
			expect(await mcpCall(created.secret, 'acquire_lock', { resources: [{ kind: 'workspace', key: 'workspace' }] })).toContain('acquired')
			await mcpCall(created.secret, 'release_lock', {})
			await (await getProjectService()).setMemberRoles(slug, settings.id, [], cliActor())
			expect(await mcpCall(created.secret, 'acquire_lock', { resources: [{ kind: 'workspace', key: 'workspace' }] })).toContain('auth.scope_denied')
		})
	})
})
