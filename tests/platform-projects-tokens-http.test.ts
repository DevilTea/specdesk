import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import mcpRoute from '../server/routes/mcp'
import readResourceRoute from '../server/api/resources/[kind]/[key].get'
import accessPresetsPutRoute from '../server/api/access-presets/index.put'
import signInRoute from '../server/api/auth/sign-in.post'
import tokensGetRoute from '../server/api/projects/[slug]/tokens.get'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import tokenDeleteRoute from '../server/api/projects/[slug]/tokens/[tokenId].delete'
import memberTokensRoute from '../server/api/projects/[slug]/members/[accountId]/tokens.get'
import { cliActor } from '../src/cli/platform-database'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { redactCredentials } from '../src/server/access/credentials'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { createProjectWriteGate, guardProjectWrite } from '../src/server/projects/write-gate'
import { transitionalProjectId } from '../src/server/projects/transitional'
import { closeServerRuntime, getServerRuntime, startServerRuntime, transitionalProject } from '../src/server/runtime'
import { addTransitionalProjectMember, createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-07）：29 §3 與 D186（Workbench 用 session cookie；API 接受 Bearer token，或 cookie 加上 Origin 檢查；
// MCP 只接受 Bearer token）、22 §1.2（成員自己建立、列出、撤銷 token，不必經過專案管理；token 字串只顯示一次；移除
// 成員之前列出受影響的 token；Agent token 拿不到專案管理）、29 §8 與 D197（封存時不能發 token、可以撤銷），以及 P0-06
// 寫入閘門的說明（寫入之前用當下的專案權限重新檢查）。

let root: string
let server: Server
let origin: string
let database: TestDatabaseTarget
let slug: string

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'specdesk-tokens-http-')))
	await writeCurrentWorkspace(root, { i18n: { defaultLocale: 'en-US' }, adapters: [], viewports: {}, themes: {} })
	startServerRuntime({ transitionalWorkspaceRoot: root, projects: getProjectService })
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	const app = createApp()
	app.use(createLoopbackGuardHandler({}))
	app.use(createAccessGuardHandler(() => transitionalProject().then(project => project.access())))
	const router = createRouter()
	router.use('/mcp', mcpRoute)
	router.get('/api/resources/:kind/:key', readResourceRoute)
	router.put('/api/access-presets', accessPresetsPutRoute)
	router.post('/api/auth/sign-in', signInRoute)
	router.get('/api/projects/:slug/tokens', tokensGetRoute)
	router.post('/api/projects/:slug/tokens', tokensPostRoute)
	router.delete('/api/projects/:slug/tokens/:tokenId', tokenDeleteRoute)
	router.get('/api/projects/:slug/members/:accountId/tokens', memberTokensRoute)
	app.use(router)
	server = createServer(toNodeListener(app))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	slug = transitionalProjectId(root)
})

afterAll(async () => {
	await new Promise<void>(resolve => server.close(() => resolve()))
	await closeServerRuntime()
	await closePlatformDatabase()
	resetAccountService()
	resetTokenService()
	resetTokenFailureLimiter()
	setPlatformConfig(undefined)
	await database.dispose()
	await rm(root, { recursive: true, force: true })
})

type Member = Readonly<{ id: string; cookie: string }>

/** 專案成員：登入的帳號，給它這些範本的職責。 */
async function member(templates: Parameters<typeof addTransitionalProjectMember>[2] extends infer O ? O extends { templates?: infer T } ? T : never : never): Promise<Member> {
	const accounts = await getAccountService()
	const account = await createPasswordAccount({ accounts })
	await addTransitionalProjectMember(root, account.id, { accounts, ...(templates ? { templates } : {}) })
	const cookie = await signIn(origin, account)
	return { id: account.id, cookie: `${cookie.name}=${cookie.value}` }
}

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()
const send = (method: string, path: string, headers: Record<string, string>, body?: unknown) => fetch(`${origin}${path}`, {
	method,
	headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
	...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const withOrigin = (who: Member) => ({ cookie: who.cookie, origin })
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const read = (headers: Record<string, string>) => fetch(`${origin}/api/resources/workspace/workspace`, { headers })
type Created = { token: { id: string; display: string; type: string; permissions: string[]; status: string }; secret: string }

async function createToken(who: Member, body: Readonly<Record<string, unknown>>): Promise<Created> {
	const response = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(who), { name: 'Claude Code', ...('expiresInDays' in body ? {} : { expiresAt: inDays(30) }), ...body })
	expect(response.status, await response.clone().text()).toBe(201)
	expect(response.headers.get('cache-control')).toBe('no-store')
	return await response.json() as Created
}

const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
const mcpHeaders = { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' }

describe('managing one\'s own tokens over HTTP (22 §1.2)', () => {
	it('creates a token with the session cookie, reveals it once, lists it masked and revokes it', async () => {
		const ux = await member(['ux'])
		const created = await createToken(ux, { type: 'agent' })
		expect(created.secret).toMatch(/^specdesk_tk_[a-z2-7]{10}_[a-z2-7]{52}$/u)
		expect(created.token).toMatchObject({ type: 'agent', status: 'active' })
		expect(created.token.permissions).toEqual(['semantic.write', 'sketch.write', 'ui.write', 'design-system.write', 'dictionary.write'])
		const listed = await (await send('GET', `/api/projects/${slug}/tokens`, { cookie: ux.cookie })).text()
		expect(listed).toContain(created.token.display)
		expect(listed).not.toContain(created.secret)
		expect(listed).not.toContain('sha256:')
		expect((await read(bearer(created.secret))).status).toBe(200)
		const revoked = await send('DELETE', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(ux))
		expect(revoked.status).toBe(200)
		expect(await revoked.json()).toMatchObject({ token: { id: created.token.id, status: 'revoked' } })
		expect((await read(bearer(created.secret))).status).toBe(401)
	})

	it('needs the expiry, refuses ungrantable keys on an Agent token, and roles on a personal token', async () => {
		const admin = await member(['project-admin', 'backend'])
		const missing = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(admin), { name: 'x', type: 'agent' })
		expect(await missing.json()).toMatchObject({ code: 'token.invalid_expiry' })
		const tooLong = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(admin), { name: 'x', type: 'agent', expiresInDays: 366 })
		expect(await tooLong.json()).toMatchObject({ code: 'token.expiry_too_long' })
		const elevated = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(admin), { name: 'x', type: 'agent', expiresInDays: 7, permissions: ['api.write', 'project.admin'] })
		expect(elevated.status).toBe(400)
		expect(await elevated.json()).toMatchObject({ code: 'token.agent_ungrantable' })
		const rolesOnPersonal = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(admin), { name: 'x', type: 'personal', expiresInDays: 7, roleIds: ['whatever'] })
		expect(await rolesOnPersonal.json()).toMatchObject({ code: 'token.invalid_roles' })
		// 個人 token 可以帶專案管理（平台設定預設允許，D85）。
		const personal = await createToken(admin, { type: 'personal', expiresInDays: 7, permissions: ['api.write', 'project.admin'] })
		expect(personal.token.permissions).toEqual(['api.write', 'project.admin'])
		// Agent token 的權限從來不包含專案管理，所以也拿不到對應的名冊 key（presets.manage）。
		const agent = await createToken(admin, { type: 'agent' })
		expect(agent.token.permissions).not.toContain('project.admin')
		const presets = await send('PUT', '/api/access-presets', bearer(agent.secret), { expectedRevision: null, presets: [] })
		expect(presets.status).toBe(403)
		expect(await presets.json()).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['presets.manage'] })
	})

	it('lists another member\'s active tokens only for a project administrator, before removing that member', async () => {
		const admin = await member(['project-admin'])
		const leaver = await member(['qa'])
		const created = await createToken(leaver, { type: 'personal' })
		const refused = await send('GET', `/api/projects/${slug}/members/${admin.id}/tokens`, { cookie: leaver.cookie })
		expect(refused.status).toBe(403)
		const affected = await (await send('GET', `/api/projects/${slug}/members/${leaver.id}/tokens`, { cookie: admin.cookie })).json() as { tokens: { id: string }[] }
		expect(affected.tokens.map(token => token.id)).toEqual([created.token.id])
		expect(JSON.stringify(affected)).not.toContain(created.secret)
		await (await getProjectService()).removeMember(slug, leaver.id, cliActor())
		expect((await read(bearer(created.secret))).status).toBe(401)
	})
})

describe('credentials per interface (29 §3, D186)', () => {
	it('manages tokens only with the Workbench session, never with a bearer token', async () => {
		const ux = await member(['ux'])
		const created = await createToken(ux, { type: 'personal' })
		for (const [method, path] of [['GET', `/api/projects/${slug}/tokens`], ['POST', `/api/projects/${slug}/tokens`], ['DELETE', `/api/projects/${slug}/tokens/${created.token.id}`]] as const) {
			const response = await send(method, path, bearer(created.secret), method === 'POST' ? { name: 'x', type: 'agent', expiresInDays: 1 } : undefined)
			expect(response.status, `${method} ${path}`).toBe(403)
			expect(await response.json()).toMatchObject({ code: 'auth.scope_denied' })
		}
	})

	it('requires Origin on state-changing cookie requests, but not on bearer requests', async () => {
		const ux = await member(['ux'])
		const created = await createToken(ux, { type: 'agent' })
		for (const [method, path, body] of [['POST', `/api/projects/${slug}/tokens`, { name: 'x', type: 'agent', expiresInDays: 1 }], ['DELETE', `/api/projects/${slug}/tokens/${created.token.id}`, undefined], ['PUT', '/api/access-presets', { expectedRevision: null, presets: [] }]] as const) {
			const response = await send(method, path, { cookie: ux.cookie }, body)
			expect(response.status, `${method} ${path}`).toBe(403)
			expect(await response.json()).toMatchObject({ code: 'request.origin_required' })
		}
		// 讀取不需要 Origin；bearer token 的請求也不需要（script 不會送 Origin）。
		expect((await read({ cookie: ux.cookie })).status).toBe(200)
		const scripted = await send('PUT', '/api/access-presets', bearer(created.secret), { expectedRevision: null, presets: [] })
		expect(await scripted.json()).not.toMatchObject({ code: 'request.origin_required' })
		// 撤銷還在：沒有 Origin 的 DELETE 沒有生效。
		expect((await read(bearer(created.secret))).status).toBe(200)
	})

	it('takes only a bearer token on /mcp: a session cookie is refused there', async () => {
		const ux = await member(['ux'])
		const created = await createToken(ux, { type: 'agent' })
		const cookieOnly = await fetch(`${origin}/mcp`, { method: 'POST', headers: { ...mcpHeaders, cookie: ux.cookie, origin }, body: initialize })
		expect(cookieOnly.status).toBe(401)
		expect(cookieOnly.headers.get('www-authenticate')).toBe('Bearer realm="specdesk"')
		expect(await cookieOnly.json()).toMatchObject({ code: 'auth.required' })
		const withToken = await fetch(`${origin}/mcp`, { method: 'POST', headers: { ...mcpHeaders, ...bearer(created.secret) }, body: initialize })
		expect(withToken.status).toBe(200)
		// 撤銷之後 MCP 也拒絕。
		await send('DELETE', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(ux))
		expect((await fetch(`${origin}/mcp`, { method: 'POST', headers: { ...mcpHeaders, ...bearer(created.secret) }, body: initialize })).status).toBe(401)
	})

	it('never writes a token into the log text', () => {
		const token = `specdesk_tk_abcdefghij_${'a'.repeat(52)}`
		expect(redactCredentials(`created ${token} for CI; header Authorization: Bearer ${token}`)).toBe('created <redacted> for CI; header Authorization: Bearer <redacted>')
	})
})

describe('archived projects (D197) and the write gate (P0-06 note)', () => {
	it('refuses issuing a token in an archived project, and still revokes', async () => {
		const admin = await member(['project-admin', 'ux'])
		const created = await createToken(admin, { type: 'agent' })
		await getServerRuntime().lifecycle.archive(slug, { kind: 'account', accountId: admin.id })
		try {
			const refused = await send('POST', `/api/projects/${slug}/tokens`, withOrigin(admin), { name: 'late', type: 'agent', expiresInDays: 1 })
			expect(refused.status).toBe(409)
			expect(await refused.json()).toMatchObject({ code: 'project.archived' })
			// token 仍然能讀（29 §7）。
			expect((await read(bearer(created.secret))).status).toBe(200)
			expect((await send('DELETE', `/api/projects/${slug}/tokens/${created.token.id}`, withOrigin(admin))).status).toBe(200)
			expect((await read(bearer(created.secret))).status).toBe(401)
		}
		finally {
			await getServerRuntime().lifecycle.unarchive(slug, { kind: 'account', accountId: admin.id })
		}
	})

	it('re-checks the operation\'s project permission from the database just before writing', async () => {
		let permissions: readonly string[] | undefined = ['config.write']
		const guard = guardProjectWrite({ gate: createProjectWriteGate(), projects: getProjectService, projectId: slug, permissionsOf: async () => permissions })
		const write = () => guard('content.write', async () => 'written', { rosterKeys: ['settings.write'] })
		expect(await write()).toEqual({ ok: true, value: 'written' })
		// 權限在請求開始之後被拿掉：寫入前的檢查拒絕，指出缺少的專案權限。
		permissions = ['api.write']
		expect(await write()).toMatchObject({ ok: false, refusal: { code: 'auth.scope_denied', requiredKeys: ['config.write'] } })
		permissions = undefined
		expect(await write()).toMatchObject({ ok: false, refusal: { code: 'auth.scope_denied' } })
		// 不在對照表裡的名冊 key 一律拒絕（fail closed）。
		permissions = ['config.write']
		expect(await guard('content.write', async () => 'written', { rosterKeys: ['not.a-key' as never] })).toMatchObject({ ok: false })
	})

	it('refuses an MCP lease whose project permission is gone by the time it is written', async () => {
		const settings = await member(['project-settings'])
		const created = await createToken(settings, { type: 'agent' })
		const call = (name: string, args: unknown) => fetch(`${origin}/mcp`, { method: 'POST', headers: { ...mcpHeaders, ...bearer(created.secret) }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }) })
		const taken = await call('acquire_lock', { resources: [{ kind: 'workspace', key: 'workspace' }] })
		expect(await taken.text()).toContain('acquired')
		await call('release_lock', {})
		// 拿掉專案設定之後，同一個 token 的租約在請求開始時就被拒絕（權限每次請求重新計算）。
		await (await getProjectService()).setMemberRoles(slug, settings.id, [], cliActor())
		const refused = await call('acquire_lock', { resources: [{ kind: 'workspace', key: 'workspace' }] })
		expect(await refused.text()).toContain('auth.scope_denied')
	})
})
