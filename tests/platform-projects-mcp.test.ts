import { writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import tokenDeleteRoute from '../server/api/projects/[slug]/tokens/[tokenId].delete'
import changeSetsPostRoute from '../server/api/projects/[slug]/change-sets.post'
import changeSetGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId].get'
import projectMcpRoute from '../server/routes/projects/[slug]/mcp'
import { MCP_TOOLS } from '../src/mcp/tools'
import { listAudit } from '../src/platform/accounts/audit'
import type { DatabaseKind } from '../src/platform/database/connection'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, getPlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { MCP_BODY_MAX_BYTES } from '../src/server/mcp-http'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { closeServerRuntime, getServerRuntime, startServerRuntime, transitionalProject } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createG0Project, type G0Project } from './support/g0'
import { git } from './support/git'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-17，docs/plan/phase-0.md）：Agent 用 token 透過 MCP 開變更集、寫入 Workspace 設定、標成可以審查。
// 不變量：24 §1（依專案提供端點、依權限和模組列出工具；核准和 merge 不提供 MCP 工具）、22 §1.2（token 只屬於一個專案；
// 權限是選定的權限和目前上限的交集，每次請求重新計算，D198；Agent token 拿不到流程類權限）、22 §2、29 §3（MCP 只接受
// Bearer token，D186）、29 §8（各狀態開放的介面）、D223（MCP 沒有 session，工具一律帶變更集 ID）、23 §4 第 3 點（提早提示）。

// 回應的 JSON 只在測試裡讀，不另外寫型別。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const cli = { kind: 'cli' as const, label: 'test' }
const mcpHeaders = { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' }
/** 2025 年版的 tools/call（SDK 的 stateless fallback），不需要先 initialize。 */
const toolCall = (name: string, args: unknown, id = 1) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })

/** SDK 可能用 SSE 回應（`event: message` 加 `data:`）。 */
function jsonRpcOf(text: string): Json {
	const data = text.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? text
	return JSON.parse(data) as Json
}

describe.each(TEST_DATABASE_KINDS)('the project MCP endpoint on %s (P0-17)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind: DatabaseKind) => {
	let database: TestDatabaseTarget
	let server: Server
	let origin: string
	let admin: Readonly<{ id: string; username: string; password: string }>
	let adminHeaders: Record<string, string>
	/** 未初始化的專案（repo 裡只有 README）。 */
	let fresh: G0Project
	/** 正常的專案（已經有 Workspace），另外有 `dev` 分支。 */
	let ready: G0Project

	async function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Readonly<{ status: number; headers: Headers; body: Json }>> {
		const response = await fetch(`${origin}${path}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) })
		const text = await response.text()
		return { status: response.status, headers: response.headers, body: text === '' ? {} : jsonRpcOf(text) }
	}

	async function cookieOf(account: Readonly<{ username: string; password: string }>): Promise<Record<string, string>> {
		const cookie = await signIn(origin, account)
		return { 'cookie': `${cookie.name}=${cookie.value}`, origin, 'content-type': 'application/json' }
	}

	async function createToken(slug: string, headers: Record<string, string>, body: Json): Promise<Readonly<{ secret: string; id: string }>> {
		const created = await call('POST', `/api/projects/${slug}/tokens`, headers, { name: 'Agent', type: 'agent', expiresInDays: 30, ...body })
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		return { secret: created.body.secret as string, id: created.body.token.id as string }
	}

	async function connect(slug: string, secret: string): Promise<Client> {
		const client = new Client({ name: 'specdesk-p017-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
		await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/projects/${slug}/mcp`), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }))
		return client
	}

	async function toolNames(client: Client): Promise<string[]> {
		return (await client.listTools()).tools.map(tool => tool.name)
	}

	async function tool(client: Client, name: string, args: Json = {}): Promise<Readonly<{ isError: boolean; body: Json }>> {
		const result = await client.callTool({ name, arguments: args })
		return { isError: result.isError === true, body: result.structuredContent as Json }
	}

	/** 專案的一位新成員（給它範本建立的職責）和他的 session。 */
	async function member(project: G0Project, templates: readonly string[]): Promise<Readonly<{ id: string; headers: Record<string, string> }>> {
		const accounts = await getAccountService()
		const account = await createPasswordAccount({ accounts })
		const projects = await getProjectService()
		const roles = await projects.listRoles(project.projectId, cli)
		await projects.addMember(project.projectId, { accountId: account.id, roleIds: templates.map(template => roles.find(role => role.template === template)!.id) }, cli)
		return { id: account.id, headers: await cookieOf(account) }
	}

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		await startPlatformDatabase(database.config)
		admin = await createPasswordAccount({ accounts: await getAccountService() })
		const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
		fresh = await createG0Project(services, { adminAccountId: admin.id, prepare: workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
		ready = await createG0Project(services, { adminAccountId: admin.id, prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')) })
		git(ready.remote.workTree, 'push', '-q', 'origin', 'main:dev')
		startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 60_000 })
		await getServerRuntime().fetcher.fetchNow(ready.projectId)
		const app = createApp()
		app.use(createLoopbackGuardHandler({}))
		app.use(createAccessGuardHandler(() => transitionalProject().then(project => project.access())))
		const router = createRouter()
		router.post('/api/auth/sign-in', signInRoute)
		router.post('/api/projects/:slug/tokens', tokensPostRoute)
		router.delete('/api/projects/:slug/tokens/:tokenId', tokenDeleteRoute)
		router.post('/api/projects/:slug/change-sets', changeSetsPostRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId', changeSetGetRoute)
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
		await ready.remote.dispose()
		await database.dispose()
	})

	it('lets an Agent open a change set, write the Workspace settings and mark it ready, all through MCP (acceptance)', async () => {
		const token = await createToken(fresh.slug, adminHeaders, { permissions: ['config.write'] })
		const client = await connect(fresh.slug, token.secret)
		try {
			expect(client.getInstructions()).toContain('changeSetId')
			const names = await toolNames(client)
			expect(names).toEqual(expect.arrayContaining(['get_identity', 'open_change_set', 'update_workspace_settings', 'mark_change_set_ready', 'list_change_sets', 'get_change_set']))

			const identity = await tool(client, 'get_identity')
			expect(identity).toMatchObject({ isError: false, body: {
				project: { id: fresh.projectId, slug: fresh.slug, phase: 'uninitialized', modules: ['core'] },
				owner: { id: admin.id, username: admin.username },
				token: { id: token.id, type: 'agent', name: 'Agent', roleIds: null },
				permissions: ['config.write'],
			} })
			expect(identity.body.roles.map((role: Json) => role.name)).toEqual(expect.arrayContaining(['專案管理', '專案設定']))

			const opened = await tool(client, 'open_change_set', { title: '初始化 Workspace' })
			expect(opened).toMatchObject({ isError: false, body: { changeSet: { title: '初始化 Workspace', draft: true, writeSequence: 0, createdBy: { accountId: admin.id, via: `agent-token:${token.id}` } } } })
			const changeSetId = opened.body.changeSet.id as string
			const initialized = await tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'initialize' } })
			expect(initialized).toMatchObject({ isError: false, body: { written: true, changeSet: { writeSequence: 1 }, settings: { modules: [] }, overlaps: [] } })
			const enabled = await tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'enable_module', module: 'ui' }, expectedRevision: initialized.body.revision })
			expect(enabled).toMatchObject({ isError: false, body: { written: true, settings: { modules: ['ui'] } } })
			expect(await tool(client, 'get_change_set_workspace_settings', { changeSetId })).toMatchObject({ isError: false, body: { workspace: { state: 'valid', revision: enabled.body.revision } } })
			const readied = await tool(client, 'mark_change_set_ready', { changeSetId })
			expect(readied).toMatchObject({ isError: false, body: { changeSet: { id: changeSetId, draft: false } } })

			// 人在 Workbench（HTTP）看到的是同一個變更集：寫入者是擁有者透過這個 Agent token，分類 config（D85、D178）。
			const detail = await call('GET', `/api/projects/${fresh.slug}/change-sets/${changeSetId}`, adminHeaders)
			expect(detail.body.changeSet).toMatchObject({ draft: false, writeSequence: 2, changedPaths: ['workspace.json'], authors: [{ accountId: admin.id, via: `agent-token:${token.id}`, categories: ['config'] }], overlaps: [] })
			// 操作紀錄和 HTTP 寫入的一樣，記下 token（P0-16）。
			const events = await listAudit((await getPlatformDatabase()).db, { scope: 'project', projectId: fresh.projectId })
			for (const action of ['change_set.opened', 'change_set.written', 'change_set.marked_ready'] as const)
				expect(events.find(event => event.action === action && event.target?.id === changeSetId)?.actor, action).toMatchObject({ accountId: admin.id, token: { id: token.id, type: 'agent' } })
		}
		finally { await client.close() }
	})

	it('offers no approval, merge, branch, token or G0 tool to any token (22 §2, 24 §1)', async () => {
		expect(MCP_TOOLS.map(item => item.name).filter(name => /approv|merge|branch|token|repositor|credential|member|role/u.test(name))).toEqual([])
		// 帶 merge 和核准權限的個人 token 也一樣：MCP 是給 Agent 的介面（22 §2）。
		const personal = await createToken(fresh.slug, adminHeaders, { type: 'personal', permissions: ['config.write', 'config.approve', 'changeset.merge', 'project.admin'] })
		const client = await connect(fresh.slug, personal.secret)
		try {
			const names = await toolNames(client)
			expect(names.filter(name => !MCP_TOOLS.some(item => item.name === name))).toEqual([])
			expect((await tool(client, 'get_identity')).body.permissions).toEqual(expect.arrayContaining(['changeset.merge', 'project.admin']))
		}
		finally { await client.close() }
		// Agent token 選不到流程類權限（22 §1.2）。
		expect((await call('POST', `/api/projects/${fresh.slug}/tokens`, adminHeaders, { name: 'x', type: 'agent', expiresInDays: 1, permissions: ['changeset.merge'] })).body).toMatchObject({ code: 'token.agent_ungrantable' })
	})

	it('answers the same token the same way over HTTP and MCP: the services decide (no second set of rules)', async () => {
		// 沒有任何撰寫權限的 token：不列出寫入工具，呼叫時得到和 HTTP 一樣的拒絕。
		const reader = await createToken(fresh.slug, adminHeaders, { permissions: [] })
		const client = await connect(fresh.slug, reader.secret)
		try {
			const names = await toolNames(client)
			expect(names).toEqual(expect.arrayContaining(['get_identity', 'list_change_sets', 'get_change_set', 'get_workspace_settings']))
			for (const name of ['open_change_set', 'mark_change_set_ready', 'update_workspace_settings', 'sync_change_set', 'restore_change_set_backup']) expect(names).not.toContain(name)
			const http = await call('POST', `/api/projects/${fresh.slug}/change-sets`, { 'authorization': `Bearer ${reader.secret}`, 'content-type': 'application/json' }, { title: 'x' })
			expect(http.status).toBe(403)
			const mcp = await tool(client, 'open_change_set', { title: 'x' })
			expect(mcp.isError).toBe(true)
			expect(mcp.body).toEqual(http.body)
			expect(mcp.body).toMatchObject({ code: 'auth.scope_denied' })
			// 輸入不合法：和 HTTP 一樣是 malformed_payload。
			const malformed = await tool(client, 'open_change_set', { title: 'x', extra: 1 })
			expect(malformed).toMatchObject({ isError: true, body: { code: 'malformed_payload', diagnostics: [expect.objectContaining({ code: 'transport.malformed_payload' })] } })
			// 不存在的變更集：和 HTTP 一樣的代碼。
			expect(await tool(client, 'get_change_set', { changeSetId: '0193a1b2-0000-7000-8000-000000000000' })).toMatchObject({ isError: true, body: { code: 'change_set.not_found' } })
		}
		finally { await client.close() }
	})

	it('re-evaluates selected ∩ current ceiling on every call (D198)', async () => {
		const settings = await member(fresh, ['project-settings'])
		const token = await createToken(fresh.slug, settings.headers, { permissions: ['config.write'] })
		const projects = await getProjectService()
		const roles = await projects.listRoles(fresh.projectId, cli)
		const roleOf = (template: string) => roles.find(role => role.template === template)!.id
		const client = await connect(fresh.slug, token.secret)
		try {
			const opened = await tool(client, 'open_change_set', { title: '權限會變' })
			const changeSetId = opened.body.changeSet.id as string
			expect(await toolNames(client)).toContain('update_workspace_settings')
			// 拿掉職責：同一個連線的下一次呼叫就沒有這個權限。
			await projects.setMemberRoles(fresh.projectId, settings.id, [], cli)
			expect(await toolNames(client)).not.toContain('update_workspace_settings')
			expect(await tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'initialize' } })).toMatchObject({ isError: true, body: { code: 'auth.scope_denied', requiredKeys: ['config.write'] } })
			expect((await tool(client, 'get_identity')).body.permissions).toEqual([])
			// 拿到更多的職責：token 只回到選定的權限，不會跟著變大。
			await projects.setMemberRoles(fresh.projectId, settings.id, [roleOf('project-settings'), roleOf('ux')], cli)
			expect((await tool(client, 'get_identity')).body.permissions).toEqual(['config.write'])
			expect(await toolNames(client)).toContain('update_workspace_settings')
			expect(await tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'initialize' } })).toMatchObject({ isError: false, body: { written: true } })
		}
		finally { await client.close() }
	})

	it('fails a revoked or expired token on the next call, and refuses a write in flight when the token is revoked', async () => {
		const settings = await member(fresh, ['project-settings'])
		const revoked = await createToken(fresh.slug, settings.headers, { permissions: ['config.write'] })
		const client = await connect(fresh.slug, revoked.secret)
		try {
			expect((await tool(client, 'get_identity')).isError).toBe(false)
			expect((await call('DELETE', `/api/projects/${fresh.slug}/tokens/${revoked.id}`, settings.headers)).status).toBe(200)
			await expect(client.callTool({ name: 'get_identity', arguments: {} })).rejects.toThrow()
		}
		finally { await client.close() }
		const raw = (secret: string, body: string) => call('POST', `/projects/${fresh.slug}/mcp`, { ...mcpHeaders, authorization: `Bearer ${secret}` }, body)
		expect((await raw(revoked.secret, toolCall('get_identity', {}))).status).toBe(401)

		const expired = await createToken(fresh.slug, settings.headers, { permissions: ['config.write'] })
		expect((await raw(expired.secret, toolCall('get_identity', {}))).status).toBe(200)
		await (await getPlatformDatabase()).db.updateTable('project_tokens').set({ expires_at: Date.now() - 1000 }).where('id', '=', expired.id).execute()
		expect(await raw(expired.secret, toolCall('get_identity', {}))).toMatchObject({ status: 401, body: { code: 'auth.invalid_credential' } })

		// 寫入進行中撤銷：請求已經通過驗證、在寫入閘門前等待；撤銷之後放行，服務在閘門裡重新檢查 token，寫入不落地。
		const inflight = await createToken(fresh.slug, settings.headers, { permissions: ['config.write'] })
		// 變更集由別人開：這個 token 第一次被用到的就是下面那次寫入（驗證成功時才記下 last_used_at）。
		const opened = await call('POST', `/api/projects/${fresh.slug}/change-sets`, adminHeaders, { title: '進行中撤銷' })
		const changeSetId = opened.body.changeSet.id as string
		const db = (await getPlatformDatabase()).db
		const runtime = getServerRuntime()
		let pending: Promise<Readonly<{ status: number; body: Json }>> | undefined
		await runtime.writeGate.exclusive(fresh.projectId, async () => {
			pending = raw(inflight.secret, toolCall('update_workspace_settings', { changeSetId, change: { op: 'initialize' } }))
			// 驗證成功時記下 last_used_at：等到它，請求就已經過了驗證。
			let authenticated = false
			for (let attempt = 0; attempt < 500 && !authenticated; attempt++) {
				const row = await db.selectFrom('project_tokens').select('last_used_at').where('id', '=', inflight.id).executeTakeFirstOrThrow()
				authenticated = row.last_used_at !== null
				if (!authenticated) await new Promise(resolve => setTimeout(resolve, 10))
			}
			expect(authenticated).toBe(true)
			expect((await call('DELETE', `/api/projects/${fresh.slug}/tokens/${inflight.id}`, settings.headers)).status).toBe(200)
		})
		const outcome = await pending!
		expect(outcome.status).toBe(200)
		expect(outcome.body).toMatchObject({ result: { isError: true, structuredContent: { code: 'project.not_found' } } })
		expect((await call('GET', `/api/projects/${fresh.slug}/change-sets/${changeSetId}`, adminHeaders)).body.changeSet).toMatchObject({ writeSequence: 0, authors: [] })
	})

	it('keeps tokens to their project: another project\'s endpoint answers like an unknown one, and change sets do not cross (D123)', async () => {
		const token = await createToken(fresh.slug, adminHeaders, { permissions: ['config.write'] })
		const foreign = await call('POST', `/projects/${ready.slug}/mcp`, { ...mcpHeaders, authorization: `Bearer ${token.secret}` }, toolCall('get_identity', {}))
		const unknown = await call('POST', '/projects/no-such-project/mcp', { ...mcpHeaders, authorization: `Bearer ${token.secret}` }, toolCall('get_identity', {}))
		expect(foreign.status).toBe(401)
		expect(foreign.body).toEqual(unknown.body)
		expect(foreign.headers.get('www-authenticate')).toBe('Bearer realm="specdesk"')
		const otherToken = await createToken(ready.slug, adminHeaders, { permissions: ['config.write'] })
		const opened = await call('POST', `/api/projects/${fresh.slug}/change-sets`, adminHeaders, { title: '別的專案的' })
		const crossed = await call('POST', `/projects/${ready.slug}/mcp`, { ...mcpHeaders, authorization: `Bearer ${otherToken.secret}` }, toolCall('get_change_set', { changeSetId: opened.body.changeSet.id }))
		expect(crossed.body).toMatchObject({ result: { isError: true, structuredContent: { code: 'change_set.not_found' } } })
	})

	it('accepts only a bearer token, POST only, one bounded JSON-RPC message, and no subscriptions (29 §3, D223)', async () => {
		const token = await createToken(fresh.slug, adminHeaders, { permissions: ['config.write'] })
		const path = `/projects/${fresh.slug}/mcp`
		const auth = { ...mcpHeaders, authorization: `Bearer ${token.secret}` }
		const cookieOnly = await call('POST', path, { ...mcpHeaders, cookie: adminHeaders.cookie!, origin }, toolCall('get_identity', {}))
		expect(cookieOnly).toMatchObject({ status: 401, body: { code: 'auth.required' } })
		expect(cookieOnly.headers.get('www-authenticate')).toBe('Bearer realm="specdesk"')
		// cookie 和 token 一起送時只看 token（cookie 不給任何權限）。
		expect((await call('POST', path, { ...auth, cookie: adminHeaders.cookie! }, toolCall('get_identity', {}))).body).toMatchObject({ result: { structuredContent: { token: { id: token.id } } } })
		const get = await call('GET', path, { accept: 'text/event-stream', authorization: `Bearer ${token.secret}` })
		expect(get.status).toBe(405)
		expect(get.headers.get('allow')).toBe('POST')
		expect((await call('POST', path, auth, `[${toolCall('get_identity', {})}]`))).toMatchObject({ status: 400, body: { error: { code: -32600 } } })
		expect((await call('POST', path, auth, JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'subscriptions/listen', params: {} })))).toMatchObject({ status: 200, body: { id: 3, error: { code: -32601, message: expect.stringContaining('does not offer subscriptions') } } })
		const oversized = toolCall('open_change_set', { title: 'x'.repeat(MCP_BODY_MAX_BYTES) })
		expect(await call('POST', path, auth, oversized)).toMatchObject({ status: 413, body: { code: 'request.too_large' } })
		// Content-Length 沒有寫（chunked）也一樣讀到上限就停。
		const chunked = await new Promise<number>((resolve, reject) => {
			const url = new URL(`${origin}${path}`)
			const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { ...auth, 'transfer-encoding': 'chunked' } }, (res) => {
				res.resume()
				res.on('end', () => resolve(res.statusCode ?? 0))
			})
			req.on('error', reject)
			for (let index = 0; index < 5; index++) req.write('x'.repeat(1024 * 1024))
			req.end()
		})
		expect(chunked).toBe(413)
		// 過渡期的 /mcp 已經移除，指向依專案的端點。
		expect(await call('POST', '/mcp', auth, toolCall('get_identity', {}))).toMatchObject({ status: 404, body: { code: 'request.not_found' } })
	})

	it('follows the project state: not set up, credentials failed, archived (29 §8)', async () => {
		// 設定中：有效的 token 才看得到「尚未設定」。
		const projects = await getProjectService()
		const created = await projects.createProject({ name: 'setup-mcp', slug: `setup-${kind}`, assignments: [{ accountId: admin.id, templates: ['project-admin', 'project-settings'] }] }, cli)
		const setupToken = await createToken(created.project.slug, adminHeaders, { permissions: ['config.write'] })
		expect(await call('POST', `/projects/${created.project.slug}/mcp`, { ...mcpHeaders, authorization: `Bearer ${setupToken.secret}` }, toolCall('get_identity', {}))).toMatchObject({ status: 409, body: { code: 'project.not_configured' } })

		const token = await createToken(ready.slug, adminHeaders, { permissions: ['config.write'] })
		const client = await connect(ready.slug, token.secret)
		try {
			await projects.setCredentialsFailed(ready.projectId, true, cli, 'auth')
			let names = await toolNames(client)
			expect(names).toContain('get_identity')
			expect(names).not.toContain('open_change_set')
			expect(await tool(client, 'open_change_set', { title: 'x' })).toMatchObject({ isError: true, body: { code: 'project.credentials_invalid' } })
			await projects.setCredentialsFailed(ready.projectId, false, cli)

			await getServerRuntime().lifecycle.archive(ready.projectId, cli)
			names = await toolNames(client)
			expect(names).toEqual(expect.arrayContaining(['get_identity', 'list_change_sets', 'get_change_set', 'get_workspace_settings']))
			for (const definition of MCP_TOOLS.filter(item => !item.readOnly)) expect(names, definition.name).not.toContain(definition.name)
			expect(await tool(client, 'open_change_set', { title: 'x' })).toMatchObject({ isError: true, body: { code: 'project.archived' } })
			expect(await tool(client, 'get_identity')).toMatchObject({ isError: false, body: { project: { states: ['archived'] } } })
			await getServerRuntime().lifecycle.unarchive(ready.projectId, cli)
			expect(await toolNames(client)).toContain('open_change_set')
		}
		finally { await client.close() }
	})

	it('serializes concurrent writes to one change set and refuses the stale one by revision (23 §3 第 3 點)', async () => {
		const token = await createToken(fresh.slug, adminHeaders, { permissions: ['config.write'] })
		const client = await connect(fresh.slug, token.secret)
		try {
			const changeSetId = (await tool(client, 'open_change_set', { title: '並行寫入' })).body.changeSet.id as string
			const initialized = await tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'initialize' } })
			const results = await Promise.all(['a', 'b'].map(name => tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'add_partition', name }, expectedRevision: initialized.body.revision })))
			expect(results.filter(result => !result.isError)).toHaveLength(1)
			expect(results.filter(result => result.isError).map(result => result.body.code)).toEqual(['workspace.revision_conflict'])
		}
		finally { await client.close() }
	})

	it('hints at other open change sets on the same target branch that change the same resources, without blocking (23 §4 第 3 點)', async () => {
		const token = await createToken(ready.slug, adminHeaders, { permissions: ['config.write'] })
		const client = await connect(ready.slug, token.secret)
		try {
			const open = async (title: string, targetBranch?: string) => (await tool(client, 'open_change_set', { title, ...(targetBranch ? { targetBranch } : {}) })).body.changeSet.id as string
			const first = await open('第一個')
			const second = await open('第二個')
			const elsewhere = await open('別的目標', 'dev')
			const write = (changeSetId: string, name: string) => tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'add_partition', name } })
			expect((await write(first, 'one')).body.overlaps).toEqual([])
			expect((await write(elsewhere, 'three')).body.overlaps).toEqual([])
			const overlapping = await write(second, 'two')
			expect(overlapping).toMatchObject({ isError: false, body: { written: true, overlaps: [{ changeSetId: first, title: '第一個', paths: ['workspace.json'] }] } })
			expect((await tool(client, 'get_change_set', { changeSetId: first })).body.changeSet.overlaps).toEqual([{ changeSetId: second, title: '第二個', paths: ['workspace.json'] }])
			expect((await tool(client, 'get_change_set', { changeSetId: elsewhere })).body.changeSet.overlaps).toEqual([])
			// 只是提示：照常可以標成可以審查。
			expect((await tool(client, 'mark_change_set_ready', { changeSetId: second })).body.changeSet.draft).toBe(false)
			// 放棄之後就不再提示。
			await tool(client, 'abandon_change_set', { changeSetId: second })
			expect((await tool(client, 'get_change_set', { changeSetId: first })).body.changeSet.overlaps).toEqual([])
		}
		finally { await client.close() }
	})
})
