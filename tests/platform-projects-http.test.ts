import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { existsSync } from 'node:fs'
import { request as httpRequest } from 'node:http'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { projectDataLayout } from '../src/server/projects/layout'
import { provisionToken } from './support/access'
import { createPasswordAccount, signIn, type TestAccount } from './support/accounts'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

// 驗收依據：29 §2（平台管理員不自動看到專案內容、把自己加成專案管理記進 audit log）、§6（建立專案和政策 D192）、
// §7（封存唯讀、刪除只限已封存的專案和平台管理員、要輸入名稱、端點消失、資料目錄刪除）、§8（每個狀態開放的介面）；
// 22 §1.1（至少一位專案管理）、§1.2（被移出專案時 token 失效）；D122（所有成員都能讀取）。對 build 出來的伺服器跑，
// 每個路由都依專案區分（P0-18）。

describe('projects, members and states on the built server (P0-06)', () => {
	let server: WorkbenchServer
	let slug: string
	let agentToken: string

	beforeAll(async () => {
		server = await startWorkbenchServer()
		slug = server.project.slug
		agentToken = await provisionToken(server.workspaceRoot, { nickname: 'agent-p06', kind: 'agent' }, { home: server.home })
	}, 60_000)

	afterAll(async () => {
		await server?.close()
	})

	const url = (path: string) => `${server.origin}${path}`
	const cookieHeaders = (cookie: Readonly<{ name: string; value: string }>) => ({ cookie: `${cookie.name}=${cookie.value}`, origin: server.origin })
	const send = (path: string, method: string, headers: Record<string, string>, body?: unknown) => fetch(url(path), {
		method,
		headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	})
	const readWorkspace = (headers: Record<string, string>) => fetch(url(`/api/projects/${slug}/workspace`), { headers })
	/** 改變狀態的探測：開變更集（要有任何分類的撰寫權限，23 §3）。 */
	const openChangeSet = (headers: Record<string, string>) => send(`/api/projects/${slug}/change-sets`, 'POST', headers, { title: 'probe' })

	async function signedIn(options: Readonly<{ admin?: boolean }> = {}): Promise<Readonly<{ account: Omit<TestAccount, 'nickname'>; headers: Record<string, string> }>> {
		const account = await createPasswordAccount({ home: server.home, ...(options.admin ? { admin: true } : {}) })
		return { account, headers: cookieHeaders(await signIn(server.origin, account)) }
	}

	async function mcpTools(token: string): Promise<readonly string[]> {
		const client = new Client({ name: 'specdesk-p06-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
		try {
			await client.connect(new StreamableHTTPClientTransport(new URL(url(`/projects/${slug}/mcp`)), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
			return (await client.listTools().catch(() => ({ tools: [] }))).tools.map(tool => tool.name)
		}
		finally { await client.close() }
	}

	it('serves the project created through G0, whose members come from the platform database', async () => {
		// The Workbench session is the platform account alone (P0-18); the project and the membership come from the project's route.
		expect(await (await fetch(url('/api/session'), { headers: server.headers })).json()).toEqual({ account: expect.objectContaining({ username: server.account.username }), credential: 'session', capabilities: { createProjects: false } })
		expect(await (await fetch(url(`/api/projects/${slug}`), { headers: server.headers })).json()).toMatchObject({ project: { slug, states: ['ready'], unmanaged: false }, membership: { permissions: ['project.admin'] } })
		expect(await (await fetch(url('/api/projects'), { headers: server.headers })).json()).toMatchObject({ projects: [{ slug, states: ['ready'] }] })
		const members = await (await fetch(url(`/api/projects/${slug}/members`), { headers: server.headers })).json() as { members: { username: string; permissions: string[] }[] }
		// 成員只來自平台資料庫：登入的人，加上 token 的擁有者（P0-07 的 token 一定屬於某位成員）。
		expect(members.members).toEqual(expect.arrayContaining([expect.objectContaining({ username: server.account.username, permissions: ['project.admin'] })]))
		const roles = await (await fetch(url(`/api/projects/${slug}/roles`), { headers: server.headers })).json() as { roles: { name: string }[]; permissionKeys: string[]; templates: unknown[] }
		expect(roles.roles.map(role => role.name).slice(0, 8)).toEqual(['PM', 'UX', '前端', '後端', 'QA', 'Release 負責人', '專案設定', '專案管理'])
		expect(roles.permissionKeys).toHaveLength(36)
		expect(roles.templates).toHaveLength(8)
	})

	it('answers the removed transitional routes and any other unknown /api path with a JSON 404, never the Workbench HTML (P0-18)', async () => {
		for (const path of ['/api/events', '/api/locks', '/api/access/members', '/api/access-presets', '/api/resources/workspace/workspace', '/api/no-such-route']) {
			// 沒有憑證時先被存取守衛擋下，看不出路徑存不存在。
			expect((await fetch(url(path))).status, path).toBe(401)
			const signedIn = await fetch(url(path), { headers: server.headers })
			expect(signedIn.status, path).toBe(404)
			expect(signedIn.headers.get('content-type'), path).toContain('application/json')
			expect(await signedIn.json(), path).toMatchObject({ code: 'request.not_found' })
		}
	})

	/** 原封不動送出路徑（`fetch` 會先把 `..` 正規化掉）。 */
	function raw(method: string, path: string, headers: Record<string, string> = {}): Promise<Readonly<{ status: number; type: string; body: string }>> {
		const target = new URL(server.origin)
		return new Promise((resolve, reject) => {
			const req = httpRequest({ host: target.hostname, port: target.port, method, path, headers: { host: target.host, ...headers } }, (res) => {
				let body = ''
				res.setEncoding('utf8').on('data', (chunk: string) => { body += chunk }).on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body }))
			})
			req.on('error', reject)
			req.end()
		})
	}

	// PR #44 的 review：方法不對的請求、`/api` 和 `/api/` 原本落到 SPA 的 HTML。
	it('answers a route with the wrong method, /api and /api/ with a JSON 404 too, and 401 without a credential (P0-18)', async () => {
		const cookie = { cookie: server.headers.cookie!, origin: server.origin }
		for (const [method, path] of [['PUT', '/api/session'], ['PATCH', '/api/projects'], ['OPTIONS', '/api/projects'], ['DELETE', '/api/platform/accounts'], ['GET', '/api'], ['GET', '/api/']] as const) {
			expect((await raw(method, path)).status, `${method} ${path}`).toBe(401)
			const signedIn = await raw(method, path, cookie)
			expect(signedIn.status, `${method} ${path}`).toBe(404)
			expect(signedIn.type, `${method} ${path}`).toContain('application/json')
			expect(JSON.parse(signedIn.body), `${method} ${path}`).toMatchObject({ code: 'request.not_found' })
		}
		// HEAD 也是方法：除了公開的 `/api/health`，照沒有路由的方法回 JSON 的 404，不是 SPA 的 HTML。
		const head = await raw('HEAD', '/api/session', cookie)
		expect(head.status).toBe(404)
		expect(head.type).toContain('application/json')
		const health = await raw('HEAD', '/api/health')
		expect(health.status).toBe(200)
		expect(health.type).toContain('application/json')
	})

	it('asks for a credential first on an /api path with dot segments, even under a public prefix (P0-18)', async () => {
		for (const path of ['/api/_nuxt_icon/../session', '/api/_nuxt_icon/%2e%2e/projects', '/api/health/../projects', '/api/auth/../session']) {
			const anonymous = await raw('GET', path)
			expect(anonymous.status, path).toBe(401)
			expect(JSON.parse(anonymous.body), path).toMatchObject({ code: 'auth.required' })
		}
		// 公開的路徑本身照常。
		expect((await raw('GET', '/api/health')).status).toBe(200)
	})

	it('gives an account that is not a member nothing, reads once a project administrator adds it, and nothing again once removed (D122)', async () => {
		const { account, headers } = await signedIn()
		expect((await readWorkspace(headers)).status).toBe(404)
		// 不是成員：和專案不存在一樣是 404。
		const hidden = await fetch(url(`/api/projects/${slug}`), { headers })
		expect(hidden.status).toBe(404)
		expect(await hidden.json()).toMatchObject({ code: 'project.not_found' })
		expect((await fetch(url('/api/projects/no-such-project'), { headers })).status).toBe(404)
		expect(await (await fetch(url('/api/projects'), { headers })).json()).toEqual({ projects: [] })
		// 不是專案管理不能加成員；沒有權限時也看不出帳號名稱存不存在。
		expect(await (await send(`/api/projects/${slug}/members`, 'POST', headers, { account: 'nobody-at-all' })).json()).toMatchObject({ code: 'project.not_found' })
		const added = await send(`/api/projects/${slug}/members`, 'POST', server.headers, { account: account.username })
		expect(added.status).toBe(201)
		expect((await readWorkspace(headers)).status).toBe(200)
		// 基本能力只有讀取：沒有任何撰寫權限，開不了變更集。
		expect(await (await openChangeSet(headers)).json()).toMatchObject({ code: 'auth.scope_denied' })
		expect((await send(`/api/projects/${slug}/members/${account.id}`, 'DELETE', server.headers)).status).toBe(200)
		expect((await readWorkspace(headers)).status).toBe(404)
	})

	it('refuses project management with a bearer token, and refuses removing the last project administrator', async () => {
		expect(await (await fetch(url('/api/projects'), { headers: { authorization: `Bearer ${server.token}` } })).json()).toMatchObject({ code: 'auth.scope_denied' })
		const removed = await send(`/api/projects/${slug}/members/${server.account.id}`, 'DELETE', server.headers)
		expect(removed.status).toBe(409)
		expect(await removed.json()).toMatchObject({ code: 'project.last_admin' })
		const adminRole = ((await (await fetch(url(`/api/projects/${slug}/roles`), { headers: server.headers })).json()) as { roles: { id: string; name: string }[] }).roles.find(role => role.name === '專案管理')!
		expect(await (await send(`/api/projects/${slug}/roles/${adminRole.id}`, 'PATCH', server.headers, { permissions: [] })).json()).toMatchObject({ code: 'project.last_admin' })
	})

	it('makes an archived project read-only on every surface, and unarchives it (29 §7, §8)', async () => {
		expect(await mcpTools(agentToken)).toEqual(expect.arrayContaining(['get_identity', 'open_change_set', 'list_change_sets']))
		const archived = await send(`/api/projects/${slug}/archive`, 'POST', server.headers)
		expect(archived.status).toBe(200)
		expect(await archived.json()).toMatchObject({ project: { archived: true, states: ['archived'] }, archiveMergeError: null })
		// 讀取照常（人和 token）。
		expect((await readWorkspace(server.headers)).status).toBe(200)
		expect((await readWorkspace({ authorization: `Bearer ${agentToken}` })).status).toBe(200)
		// 寫入一律拒絕。
		const write = await openChangeSet({ authorization: `Bearer ${agentToken}` })
		expect(write.status).toBe(409)
		expect(await write.json()).toMatchObject({ code: 'project.archived' })
		expect(await (await send(`/api/projects/${slug}/members`, 'POST', server.headers, { account: server.account.username })).json()).toMatchObject({ code: 'project.archived' })
		// MCP 只列讀取工具（P0-17）。
		const readOnly = await mcpTools(agentToken)
		expect(readOnly).toEqual(expect.arrayContaining(['get_identity', 'list_change_sets', 'get_change_set', 'get_workspace_settings']))
		expect(readOnly).not.toContain('open_change_set')
		expect(readOnly).not.toContain('mark_change_set_ready')
		const unarchived = await send(`/api/projects/${slug}/unarchive`, 'POST', server.headers)
		expect(unarchived.status).toBe(200)
		expect(await (await send(`/api/projects/${slug}/members`, 'POST', server.headers, { account: server.account.username })).json()).toMatchObject({ code: 'project.member_exists' })
		expect(await mcpTools(agentToken)).toEqual(expect.arrayContaining(['open_change_set', 'mark_change_set_ready']))
	})

	it('creates projects as the platform policy allows (D192), and lets a platform administrator add themselves as 專案管理 (29 §2)', async () => {
		const user = await signedIn()
		expect(await (await send('/api/projects', 'POST', user.headers, { name: 'Mine', slug: 'mine-p06' })).json()).toMatchObject({ code: 'project.creation_not_allowed' })
		const admin = await signedIn({ admin: true })
		const created = await send('/api/projects', 'POST', admin.headers, { name: '新專案', slug: 'new-p06' })
		expect(created.status).toBe(201)
		expect(await created.json()).toMatchObject({ project: { slug: 'new-p06', states: ['setup'] }, members: [{ username: admin.account.username, permissions: expect.arrayContaining(['project.admin', 'config.write', 'changeset.merge']) }] })
		// 平台管理員不是成員時看不到內容（沒有成員資格），但看得到平台上的專案清單，並且可以把自己加成專案管理。
		const rescuer = await signedIn({ admin: true })
		expect((await readWorkspace(rescuer.headers)).status).toBe(404)
		const listed = await (await fetch(url('/api/platform/projects'), { headers: rescuer.headers })).json() as { projects: { slug: string; unmanaged: boolean }[] }
		expect(listed.projects.map(project => project.slug)).toEqual(expect.arrayContaining([slug, 'new-p06']))
		expect(await (await fetch(url('/api/platform/projects'), { headers: user.headers })).json()).toMatchObject({ code: 'platform.admin_required' })
		// 平台管理員的專案路由：一般帳號不管 slug 存不存在都得到同樣的 403，不能探測。
		for (const target of [slug, 'no-such-project']) {
			const assign = await send(`/api/platform/projects/${target}/admins`, 'POST', user.headers, { account: user.account.username })
			expect(assign.status, target).toBe(403)
			expect(await assign.json()).toMatchObject({ code: 'platform.admin_required' })
			const remove = await send(`/api/platform/projects/${target}/delete`, 'POST', user.headers, { confirmName: 'x' })
			expect(remove.status, target).toBe(403)
			expect(await remove.json()).toMatchObject({ code: 'platform.admin_required' })
		}
		const assigned = await send(`/api/platform/projects/${slug}/admins`, 'POST', rescuer.headers, { account: rescuer.account.username })
		expect(assigned.status).toBe(200)
		expect((await readWorkspace(rescuer.headers)).status).toBe(200)
		const audit = await (await fetch(url('/api/platform/audit'), { headers: rescuer.headers })).json() as { events: { action: string; target: { id: string } | null; details: Record<string, unknown> }[] }
		expect(audit.events.find(event => event.action === 'project.admin_assigned' && event.target?.id === rescuer.account.id)).toMatchObject({ details: { self: true } })
	})

	it('deletes only an archived project, for a platform administrator who types its name; its endpoints and data directory go away (29 §7)', async () => {
		const admin = await signedIn({ admin: true })
		const layout = projectDataLayout(server.home, server.project.projectId)
		expect(existsSync(layout.root)).toBe(true)
		expect(await (await send(`/api/platform/projects/${slug}/delete`, 'POST', admin.headers, { confirmName: 'x' })).json()).toMatchObject({ code: 'project.not_archived' })
		// 專案管理（不是平台管理員）不能刪除。
		expect((await send(`/api/projects/${slug}/archive`, 'POST', server.headers)).status).toBe(200)
		expect(await (await send(`/api/platform/projects/${slug}/delete`, 'POST', server.headers, { confirmName: 'x' })).json()).toMatchObject({ code: 'platform.admin_required' })
		const project = await (await fetch(url(`/api/projects/${slug}`), { headers: server.headers })).json() as { project: { name: string } }
		expect(await (await send(`/api/platform/projects/${slug}/delete`, 'POST', admin.headers, { confirmName: `${project.project.name}!` })).json()).toMatchObject({ code: 'project.name_mismatch' })
		const deleted = await send(`/api/platform/projects/${slug}/delete`, 'POST', admin.headers, { confirmName: project.project.name })
		expect(deleted.status).toBe(200)
		expect(await deleted.json()).toMatchObject({ project: { slug }, remainingBackupRefs: [] })
		// 端點消失、資料目錄（包括 clone）刪除；遠端的 repo 不受影響（29 §7）。
		expect(await (await readWorkspace(server.headers)).json()).toMatchObject({ code: 'project.not_found' })
		// token 跟著專案刪掉，和不存在的專案一樣是 401（不能拿來探測）。
		expect((await readWorkspace({ authorization: `Bearer ${agentToken}` })).status).toBe(401)
		// 專案的 MCP 端點：token 跟著專案刪掉，和不存在的專案一樣是 401（不能拿來探測，P0-17）。
		expect((await fetch(url(`/projects/${slug}/mcp`), { method: 'POST', headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' })).status).toBe(401)
		expect(await (await fetch(url('/api/projects'), { headers: server.headers })).json()).toEqual({ projects: [] })
		expect(existsSync(layout.root)).toBe(false)
		expect(existsSync(server.workspaceRoot)).toBe(false)
		expect(existsSync(server.project.remote.path)).toBe(true)
		expect((await fetch(url(`/api/projects/${slug}`), { headers: admin.headers })).status).toBe(404)
	})
})
