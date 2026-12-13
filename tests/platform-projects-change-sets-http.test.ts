import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import changeSetsGetRoute from '../server/api/projects/[slug]/change-sets.get'
import changeSetsPostRoute from '../server/api/projects/[slug]/change-sets.post'
import changeSetGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId].get'
import changeSetPatchRoute from '../server/api/projects/[slug]/change-sets/[changeSetId].patch'
import readyRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/ready.post'
import abandonRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/abandon.post'
import syncRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/sync.post'
import retargetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/retarget.post'
import conflictsRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/conflicts.get'
import acceptTargetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/conflicts/accept-target.post'
import overwriteBackupRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/backup/overwrite.post'
import backupsGetRoute from '../server/api/projects/[slug]/change-sets/backups.get'
import restoreRoute from '../server/api/projects/[slug]/change-sets/backups/[changeSetId]/restore.post'
import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { listAudit } from '../src/platform/accounts/audit'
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
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { partitionNamed, writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-11）：變更集的 HTTP 介面給 P0-18 的 Workbench 和自動化使用。29 §3、D186（API 接受 session cookie，改變狀態的
// cookie 請求要帶 Origin；或 Bearer token）、22 §1.2（專案的 API 接受那個專案的 token，權限照 token 當下的權限）、
// D85（token 寫的算擁有者寫的，trailer 帶 `via agent-token:ID`）、23 §3（開、改標題、標成可以審查、放棄）。

let server: Server
let origin: string
let database: TestDatabaseTarget
let g0: G0Project
let other: G0Project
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
	other = await createG0Project(services, { prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')) })
	startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 20 })
	const app = createApp()
	app.use(createLoopbackGuardHandler({}))
	app.use(createAccessGuardHandler())
	const router = createRouter()
	router.post('/api/auth/sign-in', signInRoute)
	router.post('/api/projects/:slug/tokens', tokensPostRoute)
	router.get('/api/projects/:slug/change-sets', changeSetsGetRoute)
	router.post('/api/projects/:slug/change-sets', changeSetsPostRoute)
	router.get('/api/projects/:slug/change-sets/backups', backupsGetRoute)
	router.post('/api/projects/:slug/change-sets/backups/:changeSetId/restore', restoreRoute)
	router.get('/api/projects/:slug/change-sets/:changeSetId', changeSetGetRoute)
	router.patch('/api/projects/:slug/change-sets/:changeSetId', changeSetPatchRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/ready', readyRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/abandon', abandonRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/sync', syncRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/retarget', retargetRoute)
	router.get('/api/projects/:slug/change-sets/:changeSetId/conflicts', conflictsRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/conflicts/accept-target', acceptTargetRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/backup/overwrite', overwriteBackupRoute)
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
	await other.remote.dispose()
	await database.dispose()
})

describe('change sets over HTTP', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('opens, lists, reads, renames, marks ready and abandons with the session cookie (23 §3)', async () => {
		const base = `/api/projects/${g0.slug}/change-sets`
		const opened = await call('POST', base, adminHeaders, { title: '新增退款流程' })
		expect(opened.status).toBe(201)
		expect(opened.body.changeSet).toMatchObject({ title: '新增退款流程', targetBranch: 'main', state: 'open', draft: true, writeSequence: 0, createdBy: { accountId: adminId, via: '' } })
		const id = opened.body.changeSet.id as string
		expect((await call('GET', base, adminHeaders)).body.changeSets.map((item: { id: string }) => item.id)).toContain(id)
		const detail = await call('GET', `${base}/${id}`, adminHeaders)
		expect(detail.body.changeSet).toMatchObject({ id, authors: [], changedPaths: [], conflicts: [] })
		expect((await call('PATCH', `${base}/${id}`, adminHeaders, { title: '退款流程' })).body.changeSet.title).toBe('退款流程')
		expect((await call('POST', `${base}/${id}/ready`, adminHeaders)).body.changeSet.draft).toBe(false)
		expect((await call('POST', `${base}/${id}/sync`, adminHeaders)).body.changeSet).toMatchObject({ id, writeSequence: 0 })
		expect((await call('GET', `${base}/${id}/conflicts`, adminHeaders)).body.conflicts).toEqual([])
		expect(await call('POST', `${base}/${id}/conflicts/accept-target`, adminHeaders, { path: 'workspace.json' })).toMatchObject({ status: 409, body: { code: 'change_set.no_conflict' } })
		expect(detail.body.changeSet).toMatchObject({ available: true, contentLostAt: null, contentResetAt: null, salvagedPath: null, backup: { divergedAt: null } })
		expect(await call('POST', `${base}/${id}/backup/overwrite`, adminHeaders)).toMatchObject({ status: 409, body: { code: 'change_set.backup_not_diverged' } })
		// 伺服器的 runtime 接上了長期分支的檢查（23 §5.1〔推得：D83〕）：不是長期分支的目標先被擋下。
		const retargeted = await call('POST', `${base}/${id}/retarget`, adminHeaders, { targetBranch: 'nope' })
		expect(retargeted).toMatchObject({ status: 409, body: { code: 'change_set.not_long_lived' } })
		expect((await call('POST', `${base}/${id}/abandon`, adminHeaders)).body.changeSet.state).toBe('abandoned')
		expect((await call('GET', `${base}?state=abandoned`, adminHeaders)).body.changeSets.map((item: { id: string }) => item.id)).toContain(id)
		expect((await call('GET', base, adminHeaders)).body.changeSets.map((item: { id: string }) => item.id)).not.toContain(id)
	})

	it('answers errors as JSON: bad bodies, unknown change sets, missing Origin on cookie writes (29 §3)', async () => {
		const base = `/api/projects/${g0.slug}/change-sets`
		expect(await call('POST', base, adminHeaders, { title: '' })).toMatchObject({ status: 400, body: { code: 'change_set.invalid_title' } })
		expect((await call('POST', base, adminHeaders, { title: 'x', extra: 1 })).status).toBe(400)
		expect(await call('GET', `${base}/0193a1b2-0000-7000-8000-000000000000`, adminHeaders)).toMatchObject({ status: 404, body: { code: 'change_set.not_found' } })
		const { origin: _origin, ...noOrigin } = adminHeaders
		void _origin
		expect(await call('POST', base, noOrigin, { title: 'x' })).toMatchObject({ status: 403, body: { code: 'request.origin_required' } })
		// 不是成員的專案：找不到。
		expect(await call('GET', `/api/projects/${other.slug}/change-sets`, adminHeaders)).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
	})

	it('accepts that project\'s Bearer token: an agent token opens, writes and marks ready as its owner (22 §1.2, D85, D129)', async () => {
		const created = await call('POST', `/api/projects/${g0.slug}/tokens`, adminHeaders, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['config.write'] })
		expect(created.status).toBe(201)
		const secret = created.body.secret as string
		const tokenId = created.body.token.id as string
		const bearer = { 'authorization': `Bearer ${secret}`, 'content-type': 'application/json' }
		const base = `/api/projects/${g0.slug}/change-sets`
		const opened = await call('POST', base, bearer, { title: 'Agent 開的' })
		expect(opened.status).toBe(201)
		expect(opened.body.changeSet.createdBy).toMatchObject({ accountId: adminId, via: `agent-token:${tokenId}` })
		const id = opened.body.changeSet.id as string
		// 內容寫入走服務（MCP 在 P0-17）：token 的權限在寫入閘門裡重新計算，作者記成擁有者透過這個 token。
		const changeSets = getServerRuntime().changeSets
		const written = await changeSets.write(g0.projectId, id, { kind: 'account', accountId: adminId, via: { tokenId, projectId: g0.projectId, permissions: ['config.write'] } }, {
			categories: ['config'],
			run: async (engine) => {
				const current = (await engine.workspace.read('workspace'))!
				return engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, ...partitionNamed('zh-TW') } as WorkspaceManifest })
			},
		})
		expect(written.changeSet.writeSequence).toBe(1)
		const detail = await call('GET', `${base}/${id}`, bearer)
		expect(detail.body.changeSet.authors).toEqual([{ accountId: adminId, displayName: expect.any(String), via: `agent-token:${tokenId}`, categories: ['config'] }])
		expect((await call('POST', `${base}/${id}/ready`, bearer)).body.changeSet.draft).toBe(false)
		// 操作紀錄（P0-16）記下是擁有者透過哪一個 Agent token、當時叫什麼（D129、22 §4）。
		const events = await listAudit((await getPlatformDatabase()).db, { scope: 'project', projectId: g0.projectId })
		expect(events.find(event => event.action === 'change_set.opened' && event.target?.id === id)?.actor).toMatchObject({ accountId: adminId, token: { id: tokenId, type: 'agent' } })
		const row = await (await getPlatformDatabase()).db.selectFrom('audit_log').select(['actor_token_name']).where('action', '=', 'change_set.opened').where('target_id', '=', id).executeTakeFirstOrThrow()
		expect(row.actor_token_name).toBe('Agent')
		expect(events.find(event => event.action === 'change_set.written' && event.target?.id === id)?.details).toMatchObject({ categories: ['config'], sequence: 1 })
		// Agent token 永遠拿不到 merge 權限，但建立者本人（透過他的 token）可以放棄自己的變更集。
		expect((await call('POST', `${base}/${id}/abandon`, bearer)).body.changeSet.state).toBe('abandoned')
		// 別的專案的 token 一律 401（不能拿來探測）。
		expect((await call('GET', `/api/projects/${other.slug}/change-sets`, bearer)).status).toBe(401)
		// 沒有任何撰寫權限的 token 不能開變更集。
		const reader = await call('POST', `/api/projects/${g0.slug}/tokens`, adminHeaders, { name: 'Reader', type: 'personal', expiresInDays: 30, permissions: ['changeset.merge'] })
		const readerHeaders = { 'authorization': `Bearer ${reader.body.secret as string}`, 'content-type': 'application/json' }
		expect(await call('POST', base, readerHeaders, { title: 'no' })).toMatchObject({ status: 403, body: { code: 'auth.scope_denied' } })
		expect((await call('GET', base, readerHeaders)).status).toBe(200)
	})

	it('lists remote backups and refuses to restore one that already exists here (D87, D184)', async () => {
		const base = `/api/projects/${g0.slug}/change-sets`
		const opened = await call('POST', base, adminHeaders, { title: '有備份的' })
		const id = opened.body.changeSet.id as string
		let backups: { id: string; status: string }[] = []
		for (let attempt = 0; attempt < 200 && !backups.some(item => item.id === id); attempt++) {
			await new Promise(resolve => setTimeout(resolve, 25))
			backups = (await call('GET', `${base}/backups`, adminHeaders)).body.backups as { id: string; status: string }[]
		}
		expect(backups.find(item => item.id === id)).toMatchObject({ status: 'open' })
		expect(await call('POST', `${base}/backups/${id}/restore`, adminHeaders)).toMatchObject({ status: 409, body: { code: 'change_set.exists' } })
	})
})
