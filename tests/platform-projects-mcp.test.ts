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
import changeSetPatchRoute from '../server/api/projects/[slug]/change-sets/[changeSetId].patch'
import readyRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/ready.post'
import abandonRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/abandon.post'
import rebackupRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/backup/overwrite.post'
import dismissClaimRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/merge-claim/dismiss.post'
import mergeWaitStartRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/merge-wait.post'
import mergeWaitCancelRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/merge-wait.delete'
import semanticOutlineRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/semantic.get'
import semanticNodeRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/semantic/nodes/[nodeId].get'
import semanticSearchRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/semantic/search.get'
import validationRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/validation.get'
import changesRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/changes.get'
import impactRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/impact.get'
import projectMcpRoute from '../server/routes/projects/[slug]/mcp'
import reviewThreadsGetRoute from '../server/api/projects/[slug]/review-threads.get'
import reviewThreadsPostRoute from '../server/api/projects/[slug]/review-threads.post'
import reviewThreadGetRoute from '../server/api/projects/[slug]/review-threads/[threadId].get'
import reviewThreadPatchRoute from '../server/api/projects/[slug]/review-threads/[threadId].patch'
import reviewThreadResolveRoute from '../server/api/projects/[slug]/review-threads/[threadId]/resolve.post'
import reviewThreadReadyRoute from '../server/api/projects/[slug]/review-threads/[threadId]/ready.post'
import reviewThreadReopenRoute from '../server/api/projects/[slug]/review-threads/[threadId]/reopen.post'
import reviewThreadMessagesRoute from '../server/api/projects/[slug]/review-threads/[threadId]/messages.post'
import inboxRoute from '../server/api/projects/[slug]/inbox.get'
import inboxUnreadCountRoute from '../server/api/projects/[slug]/inbox/unread-count.get'
import inboxMarkRoute from '../server/api/projects/[slug]/inbox/mark.post'
import { MCP_TOOLS } from '../src/mcp/tools'
import { lifecyclePathTag } from '../src/platform/semantic/lifecycle-path-tag'
import { generateUuidV7 } from '../src/domain/uuid-v7'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { formatBackupMessage } from '../src/platform/change-sets/trailers'
import { listAudit } from '../src/platform/accounts/audit'
import type { DatabaseKind } from '../src/platform/database/connection'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, getPlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { MCP_BODY_MAX_BYTES } from '../src/server/mcp-http'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getChangeSetStore, getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { getTokenService, resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createG0Project, type G0Project } from './support/g0'
import { git } from './support/git'
import { settledRejectionReport } from './support/rejection-counts'
import { keyViewOf } from './support/lifecycle-elements'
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
		const payload: BodyInit | undefined = body === undefined ? undefined : typeof body === 'string' ? body : body instanceof Uint8Array ? new Blob([new Uint8Array(body)]) : JSON.stringify(body)
		const response = await fetch(`${origin}${path}`, { method, headers, ...(payload === undefined ? {} : { body: payload }) })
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
		// dev 也是長期分支：變更集只能以長期分支為目標（23 §5.1〔推得：D83〕，P0-14）。
		ready = await createG0Project(services, { adminAccountId: admin.id, prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk'), { branches: { longLived: ['main', 'dev'], changeSetTargets: ['main', 'dev'], branchMerges: [], defaultTarget: 'main', archive: 'main' } }) })
		git(ready.remote.workTree, 'push', '-q', 'origin', 'main:dev')
		startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 60_000 })
		await getServerRuntime().fetcher.fetchNow(ready.projectId)
		const app = createApp()
		app.use(createLoopbackGuardHandler({}))
		app.use(createAccessGuardHandler())
		const router = createRouter()
		router.post('/api/auth/sign-in', signInRoute)
		router.post('/api/projects/:slug/tokens', tokensPostRoute)
		router.delete('/api/projects/:slug/tokens/:tokenId', tokenDeleteRoute)
		router.post('/api/projects/:slug/change-sets', changeSetsPostRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId', changeSetGetRoute)
		router.patch('/api/projects/:slug/change-sets/:changeSetId', changeSetPatchRoute)
		router.post('/api/projects/:slug/change-sets/:changeSetId/ready', readyRoute)
		router.post('/api/projects/:slug/change-sets/:changeSetId/abandon', abandonRoute)
		router.post('/api/projects/:slug/change-sets/:changeSetId/backup/overwrite', rebackupRoute)
		router.post('/api/projects/:slug/change-sets/:changeSetId/merge-claim/dismiss', dismissClaimRoute)
		router.post('/api/projects/:slug/change-sets/:changeSetId/merge-wait', mergeWaitStartRoute)
		router.delete('/api/projects/:slug/change-sets/:changeSetId/merge-wait', mergeWaitCancelRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/semantic', semanticOutlineRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/semantic/search', semanticSearchRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/semantic/nodes/:nodeId', semanticNodeRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/validation', validationRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/changes', changesRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/impact', impactRoute)
		router.get('/api/projects/:slug/review-threads', reviewThreadsGetRoute)
		router.post('/api/projects/:slug/review-threads', reviewThreadsPostRoute)
		router.get('/api/projects/:slug/review-threads/:threadId', reviewThreadGetRoute)
		router.patch('/api/projects/:slug/review-threads/:threadId', reviewThreadPatchRoute)
		router.post('/api/projects/:slug/review-threads/:threadId/resolve', reviewThreadResolveRoute)
		router.post('/api/projects/:slug/review-threads/:threadId/ready', reviewThreadReadyRoute)
		router.post('/api/projects/:slug/review-threads/:threadId/reopen', reviewThreadReopenRoute)
		router.post('/api/projects/:slug/review-threads/:threadId/messages', reviewThreadMessagesRoute)
		router.get('/api/projects/:slug/inbox', inboxRoute)
		router.get('/api/projects/:slug/inbox/unread-count', inboxUnreadCountRoute)
		router.post('/api/projects/:slug/inbox/mark', inboxMarkRoute)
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
		// 唯一和 merge 有關的是取消「算完後 merge」（D547 (8)）：只會讓 merge 不發生，不能開始。
		expect(MCP_TOOLS.map(item => item.name).filter(name => /approv|merge|branch|token|repositor|credential|member|role/u.test(name))).toEqual(['cancel_merge_wait'])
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
			// 輸入不合法：和 HTTP 的 body 一模一樣（每個問題一個診斷，帶 JSON Pointer）。
			const httpMalformed = await call('POST', `/api/projects/${fresh.slug}/change-sets`, { 'authorization': `Bearer ${reader.secret}`, 'content-type': 'application/json' }, { title: 1, extra: 1 })
			expect(httpMalformed.status).toBe(400)
			const malformed = await tool(client, 'open_change_set', { title: 1, extra: 1 })
			expect(malformed.isError).toBe(true)
			expect(malformed.body).toEqual(httpMalformed.body)
			expect(malformed.body.diagnostics.map((item: Json) => item.path)).toEqual(['/title', '/'])
			// 不存在的變更集：和 HTTP 一樣的代碼。
			expect(await tool(client, 'get_change_set', { changeSetId: '0193a1b2-0000-7000-8000-000000000000' })).toMatchObject({ isError: true, body: { code: 'change_set.not_found' } })
		}
		finally { await client.close() }
	})

	it('lets a token rename, mark ready, abandon, back up again or dismiss a claimed merge only with a write permission, or changeset.merge where the action takes it (22 §1.2〔推得：D198〕)', async () => {
		const opened = await call('POST', `/api/projects/${fresh.slug}/change-sets`, adminHeaders, { title: '作者的動作' })
		const changeSetId = opened.body.changeSet.id as string
		const base = `/api/projects/${fresh.slug}/change-sets/${changeSetId}`
		const bearer = (secret: string) => ({ 'authorization': `Bearer ${secret}`, 'content-type': 'application/json' })
		// 選定權限是空的 Agent token（擁有者是建立者）：HTTP 和 MCP 都拒絕，清單裡也沒有這些工具。
		const empty = await createToken(fresh.slug, adminHeaders, { permissions: [] })
		const httpRefusals = [
			await call('PATCH', base, bearer(empty.secret), { title: '唯讀 token 改的' }),
			await call('POST', `${base}/ready`, bearer(empty.secret)),
			await call('POST', `${base}/abandon`, bearer(empty.secret)),
			await call('DELETE', `${base}/merge-wait`, bearer(empty.secret)),
		]
		for (const refusal of httpRefusals) expect(refusal).toMatchObject({ status: 403, body: { code: 'auth.scope_denied' } })
		const client = await connect(fresh.slug, empty.secret)
		try {
			const names = await toolNames(client)
			for (const name of ['rename_change_set', 'mark_change_set_ready', 'abandon_change_set', 'cancel_merge_wait']) expect(names).not.toContain(name)
			const mcpRefusals = [
				await tool(client, 'rename_change_set', { changeSetId, title: '唯讀 token 改的' }),
				await tool(client, 'mark_change_set_ready', { changeSetId }),
				await tool(client, 'abandon_change_set', { changeSetId }),
				await tool(client, 'cancel_merge_wait', { changeSetId }),
			]
			expect(mcpRefusals.map(item => item.body)).toEqual(httpRefusals.map(item => item.body))
		}
		finally { await client.close() }
		expect((await call('GET', base, adminHeaders)).body.changeSet).toMatchObject({ title: '作者的動作', draft: true, state: 'open' })
		// 只有 changeset.merge 的個人 token：改標題和放棄接受它，標成可以審查不接受。
		const merger = await createToken(fresh.slug, adminHeaders, { type: 'personal', permissions: ['changeset.merge'] })
		const mergeClient = await connect(fresh.slug, merger.secret)
		try {
			const names = await toolNames(mergeClient)
			expect(names).toEqual(expect.arrayContaining(['rename_change_set', 'abandon_change_set', 'cancel_merge_wait']))
			// 沒有在等時取消什麼都不做（D547）。
			expect(await tool(mergeClient, 'cancel_merge_wait', { changeSetId })).toMatchObject({ isError: false, body: { changeSet: { id: changeSetId, state: 'open', mergeWait: null } } })
			expect(names).not.toContain('mark_change_set_ready')
			expect(await tool(mergeClient, 'rename_change_set', { changeSetId, title: 'merge 權限改的' })).toMatchObject({ isError: false, body: { changeSet: { title: 'merge 權限改的' } } })
			expect(await tool(mergeClient, 'mark_change_set_ready', { changeSetId })).toMatchObject({ isError: true, body: { code: 'auth.scope_denied' } })
		}
		finally { await mergeClient.close() }
		// 重新備份（D209）和解除自稱的 merge（D218）也一樣：權限是空的 token 得到 auth.scope_denied；有權限時才輪到原本的檢查。
		const emptyPersonal = await createToken(fresh.slug, adminHeaders, { type: 'personal', permissions: [] })
		expect(await call('POST', `${base}/backup/overwrite`, bearer(empty.secret))).toMatchObject({ status: 403, body: { code: 'auth.scope_denied', requiredKeys: expect.arrayContaining(['changeset.merge']) } })
		expect(await call('POST', `${base}/merge-claim/dismiss`, bearer(emptyPersonal.secret), { commit: 'a'.repeat(40) })).toMatchObject({ status: 403, body: { code: 'auth.scope_denied', requiredKeys: expect.arrayContaining(['changeset.merge']) } })
		expect((await call('POST', `${base}/backup/overwrite`, bearer(merger.secret))).body.code).toBe('change_set.backup_not_diverged')
		expect((await call('POST', `${base}/merge-claim/dismiss`, bearer(merger.secret), { commit: 'a'.repeat(40) })).body.code).not.toBe('auth.scope_denied')
		// 有撰寫權限的 token 可以；在 Workbench 登入的人不受這條限制。
		const writer = await createToken(fresh.slug, adminHeaders, { permissions: ['config.write'] })
		// 開始「算完後 merge」只收登入的人，取消可以用 Agent token（D547）。
		expect(await call('POST', `${base}/merge-wait`, bearer(writer.secret), { writeSequence: 0, targetGeneration: 0 })).toMatchObject({ status: 403, body: { code: 'merge.wait_needs_session' } })
		expect(await call('DELETE', `${base}/merge-wait`, bearer(writer.secret))).toMatchObject({ status: 200, body: { changeSet: { state: 'open', mergeWait: null } } })
		expect((await call('POST', `${base}/ready`, bearer(writer.secret))).body.changeSet).toMatchObject({ draft: false })
		expect((await call('PATCH', base, adminHeaders, { title: '登入的人改的' })).body.changeSet).toMatchObject({ title: '登入的人改的' })
		expect((await call('POST', `${base}/abandon`, bearer(merger.secret))).body.changeSet).toMatchObject({ state: 'abandoned' })
	})

	it('serves the slug only, and names the project by its slug from the database (29 §1, §3, D196)', async () => {
		const token = await createToken(fresh.slug, adminHeaders, { permissions: ['config.write'] })
		const auth = { ...mcpHeaders, authorization: `Bearer ${token.secret}` }
		const byId = await call('POST', `/projects/${fresh.projectId}/mcp`, auth, toolCall('get_identity', {}))
		const unknown = await call('POST', '/projects/no-such-project/mcp', auth, toolCall('get_identity', {}))
		expect(byId.status).toBe(401)
		expect(byId.body).toEqual(unknown.body)
		// 百分比編碼的 slug 還是同一個專案；身分和說明裡的是資料庫的 slug。
		const encoded = [...fresh.slug].map(character => `%${character.charCodeAt(0).toString(16).padStart(2, '0')}`).join('')
		const client = new Client({ name: 'specdesk-p017-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
		await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/projects/${encoded}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token.secret}` } } }))
		try {
			expect(client.getInstructions()).toContain(`specdesk project ${fresh.slug},`)
			expect((await tool(client, 'get_identity')).body.project).toMatchObject({ id: fresh.projectId, slug: fresh.slug })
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

		// 寫入進行中撤銷：寫入閘門先被佔住；服務在閘門外第一次重新檢查 token（成功）之後才撤銷，再放開閘門。所以拒絕一定來自
		// 閘門裡的那一次重新檢查，寫入不落地。
		const inflight = await createToken(fresh.slug, settings.headers, { permissions: ['config.write'] })
		const opened = await call('POST', `/api/projects/${fresh.slug}/change-sets`, adminHeaders, { title: '進行中撤銷' })
		const changeSetId = opened.body.changeSet.id as string
		const runtime = getServerRuntime()
		const tokens = await getTokenService()
		const recheck = tokens.recheck.bind(tokens)
		const rechecks: boolean[] = []
		let firstRecheck!: () => void
		const firstRecheckPassed = new Promise<void>((resolve) => { firstRecheck = resolve })
		tokens.recheck = async (tokenId, projectId) => {
			const result = await recheck(tokenId, projectId)
			if (tokenId === inflight.id) {
				rechecks.push(result.ok)
				if (result.ok) firstRecheck()
			}
			return result
		}
		let pending: Promise<Readonly<{ status: number; body: Json }>> | undefined
		try {
			await runtime.writeGate.exclusive(fresh.projectId, async () => {
				pending = raw(inflight.secret, toolCall('update_workspace_settings', { changeSetId, change: { op: 'initialize' } }))
				await firstRecheckPassed
				expect((await call('DELETE', `/api/projects/${fresh.slug}/tokens/${inflight.id}`, settings.headers)).status).toBe(200)
			})
			await pending
		}
		finally { delete (tokens as { recheck?: unknown }).recheck }
		// 閘門外的那一次通過、閘門裡的那一次失敗。
		expect(rechecks).toEqual([true, false])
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
		// 解析不了、不是一個物件：不交給 SDK。
		expect(await call('POST', path, auth, '{"jsonrpc":')).toMatchObject({ status: 400, body: { error: { code: -32700 } } })
		expect(await call('POST', path, auth, '"tools/list"')).toMatchObject({ status: 400, body: { error: { code: -32600 } } })
		expect(await call('POST', path, auth, Buffer.from([0x7B, 0xFF, 0x7D]))).toMatchObject({ status: 400, body: { error: { code: -32700 } } })
		const oversized = toolCall('open_change_set', { title: 'x'.repeat(MCP_BODY_MAX_BYTES) })
		expect(await call('POST', path, auth, oversized)).toMatchObject({ status: 413, body: { code: 'request.too_large' } })
		expect((await call('POST', path, auth, oversized)).headers.get('connection')).toBe('close')
		expect((await call('POST', path, auth, toolCall('get_identity', {}))).status).toBe(200)
	})

	it('answers an oversized body with 413 even when the client keeps sending, chunked or not (review: drain before closing)', async () => {
		const token = await createToken(fresh.slug, adminHeaders, { permissions: ['config.write'] })
		const url = new URL(`${origin}/projects/${fresh.slug}/mcp`)
		const auth = { ...mcpHeaders, authorization: `Bearer ${token.secret}` }
		// 新的連線（agent: false）、chunked 或宣告了長度，body 比上限多 1 MiB：每一次都要收到 413，不是 EPIPE 或 ECONNRESET。
		const send = (chunked: boolean) => new Promise<string>((resolve) => {
			const total = MCP_BODY_MAX_BYTES + 1024 * 1024
			const headers = chunked ? { ...auth, 'transfer-encoding': 'chunked' } : { ...auth, 'content-length': String(total) }
			const req = httpRequest({ agent: false, host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers }, (res) => {
				res.resume()
				res.on('end', () => resolve(`status ${res.statusCode} ${res.headers.connection}`))
			})
			req.on('error', error => resolve(`error ${(error as NodeJS.ErrnoException).code}`))
			const chunk = Buffer.alloc(1024 * 1024, 0x78)
			for (let sent = 0; sent < total; sent += chunk.length) req.write(chunk)
			req.end()
		})
		const outcomes: string[] = []
		for (let round = 0; round < 10; round++) outcomes.push(await send(true), await send(false))
		expect(outcomes).toEqual(Array.from({ length: 20 }, () => 'status 413 close'))
	})

	it('parses the body once: a byte order mark does not smuggle a batch or a subscription past the checks (review)', async () => {
		const token = await createToken(fresh.slug, adminHeaders, { permissions: ['config.write'] })
		const path = `/projects/${fresh.slug}/mcp`
		const auth = { ...mcpHeaders, authorization: `Bearer ${token.secret}` }
		const bom = '\uFEFF'
		const before = (await call('POST', path, auth, toolCall('list_change_sets', {}))).body.result.structuredContent.changeSets.length as number
		const batch = await call('POST', path, auth, bom + JSON.stringify([JSON.parse(toolCall('open_change_set', { title: 'smuggled 1' }, 1)), JSON.parse(toolCall('open_change_set', { title: 'smuggled 2' }, 2))]))
		expect(batch).toMatchObject({ status: 400, body: { error: { code: -32600 } } })
		expect((await call('POST', path, auth, toolCall('list_change_sets', {}))).body.result.structuredContent.changeSets).toHaveLength(before)
		// 新版協定的 subscriptions/listen：被拒絕，回應結束（不是開著的 SSE 串流）。
		const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} }
		const listen = bom + JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'subscriptions/listen', params: { _meta: meta, notifications: { toolsListChanged: true } } })
		const refused = await call('POST', path, { ...auth, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen' }, listen)
		expect(refused).toMatchObject({ status: 200, body: { id: 7, error: { code: -32601, message: expect.stringContaining('does not offer subscriptions') } } })
		expect(refused.headers.get('content-type')).toContain('application/json')
		// 很深但合法的 JSON：不重新序列化，照常處理（review 2：重新序列化會用完 stack）。
		const deep = `{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"get_identity","arguments":{},"x":${'{"a":'.repeat(10_000)}1${'}'.repeat(10_000)}}}`
		expect(await call('POST', path, auth, deep)).toMatchObject({ status: 200, body: { id: 11, result: { structuredContent: { token: { id: token.id } } } } })
		expect((await call('POST', path, auth, toolCall('get_identity', {}))).status).toBe(200)
		// BOM 開頭的一般請求照常處理（和 SDK 一樣去掉 BOM）。
		expect((await call('POST', path, auth, bom + toolCall('get_identity', {}))).body).toMatchObject({ result: { structuredContent: { token: { id: token.id } } } })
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

	it('cancels a merge that waits for the checks while the credentials fail, but not in an archived project, over HTTP and MCP alike (D547, 29 §8)', async () => {
		const [projects, store] = await Promise.all([getProjectService(), getChangeSetStore()])
		const opened = await call('POST', `/api/projects/${ready.slug}/change-sets`, adminHeaders, { title: '取消等待' })
		const changeSetId = opened.body.changeSet.id as string
		const route = `/api/projects/${ready.slug}/change-sets/${changeSetId}/merge-wait`
		const token = await createToken(ready.slug, adminHeaders, { permissions: ['config.write'] })
		const waiting = async () => (await store.get(ready.projectId, changeSetId))!.mergeWait !== null
		const wait = async () => {
			const record = (await store.get(ready.projectId, changeSetId))!
			await store.startMergeWait(ready.projectId, changeSetId, { id: generateUuidV7(), accountId: admin.id, displayName: 'admin', writeSequence: record.writeSequence, targetGeneration: record.targetGeneration, at: Date.now() }, { kind: 'account', accountId: admin.id })
			expect(await waiting()).toBe(true)
		}
		const client = await connect(ready.slug, token.secret)
		try {
			await wait()
			await projects.setCredentialsFailed(ready.projectId, true, cli, 'auth')
			try {
				expect(await call('DELETE', route, adminHeaders)).toMatchObject({ status: 200, body: { changeSet: { mergeWait: null } } })
				expect(await waiting()).toBe(false)
				await wait()
				expect(await toolNames(client)).toContain('cancel_merge_wait')
				expect(await tool(client, 'cancel_merge_wait', { changeSetId })).toMatchObject({ isError: false, body: { changeSet: { mergeWait: null } } })
				expect(await waiting()).toBe(false)
			}
			finally { await projects.setCredentialsFailed(ready.projectId, false, cli) }

			await wait()
			await getServerRuntime().lifecycle.archive(ready.projectId, cli)
			try {
				expect(await call('DELETE', route, adminHeaders)).toMatchObject({ status: 409, body: { code: 'project.archived' } })
				expect(await call('DELETE', route, { authorization: `Bearer ${token.secret}` })).toMatchObject({ status: 409, body: { code: 'project.archived' } })
				expect(await tool(client, 'cancel_merge_wait', { changeSetId })).toMatchObject({ isError: true, body: { code: 'project.archived' } })
				expect(await waiting()).toBe(true)
			}
			finally { await getServerRuntime().lifecycle.unarchive(ready.projectId, cli) }
			expect(await call('DELETE', route, adminHeaders)).toMatchObject({ status: 200, body: { changeSet: { mergeWait: null } } })
		}
		finally { await client.close() }
		expect((await call('POST', `/api/projects/${ready.slug}/change-sets/${changeSetId}/abandon`, adminHeaders)).status).toBe(200)
	})

	it('serializes concurrent writes to one change set and refuses the stale one by revision (23 §3 第 3 點)', async () => {
		const token = await createToken(fresh.slug, adminHeaders, { permissions: ['config.write'] })
		const client = await connect(fresh.slug, token.secret)
		try {
			const changeSetId = (await tool(client, 'open_change_set', { title: '並行寫入' })).body.changeSet.id as string
			const initialized = await tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'initialize' } })
			const results = await Promise.all(['ui', 'api'].map(module => tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'enable_module', module }, expectedRevision: initialized.body.revision })))
			expect(results.filter(result => !result.isError)).toHaveLength(1)
			expect(results.filter(result => result.isError).map(result => result.body.code)).toEqual(['workspace.revision_conflict'])
			// D475 拿掉的修改：工具的 JSON Schema 不列，呼叫時是格式錯誤，訊息說明已經拿掉（D475 (7)）。
			const listed = (await client.listTools()).tools.find(listedTool => listedTool.name === 'update_workspace_settings')
			expect(JSON.stringify(listed)).not.toMatch(/partition/iu)
			for (const op of ['add_partition', 'rename_partition', 'remove_partition'])
				expect(await tool(client, 'update_workspace_settings', { changeSetId, change: { op, name: 'x' } }), op).toMatchObject({ isError: true, body: { code: 'malformed_payload', diagnostics: [{ path: '/change/op', message: expect.stringContaining(`"${op}" is no longer a Workspace settings change`) }] } })
		}
		finally { await client.close() }
	})

	it('refuses to restore a merge change set backup through MCP, even for a personal token with branch.merge; the HTTP API still goes ahead (22 §2, P0-14)', async () => {
		const releaser = await member(ready, ['release', 'project-settings'])
		const token = await createToken(ready.slug, releaser.headers, { name: 'CI', type: 'personal', permissions: ['branch.merge', 'config.write'] })
		// 遠端有一個合併變更集的備份（帶 Source、Source-Commit）。
		const main = git(ready.remote.path, 'rev-parse', 'refs/heads/main').trim()
		const id = generateUuidV7()
		const message = formatBackupMessage({ changeSetId: id, targetBranch: 'main', baseCommit: main, createdBy: { accountId: releaser.id, displayName: 'releaser', via: '' }, title: 'Merge branch dev into main', authors: [], conflicts: [], sequence: 0, source: { branch: 'dev', commit: main } })
		const backup = git(ready.remote.path, 'commit-tree', `${main}^{tree}`, '-p', main, '-m', message).trim()
		git(ready.remote.path, 'update-ref', `refs/specdesk/change-sets/${id}`, backup)
		const client = await connect(ready.slug, token.secret)
		try {
			expect(await tool(client, 'restore_change_set_backup', { changeSetId: id })).toMatchObject({ isError: true, body: { code: 'change_set.merge_change_set_mcp' } })
		}
		finally { await client.close() }
		// HTTP 的同一個動作照常往下走：這個備份沒有簽章，在簽章的檢查擋下（不是 MCP 的拒絕）。
		await expect(getServerRuntime().changeSets.restoreBackup(ready.slug, id, { kind: 'account', accountId: releaser.id })).rejects.toMatchObject({ code: 'change_set.backup_unverified' })
		git(ready.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${id}`)
	})

	it('hints at other open change sets on the same target branch that change the same resources, without blocking (23 §4 第 3 點)', async () => {
		const token = await createToken(ready.slug, adminHeaders, { permissions: ['config.write'] })
		const client = await connect(ready.slug, token.secret)
		try {
			const open = async (title: string, targetBranch?: string) => (await tool(client, 'open_change_set', { title, ...(targetBranch ? { targetBranch } : {}) })).body.changeSet.id as string
			const first = await open('第一個')
			const second = await open('第二個')
			const elsewhere = await open('別的目標', 'dev')
			const write = (changeSetId: string, module: string) => tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'enable_module', module } })
			expect((await write(first, 'ui')).body.overlaps).toEqual([])
			expect((await write(elsewhere, 'test')).body.overlaps).toEqual([])
			const overlapping = await write(second, 'api')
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

	it('refuses update_workspace_settings on conflicted settings without the target version\'s expectedRevision, like HTTP (D230, 23 §4)', async () => {
		const token = await createToken(ready.slug, adminHeaders, { permissions: ['config.write'] })
		const client = await connect(ready.slug, token.secret)
		try {
			const changeSetId = (await tool(client, 'open_change_set', { title: 'D230 衝突', targetBranch: 'dev' })).body.changeSet.id as string
			const ours = await tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'enable_module', module: 'api' } })
			expect(ours.isError, JSON.stringify(ours.body)).toBe(false)
			// 有人直接在目標分支改了同一個資源，內容不同。
			const work = ready.remote.workTree
			git(work, 'fetch', '-q', 'origin')
			git(work, 'checkout', '-q', '-B', 'dev', 'origin/dev')
			const settings = JSON.parse(git(work, 'show', 'HEAD:.specdesk/workspace.json')) as Record<string, unknown>
			await writeFile(join(work, '.specdesk', 'workspace.json'), resourceJsonBytes({ ...settings, personalTokenElevatedPermissions: 'deny' }))
			git(work, 'commit', '-q', '-am', 'edit on the target branch')
			git(work, 'push', '-q', 'origin', 'dev')
			await getServerRuntime().fetcher.fetchNow(ready.projectId)
			expect((await tool(client, 'get_change_set', { changeSetId })).body.changeSet.conflicts).toEqual([{ path: 'workspace.json', kind: 'workspace', key: 'workspace' }])
			// 沒帶、或帶我方的舊 revision：拒絕，回傳衝突的診斷。
			for (const extra of [{}, { expectedRevision: ours.body.revision }]) {
				const refused = await tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'enable_module', module: 'ui' }, ...extra })
				expect(refused, JSON.stringify(extra)).toMatchObject({ isError: true, body: { code: 'workspace.revision_conflict' } })
			}
			expect((await tool(client, 'get_change_set', { changeSetId })).body.changeSet).toMatchObject({ writeSequence: 1, conflicts: [{ path: 'workspace.json' }] })
			// 讀目標分支的版本、帶它的 revision：解決衝突。
			const target = await tool(client, 'get_change_set_workspace_settings', { changeSetId })
			expect(target.body.workspace).toMatchObject({ state: 'valid', settings: { personalTokenElevatedPermissions: 'deny' } })
			const resolved = await tool(client, 'update_workspace_settings', { changeSetId, change: { op: 'enable_module', module: 'ui' }, expectedRevision: target.body.workspace.revision })
			expect(resolved).toMatchObject({ isError: false, body: { written: true, changeSet: { writeSequence: 2, conflicts: [] } } })
			await tool(client, 'abandon_change_set', { changeSetId })
		}
		finally { await client.close() }
	})

	// P1-03（24 §1、D9、D67、D122、D250）：Agent 透過 MCP 批次寫入語意節點、用聚焦的工具讀回；Workbench 透過 HTTP 讀同一份內容，
	// 沒有 HTTP 的寫入路由；沒有 `semantic.write` 的 token 看不到寫入工具。
	it('lets an Agent write semantic nodes in one batch with aliases and read them back through MCP; the Workbench reads them over HTTP (P1-03)', async () => {
		const pm = await member(ready, ['pm'])
		const writer = await createToken(ready.slug, pm.headers, { permissions: ['semantic.write'] })
		const reader = await createToken(ready.slug, adminHeaders, { permissions: ['config.write'] })
		const client = await connect(ready.slug, writer.secret)
		const readerClient = await connect(ready.slug, reader.secret)
		try {
			expect(await toolNames(client)).toEqual(expect.arrayContaining(['write_semantic_nodes', 'get_semantic_outline', 'get_semantic_node', 'search_semantic_nodes']))
			const readerTools = await toolNames(readerClient)
			expect(readerTools).toEqual(expect.arrayContaining(['get_semantic_outline', 'get_semantic_node', 'search_semantic_nodes', 'validate_change_set']))
			expect(readerTools).not.toContain('write_semantic_nodes')

			const changeSetId = (await tool(client, 'open_change_set', { title: '語意規格' })).body.changeSet.id as string
			const steps = { when: [{ text: [{ text: '送出表單' }] }], then: [{ text: [{ text: '看到結果' }] }] }
			const written = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '表單', summary: '送出表單' } },
				{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '標題必填' } },
				{ op: 'create', kind: 'scenario', data: { title: '送出', ...steps, demonstrates: ['tmp:r'] } },
			] })
			expect(written, JSON.stringify(written.body)).toMatchObject({ isError: false, body: { written: true, changeSet: { writeSequence: 1 }, aliases: { 'tmp:f': expect.any(String), 'tmp:r': expect.any(String) } } })
			expect(written.body.validation).toEqual([])
			const featureId = written.body.aliases['tmp:f'] as string
			const ruleId = written.body.aliases['tmp:r'] as string

			const outline = await tool(client, 'get_semantic_outline', { at: { changeSetId }, kinds: ['feature'] })
			expect(outline.body.entries).toEqual([expect.objectContaining({ id: featureId, title: '表單', rules: [{ id: ruleId, revision: expect.any(String), rank: expect.any(String), statement: '標題必填' }] })])
			const node = await tool(readerClient, 'get_semantic_node', { at: { changeSetId }, id: ruleId })
			expect(node).toMatchObject({ isError: false, body: { node: { kind: 'rule', id: ruleId, data: { parent: featureId, statement: [{ text: '標題必填' }] } }, resource: { kind: 'rule', id: ruleId } } })
			expect((await tool(client, 'search_semantic_nodes', { at: { changeSetId }, query: '送出' })).body.matches.map((match: Json) => match.kind)).toEqual(['feature', 'scenario'])

			// Workbench 的 HTTP 讀取：同一個服務、同一份內容；沒有寫入的路由（D9）。
			const http = await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/semantic?kinds=feature`, adminHeaders)
			expect(http.status).toBe(200)
			expect(http.body).toEqual(outline.body)
			expect((await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/semantic/nodes/${ruleId}`, adminHeaders)).body).toEqual(node.body)
			// `?at=base`（只有 HTTP，Workbench 的「改了哪裡」）：這條 Rule 是這個變更集加的，base 沒有；其他 at 拒絕。
			expect((await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/semantic/nodes/${ruleId}?at=base`, adminHeaders))).toMatchObject({ status: 404, body: { code: 'semantic.node_not_found' } })
			expect((await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/semantic/nodes/${ruleId}?at=head`, adminHeaders))).toMatchObject({ status: 400, body: { code: 'semantic.invalid_query' } })
			expect((await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/semantic/search?q=${encodeURIComponent('送出')}&kinds=scenario`, adminHeaders)).body.matches).toHaveLength(1)
			expect((await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/semantic?limit=0`, adminHeaders))).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			expect((await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/semantic/nodes/${generateUuidV7()}`, adminHeaders))).toMatchObject({ status: 404, body: { code: 'semantic.node_not_found' } })

			// 寫入被拒的計數表（D283、D462）：服務拒絕的寫入照頂層代碼和診斷碼計數；輸入檢查和權限的拒絕不算。
			// 同一個專案的其他測試也會被拒，所以比較前後的差。
			const countedWrites = async () => new Map((await settledRejectionReport()).writes.filter(row => row.project.id === ready.projectId).flatMap(row => [[row.code, row.count] as const, ...row.details.map(item => [`${row.code} ${item.code}`, item.count] as const)]))
			const countsBefore = await countedWrites()
			// 移動 Rule 到新的 Feature（同一批用代號），ID 不變；沒帶 expectedRevisions 時整批拒絕。
			const move = [
				{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: '另一個', summary: 'g' } },
				{ op: 'move', id: ruleId, parent: 'tmp:g' },
			]
			expect(await tool(client, 'write_semantic_nodes', { changeSetId, operations: move })).toMatchObject({ isError: true, body: { code: 'semantic.revision_conflict', diagnostics: [{ code: 'semantic.expected_revision_required' }] } })
			// F-01 驗收 (6)：批次寫入沒有 `owner` 參數，也不接受呼叫端寫的 `rank`（位置用 `place`，24 §1 的推得）；輸入檢查就拒絕。
			expect(await tool(client, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'create', kind: 'rule', owner: featureId, data: { statement: '舊的寫法' } }] })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(client, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'move', id: ruleId, to: featureId }] })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(client, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'create', kind: 'rule', data: { parent: featureId, rank: 'a2', statement: '自己寫 rank' } }] })).toMatchObject({ isError: true, body: { code: 'semantic.invalid_node', diagnostics: [{ code: 'semantic.rank_assigned_by_tool', path: '/operations/0/data/rank' }] } })
			const moved = await tool(client, 'write_semantic_nodes', { changeSetId, operations: move, expectedRevisions: { [ruleId]: node.body.resource.revision } })
			expect(moved, JSON.stringify(moved.body)).toMatchObject({ isError: false, body: { written: true, changeSet: { writeSequence: 2 }, operations: [{ op: 'create' }, { op: 'move', kind: 'rule', id: ruleId }] } })
			expect((await tool(client, 'get_semantic_node', { at: { changeSetId }, id: ruleId })).body.node.data).toMatchObject({ parent: moved.body.aliases['tmp:g'] })
			// 代號沒有定義：整批拒絕；超過上限的批次在輸入檢查就拒絕。
			expect(await tool(client, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'relate', id: 'tmp:nowhere', relation: 'motivates', add: [featureId] }] })).toMatchObject({ isError: true, body: { code: 'semantic.invalid_batch', diagnostics: [{ code: 'semantic.alias_undefined', path: '/operations/0/id' }] } })
			// expectedRevisions 指到不存在的 ID：頂層是 semantic.invalid_batch，但診斷只有「找不到」，不算進被拒的計數（D480）。
			expect(await tool(client, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'create', kind: 'feature', data: { title: '不寫入', summary: 'x' } }], expectedRevisions: { '0193a1b2-0000-7000-8000-000000000000': 'r' } })).toMatchObject({ isError: true, body: { code: 'semantic.invalid_batch', diagnostics: [{ code: 'semantic.node_not_found', path: '/expectedRevisions/0193a1b2-0000-7000-8000-000000000000' }] } })
			const many = Array.from({ length: 201 }, () => ({ op: 'delete', id: featureId }))
			expect(await tool(client, 'write_semantic_nodes', { changeSetId, operations: many })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })

			// 沒有 semantic.write 的 token 呼叫寫入工具：和服務一樣的權限拒絕。
			expect(await tool(readerClient, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'delete', id: featureId }], expectedRevisions: {} })).toMatchObject({ isError: true, body: { code: 'auth.scope_denied', requiredKeys: ['semantic.write'] } })
			const countsAfter = await countedWrites()
			const added = [...countsAfter].filter(([key, count]) => count !== (countsBefore.get(key) ?? 0)).map(([key, count]) => [key, count - (countsBefore.get(key) ?? 0)] as const).sort(([left], [right]) => left < right ? -1 : 1)
			expect(added).toEqual([
				['semantic.invalid_batch', 1],
				['semantic.invalid_batch semantic.alias_undefined', 1],
				['semantic.invalid_node', 1],
				['semantic.invalid_node semantic.rank_assigned_by_tool', 1],
				['semantic.revision_conflict', 1],
				['semantic.revision_conflict semantic.expected_revision_required', 1],
			])
			const detail = await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}`, adminHeaders)
			expect(detail.body.changeSet).toMatchObject({ writeSequence: 2, authors: [{ accountId: pm.id, via: `agent-token:${writer.id}`, categories: ['semantic'] }] })

			// P1-04（D110）：目標不存在的引用照樣寫得進去；validate 回報 error（merge 會被擋），MCP 和 HTTP 是同一份結果。
			expect((await tool(readerClient, 'validate_change_set', { changeSetId })).body).toEqual({ diagnostics: [], summary: { errors: 0, warnings: 0, advisories: 0 }, mergeBlocked: false, base: expect.stringMatching(/^[0-9a-f]{40}$/u), preExisting: { errors: 0, warnings: 0, advisories: 0 }, checks: { complete: true, total: 0, done: 0, running: 0, queued: 0, unavailable: 0, skipped: 0, open: [] } })
			expect((await tool(readerClient, 'validate_change_set', { changeSetId, wait: true })).body).toMatchObject({ checks: { complete: true } })
			const missing = generateUuidV7()
			const dangling = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '懸空', ...steps, demonstrates: [missing] } }] })
			// 24 §1：寫入成功，其他檢查結果附在回應的診斷裡（只看這一批寫到的資源）。
			expect(dangling, JSON.stringify(dangling.body)).toMatchObject({ isError: false, body: { written: true, validation: [{ level: 'error', code: 'validation.target_missing', target: missing, path: '/demonstrates/0' }] } })
			const validation = await tool(readerClient, 'validate_change_set', { changeSetId })
			expect(validation).toMatchObject({ isError: false, body: { mergeBlocked: true, summary: { errors: 1, warnings: 0, advisories: 0 }, preExisting: { errors: 0, warnings: 0, advisories: 0 }, diagnostics: [{ level: 'error', code: 'validation.target_missing', target: missing, path: '/demonstrates/0', file: `semantic/scenarios/${dangling.body.aliases['tmp:s']}.json`, resource: { kind: 'scenario', id: dangling.body.aliases['tmp:s'], title: '懸空' } }] } })
			// 這個變更集造成的診斷不標 preExisting（base 上同樣的檢查沒有它）。
			expect(validation.body.diagnostics[0]).not.toHaveProperty('preExisting')
			expect((await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/validation`, adminHeaders)).body).toEqual(validation.body)
			await tool(client, 'abandon_change_set', { changeSetId })
		}
		finally {
			await client.close()
			await readerClient.close()
		}
	})

	// P1-13（21 §5、24 §1、D147）：變更集撰寫期間，Agent 透過 MCP、Workbench 透過 HTTP 隨時查語意 diff 和 Impact，是同一份結果；
	// 所有成員都看得到（D122）。diff 和 Impact 的規則在 impact.test.ts，接線和各種情況在 platform-projects-impact.test.ts。
	it('tells no first value from one nobody wrote, reads per, outside and whenExists back as they are written, and refuses claims, mustRun and outside: increasing (17 §9.1, §9.4)', async () => {
		const pm = await member(ready, ['pm'])
		const client = await connect(ready.slug, (await createToken(ready.slug, pm.headers, { permissions: ['semantic.write'] })).secret)
		try {
			const changeSetId = (await tool(client, 'open_change_set', { title: '狀態模型' })).body.changeSet.id as string
			const noun = (key: string, data: Json) => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key} 的定義`, type: { type: 'integer', min: '0', optional: true }, ...data } })
			const written = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [
				{ op: 'create', kind: 'noun', alias: 'tmp:boxId', data: { key: 'boxId', title: '盒號', definition: '哪一個盒子', type: { type: 'text' } } },
				{ op: 'create', kind: 'lifecycle', alias: 'tmp:box', data: { subject: { title: '盒子', summary: '開和關' }, per: { nounId: 'boxId' }, root: 'box', machines: { box: { kind: 'fsm', initial: 'shut', states: { shut: { on: { lift: 'open' } }, open: {} }, events: { lift: {} } } } } },
				noun('noValue', { initial: null, per: { lifecycleId: 'tmp:box' } }), noun('notWritten', {}), noun('three', { initial: '3', per: 'system' }), noun('outsideFree', { outside: 'free' }),
				{ op: 'create', kind: 'operation', alias: 'tmp:makeBox', data: { key: 'makeBox', title: '做盒子', params: ['boxId'], outcomes: [
					{ key: 'made', code: 'MADE', title: '做好了', kind: 'success', creates: 'tmp:box', whenExists: 'exists', changes: ['noValue', 'notWritten', 'three'] },
					{ key: 'exists', code: 'EXISTS', title: '已經有了', kind: 'failure' },
				] } },
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '盒子', summary: '做盒子' } },
			] })
			expect(written, JSON.stringify(written.body)).toMatchObject({ isError: false, body: { written: true } })
			expect(written.body.validation.filter((item: Json) => item.level === 'error')).toEqual([])
			const ids = written.body.aliases as Record<string, string>
			const node = async (key: string) => (await tool(client, 'get_semantic_node', { at: { changeSetId }, id: ids[`tmp:${key}`]! })).body
			const noValue = await node('noValue')
			expect(noValue.node.data).toMatchObject({ initial: null, per: { lifecycleId: ids['tmp:box'] } })
			expect(noValue).not.toHaveProperty('initialUnknown')
			const notWritten = await node('notWritten')
			expect(notWritten.initialUnknown).toBe(true)
			expect(notWritten.node.data).not.toHaveProperty('initial')
			const three = await node('three')
			expect(three.node.data).toMatchObject({ initial: '3', per: 'system' })
			expect(three).not.toHaveProperty('initialUnknown')
			const outside = await node('outsideFree')
			expect(outside.node.data.outside).toBe('free')
			expect(outside).not.toHaveProperty('initialUnknown')
			expect((await node('box')).node.data.per).toEqual({ nounId: { id: ids['tmp:boxId'], key: 'boxId' } })
			expect((await node('makeBox')).node.data.outcomes[0].whenExists).toBe('exists')

			const refused = async (operation: Json) => {
				const { isError, body } = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [operation] })
				return [isError, body.diagnostics.map((item: Json) => item.code)]
			}
			const rule = (data: Json) => ({ op: 'create', kind: 'rule', data: { parent: ids['tmp:f'], statement: '不會是負的', ...data } })
			expect(await refused(rule({ expression: { claims: { a: { kind: 'invariant', assert: { op: 'isPresent', args: [{ noun: 'three' }] } } } } }))).toEqual([true, ['semantic.not_supported_yet']])
			expect(await refused(rule({ anchors: [{ operationId: 'makeBox', kind: 'mustRun' }] }))).toEqual([true, ['semantic.not_supported_yet']])
			expect(await refused(noun('counter', { outside: 'increasing' }))).toEqual([true, ['semantic.not_supported_yet']])
		}
		finally { await client.close() }
	}, 60_000)

	it('serves the semantic diff and the impact of a change set through MCP and the same body over HTTP (P1-13)', async () => {
		const pm = await member(ready, ['pm'])
		const writer = await createToken(ready.slug, pm.headers, { permissions: ['semantic.write'] })
		const reader = await createToken(ready.slug, adminHeaders, { permissions: [] })
		const client = await connect(ready.slug, writer.secret)
		const readerClient = await connect(ready.slug, reader.secret)
		try {
			expect(await toolNames(readerClient)).toEqual(expect.arrayContaining(['get_changes', 'get_impact']))
			const changeSetId = (await tool(client, 'open_change_set', { title: 'Impact' })).body.changeSet.id as string
			const steps = { when: [{ text: [{ text: '送出' }] }], then: [{ text: [{ text: '看到' }] }] }
			const written = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '表單', summary: '送出表單' } },
				{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '標題必填' } },
				{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '送出', ...steps, demonstrates: ['tmp:r'] } },
			] })
			const [featureId, ruleId, scenarioId] = (['tmp:f', 'tmp:r', 'tmp:s'] as const).map(alias => written.body.aliases[alias] as string)

			const changes = await tool(readerClient, 'get_changes', { changeSetId })
			expect(changes.isError).toBe(false)
			expect(changes.body.nodes.map((node: Json) => [node.id, node.status, node.title]).sort()).toEqual([[featureId, 'added', '表單'], [ruleId, 'added', '標題必填'], [scenarioId, 'added', '送出']].sort())
			expect((await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/changes`, adminHeaders)).body).toEqual(changes.body)
			const paged = await tool(readerClient, 'get_changes', { changeSetId, limit: 2 })
			expect(paged.body).toMatchObject({ total: 3, nodes: [expect.anything(), expect.anything()], nextCursor: expect.any(String) })
			expect((await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/changes?limit=2`, adminHeaders)).body).toEqual(paged.body)
			const rest = await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/changes?limit=2&cursor=${encodeURIComponent(paged.body.nextCursor)}`, adminHeaders)
			expect(rest.body).toEqual({ ...changes.body, nodes: changes.body.nodes.slice(2) })
			expect(await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/changes?limit=0`, adminHeaders)).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })

			const impact = await tool(readerClient, 'get_impact', { changeSetId })
			expect(impact).toMatchObject({ isError: false, body: { base: changes.body.base, head: changes.body.head, affected: [{ id: scenarioId, kind: 'scenario', category: 'semantic', changed: true, via: [{ changed: ruleId, relation: 'demonstrates' }] }], unknownRefs: [] } })
			expect((await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/impact`, adminHeaders)).body).toEqual(impact.body)
			const refs = await tool(readerClient, 'get_impact', { changeSetId, refs: [featureId, ruleId] })
			expect(refs.body).toMatchObject({ base: null, affected: [{ id: scenarioId }] })
			expect((await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/impact?refs=${featureId},${ruleId}`, adminHeaders)).body).toEqual(refs.body)

			// refs 和 base 擇一；base 要是這個專案裡的 commit。
			expect(await tool(readerClient, 'get_impact', { changeSetId, refs: [ruleId], base: changes.body.base })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/impact?refs=${ruleId}&base=${changes.body.base}`, adminHeaders)).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			expect(await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}/changes?base=main`, adminHeaders)).toMatchObject({ status: 400, body: { code: 'change_set.invalid_base' } })
			expect(await tool(readerClient, 'get_changes', { changeSetId, base: 'f'.repeat(40) })).toMatchObject({ isError: true, body: { code: 'change_set.invalid_base' } })
			await tool(client, 'abandon_change_set', { changeSetId })
		}
		finally {
			await client.close()
			await readerClient.close()
		}
	})

	// P1-08（24 §1「範例資料的寫入工具」、D91、D122、D58、D110）：只有 `fixture.write` 的 token 看得到範例資料的寫入工具；Scenario
	// 用 `fixtures` 引用範例資料，範例資料軟刪除後 validate 只警告。
	it('lets an Agent write example data through its own tools and a Scenario refer to it; a deleted dataset only warns (P1-08)', async () => {
		const qa = await member(ready, ['qa'])
		const writer = await createToken(ready.slug, qa.headers, { permissions: ['fixture.write', 'semantic.write'] })
		const semanticOnly = await createToken(ready.slug, qa.headers, { permissions: ['semantic.write'] })
		const client = await connect(ready.slug, writer.secret)
		const semanticClient = await connect(ready.slug, semanticOnly.secret)
		try {
			expect(await toolNames(client)).toEqual(expect.arrayContaining(['create_fixture', 'update_fixture', 'delete_fixture', 'restore_fixture', 'list_fixtures', 'get_fixture']))
			const semanticTools = await toolNames(semanticClient)
			expect(semanticTools).toEqual(expect.arrayContaining(['list_fixtures', 'get_fixture']))
			expect(semanticTools).not.toContain('create_fixture')

			const changeSetId = (await tool(client, 'open_change_set', { title: '範例資料' })).body.changeSet.id as string
			const created = await tool(client, 'create_fixture', { changeSetId, name: '三個專案', value: [{ slug: 'a' }, { slug: 'b' }, { slug: 'c' }] })
			expect(created, JSON.stringify(created.body)).toMatchObject({ isError: false, body: { written: true, fixture: { name: '三個專案', deleted: false } } })
			const fixtureId = created.body.fixture.id as string
			expect(await tool(client, 'create_fixture', { changeSetId, name: 'x', value: 1, partitionId: generateUuidV7() })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(semanticClient, 'create_fixture', { changeSetId, name: 'x', value: 1 })).toMatchObject({ isError: true, body: { code: 'auth.scope_denied', requiredKeys: ['fixture.write'] } })

			const steps = { given: [{ text: [{ text: '有三個專案' }] }], when: [{ text: [{ text: '打開列表' }] }], then: [{ text: [{ text: '看到三個' }] }] }
			const written = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '專案列表', summary: '列出專案' } },
				{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '列出', ...steps, demonstrates: ['tmp:f'], fixtures: [fixtureId] } },
			] })
			expect(written, JSON.stringify(written.body)).toMatchObject({ isError: false, body: { written: true, validation: [] } })
			const scenarioId = written.body.aliases['tmp:s'] as string
			const read = await tool(semanticClient, 'get_fixture', { at: { changeSetId }, fixtureId })
			expect(read.body).toMatchObject({ fixture: { id: fixtureId, value: [{ slug: 'a' }, { slug: 'b' }, { slug: 'c' }] }, referencedBy: [{ kind: 'scenario', id: scenarioId, path: '/fixtures/0' }] })

			const deleted = await tool(client, 'delete_fixture', { changeSetId, fixtureId, expectedRevision: read.body.fixture.revision })
			expect(deleted).toMatchObject({ isError: false, body: { fixture: { id: fixtureId, deleted: true } } })
			expect((await tool(client, 'list_fixtures', { at: { changeSetId } })).body.fixtures).toEqual([])
			const validation = await tool(semanticClient, 'validate_change_set', { changeSetId })
			expect(validation.body).toMatchObject({ mergeBlocked: false, summary: { errors: 0, warnings: 1 }, diagnostics: [{ level: 'warning', code: 'validation.target_deleted', target: fixtureId, path: '/fixtures/0' }] })
			const detail = await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}`, adminHeaders)
			expect(detail.body.changeSet.authors).toEqual([expect.objectContaining({ accountId: qa.id, categories: ['semantic', 'fixture'].sort() })])
			await tool(client, 'abandon_change_set', { changeSetId })
		}
		finally {
			await client.close()
			await semanticClient.close()
		}
	})

	// P1-22（24 §1「衍生的 Scenario」、11 §7.5、D122）：所有成員都能用；依 Lifecycle 和覆蓋方式回傳衍生的 Scenario 和測試路徑，不寫入
	// 任何資源；在模型上重放一串事件。規則在 derived-paths.test.ts。
	it('derives Scenarios and test paths from a Lifecycle and replays events on it through MCP, writing nothing (P1-22)', async () => {
		const pm = await member(ready, ['pm'])
		const writer = await createToken(ready.slug, pm.headers, { permissions: ['semantic.write'] })
		const reader = await createToken(ready.slug, adminHeaders, { permissions: [] })
		const client = await connect(ready.slug, writer.secret)
		const readerClient = await connect(ready.slug, reader.secret)
		try {
			expect(await toolNames(readerClient)).toEqual(expect.arrayContaining(['get_derived_scenarios', 'replay_event_path']))
			const changeSetId = (await tool(client, 'open_change_set', { title: '衍生' })).body.changeSet.id as string
			const door = {
				subject: { title: '門', summary: '開、關、敲門' },
				model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened', knock: 'closed' } }, opened: { on: { close: 'closed' } } } },
				events: { open: { title: '開門' }, close: { title: '關門' }, knock: { title: '敲門' } },
				states: { closed: { narrative: '門是關的' }, opened: { narrative: '門是開的' } },
			}
			// MCP 寫 key 檢視（11 §7.2、F-04b）；讀回來的 key 檢視每個元素帶 `id`。
			const written = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(door) }] })
			expect(written, JSON.stringify(written.body)).toMatchObject({ isError: false, body: { written: true } })
			const lifecycleId = written.body.aliases['tmp:l'] as string
			const view = (await tool(readerClient, 'get_semantic_node', { at: { changeSetId }, id: lifecycleId })).body.node.data as { machines: { door: { id: string; events: Record<string, { id: string }> } } }
			const ev = (key: string) => view.machines.door.events[key]!.id
			const ref = (key: string) => ({ id: ev(key), key })
			const tag = (...keys: string[]) => lifecyclePathTag(lifecycleId, keys.map(ev))
			const before = (await tool(readerClient, 'get_change_set', { changeSetId })).body.changeSet.writeSequence

			const derived = await tool(readerClient, 'get_derived_scenarios', { at: { changeSetId }, lifecycleId })
			expect(derived, JSON.stringify(derived.body)).toMatchObject({ isError: false, body: { lifecycle: { id: lifecycleId, title: '門', deleted: false }, coverage: 'effects', compact: false, status: 'complete', cases: 3, diagnostics: [] } })
			// 衍生路徑在 ID 名稱上算（D337），先後跟著隨機的元素 ID，所以不比先後；路徑的識別是 @spec:path: 的值（D348）。
			const scenarios = [
				{ id: tag('open', 'close'), tags: [`@spec:lifecycle:${lifecycleId}`, `@spec:path:${tag('open', 'close')}`], title: '關門', events: [ref('open'), ref('close')], given: ['opened'], then: ['closed'] },
				{ id: tag('knock'), tags: [`@spec:lifecycle:${lifecycleId}`, `@spec:path:${tag('knock')}`], title: '敲門', events: [ref('knock')], given: ['closed'], then: ['closed'] },
				{ id: tag('open'), tags: [`@spec:lifecycle:${lifecycleId}`, `@spec:path:${tag('open')}`], title: '開門', events: [ref('open')], given: ['closed'], then: ['opened'] },
			]
			expect(derived.body.scenarios).toHaveLength(3)
			expect(derived.body.scenarios).toEqual(expect.arrayContaining(scenarios))
			expect(derived.body.claim).toContain('not executed')
			expect(derived.body.file).toMatchObject({ name: `${lifecycleId}.derived.feature`, content: expect.stringContaining(`  @spec:path:${tag('knock')}\n  Scenario: 敲門\n    Given 門是關的\n    When 敲門\n    Then 門是關的\n`) })
			expect((await tool(readerClient, 'get_derived_scenarios', { at: { changeSetId }, lifecycleId, compact: true, language: 'zh-TW' })).body).toMatchObject({ compact: true, cases: 2, file: { content: expect.stringMatching(/^# language: zh-TW\n功能: 門\n/u) } })
			// 分頁、不附檔案（24 §1：考慮上下文大小）。
			const firstPage = await tool(readerClient, 'get_derived_scenarios', { at: { changeSetId }, lifecycleId, limit: 2, includeFile: false })
			expect(firstPage.body).toMatchObject({ cases: 3, file: null, nextCursor: expect.any(String) })
			expect(firstPage.body.scenarios.map((scenario: Json) => scenario.id)).toEqual(derived.body.scenarios.slice(0, 2).map((scenario: Json) => scenario.id))
			const lastPage = await tool(readerClient, 'get_derived_scenarios', { at: { changeSetId }, lifecycleId, limit: 2, cursor: firstPage.body.nextCursor })
			expect(lastPage.body.scenarios.map((scenario: Json) => scenario.id)).toEqual([derived.body.scenarios[2].id])
			expect(lastPage.body.nextCursor).toBeUndefined()
			expect(await tool(readerClient, 'get_derived_scenarios', { at: { changeSetId }, lifecycleId, limit: 0 })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(readerClient, 'get_derived_scenarios', { at: { changeSetId }, lifecycleId: generateUuidV7() })).toMatchObject({ isError: true, body: { code: 'gherkin.node_not_found' } })
			expect(await tool(readerClient, 'get_derived_scenarios', { at: { changeSetId }, lifecycleId, coverage: 'edges' })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })

			expect(await tool(readerClient, 'replay_event_path', { at: { changeSetId }, lifecycleId, events: ['open', 'close'] })).toMatchObject({ isError: false, body: { lifecycle: { id: lifecycleId }, status: 'walked', reached: ['closed'], findings: [] } })
			// 事件寫 key 或元素 ID 都可以；輸出的事件帶 `{ id, key }`（D342）。
			expect(await tool(readerClient, 'replay_event_path', { at: { changeSetId }, lifecycleId, events: [ev('open'), 'close'] })).toMatchObject({ isError: false, body: { status: 'walked', reached: ['closed'] } })
			expect(await tool(readerClient, 'replay_event_path', { at: { changeSetId }, lifecycleId, events: ['close'] })).toMatchObject({ isError: false, body: { status: 'blocked', blocked: { step: 0, event: ref('close'), at: ['closed'], enabled: expect.arrayContaining([ref('knock'), ref('open')]) } } })
			expect(await tool(readerClient, 'replay_event_path', { at: { changeSetId }, lifecycleId, events: ['x'.repeat(201)] })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(readerClient, 'replay_event_path', { at: { changeSetId }, lifecycleId, events: [] })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			// 11 §7.5：不儲存，讀取不產生寫入。
			expect((await tool(readerClient, 'get_change_set', { changeSetId })).body.changeSet.writeSequence).toBe(before)
			await tool(client, 'abandon_change_set', { changeSetId })
		}
		finally {
			await client.close()
			await readerClient.close()
		}
	})

	// P1-09（24 §1「主題的寫入工具」、D63、D64、D122、D147）：只有 `topic.write` 的 token 看得到主題的寫入工具；語意節點用
	// `derivedFrom` 指向主題；改主題不讓 derivedFrom 它的節點受影響。
	it('lets an Agent write topics through their own tools and semantic nodes name them in derivedFrom; a topic change affects nothing (P1-09)', async () => {
		const pm = await member(ready, ['pm'])
		const writer = await createToken(ready.slug, pm.headers, { permissions: ['topic.write', 'semantic.write'] })
		const semanticOnly = await createToken(ready.slug, pm.headers, { permissions: ['semantic.write'] })
		const client = await connect(ready.slug, writer.secret)
		const semanticClient = await connect(ready.slug, semanticOnly.secret)
		try {
			expect(await toolNames(client)).toEqual(expect.arrayContaining(['create_topic', 'update_topic', 'delete_topic', 'restore_topic', 'list_topics', 'get_topic']))
			const semanticTools = await toolNames(semanticClient)
			expect(semanticTools).toEqual(expect.arrayContaining(['list_topics', 'get_topic']))
			expect(semanticTools).not.toContain('create_topic')

			const changeSetId = (await tool(client, 'open_change_set', { title: '主題' })).body.changeSet.id as string
			const created = await tool(client, 'create_topic', { changeSetId, title: '專案收藏', summary: '收藏常用的專案', userStories: ['身為 PM，我想要收藏專案，以便快速打開'], links: ['https://example.com/research'] })
			expect(created, JSON.stringify(created.body)).toMatchObject({ isError: false, body: { written: true, topic: { title: '專案收藏', status: 'active', deleted: false } } })
			const topicId = created.body.topic.id as string
			expect(await tool(client, 'create_topic', { changeSetId, title: 'x', partitionId: generateUuidV7() })).toMatchObject({ isError: true, body: { code: 'malformed_payload' } })
			expect(await tool(client, 'create_topic', { changeSetId, title: 'a\nb' })).toMatchObject({ isError: true, body: { code: 'topic.invalid', diagnostics: [{ code: 'topic.invalid_value', path: '/title' }] } })
			expect(await tool(client, 'create_topic', { changeSetId, title: 'x', links: ['http://example.com'] })).toMatchObject({ isError: true, body: { code: 'topic.invalid', diagnostics: [{ code: 'topic.invalid_link', path: '/links/0' }] } })
			expect(await tool(semanticClient, 'create_topic', { changeSetId, title: 'x' })).toMatchObject({ isError: true, body: { code: 'auth.scope_denied', requiredKeys: ['topic.write'] } })

			const written = await tool(client, 'write_semantic_nodes', { changeSetId, operations: [
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '收藏', summary: '收藏專案', derivedFrom: [topicId] } },
			] })
			expect(written, JSON.stringify(written.body)).toMatchObject({ isError: false, body: { written: true, validation: [] } })
			const featureId = written.body.aliases['tmp:f'] as string
			const read = await tool(semanticClient, 'get_topic', { at: { changeSetId }, topicId })
			expect(read.body).toMatchObject({ topic: { id: topicId, summary: '收藏常用的專案', links: ['https://example.com/research'] }, derivedBy: [{ kind: 'feature', id: featureId, path: '/derivedFrom/0' }] })
			const archived = await tool(client, 'update_topic', { changeSetId, topicId, expectedRevision: read.body.topic.revision, status: 'archived', summary: null })
			expect(archived, JSON.stringify(archived.body)).toMatchObject({ isError: false, body: { topic: { status: 'archived' } } })
			expect((await tool(client, 'list_topics', { at: { changeSetId }, status: 'active' })).body.topics).toEqual([])
			// D147：改主題不讓 derivedFrom 它的 Feature 受影響，主題本身也不出現在受影響的清單裡。
			const impact = await tool(semanticClient, 'get_impact', { changeSetId, refs: [topicId] })
			expect(impact, JSON.stringify(impact.body)).toMatchObject({ isError: false, body: { affected: [], totalAffected: 0 } })
			const detail = await call('GET', `/api/projects/${ready.slug}/change-sets/${changeSetId}`, adminHeaders)
			expect(detail.body.changeSet.authors).toEqual([expect.objectContaining({ accountId: pm.id, categories: ['topic', 'semantic'] })])
			await tool(client, 'abandon_change_set', { changeSetId })
		}
		finally {
			await client.close()
			await semanticClient.close()
		}
	})

	// P1-10（24 §1 的 Review 工具、27 §2–§3、D122、D126）：Agent 透過 MCP 開留言串、回覆、標成 ready；resolve、dismiss 和改阻擋性不在
	// MCP，Agent token 透過 HTTP 也不行；人在 Workbench（HTTP）resolve。兩個介面回傳同樣的 body。
	it('lets an Agent open, reply to and mark review threads ready through MCP; people resolve them over HTTP (P1-10)', async () => {
		const pm = await member(ready, ['pm'])
		const agentToken = await createToken(ready.slug, pm.headers, { permissions: ['topic.write', 'semantic.write'] })
		const client = await connect(ready.slug, agentToken.secret)
		const bearer = { 'authorization': `Bearer ${agentToken.secret}`, 'content-type': 'application/json' }
		try {
			const names = await toolNames(client)
			expect(names).toEqual(expect.arrayContaining(['list_review_threads', 'get_review_thread', 'open_review_thread', 'reply_review_thread', 'mark_review_thread_ready']))
			expect(names.filter(name => /resolve|dismiss|blocking/u.test(name))).toEqual([])
			const changeSetId = (await tool(client, 'open_change_set', { title: '留言串' })).body.changeSet.id as string
			// 人在 Workbench 對整個變更集留言：預設是阻擋性。
			const opened = await call('POST', `/api/projects/${ready.slug}/review-threads`, pm.headers, { anchor: { changeSetId }, body: '方向要再討論' })
			expect(opened.status, JSON.stringify(opened.body)).toBe(201)
			expect(opened.body.thread).toMatchObject({ anchor: { changeSetId }, state: 'open', blocking: true, changeSetId })
			const threadId = opened.body.thread.id as string
			expect(await call('POST', `/api/projects/${ready.slug}/review-threads`, pm.headers, { anchor: { view: 'x' }, body: 'x' })).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			// Agent 開的不是阻擋性，要求阻擋性時拒絕。
			const byAgent = await tool(client, 'open_review_thread', { anchor: { changeSetId }, body: '我注意到還沒有 Scenario' })
			expect(byAgent, JSON.stringify(byAgent.body)).toMatchObject({ isError: false, body: { thread: { blocking: false, openedBy: { agent: true } }, message: { author: { agent: true, tokenName: 'Agent' } } } })
			expect(await tool(client, 'open_review_thread', { anchor: { changeSetId }, body: 'x', blocking: true })).toMatchObject({ isError: true, body: { code: 'review.blocking_not_allowed' } })
			const replied = await tool(client, 'reply_review_thread', { threadId, body: '已經拆成兩個 Feature' })
			expect(replied, JSON.stringify(replied.body)).toMatchObject({ isError: false, body: { message: { kind: 'comment', seen: { changeSetId } } } })
			expect((await tool(client, 'mark_review_thread_ready', { threadId, body: '請確認' })).body.thread.state).toBe('ready')
			// Agent token 透過 HTTP 也不能定案、改阻擋性。
			expect(await call('POST', `/api/projects/${ready.slug}/review-threads/${threadId}/resolve`, bearer, {})).toMatchObject({ status: 403, body: { code: 'review.agent_not_allowed' } })
			expect(await call('PATCH', `/api/projects/${ready.slug}/review-threads/${threadId}`, bearer, { blocking: false })).toMatchObject({ status: 403, body: { code: 'review.agent_not_allowed' } })
			// 發起人以外的人不能改阻擋性；PM（變更集還沒改到資源，D167 要 changeset.merge）不能定案，管理者可以。
			expect(await call('PATCH', `/api/projects/${ready.slug}/review-threads/${byAgent.body.thread.id}`, pm.headers, { blocking: true })).toMatchObject({ status: 403, body: { code: 'review.blocking_not_allowed' } })
			expect(await call('POST', `/api/projects/${ready.slug}/review-threads/${threadId}/resolve`, adminHeaders, { body: '接受' })).toMatchObject({ status: 200, body: { thread: { state: 'resolved' } } })
			const listed = await call('GET', `/api/projects/${ready.slug}/review-threads?changeSetId=${changeSetId}&states=resolved`, pm.headers)
			expect(listed.body.threads.map((thread: Json) => thread.id)).toEqual([threadId])
			expect((await call('GET', `/api/projects/${ready.slug}/review-threads?states=open,nope`, pm.headers)).status).toBe(400)
			const viaHttp = await call('GET', `/api/projects/${ready.slug}/review-threads/${threadId}`, pm.headers)
			expect(viaHttp.body.messages.map((message: Json) => [message.kind, message.state ?? null])).toEqual([['comment', null], ['comment', null], ['state', 'ready'], ['state', 'resolved']])
			expect((await tool(client, 'get_review_thread', { threadId })).body).toEqual(viaHttp.body)
			// 分頁的查詢參數：訊息依位置、列表依 ID；不合法的值回 400。
			const threadPath = `/api/projects/${ready.slug}/review-threads/${threadId}`
			const firstPage = await call('GET', `${threadPath}?limit=2`, pm.headers)
			expect([firstPage.body.messages.map((message: Json) => message.position), firstPage.body.nextCursor]).toEqual([[0, 1], '1'])
			const secondPage = await call('GET', `${threadPath}?cursor=1&limit=5`, pm.headers)
			expect([secondPage.body.messages.map((message: Json) => message.position), secondPage.body.nextCursor]).toEqual([[2, 3], undefined])
			expect((await tool(client, 'get_review_thread', { threadId, cursor: '1', limit: 5 })).body).toEqual(secondPage.body)
			expect(await call('GET', `${threadPath}?limit=0`, pm.headers)).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			expect(await call('GET', `${threadPath}?limit=abc`, pm.headers)).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			expect(await call('GET', `${threadPath}?cursor=x`, pm.headers)).toMatchObject({ status: 400, body: { code: 'review.invalid_input' } })
			const listPage = await call('GET', `/api/projects/${ready.slug}/review-threads?changeSetId=${changeSetId}&limit=1`, pm.headers)
			expect(listPage.body.threads).toHaveLength(1)
			const listRest = await call('GET', `/api/projects/${ready.slug}/review-threads?changeSetId=${changeSetId}&cursor=${listPage.body.nextCursor as string}`, pm.headers)
			expect([...listPage.body.threads, ...listRest.body.threads].map((thread: Json) => thread.id).sort()).toEqual([threadId, byAgent.body.thread.id].sort())
			expect(await call('GET', `/api/projects/${ready.slug}/review-threads?limit=-1`, pm.headers)).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			expect((await tool(client, 'list_review_threads', { changeSetId, blocking: false })).body.threads.map((thread: Json) => thread.id)).toEqual([byAgent.body.thread.id])
			await tool(client, 'abandon_change_set', { changeSetId })
		}
		finally {
			await client.close()
		}
	})
	// P1-10、29 §7：刪除專案時，資料庫裡進行中的留言串和訊息跟著刪掉（runtime 的 `deleteTables`）。
	it('deletes the review threads and their messages with the project through the runtime lifecycle (29 §7, P1-10)', async () => {
		const platformAdmin = await createPasswordAccount({ admin: true, accounts: await getAccountService() })
		const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
		const doomed = await createG0Project(services, { adminAccountId: admin.id, prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')) })
		try {
			const runtime = getServerRuntime()
			await runtime.fetcher.fetchNow(doomed.projectId)
			const owner = { kind: 'account' as const, accountId: admin.id }
			const changeSet = await runtime.changeSets.open(doomed.projectId, { title: '留言串' }, owner)
			const opened = await runtime.reviews.open(doomed.projectId, { anchor: { changeSetId: changeSet.id }, body: '整體' }, owner)
			await runtime.reviews.reply(doomed.projectId, opened.thread.id, { body: '補充' }, owner)
			const db = (await getPlatformDatabase()).db
			expect(await db.selectFrom('review_messages').select('id').where('project_id', '=', doomed.projectId).execute()).toHaveLength(2)
			const project = (await (await getProjectService()).findProject(doomed.projectId))!
			const operator = { kind: 'account' as const, accountId: platformAdmin.id }
			await runtime.lifecycle.archive(doomed.projectId, operator)
			await runtime.lifecycle.delete(doomed.projectId, { confirmName: project.name }, operator)
			expect(await db.selectFrom('review_threads').select('id').where('project_id', '=', doomed.projectId).execute()).toEqual([])
			expect(await db.selectFrom('review_messages').select('id').where('project_id', '=', doomed.projectId).execute()).toEqual([])
			expect(await (await getProjectService()).findProject(doomed.projectId)).toBeUndefined()
		}
		finally {
			await doomed.remote.dispose()
		}
	})

	// P1-12（24 §1「mention 成員或職責、讀取收件匣」、27 §5、D150）：Agent 透過 MCP 查 mention 的對象、留言時 mention、讀擁有者的收件匣；
	// 人在 Workbench（HTTP）讀收件匣、標成已讀，Agent token 透過 HTTP 也不能標。兩個介面回傳同樣的 body。
	it('lets an Agent mention members and roles and read its owner\'s inbox through MCP; people mark it read over HTTP (P1-12)', async () => {
		const pm = await member(ready, ['pm'])
		const qa = await member(ready, ['qa'])
		const agentToken = await createToken(ready.slug, pm.headers, { permissions: ['topic.write'] })
		const client = await connect(ready.slug, agentToken.secret)
		const bearer = { 'authorization': `Bearer ${agentToken.secret}`, 'content-type': 'application/json' }
		try {
			expect(await toolNames(client)).toEqual(expect.arrayContaining(['list_mention_targets', 'list_inbox']))
			const targets = (await tool(client, 'list_mention_targets')).body
			const qaRole = (targets.roles as Json[]).find(role => role.name === 'QA')!.roleId as string
			expect((targets.members as Json[]).map(item => item.accountId)).toEqual(expect.arrayContaining([pm.id, qa.id]))
			const changeSetId = (await tool(client, 'open_change_set', { title: 'mention' })).body.changeSet.id as string
			// Agent mention QA 職責和擁有者本人：兩個人都收到（Agent 寫的訊息照樣通知擁有者）。
			const opened = await tool(client, 'open_review_thread', { anchor: { changeSetId }, body: '請 QA 看一下', mentions: [{ roleId: qaRole }, { accountId: pm.id }] })
			expect(opened.body.notified).toEqual(expect.arrayContaining([pm.id, qa.id]))
			expect(opened, JSON.stringify(opened.body)).toMatchObject({ isError: false, body: { message:{ mentions: [{ roleId: qaRole, name: 'QA' }, { accountId: pm.id }] } } })
			const threadId = opened.body.thread.id as string
			expect(await tool(client, 'reply_review_thread', { threadId, body: 'x', mentions: [{ accountId: generateUuidV7() }] })).toMatchObject({ isError: true, body: { code: 'review.mention_not_found' } })
			expect(await call('POST', `/api/projects/${ready.slug}/review-threads/${threadId}/messages`, qa.headers, { body: 'x', mentions: [{ accountId: pm.id, roleId: qaRole }] })).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			// 每個入口都先去重複再算上限（審查發現：HTTP、MCP 的 schema 原本在去重複之前就限制 50 個）。
			const repeated = await call('POST', `/api/projects/${ready.slug}/review-threads/${threadId}/messages`, qa.headers, { body: '重複的只算一次', mentions: Array.from({ length: 55 }, () => ({ accountId: qa.id })) })
			expect(repeated, JSON.stringify(repeated.body)).toMatchObject({ status: 201, body: { message: { mentions: [{ accountId: qa.id }] }, notified: [] } })
			const distinct = Array.from({ length: 51 }, () => ({ accountId: generateUuidV7() }))
			expect(await call('POST', `/api/projects/${ready.slug}/review-threads/${threadId}/messages`, qa.headers, { body: 'x', mentions: distinct })).toMatchObject({ status: 400, body: { code: 'review.invalid_input' } })
			expect(await call('POST', `/api/projects/${ready.slug}/review-threads/${threadId}/messages`, qa.headers, { body: 'x', mentions: Array.from({ length: 1001 }, () => ({ accountId: qa.id })) })).toMatchObject({ status: 400, body: { code: 'malformed_payload' } })
			expect(await tool(client, 'reply_review_thread', { threadId, body: 'x', mentions: distinct })).toMatchObject({ isError: true, body: { code: 'review.invalid_input' } })
			expect(await tool(client, 'reply_review_thread', { threadId, body: 'x', mentions: Array.from({ length: 55 }, () => distinct[0]) })).toMatchObject({ isError: true, body: { code: 'review.mention_not_found' } })
			// QA 在 Workbench 讀收件匣、標成已讀。
			expect(await call('GET', `/api/projects/${ready.slug}/inbox/unread-count`, qa.headers)).toMatchObject({ status: 200, body: { unreadCount: 1 } })
			const qaInbox = await call('GET', `/api/projects/${ready.slug}/inbox?unread=true`, qa.headers)
			expect(qaInbox).toMatchObject({ status: 200, body: { unreadCount: 1, items: [{ reasons: { direct: false, roleIds: [qaRole] }, thread: { id: threadId }, message: { body: '請 QA 看一下' } }] } })
			expect(await call('POST', `/api/projects/${ready.slug}/inbox/mark`, qa.headers, { ids: [qaInbox.body.items[0].id] })).toMatchObject({ status: 200, body: { updated: 1, unreadCount: 0 } })
			expect(await call('POST', `/api/projects/${ready.slug}/inbox/mark`, qa.headers, { ids: ['x'], all: false })).toMatchObject({ status: 400 })
			// Agent 讀擁有者的收件匣（和 HTTP 同樣的 body），不能標成已讀。
			const viaHttp = await call('GET', `/api/projects/${ready.slug}/inbox`, pm.headers)
			expect(viaHttp.body).toMatchObject({ unreadCount: 1, items: [{ reasons: { direct: true, roleIds: [] } }] })
			expect((await tool(client, 'list_inbox')).body).toEqual(viaHttp.body)
			expect(await call('POST', `/api/projects/${ready.slug}/inbox/mark`, bearer, { all: true })).toMatchObject({ status: 403, body: { code: 'review.inbox_agent_not_allowed' } })
			expect(await call('POST', `/api/projects/${ready.slug}/inbox/mark`, pm.headers, { threadId })).toMatchObject({ status: 200, body: { updated: 1, unreadCount: 0 } })
			// 退回 open（D288）也可以帶 mention：MCP 和 HTTP 都一樣通知（審查發現 MCP 的 reopen 原本把 mentions 丟掉）。
			expect((await tool(client, 'mark_review_thread_ready', { threadId, body: '改好了' })).body.thread.state).toBe('ready')
			const reopenedByAgent = await tool(client, 'reopen_review_thread', { threadId, body: '還沒改完', mentions: [{ accountId: qa.id }] })
			expect(reopenedByAgent, JSON.stringify(reopenedByAgent.body)).toMatchObject({ isError: false, body: { thread: { state: 'open' }, notified: [qa.id], message: { kind: 'state', state: 'open', mentions: [{ accountId: qa.id }] } } })
			expect(await call('POST', `/api/projects/${ready.slug}/review-threads/${threadId}/ready`, pm.headers, { body: '改好了' })).toMatchObject({ status: 200, body: { thread: { state: 'ready' } } })
			const reopenedOverHttp = await call('POST', `/api/projects/${ready.slug}/review-threads/${threadId}/reopen`, pm.headers, { body: '還要再看', mentions: [{ accountId: qa.id }] })
			expect(reopenedOverHttp, JSON.stringify(reopenedOverHttp.body)).toMatchObject({ status: 200, body: { thread: { state: 'open' }, notified: [qa.id], message: { mentions: [{ accountId: qa.id }] } } })
			expect(await call('GET', `/api/projects/${ready.slug}/inbox/unread-count`, qa.headers)).toMatchObject({ status: 200, body: { unreadCount: 2 } })
			await tool(client, 'abandon_change_set', { changeSetId })
		}
		finally {
			await client.close()
		}
	})

	// P1-12、29 §7：刪除專案時，mention 和收件匣在它們指向的留言串之前刪掉（runtime 的 `deleteTables`，外鍵的順序）。
	it('deletes mentions and inbox items with the project through the runtime lifecycle (29 §7, P1-12)', async () => {
		const platformAdmin = await createPasswordAccount({ admin: true, accounts: await getAccountService() })
		const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
		const doomed = await createG0Project(services, { adminAccountId: admin.id, prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')) })
		try {
			const runtime = getServerRuntime()
			await runtime.fetcher.fetchNow(doomed.projectId)
			const owner = { kind: 'account' as const, accountId: admin.id }
			const other = await createPasswordAccount({ accounts: await getAccountService() })
			await (await getProjectService()).addMember(doomed.projectId, { accountId: other.id }, cli)
			const changeSet = await runtime.changeSets.open(doomed.projectId, { title: 'mention' }, owner)
			const opened = await runtime.reviews.open(doomed.projectId, { anchor: { changeSetId: changeSet.id }, body: '請看', mentions: [{ accountId: other.id }] }, owner)
			expect(opened.notified).toEqual([other.id])
			expect((await runtime.inbox.unreadCount(doomed.projectId, { kind: 'account', accountId: other.id })).unreadCount).toBe(1)
			const db = (await getPlatformDatabase()).db
			const project = (await (await getProjectService()).findProject(doomed.projectId))!
			const operator = { kind: 'account' as const, accountId: platformAdmin.id }
			await runtime.lifecycle.archive(doomed.projectId, operator)
			await runtime.lifecycle.delete(doomed.projectId, { confirmName: project.name }, operator)
			expect(await db.selectFrom('inbox_items').select('id').where('project_id', '=', doomed.projectId).execute()).toEqual([])
			expect(await db.selectFrom('review_mentions').select('thread_id').where('project_id', '=', doomed.projectId).execute()).toEqual([])
			expect(await (await getProjectService()).findProject(doomed.projectId)).toBeUndefined()
		}
		finally {
			await doomed.remote.dispose()
		}
	})
})
