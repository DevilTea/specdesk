import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import readResourceRoute from '../server/api/resources/[kind]/[key].get'
import signInRoute from '../server/api/auth/sign-in.post'
import sessionGetRoute from '../server/api/session.get'
import membersGetRoute from '../server/api/access/members.get'
import membersPostRoute from '../server/api/access/members.post'
import tokensPostRoute from '../server/api/access/tokens.post'
import tokenDeleteRoute from '../server/api/access/tokens/[id].delete'
import accessPresetsGetRoute from '../server/api/access-presets/index.get'
import accessPresetsPutRoute from '../server/api/access-presets/index.put'
import mcpRoute from '../server/routes/mcp'
import { cliActor } from '../src/cli/platform-database'
import { runAccessCommand } from '../src/cli/access'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { parseCredential } from '../src/server/access/credentials'
import { accessStorePaths, resolveSpecdeskHome } from '../src/server/access/store'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectService } from '../src/server/platform-projects'
import { transitionalProjectId } from '../src/server/projects/transitional'
import { closeServerRuntime, getServerRuntime, startServerRuntime, transitionalProject } from '../src/server/runtime'
import { presetKeys, provisionToken } from './support/access'
import { addTransitionalProjectMember, provisionAccount, signIn } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據：22 §1.1（專案管理才能管理成員和職責）、§1.2（token 的權限上限是本人在專案的職責；被移出專案時 token
// 失效）、29 §7（封存唯讀；刪除專案的資料、資料目錄）、§8、D185（設成唯讀之後不能再寫入）、D197（封存時只能縮減
// 存取）。過渡期的名冊（P0-07 之前）只能在這些規則裡面運作。和實際的伺服器一樣用平台資料庫查專案。

let root: string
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
	router.post('/api/access/tokens', tokensPostRoute)
	router.delete('/api/access/tokens/:id', tokenDeleteRoute)
	router.get('/api/access-presets', accessPresetsGetRoute)
	router.put('/api/access-presets', accessPresetsPutRoute)
	router.use('/mcp', mcpRoute)
	app.use(router)
	return app
}

beforeAll(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), 'specdesk-project-guard-')))
	await writeCurrentWorkspace(root, { i18n: { defaultLocale: 'en-US' }, adapters: [], viewports: {}, themes: {} })
	startServerRuntime({ transitionalWorkspaceRoot: root, projects: getProjectService })
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	server = createServer(toNodeListener(buildApp()))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	projectId = transitionalProjectId(root)
})

afterAll(async () => {
	await new Promise<void>(resolve => server.close(() => resolve()))
	await closeServerRuntime()
	await closePlatformDatabase()
	resetAccountService()
	setPlatformConfig(undefined)
	await database.dispose()
	await rm(root, { recursive: true, force: true })
})

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const read = (headers: Record<string, string>) => fetch(`${origin}/api/resources/workspace/workspace`, { headers })
const jsonHeaders = (cookie: Readonly<{ name: string; value: string }>) => ({ cookie: `${cookie.name}=${cookie.value}`, origin, 'content-type': 'application/json' })
const actorOf = (accountId: string) => ({ kind: 'account' as const, accountId })

async function tokenIdOf(credential: string): Promise<string> {
	return parseCredential(credential)!.id
}

describe('roster administration and roster tokens inside the project rules (P0-06)', () => {
	it('lets only a project administrator administer the roster, whatever roster keys the person holds (22 §1.1)', async () => {
		const accounts = await getAccountService()
		// 名冊上是 Owner（有 members.manage），但在專案裡沒有任何職責。
		const manager = await provisionAccount(root, { nickname: 'roster-owner', preset: 'owner', accounts, project: false })
		await addTransitionalProjectMember(root, manager.id, { accounts })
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
		await addTransitionalProjectMember(root, manager.id, { accounts, templates: ['project-admin'] })
		expect((await (await fetch(`${origin}/api/session`, { headers })).json() as { member: { keys: string[] } }).member.keys).toContain('members.manage')
		const allowed = await fetch(`${origin}/api/access/members`, { method: 'POST', headers, body: JSON.stringify({ nickname: 'minted-bot', kind: 'agent', keys: presetKeys('editor', 'agent') }) })
		expect(allowed.status).toBe(201)
		const bot = (await allowed.json() as { member: { id: string } }).member
		const issued = await fetch(`${origin}/api/access/tokens`, { method: 'POST', headers, body: JSON.stringify({ memberId: bot.id }) })
		expect(issued.status).toBe(201)
		const credential = (await issued.json() as { credential: string }).credential
		expect((await read(bearer(credential))).status).toBe(200)
		// 過渡期已知的例外：Agent 成員的 token 在發的人被移出專案之後照樣有效，要另外撤銷（P0-07 改成資料庫的 token）。
		await addTransitionalProjectMember(root, (await provisionAccount(root, { nickname: 'keeper', preset: 'owner', accounts })).id, { accounts, templates: ['project-admin'] })
		await (await getProjectService()).removeMember(projectId, manager.id, cliActor())
		expect((await read({ cookie: headers.cookie })).status).toBe(403)
		expect((await read(bearer(credential))).status).toBe(200)
	})

	it('refuses the tokens of human roster members who are not linked to a platform account (22 §1.2)', async () => {
		const unlinked = await provisionToken(root, { nickname: 'old-human', kind: 'human', preset: 'owner' })
		expect((await read(bearer(unlinked))).status).toBe(401)
		expect((await fetch(`${origin}/api/access/members`, { headers: bearer(unlinked) })).status).toBe(401)
		// 連結到專案成員的帳號之後才有效；帳號被移出專案又失效。
		const accounts = await getAccountService()
		const linked = await provisionAccount(root, { nickname: 'old-human', preset: 'viewer', accounts })
		await (await transitionalProject()).access().then(access => access.refresh(true))
		expect((await read(bearer(unlinked))).status).toBe(200)
		await (await getProjectService()).removeMember(projectId, linked.id, cliActor())
		expect((await read(bearer(unlinked))).status).toBe(401)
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

	it('still lets an archived project reduce access: revoke roster tokens and remove members, but not add (D197)', async () => {
		const accounts = await getAccountService()
		const owner = await provisionAccount(root, { nickname: 'archivist', preset: 'owner', admin: true, accounts })
		const leaver = await provisionAccount(root, { nickname: 'archived-leaver', preset: 'viewer', accounts })
		const agent = await provisionToken(root, { nickname: 'archived-agent', kind: 'agent', preset: 'editor' })
		await (await transitionalProject()).access().then(access => access.refresh(true))
		await getServerRuntime().lifecycle.archive(projectId, actorOf(owner.id))
		const cookie = await signIn(origin, owner)
		const headers = jsonHeaders(cookie)
		const revoked = await fetch(`${origin}/api/access/tokens/${await tokenIdOf(agent)}`, { method: 'DELETE', headers: { cookie: headers.cookie, origin } })
		expect(revoked.status).toBe(200)
		expect((await read(bearer(agent))).status).toBe(401)
		const added = await fetch(`${origin}/api/access/members`, { method: 'POST', headers, body: JSON.stringify({ nickname: 'late-bot', kind: 'agent', keys: ['workspace.read'] }) })
		expect(added.status).toBe(409)
		expect(await added.json()).toMatchObject({ code: 'project.archived' })
		const projects = await getProjectService()
		await projects.removeMember(projectId, leaver.id, actorOf(owner.id))
		expect(await projects.membership(projectId, leaver.id)).toBeUndefined()
		// 封存中的名冊 CLI：發 token 拒絕，撤銷照常（D197）。
		const run = (...argv: string[]) => runAccessCommand({ argv: [...argv, '--workspace', root], env: { ...process.env, SPECDESK_HOME: resolveSpecdeskHome(), SPECDESK_DATABASE_URL: `sqlite://${(database.config as { path: string }).path}` }, stdout: () => {}, stderr: () => {} })
		expect(await run('token', 'create', '--member', 'archivist')).toBe(1)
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
		const agent = await provisionToken(root, { nickname: 'cli-agent', kind: 'agent', preset: 'viewer' })
		await getServerRuntime().lifecycle.archive(projectId, actorOf(owner.id))
		const lines: string[] = []
		const run = (env: Record<string, string | undefined>, ...argv: string[]) => runAccessCommand({ argv: [...argv, '--workspace', root], env: { SPECDESK_HOME: resolveSpecdeskHome(), ...env }, stdout: () => {}, stderr: line => lines.push(line) })
		// 伺服器用 PostgreSQL 時，操作者的 shell 少了資料庫的設定：預設的 SQLite 不存在。以前會跳過檢查、在封存中的專案發 token。
		expect(await run({ SPECDESK_SECRET_KEY: process.env.SPECDESK_SECRET_KEY }, 'token', 'create', '--member', 'cli-agent')).toBe(2)
		expect(lines.join('\n')).toContain('SPECDESK_DATABASE_URL')
		// 連平台設定都沒有時也一樣拒絕。
		expect(await run({}, 'member', 'add', 'cli-bot', '--kind', 'agent', '--preset', 'Viewer')).toBe(2)
		// 縮減存取不需要資料庫。
		expect(await run({}, 'token', 'revoke', await tokenIdOf(agent))).toBe(0)
		expect(await run({}, 'member', 'remove', 'cli-agent')).toBe(0)
		await getServerRuntime().lifecycle.unarchive(projectId, actorOf(owner.id))
	})
})

describe('MCP writes after the archive (D185)', () => {
	it('answers a tool call whose body arrives after the archive with the project-state refusal', async () => {
		const accounts = await getAccountService()
		const owner = await provisionAccount(root, { nickname: 'mcp-owner', preset: 'owner', admin: true, accounts })
		const agent = await provisionToken(root, { nickname: 'mcp-agent', kind: 'agent', preset: 'editor' })
		const url = new URL(`${origin}/mcp`)
		const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'acquire_lock', arguments: { resources: [{ kind: 'workspace', key: 'workspace' }] } } })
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
		expect(JSON.parse(outcome.text)).toMatchObject({ jsonrpc: '2.0', id: 7, result: { isError: true, structuredContent: { code: 'project.archived' } } })
		await getServerRuntime().lifecycle.unarchive(projectId, actorOf(owner.id))
	})
})

describe('deleting the transitional project (29 §7)', () => {
	it('removes its roster too, so a restart re-registers it with no roster tokens', async () => {
		const agent = await provisionToken(root, { nickname: 'doomed-agent', kind: 'agent', preset: 'editor' })
		expect((await read(bearer(agent))).status).toBe(200)
		const accounts = await getAccountService()
		const admin = await provisionAccount(root, { nickname: 'deleter', preset: 'owner', admin: true, accounts })
		const rosterDir = accessStorePaths(resolveSpecdeskHome(), root).dir
		expect(existsSync(rosterDir)).toBe(true)
		await getServerRuntime().lifecycle.archive(projectId, actorOf(admin.id))
		await getServerRuntime().lifecycle.delete(projectId, { confirmName: basename(root) }, actorOf(admin.id))
		expect((await read(bearer(agent))).status).toBe(404)
		expect(existsSync(rosterDir)).toBe(false)
		// 重新啟動：專案重新登記成一個沒有成員的新專案，舊的名冊 token 不會回來。
		await closeServerRuntime()
		startServerRuntime({ transitionalWorkspaceRoot: root, projects: getProjectService })
		expect((await read(bearer(agent))).status).toBe(401)
		expect(await (await getProjectService()).findProject(projectId)).toMatchObject({ states: ['ready'], unmanaged: true })
	})
})
