import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import threadsPostRoute from '../server/api/projects/[slug]/review-threads.post'
import threadGetRoute from '../server/api/projects/[slug]/review-threads/[threadId].get'
import messagesPostRoute from '../server/api/projects/[slug]/review-threads/[threadId]/messages.post'
import resolveRoute from '../server/api/projects/[slug]/review-threads/[threadId]/resolve.post'
import messagePatchRoute from '../server/api/projects/[slug]/review-threads/[threadId]/messages/[position].patch'
import messageDeleteRoute from '../server/api/projects/[slug]/review-threads/[threadId]/messages/[position].delete'
import decisionPatchRoute from '../server/api/projects/[slug]/review-threads/[threadId]/decision.patch'
import decisionDeleteRoute from '../server/api/projects/[slug]/review-threads/[threadId]/decision.delete'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { closeServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { createG0Project, type G0Project } from './support/g0'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-11）：修改、撤回和標記刪除的 HTTP 介面（27 §4 第 6 點、D75），resolve 帶 Decision（D76、D125）。29 §8、D197：留言照
// `content.comment`、Decision 照 `thread.finalize`，封存的專案都拒絕；標記刪除在封存時也可以（D583）；22 §1.2、27 §2：Agent token 不能定案，也不能改 Decision。伺服器的
// 接線（runtime.ts）：留言串服務帶歸檔的讀取。

const FEATURE = '01936b3e-7d2a-7c4e-8f00-0000000000f2'
const R0 = '01936b3e-7d2a-7c4e-8f00-0000000000f3'
const CLI = { kind: 'cli', label: 'test' } as const

let server: Server
let origin: string
let database: TestDatabaseTarget
let g0: G0Project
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
	const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
	g0 = await createG0Project(services, { adminAccountId: admin.id, prepare: async (workTree) => {
		await writeCurrentWorkspace(join(workTree, '.specdesk'))
		await mkdir(join(workTree, '.specdesk', 'semantic', 'features'), { recursive: true })
		await mkdir(join(workTree, '.specdesk', 'semantic', 'rules'), { recursive: true })
		await writeFile(join(workTree, '.specdesk', 'semantic', 'features', `${FEATURE}.json`), resourceJsonBytes({ id: FEATURE, title: '收藏', summary: '收藏專案', rank: 'a0' }))
		await writeFile(join(workTree, '.specdesk', 'semantic', 'rules', `${R0}.json`), resourceJsonBytes({ id: R0, parent: FEATURE, rank: 'a2', statement: [{ text: '收藏最多 50 個' }] }))
	} })
	// 專案管理加上 PM（語意規格的定案權限）。
	const roles = await services.projects.listRoles(g0.projectId, CLI)
	await services.projects.setMemberRoles(g0.projectId, admin.id, roles.filter(role => ['project-admin', 'pm'].includes(role.template ?? '')).map(role => role.id), CLI)
	startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 20 })
	const app = createApp()
	app.use(createLoopbackGuardHandler({}))
	app.use(createAccessGuardHandler())
	const router = createRouter()
	router.post('/api/auth/sign-in', signInRoute)
	router.post('/api/projects/:slug/tokens', tokensPostRoute)
	router.post('/api/projects/:slug/review-threads', threadsPostRoute)
	router.get('/api/projects/:slug/review-threads/:threadId', threadGetRoute)
	router.post('/api/projects/:slug/review-threads/:threadId/messages', messagesPostRoute)
	router.post('/api/projects/:slug/review-threads/:threadId/resolve', resolveRoute)
	router.patch('/api/projects/:slug/review-threads/:threadId/messages/:position', messagePatchRoute)
	router.delete('/api/projects/:slug/review-threads/:threadId/messages/:position', messageDeleteRoute)
	router.patch('/api/projects/:slug/review-threads/:threadId/decision', decisionPatchRoute)
	router.delete('/api/projects/:slug/review-threads/:threadId/decision', decisionDeleteRoute)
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

describe('review archive and Decisions over HTTP (P1-11)', () => {
	it('edits, withdraws and records Decisions through the four routes; Agent tokens never touch a Decision; an archived project refuses changes and only marks deleted (D583)', async () => {
		const base = `/api/projects/${g0.slug}/review-threads`
		const opened = await call('POST', base, headers, { anchor: { node: R0 }, at: { branch: 'main' }, body: '上限要再確認' })
		expect(opened.status, JSON.stringify(opened.body)).toBe(201)
		const id = opened.body.thread.id as string
		await call('POST', `${base}/${id}/messages`, headers, { body: '補充', at: { branch: 'main' } })
		// 修改、撤回自己的訊息。
		expect(await call('PATCH', `${base}/${id}/messages/0`, headers, { body: '上限 50 要再確認' })).toMatchObject({ status: 200, body: { message: { position: 0, body: '上限 50 要再確認', editedAt: expect.any(String) } } })
		expect(await call('DELETE', `${base}/${id}/messages/1`, headers)).toMatchObject({ status: 200, body: { removal: 'withdrawn', message: { withdrawn: true, body: '' } } })
		expect(await call('PATCH', `${base}/${id}/messages/7`, headers, { body: 'x' })).toMatchObject({ status: 404, body: { code: 'review.not_found' } })
		expect(await call('PATCH', `${base}/${id}/messages/abc`, headers, { body: 'x' })).toMatchObject({ status: 400, body: { code: 'review.invalid_input' } })
		expect((await call('PATCH', `${base}/${id}/messages/0`, headers, { body: 'x', extra: 1 })).status).toBe(400)
		// resolve 帶 Decision；修改 Decision。
		const resolved = await call('POST', `${base}/${id}/resolve`, headers, { at: { branch: 'main' }, decision: '維持 50 個' })
		expect(resolved).toMatchObject({ status: 200, body: { thread: { state: 'resolved', decision: { body: '維持 50 個' }, archive: { state: 'pending' } } } })
		expect(await call('PATCH', `${base}/${id}/decision`, headers, { body: '維持 50 個，超過時提示' })).toMatchObject({ status: 200, body: { thread: { decision: { body: '維持 50 個，超過時提示' } } } })
		// Agent token：不能改、不能撤回 Decision（22 §1.2、27 §2）。
		const agent = await call('POST', `/api/projects/${g0.slug}/tokens`, headers, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['semantic.write'] })
		const bearer = { 'authorization': `Bearer ${agent.body.secret as string}`, 'content-type': 'application/json' }
		expect(await call('PATCH', `${base}/${id}/decision`, bearer, { body: 'Agent 改' })).toMatchObject({ status: 403, body: { code: 'review.agent_not_allowed' } })
		expect(await call('DELETE', `${base}/${id}/decision`, bearer)).toMatchObject({ status: 403, body: { code: 'review.agent_not_allowed' } })
		// 撤回 Decision。
		expect(await call('DELETE', `${base}/${id}/decision`, headers)).toMatchObject({ status: 200, body: { removal: 'withdrawn', thread: { decision: null } } })
		expect(await call('DELETE', `${base}/${id}/decision`, headers)).toMatchObject({ status: 409, body: { code: 'review.invalid_transition' } })
		// 封存的專案是唯讀的（29 §8）：修改都拒絕；刪除照樣可以，但是只標記刪除、不撤回（D583）。
		await (await getProjectService()).archive(g0.projectId, CLI)
		for (const [method, path, body] of [
			['PATCH', `${base}/${id}/messages/0`, { body: 'x' }],
			['PATCH', `${base}/${id}/decision`, { body: 'x' }],
		] as const) expect(await call(method, path, headers, body)).toMatchObject({ status: 409, body: { code: 'project.archived' } })
		expect(await call('DELETE', `${base}/${id}/messages/0`, headers)).toMatchObject({ status: 200, body: { removal: 'tombstone', message: { body: '', deleted: { by: expect.any(String) } } } })
		// Decision 已經撤回了：沒有東西可以標記。
		expect(await call('DELETE', `${base}/${id}/decision`, headers)).toMatchObject({ status: 409, body: { code: 'review.invalid_transition' } })
		// 讀取照樣可以。
		expect(await call('GET', `${base}/${id}`, headers)).toMatchObject({ status: 200, body: { thread: { id } } })
	}, 60_000)
})
