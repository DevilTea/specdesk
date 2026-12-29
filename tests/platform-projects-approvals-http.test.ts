import { readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import changeSetsPostRoute from '../server/api/projects/[slug]/change-sets.post'
import readyRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/ready.post'
import approvalsGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/approvals.get'
import approvalsPostRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/approvals.post'
import approvalsDeleteRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/approvals.delete'
import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { listAudit } from '../src/platform/accounts/audit'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, getPlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { createG0Project, type G0Project } from './support/g0'
import { git } from './support/git'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { settingsMarked, writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-12）：核准的 HTTP 介面給 P0-18 的 Workbench 和自動化使用。29 §3、D186（session cookie 的改變狀態請求要帶
// Origin；或 Bearer token）；22 §1.2、§2（核准只開放給登入的人和個人 token，Agent token 不行；用個人 token 核准時記成
// `via personal-token`）；23 §3 第 8 點（核准帶寫入序號和目標世代）。

let server: Server
let origin: string
let database: TestDatabaseTarget
let g0: G0Project
let adminHeaders: Record<string, string>
let adminId: string

// 回應的 JSON 只在測試裡讀，不另外寫型別。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Readonly<{ status: number; body: Json }>> {
	const response = await fetch(`${origin}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
	return { status: response.status, body: await response.json() as Json }
}

beforeAll(async () => {
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	const admin = await createPasswordAccount({ admin: false, accounts: await getAccountService() })
	adminId = admin.id
	const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
	g0 = await createG0Project(services, { adminAccountId: admin.id, prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')) })
	startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 20 })
	const app = createApp()
	app.use(createLoopbackGuardHandler({}))
	app.use(createAccessGuardHandler())
	const router = createRouter()
	router.post('/api/auth/sign-in', signInRoute)
	router.post('/api/projects/:slug/tokens', tokensPostRoute)
	router.post('/api/projects/:slug/change-sets', changeSetsPostRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/ready', readyRoute)
	router.get('/api/projects/:slug/change-sets/:changeSetId/approvals', approvalsGetRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/approvals', approvalsPostRoute)
	router.delete('/api/projects/:slug/change-sets/:changeSetId/approvals', approvalsDeleteRoute)
	app.use(router)
	server = createServer(toNodeListener(app))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	const cookie = await signIn(origin, admin)
	adminHeaders = { 'cookie': `${cookie.name}=${cookie.value}`, origin, 'content-type': 'application/json' }
})

afterAll(async () => {
	await new Promise<void>(resolve => server.close(() => resolve()))
	await closeServerRuntime()
	await closePlatformDatabase()
	resetProjectService()
	resetAccountService()
	resetTokenService()
	resetTokenFailureLimiter()
	await g0.remote.dispose()
	await database.dispose()
})

/** 開一個變更集、寫一次 Workspace 配置、標成可以審查（內容寫入走服務，MCP 在 P0-17）。 */
async function readyChangeSet(): Promise<Json> {
	const opened = await call('POST', `/api/projects/${g0.slug}/change-sets`, adminHeaders, { title: '要核准的' })
	const id = opened.body.changeSet.id as string
	await getServerRuntime().changeSets.write(g0.projectId, id, { kind: 'account', accountId: adminId }, {
		categories: ['config'],
		run: async (engine) => {
			const current = (await engine.workspace.read('workspace'))!
			return engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, ...settingsMarked('zh-TW') } as WorkspaceManifest })
		},
	})
	return (await call('POST', `/api/projects/${g0.slug}/change-sets/${id}/ready`, adminHeaders)).body.changeSet as Json
}

async function settingsRoleId(): Promise<string> {
	return (await (await getProjectService()).listRoles(g0.projectId, { kind: 'cli', label: 'test' })).find(role => role.template === 'project-settings')!.id
}

describe('change set approvals over HTTP', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('approves with the session cookie, shows the status and withdraws (22 §2.1, 23 §3)', async () => {
		const changeSet = await readyChangeSet()
		const base = `/api/projects/${g0.slug}/change-sets/${changeSet.id as string}/approvals`
		const roleId = await settingsRoleId()
		expect((await call('GET', base, adminHeaders)).body.evaluation).toMatchObject({ satisfied: false, changedCategories: ['config'], writeSequence: 1, targetGeneration: 0, approvals: [] })
		expect(await call('POST', base, adminHeaders, { writeSequence: 0, targetGeneration: 0, roleIds: [roleId] })).toMatchObject({ status: 409, body: { code: 'approval.stale' } })
		// 序號一樣、看到的是另一份內容（資料庫從備份還原過）。
		expect(await call('POST', base, adminHeaders, { writeSequence: 1, targetGeneration: 0, headCommit: '0'.repeat(40), roleIds: [roleId] })).toMatchObject({ status: 409, body: { code: 'approval.stale' } })
		expect(await call('POST', base, adminHeaders, { writeSequence: 1, targetGeneration: 0, headCommit: 'main', roleIds: [roleId] })).toMatchObject({ status: 400, body: { code: 'approval.invalid_input' } })
		const approved = await call('POST', base, adminHeaders, { writeSequence: changeSet.writeSequence, targetGeneration: changeSet.targetGeneration, roleIds: [roleId] })
		expect(approved.status).toBe(201)
		expect(approved.body).toMatchObject({ approval: { accountId: adminId, via: '', roles: [{ roleId, categories: ['config'] }] }, evaluation: { satisfied: true } })
		expect((await call('GET', base, adminHeaders)).body.evaluation).toMatchObject({ satisfied: true, approvals: [{ accountId: adminId }] })
		expect(await call('DELETE', base, adminHeaders)).toMatchObject({ status: 200, body: { evaluation: { satisfied: false, approvals: [] } } })
		expect(await call('DELETE', base, adminHeaders)).toMatchObject({ status: 404, body: { code: 'approval.not_found' } })
	})

	it('answers errors as JSON: bad bodies, missing Origin on cookie writes, unknown change sets (29 §3)', async () => {
		const changeSet = await readyChangeSet()
		const base = `/api/projects/${g0.slug}/change-sets/${changeSet.id as string}/approvals`
		const roleId = await settingsRoleId()
		expect((await call('POST', base, adminHeaders, { writeSequence: 1, targetGeneration: 0 })).status).toBe(400)
		expect((await call('POST', base, adminHeaders, { writeSequence: 1, targetGeneration: 0, roleIds: [roleId], extra: true })).status).toBe(400)
		expect((await call('POST', base, adminHeaders, { writeSequence: -1, targetGeneration: 0, roleIds: [roleId] })).status).toBe(400)
		const { origin: _origin, ...noOrigin } = adminHeaders
		void _origin
		expect(await call('POST', base, noOrigin, { writeSequence: 1, targetGeneration: 0, roleIds: [roleId] })).toMatchObject({ status: 403, body: { code: 'request.origin_required' } })
		expect(await call('GET', `/api/projects/${g0.slug}/change-sets/0193a1b2-0000-7000-8000-000000000000/approvals`, adminHeaders)).toMatchObject({ status: 404, body: { code: 'change_set.not_found' } })
	})

	it('reads the approval rules from the Workspace settings on the target branch (the server wiring, P0-15, D166)', async () => {
		// 目標分支上的 Workspace 設定要求 config 要 2 位（直接 push 到遠端，再 fetch）。
		git(g0.remote.workTree, 'checkout', '-q', 'main')
		const path = join(g0.remote.workTree, '.specdesk', 'workspace.json')
		const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
		writeFileSync(path, `${JSON.stringify({ ...manifest, approvals: { allowSelfApproval: true, distinctApprovers: false, rules: { config: [{ kind: 'permission', count: 2 }] } } }, null, '\t')}\n`)
		git(g0.remote.workTree, 'commit', '-q', '-am', 'stricter approval rules')
		git(g0.remote.workTree, 'push', '-q', 'origin', 'main')
		await getServerRuntime().fetcher.fetchNow(g0.projectId)
		try {
			const changeSet = await readyChangeSet()
			const base = `/api/projects/${g0.slug}/change-sets/${changeSet.id as string}/approvals`
			const approved = await call('POST', base, adminHeaders, { writeSequence: changeSet.writeSequence, targetGeneration: 0, roleIds: [await settingsRoleId()] })
			expect(approved.body.evaluation).toMatchObject({ satisfied: false, rules: { source: 'workspace' }, categories: [{ category: 'config', conditions: [{ kind: 'permission', count: 2, filled: 1 }] }] })
		}
		finally {
			// 還原成預設的規則，不影響這個檔案裡其他的測試。
			writeFileSync(path, `${JSON.stringify(manifest, null, '\t')}\n`)
			git(g0.remote.workTree, 'commit', '-q', '-am', 'default approval rules')
			git(g0.remote.workTree, 'push', '-q', 'origin', 'main')
			await getServerRuntime().fetcher.fetchNow(g0.projectId)
		}
	// 兩次 push 加 fetch（fetch 之後還有 P0-13 的 merge 復原和同步）：CI 和整套測試一起跑時比預設的 5 秒慢。
	}, 30_000)

	it('refuses Agent tokens and accepts personal tokens, recorded as via personal-token (22 §1.2, §2, D129)', async () => {
		const changeSet = await readyChangeSet()
		const base = `/api/projects/${g0.slug}/change-sets/${changeSet.id as string}/approvals`
		const roleId = await settingsRoleId()
		const agent = await call('POST', `/api/projects/${g0.slug}/tokens`, adminHeaders, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['config.write'] })
		const agentHeaders = { 'authorization': `Bearer ${agent.body.secret as string}`, 'content-type': 'application/json' }
		expect(await call('POST', base, agentHeaders, { writeSequence: 1, targetGeneration: 0, roleIds: [roleId] })).toMatchObject({ status: 403, body: { code: 'approval.agent_token' } })
		// Agent token 可以讀核准的狀況（所有成員和這個專案的 token 都能讀）。
		expect((await call('GET', base, agentHeaders)).status).toBe(200)
		const personal = await call('POST', `/api/projects/${g0.slug}/tokens`, adminHeaders, { name: 'CI', type: 'personal', expiresInDays: 30, permissions: ['config.approve'] })
		const tokenId = personal.body.token.id as string
		const personalHeaders = { 'authorization': `Bearer ${personal.body.secret as string}`, 'content-type': 'application/json' }
		const approved = await call('POST', base, personalHeaders, { writeSequence: 1, targetGeneration: 0, roleIds: [roleId] })
		expect(approved).toMatchObject({ status: 201, body: { approval: { via: `personal-token:${tokenId}` }, evaluation: { satisfied: true, approvedBy: [{ identity: { accountId: adminId, via: `personal-token:${tokenId}` } }] } } })
		const events = await listAudit((await getPlatformDatabase()).db, { scope: 'project', projectId: g0.projectId, targetId: changeSet.id as string })
		expect(events.find(event => event.action === 'change_set.approved')?.actor).toMatchObject({ accountId: adminId, token: { id: tokenId, type: 'personal' } })
	})
})
