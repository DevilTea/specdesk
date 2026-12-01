import { existsSync } from 'node:fs'
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import workspaceRoute from '../server/api/projects/[slug]/workspace.get'
import openChangeSetRoute from '../server/api/projects/[slug]/change-sets.post'
import membersPostRoute from '../server/api/projects/[slug]/members.post'
import signInRoute from '../server/api/auth/sign-in.post'
import projectMcpRoute from '../server/routes/projects/[slug]/mcp'
import { cliActor } from '../src/cli/platform-database'
import { loadPlatformConfig, resolveSpecdeskHome, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, getPlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { getTokenService, resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { projectDataLayout } from '../src/server/projects/layout'
import { legacyRosterDirectory } from '../src/server/projects/leftovers'
import { createG0Project, type G0Project } from './support/g0'
import { provisionToken, provisionTokenDetails } from './support/access'
import { addWorkspaceProjectMember, provisionAccount, signIn } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據：22 §1.1（專案管理才能管理成員和職責）、§1.2（token 的權限上限是本人在專案的職責；被移出專案時 token
// 失效）、29 §7（封存唯讀；刪除專案的資料、資料目錄）、§8、D185（設成唯讀之後不能再寫入）、D197（封存時只能縮減
// 存取）。和實際的伺服器一樣用平台資料庫查專案，路由都在 `/api/projects/:slug/*`（P0-18）。

let root: string
let g0: G0Project
let server: Server
let origin: string
let database: TestDatabaseTarget
let projectId: string

function buildApp() {
	const app = createApp()
	app.use(createLoopbackGuardHandler({}))
	app.use(createAccessGuardHandler())
	const router = createRouter()
	router.get('/api/projects/:slug/workspace', workspaceRoute)
	router.post('/api/projects/:slug/change-sets', openChangeSetRoute)
	router.post('/api/projects/:slug/members', membersPostRoute)
	router.post('/api/auth/sign-in', signInRoute)
	router.use('/projects/:slug/mcp', projectMcpRoute)
	app.use(router)
	return app
}

beforeAll(async () => {
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	// P0-09：專案由 G0 建立（本機的 bare repo），Workspace 在資料目錄裡的 clone。
	g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }, {
		prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')),
	})
	root = await realpath(g0.workspaceRoot)
	startServerRuntime({ projects: getProjectService })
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
const read = (headers: Record<string, string>) => fetch(`${origin}/api/projects/${g0.slug}/workspace`, { headers })
const jsonHeaders = (cookie: Readonly<{ name: string; value: string }>) => ({ cookie: `${cookie.name}=${cookie.value}`, origin, 'content-type': 'application/json' })
const actorOf = (accountId: string) => ({ kind: 'account' as const, accountId })

const tokenOf = (accountId: string, type: 'agent' | 'personal' = 'personal') => getTokenService().then(tokens => tokens.create(projectId, { name: 'test', type, expiresAt: Date.now() + 86_400_000 }, actorOf(accountId)))

describe('member administration and project tokens inside the project rules (P0-06, P0-07)', () => {
	it('lets only a project administrator add members, and ends a token once its owner leaves the project (22 §1.1, §1.2)', async () => {
		const accounts = await getAccountService()
		// 專案的成員，但沒有任何職責。
		const manager = await provisionAccount(root, { nickname: 'plain-member', templates: [], accounts })
		const newcomer = await provisionAccount(root, { nickname: 'newcomer', accounts, project: false })
		const cookie = await signIn(origin, manager)
		const headers = jsonHeaders(cookie)
		const add = () => fetch(`${origin}/api/projects/${g0.slug}/members`, { method: 'POST', headers, body: JSON.stringify({ account: newcomer.username }) })
		const refused = await add()
		expect(refused.status).toBe(403)
		expect(await refused.json()).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['project.admin'] })
		// 給了「專案管理」之後才能管理成員。
		await addWorkspaceProjectMember(root, manager.id, { accounts, templates: ['project-admin'] })
		expect((await add()).status).toBe(201)
		// Agent 用擁有者在專案建立的 Agent token；擁有者被移出專案之後，他的 token 一起失效（22 §1.2）。
		const credential = (await tokenOf(manager.id, 'agent')).secret
		expect((await read(bearer(credential))).status).toBe(200)
		await addWorkspaceProjectMember(root, (await provisionAccount(root, { nickname: 'keeper', accounts })).id, { accounts, templates: ['project-admin'] })
		await (await getProjectService()).removeMember(projectId, manager.id, cliActor())
		expect((await read({ cookie: headers.cookie })).status).toBe(404)
		expect((await read(bearer(credential))).status).toBe(401)
	})

	it('ends a member\'s tokens when they are removed, and re-adding them brings none back (22 §1.2)', async () => {
		const issued = await provisionTokenDetails(root, { nickname: 'come-back', kind: 'agent', permissions: [] })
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
		const owner = await provisionAccount(root, { nickname: 'slow-writer', templates: ['project-admin', 'project-settings'], admin: true, accounts })
		const cookie = await signIn(origin, owner)
		const cookieHeader = `${cookie.name}=${cookie.value}`
		const title = 'Sneaked in after archive'
		const url = new URL(`${origin}/api/projects/${g0.slug}/change-sets`)
		const outcome = await new Promise<Readonly<{ status: number; text: string }>>((resolve, reject) => {
			const req = httpRequest({ host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers: { cookie: cookieHeader, origin, 'content-type': 'application/json', 'transfer-encoding': 'chunked' } }, (res) => {
				let text = ''
				res.on('data', (chunk: Buffer) => { text += chunk.toString() })
				res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
			})
			req.on('error', reject)
			// 標頭先送出（請求一開始的檢查看到的是還沒封存），body 等封存完成才送。
			req.flushHeaders()
			setTimeout(() => {
				getServerRuntime().lifecycle.archive(projectId, actorOf(owner.id))
					.then(() => req.end(JSON.stringify({ title })), reject)
			}, 300)
		})
		expect(outcome.status, outcome.text).toBe(409)
		expect(JSON.parse(outcome.text)).toMatchObject({ code: 'project.archived' })
		const opened = await getServerRuntime().changeSets.list(projectId, actorOf(owner.id), { states: ['open', 'merged', 'abandoned'] })
		expect(opened.some(changeSet => changeSet.title === title)).toBe(false)
		await getServerRuntime().lifecycle.unarchive(projectId, actorOf(owner.id))
	})

	it('still lets an archived project reduce access: revoke tokens and remove members, but not add or issue tokens (D197)', async () => {
		const accounts = await getAccountService()
		const owner = await provisionAccount(root, { nickname: 'archivist', admin: true, accounts })
		const leaver = await provisionAccount(root, { nickname: 'archived-leaver', templates: [], accounts })
		const latecomer = await provisionAccount(root, { nickname: 'latecomer', accounts, project: false })
		const agent = await provisionTokenDetails(root, { nickname: 'archived-agent', kind: 'agent' })
		await getServerRuntime().lifecycle.archive(projectId, actorOf(owner.id))
		const cookie = await signIn(origin, owner)
		const headers = jsonHeaders(cookie)
		// token 仍然能讀（29 §7），但不能發新的；擁有者自己可以撤銷（D197）。
		expect((await read(bearer(agent.token))).status).toBe(200)
		await expect(tokenOf(agent.accountId, 'agent')).rejects.toMatchObject({ code: 'project.archived' })
		expect(await (await getTokenService()).revoke(projectId, agent.tokenId, actorOf(agent.accountId))).toMatchObject({ status: 'revoked' })
		expect((await read(bearer(agent.token))).status).toBe(401)
		const added = await fetch(`${origin}/api/projects/${g0.slug}/members`, { method: 'POST', headers, body: JSON.stringify({ account: latecomer.username }) })
		expect(added.status).toBe(409)
		expect(await added.json()).toMatchObject({ code: 'project.archived' })
		const projects = await getProjectService()
		await projects.removeMember(projectId, leaver.id, actorOf(owner.id))
		expect(await projects.membership(projectId, leaver.id)).toBeUndefined()
		await getServerRuntime().lifecycle.unarchive(projectId, actorOf(owner.id))
	})
})

describe('MCP writes after the archive (D185)', () => {
	it('answers a tool call whose body arrives after the archive with the project-state refusal', async () => {
		const accounts = await getAccountService()
		const owner = await provisionAccount(root, { nickname: 'mcp-owner', admin: true, accounts })
		const agent = await provisionToken(root, { nickname: 'mcp-agent', kind: 'agent' })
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
	it('removes its clone, its old roster, its tokens and its repository settings and credential, and a restart does not bring the project or its tokens back (P0-07, P0-09)', async () => {
		const agent = await provisionToken(root, { nickname: 'doomed-agent', kind: 'agent' })
		expect((await read(bearer(agent))).status).toBe(200)
		const accounts = await getAccountService()
		const admin = await provisionAccount(root, { nickname: 'deleter', admin: true, accounts })
		// 以前的版本留下的檔案名冊（P0-18 拿掉了名冊）：裡面有舊憑證的雜湊和暱稱，刪除專案時一起刪掉（29 §7）。
		const rosterDir = legacyRosterDirectory(resolveSpecdeskHome(), root)
		await mkdir(rosterDir, { recursive: true })
		await writeFile(join(rosterDir, 'access.json'), JSON.stringify({ version: 2, workspaceRoot: root, members: [{ nickname: 'old' }] }))
		const otherRoster = join(resolveSpecdeskHome(), 'workspaces', 'someone-else')
		await mkdir(otherRoster, { recursive: true })
		expect(await (await getPlatformDatabase()).db.selectFrom('project_git_credentials').select('project_id').where('project_id', '=', projectId).execute()).toHaveLength(1)
		await getServerRuntime().lifecycle.archive(projectId, actorOf(admin.id))
		await getServerRuntime().lifecycle.delete(projectId, { confirmName: g0.slug }, actorOf(admin.id))
		// 端點消失：token 和不存在的專案得到同樣的 401，不能拿來探測專案（29 §7）。
		expect((await read(bearer(agent))).status).toBe(401)
		expect(existsSync(g0.clone)).toBe(false)
		expect(existsSync(rosterDir)).toBe(false)
		// 別的名冊不動。
		expect(existsSync(otherRoster)).toBe(true)
		await rm(otherRoster, { recursive: true, force: true })
		// token 跟著專案的資料一起刪掉（P0-07）；重新啟動之後專案也不會回來（P0-09 起沒有自動登記的過渡期專案）。
		expect(await (await getPlatformDatabase()).db.selectFrom('project_tokens').select('id').where('project_id', '=', projectId).execute()).toEqual([])
		// G0 的 repo 設定和 Git 認證也一起刪掉（P0-09），同一個 repo 之後可以重新綁定（D136）。
		expect(await (await getPlatformDatabase()).db.selectFrom('project_repositories').select('project_id').where('project_id', '=', projectId).execute()).toEqual([])
		expect(await (await getPlatformDatabase()).db.selectFrom('project_git_credentials').select('project_id').where('project_id', '=', projectId).execute()).toEqual([])
		await closeServerRuntime()
		startServerRuntime({ projects: getProjectService })
		expect((await read(bearer(agent))).status).toBe(401)
		expect(await (await getProjectService()).findProject(projectId)).toBeUndefined()
	})
})
