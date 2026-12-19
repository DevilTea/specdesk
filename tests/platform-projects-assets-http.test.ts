import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import changeSetsPostRoute from '../server/api/projects/[slug]/change-sets.post'
import changeSetGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId].get'
import syncRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/sync.post'
import assetsGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/assets.get'
import assetsPostRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/assets.post'
import assetGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId].get'
import assetPatchRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId].patch'
import assetDeleteRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId].delete'
import assetContentGetRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId]/content.get'
import assetContentPutRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId]/content.put'
import assetRestoreRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId]/restore.post'
import { assetDigest } from '../src/domain/assets'
import { resourceJsonBytes } from '../src/persistence/file-native'
import type { DatabaseKind } from '../src/platform/database/connection'
import { loadPlatformConfig, resolveSpecdeskHome, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import type { ProjectActor } from '../src/platform/projects/service'
import { createAccessGuardHandler } from '../src/server/access/http'
import { BODY_DRAIN_MS } from '../src/server/capped-body'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { projectDataLayout } from '../src/server/projects/layout'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createG0Project, type G0Project } from './support/g0'
import { git } from './support/git'
import { settledRejectionReport } from './support/rejection-counts'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（D251，GitHub issue #78）：人在 Workbench 上傳、替換、改名、軟刪除和復原 Asset 走 HTTP，和 MCP 呼叫同一組服務：
// - 權限和 MCP 相同（D154：有任何一個內容分類的撰寫權限就能寫；22 §1.1：所有成員都能讀，不是成員的人 404）；
// - 大小上限和類型檢查相同（D249），超過上限的 body 不先整個讀進來（`Content-Length` 太大時不讀，chunked 讀到超過就停）；
// - revision 和衝突時的 `expectedRevision`（D230）相同；
// - session cookie 的寫入照 29 §3、D186 要帶相符的 `Origin`；body 只接受 `application/octet-stream`，不接受跨站表單能送的類型。
// SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
const MAX = 2048
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4])
const PNG2 = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 9, 9, 9, 9])
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
/** 遠端一開始就有的 Asset（D230 的衝突用）。 */
const SEEDED_ID = '01936b3e-7d2a-7c4e-8f00-0000000000c1'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
type Reply = Readonly<{ status: number; body: Json; headers: Headers }>

async function seedAsset(workspaceRoot: string, name = 'seed.png'): Promise<void> {
	const directory = join(workspaceRoot, 'assets', SEEDED_ID)
	await mkdir(directory, { recursive: true })
	await writeFile(join(directory, 'content'), PNG)
	await writeFile(join(directory, 'asset.json'), resourceJsonBytes({ id: SEEDED_ID, name, mediaType: 'image/png', size: PNG.length, digest: assetDigest(PNG) }))
}

describe.each(TEST_DATABASE_KINDS)('Assets over HTTP on %s (D251)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS * 3 }, (kind: DatabaseKind) => {
	let database: TestDatabaseTarget
	let g0: G0Project
	let server: Server
	let origin: string
	let admin: Record<string, string>
	let base: string

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home, SPECDESK_ASSET_MAX_BYTES: String(MAX) }))
		await startPlatformDatabase(database.config)
		const owner = await createPasswordAccount({ accounts: await getAccountService() })
		g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }, {
			adminAccountId: owner.id,
			prepare: async (workTree) => {
				await writeCurrentWorkspace(join(workTree, '.specdesk'))
				await seedAsset(join(workTree, '.specdesk'))
			},
		})
		startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 60_000 })
		const app = createApp()
		app.use(createLoopbackGuardHandler({}))
		app.use(createAccessGuardHandler())
		const router = createRouter()
		router.post('/api/auth/sign-in', signInRoute)
		router.post('/api/projects/:slug/tokens', tokensPostRoute)
		router.post('/api/projects/:slug/change-sets', changeSetsPostRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId', changeSetGetRoute)
		router.post('/api/projects/:slug/change-sets/:changeSetId/sync', syncRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/assets', assetsGetRoute)
		router.post('/api/projects/:slug/change-sets/:changeSetId/assets', assetsPostRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/assets/:assetId', assetGetRoute)
		router.patch('/api/projects/:slug/change-sets/:changeSetId/assets/:assetId', assetPatchRoute)
		router.delete('/api/projects/:slug/change-sets/:changeSetId/assets/:assetId', assetDeleteRoute)
		router.get('/api/projects/:slug/change-sets/:changeSetId/assets/:assetId/content', assetContentGetRoute)
		router.put('/api/projects/:slug/change-sets/:changeSetId/assets/:assetId/content', assetContentPutRoute)
		router.post('/api/projects/:slug/change-sets/:changeSetId/assets/:assetId/restore', assetRestoreRoute)
		app.use(router)
		server = createServer(toNodeListener(app))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		admin = await cookieOf(owner)
		base = `/api/projects/${g0.slug}`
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
		await rm(projectDataLayout(resolveSpecdeskHome(), g0.projectId).root, { recursive: true, force: true })
		await g0.remote.dispose()
		await database.dispose()
	})

	async function cookieOf(account: Readonly<{ username: string; password: string }>): Promise<Record<string, string>> {
		const cookie = await signIn(origin, account)
		return { cookie: `${cookie.name}=${cookie.value}`, origin }
	}

	async function reply(response: Response): Promise<Reply> {
		const text = await response.text()
		return { status: response.status, body: text === '' ? {} : JSON.parse(text) as Json, headers: response.headers }
	}

	async function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
		return reply(await fetch(`${origin}${path}`, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }))
	}

	/** 原始位元組的上傳或替換（Workbench 的寫法）。 */
	async function send(method: 'POST' | 'PUT', path: string, headers: Record<string, string>, content: Uint8Array, query: Record<string, string>, contentType = 'application/octet-stream'): Promise<Reply> {
		const search = new URLSearchParams(query).toString()
		return reply(await fetch(`${origin}${path}${search ? `?${search}` : ''}`, { method, headers: { ...headers, 'content-type': contentType }, body: new Uint8Array(content) }))
	}

	const upload = (changeSetId: string, headers: Record<string, string>, content: Uint8Array, query: Record<string, string>, contentType?: string) => send('POST', `${base}/change-sets/${changeSetId}/assets`, headers, content, query, contentType)
	const replace = (changeSetId: string, assetId: string, headers: Record<string, string>, content: Uint8Array, query: Record<string, string>) => send('PUT', `${base}/change-sets/${changeSetId}/assets/${assetId}/content`, headers, content, query)

	async function openChangeSet(headers: Record<string, string> = admin, title = 'Asset'): Promise<string> {
		const opened = await call('POST', `${base}/change-sets`, headers, { title })
		expect(opened.status, JSON.stringify(opened.body)).toBe(201)
		return opened.body.changeSet.id as string
	}

	const writeSequence = async (id: string) => (await call('GET', `${base}/change-sets/${id}`, admin)).body.changeSet.writeSequence as number

	/** 專案的新成員，帶一個只有這些權限的職責，已經登入。 */
	async function memberWith(permissions: readonly string[]): Promise<Record<string, string>> {
		const projects = await getProjectService()
		const role = await projects.createRole(g0.projectId, { name: `r-${Math.random().toString(16).slice(2, 8)}`, permissions }, CLI)
		const account = await createPasswordAccount({ accounts: await getAccountService() })
		await projects.addMember(g0.projectId, { accountId: account.id, roleIds: [role.id] }, CLI)
		return cookieOf(account)
	}

	it('uploads, replaces, renames, soft-deletes and restores an Asset with the Workbench session, the same service as MCP', async () => {
		const id = await openChangeSet()
		const uploaded = await upload(id, admin, PNG, { name: '品牌標誌.png', mediaType: 'image/png' })
		expect(uploaded, JSON.stringify(uploaded.body)).toMatchObject({ status: 201, body: { written: true, changeSet: { id, writeSequence: 1 }, asset: { name: '品牌標誌.png', mediaType: 'image/png', size: PNG.length, digest: assetDigest(PNG), deleted: false } } })
		const asset = uploaded.body.asset as Json
		// 檔案在變更集的 head 裡（20 §8：assets/<id>/）；內容就是上傳的位元組。
		const head = (await call('GET', `${base}/change-sets/${id}`, admin)).body.changeSet.headCommit as string
		expect(git(g0.clone, 'ls-tree', '-r', '--name-only', head, `.specdesk/assets/${asset.id as string}`).trim().split('\n')).toEqual([`.specdesk/assets/${asset.id as string}/asset.json`, `.specdesk/assets/${asset.id as string}/content`])
		const content = await fetch(`${origin}${base}/change-sets/${id}/assets/${asset.id as string}/content`, { headers: admin })
		expect(content.headers.get('content-type')).toBe('image/png')
		expect(Buffer.from(await content.arrayBuffer())).toEqual(PNG)
		// 列表帶目前的大小上限，給 Workbench 先提示。
		expect(await call('GET', `${base}/change-sets/${id}/assets`, admin)).toMatchObject({ status: 200, body: { assets: expect.arrayContaining([expect.objectContaining({ id: asset.id })]), maxBytes: MAX } })

		const replaced = await replace(id, asset.id as string, admin, PNG2, { expectedRevision: asset.revision as string, mediaType: 'image/png' })
		expect(replaced, JSON.stringify(replaced.body)).toMatchObject({ status: 200, body: { written: true, asset: { id: asset.id, name: '品牌標誌.png', size: PNG2.length, digest: assetDigest(PNG2) } } })
		const renamed = await call('PATCH', `${base}/change-sets/${id}/assets/${asset.id as string}`, admin, { expectedRevision: replaced.body.asset.revision, name: 'logo.png' })
		expect(renamed).toMatchObject({ status: 200, body: { asset: { name: 'logo.png', digest: assetDigest(PNG2) } } })
		const removed = await call('DELETE', `${base}/change-sets/${id}/assets/${asset.id as string}`, admin, { expectedRevision: renamed.body.asset.revision })
		expect(removed).toMatchObject({ status: 200, body: { asset: { id: asset.id, deleted: true } } })
		expect((await call('GET', `${base}/change-sets/${id}/assets`, admin)).body.assets.map((item: Json) => item.id)).not.toContain(asset.id)
		expect((await call('GET', `${base}/change-sets/${id}/assets?includeDeleted=true`, admin)).body.assets).toContainEqual(expect.objectContaining({ id: asset.id, deleted: true }))
		// 已刪除的不能替換（先復原）。
		expect(await replace(id, asset.id as string, admin, PNG, { expectedRevision: removed.body.asset.revision as string, mediaType: 'image/png' })).toMatchObject({ status: 409, body: { code: 'asset.deleted' } })
		const restored = await call('POST', `${base}/change-sets/${id}/assets/${asset.id as string}/restore`, admin, { expectedRevision: removed.body.asset.revision })
		expect(restored).toMatchObject({ status: 200, body: { asset: { id: asset.id, deleted: false, name: 'logo.png' } } })
		expect(await writeSequence(id)).toBe(5)
		// 替換時可以一起改名稱。
		const both = await replace(id, asset.id as string, admin, PNG, { expectedRevision: restored.body.asset.revision as string, mediaType: 'image/png', name: 'again.png' })
		expect(both).toMatchObject({ status: 200, body: { asset: { name: 'again.png', digest: assetDigest(PNG) } } })
	})

	it('lets anyone with any write permission write, through a token too; a member without one gets 403, non-members 404, nobody signed in 401 (D154, D122)', async () => {
		const id = await openChangeSet()
		// 只有 topic.write 的成員和他的 Agent token（Bearer，不帶 Origin）。
		const writer = await memberWith(['topic.write'])
		const created = await call('POST', `${base}/tokens`, writer, { name: 'Topic agent', type: 'agent', expiresInDays: 30, permissions: ['topic.write'] })
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		const agent = { authorization: `Bearer ${created.body.secret as string}` }
		const byToken = await upload(id, agent, PNG, { name: 'by-token.png', mediaType: 'image/png' })
		expect(byToken, JSON.stringify(byToken.body)).toMatchObject({ status: 201, body: { asset: { name: 'by-token.png' } } })
		// 那位成員自己（session）也能改名。
		expect(await call('PATCH', `${base}/change-sets/${id}/assets/${byToken.body.asset.id as string}`, writer, { expectedRevision: byToken.body.asset.revision, name: 'renamed.png' })).toMatchObject({ status: 200 })
		// 沒有任何撰寫權限的 token 和成員：403，什麼都沒寫；讀取照常。
		const readOnlyToken = await call('POST', `${base}/tokens`, admin, { name: 'Reader', type: 'agent', expiresInDays: 30, permissions: [] })
		const reader = { authorization: `Bearer ${readOnlyToken.body.secret as string}` }
		expect(await upload(id, reader, PNG, { name: 'x.png', mediaType: 'image/png' })).toMatchObject({ status: 403, body: { code: 'auth.scope_denied' } })
		const approver = await memberWith(['topic.approve'])
		expect(await upload(id, approver, PNG, { name: 'x.png', mediaType: 'image/png' })).toMatchObject({ status: 403, body: { code: 'auth.scope_denied' } })
		// 權限先於輸入：壞的輸入也是 403。
		expect(await upload(id, approver, PNG, { name: '', mediaType: 'nope' })).toMatchObject({ status: 403, body: { code: 'auth.scope_denied' } })
		const asset = (await call('GET', `${base}/change-sets/${id}/assets/${byToken.body.asset.id as string}`, approver)).body.asset as Json
		expect(asset).toMatchObject({ name: 'renamed.png' })
		for (const [method, path, body] of [['PATCH', `assets/${asset.id as string}`, { expectedRevision: asset.revision, name: 'y.png' }], ['DELETE', `assets/${asset.id as string}`, { expectedRevision: asset.revision }], ['POST', `assets/${asset.id as string}/restore`, { expectedRevision: asset.revision }]] as const)
			expect(await call(method, `${base}/change-sets/${id}/${path}`, approver, body), `${method} ${path}`).toMatchObject({ status: 403, body: { code: 'auth.scope_denied' } })
		expect(await replace(id, asset.id as string, approver, PNG2, { expectedRevision: asset.revision as string, mediaType: 'image/png' })).toMatchObject({ status: 403, body: { code: 'auth.scope_denied' } })
		// 不是成員（包括平台管理員）：找不到專案，先於輸入檢查。
		const outsider = await cookieOf(await createPasswordAccount({ accounts: await getAccountService() }))
		const platformAdmin = await cookieOf(await createPasswordAccount({ admin: true, accounts: await getAccountService() }))
		for (const stranger of [outsider, platformAdmin]) {
			expect(await upload(id, stranger, PNG, { name: '', mediaType: 'nope' })).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
			expect(await call('DELETE', `${base}/change-sets/${id}/assets/${asset.id as string}`, stranger, { expectedRevision: asset.revision })).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
			expect(await call('GET', `${base}/change-sets/${id}/assets`, stranger)).toMatchObject({ status: 404 })
		}
		expect((await upload(id, {}, PNG, { name: 'x.png', mediaType: 'image/png' })).status).toBe(401)
		expect(await writeSequence(id)).toBe(2)
	})

	it('guards cookie writes against cross-site requests: a matching Origin, no cross-site fetch and only raw octet-stream bodies', async () => {
		const id = await openChangeSet()
		const { origin: _origin, ...noOrigin } = admin
		void _origin
		expect(await upload(id, noOrigin, PNG, { name: 'a.png', mediaType: 'image/png' })).toMatchObject({ status: 403, body: { code: 'request.origin_required' } })
		expect(await upload(id, { ...admin, origin: 'https://attacker.test' }, PNG, { name: 'a.png', mediaType: 'image/png' })).toMatchObject({ status: 403, body: { code: 'request.origin_rejected' } })
		expect(await upload(id, { ...admin, 'sec-fetch-site': 'cross-site' }, PNG, { name: 'a.png', mediaType: 'image/png' })).toMatchObject({ status: 403, body: { code: 'request.cross_site_rejected' } })
		// 跨站的表單送得出的類型：請求閘門就擋下。
		for (const contentType of ['multipart/form-data; boundary=x', 'text/plain', 'application/x-www-form-urlencoded'])
			expect(await upload(id, admin, PNG, { name: 'a.png', mediaType: 'image/png' }, contentType), contentType).toMatchObject({ status: 415, body: { code: 'request.content_type_rejected' } })
		// JSON 過得了閘門，路由不收（內容不用 base64 送）。
		expect(await upload(id, admin, Buffer.from('{}'), { name: 'a.png', mediaType: 'image/png' }, 'application/json')).toMatchObject({ status: 415, body: { code: 'request.content_type_rejected' } })
		// 其他路由照舊不收 octet-stream。
		expect(await reply(await fetch(`${origin}${base}/change-sets`, { method: 'POST', headers: { ...admin, 'content-type': 'application/octet-stream' }, body: '{"title":"x"}' }))).toMatchObject({ status: 415, body: { code: 'request.content_type_rejected' } })
		expect(await writeSequence(id)).toBe(0)
		// 同源、帶 Sec-Fetch-Site: same-origin 的瀏覽器請求可以。
		expect((await upload(id, { ...admin, 'sec-fetch-site': 'same-origin' }, PNG, { name: 'a.png', mediaType: 'image/png' })).status).toBe(201)
	})

	it('refuses a body over the platform limit before reading it, chunked bodies included, and writes nothing (D249)', async () => {
		const id = await openChangeSet()
		// 寫入被拒的計數表（D480）：讀 body 時就停下的 `asset.too_large` 也照服務的順序拒絕、和 MCP 一樣計數；不是成員的人照舊是 404，不算。
		const tooLarge = async () => (await settledRejectionReport()).writes.filter(row => row.project.id === g0.projectId && row.code === 'asset.too_large').reduce((sum, row) => sum + row.count, 0)
		const tooLargeBefore = await tooLarge()
		// 宣告的長度遠超過上限、body 一直沒送：不等 body 就回答 413。超過上限之後的丟棄最多等 BODY_DRAIN_MS，所以回答一定要遠早於
		// 它，否則就是伺服器在等 body（丟棄的期限到了才回答），而不是一個位元組都不讀。
		const started = performance.now()
		const early = await new Promise<Readonly<{ status: number; body: Json; connection: string | undefined }>>((resolve, reject) => {
			const url = new URL(`${origin}${base}/change-sets/${id}/assets?name=big.png&mediaType=image%2Fpng`)
			const pending = httpRequest(url, { method: 'POST', headers: { ...admin, 'content-type': 'application/octet-stream', 'content-length': String(200 * 1024 * 1024) } }, (response) => {
				let text = ''
				response.setEncoding('utf8')
				response.on('data', (chunk: string) => { text += chunk })
				response.on('end', () => {
					pending.destroy()
					resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) as Json, connection: response.headers.connection })
				})
			})
			pending.on('error', reject)
			pending.setTimeout(BODY_DRAIN_MS * 2, () => reject(new Error('the server waited for the body instead of refusing it')))
			pending.write(PNG)
		})
		expect(performance.now() - started).toBeLessThan(BODY_DRAIN_MS / 2)
		expect(early).toMatchObject({ status: 413, body: { code: 'asset.too_large' }, connection: 'close' })
		expect(early.body.message).toContain(`at most ${MAX} bytes`)
		// chunked（沒有 Content-Length）、讀到超過上限：413。
		const over = Buffer.concat([PNG, Buffer.alloc(MAX + 1 - PNG.length)])
		const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(over.subarray(0, 1000)); controller.enqueue(over.subarray(1000)); controller.close() } })
		const chunked = await reply(await fetch(`${origin}${base}/change-sets/${id}/assets?name=big.png&mediaType=image%2Fpng`, { method: 'POST', headers: { ...admin, 'content-type': 'application/octet-stream' }, body: stream, duplex: 'half' } as RequestInit))
		expect(chunked).toMatchObject({ status: 413, body: { code: 'asset.too_large' } })
		// 替換也一樣；剛好在上限內的可以。
		const fits = Buffer.concat([PNG, Buffer.alloc(MAX - PNG.length)])
		const uploaded = await upload(id, admin, fits, { name: 'fits.png', mediaType: 'image/png' })
		expect(uploaded).toMatchObject({ status: 201, body: { asset: { size: MAX } } })
		expect(await replace(id, uploaded.body.asset.id as string, admin, over, { expectedRevision: uploaded.body.asset.revision as string, mediaType: 'image/png' })).toMatchObject({ status: 413, body: { code: 'asset.too_large' } })
		expect(await writeSequence(id)).toBe(1)
		expect(await tooLarge()).toBe(tooLargeBefore + 3)
		const outsider = await cookieOf(await createPasswordAccount({ accounts: await getAccountService() }))
		expect(await upload(id, outsider, over, { name: 'big.png', mediaType: 'image/png' })).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
		expect(await tooLarge()).toBe(tooLargeBefore + 3)
	})

	it('refuses spoofed types, empty content, bad names and a stale revision like MCP (D249, D57)', async () => {
		const id = await openChangeSet()
		// 寫入被拒的計數表（D283、D462）：HTTP 的 Asset 寫入路由被服務拒絕時照代碼計數。同一個專案的其他測試也會被拒，所以比較前後的差。
		const counted = async (code: string) => (await settledRejectionReport()).writes.filter(row => row.project.id === g0.projectId && row.code === code).reduce((sum, row) => sum + row.count, 0)
		const mismatchBefore = await counted('asset.media_type_mismatch')
		expect(await upload(id, admin, PNG, { name: 'x.pdf', mediaType: 'application/pdf' })).toMatchObject({ status: 400, body: { code: 'asset.media_type_mismatch' } })
		expect(await upload(id, admin, SVG, { name: 'x.png', mediaType: 'image/png' })).toMatchObject({ status: 400, body: { code: 'asset.media_type_mismatch' } })
		expect(await counted('asset.media_type_mismatch')).toBe(mismatchBefore + 2)
		// 用專案 ID 定址的路由被拒也記進同一個專案（服務照 ID 或 slug 找專案）。
		const emptyBefore = await counted('asset.empty')
		expect(await send('POST', `/api/projects/${g0.projectId}/change-sets/${id}/assets`, admin, new Uint8Array(0), { name: 'x.png', mediaType: 'image/png' })).toMatchObject({ status: 400, body: { code: 'asset.empty' } })
		expect(await counted('asset.empty')).toBe(emptyBefore + 1)
		expect(await upload(id, admin, new Uint8Array(0), { name: 'x.png', mediaType: 'image/png' })).toMatchObject({ status: 400, body: { code: 'asset.empty' } })
		expect(await upload(id, admin, PNG, { name: 'a‮gnp.exe', mediaType: 'image/png' })).toMatchObject({ status: 400, body: { code: 'asset.invalid_name' } })
		expect(await upload(id, admin, PNG, { mediaType: 'image/png' })).toMatchObject({ status: 400, body: { code: 'asset.invalid_name' } })
		expect(await upload(id, admin, PNG, { name: 'x.png', mediaType: 'image/png; charset=x' })).toMatchObject({ status: 400, body: { code: 'asset.invalid_media_type' } })
		// 重複的 query 參數不算一個值。
		expect(await reply(await fetch(`${origin}${base}/change-sets/${id}/assets?name=a.png&name=b.png&mediaType=image%2Fpng`, { method: 'POST', headers: { ...admin, 'content-type': 'application/octet-stream' }, body: PNG }))).toMatchObject({ status: 400, body: { code: 'asset.invalid_name' } })
		expect(await writeSequence(id)).toBe(0)
		const { asset } = (await upload(id, admin, PNG, { name: 'logo.png', mediaType: 'image/png' })).body as { asset: Json }
		const replaced = await replace(id, asset.id as string, admin, PNG2, { expectedRevision: asset.revision as string, mediaType: 'image/png' })
		expect(replaced.status).toBe(200)
		// 舊的 revision：409，說明要重新讀。
		const stale = await replace(id, asset.id as string, admin, PNG, { expectedRevision: asset.revision as string, mediaType: 'image/png' })
		expect(stale).toMatchObject({ status: 409, body: { code: 'asset.revision_conflict' } })
		expect(stale.body.message).toContain('changed since it was read')
		expect(await call('PATCH', `${base}/change-sets/${id}/assets/${asset.id as string}`, admin, { expectedRevision: asset.revision, name: 'x.png' })).toMatchObject({ status: 409, body: { code: 'asset.revision_conflict' } })
		expect(await call('DELETE', `${base}/change-sets/${id}/assets/${asset.id as string}`, admin, { expectedRevision: asset.revision })).toMatchObject({ status: 409, body: { code: 'asset.revision_conflict' } })
		// 沒有衝突時沒帶 revision：400 asset.invalid_input；body 的欄位不對：400。
		expect(await replace(id, asset.id as string, admin, PNG, { mediaType: 'image/png' })).toMatchObject({ status: 400, body: { code: 'asset.invalid_input' } })
		expect(await call('PATCH', `${base}/change-sets/${id}/assets/${asset.id as string}`, admin, { name: 'x.png' })).toMatchObject({ status: 400, body: { code: 'asset.invalid_input' } })
		expect(await call('DELETE', `${base}/change-sets/${id}/assets/${asset.id as string}`, admin, {})).toMatchObject({ status: 400, body: { code: 'asset.invalid_input' } })
		expect((await call('DELETE', `${base}/change-sets/${id}/assets/${asset.id as string}`, admin, { expectedRevision: replaced.body.asset.revision, extra: 1 })).status).toBe(400)
		// 不存在的 Asset。
		expect(await call('POST', `${base}/change-sets/${id}/assets/01936b3e-7d2a-7c4e-8f00-0000000000ff/restore`, admin, { expectedRevision: 'r' })).toMatchObject({ status: 404, body: { code: 'asset.not_found' } })
		expect(await writeSequence(id)).toBe(2)
	})

	it('needs the target version\'s revision for an Asset in conflict, and says so (D230, 23 §4)', async () => {
		const id = await openChangeSet(admin, 'D230')
		const seeded = (await call('GET', `${base}/change-sets/${id}/assets/${SEEDED_ID}`, admin)).body.asset as Json
		const ours = await replace(id, SEEDED_ID, admin, PNG2, { expectedRevision: seeded.revision as string, mediaType: 'image/png' })
		expect(ours.status, JSON.stringify(ours.body)).toBe(200)
		// 目標分支同時改了同一個 Asset 的名稱。
		const work = g0.remote.workTree
		git(work, 'fetch', '-q', 'origin')
		git(work, 'reset', '-q', '--hard', 'origin/main')
		await seedAsset(join(work, '.specdesk'), 'renamed.png')
		git(work, 'commit', '-q', '-am', 'rename the seed on the target branch')
		git(work, 'push', '-q', 'origin', 'HEAD:main')
		await getServerRuntime().fetcher.fetchNow(g0.projectId)
		const synced = await call('POST', `${base}/change-sets/${id}/sync`, admin)
		expect(synced.status, JSON.stringify(synced.body)).toBe(200)
		expect((await call('GET', `${base}/change-sets/${id}`, admin)).body.changeSet.conflicts.map((item: Json) => item.path).sort()).toEqual([`assets/${SEEDED_ID}/asset.json`, `assets/${SEEDED_ID}/content`])
		// 帶我方的舊 revision：409，說明要帶目標分支版本的 revision。
		const refused = await replace(id, SEEDED_ID, admin, PNG2, { expectedRevision: ours.body.asset.revision as string, mediaType: 'image/png' })
		expect(refused).toMatchObject({ status: 409, body: { code: 'asset.revision_conflict' } })
		expect(refused.body.message).toContain('conflicts with the target branch')
		expect((await call('PATCH', `${base}/change-sets/${id}/assets/${SEEDED_ID}`, admin, { expectedRevision: ours.body.asset.revision, name: 'x.png' })).body.message).toContain('conflicts with the target branch')
		// 沒帶 revision：一樣是 409 的衝突說明，不是 400（D230）。
		for (const omitted of [
			await replace(id, SEEDED_ID, admin, PNG2, { mediaType: 'image/png' }),
			await call('PATCH', `${base}/change-sets/${id}/assets/${SEEDED_ID}`, admin, { name: 'x.png' }),
			await call('DELETE', `${base}/change-sets/${id}/assets/${SEEDED_ID}`, admin, {}),
		]) {
			expect(omitted).toMatchObject({ status: 409, body: { code: 'asset.revision_conflict' } })
			expect(omitted.body.message).toContain('conflicts with the target branch')
		}
		// 讀目標分支的版本、帶它的 revision：解決衝突。
		const target = (await call('GET', `${base}/change-sets/${id}/assets/${SEEDED_ID}`, admin)).body.asset as Json
		expect(target).toMatchObject({ name: 'renamed.png', digest: assetDigest(PNG) })
		const resolved = await replace(id, SEEDED_ID, admin, PNG2, { expectedRevision: target.revision as string, mediaType: 'image/png' })
		expect(resolved).toMatchObject({ status: 200, body: { changeSet: { conflicts: [] }, asset: { name: 'renamed.png', digest: assetDigest(PNG2) } } })
	})
})
