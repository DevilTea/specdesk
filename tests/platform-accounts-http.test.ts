import { realpath, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import providersRoute from '../server/api/auth/providers.get'
import signInRoute from '../server/api/auth/sign-in.post'
import setupLinkRoute from '../server/api/auth/setup-link.post'
import setPasswordRoute from '../server/api/auth/set-password.post'
import sessionGetRoute from '../server/api/session.get'
import sessionDeleteRoute from '../server/api/session.delete'
import workspaceRoute from '../server/api/projects/[slug]/workspace.get'
import accountsGetRoute from '../server/api/platform/accounts.get'
import accountsPostRoute from '../server/api/platform/accounts.post'
import accountPatchRoute from '../server/api/platform/accounts/[id].patch'
import accountSetupLinkRoute from '../server/api/platform/accounts/[id]/setup-link.post'
import auditRoute from '../server/api/platform/audit.get'
import settingsRoute from '../server/api/platform/settings.get'
import impactRoute from '../server/api/platform/accounts/[id]/deactivation-impact.get'
import { getTokenService, resetTokenService } from '../src/server/platform-tokens'
import { loadPlatformConfig, resolveSpecdeskHome, secretLiteralsForRedaction, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { closeServerRuntime, startServerRuntime } from '../src/server/runtime'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { projectDataLayout } from '../src/server/projects/layout'
import { createG0Project, type G0Project } from './support/g0'
import { provisionToken } from './support/access'
import { createPasswordAccount, provisionAccount, uniqueUsername } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { writeCurrentWorkspace } from './support/workspace-layout'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據：P0-05 的驗收「管理員建立帳號 → 使用者設定密碼 → 登入；停用後 session 失效；重新產生連結記進 audit
// log」，以及 29 §3（一次性設定連結、argon2id、登入頻率限制）、D186（cookie 是 HttpOnly、SameSite=Lax；
// 改變狀態的 cookie 請求檢查 Origin）、D187、D192。走真正的路由和兩道閘門，SQLite 和 PostgreSQL 各跑一次。

const PASSWORD = 'a long enough passphrase'

describe.each(TEST_DATABASE_KINDS)('platform accounts over HTTP on %s', (kind) => {
	let root: string
	let g0: G0Project
	let server: Server
	let origin: string
	let database: TestDatabaseTarget
	let admin: Awaited<ReturnType<typeof provisionAccount>>
	let adminCookie: string
	const previous = { origin: process.env.SPECDESK_SERVER_ORIGIN }
	const env = () => ({ ...process.env, SPECDESK_HOME: database.home, ...(kind === 'postgres' ? { SPECDESK_DATABASE_URL: process.env.SPECDESK_TEST_DATABASE_URL } : {}) })

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		await startPlatformDatabase(database.config)
		// P0-09：專案由 G0 建立（本機的 bare repo），Workspace 在資料目錄裡的 clone。
		g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }, {
			prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')),
		})
		root = await realpath(g0.workspaceRoot)
		startServerRuntime({ projects: getProjectService })
		const app = createApp()
		app.use(createLoopbackGuardHandler())
		app.use(createAccessGuardHandler())
		const router = createRouter()
		router.get('/api/auth/providers', providersRoute)
		router.post('/api/auth/sign-in', signInRoute)
		router.post('/api/auth/setup-link', setupLinkRoute)
		router.post('/api/auth/set-password', setPasswordRoute)
		router.get('/api/session', sessionGetRoute)
		router.delete('/api/session', sessionDeleteRoute)
		router.get('/api/projects/:slug/workspace', workspaceRoute)
		router.get('/api/platform/accounts', accountsGetRoute)
		router.post('/api/platform/accounts', accountsPostRoute)
		router.patch('/api/platform/accounts/:id', accountPatchRoute)
		router.post('/api/platform/accounts/:id/setup-link', accountSetupLinkRoute)
		router.get('/api/platform/audit', auditRoute)
		router.get('/api/platform/settings', settingsRoute)
		router.get('/api/platform/accounts/:id/deactivation-impact', impactRoute)
		app.use(router)
		server = createServer(toNodeListener(app))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		process.env.SPECDESK_SERVER_ORIGIN = origin
		// 第一位平台管理員（實際上由 CLI 建立），也是專案的專案管理。
		admin = await provisionAccount(root, { nickname: 'admin', admin: true, accounts: await getAccountService() })
		adminCookie = await signInCookie(admin.username, admin.password)
	})

	afterAll(async () => {
		await new Promise<void>(resolve => server.close(() => resolve()))
		await closeServerRuntime()
		await closePlatformDatabase()
		resetAccountService()
		resetProjectService()
		resetTokenService()
		setPlatformConfig(undefined)
		await database.dispose()
		for (const [name, value] of [['SPECDESK_SERVER_ORIGIN', previous.origin]] as const) {
			if (value === undefined) delete process.env[name]
			else process.env[name] = value
		}
		await rm(projectDataLayout(resolveSpecdeskHome(), g0.projectId).root, { recursive: true, force: true })
		await g0.remote.dispose()
	})

	function post(path: string, body: unknown, headers: Record<string, string> = {}) {
		return fetch(`${origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) })
	}

	async function signInCookie(identifier: string, password: string, headers: Record<string, string> = {}): Promise<string> {
		const response = await post('/api/auth/sign-in', { identifier, password }, headers)
		expect(response.status, await response.clone().text()).toBe(200)
		return response.headers.get('set-cookie')!.split(';', 1)[0]!
	}

	const asAdmin = () => ({ cookie: adminCookie })

	async function createAccount(body: Record<string, unknown>) {
		const response = await post('/api/platform/accounts', body, asAdmin())
		expect(response.status, await response.clone().text()).toBe(201)
		const created = await response.json() as { account: { id: string; username: string }; setupLink: { url: string; expiresAt: string } }
		return { ...created, token: created.setupLink.url.split('#')[1]! }
	}

	it('runs the acceptance: an administrator creates an account, its owner sets a password through the link and signs in', async () => {
		const logged: string[] = []
		const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(method => vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) }))
		try {
			expect(await (await fetch(`${origin}/api/auth/providers`)).json()).toEqual({ providers: [{ id: 'local', kind: 'credentials' }], passwordMinLength: 12 })
			const username = uniqueUsername('mei')
			const created = await createAccount({ username, displayName: '林小美' })
			expect(created.setupLink.url).toMatch(new RegExp(`^${origin}/setup-password#specdesk_setup_[a-z2-7]{52}$`, 'u'))
			// The owner opens the link: the page learns whose account it is.
			const inspected = await post('/api/auth/setup-link', { token: created.token })
			expect(await inspected.json()).toEqual({ username, displayName: '林小美', expiresAt: created.setupLink.expiresAt, passwordMinLength: 12 })
			const set = await post('/api/auth/set-password', { token: created.token, password: PASSWORD })
			expect(await set.json()).toEqual({ status: 'password_set', username })
			const login = await post('/api/auth/sign-in', { identifier: username, password: PASSWORD })
			expect(login.status).toBe(200)
			expect(await login.json()).toMatchObject({ account: { username, displayName: '林小美', admin: false } })
			const setCookie = login.headers.get('set-cookie')!
			expect(setCookie).toMatch(/^specdesk_session=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/u)
			const cookie = setCookie.split(';', 1)[0]!
			expect(await (await fetch(`${origin}/api/session`, { headers: { cookie } })).json()).toMatchObject({ account: { username }, credential: 'session' })
			// The account is not a member of the Workspace yet, so it reads nothing there.
			// 還不是專案成員：看不到專案（不是成員的人一律 404）。
			expect((await fetch(`${origin}/api/projects/${g0.slug}/workspace`, { headers: { cookie } })).status).toBe(404)
			expect((await fetch(`${origin}/api/projects/${g0.slug}/workspace`, { headers: asAdmin() })).status).toBe(200)
			// The link worked once.
			expect((await post('/api/auth/set-password', { token: created.token, password: PASSWORD })).status).toBe(410)
			for (const line of logged) for (const secret of [PASSWORD, created.token, cookie.split('=')[1]!]) expect(line).not.toContain(secret)
		}
		finally {
			for (const spy of spies) spy.mockRestore()
		}
	})

	it('serves platform administration only to an active platform administrator on a cookie session', async () => {
		const plain = await createPasswordAccount({ accounts: await getAccountService() })
		const plainCookie = await signInCookie(plain.username, plain.password)
		const refused = await post('/api/platform/accounts', { username: uniqueUsername('x') }, { cookie: plainCookie })
		expect(refused.status).toBe(403)
		expect(await refused.json()).toMatchObject({ code: 'platform.admin_required' })
		expect((await fetch(`${origin}/api/platform/accounts`, { headers: { cookie: plainCookie } })).status).toBe(403)
		const token = await provisionToken(root, { nickname: 'admin' })
		// 平台管理的路由都是平台層級（`/api/platform/*`）：token 只屬於一個專案，存取守衛一律回 403（P0-16 起和 `/api/platform/projects` 一致）。
		const viaToken = await fetch(`${origin}/api/platform/accounts`, { headers: { authorization: `Bearer ${token}` } })
		expect(viaToken.status).toBe(403)
		expect(await viaToken.json()).toMatchObject({ code: 'auth.scope_denied' })
		expect((await fetch(`${origin}/api/platform/accounts`)).status).toBe(401)
		// Granting the flag takes effect on the next request, with no new sign-in.
		const granted = await fetch(`${origin}/api/platform/accounts/${plain.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', origin, ...asAdmin() }, body: JSON.stringify({ admin: true }) })
		expect(await granted.json()).toMatchObject({ account: { admin: true } })
		expect((await fetch(`${origin}/api/platform/accounts`, { headers: { cookie: plainCookie } })).status).toBe(200)
		// Administration needs Origin on its state-changing requests like any cookie request.
		expect(await (await fetch(`${origin}/api/platform/accounts`, { method: 'POST', headers: { 'content-type': 'application/json', ...asAdmin() }, body: JSON.stringify({ username: uniqueUsername('y') }) })).json()).toMatchObject({ code: 'request.origin_required' })
	})

	// P0-18：唯讀的平台設定頁（29 §4）。只給啟用中的平台管理員；機密只說有沒有設定，任何機密字串都不出現在回應裡。
	it('shows the effective platform settings to a platform administrator only, without any secret value', async () => {
		// 這個測試自己的設定：PostgreSQL 時資料庫網址帶密碼，SQLite 和 PostgreSQL 都有 SPECDESK_SECRET_KEY。
		const config = loadPlatformConfig(env())
		setPlatformConfig(config)
		try {
			const response = await fetch(`${origin}/api/platform/settings`, { headers: asAdmin() })
			expect(response.status, await response.clone().text()).toBe(200)
			const text = await response.text()
			const secrets = secretLiteralsForRedaction(config)
			expect(secrets.length).toBeGreaterThan(0)
			for (const secret of secrets) expect(text).not.toContain(secret)
			const { settings } = JSON.parse(text) as { settings: { name: string; category: string; source: string; secret: boolean; value: string }[] }
			expect(settings.find(entry => entry.name === 'SPECDESK_SECRET_KEY')).toMatchObject({ category: 'secrets', secret: true, value: 'set' })
			expect(settings.find(entry => entry.name === 'SPECDESK_TOKEN_MAX_LIFETIME_DAYS')).toMatchObject({ category: 'policy', secret: false })
			if (kind === 'postgres') {
				const url = settings.find(entry => entry.name === 'SPECDESK_DATABASE_URL')!
				expect(url.value).toMatch(/^postgres(?:ql)?:\/\//u)
				expect(url.value).not.toContain(new URL(process.env.SPECDESK_TEST_DATABASE_URL!).password)
			}

			const plain = await createPasswordAccount({ accounts: await getAccountService() })
			const refused = await fetch(`${origin}/api/platform/settings`, { headers: { cookie: await signInCookie(plain.username, plain.password) } })
			expect(refused.status).toBe(403)
			expect(await refused.json()).toMatchObject({ code: 'platform.admin_required' })
			const viaToken = await fetch(`${origin}/api/platform/settings`, { headers: { authorization: `Bearer ${await provisionToken(root, { nickname: 'admin' })}` } })
			expect(viaToken.status).toBe(403)
			expect(await viaToken.json()).toMatchObject({ code: 'auth.scope_denied' })
			expect((await fetch(`${origin}/api/platform/settings`)).status).toBe(401)
		}
		finally {
			setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		}
	})

	// 22 §1.2 的子項目〔推得：D85、D123〕：停用帳號之前 Workbench 列出他在各專案受影響的 token；D187：會變成沒有人管理的專案。
	it('lists what deactivating an account affects, to a platform administrator only, without token strings', async () => {
		const user = await createPasswordAccount({ accounts: await getAccountService() })
		const projects = await getProjectService()
		const slug = `impact-${user.id.slice(-8)}`
		const created = await projects.createProject({ name: 'Impact', slug, assignments: [{ accountId: user.id, templates: ['project-admin', 'ux'] }] }, { kind: 'cli', label: 'test' })
		const token = await (await getTokenService()).create(created.project.id, { name: 'laptop agent', type: 'agent', expiresAt: Date.now() + 86_400_000 }, { kind: 'account', accountId: user.id })
		// 另一個專案：他是成員但不是唯一的專案管理，不列出。
		await projects.addMember(g0.projectId, { accountId: user.id, roleIds: [] }, { kind: 'cli', label: 'test' })
		const url = `${origin}/api/platform/accounts/${user.id}/deactivation-impact`
		const response = await fetch(url, { headers: asAdmin() })
		expect(response.status, await response.clone().text()).toBe(200)
		const text = await response.text()
		expect(text).not.toContain(token.secret)
		expect(JSON.parse(text)).toEqual({
			account: { id: user.id, username: user.username, active: true },
			tokens: [{ id: token.token.id, name: 'laptop agent', type: 'agent', expiresAt: token.token.expiresAt, project: { id: created.project.id, slug, name: 'Impact' } }],
			unmanagedProjects: [{ id: created.project.id, slug, name: 'Impact' }],
		})
		const plain = await createPasswordAccount({ accounts: await getAccountService() })
		const refused = await fetch(url, { headers: { cookie: await signInCookie(plain.username, plain.password) } })
		expect(refused.status).toBe(403)
		expect(await refused.json()).toMatchObject({ code: 'platform.admin_required' })
		const viaToken = await fetch(url, { headers: { authorization: `Bearer ${token.secret}` } })
		expect(viaToken.status).toBe(403)
		expect((await fetch(url)).status).toBe(401)
		expect((await fetch(`${origin}/api/platform/accounts/no-such-account/deactivation-impact`, { headers: asAdmin() })).status).toBe(404)
		// 停用之後 token 已經撤銷、成員關係失效：沒有可以列的了。
		await fetch(`${origin}/api/platform/accounts/${user.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', origin, ...asAdmin() }, body: JSON.stringify({ active: false }) })
		expect(await (await fetch(url, { headers: asAdmin() })).json()).toMatchObject({ account: { active: false }, tokens: [], unmanagedProjects: [] })
	})

	it('ends the sessions of a deactivated account at once, and restoring it brings none back', async () => {
		const user = await createPasswordAccount({ accounts: await getAccountService() })
		const cookie = await signInCookie(user.username, user.password)
		expect((await fetch(`${origin}/api/session`, { headers: { cookie } })).status).toBe(200)
		const deactivated = await fetch(`${origin}/api/platform/accounts/${user.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', origin, ...asAdmin() }, body: JSON.stringify({ active: false }) })
		expect(await deactivated.json()).toMatchObject({ account: { active: false } })
		const ended = await fetch(`${origin}/api/session`, { headers: { cookie } })
		expect(ended.status).toBe(401)
		expect(ended.headers.get('set-cookie')).toMatch(/^specdesk_session=; Path=\/; HttpOnly; SameSite=Lax; Max-Age=0$/u)
		expect((await post('/api/auth/sign-in', { identifier: user.username, password: user.password })).status).toBe(401)
		await fetch(`${origin}/api/platform/accounts/${user.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', origin, ...asAdmin() }, body: JSON.stringify({ active: true }) })
		expect((await fetch(`${origin}/api/session`, { headers: { cookie } })).status).toBe(401)
		expect((await post('/api/auth/sign-in', { identifier: user.username, password: user.password })).status).toBe(200)
	})

	it('a regenerated link ends the old link and the sessions, and the audit log names who did it', async () => {
		const user = await createPasswordAccount({ accounts: await getAccountService() })
		const cookie = await signInCookie(user.username, user.password)
		const first = await post(`/api/platform/accounts/${user.id}/setup-link`, {}, asAdmin())
		expect(first.status).toBe(201)
		const firstToken = ((await first.json()) as { setupLink: { url: string }; revokedSessions: number }).setupLink.url.split('#')[1]!
		expect((await fetch(`${origin}/api/session`, { headers: { cookie } })).status).toBe(401)
		const second = await (await post(`/api/platform/accounts/${user.id}/setup-link`, {}, asAdmin())).json() as { setupLink: { url: string } }
		const old = await post('/api/auth/setup-link', { token: firstToken })
		expect(old.status).toBe(404)
		expect(await old.json()).toMatchObject({ code: 'account.setup_link_invalid' })
		expect((await post('/api/auth/set-password', { token: second.setupLink.url.split('#')[1], password: PASSWORD })).status).toBe(200)
		const audit = await (await fetch(`${origin}/api/platform/audit`, { headers: asAdmin() })).json() as { events: { action: string; actor: { kind: string; accountId: string | null }; target: { id: string } | null; details: Record<string, unknown> }[] }
		const regenerated = audit.events.filter(event => event.action === 'account.setup_link_regenerated' && event.target?.id === user.id)
		expect(regenerated).toHaveLength(2)
		expect(regenerated[1]).toMatchObject({ actor: { kind: 'account', accountId: admin.id }, details: { revokedSessions: 1, passwordCleared: true } })
		expect(JSON.stringify(audit)).not.toContain(firstToken)
	})

	it('keeps the setup link when the password is too short, and answers expired and unknown links distinctly', async () => {
		const created = await createAccount({ username: uniqueUsername('short'), setupLinkHours: 1 })
		const short = await post('/api/auth/set-password', { token: created.token, password: 'too short' })
		expect(short.status).toBe(400)
		expect(await short.json()).toMatchObject({ code: 'account.password_too_short' })
		expect((await post('/api/auth/setup-link', { token: created.token })).status).toBe(200)
		expect((await post('/api/auth/setup-link', { token: 'nonsense' })).status).toBe(404)
	})

	it('answers repeated failed sign-ins with 429 and Retry-After, keyed by the connecting address unless the proxy is trusted', { timeout: HEAVY_TEST_TIMEOUT_MS }, async () => {
		// The limiter keeps its counts in memory: start from a fresh one, as after a restart.
		resetAccountService()
		const target = await createPasswordAccount({ accounts: await getAccountService() })
		// Ten different accounts guessed from one address behind a proxy that is not trusted: X-Forwarded-For is ignored.
		for (let attempt = 0; attempt < 10; attempt += 1)
			expect((await post('/api/auth/sign-in', { identifier: uniqueUsername('guess'), password: 'wrong' }, { 'x-forwarded-for': `203.0.113.${attempt}` })).status).toBe(401)
		const limited = await post('/api/auth/sign-in', { identifier: target.username, password: target.password }, { 'x-forwarded-for': '198.51.100.200' })
		expect(limited.status).toBe(429)
		expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
		expect(await limited.json()).toMatchObject({ code: 'auth.rate_limited' })

		// With SPECDESK_TRUST_PROXY=true the rightmost X-Forwarded-For address is the client, so another client is not limited.
		setPlatformConfig(loadPlatformConfig({ ...env(), SPECDESK_TRUST_PROXY: 'true' }))
		try {
			expect((await post('/api/auth/sign-in', { identifier: target.username, password: target.password }, { 'x-forwarded-for': 'spoofed, 198.51.100.200' })).status).toBe(200)
			for (let attempt = 0; attempt < 10; attempt += 1)
				await post('/api/auth/sign-in', { identifier: uniqueUsername('guess'), password: 'wrong' }, { 'x-forwarded-for': '198.51.100.7' })
			expect((await post('/api/auth/sign-in', { identifier: target.username, password: target.password }, { 'x-forwarded-for': '198.51.100.7' })).status).toBe(429)
			expect((await post('/api/auth/sign-in', { identifier: target.username, password: target.password }, { 'x-forwarded-for': '198.51.100.8' })).status).toBe(200)
		}
		finally {
			setPlatformConfig(loadPlatformConfig(env()))
		}
	})
})
