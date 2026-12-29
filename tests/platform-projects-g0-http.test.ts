import { rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import workspaceRoute from '../server/api/projects/[slug]/workspace.get'
import signInRoute from '../server/api/auth/sign-in.post'
import projectsPostRoute from '../server/api/projects.post'
import membersPostRoute from '../server/api/projects/[slug]/members.post'
import repositoryGetRoute from '../server/api/projects/[slug]/repository.get'
import repositoryPutRoute from '../server/api/projects/[slug]/repository.put'
import credentialPutRoute from '../server/api/projects/[slug]/repository/credential.put'
import verifyPostRoute from '../server/api/projects/[slug]/repository/verify.post'
import clonePostRoute from '../server/api/projects/[slug]/repository/clone.post'
import scanPostRoute from '../server/api/projects/[slug]/repository/host-keys/scan.post'
import confirmPostRoute from '../server/api/projects/[slug]/repository/host-keys/confirm.post'
import projectMcpRoute from '../server/routes/projects/[slug]/mcp'
import { diagnostics } from '../src/logging/diagnostics'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { resolveSpecdeskHome } from '../src/platform/config'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectService, resetProjectService } from '../src/server/platform-projects'
import { getTokenService } from '../src/server/platform-tokens'
import { projectDataLayout } from '../src/server/projects/layout'
import { closeServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { createBareRepository, type BareRepository } from './support/g0'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-09）：G0 的 HTTP 介面給 P0-18 的精靈用。23 §2 第 5 點（有「專案管理」的成員才能設定）、23 §2 第 4 點
// 和 §7（認證是機密：回應和 log 只有公鑰、指紋，token 和私鑰不出現）、29 §3（專案路由只接受 cookie session）、
// 29 §8（設定中的專案：還沒有依專案區分的路由一律回應「尚未設定」）、D181（clone 成功時 G0 完成）。

let server: Server
let origin: string
let database: TestDatabaseTarget
let remote: BareRepository
let admin: Awaited<ReturnType<typeof createPasswordAccount>>
let adminHeaders: Record<string, string>
const created: string[] = []

beforeAll(async () => {
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	startServerRuntime({ projects: getProjectService, allowLocalRemotes: true })
	const app = createApp()
	app.use(createLoopbackGuardHandler({}))
	app.use(createAccessGuardHandler())
	const router = createRouter()
	router.post('/api/auth/sign-in', signInRoute)
	router.get('/api/projects/:slug/workspace', workspaceRoute)
	router.post('/api/projects', projectsPostRoute)
	router.post('/api/projects/:slug/members', membersPostRoute)
	router.get('/api/projects/:slug/repository', repositoryGetRoute)
	router.put('/api/projects/:slug/repository', repositoryPutRoute)
	router.put('/api/projects/:slug/repository/credential', credentialPutRoute)
	router.post('/api/projects/:slug/repository/verify', verifyPostRoute)
	router.post('/api/projects/:slug/repository/clone', clonePostRoute)
	router.post('/api/projects/:slug/repository/host-keys/scan', scanPostRoute)
	router.post('/api/projects/:slug/repository/host-keys/confirm', confirmPostRoute)
	router.use('/projects/:slug/mcp', projectMcpRoute)
	app.use(router)
	server = createServer(toNodeListener(app))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	remote = await createBareRepository({ prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')) })
	admin = await createPasswordAccount({ admin: true, accounts: await getAccountService() })
	const cookie = await signIn(origin, admin)
	adminHeaders = { 'cookie': `${cookie.name}=${cookie.value}`, origin, 'content-type': 'application/json' }
})

afterAll(async () => {
	await new Promise<void>(resolve => server.close(() => resolve()))
	await closeServerRuntime()
	await closePlatformDatabase()
	resetAccountService()
	resetProjectService()
	setPlatformConfig(undefined)
	await database.dispose()
	await remote.dispose()
	for (const id of created) await rm(projectDataLayout(resolveSpecdeskHome(), id).root, { recursive: true, force: true })
})

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
	const response = await fetch(`${origin}${path}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) })
	const text = await response.text()
	// 測試只讀回應裡已知的欄位。
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	return { status: response.status, text, json: (text ? JSON.parse(text) : {}) as Record<string, any> }
}

async function project(slug: string) {
	const response = await call('POST', '/api/projects', adminHeaders, { name: slug, slug })
	expect(response.status, response.text).toBe(201)
	created.push(response.json.project.id)
	return response.json.project as { id: string; slug: string }
}

describe('the G0 routes (P0-09)', () => {
	it('walk the wizard: remote, credential, verify, clone; the project\'s content routes say "not set up" until then', async () => {
		await project('wizard')
		// 設定中：專案的內容回 409 project.not_configured（29 §8）。
		const early = await call('GET', '/api/projects/wizard/workspace', adminHeaders)
		expect(early.status, early.text).toBe(409)
		expect(early.json.code).toBe('project.not_configured')
		// 沒有有效 token 的人先被驗證擋下，看不出專案還在設定中。
		const bearer = await call('GET', '/api/projects/wizard/workspace', { authorization: 'Bearer specdesk_t_aaaaaaaaaaaa_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' })
		expect(bearer.status, bearer.text).toBe(401)
		expect(bearer.json.code).toBe('auth.invalid_credential')
		// 專案的 MCP 端點先驗證 token（P0-17）：沒有有效 token 的人看不出專案還在設定中。有效 token 的「尚未設定」見
		// tests/platform-projects-mcp.test.ts。
		const mcp = await call('POST', '/projects/wizard/mcp', { 'authorization': 'Bearer specdesk_t_aaaaaaaaaaaa_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' }, '{}')
		expect(mcp.status, mcp.text).toBe(401)
		expect(mcp.json.code).toBe('auth.invalid_credential')

		expect((await call('GET', '/api/projects/wizard/repository', adminHeaders)).json).toMatchObject({ project: { slug: 'wizard', phase: 'setup' }, repository: null, fetch: null })
		expect((await call('PUT', '/api/projects/wizard/repository', adminHeaders, { remoteUrl: remote.url })).status).toBe(200)
		expect((await call('PUT', '/api/projects/wizard/repository/credential', adminHeaders, { kind: 'none' })).status).toBe(200)
		// 主機金鑰只給 SSH 遠端（D201）；確認的請求要有指紋。
		expect((await call('POST', '/api/projects/wizard/repository/host-keys/scan', adminHeaders)).json).toMatchObject({ code: 'repository.not_ssh' })
		expect((await call('POST', '/api/projects/wizard/repository/host-keys/confirm', adminHeaders, { fingerprints: [] })).status).toBe(400)
		const verified = await call('POST', '/api/projects/wizard/repository/verify', adminHeaders)
		expect(verified.status, verified.text).toBe(200)
		expect(verified.json).toMatchObject({ effectiveDefaultBranch: 'main', workspaceFound: true, backupRefKind: 'ref' })
		const cloned = await call('POST', '/api/projects/wizard/repository/clone', adminHeaders)
		expect(cloned.status, cloned.text).toBe(200)
		expect(cloned.json).toMatchObject({ project: { phase: 'ready' }, repository: { remoteUrl: remote.url, workspacePath: '.specdesk' } })
		// G0 完成：專案的內容讀得到了，預設分支上已經有 Workspace。
		const read = await call('GET', '/api/projects/wizard/workspace', adminHeaders)
		expect(read.status, read.text).toBe(200)
		expect(read.json).toMatchObject({ phase: 'ready', branch: 'main', read: { state: 'valid' } })
	})

	it('accept only a project administrator\'s cookie session', async () => {
		const guarded = await project('guarded')
		// 專案管理者自己的 token 也不行：專案路由只接受 cookie session（29 §3）。不認得的 token 在 P0-07 之後是 401。
		const token = await (await getTokenService()).create(guarded.id, { name: 'ci', type: 'personal', expiresAt: Date.now() + 86_400_000 }, { kind: 'account', accountId: admin.id })
		const bearer = await call('PUT', '/api/projects/guarded/repository', { 'authorization': `Bearer ${token.secret}`, 'content-type': 'application/json' }, { remoteUrl: remote.url })
		expect(bearer.status, bearer.text).toBe(403)
		expect(bearer.json).toMatchObject({ code: 'auth.scope_denied' })
		expect((await call('PUT', '/api/projects/guarded/repository', { 'authorization': 'Bearer x', 'content-type': 'application/json' }, { remoteUrl: remote.url })).status).toBe(401)
		const outsider = await createPasswordAccount({ accounts: await getAccountService() })
		const outsiderCookie = await signIn(origin, outsider)
		const outsiderHeaders = { 'cookie': `${outsiderCookie.name}=${outsiderCookie.value}`, origin, 'content-type': 'application/json' }
		expect((await call('PUT', '/api/projects/guarded/repository', outsiderHeaders, { remoteUrl: remote.url })).status).toBe(404)
		expect((await call('POST', '/api/projects/guarded/members', adminHeaders, { account: outsider.username })).status).toBe(201)
		const member = await call('PUT', '/api/projects/guarded/repository', outsiderHeaders, { remoteUrl: remote.url })
		expect(member.status).toBe(403)
		expect(member.json).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['project.admin'] })
		// 成員可以看 G0 的設定，看不到認證的公開資訊；專案管理和還沒設定認證時的 null 分得出來。
		const read = async (headers: Record<string, string>) => (await call('GET', '/api/projects/guarded/repository', headers)).json as { repository: Record<string, unknown> | null }
		expect((await call('GET', '/api/projects/guarded/repository', outsiderHeaders)).status).toBe(200)
		expect((await call('PUT', '/api/projects/guarded/repository', adminHeaders, { remoteUrl: 'git@git.example.invalid:group/guarded.git' })).status).toBe(200)
		expect((await read(adminHeaders)).repository).toHaveProperty('credential', null)
		expect((await call('PUT', '/api/projects/guarded/repository/credential', adminHeaders, { kind: 'ssh_generate' })).status).toBe(200)
		expect((await read(adminHeaders)).repository).toMatchObject({ credential: { kind: 'ssh_generated', publicKey: expect.stringContaining('ssh-ed25519') } })
		const seen = (await read(outsiderHeaders)).repository
		expect(seen).toMatchObject({ remoteUrl: 'git@git.example.invalid:group/guarded.git' })
		expect(seen).not.toHaveProperty('credential')
		expect(JSON.stringify(seen)).not.toContain('ssh-ed25519')
		// 操作紀錄成員都讀得到，認證的種類和指紋照樣只給專案管理。
		const logged = async (accountId: string) => (await (await getProjectService()).projectAudit('guarded', { kind: 'account', accountId })).filter(item => item.action === 'project.credential_set').map(item => item.details)
		expect(await logged(admin.id)).toEqual([{ kind: 'ssh_generated', fingerprint: expect.stringContaining('SHA256:') }])
		expect(await logged(outsider.id)).toEqual([{}])
		// 不是成員的平台管理員也看不到。
		const rescuer = await createPasswordAccount({ accounts: await getAccountService(), admin: true })
		const rescuerCookie = await signIn(origin, rescuer)
		const rescued = (await read({ cookie: `${rescuerCookie.name}=${rescuerCookie.value}`, origin })).repository
		expect(rescued).toMatchObject({ remoteUrl: 'git@git.example.invalid:group/guarded.git' })
		expect(rescued).not.toHaveProperty('credential')
	})

	it('never send a token or a private key back, not even in a refusal of the request body', async () => {
		await project('secrets')
		expect((await call('PUT', '/api/projects/secrets/repository', adminHeaders, { remoteUrl: 'https://git.example.invalid/group/secrets.git' })).status).toBe(200)
		const token = 'glpat-0123456789abcdefSECRET'
		const set = await call('PUT', '/api/projects/secrets/repository/credential', adminHeaders, { kind: 'https_token', token, expiresAt: '2099-12-31' })
		expect(set.status, set.text).toBe(200)
		expect(set.text).not.toContain(token)
		expect((await call('GET', '/api/projects/secrets/repository', adminHeaders)).text).not.toContain(token)
		const tooLong = `${token}${'x'.repeat(9000)}`
		const refused = await call('PUT', '/api/projects/secrets/repository/credential', adminHeaders, { kind: 'https_token', token: tooLong })
		expect(refused.status).toBe(400)
		expect(refused.text).not.toContain(token)
		const spaced = await call('PUT', '/api/projects/secrets/repository/credential', adminHeaders, { kind: 'https_token', token: `${token} extra` })
		expect(spaced.json.code).toBe('repository.invalid_credential')
		expect(spaced.text).not.toContain(token)
		const unknownKind = await call('PUT', '/api/projects/secrets/repository/credential', adminHeaders, { kind: 'password', password: token })
		expect(unknownKind.status).toBe(400)
		expect(unknownKind.text).not.toContain(token)
		// 帶密碼的遠端 URL 一律拒絕，訊息不帶密碼。
		const inUrl = await call('PUT', '/api/projects/secrets/repository', adminHeaders, { remoteUrl: `https://oauth2:${token}@git.example.invalid/group/secrets.git` })
		expect(inUrl.json.code).toBe('repository.invalid_remote')
		expect(inUrl.text).not.toContain(token)
		// token 貼在使用者名稱的位置也一樣（D2）：不會存進遠端 URL。
		const asUser = await call('PUT', '/api/projects/secrets/repository', adminHeaders, { remoteUrl: `https://${token}@git.example.invalid/group/secrets.git` })
		expect(asUser.json.code).toBe('repository.invalid_remote')
		expect(asUser.text).not.toContain(token)
		expect((await call('GET', '/api/projects/secrets/repository', adminHeaders)).text).not.toContain(token)
		// 產生的 SSH 金鑰：回應只有公鑰和指紋。
		expect((await call('PUT', '/api/projects/secrets/repository', adminHeaders, { remoteUrl: 'git@git.example.invalid:group/secrets-ssh.git' })).status).toBe(200)
		const generated = await call('PUT', '/api/projects/secrets/repository/credential', adminHeaders, { kind: 'ssh_generate' })
		expect(generated.json.credential.publicKey).toMatch(/^ssh-ed25519 /u)
		expect(generated.text).not.toContain('PRIVATE KEY')
	})

	it('answer a failed connection with its category only, never git\'s output (D205)', async () => {
		await project('probe')
		// 連到內網的某個 port：回應不能透露 git 看到了什麼。
		expect((await call('PUT', '/api/projects/probe/repository', adminHeaders, { remoteUrl: 'https://127.0.0.1:1/internal/repo.git' })).status).toBe(200)
		expect((await call('PUT', '/api/projects/probe/repository/credential', adminHeaders, { kind: 'https_token', token: 'tok-probe-123456' })).status).toBe(200)
		const warn = vi.spyOn(diagnostics, 'warn').mockImplementation(() => {})
		let failed
		let logged: string
		try {
			failed = await call('POST', '/api/projects/probe/repository/verify', adminHeaders)
			logged = warn.mock.calls.flat().join('\n')
		}
		finally {
			warn.mockRestore()
		}
		expect(failed.status).toBe(422)
		expect(failed.json).toMatchObject({ code: 'repository.read_failed', failure: 'network' })
		expect(failed.json).not.toHaveProperty('detail')
		expect(failed.text).not.toMatch(/unable to access|Failed to connect|Could not connect|port 1\b/u)
		// git 的輸出只寫進伺服器的 log（已經遮掉機密）。
		expect(logged).toContain('unable to access')
	})

	it('set the fetch interval: 1 minute to 24 hours, null for the default 5 minutes, also after the clone (D204)', async () => {
		await project('interval')
		expect((await call('PUT', '/api/projects/interval/repository', adminHeaders, { remoteUrl: 'https://git.example.invalid/group/interval.git' })).status).toBe(200)
		expect((await call('GET', '/api/projects/interval/repository', adminHeaders)).json.repository).toMatchObject({ fetchIntervalSeconds: 300, fetchIntervalOverride: null })
		const tooShort = await call('PUT', '/api/projects/interval/repository', adminHeaders, { fetchIntervalSeconds: 59 })
		expect(tooShort.status).toBe(400)
		expect(tooShort.json.code).toBe('repository.invalid_fetch_interval')
		const set = await call('PUT', '/api/projects/interval/repository', adminHeaders, { fetchIntervalSeconds: 900 })
		expect(set.status, set.text).toBe(200)
		expect(set.json.repository).toMatchObject({ fetchIntervalSeconds: 900, fetchIntervalOverride: 900 })
		expect((await call('PUT', '/api/projects/interval/repository', adminHeaders, { fetchIntervalSeconds: null })).json.repository).toMatchObject({ fetchIntervalSeconds: 300 })
	})
})
