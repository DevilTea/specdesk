import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import impactThreadsPostRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/impact-threads.post'
import impactConfirmationsGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/impact-confirmations.get'
import mergeRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/merge.post'
import resolveRoute from '../server/api/projects/[slug]/review-threads/[threadId]/resolve.post'
import dismissRoute from '../server/api/projects/[slug]/review-threads/[threadId]/dismiss.post'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { createSemanticService } from '../src/server/projects/semantic'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { createG0Project, type G0Project } from './support/g0'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-14）：影響確認串的 HTTP 介面（27 §3.1；`reviews-http.ts`）和伺服器的接線（`runtime.ts`）：開影響確認串（人和 Agent 都能開，
// D148）、讀變更集的影響確認、resolve 帶寫入序號（D151）、不能 dismiss；merge 的路由照「影響確認」一列擋（22 §3、D149）；寫入之後確認過的
// 上游又被修改時自動開新的一串（D152，變更集服務的 `afterWrite`）。

const FEATURE = '01936b3e-7d2a-7c4e-8f00-0000000000e1'
const R0 = '01936b3e-7d2a-7c4e-8f00-0000000000e2'
const S0 = '01936b3e-7d2a-7c4e-8f00-0000000000e3'
const CLI = { kind: 'cli', label: 'test' } as const

let server: Server
let origin: string
let database: TestDatabaseTarget
let g0: G0Project
let adminId: string
let headers: Record<string, string>

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

async function call(method: string, path: string, with_: Record<string, string>, body?: unknown): Promise<Readonly<{ status: number; body: Json }>> {
	const response = await fetch(`${origin}${path}`, { method, headers: with_, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
	return { status: response.status, body: await response.json() as Json }
}

beforeAll(async () => {
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	const admin = await createPasswordAccount({ admin: false, accounts: await getAccountService() })
	adminId = admin.id
	const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
	g0 = await createG0Project(services, { adminAccountId: admin.id, prepare: async (workTree) => {
		await writeCurrentWorkspace(join(workTree, '.specdesk'))
		await mkdir(join(workTree, '.specdesk', 'semantic', 'features'), { recursive: true })
		await mkdir(join(workTree, '.specdesk', 'semantic', 'rules'), { recursive: true })
		await mkdir(join(workTree, '.specdesk', 'semantic', 'scenarios'), { recursive: true })
		await writeFile(join(workTree, '.specdesk', 'semantic', 'features', `${FEATURE}.json`), resourceJsonBytes({ id: FEATURE, title: '收藏', summary: '收藏專案', rank: 'a0' }))
		await writeFile(join(workTree, '.specdesk', 'semantic', 'rules', `${R0}.json`), resourceJsonBytes({ id: R0, parent: FEATURE, rank: 'a2', statement: [{ text: '收藏最多 50 個' }] }))
		await writeFile(join(workTree, '.specdesk', 'semantic', 'scenarios', `${S0}.json`), resourceJsonBytes({ id: S0, title: '收藏到上限', given: [], when: [{ text: [{ text: '收藏' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [R0] }))
	} })
	// 專案管理、專案設定（merge）加上 PM（語意規格的撰寫、核准和定案）。
	const roles = await services.projects.listRoles(g0.projectId, CLI)
	await services.projects.setMemberRoles(g0.projectId, admin.id, roles.filter(role => ['project-admin', 'project-settings', 'pm'].includes(role.template ?? '')).map(role => role.id), CLI)
	startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 20 })
	const app = createApp()
	app.use(createLoopbackGuardHandler({}))
	app.use(createAccessGuardHandler())
	const router = createRouter()
	router.post('/api/auth/sign-in', signInRoute)
	router.post('/api/projects/:slug/tokens', tokensPostRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/impact-threads', impactThreadsPostRoute)
	router.get('/api/projects/:slug/change-sets/:changeSetId/impact-confirmations', impactConfirmationsGetRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/merge', mergeRoute)
	router.post('/api/projects/:slug/review-threads/:threadId/resolve', resolveRoute)
	router.post('/api/projects/:slug/review-threads/:threadId/dismiss', dismissRoute)
	app.use(router)
	server = createServer(toNodeListener(app))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	const cookie = await signIn(origin, admin)
	headers = { 'cookie': `${cookie.name}=${cookie.value}`, origin, 'content-type': 'application/json' }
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

describe('impact confirmation threads over HTTP (P1-14)', () => {
	it('opens, reads and confirms impact threads through the routes, blocks the merge route until confirmed, and reopens after the upstream changes again', async () => {
		const runtime = getServerRuntime()
		const actor = { kind: 'account', accountId: adminId } as const
		const semantic = createSemanticService({ changeSets: () => runtime.changeSets })
		const editR0 = async (changeSetId: string, statement: string) => {
			const rule = await semantic.node(g0.projectId, changeSetId, R0, actor)
			await semantic.write(g0.projectId, changeSetId, { operations: [{ op: 'update', id: R0, data: { statement } }], expectedRevisions: { [R0]: rule.resource.revision } }, actor)
		}
		const changeSet = await runtime.changeSets.open(g0.projectId, { title: '收藏上限' }, actor)
		await editR0(changeSet.id, '收藏最多 100 個')
		await runtime.changeSets.markReady(g0.projectId, changeSet.id, actor)
		const base = `/api/projects/${g0.slug}/change-sets/${changeSet.id}`
		const approve = async () => {
			const current = await runtime.changeSets.get(g0.projectId, changeSet.id, actor)
			const pm = (await (await getProjectService()).listRoles(g0.projectId, CLI)).find(role => role.template === 'pm')!.id
			await runtime.approvals.approve(g0.projectId, changeSet.id, { writeSequence: current.writeSequence, targetGeneration: current.targetGeneration, roleIds: [pm] }, actor)
		}
		// 讀影響確認：S0 受影響、還沒列在任何影響確認串裡。
		expect(await call('GET', `${base}/impact-confirmations`, headers)).toMatchObject({ status: 200, body: { resources: [{ id: S0, status: 'unlisted', changed: false }], categories: [{ category: 'semantic', finalizers: true }] } })
		// merge 的路由照「影響確認」一列擋（伺服器的接線）。
		await approve()
		const blocked = await call('POST', `${base}/merge`, headers)
		expect(blocked).toMatchObject({ status: 409, body: { code: 'merge.restrictions' } })
		expect((blocked.body.diagnostics as { code: string; path: string }[]).map(item => [item.code, item.path])).toEqual([['merge.impact_confirmations', `/impact/${S0}`]])
		// 開：分類不對是 400；Agent token 開的照樣是阻擋性（D148）。
		expect((await call('POST', `${base}/impact-threads`, headers, { category: 'nope', body: 'x' })).status).toBe(400)
		const agent = await call('POST', `/api/projects/${g0.slug}/tokens`, headers, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['semantic.write'] })
		const bearer = { 'authorization': `Bearer ${agent.body.secret as string}`, 'content-type': 'application/json' }
		const opened = await call('POST', `${base}/impact-threads`, bearer, { category: 'semantic', body: '上限改了' })
		expect(opened).toMatchObject({ status: 201, body: { thread: { kind: 'impact', blocking: true, impact: { category: 'semantic', affected: [{ id: S0 }] } }, notified: [adminId] } })
		expect(await call('POST', `${base}/impact-threads`, headers, { category: 'semantic', body: '再開一次' })).toMatchObject({ status: 409, body: { code: 'review.impact_nothing_to_confirm' } })
		const thread = `/api/projects/${g0.slug}/review-threads/${opened.body.thread.id as string}`
		// 確認：不能 dismiss；Agent 不能確認；沒帶寫入序號是 400、過時的是 409；看過清單的寫入序號才確認得了。
		expect(await call('POST', `${thread}/dismiss`, headers, {})).toMatchObject({ status: 409, body: { code: 'review.invalid_transition' } })
		expect(await call('POST', `${thread}/resolve`, bearer, { writeSequence: 1 })).toMatchObject({ status: 403, body: { code: 'review.agent_not_allowed' } })
		expect(await call('POST', `${thread}/resolve`, headers, {})).toMatchObject({ status: 400, body: { code: 'review.invalid_input' } })
		expect(await call('POST', `${thread}/resolve`, headers, { writeSequence: 7 })).toMatchObject({ status: 409, body: { code: 'review.impact_stale' } })
		expect(await call('POST', `${thread}/resolve`, headers, { writeSequence: 1 })).toMatchObject({ status: 200, body: { thread: { state: 'resolved', impact: { confirmation: { unaffected: [S0], causes: [{ node: S0, upstream: [R0] }] } } } } })
		// 確認過的上游又被修改：伺服器自動開新的一串（D152）。
		await editR0(changeSet.id, '收藏最多 200 個')
		const reopened = await call('GET', `${base}/impact-confirmations`, headers)
		expect(reopened.body.resources).toEqual([expect.objectContaining({ id: S0, status: 'pending' })])
		const newThread = (reopened.body.threads as { id: string; state: string }[]).find(item => item.state === 'open')!
		expect(await call('POST', `/api/projects/${g0.slug}/review-threads/${newThread.id}/resolve`, headers, { writeSequence: 2 })).toMatchObject({ status: 200 })
		await approve()
		expect(await call('POST', `${base}/merge`, headers)).toMatchObject({ status: 200, body: { changeSet: { state: 'merged' } } })
	}, 120_000)
})
