import { realpath, rm } from 'node:fs/promises'
import { createServer, request as httpRequest, type IncomingHttpHeaders, type OutgoingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import projectMcpRoute from '../server/routes/projects/[slug]/mcp'
import workspaceRoute from '../server/api/projects/[slug]/workspace.get'
import openChangeSetRoute from '../server/api/projects/[slug]/change-sets.post'
import healthRoute from '../server/api/health.get'
import signInRoute from '../server/api/auth/sign-in.post'
import sessionGetRoute from '../server/api/session.get'
import sessionDeleteRoute from '../server/api/session.delete'
import platformAccountsPostRoute from '../server/api/platform/accounts.post'
import { createAccessGuardHandler } from '../src/server/access/http'
import { generateCredential } from '../src/server/access/credentials'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { LOOPBACK_ONLY_NETWORK, resolveNetworkConfig, setServerNetwork, type NetworkConfig } from '../src/server/network-access'
import { closeServerRuntime, startServerRuntime } from '../src/server/runtime'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { projectDataLayout } from '../src/server/projects/layout'
import { createG0Project, type G0Project } from './support/g0'
import { getPlatformConfig, loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { AccountService } from '../src/platform/accounts/service'
import { ProjectService } from '../src/platform/projects/service'
import { TokenService } from '../src/platform/projects/tokens'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { closePlatformDatabase, getPlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { provisionToken, provisionTokenDetails } from './support/access'
import { addWorkspaceProjectMember, createPasswordAccount, provisionAccount, type TestAccount } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據：29 §3、D186（各介面接受的憑證：Workbench 用 session cookie，API 接受 Bearer token 或 cookie 加上 Origin 檢查，
// MCP 只接受 Bearer token）、D195（session 和登出）、29 §2（停用帳號時 token 一起失效，恢復也不會回來）。P0-18 起每個路由都
// 依專案區分或在平台層級，探測用的讀取路由是 `GET /api/projects/:slug/workspace`，改變狀態的路由是
// `POST /api/projects/:slug/change-sets`（body 不合法時回 400，不留下任何東西）。

let root: string
let g0: G0Project
let server: Server
let origin: string
let agentToken: string
let agentTokenId: string
let ownerCookie: string
let owner: TestAccount
let database: TestDatabaseTarget
let workspacePath: string
let changeSetsPath: string
const previous = { origin: process.env.SPECDESK_SERVER_ORIGIN }

beforeAll(async () => {
	// /api/health 在平台資料庫開啟並完成 migration 之後才回 200（P0-04），和實際的伺服器一樣先啟動資料庫。
	// 平台帳號（P0-05）用平台設定的 session 子金鑰和政策。
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	// P0-09：專案由 G0 建立，Workspace 在資料目錄裡的 clone。
	g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }, {
		prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')),
	})
	root = await realpath(g0.workspaceRoot)
	workspacePath = `/api/projects/${g0.slug}/workspace`
	changeSetsPath = `/api/projects/${g0.slug}/change-sets`
	startServerRuntime({ projects: getProjectService })

	server = createServer(toNodeListener(buildApp()))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	process.env.SPECDESK_SERVER_ORIGIN = origin

	owner = await provisionAccount(root, { nickname: 'owner', admin: true, accounts: await getAccountService() })
	const agentIssued = await provisionTokenDetails(root, { nickname: 'claude', kind: 'agent' })
	agentToken = agentIssued.token
	agentTokenId = agentIssued.tokenId
})

/** The real routes behind the request gate and the access guard, with the given bind and origin configuration. */
function buildApp(network?: () => NetworkConfig) {
	const app = createApp()
	app.use(createLoopbackGuardHandler(network ? { network } : {}))
	app.use(createAccessGuardHandler())
	const router = createRouter()
	router.use('/projects/:slug/mcp', projectMcpRoute)
	router.get('/api/health', healthRoute)
	router.get('/api/projects/:slug/workspace', workspaceRoute)
	router.post('/api/projects/:slug/change-sets', openChangeSetRoute)
	router.post('/api/auth/sign-in', signInRoute)
	router.get('/api/session', sessionGetRoute)
	router.delete('/api/session', sessionDeleteRoute)
	router.post('/api/platform/accounts', platformAccountsPostRoute)
	router.get('/login', () => '<!doctype html><title>Sign in</title>')
	app.use(router)
	return app
}

afterAll(async () => {
	await new Promise<void>(resolve => server.close(() => resolve()))
	await closeServerRuntime()
	await closePlatformDatabase()
	resetAccountService()
	resetTokenService()
	resetTokenFailureLimiter()
	resetProjectService()
	setPlatformConfig(undefined)
	await database.dispose()
	for (const [name, value] of [['SPECDESK_SERVER_ORIGIN', previous.origin]] as const) {
		if (value === undefined) delete process.env[name]
		else process.env[name] = value
	}
	await rm(projectDataLayout(database.home, g0.projectId).root, { recursive: true, force: true })
	await g0.remote.dispose()
})

const json = (body: unknown, headers: Record<string, string> = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
/** The Owner's cookie session; state-changing cookie requests carry the browser's `Origin` (D186). */
const ownerHeaders = (): Record<string, string> => ({ cookie: ownerCookie, origin })

describe('platform account sign-in and the Workbench session (P0-05, P0-18)', () => {
	it('signs the Owner in with a password and answers the session with the account alone', async () => {
		const login = await fetch(`${origin}/api/auth/sign-in`, json({ identifier: owner.username, password: owner.password }, { origin }))
		expect(login.status).toBe(200)
		const cookie = login.headers.get('set-cookie')!
		expect(cookie).toMatch(/^specdesk_session=[0-9a-f-]{36}\.\d+\./u)
		expect(cookie).toContain('HttpOnly')
		expect(cookie).toContain('SameSite=Lax')
		expect(cookie).toContain('Path=/')
		expect(cookie).not.toContain('Secure')
		ownerCookie = cookie.split(';', 1)[0]!

		const me = await fetch(`${origin}/api/session`, { headers: { cookie: ownerCookie } })
		expect(me.status).toBe(200)
		// P0-18：session 屬於平台，不帶任何專案、名冊成員或名冊 key；專案的權限由 GET /api/projects/:slug 回傳。
		expect(await me.json()).toEqual({ account: { id: owner.id, username: owner.username, displayName: owner.username, admin: true }, credential: 'session', capabilities: { createProjects: true } })
	})

	it('tells an account that is no administrator that it cannot create projects under the default policy (D192)', async () => {
		const stranger = await createPasswordAccount({ accounts: await getAccountService() })
		const login = await fetch(`${origin}/api/auth/sign-in`, json({ identifier: stranger.username, password: stranger.password }, { origin }))
		const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!
		expect(await (await fetch(`${origin}/api/session`, { headers: { cookie } })).json()).toMatchObject({ account: { username: stranger.username, admin: false }, capabilities: { createProjects: false } })
	})

	it('refuses a state-changing cookie request without Origin, and one with another Origin at the gate', async () => {
		const missing = await fetch(`${origin}${changeSetsPath}`, json({}, { cookie: ownerCookie }))
		expect(missing.status).toBe(403)
		expect(await missing.json()).toMatchObject({ code: 'request.origin_required' })
		const foreign = await fetch(`${origin}${changeSetsPath}`, json({}, { cookie: ownerCookie, origin: 'http://evil.test' }))
		expect(foreign.status).toBe(403)
		expect(await foreign.json()).toMatchObject({ code: 'request.origin_rejected' })
		// A bearer token from a script needs no Origin: the route itself answers (here, the body is not valid).
		const scripted = await fetch(`${origin}${changeSetsPath}`, json({}, bearer(agentToken)))
		expect(scripted.status).toBe(400)
		// Signing out changes state too.
		const signOut = await fetch(`${origin}/api/session`, { method: 'DELETE', headers: { cookie: ownerCookie } })
		expect(signOut.status).toBe(403)
		expect(await signOut.json()).toMatchObject({ code: 'request.origin_required' })
	})

	it('gives a signed-in account that is not a project member nothing of the project, until it is added (P0-06)', async () => {
		const stranger = await createPasswordAccount({ accounts: await getAccountService() })
		const login = await fetch(`${origin}/api/auth/sign-in`, json({ identifier: stranger.username, password: stranger.password }, { origin }))
		const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!
		// 不是成員的人分辨不出專案存不存在（22 §4：專案內容只有成員能讀）。
		const refused = await fetch(`${origin}${workspacePath}`, { headers: { cookie } })
		expect(refused.status).toBe(404)
		await addWorkspaceProjectMember(root, stranger.id, { accounts: await getAccountService() })
		expect((await fetch(`${origin}${workspacePath}`, { headers: { cookie } })).status).toBe(200)
	})

	it('refuses a project token on the Workbench session: it belongs to a person signed in to the Workbench', async () => {
		const refused = await fetch(`${origin}/api/session`, { headers: bearer(agentToken) })
		expect(refused.status).toBe(403)
		expect(await refused.json()).toMatchObject({ code: 'auth.scope_denied' })
		expect((await fetch(`${origin}/api/session`, { method: 'DELETE', headers: bearer(agentToken) })).status).toBe(403)
	})

	it('answers a route that does not exist only after authentication, so it reveals nothing (P0-18)', async () => {
		for (const path of ['/api/events', '/api/locks', '/api/access/members', '/api/access-presets', '/api/resources/workspace/workspace', '/api/nothing-here']) {
			const anonymous = await fetch(`${origin}${path}`)
			expect(anonymous.status, path).toBe(401)
			expect(await anonymous.json()).toMatchObject({ code: 'auth.required' })
			expect((await fetch(`${origin}${path}`, { headers: { cookie: ownerCookie } })).status, path).toBe(404)
		}
	})
})

describe('configured origins (Feature 01a12500-a0a0-74c0-b83b-3dbb628689e4)', () => {
	const LAN = 'http://specdesk-lan.test:8080'
	const PROXIED = 'https://specdesk.corp.example'
	let proxyServer: Server
	let proxyPort: number

	beforeAll(async () => {
		const resolved = resolveNetworkConfig({ host: '0.0.0.0', origins: [LAN, PROXIED], port: 3000 })
		if (!resolved.ok) throw new Error(resolved.message)
		setServerNetwork(resolved.value)
		proxyServer = createServer(toNodeListener(buildApp(() => resolved.value)))
		await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', resolve))
		proxyPort = (proxyServer.address() as AddressInfo).port
	})

	afterAll(async () => {
		await new Promise<void>(resolve => proxyServer.close(() => resolve()))
		setServerNetwork(LOOPBACK_ONLY_NETWORK)
	})

	/** A request as a same-host reverse proxy forwards it: the client's `Host`, from a loopback peer. */
	function send(host: string, method: string, path: string, headers: OutgoingHttpHeaders = {}, body?: unknown) {
		const payload = body === undefined ? undefined : JSON.stringify(body)
		return new Promise<{ status: number; headers: IncomingHttpHeaders; json: () => Record<string, unknown> }>((resolve, reject) => {
			const req = httpRequest({ host: '127.0.0.1', port: proxyPort, method, path, headers: { host, ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers } }, (res) => {
				let text = ''
				res.setEncoding('utf8').on('data', chunk => text += chunk).on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, json: () => JSON.parse(text) as Record<string, unknown> }))
			})
			req.once('error', reject)
			req.end(payload)
		})
	}

	const ORIGIN_OF: Readonly<Record<string, string>> = { 'specdesk.corp.example': PROXIED, 'specdesk-lan.test:8080': LAN }

	/** The Owner signs in with the password on the origin `host` names, as a browser there would (with its `Origin`). */
	async function signIn(host: string, headers: OutgoingHttpHeaders = {}) {
		const response = await send(host, 'POST', '/api/auth/sign-in', { origin: ORIGIN_OF[host]!, ...headers }, { identifier: owner.username, password: owner.password })
		expect(response.status).toBe(200)
		const setCookie = String(response.headers['set-cookie'])
		return { setCookie, cookie: setCookie.split(';', 1)[0]! }
	}

	it('sets Secure on the session cookie only for an https origin, whatever X-Forwarded-Proto says', async () => {
		const secure = await signIn('specdesk.corp.example', { 'x-forwarded-proto': 'http' })
		expect(secure.setCookie).toMatch(/; Secure$/u)
		expect(secure.setCookie).toContain('SameSite=Lax')
		const plain = await signIn('specdesk-lan.test:8080', { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'specdesk.corp.example' })
		expect(plain.setCookie).not.toContain('Secure')
		// Sign-out clears the cookie with the same attribute.
		const out = await send('specdesk.corp.example', 'DELETE', '/api/session', { cookie: secure.cookie, origin: PROXIED })
		expect(out.status).toBe(200)
		expect(String(out.headers['set-cookie'])).toMatch(/Max-Age=0; Secure$/u)
	})

	it('refuses platform administration on an http origin with platform.admin_origin_rejected, because its answers carry setup links', async () => {
		const { cookie } = await signIn('specdesk-lan.test:8080')
		// The Owner is a platform administrator signed in on that origin, yet platform administration is not served there.
		const account = await send('specdesk-lan.test:8080', 'POST', '/api/platform/accounts', { cookie, origin: LAN }, { username: 'lan-made' })
		expect(account.status).toBe(403)
		expect(account.json()).toMatchObject({ code: 'platform.admin_origin_rejected' })
		// Everything else works there like on loopback (Rule 01a12500-af31-7c3e-b619-78c128f18a1d).
		expect((await send('specdesk-lan.test:8080', 'GET', '/api/session', { cookie })).status).toBe(200)
		expect((await send('specdesk-lan.test:8080', 'GET', workspacePath, { cookie })).status).toBe(200)
		expect((await send('specdesk-lan.test:8080', 'GET', workspacePath, bearer(agentToken))).status).toBe(200)
	})

	it('serves platform administration on an https origin and names the matched origin in setup links', async () => {
		const { cookie } = await signIn('specdesk.corp.example')
		const created = await send('specdesk.corp.example', 'POST', '/api/platform/accounts', { cookie, origin: PROXIED, 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'http' }, { username: `proxied-${Date.now()}` })
		expect(created.status).toBe(201)
		expect((created.json().setupLink as { url: string }).url).toMatch(/^https:\/\/specdesk\.corp\.example\/setup-password#specdesk_setup_[a-z2-7]{52}$/u)
		// The link's origin is the server's choice, never the client's.
		const chosen = await send('specdesk.corp.example', 'POST', '/api/platform/accounts', { cookie, origin: PROXIED }, { username: 'chosen-origin', origin: 'https://attacker.test' })
		expect(chosen.status).toBe(400)
	})

	it('binds a session to its origin: a cookie replayed on another origin authenticates nothing', async () => {
		const lan = await signIn('specdesk-lan.test:8080')
		const replayed = await send('specdesk.corp.example', 'GET', workspacePath, { cookie: lan.cookie })
		expect(replayed.status).toBe(401)
		expect(replayed.json()).toMatchObject({ code: 'auth.invalid_credential' })
		// The cookie stays valid on its own origin.
		expect((await send('specdesk-lan.test:8080', 'GET', '/api/session', { cookie: lan.cookie })).status).toBe(200)
		// A loopback session does not reach a configured origin either.
		expect((await send('specdesk.corp.example', 'GET', '/api/session', { cookie: ownerCookie })).status).toBe(401)
	})

	it('checks Origin against the matched origin, scheme included, on /api and on the project MCP endpoint', async () => {
		const mismatched = await send('specdesk.corp.example', 'POST', changeSetsPath, { ...bearer(agentToken), origin: 'http://specdesk.corp.example' }, {})
		expect(mismatched.status).toBe(403)
		expect(mismatched.json()).toMatchObject({ code: 'request.origin_rejected' })
		expect((await send('specdesk-lan.test:8080', 'POST', changeSetsPath, { ...bearer(agentToken), origin: PROXIED }, {})).json()).toMatchObject({ code: 'request.origin_rejected' })
		const mcpHeaders = { accept: 'application/json, text/event-stream', 'user-agent': 'lan-agent/1.0' }
		const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }
		const mcpPath = `/projects/${g0.slug}/mcp`
		expect((await send('specdesk-lan.test:8080', 'POST', mcpPath, mcpHeaders, initialize)).status).toBe(401)
		expect((await send('specdesk-lan.test:8080', 'POST', mcpPath, { ...mcpHeaders, origin: PROXIED }, initialize)).status).toBe(403)
		expect((await send('specdesk-lan.test:8080', 'POST', mcpPath, { ...mcpHeaders, ...bearer(agentToken), origin: LAN }, initialize)).status).toBe(200)
	})

	it('refuses a foreign Host and a configured host name on another port', async () => {
		expect((await send('rebind.attacker.test', 'GET', '/api/health')).status).toBe(421)
		expect((await send('specdesk-lan.test', 'GET', '/api/health')).status).toBe(421)
		expect((await send('specdesk.corp.example:8443', 'GET', '/api/health')).status).toBe(421)
		expect((await send('specdesk.corp.example:443', 'GET', '/api/health')).status).toBe(200)
	})
})

describe('authentication on every surface', () => {
	it('keeps health, the SPA and /login public, answers /.well-known with a JSON 404 and requires a principal elsewhere', async () => {
		expect((await fetch(`${origin}/api/health`)).status).toBe(200)
		expect((await fetch(`${origin}/login`)).status).toBe(200)
		const wellKnown = await fetch(`${origin}/.well-known/oauth-protected-resource`)
		expect(wellKnown.status).toBe(404)
		expect(wellKnown.headers.get('content-type')).toContain('application/json')
		const missing = await fetch(`${origin}${workspacePath}`)
		expect(missing.status).toBe(401)
		expect(await missing.json()).toMatchObject({ status: 'rejected', code: 'auth.required' })
		const bad = await fetch(`${origin}${workspacePath}`, { headers: bearer('nonsense') })
		expect(await bad.json()).toMatchObject({ code: 'auth.invalid_credential' })
		const scripted = await fetch(`${origin}${workspacePath}`, { headers: bearer(agentToken) })
		expect(scripted.status).toBe(200)
	})

	it('answers the project MCP endpoint without a valid token with 401, WWW-Authenticate and the fix, and ignores cookies there', async () => {
		const mcpUrl = `${origin}/projects/${g0.slug}/mcp`
		const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
		const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': 'unconfigured-agent/1.0' }
		const none = await fetch(mcpUrl, { method: 'POST', headers, body: initialize })
		expect(none.status).toBe(401)
		expect(none.headers.get('www-authenticate')).toBe('Bearer realm="specdesk"')
		const body = await none.json() as { code: string; message: string }
		expect(body.code).toBe('auth.required')
		expect(body.message).toContain('create one in the Workbench')
		expect(body.message).toContain('Authorization: Bearer <token>')
		const cookieOnly = await fetch(mcpUrl, { method: 'POST', headers: { ...headers, cookie: ownerCookie }, body: initialize })
		expect(cookieOnly.status).toBe(401)
		// 舊的名冊 token（P0-07 之前）一律拒絕：bearer token 只能是專案的 token。
		const roster = await fetch(mcpUrl, { method: 'POST', headers: { ...headers, ...bearer(generateCredential('token', 'zzzz').value) }, body: initialize })
		expect(roster.status).toBe(401)
		expect(await roster.json()).toMatchObject({ code: 'auth.invalid_credential' })

		const client = new Client({ name: 'specdesk-access-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
		try {
			await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: bearer(agentToken) } }))
			expect(client.getInstructions()).toContain(`specdesk project ${g0.slug}, authenticated as claude's Agent (test claude).`)
			const identity = await client.callTool({ name: 'get_identity', arguments: {} })
			expect(identity.structuredContent).toMatchObject({ project: { slug: g0.slug }, token: { id: agentTokenId, type: 'agent' } })
		}
		finally { await client.close() }
	})
})

describe('project tokens of a deactivated account (29 §2: they do not come back after a restore, P0-07)', () => {
	const read = (token: string) => fetch(`${origin}${workspacePath}`, { headers: bearer(token) })

	it('refuses them once this server deactivates the account, and a restore brings none back', async () => {
		const accounts = await getAccountService()
		const issued = await provisionTokenDetails(root, { nickname: 'restored-human', permissions: [] })
		expect((await read(issued.token)).status).toBe(200)
		await accounts.deactivate(issued.accountId, { kind: 'system' })
		expect((await read(issued.token)).status).toBe(401)
		await accounts.restore(issued.accountId, { kind: 'system' })
		const refused = await read(issued.token)
		expect(refused.status).toBe(401)
		// 停用帳號時，他的 token 在同一個交易裡撤銷（P0-07），恢復也不會回來。
		expect(await refused.json()).toMatchObject({ code: 'auth.invalid_credential', message: expect.stringContaining('revoked') })
		// A token the restored person creates afterwards works.
		const fresh = await provisionToken(root, { nickname: 'restored-human', permissions: [] })
		expect((await read(fresh)).status).toBe(200)
	})

	it('refuses them after a deactivation made in another process (the CLI), even once restored', async () => {
		const issued = await provisionTokenDetails(root, { nickname: 'cli-restored', permissions: [] })
		expect((await read(issued.token)).status).toBe(200)
		// Another AccountService on the same database plays the CLI: this server hears nothing about it.
		const cli = new AccountService({ db: (await getPlatformDatabase()).db, signer: getPlatformConfig().secretKey.sessions, policy: getPlatformConfig().policy })
		await cli.deactivate(issued.accountId, { kind: 'cli', label: 'test' })
		await cli.restore(issued.accountId, { kind: 'cli', label: 'test' })
		const refused = await read(issued.token)
		expect(refused.status).toBe(401)
		expect(await refused.json()).toMatchObject({ code: 'auth.invalid_credential' })
	})
})

describe('tokens and sessions on the running server', () => {
	it('applies a CLI revoke on the running server without a restart', async () => {
		const fresh = await provisionTokenDetails(root, { nickname: 'fresh-agent', kind: 'agent', permissions: [] })
		expect((await fetch(`${origin}${workspacePath}`, { headers: bearer(fresh.token) })).status).toBe(200)
		// Another TokenService on the same database plays the CLI (specdesk project token revoke).
		const database = await getPlatformDatabase()
		const cli = new TokenService({ db: database.db, projects: new ProjectService({ db: database.db, policy: getPlatformConfig().policy }), policy: () => getPlatformConfig().policy })
		await cli.revoke(fresh.projectId, fresh.tokenId, { kind: 'cli', label: 'test' })
		const refused = await fetch(`${origin}${workspacePath}`, { headers: bearer(fresh.token) })
		expect(refused.status).toBe(401)
		expect(await refused.json()).toMatchObject({ message: expect.stringContaining('revoked') })
	})

	it('signs out, ending the platform session, and rate-limits repeated bearer failures per address', async () => {
		const out = await fetch(`${origin}/api/session`, { method: 'DELETE', headers: ownerHeaders() })
		expect(out.status).toBe(200)
		expect(out.headers.get('set-cookie')).toContain('Max-Age=0')
		const ended = await fetch(`${origin}/api/session`, { headers: { cookie: ownerCookie } })
		expect(ended.status).toBe(401)
		expect(ended.headers.get('set-cookie')).toMatch(/^specdesk_session=; .*Max-Age=0/u)
		// 猜測（形狀不對、查不到、秘密不符）算進頻率限制（D192 預設每 60 秒 10 次，P0-07 沿用 FailureRateLimiter）。
		for (let index = 0; index < 12; index += 1) await fetch(`${origin}${workspacePath}`, { headers: bearer(generateCredential('token', 'qqqq').value) })
		const limited = await fetch(`${origin}${workspacePath}`, { headers: bearer(generateCredential('token', 'qqqq').value) })
		expect(limited.status).toBe(429)
		expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
		expect(Number(limited.headers.get('retry-after'))).toBeLessThanOrEqual(60)
		expect(await limited.json()).toMatchObject({ code: 'auth.rate_limited' })
		// 有效的 token 永遠不會被擋：先驗證，只有猜測才看頻率限制（同一個來源有人一直重試錯的 token，也擋不到別人）。
		expect((await fetch(`${origin}${workspacePath}`, { headers: bearer(agentToken) })).status).toBe(200)
		// 已經撤銷或過期的真 token 不算猜測，也不會被當成猜測擋下：回 401 說明原因。
	})
})

