import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { signIn } from './support/accounts'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * 變更集頁的交接準備度（P1-27；18 §2、01 §3 的 G2、11 §7.4，D84、D126、D265、D387）。驗收依據：owner 2026-12-16 的決定（「選 1，按檢查才讀」）：
 * 面板從變更集的語意 diff（`…/changes`）列出改到的範圍，按「檢查」之前不讀交接；按了才每個範圍讀一次，顯示阻擋和建議的數目和每一項；之後變更集又被寫入時，結果標成
 * 過期、不自動重讀。D84：從變更集產生的交接是預覽，標明未核准。D387：變更集自己的阻擋性留言串算進它的預覽，列在阻擋。
 *
 * 打真正的伺服器（打包後的 Nitro）：語意節點由 Agent token 經 MCP 寫進變更集，留言串由人經 HTTP 開。等待都等畫面上的狀態，不用固定的延遲。
 */

let server: WorkbenchServer
let browser: Browser
let secret: string
const base = () => `/api/projects/${server.project.slug}`

async function api(method: string, path: string, body?: unknown, bearer?: string): Promise<Response> {
	const cookie = await signIn(server.origin, server.account)
	return fetch(`${server.origin}${path}`, { method, headers: { ...(bearer ? { authorization: `Bearer ${bearer}`, accept: 'application/json, text/event-stream' } : { cookie: `${cookie.name}=${cookie.value}`, origin: server.origin }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>
async function mcp(name: string, args: unknown): Promise<Json> {
	const response = await api('POST', `/projects/${server.project.slug}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, secret)
	const text = await response.text()
	const data = text.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? text
	const result = (JSON.parse(data) as { result: { structuredContent: Json; isError?: boolean } }).result
	expect(result.isError, `${name}: ${data}`).not.toBe(true)
	return result.structuredContent
}

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	// Owner 另外拿 PM 的職責（語意規格的撰寫權限），Agent token 才能有 semantic.write。
	const roles = await (await api('GET', `${base()}/roles`)).json() as { roles: { id: string; template: string | null }[] }
	const roleIds = roles.roles.filter(role => ['project-admin', 'pm'].includes(role.template ?? '')).map(role => role.id)
	expect((await api('PATCH', `${base()}/members/${server.account.id}`, { roleIds })).status).toBe(200)
	const token = await api('POST', `${base()}/tokens`, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['semantic.write'] })
	expect(token.status, await token.clone().text()).toBe(201)
	secret = (await token.json() as { secret: string }).secret
}, 120_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
})

async function signedIn(locale = 'en-US'): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, server.account)
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
	await context.addInitScript((language) => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', language)
		// 既有的斷言看的是作者模式的完整內容；閱讀模式另外測（D449 (2)）。只在還沒選過時設定，測試裡切換的選擇才留得住。
		if (localStorage.getItem('specdesk.workbench.specMode') === null) localStorage.setItem('specdesk.workbench.specMode', 'author')
	}, locale)
	await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Lax' }])
	return { context, page: await context.newPage() }
}

describe('readiness on the change set page (P1-27; 18 §2, 01 §3 G2, D84, D265; owner decision 2026-12-16)', () => {
	it('lists the scopes, reads no handoff until Check is pressed, shows blocking and advisory items, and marks them out of date after another write', async () => {
		const opened = await api('POST', `${base()}/change-sets`, { title: 'Favourites' })
		expect(opened.status, await opened.clone().text()).toBe(201)
		const id = (await opened.json() as { changeSet: { id: string } }).changeSet.id
		// Agent 寫一個 Feature 和一條沒有任何驗證依據的 Rule：Feature 範圍的交接在 advisory 列一個覆蓋缺口（11 §6、D264，預設不擋 G2）。
		const written = await mcp('write_semantic_nodes', { changeSetId: id, operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'Favourites', summary: 'Pin projects.' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: 'A person can pin a project.' } },
		] })
		expect(written.written, JSON.stringify(written)).toBe(true)
		const feature = written.aliases['tmp:f'] as string
		const rule = written.aliases['tmp:r'] as string
		// 人在這個變更集的版本上、在那條 Rule 開一串阻擋性的留言串：變更集自己的留言串算進它的預覽（D387），列在 blocking（D126）。
		const thread = await api('POST', `${base()}/review-threads`, { anchor: { node: rule }, at: { changeSetId: id }, body: 'How is this checked?' })
		expect(thread.status, await thread.clone().text()).toBe(201)
		const threadId = (await thread.json() as { thread: { id: string } }).thread.id

		const { context, page } = await signedIn()
		try {
			const handoffReads: string[] = []
			let changesReads = 0
			page.on('request', (request) => {
				const url = new URL(request.url())
				if (url.pathname === `${base()}/handoff`) handoffReads.push(url.search)
				if (url.pathname === `${base()}/change-sets/${id}/changes`) changesReads++
			})
			await page.goto(`${server.origin}/projects/${server.project.slug}/change-sets/${id}`, { waitUntil: 'networkidle' })

			// 1. 列出範圍：改到的 Feature（本身和它的一條 Rule），不列 Rule 自己；寫明是未核准的預覽、不擋 merge。還沒有讀交接。
			const panel = page.locator('[data-readiness-panel]')
			const scope = panel.locator(`[data-readiness-scope="${feature}"]`)
			await scope.waitFor({ timeout: 15_000 })
			expect(await panel.locator('[data-readiness-scope]').count()).toBe(1)
			expect(await scope.getAttribute('data-readiness-scope-kind')).toBe('feature')
			expect(await scope.locator('[data-readiness-scope-title]').innerText()).toBe('Favourites')
			expect(await scope.locator('[data-readiness-scope-link]').getAttribute('href')).toBe(`/projects/${server.project.slug}/spec?changeSetId=${id}&node=${feature}`)
			expect(await scope.innerText()).toContain('includes 1 changed Rule')
			expect(await scope.getAttribute('data-readiness-state')).toBe('unchecked')
			const preview = await panel.locator('[data-readiness-preview]').innerText()
			expect(preview).toContain('marked unapproved')
			expect(preview).toContain('does not block the merge')
			expect(await panel.locator('[data-readiness-deleted]').count()).toBe(0)
			// 間接受影響的 Feature 不列出：這一點一直寫在畫面上，不只在沒有範圍時。
			expect(await panel.locator('[data-readiness-indirect]').innerText()).toContain('anchor a changed Lifecycle')
			// 範圍來自語意 diff；只有一個範圍，不顯示「一次最多讀幾個」。
			expect(changesReads).toBeGreaterThan(0)
			expect(await panel.locator('[data-readiness-batch-note]').count()).toBe(0)
			const check = panel.locator('[data-readiness-check]')
			expect((await check.innerText()).trim()).toBe('Check')
			expect(handoffReads).toEqual([])

			// 2. 按「檢查」：讀一次這個範圍的交接（來源是這個變更集），顯示阻擋和建議的數目。
			await check.click()
			await panel.locator(`[data-readiness-scope="${feature}"][data-readiness-state="checked"]`).waitFor({ timeout: 30_000 })
			expect(handoffReads.length).toBe(1)
			const query = new URLSearchParams(handoffReads[0])
			expect(query.get('scope')).toBe(feature)
			expect(query.get('changeSetId')).toBe(id)
			expect(await scope.locator('[data-readiness-blocking-count]').getAttribute('data-count')).toBe('1')
			expect(await scope.locator('[data-readiness-advisory-count]').getAttribute('data-count')).toBe('1')
			expect((await scope.locator('[data-readiness-blocking-count]').innerText()).trim()).toBe('1 blocking')
			expect((await scope.locator('[data-readiness-advisory-count]').innerText()).trim()).toBe('1 advisory')
			expect((await check.innerText()).trim()).toBe('Check again from the start')
			expect((await panel.locator('[data-readiness-status]').innerText()).trim()).toBe('The scope is checked.')

			// 3. 展開：阻擋的留言串和建議的覆蓋缺口分成兩組，各自標出種類，節點連到語意規格分頁；留言串那一項標出來自留言串。
			const toggle = scope.locator('[data-readiness-toggle]')
			expect(await toggle.getAttribute('aria-expanded')).toBe('false')
			await toggle.click()
			const entries = scope.locator('[data-readiness-entries]')
			await entries.waitFor({ timeout: 15_000 })
			expect(await toggle.getAttribute('aria-expanded')).toBe('true')
			expect(await toggle.getAttribute('aria-controls')).toBe(await entries.getAttribute('id'))
			const blocking = entries.locator('[data-readiness-group="blocking"] [data-readiness-entry]')
			const advisory = entries.locator('[data-readiness-group="advisory"] [data-readiness-entry]')
			expect(await blocking.count()).toBe(1)
			expect(await advisory.count()).toBe(1)
			expect(await blocking.getAttribute('data-readiness-entry-kind')).toBe('openBlockingThread')
			expect((await blocking.locator('[data-readiness-entry-kind-label]').innerText()).trim()).toBe('Open blocking review thread')
			expect(await blocking.locator('[data-readiness-entry-thread]').count()).toBe(1)
			expect(await blocking.locator('[data-readiness-entry-thread-id]').innerText()).toBe(threadId)
			expect(await blocking.locator(`[data-impact-node="${rule}"] a`).getAttribute('href')).toBe(`/projects/${server.project.slug}/spec?changeSetId=${id}&node=${rule}`)
			expect(await advisory.getAttribute('data-readiness-entry')).toBe('coverage.no_evidence')
			expect((await advisory.locator('[data-readiness-entry-kind-label]').innerText()).trim()).toBe('Coverage gap')
			expect(await advisory.locator('[data-readiness-entry-waiver]').count()).toBe(0)
			// 訊息是伺服器的句子（en-US 照原樣顯示）。
			expect(await entries.locator('[data-readiness-group="blocking"]').innerText()).toContain(`A blocking review thread on ${rule} is still open`)

			// 4. Agent 又寫了一條 Rule；人改變更集的標題，頁面重新讀變更集，版本變了：範圍的清單跟著更新，結果標成過期，不自動重讀交接。
			const again = await mcp('write_semantic_nodes', { changeSetId: id, operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: feature, statement: 'A person can unpin a project.' } }] })
			expect(again.written, JSON.stringify(again)).toBe(true)
			// 改標題收在「⋯」裡（D449 (5)）。
			await page.locator('[data-change-set-more]').click()
			await page.locator('[data-change-set-rename]').click()
			await page.locator('[data-change-set-rename-input]').fill('Favourite projects')
			await page.locator('[data-change-set-rename-input]').press('Enter')
			await panel.locator(`[data-readiness-scope="${feature}"][data-readiness-state="stale"]`).waitFor({ timeout: 15_000 })
			await expect.poll(async () => (await scope.innerText()).includes('includes 2 changed Rules'), { timeout: 15_000 }).toBe(true)
			await panel.locator('[data-readiness-stale]').waitFor({ timeout: 15_000 })
			expect((await scope.locator('[data-readiness-stale-badge]').innerText()).trim()).toBe('Out of date')
			// 過期的結果照樣顯示（舊的數目），按鈕再出現。
			expect(await scope.locator('[data-readiness-advisory-count]').getAttribute('data-count')).toBe('1')
			expect((await check.innerText()).trim()).toBe('Check')
			await page.waitForLoadState('networkidle')
			expect(handoffReads.length).toBe(1)

			// 5. 再按一次：照現在的內容讀，兩條 Rule 都沒有依據，建議變成兩項；不再是過期。
			await check.click()
			await expect.poll(() => handoffReads.length, { timeout: 30_000 }).toBe(2)
			await panel.locator(`[data-readiness-scope="${feature}"][data-readiness-state="checked"]`).waitFor({ timeout: 30_000 })
			expect(await scope.locator('[data-readiness-advisory-count]').getAttribute('data-count')).toBe('2')
			expect(await scope.locator('[data-readiness-stale-badge]').count()).toBe(0)
			expect(await panel.locator('[data-readiness-stale]').count()).toBe(0)
		}
		finally {
			await context.close()
		}
	}, 180_000)

	it('names the noun that is not given in both languages (D498)', async () => {
		const opened = await api('POST', `${base()}/change-sets`, { title: 'Coupons' })
		const id = (await opened.json() as { changeSet: { id: string } }).changeSet.id
		const written = await mcp('write_semantic_nodes', { changeSetId: id, operations: [
			{ op: 'create', kind: 'noun', alias: 'tmp:amount', data: { key: 'couponAmount', title: '折抵金額', definition: '折抵多少。', type: { type: 'integer', min: '0', max: '100', optional: true } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'Coupons', summary: 'Use a coupon.' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: 'A large coupon needs approval.', expression: { predicates: { largeCoupon: { predicate: { op: 'gt', args: [{ noun: 'couponAmount' }, { literal: { type: 'integer', value: '50' } }] } } } } } },
		] })
		expect(written.written, JSON.stringify(written)).toBe(true)
		for (const [locale, text] of [['en-US', 'uses a value that is not given (couponAmount)'], ['zh-TW', '用到沒有給的值（couponAmount）']] as const) {
			const { context, page } = await signedIn(locale)
			try {
				await page.goto(`${server.origin}/projects/${server.project.slug}/change-sets/${id}`, { waitUntil: 'networkidle' })
				const panel = page.locator('[data-readiness-panel]')
				await panel.locator('[data-readiness-check]').click()
				const scope = panel.locator(`[data-readiness-scope="${written.aliases['tmp:f'] as string}"][data-readiness-state="checked"]`)
				await scope.waitFor({ timeout: 30_000 })
				await scope.locator('[data-readiness-toggle]').click()
				const finding = scope.locator('[data-spec-finding="formula.value_absent"] > p').first()
				await finding.waitFor({ timeout: 15_000 })
				expect(await finding.innerText(), locale).toContain(text)
			}
			finally {
				await context.close()
			}
		}
	}, 90_000)

	it('says that the scope is still being checked after one read, without sending it again by itself (D499)', async () => {
		const opened = await api('POST', `${base()}/change-sets`, { title: 'Still checking' })
		const id = (await opened.json() as { changeSet: { id: string } }).changeSet.id
		const written = await mcp('write_semantic_nodes', { changeSetId: id, operations: [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'Pins', summary: 'Pin projects.' } }] })
		expect(written.written, JSON.stringify(written)).toBe(true)
		const { context, page } = await signedIn()
		try {
			// 伺服器等到 40 秒才回 409；這裡只看畫面收到之後怎麼做，所以直接回它的內容。
			let reads = 0
			const message = '1 claim(s) in the scope of this handoff are still being checked.'
			await page.route(url => url.pathname === `${base()}/handoff`, async (route) => {
				reads++
				await route.fulfill({ status: 409, json: { status: 'blocked', code: 'handoff.checks_pending', message, checksPending: { remaining: 1 }, diagnostics: [{ code: 'handoff.checks_pending', path: '/', message }] } })
			})
			await page.goto(`${server.origin}/projects/${server.project.slug}/change-sets/${id}`, { waitUntil: 'networkidle' })
			const panel = page.locator('[data-readiness-panel]')
			await panel.locator('[data-readiness-check]').click()
			const scope = panel.locator(`[data-readiness-scope="${written.aliases['tmp:f'] as string}"][data-readiness-state="error"]`)
			await scope.waitFor({ timeout: 30_000 })
			expect(await scope.locator('[data-readiness-scope-error]').innerText()).toContain('still being checked')
			expect(reads).toBe(1)
		}
		finally {
			await context.close()
		}
	}, 90_000)
})
