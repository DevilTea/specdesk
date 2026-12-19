import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import changeSetsPostRoute from '../server/api/projects/[slug]/change-sets.post'
import changeSetGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId].get'
import changeSetWorkspaceRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/workspace.get'
import abandonRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/abandon.post'
import changeSetWorkspacePostRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/workspace.post'
import workspaceRoute from '../server/api/projects/[slug]/workspace.get'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { getTokenService, resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { createG0Project, type G0Project } from './support/g0'
import { git } from './support/git'
import { settledRejectionReport } from './support/rejection-counts'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { currentManifest } from './support/workspace-layout'

// 驗收依據（P0-15）：Workspace 設定的讀取介面給 P0-18 的 Workbench。29 §3、22 §1.2（API 接受 session cookie 或那個專案的
// Bearer token）、D122（所有成員都能讀專案的內容；平台管理員要先加進專案）、29 §8（未初始化的專案也要看得到初始化變更集）、
// D166（專案共用的設定以專案預設分支為準）。伺服器 runtime 把 fetch 之後的「未初始化 → 正常」和個人 token 政策接起來。

let server: Server
let origin: string
let database: TestDatabaseTarget
let g0: G0Project
let adminHeaders: Record<string, string>
let adminId: string

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Readonly<{ status: number; body: Json }>> {
	const response = await fetch(`${origin}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
	return { status: response.status, body: await response.json() as Json }
}

async function cookieOf(account: Readonly<{ username: string; password: string }>): Promise<Record<string, string>> {
	const cookie = await signIn(origin, account)
	return { 'cookie': `${cookie.name}=${cookie.value}`, origin, 'content-type': 'application/json' }
}

beforeAll(async () => {
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	const admin = await createPasswordAccount({ admin: false, accounts: await getAccountService() })
	adminId = admin.id
	const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
	// 未初始化的專案：repo 裡只有 README。
	g0 = await createG0Project(services, { adminAccountId: admin.id, prepare: workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
	startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 60_000 })
	const app = createApp()
	app.use(createLoopbackGuardHandler({}))
	app.use(createAccessGuardHandler())
	const router = createRouter()
	router.post('/api/auth/sign-in', signInRoute)
	router.post('/api/projects/:slug/tokens', tokensPostRoute)
	router.post('/api/projects/:slug/change-sets', changeSetsPostRoute)
	router.get('/api/projects/:slug/change-sets/:changeSetId', changeSetGetRoute)
	router.get('/api/projects/:slug/change-sets/:changeSetId/workspace', changeSetWorkspaceRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/abandon', abandonRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/workspace', changeSetWorkspacePostRoute)
	router.get('/api/projects/:slug/workspace', workspaceRoute)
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
	await g0.remote.dispose()
	await database.dispose()
})

describe('Workspace settings over HTTP', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('shows members the settings: none before initialization, the change set\'s while it is open, the default branch\'s once merged', async () => {
		const base = `/api/projects/${g0.slug}`
		expect(await call('GET', `${base}/workspace`, adminHeaders)).toMatchObject({ status: 200, body: { phase: 'uninitialized', branch: 'main', read: { state: 'absent', branch: 'main' } } })

		const opened = await call('POST', `${base}/change-sets`, adminHeaders, { title: '初始化 Workspace' })
		expect(opened.status).toBe(201)
		const id = opened.body.changeSet.id as string
		expect(await call('GET', `${base}/change-sets/${id}/workspace`, adminHeaders)).toMatchObject({ status: 200, body: { workspace: { state: 'absent' } } })
		const runtime = getServerRuntime()
		// 寫入被拒的計數表（D283、D462）：寫入的路由被服務拒絕時照代碼計數，讀取的路由不算。
		const counted = async () => new Map((await settledRejectionReport()).writes.filter(row => row.project.id === g0.projectId).map(row => [row.code, row.count]))
		const before = await counted()
		// Workbench 的寫入（20 §6、D56）：落在變更集裡，帶 `config.write`。
		const initialized = await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op: 'initialize' } })
		expect(initialized).toMatchObject({ status: 200, body: { written: true, changeSet: { writeSequence: 1 }, settings: { modules: [] } } })
		const enabled = await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op: 'enable_module', module: 'ui' }, expectedRevision: initialized.body.revision })
		expect(enabled).toMatchObject({ status: 200, body: { written: true, settings: { modules: ['ui'] } } })
		expect(await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op: 'enable_module', module: 'api' }, expectedRevision: initialized.body.revision })).toMatchObject({ status: 409, body: { code: 'workspace.revision_conflict' } })
		expect(await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op: 'update', branches: { defaultTarget: 'HEAD' } } })).toMatchObject({ status: 422, body: { code: 'workspace.invalid_settings', diagnostics: [expect.objectContaining({ path: '/branches/defaultTarget' })] } })
		expect((await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op: 'nope' } })).status).toBe(400)
		// D475 拿掉的修改：輸入檢查就拒絕，診斷的訊息說明已經拿掉（D475 (7)）；格式錯誤不算進計數。
		for (const op of ['add_partition', 'rename_partition', 'remove_partition'])
			expect(await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op, name: 'x' } }), op).toMatchObject({ status: 400, body: { code: 'malformed_payload', diagnostics: [{ path: '/change/op', message: expect.stringContaining(`"${op}" is no longer a Workspace settings change`) }] } })
		// workspace.invalid_change：寫的值不對（不存在的模組）帶設定檢查的診斷碼，算；只有輸入的形狀不對（沒有要改的欄位）不算（D480）。
		expect(await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op: 'enable_module', module: 'nope' } })).toMatchObject({ status: 400, body: { code: 'workspace.invalid_change', diagnostics: [{ code: 'workspace.unknown_module', path: '/change/module' }] } })
		expect(await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op: 'update' } })).toMatchObject({ status: 400, body: { code: 'workspace.invalid_change', diagnostics: [{ code: 'workspace.invalid_change', path: '/' }] } })
		const { origin: _origin, ...noOrigin } = adminHeaders
		void _origin
		expect(await call('POST', `${base}/change-sets/${id}/workspace`, noOrigin, { change: { op: 'enable_module', module: 'api' } })).toMatchObject({ status: 403, body: { code: 'request.origin_required' } })
		const afterWrites = await counted()
		for (const code of ['workspace.revision_conflict', 'workspace.invalid_settings', 'workspace.invalid_change']) expect(afterWrites.get(code), code).toBe((before.get(code) ?? 0) + 1)
		expect(await call('GET', `${base}/change-sets/${id}/workspace`, adminHeaders)).toMatchObject({ status: 200, body: { workspace: { state: 'valid', revision: enabled.body.revision, settings: { modules: ['ui'] } } } })

		// 模擬 P0-13 的 merge；伺服器 runtime 在 fetch 之後把專案轉成正常。
		const head = git(g0.clone, 'rev-parse', `refs/specdesk/change-sets/${id}`).trim()
		git(g0.clone, 'push', '-q', g0.remote.path, `${head}:refs/heads/main`)
		await runtime.fetcher.fetchNow(g0.projectId)
		expect(await call('GET', `${base}/workspace`, adminHeaders)).toMatchObject({ status: 200, body: { phase: 'ready', branch: 'main', read: { state: 'valid', commit: head, settings: { modules: ['ui'] } } } })
		expect(await call('GET', `${base}/workspace?branch=nope`, adminHeaders)).toMatchObject({ status: 200, body: { read: { state: 'missing_ref', branch: 'nope' } } })
		expect(await call('GET', `${base}/workspace?branch=a&branch=b`, adminHeaders)).toMatchObject({ status: 400, body: { code: 'workspace.invalid_change' } })
		expect(await counted()).toEqual(afterWrites)
	})

	// P0-18：Workbench 顯示要核准的內容時，以變更集的 base 為基準（D182），目標分支之後的新修改不會被看成變更集改回去。
	it('reads the settings at a change set\'s own base, only to its members, and no other commit', async () => {
		const base = `/api/projects/${g0.slug}`
		const opened = await call('POST', `${base}/change-sets`, adminHeaders, { title: 'disable ui' })
		expect(opened.status).toBe(201)
		const id = opened.body.changeSet.id as string
		expect((await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op: 'disable_module', module: 'ui' } })).status).toBe(200)
		const atBase = await call('GET', `${base}/change-sets/${id}/workspace?at=base`, adminHeaders)
		expect(atBase).toMatchObject({ status: 200, body: { workspace: { state: 'valid', commit: opened.body.changeSet.baseCommit, settings: { modules: ['ui'] } } } })
		expect(await call('GET', `${base}/change-sets/${id}/workspace`, adminHeaders)).toMatchObject({ status: 200, body: { workspace: { state: 'valid', settings: { modules: [] } } } })
		// 只接受 base；其他值是 400，不接受任意的 commit。
		expect(await call('GET', `${base}/change-sets/${id}/workspace?at=${opened.body.changeSet.headCommit as string}`, adminHeaders)).toMatchObject({ status: 400, body: { code: 'workspace.invalid_at' } })
		// 一般的變更集沒有來源（只有合併變更集有，D127、D180）。
		expect(await call('GET', `${base}/change-sets/${id}/workspace?at=source`, adminHeaders)).toMatchObject({ status: 400, body: { code: 'workspace.invalid_at' } })
		// 不是成員的人：讀不到，也不能拿 at 探測（一律 404）。
		const outsider = await cookieOf(await createPasswordAccount({ accounts: await getAccountService() }))
		expect(await call('GET', `${base}/change-sets/${id}/workspace?at=base`, outsider)).toMatchObject({ status: 404 })
		expect(await call('GET', `${base}/change-sets/${id}/workspace?at=nope`, outsider)).toMatchObject({ status: 404 })
		expect((await call('GET', `${base}/change-sets/${id}/workspace?at=base`, {})).status).toBe(401)
		// 已經關閉的變更集：不對的 at 一樣是 400（權限照讀變更集的檢查，不必讀它的 worktree）。
		expect((await call('POST', `${base}/change-sets/${id}/abandon`, adminHeaders)).status).toBe(200)
		expect(await call('GET', `${base}/change-sets/${id}/workspace?at=nope`, adminHeaders)).toMatchObject({ status: 400, body: { code: 'workspace.invalid_at' } })
		expect(await call('GET', `${base}/change-sets/${id}/workspace?at=nope`, outsider)).toMatchObject({ status: 404 })
	})

	it('accepts that project\'s Bearer token and refuses non-members, platform administrators included (D122, 22 §1.2)', async () => {
		const created = await call('POST', `/api/projects/${g0.slug}/tokens`, adminHeaders, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['config.write'] })
		expect(created.status).toBe(201)
		const bearer = { authorization: `Bearer ${created.body.secret as string}` }
		expect(await call('GET', `/api/projects/${g0.slug}/workspace`, bearer)).toMatchObject({ status: 200, body: { read: { state: expect.any(String) } } })
		const outsider = await cookieOf(await createPasswordAccount({ accounts: await getAccountService() }))
		expect(await call('GET', `/api/projects/${g0.slug}/workspace`, outsider)).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
		const platformAdmin = await cookieOf(await createPasswordAccount({ admin: true, accounts: await getAccountService() }))
		expect(await call('GET', `/api/projects/${g0.slug}/workspace`, platformAdmin)).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
		expect((await call('GET', `/api/projects/${g0.slug}/workspace`, {})).status).toBe(401)
	})

	it('wires the Workspace personal token policy into token checks on the server (22 §1.2, D85, D166)', async () => {
		const created = await call('POST', `/api/projects/${g0.slug}/tokens`, adminHeaders, { name: 'CI', type: 'personal', expiresInDays: 30, permissions: ['config.write', 'changeset.merge'] })
		expect(created.status).toBe(201)
		const tokenId = created.body.token.id as string
		const permissions = async () => {
			const checked = await (await getTokenService()).recheck(tokenId, g0.projectId)
			return checked.ok ? checked.identity.permissions : []
		}
		expect(await permissions()).toEqual(['config.write', 'changeset.merge'])
		// 有人直接在預設分支把政策改成禁止（之後一樣要經過變更集；這裡只看伺服器讀的是預設分支上的版本）。
		const work = g0.remote.workTree
		git(work, 'fetch', '-q', 'origin')
		git(work, 'reset', '-q', '--hard', 'origin/main')
		await mkdir(join(work, '.specdesk'), { recursive: true })
		await writeFile(join(work, '.specdesk', 'workspace.json'), resourceJsonBytes({ ...currentManifest(), personalTokenElevatedPermissions: 'deny' }))
		git(work, 'commit', '-q', '-am', 'deny elevated personal tokens')
		git(work, 'push', '-q', 'origin', 'main')
		await getServerRuntime().fetcher.fetchNow(g0.projectId)
		expect(await permissions()).toEqual(['config.write'])
	})

	it('refuses a write to conflicted settings without the target version\'s expectedRevision, or with the change set\'s old one (D230, 23 §4)', async () => {
		// 自己的專案（main 上已經有 Workspace）：不依賴前面的測試，也不改動共用的 g0。
		const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
		const project = await createG0Project(services, { adminAccountId: adminId, prepare: async (workTree) => {
			await mkdir(join(workTree, '.specdesk'), { recursive: true })
			await writeFile(join(workTree, '.specdesk', 'workspace.json'), resourceJsonBytes(currentManifest()))
		} })
		try {
			await getServerRuntime().fetcher.fetchNow(project.projectId)
			await conflictedSettingsOverHttp(project)
		}
		finally { await project.remote.dispose() }
	})

	async function conflictedSettingsOverHttp(project: G0Project): Promise<void> {
		const base = `/api/projects/${project.slug}`
		const opened = await call('POST', `${base}/change-sets`, adminHeaders, { title: 'D230 衝突' })
		expect(opened.status, JSON.stringify(opened.body)).toBe(201)
		const id = opened.body.changeSet.id as string
		const ours = await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op: 'enable_module', module: 'test' } })
		expect(ours.status, JSON.stringify(ours.body)).toBe(200)
		// 有人直接在目標分支改了同一個資源，內容不同。
		const work = project.remote.workTree
		git(work, 'fetch', '-q', 'origin')
		git(work, 'reset', '-q', '--hard', 'origin/main')
		const merged = JSON.parse(git(work, 'show', 'HEAD:.specdesk/workspace.json')) as Record<string, unknown>
		await writeFile(join(work, '.specdesk', 'workspace.json'), resourceJsonBytes({ ...merged, modules: ['api'] }))
		git(work, 'commit', '-q', '-am', 'edit on the target branch')
		git(work, 'push', '-q', 'origin', 'main')
		await getServerRuntime().fetcher.fetchNow(project.projectId)
		const changeSet = async () => (await call('GET', `${base}/change-sets/${id}`, adminHeaders)).body.changeSet
		expect((await changeSet()).conflicts).toEqual([{ path: 'workspace.json', kind: 'workspace', key: 'workspace' }])
		// 沒帶、或帶我方的舊 revision：409，回傳衝突的診斷。
		for (const extra of [{}, { expectedRevision: ours.body.revision }]) {
			const refused = await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op: 'enable_module', module: 'ui' }, ...extra })
			expect(refused, JSON.stringify(extra)).toMatchObject({ status: 409, body: { code: 'workspace.revision_conflict' } })
		}
		expect(await changeSet()).toMatchObject({ writeSequence: 1, conflicts: [{ path: 'workspace.json' }] })
		// 讀目標分支的版本、帶它的 revision：解決衝突。
		const target = await call('GET', `${base}/change-sets/${id}/workspace`, adminHeaders)
		expect(target.body.workspace).toMatchObject({ state: 'valid', settings: { modules: ['api'] } })
		const resolved = await call('POST', `${base}/change-sets/${id}/workspace`, adminHeaders, { change: { op: 'enable_module', module: 'ui' }, expectedRevision: target.body.workspace.revision })
		expect(resolved).toMatchObject({ status: 200, body: { written: true, changeSet: { writeSequence: 2, conflicts: [] }, settings: { modules: expect.arrayContaining(['api', 'ui']) } } })
		expect((await call('POST', `${base}/change-sets/${id}/abandon`, adminHeaders, {})).status).toBe(200)
	}

	it('serves config.read while the credentials have failed and while the project is archived (29 §8, D197)', async () => {
		const projects = await getProjectService()
		await projects.setCredentialsFailed(g0.projectId, true, { kind: 'cli', label: 'test' }, 'auth')
		expect(await call('GET', `/api/projects/${g0.slug}/workspace`, adminHeaders)).toMatchObject({ status: 200, body: { phase: 'ready' } })
		await projects.setCredentialsFailed(g0.projectId, false, { kind: 'cli', label: 'test' })
		await getServerRuntime().lifecycle.archive(g0.projectId, { kind: 'cli', label: 'test' })
		expect(await call('GET', `/api/projects/${g0.slug}/workspace`, adminHeaders)).toMatchObject({ status: 200, body: { phase: 'ready', read: { state: 'valid' } } })
	})
})
