import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { describe, expect, it } from 'vitest'

// 驗收依據（P0-11）：`/change-sets/backups` 這類固定路徑不能被 `/change-sets/[changeSetId]` 吃掉。用 Nitro 自己的檔案掃描
// （`scanServerRoutes`，和 build 時一樣把 `server/api` 的檔名換成路由）產生路由表，再照 Nitro runtime 的方式
// （`nitropack/dist/runtime/internal/app.mjs`：`createRouter({ preemptive: true })`、`router.use(route, handler, method)`）
// 登記到同一份 h3，確認實際的比對結果，不是只測自己手動登記的 h3 router。

const root = join(import.meta.dirname, '..')
const fromNuxt = createRequire(createRequire(join(root, 'package.json')).resolve('nuxt/package.json'))
const fromNitroServer = createRequire(fromNuxt.resolve('@nuxt/nitro-server/package.json'))
const nitropackRoot = join(fromNitroServer.resolve('nitropack/package.json'), '..')
const fromNitropack = createRequire(join(nitropackRoot, 'package.json'))

type ScannedHandler = Readonly<{ handler: string; route: string; method?: string; middleware: boolean }>

async function routeTable(): Promise<readonly ScannedHandler[]> {
	const core = await import(pathToFileURL(join(nitropackRoot, 'dist', 'core', 'index.mjs')).href) as { scanServerRoutes: (nitro: unknown, dir: string, prefix?: string) => Promise<ScannedHandler[]> }
	const nitro = { options: { scanDirs: [join(root, 'server')], ignore: [] }, logger: console }
	return [...await core.scanServerRoutes(nitro, 'api', '/api'), ...await core.scanServerRoutes(nitro, 'routes')]
}

async function nitroLikeApp(handlers: readonly ScannedHandler[]): Promise<(method: string, path: string) => Promise<string>> {
	const h3 = await import(pathToFileURL(fromNitropack.resolve('h3')).href) as typeof import('h3')
	const app = h3.createApp()
	const router = h3.createRouter({ preemptive: true })
	for (const item of handlers) {
		const file = item.handler.slice(join(root, 'server').length + 1).split('\\').join('/')
		router.use(item.route, h3.eventHandler(() => file), item.method as Parameters<typeof router.use>[2])
	}
	app.use(router)
	const handle = h3.toWebHandler(app)
	return async (method, path) => (await handle(new Request(`http://localhost${path}`, { method }))).text()
}

describe('server route table', () => {
	it('matches the fixed change set backup routes before the [changeSetId] routes (P0-11)', async () => {
		const table = await routeTable()
		expect(table.map(item => item.route)).toContain('/api/projects/:slug/change-sets/backups')
		const hit = await nitroLikeApp(table)
		const id = '01936b3e-7d2a-7c4e-8f00-000000000001'
		expect(await hit('GET', '/api/projects/p/change-sets/backups')).toBe('api/projects/[slug]/change-sets/backups.get.ts')
		expect(await hit('POST', `/api/projects/p/change-sets/backups/${id}/restore`)).toBe('api/projects/[slug]/change-sets/backups/[changeSetId]/restore.post.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}`)).toBe('api/projects/[slug]/change-sets/[changeSetId].get.ts')
		expect(await hit('PATCH', `/api/projects/p/change-sets/${id}`)).toBe('api/projects/[slug]/change-sets/[changeSetId].patch.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/conflicts`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/conflicts.get.ts')
		expect(await hit('POST', `/api/projects/p/change-sets/${id}/backup/overwrite`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/backup/overwrite.post.ts')
		expect(await hit('GET', '/api/projects/p/change-sets')).toBe('api/projects/[slug]/change-sets.get.ts')
		// 核准（P0-12）。
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/approvals`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/approvals.get.ts')
		expect(await hit('POST', `/api/projects/p/change-sets/${id}/approvals`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/approvals.post.ts')
		expect(await hit('DELETE', `/api/projects/p/change-sets/${id}/approvals`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/approvals.delete.ts')
		// merge（P0-13）。
		expect(await hit('POST', `/api/projects/p/change-sets/${id}/merge`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/merge.post.ts')
		expect(await hit('POST', `/api/projects/p/change-sets/${id}/merge-claim/dismiss`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/merge-claim/dismiss.post.ts')
		// 「算完後 merge」（D506）。
		expect(await hit('POST', `/api/projects/p/change-sets/${id}/merge-wait`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/merge-wait.post.ts')
		expect(await hit('DELETE', `/api/projects/p/change-sets/${id}/merge-wait`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/merge-wait.delete.ts')
		// Review 留言串（P1-10）。
		expect(await hit('GET', '/api/projects/p/review-threads')).toBe('api/projects/[slug]/review-threads.get.ts')
		expect(await hit('POST', '/api/projects/p/review-threads')).toBe('api/projects/[slug]/review-threads.post.ts')
		expect(await hit('GET', `/api/projects/p/review-threads/${id}`)).toBe('api/projects/[slug]/review-threads/[threadId].get.ts')
		expect(await hit('PATCH', `/api/projects/p/review-threads/${id}`)).toBe('api/projects/[slug]/review-threads/[threadId].patch.ts')
		for (const action of ['messages', 'ready', 'resolve', 'dismiss', 'reopen']) expect(await hit('POST', `/api/projects/p/review-threads/${id}/${action}`)).toBe(`api/projects/[slug]/review-threads/[threadId]/${action}.post.ts`)
		// 收件匣（P1-12）。
		expect(await hit('GET', '/api/projects/p/inbox')).toBe('api/projects/[slug]/inbox.get.ts')
		expect(await hit('GET', '/api/projects/p/inbox/unread-count')).toBe('api/projects/[slug]/inbox/unread-count.get.ts')
		expect(await hit('POST', '/api/projects/p/inbox/mark')).toBe('api/projects/[slug]/inbox/mark.post.ts')
		// 影響確認串（P1-14）。
		expect(await hit('POST', `/api/projects/p/change-sets/${id}/impact-threads`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/impact-threads.post.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/impact-confirmations`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/impact-confirmations.get.ts')
		// 修改、撤回和標記刪除（P1-11，D75）。
		for (const method of ['PATCH', 'DELETE'] as const) {
			expect(await hit(method, `/api/projects/p/review-threads/${id}/messages/3`)).toBe(`api/projects/[slug]/review-threads/[threadId]/messages/[position].${method.toLowerCase()}.ts`)
			expect(await hit(method, `/api/projects/p/review-threads/${id}/decision`)).toBe(`api/projects/[slug]/review-threads/[threadId]/decision.${method.toLowerCase()}.ts`)
		}
	})

	it('serves the Workspace settings of the project and of a change set (P0-15)', async () => {
		const hit = await nitroLikeApp(await routeTable())
		const id = '01936b3e-7d2a-7c4e-8f00-000000000001'
		expect(await hit('GET', '/api/projects/p/workspace')).toBe('api/projects/[slug]/workspace.get.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/workspace`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/workspace.get.ts')
		expect(await hit('POST', `/api/projects/p/change-sets/${id}/workspace`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/workspace.post.ts')
		expect(await hit('GET', '/api/projects/p')).toBe('api/projects/[slug].get.ts')
	})

	it('serves the semantic reads of a change set, and no semantic write route (P1-03, D9)', async () => {
		const table = await routeTable()
		const hit = await nitroLikeApp(table)
		const id = '01936b3e-7d2a-7c4e-8f00-000000000001'
		const node = '01936b3e-7d2a-7c4e-8f00-000000000002'
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/semantic`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/semantic.get.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/semantic/search`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/semantic/search.get.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/semantic/nodes/${node}`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/semantic/nodes/[nodeId].get.ts')
		expect(table.filter(item => item.route.includes('/semantic') && item.method !== 'get')).toEqual([])
	})

	it('serves the specification screens of a project from a source, read only (W-03i1, W-03i2, P1-26)', async () => {
		const table = await routeTable()
		const hit = await nitroLikeApp(table)
		const node = '01936b3e-7d2a-7c4e-8f00-000000000002'
		expect(await hit('GET', '/api/projects/p/semantic')).toBe('api/projects/[slug]/semantic.get.ts')
		expect(await hit('GET', `/api/projects/p/semantic/nodes/${node}`)).toBe('api/projects/[slug]/semantic/nodes/[nodeId].get.ts')
		expect(await hit('GET', '/api/projects/p/semantic/traceability')).toBe('api/projects/[slug]/semantic/traceability.get.ts')
		expect(await hit('GET', `/api/projects/p/semantic/relations/${node}`)).toBe('api/projects/[slug]/semantic/relations/[nodeId].get.ts')
		expect(await hit('GET', `/api/projects/p/semantic/rules/${node}/examples`)).toBe('api/projects/[slug]/semantic/rules/[nodeId]/examples.get.ts')
		// 沒有寫入的路由（D9）；`semantic` 不會被當成別的路由的參數。
		expect(await hit('POST', '/api/projects/p/semantic')).toBe('api/[...].ts')
	})

	it('serves the validation of a change set (P1-04)', async () => {
		const table = await routeTable()
		const hit = await nitroLikeApp(table)
		const id = '01936b3e-7d2a-7c4e-8f00-000000000001'
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/validation`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/validation.get.ts')
		expect(table.filter(item => item.route.endsWith('/validation') && item.method !== 'get')).toEqual([])
	})

	it('serves the semantic diff and the impact of a change set, read only (P1-13)', async () => {
		const table = await routeTable()
		const hit = await nitroLikeApp(table)
		const id = '01936b3e-7d2a-7c4e-8f00-000000000001'
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/changes`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/changes.get.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/impact`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/impact.get.ts')
		expect(table.filter(item => (item.route.endsWith('/changes') || item.route.endsWith('/impact')) && item.method !== 'get')).toEqual([])
	})

	it('serves the Gherkin export of a Feature in a change set, and no Contract export (P1-06, D336)', async () => {
		const table = await routeTable()
		const hit = await nitroLikeApp(table)
		const id = '01936b3e-7d2a-7c4e-8f00-000000000001'
		const node = '01936b3e-7d2a-7c4e-8f00-000000000002'
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/semantic/features/${node}/gherkin`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/semantic/features/[nodeId]/gherkin.get.ts')
		// D336：Contract 拿掉，匯出以 Feature 為範圍；contracts 的路徑沒有自己的路由，落到通用的 404 處理。
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/semantic/contracts/${node}/gherkin`)).toBe('api/[...].ts')
		expect(table.some(item => item.route.includes('/semantic/contracts/'))).toBe(false)
		expect(await hit('GET', `/api/projects/p/change-sets/${id}`)).toBe('api/projects/[slug]/change-sets/[changeSetId].get.ts')
	})

	it('serves the Assets of a change set (P1-07)', async () => {
		const hit = await nitroLikeApp(await routeTable())
		const id = '01936b3e-7d2a-7c4e-8f00-000000000001'
		const asset = '01936b3e-7d2a-7c4e-8f00-000000000002'
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/assets`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/assets.get.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/assets/${asset}`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId].get.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/assets/${asset}/content`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId]/content.get.ts')
		// Workbench 的寫入（D251）。
		expect(await hit('POST', `/api/projects/p/change-sets/${id}/assets`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/assets.post.ts')
		expect(await hit('PATCH', `/api/projects/p/change-sets/${id}/assets/${asset}`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId].patch.ts')
		expect(await hit('DELETE', `/api/projects/p/change-sets/${id}/assets/${asset}`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId].delete.ts')
		expect(await hit('PUT', `/api/projects/p/change-sets/${id}/assets/${asset}/content`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId]/content.put.ts')
		expect(await hit('POST', `/api/projects/p/change-sets/${id}/assets/${asset}/restore`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/assets/[assetId]/restore.post.ts')
	})

	it('serves the topics and the example data of a change set, read only (P1-27, D9)', async () => {
		const table = await routeTable()
		const hit = await nitroLikeApp(table)
		const id = '01936b3e-7d2a-7c4e-8f00-000000000001'
		const item = '01936b3e-7d2a-7c4e-8f00-000000000002'
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/topics`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/topics.get.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/topics/${item}`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/topics/[topicId].get.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/fixtures`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/fixtures.get.ts')
		expect(await hit('GET', `/api/projects/p/change-sets/${id}/fixtures/${item}`)).toBe('api/projects/[slug]/change-sets/[changeSetId]/fixtures/[fixtureId].get.ts')
		// 寫入只有 MCP（D9）：沒有其他方法的路由，落到通用的 404 處理。
		expect(table.filter(entry => /\/(?:topics|fixtures)(?:\/|$)/u.test(entry.route) && entry.method !== 'get')).toEqual([])
		for (const [method, path] of [['POST', 'topics'], ['PATCH', `topics/${item}`], ['DELETE', `fixtures/${item}`], ['POST', 'fixtures']] as const)
			expect(await hit(method, `/api/projects/p/change-sets/${id}/${path}`), `${method} ${path}`).toBe('api/[...].ts')
	})

	it('serves one MCP endpoint per project, next to the project API (P0-17, 29 §1)', async () => {
		const table = await routeTable()
		expect(table.map(item => item.route)).toContain('/projects/:slug/mcp')
		// 過渡期的 /mcp 拿掉了（存取守衛回 404，指向依專案的端點）。
		expect(table.map(item => item.route)).not.toContain('/mcp')
		const hit = await nitroLikeApp(table)
		expect(await hit('POST', '/projects/p/mcp')).toBe('routes/projects/[slug]/mcp.ts')
		expect(await hit('GET', '/projects/p/mcp')).toBe('routes/projects/[slug]/mcp.ts')
		expect(await hit('GET', '/api/projects/p')).toBe('api/projects/[slug].get.ts')
	})

	// P0-18：`/api/*` 裡沒有路由的路徑或方法、`/api` 本身，都回 JSON 的 404，不落到 SPA 的 HTML；拿掉的過渡期路由也一樣。固定的
	// 路由不受影響。具名的 wildcard（`[...path].ts`）會登記成 `/api/**:path`，只在路徑完全對不到時才比對，方法不對時落到 SPA
	// （PR #44 的 review），所以用不具名的 `[...].ts`。
	it('answers every other /api path and method with the catch-all, which never shadows a real route (P0-18)', async () => {
		const table = await routeTable()
		// HEAD 的回應沒有 body，這裡看不出比對到哪個檔案；`HEAD /api/health` 有自己的路由（另一個 HEAD 回 404，見
		// tests/platform-projects-http.test.ts）。
		expect(table.some(item => item.route === '/api/health' && item.method === 'head')).toBe(true)
		const hit = await nitroLikeApp(table)
		for (const path of ['/api/events', '/api/locks', '/api/locks/view/x', '/api/access/members', '/api/access-presets', '/api/resources/workspace/workspace', '/api/nothing'])
			expect(await hit('GET', path), path).toBe('api/[...].ts')
		for (const [method, path] of [['PUT', '/api/session'], ['PATCH', '/api/projects'], ['OPTIONS', '/api/projects'], ['DELETE', '/api/health'], ['PUT', '/api/projects/p/workspace']] as const)
			expect(await hit(method, path), `${method} ${path}`).toBe('api/[...].ts')
		expect(await hit('GET', '/api')).toBe('api/index.ts')
		expect(await hit('GET', '/api/')).toBe('api/index.ts')
		expect(await hit('POST', '/api')).toBe('api/index.ts')
		expect(await hit('GET', '/api/session')).toBe('api/session.get.ts')
		expect(await hit('DELETE', '/api/session')).toBe('api/session.delete.ts')
		expect(await hit('GET', '/api/health')).toBe('api/health.get.ts')
		expect(await hit('POST', '/api/auth/sign-in')).toBe('api/auth/sign-in.post.ts')
		expect(await hit('GET', '/api/projects/p/workspace')).toBe('api/projects/[slug]/workspace.get.ts')
		expect(await hit('GET', '/api/platform/accounts')).toBe('api/platform/accounts.get.ts')
		expect(await hit('GET', '/api/platform/settings')).toBe('api/platform/settings.get.ts')
		expect(await hit('GET', '/api/projects/p/branches')).toBe('api/projects/[slug]/branches.get.ts')
	})
})
