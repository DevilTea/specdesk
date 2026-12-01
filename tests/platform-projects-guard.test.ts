import { existsSync } from 'node:fs'
import { readFile, realpath, rm } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import readResourceRoute from '../server/api/resources/[kind]/[key].get'
import signInRoute from '../server/api/auth/sign-in.post'
import sessionGetRoute from '../server/api/session.get'
import membersGetRoute from '../server/api/access/members.get'
import membersPostRoute from '../server/api/access/members.post'
import accessPresetsGetRoute from '../server/api/access-presets/index.get'
import accessPresetsPutRoute from '../server/api/access-presets/index.put'
import projectMcpRoute from '../server/routes/projects/[slug]/mcp'
import { cliActor } from '../src/cli/platform-database'
import { runAccessCommand } from '../src/cli/access'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, getPlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { accessStorePaths, resolveSpecdeskHome } from '../src/server/access/store'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { closeServerRuntime, getServerRuntime, startServerRuntime, transitionalProject } from '../src/server/runtime'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { getTokenService, resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { projectDataLayout } from '../src/server/projects/layout'
import { createG0Project, type G0Project } from './support/g0'
import { presetKeys, provisionToken, provisionTokenDetails } from './support/access'
import { addWorkspaceProjectMember, provisionAccount, signIn } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據：22 §1.1（專案管理才能管理成員和職責）、§1.2（token 的權限上限是本人在專案的職責；被移出專案時 token
// 失效）、29 §7（封存唯讀；刪除專案的資料、資料目錄）、§8、D185（設成唯讀之後不能再寫入）、D197（封存時只能縮減
// 存取）。過渡期的名冊（P0-07 之前）只能在這些規則裡面運作。和實際的伺服器一樣用平台資料庫查專案。

let root: string
let g0: G0Project
let server: Server
let origin: string
let database: TestDatabaseTarget
let projectId: string

function buildApp() {
	const app = createApp()
	app.use(createLoopbackGuardHandler({}))
	app.use(createAccessGuardHandler(() => transitionalProject().then(project => project.access())))
	const router = createRouter()
	router.get('/api/resources/:kind/:key', readResourceRoute)
	router.post('/api/auth/sign-in', signInRoute)
	router.get('/api/session', sessionGetRoute)
	router.get('/api/access/members', membersGetRoute)
	router.post('/api/access/members', membersPostRoute)
	router.get('/api/access-presets', accessPresetsGetRoute)
	router.put('/api/access-presets', accessPresetsPutRoute)
	router.use('/projects/:slug/mcp', projectMcpRoute)
	app.use(router)
	return app
}

beforeAll(async () => {
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	// P0-09：專案由 G0 建立（本機的 bare repo），Workspace 在資料目錄裡的 clone；還沒有依專案區分的路由服務它。
	g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }, {
		prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')),
	})
	root = await realpath(g0.workspaceRoot)
	startServerRuntime({ projects: getProjectService, devProject: g0.slug })
	server = createServer(toNodeListener(buildApp()))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	projectId = g0.projectId
})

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
	await rm(projectDataLayout(resolveSpecdeskHome(), g0.projectId).root, { recursive: true, force: true })
	await g0.remote.dispose()
})

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const read = (headers: Record<string, string>) => fetch(`${origin}/api/resources/workspace/workspace`, { headers })
const jsonHeaders = (cookie: Readonly<{ name: string; value: string }>) => ({ cookie: `${cookie.name}=${cookie.value}`, origin, 'content-type': 'application/json' })
const actorOf = (accountId: string) => ({ kind: 'account' as const, accountId })

const tokenOf = (accountId: string, type: 'agent' | 'personal' = 'personal') => getTokenService().then(tokens => tokens.create(projectId, { name: 'test', type, expiresAt: Date.now() + 86_400_000 }, actorOf(accountId)))

describe('roster administration and project tokens inside the project rules (P0-06, P0-07)', () => {
	it('lets only a project administrator administer the roster, whatever roster keys the person holds (22 §1.1)', async () => {
		const accounts = await getAccountService()
		// 名冊上是 Owner（有 members.manage），但在專案裡沒有任何職責。
		const manager = await provisionAccount(root, { nickname: 'roster-owner', preset: 'owner', accounts, project: false })
		await addWorkspaceProjectMember(root, manager.id, { accounts })
		const cookie = await signIn(origin, manager)
		const headers = jsonHeaders(cookie)
		const session = await (await fetch(`${origin}/api/session`, { headers })).json() as { member: { keys: string[] } }
		expect(session.member.keys).not.toContain('members.manage')
		expect(await (await fetch(`${origin}/api/access/members`, { headers })).json()).toMatchObject({ code: 'auth.scope_denied' })
		const added = await fetch(`${origin}/api/access/members`, { method: 'POST', headers, body: JSON.stringify({ nickname: 'minted-bot', kind: 'agent', keys: presetKeys('editor', 'agent') }) })
		// 名冊的 members.manage 只在有 project.admin 時生效，所以缺的是它。
		expect(added.status).toBe(403)
		expect(await added.json()).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['members.manage'] })
		// 給了「專案管理」之後才能管理名冊。
		await addWorkspaceProjectMember(root, manager.id, { accounts, templates: ['project-admin'] })
		expect((await (await fetch(`${origin}/api/session`, { headers })).json() as { member: { keys: string[] } }).member.keys).toContain('members.manage')
		const allowed = await fetch(`${origin}/api/access/members`, { method: 'POST', headers, body: JSON.stringify({ nickname: 'minted-bot', kind: 'agent', keys: presetKeys('editor', 'agent') }) })
		expect(allowed.status).toBe(201)
		// 名冊的 Agent 成員沒有任何憑證（P0-07）：Agent 用擁有者在專案建立的 Agent token。
		const credential = (await tokenOf(manager.id, 'agent')).secret
		expect((await read(bearer(credential))).status).toBe(200)
		// P0-06 的過渡期例外拿掉了：發 token 的人被移出專案之後，他的 token 一起失效（22 §1.2）。
		await addWorkspaceProjectMember(root, (await provisionAccount(root, { nickname: 'keeper', preset: 'owner', accounts })).id, { accounts, templates: ['project-admin'] })
		await (await getProjectService()).removeMember(projectId, manager.id, cliActor())
		expect((await read({ cookie: headers.cookie })).status).toBe(403)
		expect((await read(bearer(credential))).status).toBe(401)
	})

	it('ends a member\'s tokens when they are removed, and re-adding them brings none back (22 §1.2)', async () => {
		const issued = await provisionTokenDetails(root, { nickname: 'come-back', kind: 'agent', preset: 'viewer' })
		expect((await read(bearer(issued.token))).status).toBe(200)
		const projects = await getProjectService()
		await projects.removeMember(projectId, issued.accountId, cliActor())
		expect((await read(bearer(issued.token))).status).toBe(401)
		await projects.addMember(projectId, { accountId: issued.accountId }, cliActor())
		expect((await read(bearer(issued.token))).status).toBe(401)
		// 重新加入之後建立的 token 照常能用。
		expect((await read(bearer((await tokenOf(issued.accountId, 'agent')).secret))).status).toBe(200)
	})
})

describe('no write lands once the project is archived (D185, D197)', () => {
	it('refuses a write whose body arrives after the archive commits', async () => {
		const accounts = await getAccountService()
		const owner = await provisionAccount(root, { nickname: 'slow-writer', preset: 'owner', admin: true, accounts })
		const cookie = await signIn(origin, owner)
		const cookieHeader = `${cookie.name}=${cookie.value}`
		const presetsFile = join(root, 'access-presets.json')
		await fetch(`${origin}/api/access-presets`, { method: 'PUT', headers: { cookie: cookieHeader, origin, 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: null, presets: [] }) })
		const revision = (await (await fetch(`${origin}/api/access-presets`, { headers: { cookie: cookieHeader } })).json() as { revision: string }).revision
		expect(revision).toBeTruthy()
		const before = await readFile(presetsFile, 'utf8')
		const body = JSON.stringify({ expectedRevision: revision, presets: [{ id: 'sneaked-in', name: 'Sneaked in after archive', keys: ['workspace.read'] }] })
		const url = new URL(`${origin}/api/access-presets`)
		const outcome = await new Promise<Readonly<{ status: number; text: string }>>((resolve, reject) => {
			const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: 'PUT', headers: { cookie: cookieHeader, origin, 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
				let text = ''
				res.on('data', (chunk: Buffer) => { text += chunk.toString() })
				res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
			})
			req.on('error', reject)
			// 標頭先送出（請求一開始的狀態檢查看到的是還沒封存），body 等封存完成才送。
			req.flushHeaders()
			setTimeout(() => {
				getServerRuntime().lifecycle.archive(projectId, actorOf(owner.id))
					.then(() => req.end(body), reject)
			}, 300)
		})
		expect(outcome.status, outcome.text).toBe(409)
		expect(JSON.parse(outcome.text)).toMatchObject({ code: 'project.archived' })
		expect(await readFile(presetsFile, 'utf8')).toBe(before)
		await getServerRuntime().lifecycle.unarchive(projectId, actorOf(owner.id))
	})

	it('still lets an archived project reduce access: revoke tokens and remove members, but not add or issue tokens (D197)', async () => {
		const accounts = await getAccountService()
		const owner = await provisionAccount(root, { nickname: 'archivist', preset: 'owner', admin: true, accounts })
		const leaver = await provisionAccount(root, { nickname: 'archived-leaver', preset: 'viewer', accounts })
		const agent = await provisionTokenDetails(root, { nickname: 'archived-agent', kind: 'agent', preset: 'editor' })
		await getServerRuntime().lifecycle.archive(projectId, actorOf(owner.id))
		const cookie = await signIn(origin, owner)
		const headers = jsonHeaders(cookie)
		// token 仍然能讀（29 §7），但不能發新的；擁有者自己可以撤銷（D197）。
		expect((await read(bearer(agent.token))).status).toBe(200)
		await expect(tokenOf(agent.accountId, 'agent')).rejects.toMatchObject({ code: 'project.archived' })
		expect(await (await getTokenService()).revoke(projectId, agent.tokenId, actorOf(agent.accountId))).toMatchObject({ status: 'revoked' })
		expect((await read(bearer(agent.token))).status).toBe(401)
		const added = await fetch(`${origin}/api/access/members`, { method: 'POST', headers, body: JSON.stringify({ nickname: 'late-bot', kind: 'agent', keys: ['workspace.read'] }) })
		expect(added.status).toBe(409)
		expect(await added.json()).toMatchObject({ code: 'project.archived' })
		const projects = await getProjectService()
		await projects.removeMember(projectId, leaver.id, actorOf(owner.id))
		expect(await projects.membership(projectId, leaver.id)).toBeUndefined()
		// 封存中的名冊 CLI：新增成員拒絕（D197）。
		const run = (...argv: string[]) => runAccessCommand({ argv: [...argv, '--workspace', root], env: { ...process.env, SPECDESK_HOME: resolveSpecdeskHome(), SPECDESK_DATABASE_URL: `sqlite://${(database.config as { path: string }).path}` }, stdout: () => {}, stderr: () => {} })
		expect(await run('member', 'add', 'cli-bot', '--kind', 'agent', '--preset', 'Viewer')).toBe(1)
		await getServerRuntime().lifecycle.unarchive(projectId, actorOf(owner.id))
		expect(await run('member', 'add', 'cli-bot', '--kind', 'agent', '--preset', 'Viewer')).toBe(0)
		expect(await run('member', 'remove', 'cli-bot')).toBe(0)
	})
})

describe('the roster CLI fails closed when it cannot read the project state (D197)', () => {
	it('refuses commands that add access without the server\'s platform database, and still revokes', async () => {
		const accounts = await getAccountService()
		const owner = await provisionAccount(root, { nickname: 'cli-owner', preset: 'owner', admin: true, accounts })
		await getServerRuntime().lifecycle.archive(projectId, actorOf(owner.id))
		const lines: string[] = []
		const run = (env: Record<string, string | undefined>, ...argv: string[]) => runAccessCommand({ argv: [...argv, '--workspace', root], env: { SPECDESK_HOME: resolveSpecdeskHome(), ...env }, stdout: () => {}, stderr: line => lines.push(line) })
		// 伺服器用 PostgreSQL 時，操作者的 shell 少了資料庫的設定：預設的 SQLite 不存在。以前會跳過檢查、在封存中的專案新增成員。
		expect(await run({ SPECDESK_SECRET_KEY: process.env.SPECDESK_SECRET_KEY }, 'member', 'add', 'cli-agent', '--preset', 'Viewer')).toBe(2)
		expect(lines.join('\n')).toContain('SPECDESK_DATABASE_URL')
		// 連平台設定都沒有時也一樣拒絕。
		expect(await run({}, 'member', 'add', 'cli-bot', '--kind', 'agent', '--preset', 'Viewer')).toBe(2)
		// 縮減存取不需要資料庫。
		expect(await run({}, 'member', 'remove', 'cli-owner')).toBe(0)
		await getServerRuntime().lifecycle.unarchive(projectId, actorOf(owner.id))
	})
})

describe('MCP writes after the archive (D185)', () => {
	it('answers a tool call whose body arrives after the archive with the project-state refusal', async () => {
		const accounts = await getAccountService()
		const owner = await provisionAccount(root, { nickname: 'mcp-owner', preset: 'owner', admin: true, accounts })
		const agent = await provisionToken(root, { nickname: 'mcp-agent', kind: 'agent', preset: 'editor' })
		// P0-17：依專案的端點；body 讀完之後才讀專案的狀態，封存之後沒有列出的工具照樣得到狀態的拒絕。
		const url = new URL(`${origin}/projects/${g0.slug}/mcp`)
		const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'open_change_set', arguments: { title: '封存之後' } } })
		const outcome = await new Promise<Readonly<{ status: number; text: string }>>((resolve, reject) => {
			const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { 'authorization': `Bearer ${agent}`, 'content-type': 'application/json', 'accept': 'application/json, text/event-stream', 'transfer-encoding': 'chunked' } }, (res) => {
				let text = ''
				res.on('data', (chunk: Buffer) => { text += chunk.toString() })
				res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
			})
			req.on('error', reject)
			req.flushHeaders()
			setTimeout(() => {
				getServerRuntime().lifecycle.archive(projectId, actorOf(owner.id)).then(() => req.end(body), reject)
			}, 300)
		})
		expect(outcome.status, outcome.text).toBe(200)
		// SDK 可能用 SSE 回應（`event: message` 加 `data:`）。
		const data = outcome.text.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? outcome.text
		expect(JSON.parse(data)).toMatchObject({ jsonrpc: '2.0', id: 7, result: { isError: true, structuredContent: { code: 'project.archived' } } })
		await getServerRuntime().lifecycle.unarchive(projectId, actorOf(owner.id))
	})
})

describe('deleting the project (29 §7)', () => {
	it('removes its clone, its roster, its tokens and its repository settings and credential, and a restart does not bring the project or its tokens back (P0-07, P0-09)', async () => {
		const agent = await provisionToken(root, { nickname: 'doomed-agent', kind: 'agent', preset: 'editor' })
		expect((await read(bearer(agent))).status).toBe(200)
		const accounts = await getAccountService()
		const admin = await provisionAccount(root, { nickname: 'deleter', preset: 'owner', admin: true, accounts })
		const rosterDir = accessStorePaths(resolveSpecdeskHome(), root).dir
		expect(existsSync(rosterDir)).toBe(true)
		expect(await (await getPlatformDatabase()).db.selectFrom('project_git_credentials').select('project_id').where('project_id', '=', projectId).execute()).toHaveLength(1)
		await getServerRuntime().lifecycle.archive(projectId, actorOf(admin.id))
		await getServerRuntime().lifecycle.delete(projectId, { confirmName: g0.slug }, actorOf(admin.id))
		expect((await read(bearer(agent))).status).toBe(404)
		expect(existsSync(rosterDir)).toBe(false)
		expect(existsSync(g0.clone)).toBe(false)
		// token 跟著專案的資料一起刪掉（P0-07）；重新啟動之後專案也不會回來（P0-09 起沒有自動登記的過渡期專案）。
		expect(await (await getPlatformDatabase()).db.selectFrom('project_tokens').select('id').where('project_id', '=', projectId).execute()).toEqual([])
		// G0 的 repo 設定和 Git 認證也一起刪掉（P0-09），同一個 repo 之後可以重新綁定（D136）。
		expect(await (await getPlatformDatabase()).db.selectFrom('project_repositories').select('project_id').where('project_id', '=', projectId).execute()).toEqual([])
		expect(await (await getPlatformDatabase()).db.selectFrom('project_git_credentials').select('project_id').where('project_id', '=', projectId).execute()).toEqual([])
		await closeServerRuntime()
		startServerRuntime({ projects: getProjectService, devProject: g0.slug })
		expect((await read(bearer(agent))).status).toBe(404)
		expect(await (await getProjectService()).findProject(projectId)).toBeUndefined()
	})
})
