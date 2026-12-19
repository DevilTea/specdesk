import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import changeSetsPostRoute from '../server/api/projects/[slug]/change-sets.post'
import readyRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/ready.post'
import approvalsPostRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/approvals.post'
import mergeRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/merge.post'
import dismissClaimRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/merge-claim/dismiss.post'
import repositoryPutRoute from '../server/api/projects/[slug]/repository.put'
import branchMergesRoute from '../server/api/projects/[slug]/branch-merges.post'
import branchesRoute from '../server/api/projects/[slug]/branches.post'
import branchesGetRoute from '../server/api/projects/[slug]/branches.get'
import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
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
import { settledRejectionReport } from './support/rejection-counts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-13）：merge 的 HTTP 介面給 P0-18 的 Workbench 和自動化使用。29 §3、D186（session cookie 的改變狀態請求要帶
// Origin；或 Bearer token）；22 §1.2、§2（merge 只開放給登入的人和個人 token，Agent token 不行，MCP 不提供；用個人 token 時
// trailer 記成 `via personal-token`）；22 §3（每一項沒通過的檢查都回傳診斷碼）；23 §2 第 4 點（bot 的 commit 身分是專案設定）。
// 伺服器的接線（runtime.ts）：merge 前的 fetch、fetch 之後的復原和封存的 merge 佇列都經過伺服器的 runtime。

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
	router.put('/api/projects/:slug/repository', repositoryPutRoute)
	router.post('/api/projects/:slug/change-sets', changeSetsPostRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/ready', readyRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/approvals', approvalsPostRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/merge', mergeRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/merge-claim/dismiss', dismissClaimRoute)
	router.post('/api/projects/:slug/branch-merges', branchMergesRoute)
	router.post('/api/projects/:slug/branches', branchesRoute)
	router.get('/api/projects/:slug/branches', branchesGetRoute)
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

async function settingsRoleId(): Promise<string> {
	return (await (await getProjectService()).listRoles(g0.projectId, { kind: 'cli', label: 'test' })).find(role => role.template === 'project-settings')!.id
}

/** 開一個變更集、寫一次 Workspace 設定（合法的內容）、標成可以審查；`approve` 時用「專案設定」職責核准。 */
async function readyChangeSet(modules: readonly string[], approve = true): Promise<Json> {
	const opened = await call('POST', `/api/projects/${g0.slug}/change-sets`, adminHeaders, { title: `模組 ${modules.join(',')}` })
	const id = opened.body.changeSet.id as string
	await getServerRuntime().changeSets.write(g0.projectId, id, { kind: 'account', accountId: adminId }, {
		categories: ['config'],
		run: async (engine) => {
			const current = (await engine.workspace.read('workspace'))!
			const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, modules } as unknown as WorkspaceManifest })
			if (!result.ok) throw new Error('revision conflict')
		},
	})
	const ready = (await call('POST', `/api/projects/${g0.slug}/change-sets/${id}/ready`, adminHeaders)).body.changeSet as Json
	if (approve) await call('POST', `/api/projects/${g0.slug}/change-sets/${id}/approvals`, adminHeaders, { writeSequence: ready.writeSequence, targetGeneration: ready.targetGeneration, roleIds: [await settingsRoleId()] })
	return ready
}

describe('change set merges over HTTP', () => {
	it('merges with the session cookie and answers the merged change set and the commit (23 §5, D86)', async () => {
		const changeSet = await readyChangeSet(['ui'])
		const merged = await call('POST', `/api/projects/${g0.slug}/change-sets/${changeSet.id as string}/merge`, adminHeaders, {})
		expect(merged).toMatchObject({ status: 200, body: { recovered: false, changeSet: { id: changeSet.id, state: 'merged' } } })
		expect(git(g0.remote.path, 'rev-parse', 'refs/heads/main').trim()).toBe(merged.body.commit)
		expect(merged.body.changeSet.mergedCommit).toBe(merged.body.commit)
		expect(await call('POST', `/api/projects/${g0.slug}/change-sets/${changeSet.id as string}/merge`, adminHeaders, {})).toMatchObject({ status: 409, body: { code: 'change_set.closed' } })
	}, 60_000)

	it('answers each unmet restriction as a diagnostic, and errors as JSON (22 §3, 29 §3)', async () => {
		const changeSet = await readyChangeSet(['api'], false)
		const path = `/api/projects/${g0.slug}/change-sets/${changeSet.id as string}/merge`
		// 被拒的計數表（D283、D462）：merge.restrictions 和沒通過的限制各算一次；輸入、Origin、找不到的變更集不算。
		const counted = async () => (await settledRejectionReport()).merges.filter(row => row.project.id === g0.projectId).map(row => [row.code, row.count, row.details.map(item => `${item.code} ${item.count}`)])
		expect(await counted()).toEqual([])
		const refused = await call('POST', path, adminHeaders, {})
		expect(refused).toMatchObject({ status: 409, body: { status: 'blocked', code: 'merge.restrictions' } })
		expect((refused.body.diagnostics as Json[]).map(item => item.code)).toEqual(['merge.approvals', 'approval.category_unsatisfied'])
		expect((await call('POST', path, adminHeaders, { force: true })).status).toBe(400)
		const { origin: _origin, ...noOrigin } = adminHeaders
		void _origin
		expect(await call('POST', path, noOrigin, {})).toMatchObject({ status: 403, body: { code: 'request.origin_required' } })
		expect(await call('POST', `/api/projects/${g0.slug}/change-sets/0193a1b2-0000-7000-8000-000000000000/merge`, adminHeaders, {})).toMatchObject({ status: 404, body: { code: 'change_set.not_found' } })
		expect(await counted()).toEqual([['merge.restrictions', 1, ['approval.category_unsatisfied 1', 'merge.approvals 1']]])
		// 用專案 ID 定址的路由被拒也記進同一個專案。
		expect(await call('POST', `/api/projects/${g0.projectId}/change-sets/${changeSet.id as string}/merge`, adminHeaders, {})).toMatchObject({ status: 409, body: { code: 'merge.restrictions' } })
		expect(await counted()).toEqual([['merge.restrictions', 2, ['approval.category_unsatisfied 2', 'merge.approvals 2']]])
	}, 60_000)

	it('refuses Agent tokens and merges with a personal token, recorded as via personal-token; uses the bot identity (22 §1.2, §2, D129, 23 §2 item 4)', async () => {
		expect(await call('PUT', `/api/projects/${g0.slug}/repository`, adminHeaders, { botIdentity: { name: 'Spec Bot', email: 'spec-bot@example.com' } })).toMatchObject({ status: 200, body: { repository: { botIdentity: { name: 'Spec Bot', email: 'spec-bot@example.com' } } } })
		expect(await call('PUT', `/api/projects/${g0.slug}/repository`, adminHeaders, { botIdentity: { name: 'Spec Bot', email: 'spec-bot' } })).toMatchObject({ status: 400, body: { code: 'repository.invalid_bot_identity' } })
		const changeSet = await readyChangeSet(['test'])
		const path = `/api/projects/${g0.slug}/change-sets/${changeSet.id as string}/merge`
		const agent = await call('POST', `/api/projects/${g0.slug}/tokens`, adminHeaders, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['config.write'] })
		expect(await call('POST', path, { 'authorization': `Bearer ${agent.body.secret as string}`, 'content-type': 'application/json' }, {})).toMatchObject({ status: 403, body: { code: 'merge.agent_token' } })
		const personal = await call('POST', `/api/projects/${g0.slug}/tokens`, adminHeaders, { name: 'CI', type: 'personal', expiresInDays: 30, permissions: ['changeset.merge'] })
		const merged = await call('POST', path, { 'authorization': `Bearer ${personal.body.secret as string}`, 'content-type': 'application/json' }, {})
		expect(merged).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
		const commit = merged.body.commit as string
		expect(git(g0.remote.path, 'show', '-s', '--format=%B', commit)).toContain(`via personal-token:${personal.body.token.id as string}\n`)
		expect(git(g0.remote.path, 'show', '-s', '--format=%an <%ae>', commit).trim()).toBe('Spec Bot <spec-bot@example.com>')
	}, 60_000)

	it('answers branch merges and branch creation through the server runtime: diagnostics, Agent tokens, permissions and input (P0-14, 23 §5.1, 22 §1.2)', async () => {
		// 被拒的計數表（D480）：分支合併另列一組，只算限制沒有通過；權限、Agent token、輸入不算，建立長期分支不算。
		const counted = async () => (await settledRejectionReport()).branchMerges.filter(row => row.project.id === g0.projectId).map(row => [row.code, row.count, row.details.map(item => `${item.code} ${item.count}`)])
		expect(await counted()).toEqual([])
		// 預設的設定只有 main 一條長期分支、沒有允許的分支合併。
		const refused = await call('POST', `/api/projects/${g0.slug}/branch-merges`, adminHeaders, { source: 'main', target: 'main' })
		expect(refused).toMatchObject({ status: 403, body: { code: 'auth.scope_denied', requiredKeys: ['branch.merge'] } })
		const projects = await getProjectService()
		const roles = await projects.listRoles(g0.projectId, { kind: 'cli', label: 'test' })
		await projects.setMemberRoles(g0.projectId, adminId, roles.filter(role => ['project-admin', 'project-settings', 'release'].includes(role.template ?? '')).map(role => role.id), { kind: 'cli', label: 'test' })
		const blocked = await call('POST', `/api/projects/${g0.slug}/branch-merges`, adminHeaders, { source: 'main', target: 'main' })
		expect(blocked).toMatchObject({ status: 409, body: { status: 'blocked', code: 'branch_merge.restrictions' } })
		expect((blocked.body.diagnostics as Json[]).map(item => item.code)).toEqual(['branch_merge.same_branch', 'branch_merge.direction'])
		expect((await call('POST', `/api/projects/${g0.slug}/branch-merges`, adminHeaders, { source: 'main' })).status).toBe(400)
		const agent = await call('POST', `/api/projects/${g0.slug}/tokens`, adminHeaders, { name: 'Agent 2', type: 'agent', expiresInDays: 30, permissions: ['config.write'] })
		expect(await call('POST', `/api/projects/${g0.slug}/branch-merges`, { 'authorization': `Bearer ${agent.body.secret as string}`, 'content-type': 'application/json' }, { source: 'main', target: 'main' })).toMatchObject({ status: 403, body: { code: 'branch_merge.agent_token' } })
		expect(await call('POST', `/api/projects/${g0.slug}/branches`, adminHeaders, { name: 'release/1.0', from: { branch: 'main' } })).toMatchObject({ status: 409, body: { code: 'branch.not_long_lived' } })
		expect((await call('POST', `/api/projects/${g0.slug}/branches`, adminHeaders, { name: 'release/1.0', from: { branch: 'main', tag: 'v1' } })).status).toBe(400)
		expect(await counted()).toEqual([['branch_merge.restrictions', 1, ['branch_merge.direction 1', 'branch_merge.same_branch 1']]])
		expect((await settledRejectionReport()).merges.filter(row => row.project.id === g0.projectId).some(row => row.code.startsWith('branch_merge.'))).toBe(false)
	}, 60_000)

	it('lists the branches to any member and any token of this project; others get not found or an invalid credential (P0-18, 22 §1.1)', async () => {
		const path = `/api/projects/${g0.slug}/branches`
		const listed = await call('GET', path, adminHeaders)
		expect(listed.status).toBe(200)
		expect((listed.body.branches as Json[]).map(branch => branch.name)).toContain('main')
		// 唯讀：沒有任何權限的 Agent token 和個人 token 也可以。
		for (const type of ['agent', 'personal']) {
			const token = await call('POST', `/api/projects/${g0.slug}/tokens`, adminHeaders, { name: `Reader ${type}`, type, expiresInDays: 30, permissions: [] })
			expect(token.status, JSON.stringify(token.body)).toBe(201)
			const read = await call('GET', path, { authorization: `Bearer ${token.body.secret as string}` })
			expect(read.status, JSON.stringify(read.body)).toBe(200)
			expect(read.body.longLived).toEqual(listed.body.longLived)
		}
		// 別的專案的 token：在這個專案不是有效的憑證。
		const other = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }, { adminAccountId: adminId, prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')) })
		try {
			const foreign = await call('POST', `/api/projects/${other.slug}/tokens`, adminHeaders, { name: 'Elsewhere', type: 'agent', expiresInDays: 30, permissions: [] })
			expect(foreign.status, JSON.stringify(foreign.body)).toBe(201)
			expect(await call('GET', path, { authorization: `Bearer ${foreign.body.secret as string}` })).toMatchObject({ status: 401, body: { code: 'auth.invalid_credential' } })
		}
		finally { await other.remote.dispose() }
		// 不是成員的人和不存在的專案：一樣是找不到（不分辨專案存不存在）。
		const stranger = await createPasswordAccount({ admin: false, accounts: await getAccountService() })
		const cookie = await signIn(origin, stranger)
		const strangerHeaders = { cookie: `${cookie.name}=${cookie.value}`, origin }
		expect(await call('GET', path, strangerHeaders)).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
		expect(await call('GET', '/api/projects/no-such-project/branches', strangerHeaders)).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
		expect(await call('GET', '/api/projects/no-such-project/branches', adminHeaders)).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
	}, 60_000)

	it('dismisses a claimed merge over HTTP with the commit looked at (D218)', async () => {
		const changeSet = await readyChangeSet(['i18n'])
		const id = changeSet.id as string
		git(g0.remote.workTree, 'checkout', '-q', 'main')
		git(g0.remote.workTree, 'pull', '-q', '--ff-only', 'origin', 'main')
		git(g0.remote.workTree, 'commit', '-q', '--allow-empty', '-m', `claim\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: ${id}\nSpecdesk-Target: main\n`)
		git(g0.remote.workTree, 'push', '-q', 'origin', 'main')
		const claimed = git(g0.remote.workTree, 'rev-parse', 'HEAD').trim()
		await getServerRuntime().fetcher.fetchNow(g0.projectId)
		const path = `/api/projects/${g0.slug}/change-sets/${id}/merge-claim/dismiss`
		expect(await call('POST', path, adminHeaders, { commit: 'f'.repeat(40) })).toMatchObject({ status: 409, body: { code: 'change_set.merge_claim_changed' } })
		expect((await call('POST', path, adminHeaders, {})).status).toBe(400)
		expect(await call('POST', path, adminHeaders, { commit: claimed })).toMatchObject({ status: 200, body: { changeSet: { id, mergeClaimCommit: null } } })
		expect(await call('POST', `/api/projects/${g0.slug}/change-sets/${id}/merge`, adminHeaders, {})).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
	}, 60_000)
})
