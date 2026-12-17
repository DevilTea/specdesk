import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { signIn } from './support/accounts'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * 變更集頁的主題和範例資料（P1-27；10 §2–§4、19 §4、D142）。驗收依據：docs/plan/phase-1.md 結束條件 2 第 1 步，Agent 建立的主題在人
 * 核准之前要能在 Workbench 看到；D142：範例資料顯示 JSON 和被誰引用；D9：這兩個面板只能讀；D58：已刪除的只在選了「包括已刪除的」時出現。
 *
 * 打真正的伺服器（打包後的 Nitro）：主題、範例資料和引用它們的語意節點由 Agent token 經 MCP 寫進變更集（沒有寫入的 HTTP 路由）。
 * 等待都等畫面上的狀態，不用固定的延遲。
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
	// Owner 另外拿 PM（主題和語意規格）和 QA（範例資料）的職責，Agent token 才能有這三個撰寫權限。
	const roles = await (await api('GET', `${base()}/roles`)).json() as { roles: { id: string; template: string | null }[] }
	const roleIds = roles.roles.filter(role => ['project-admin', 'pm', 'qa'].includes(role.template ?? '')).map(role => role.id)
	expect((await api('PATCH', `${base()}/members/${server.account.id}`, { roleIds })).status).toBe(200)
	const token = await api('POST', `${base()}/tokens`, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['topic.write', 'fixture.write', 'semantic.write'] })
	expect(token.status, await token.clone().text()).toBe(201)
	secret = (await token.json() as { secret: string }).secret
}, 120_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
})

async function signedIn(): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, server.account)
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
	await context.addInitScript(() => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', 'en-US')
		// 既有的斷言看的是作者模式的完整內容；閱讀模式另外測（D449 (2)）。只在還沒選過時設定，測試裡切換的選擇才留得住。
		if (localStorage.getItem('specdesk.workbench.specMode') === null) localStorage.setItem('specdesk.workbench.specMode', 'author')
	})
	await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Lax' }])
	return { context, page: await context.newPage() }
}

/** 1×1 的透明 PNG（主題參考資料用的截圖）。 */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

/** Agent 在變更集裡寫的內容：一個主題（想法簡述、一則 user story 草稿、一個連結、一張上傳的截圖當參考資料）、一個之後刪掉的主題、一份範例資料，以及從主題衍生、引用範例資料的節點。 */
async function seed(changeSetId: string) {
	const asset = (await mcp('upload_asset', { changeSetId, name: 'pin-sketch.png', mediaType: 'image/png', contentBase64: PNG_BASE64 })).asset as Json
	const topic = (await mcp('create_topic', { changeSetId, title: 'Favourite projects', summary: 'Let people pin <b>projects</b> they open often.', userStories: ['As a PM I want to pin a project so that I can open it quickly'], links: ['https://example.com/research'], references: [asset.id] })).topic as Json
	const dropped = (await mcp('create_topic', { changeSetId, title: 'Dropped idea' })).topic as Json
	await mcp('delete_topic', { changeSetId, topicId: dropped.id, expectedRevision: dropped.revision })
	const fixture = (await mcp('create_fixture', { changeSetId, name: 'Three projects', value: [{ name: 'alpha' }, { name: 'beta' }, { name: 'gamma' }] })).fixture as Json
	const written = await mcp('write_semantic_nodes', { changeSetId, operations: [
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'Favourites', summary: 'Pin projects.', derivedFrom: [topic.id] } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'List the projects', given: [{ text: [{ text: 'three projects' }] }], when: [{ text: [{ text: 'the list opens' }] }], then: [{ text: [{ text: 'three are shown' }] }], demonstrates: ['tmp:f'], fixtures: [fixture.id] } },
	] })
	expect(written.written, JSON.stringify(written)).toBe(true)
	return { asset: asset.id as string, topic: topic.id as string, dropped: dropped.id as string, fixture: fixture.id as string, feature: written.aliases['tmp:f'] as string, scenario: written.aliases['tmp:s'] as string }
}

describe('topics and example data on the change set page (P1-27; phase 1 exit condition 2 step 1, D142)', () => {
	it('lists what the Agent wrote, reads one only when opened, shows its content and what refers to it, and deleted ones only on request', async () => {
		const opened = await api('POST', `${base()}/change-sets`, { title: 'Favourites' })
		expect(opened.status, await opened.clone().text()).toBe(201)
		const id = (await opened.json() as { changeSet: { id: string } }).changeSet.id
		const s = await seed(id)

		const { context, page } = await signedIn()
		try {
			const detailReads: string[] = []
			page.on('request', (request) => {
				const path = new URL(request.url()).pathname
				if (/\/(?:topics|fixtures)\/[^/]+$/u.test(path)) detailReads.push(path)
			})
			await page.goto(`${server.origin}/projects/${server.project.slug}/change-sets/${id}`, { waitUntil: 'networkidle' })

			// 1. 主題：列表只有沒刪除的那一個，展開之前不讀內容。面板寫明只能讀。
			const topics = page.locator('[data-topic-panel]')
			await topics.locator(`[data-topic="${s.topic}"]`).waitFor({ timeout: 15_000 })
			// 「只能讀」收在「這是什麼？」裡（D449 (4)），點開才看得到。
			await topics.locator('[data-section-help] summary').click()
			expect(await topics.locator('[data-section-help-text]').innerText()).toContain('read-only here')
			expect(await topics.locator('[data-topic]').count()).toBe(1)
			expect(await topics.locator(`[data-topic="${s.dropped}"]`).count()).toBe(0)
			const row = topics.locator(`[data-topic="${s.topic}"]`)
			expect(await row.locator('[data-topic-title]').innerText()).toBe('Favourite projects')
			expect(await row.getAttribute('data-topic-status')).toBe('active')
			expect((await row.locator('[data-topic-status-label]').innerText()).trim()).toBe('In progress')
			expect(detailReads).toEqual([])

			// 2. 展開：想法簡述照原樣（不當 HTML）、user story 草稿、連結只當文字，引用它的 Feature 連到語意規格分頁。
			const toggle = row.locator('[data-topic-toggle]')
			expect(await toggle.getAttribute('aria-expanded')).toBe('false')
			await toggle.click()
			const detail = row.locator('[data-topic-detail]')
			await detail.locator('[data-topic-summary]').waitFor({ timeout: 15_000 })
			expect(await toggle.getAttribute('aria-expanded')).toBe('true')
			expect(await toggle.getAttribute('aria-controls')).toBe(await detail.getAttribute('id'))
			// 展開之後才讀（之前是空的）；只讀這一個主題。不限定剛好一次：變更集的版本變了等情況可能多讀一次。
			expect(detailReads.length).toBeGreaterThanOrEqual(1)
			expect(new Set(detailReads)).toEqual(new Set([`${base()}/change-sets/${id}/topics/${s.topic}`]))
			expect((await detail.locator('[data-topic-summary]').innerText()).trim()).toBe('Let people pin <b>projects</b> they open often.')
			expect(await detail.locator('[data-topic-summary] b').count()).toBe(0)
			expect((await detail.locator('[data-topic-stories] li').allInnerTexts()).map(text => text.trim())).toEqual(['As a PM I want to pin a project so that I can open it quickly'])
			expect((await detail.locator('[data-topic-links] li').allInnerTexts()).map(text => text.trim())).toEqual(['https://example.com/research'])
			expect(await detail.locator('[data-topic-links] a').count()).toBe(0)
			const derived = detail.locator(`[data-topic-derived-by] [data-reference-node="${s.feature}"]`)
			expect(await derived.getAttribute('data-reference-kind')).toBe('feature')
			expect(await derived.locator('[data-reference-link]').getAttribute('href')).toBe(`/projects/${server.project.slug}/spec?changeSetId=${id}&node=${s.feature}`)
			expect(await detail.locator('[data-topic-diagnostics]').count()).toBe(0)
			// 參考資料：顯示上傳的截圖的名稱和類型，點陣圖照 Asset 面板的做法在新分頁開啟內容。
			const reference = detail.locator(`[data-topic-reference="${s.asset}"]`)
			const referenceName = reference.locator('[data-topic-reference-name]')
			await referenceName.waitFor({ timeout: 15_000 })
			expect(await reference.getAttribute('data-topic-reference-state')).toBe('asset')
			expect(await referenceName.innerText()).toBe('pin-sketch.png')
			expect(await reference.innerText()).toContain('image/png')
			const open = reference.locator('[data-topic-reference-open]')
			expect(await open.getAttribute('href')).toMatch(new RegExp(`^${base()}/change-sets/${id}/assets/${s.asset}/content\\?v=.+`, 'u'))
			expect(await open.getAttribute('target')).toBe('_blank')
			expect(await open.getAttribute('rel')).toBe('noopener')
			expect((await open.innerText()).trim()).toBe('Open')

			// 3. 已刪除的主題只在選了「包括已刪除的」時出現，標成已刪除。
			await topics.locator('[data-topic-filter] [data-choice="all"]').click()
			const dropped = topics.locator(`[data-topic="${s.dropped}"]`)
			await dropped.waitFor({ timeout: 15_000 })
			expect(await dropped.getAttribute('data-topic-deleted')).toBe('')
			expect((await dropped.locator('[data-topic-deleted-label]').innerText()).trim()).toBe('Deleted')
			expect(await topics.locator('[data-topic]').count()).toBe(2)
			await topics.locator('[data-topic-filter] [data-choice="current"]').click()
			await dropped.waitFor({ state: 'detached', timeout: 15_000 })

			// 4. 範例資料：列表、展開之後的 JSON（可以用鍵盤捲動的區塊）和引用它的 Scenario。
			const fixtures = page.locator('[data-fixture-panel]')
			const fixtureRow = fixtures.locator(`[data-fixture="${s.fixture}"]`)
			await fixtureRow.waitFor({ timeout: 15_000 })
			await fixtures.locator('[data-section-help] summary').click()
			expect(await fixtures.locator('[data-section-help-text]').innerText()).toContain('read-only here')
			expect(await fixtureRow.locator('[data-fixture-name]').innerText()).toBe('Three projects')
			expect(detailReads.filter(path => path.includes('/fixtures/'))).toEqual([])
			await fixtureRow.locator('[data-fixture-toggle]').click()
			const value = fixtureRow.locator('[data-fixture-value]')
			await value.waitFor({ timeout: 15_000 })
			expect(JSON.parse(await value.innerText())).toEqual([{ name: 'alpha' }, { name: 'beta' }, { name: 'gamma' }])
			expect(await value.getAttribute('tabindex')).toBe('0')
			expect(await value.getAttribute('role')).toBe('region')
			expect(await fixtureRow.locator('[data-fixture-value-truncated]').count()).toBe(0)
			const scenario = fixtureRow.locator(`[data-fixture-referenced-by] [data-reference-node="${s.scenario}"]`)
			expect(await scenario.getAttribute('data-reference-kind')).toBe('scenario')
			expect(await scenario.locator('[data-reference-link]').getAttribute('href')).toBe(`/projects/${server.project.slug}/spec?changeSetId=${id}&node=${s.scenario}`)
			expect(await fixtureRow.locator('[data-fixture-noun]').count()).toBe(0)
		}
		finally {
			await page.unrouteAll({ behavior: 'ignoreErrors' })
			await context.close()
		}
	}, 120_000)
})
