import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createPasswordAccount, signIn, type TestAccount } from './support/accounts'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * 收件匣（P1-27 的收件匣部分）。驗收依據：27 §5、D150（mention 進收件匣；直接 mention 和經由職責都算；讀取不會標成已讀，自己標）；
 * docs/plan/phase-1.md P1-27 列的「收件匣」。
 *
 * 打真正的伺服器（打包後的 Nitro）：mention 由另一個人用同一組 HTTP 端點送出。等待都等畫面上的狀態，不用固定的延遲。
 */

let server: WorkbenchServer
let browser: Browser
let member: TestAccount
let memberRole: string

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	const role = await api(server.account, 'POST', `${base()}/roles`, { name: 'Writer', permissions: ['topic.write'] })
	expect(role.status, await role.clone().text()).toBe(201)
	const writer = (await role.json() as { role: { id: string } }).role.id
	const roles = await (await api(server.account, 'GET', `${base()}/roles`)).json() as { roles: { id: string; template: string | null }[] }
	const adminRole = roles.roles.find(item => item.template === 'project-admin')!.id
	expect((await api(server.account, 'PATCH', `${base()}/members/${server.account.id}`, { roleIds: [adminRole, writer] })).status).toBe(200)
	member = { ...await createPasswordAccount({ home: server.home }), nickname: 'member' }
	const approver = await api(server.account, 'POST', `${base()}/roles`, { name: 'Topic approver', permissions: ['topic.approve'] })
	memberRole = (await approver.json() as { role: { id: string } }).role.id
	expect((await api(server.account, 'POST', `${base()}/members`, { account: member.username, roleIds: [memberRole] })).status).toBe(201)
}, 60_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
})

const base = () => `/api/projects/${server.project.slug}`

async function api(account: Readonly<{ username: string; password: string }>, method: string, path: string, body?: unknown): Promise<Response> {
	const cookie = await signIn(server.origin, account)
	return fetch(`${server.origin}${path}`, { method, headers: { cookie: `${cookie.name}=${cookie.value}`, origin: server.origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function signedIn(account: Readonly<{ username: string; password: string }>, locale: 'en-US' | 'zh-TW' = 'en-US'): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, account)
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
	await context.addInitScript((chosen) => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', chosen)
		// 既有的斷言看的是作者模式的完整內容；閱讀模式另外測（D449 (2)）。只在還沒選過時設定，測試裡切換的選擇才留得住。
		if (localStorage.getItem('specdesk.workbench.specMode') === null) localStorage.setItem('specdesk.workbench.specMode', 'author')
	}, locale)
	await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Lax' }])
	return { context, page: await context.newPage() }
}

async function close(context: BrowserContext, page: Page): Promise<void> {
	await page.unrouteAll({ behavior: 'ignoreErrors' })
	await context.close()
}

const go = (page: Page, path: string) => page.goto(`${server.origin}${path}`, { waitUntil: 'networkidle' })

async function openChangeSet(title: string): Promise<string> {
	const response = await api(server.account, 'POST', `${base()}/change-sets`, { title })
	expect(response.status, await response.clone().text()).toBe(201)
	return (await response.json() as { changeSet: { id: string } }).changeSet.id
}

type Inbox = { unreadCount: number; items: { id: string; read: boolean }[] }
const inboxOf = async (account: TestAccount) => await (await api(account, 'GET', `${base()}/inbox`)).json() as Inbox
const badge = (page: Page) => page.locator('[data-project-tab="inbox"][data-inbox-unread-count]')

describe('the inbox in the Workbench (P1-27; 27 §5, D150)', () => {
	it('loads more by reading only the next page, and reads every shown page again after a mark (#427)', async () => {
		const reader: TestAccount = { ...await createPasswordAccount({ home: server.home }), nickname: 'reader' }
		expect((await api(server.account, 'POST', `${base()}/members`, { account: reader.username, roleIds: [memberRole] })).status).toBe(201)
		const id = await openChangeSet('A long inbox')
		const opened = await api(server.account, 'POST', `${base()}/review-threads`, { anchor: { changeSetId: id }, at: { changeSetId: id }, body: 'Message 1', blocking: false, mentions: [{ accountId: reader.id }] })
		expect(opened.status, await opened.clone().text()).toBe(201)
		const threadId = (await opened.json() as { thread: { id: string } }).thread.id
		for (let n = 2; n <= 53; n += 1) expect((await api(server.account, 'POST', `${base()}/review-threads/${threadId}/messages`, { body: `Message ${n}`, mentions: [{ accountId: reader.id }] })).status).toBe(201)

		const { context, page } = await signedIn(reader)
		try {
			const reads: (string | null)[] = []
			page.on('request', (request) => {
				const url = new URL(request.url())
				if (url.pathname === `${base()}/inbox`) reads.push(url.searchParams.get('cursor'))
			})
			const items = page.locator('[data-inbox-item]')
			await go(page, `/projects/${server.project.slug}/inbox`)
			await expect.poll(() => items.count(), { timeout: 15_000 }).toBe(50)
			expect(reads).toEqual([null])
			const last = await items.last().getAttribute('data-inbox-item')

			await page.locator('[data-inbox-more]').click()
			await expect.poll(() => items.count(), { timeout: 15_000 }).toBe(53)
			expect(reads).toEqual([null, last])
			expect(await page.locator('[data-inbox-body]').allInnerTexts()).toEqual(Array.from({ length: 53 }, (_, index) => `Message ${53 - index}`))
			expect(await page.locator('[data-inbox-more]').count()).toBe(0)

			await items.last().locator('[data-inbox-mark]').click()
			await expect.poll(() => items.count(), { timeout: 15_000 }).toBe(52)
			expect(reads).toEqual([null, last, null, last])

			// 換篩選後讀不到：留著的是「未讀」的清單，「載入更多」整份重讀，「全部」才不會漏掉已讀的。
			await go(page, `/projects/${server.project.slug}/inbox`)
			await expect.poll(() => items.count(), { timeout: 15_000 }).toBe(50)
			await items.first().locator('[data-inbox-mark]').click()
			await expect.poll(() => page.locator('[data-inbox-body]').first().innerText(), { timeout: 15_000 }).toBe('Message 52')
			await page.route(url => url.pathname === `${base()}/inbox`, route => route.fulfill({ status: 503, json: { code: 'unavailable', message: 'Not now.' } }))
			await page.locator('[data-inbox-filter] [data-choice="all"]').click()
			await expect.poll(() => items.count(), { timeout: 15_000 }).toBe(0)
			await page.unrouteAll()
			await page.locator('[data-inbox-more]').click()
			await expect.poll(() => items.count(), { timeout: 15_000 }).toBe(53)
		}
		finally {
			await close(context, page)
		}
	}, 120_000)

	it('shows mentions with why they arrived, keeps them unread until marked, and links to the change set', async () => {
		const id = await openChangeSet('Inbox in the Workbench')
		// 直接 mention 成員；另一則經由成員擁有的職責。
		const direct = await api(server.account, 'POST', `${base()}/review-threads`, { anchor: { changeSetId: id }, at: { changeSetId: id }, body: 'Is the <b>refund</b> window 7 days?', mentions: [{ accountId: member.id }] })
		expect(direct.status, await direct.clone().text()).toBe(201)
		const viaRole = await api(server.account, 'POST', `${base()}/review-threads`, { anchor: { changeSetId: id }, at: { changeSetId: id }, body: 'Approvers, please look.', blocking: false, mentions: [{ roleId: memberRole }] })
		expect(viaRole.status, await viaRole.clone().text()).toBe(201)
		expect((await inboxOf(member)).unreadCount).toBe(2)

		const { context, page } = await signedIn(member)
		try {
			// 專案的任何分頁都看得到未讀數。
			await go(page, `/projects/${server.project.slug}`)
			await badge(page).waitFor({ timeout: 15_000 })
			expect(await badge(page).getAttribute('data-inbox-unread-count')).toBe('2')

			await page.locator('[data-project-tab="inbox"]').click()
			await page.locator('[data-inbox-item]').first().waitFor({ timeout: 15_000 })
			const items = page.locator('[data-inbox-item]')
			expect(await items.count()).toBe(2)
			// 每一則說為什麼收到。內容是資料，照原樣顯示，不當 HTML。
			const direct = page.locator('[data-inbox-item]', { hasText: 'refund' })
			const viaRole = page.locator('[data-inbox-item]', { hasText: 'Approvers' })
			expect((await viaRole.locator('[data-inbox-reason]').innerText()).trim()).toBe('Mentions a role you own')
			expect((await direct.locator('[data-inbox-reason]').innerText()).trim()).toBe('Mentions you')
			expect(await direct.locator('[data-inbox-body]').innerText()).toBe('Is the <b>refund</b> window 7 days?')
			expect(await direct.locator('[data-inbox-body] b').count()).toBe(0)
			expect(await direct.locator('[data-inbox-open]').getAttribute('href')).toBe(`/projects/${server.project.slug}/change-sets/${id}`)
			// 讀取不會標成已讀（D150）。
			expect((await inboxOf(member)).unreadCount).toBe(2)

			// 標一則成已讀：「未讀」裡剩一則，分頁上的數字跟著變。
			await direct.locator('[data-inbox-mark]').click()
			await page.locator('[data-project-tab="inbox"][data-inbox-unread-count="1"]').waitFor({ timeout: 15_000 })
			await expect.poll(() => items.count(), { timeout: 15_000 }).toBe(1)
			expect((await inboxOf(member)).unreadCount).toBe(1)

			// 「全部」裡兩則都在，已讀的可以標回未讀。
			await page.locator('[data-inbox-filter] [data-choice="all"]').click()
			await page.locator('[data-inbox-item][data-inbox-read="true"]').waitFor({ timeout: 15_000 })
			expect(await items.count()).toBe(2)
			await page.locator('[data-inbox-item][data-inbox-read="true"] [data-inbox-mark]').click()
			await page.locator('[data-project-tab="inbox"][data-inbox-unread-count="2"]').waitFor({ timeout: 15_000 })

			// 全部標成已讀：分頁上不再有數字，「未讀」是空的。
			await page.locator('[data-inbox-mark-all]').click()
			await page.locator('[data-project-tab="inbox"]:not([data-inbox-unread-count])').waitFor({ timeout: 15_000 })
			expect((await inboxOf(member)).unreadCount).toBe(0)
			await page.locator('[data-inbox-filter] [data-choice="unread"]').click()
			await page.locator('[data-inbox-empty]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-inbox-mark-all]').isDisabled()).toBe(true)

			// 從收件匣打開變更集：留言串在那一頁。
			await page.locator('[data-inbox-filter] [data-choice="all"]').click()
			await items.first().waitFor({ timeout: 15_000 })
			await direct.locator('[data-inbox-open]').click()
			await page.locator('[data-review-thread]').first().waitFor({ timeout: 15_000 })
		}
		finally {
			await close(context, page)
		}
	}, 120_000)
})
