import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page, type Request } from 'playwright'
import { createPasswordAccount, signIn, type TestAccount } from './support/accounts'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * 寫留言時挑要提及的對象（P1-27 的「寫訊息時挑 @提及 的對象」）。驗收依據：27 §5（mention 成員或職責；mention 職責時通知擁有它的
 * 成員；訊息旁的結構化欄位 `mentions: [{accountId} | {roleId}]`，不解析內文；對象不是目前的成員或職責時整則拒絕；一則最多 50 個）、
 * D150、D293、D295；docs/plan/phase-1.md P1-27。
 *
 * 打真正的伺服器（打包後的 Nitro）：收件匣用同一組 HTTP 端點讀。等待都等畫面上的狀態，不用固定的延遲。
 */

let server: WorkbenchServer
let browser: Browser
/** 直接被提及的成員。 */
let member: TestAccount
/** 經由職責被提及的成員。 */
let reviewer: TestAccount
let reviewerRole: string
const reviewerRoleName = 'Spec reviewers'

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	// Owner 另外拿撰寫權限（開變更集）。
	const role = await api(server.account, 'POST', `${base()}/roles`, { name: 'Writer', permissions: ['topic.write'] })
	expect(role.status, await role.clone().text()).toBe(201)
	const writer = (await role.json() as { role: { id: string } }).role.id
	const roles = await (await api(server.account, 'GET', `${base()}/roles`)).json() as { roles: { id: string; template: string | null }[] }
	const adminRole = roles.roles.find(item => item.template === 'project-admin')!.id
	expect((await api(server.account, 'PATCH', `${base()}/members/${server.account.id}`, { roleIds: [adminRole, writer] })).status).toBe(200)
	const approver = await api(server.account, 'POST', `${base()}/roles`, { name: 'Topic approver', permissions: ['topic.approve'] })
	const approverRole = (await approver.json() as { role: { id: string } }).role.id
	const reviewers = await api(server.account, 'POST', `${base()}/roles`, { name: reviewerRoleName, permissions: ['topic.approve'] })
	expect(reviewers.status, await reviewers.clone().text()).toBe(201)
	reviewerRole = (await reviewers.json() as { role: { id: string } }).role.id
	member = await addMember('member', [approverRole])
	reviewer = await addMember('reviewer', [reviewerRole])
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

async function addMember(nickname: string, roleIds: string[]): Promise<TestAccount> {
	const account = { ...await createPasswordAccount({ home: server.home }), nickname }
	expect((await api(server.account, 'POST', `${base()}/members`, { account: account.username, roleIds })).status).toBe(201)
	return account
}

async function displayName(accountId: string): Promise<string> {
	const listed = await (await api(server.account, 'GET', `${base()}/members`)).json() as { members: { accountId: string; displayName: string }[] }
	return listed.members.find(item => item.accountId === accountId)!.displayName
}

async function signedIn(account: Readonly<{ username: string; password: string }>): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, account)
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

async function close(context: BrowserContext, page: Page): Promise<void> {
	await page.unrouteAll({ behavior: 'ignoreErrors' })
	await context.close()
}

const go = (page: Page, path: string) => page.goto(`${server.origin}${path}`, { waitUntil: 'networkidle' })
const detailPath = (id: string) => `/projects/${server.project.slug}/change-sets/${id}`

async function openChangeSet(title: string): Promise<string> {
	const response = await api(server.account, 'POST', `${base()}/change-sets`, { title })
	expect(response.status, await response.clone().text()).toBe(201)
	return (await response.json() as { changeSet: { id: string } }).changeSet.id
}

async function openThread(changeSetId: string, body: string): Promise<string> {
	const created = await api(server.account, 'POST', `${base()}/review-threads`, { anchor: { changeSetId }, body, blocking: false })
	expect(created.status, await created.clone().text()).toBe(201)
	return (await created.json() as { thread: { id: string } }).thread.id
}

const unread = async (account: TestAccount) => (await (await api(account, 'GET', `${base()}/inbox`)).json() as { unreadCount: number }).unreadCount
const posted = (page: Page, suffix: string) => page.waitForRequest((request: Request) => request.method() === 'POST' && new URL(request.url()).pathname.endsWith(suffix))
const sentBody = (request: Request) => request.postDataJSON() as Record<string, unknown>

describe('choosing who to mention when writing a review message (P1-27; 27 §5, D150, D293)', () => {
	it('opens a thread that mentions a member and a role: the message shows both and both people get it in their inbox', async () => {
		const id = await openChangeSet('Mention when opening')
		const memberName = await displayName(member.id)
		const before = { member: await unread(member), reviewer: await unread(reviewer) }
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, detailPath(id))
			const picker = page.locator('[data-thread-open-form] [data-mention-picker]')
			await picker.waitFor({ timeout: 15_000 })
			expect(await picker.locator('[data-mention-selected]').count()).toBe(0)
			const toggle = picker.locator('[data-mention-toggle]')
			expect(await toggle.getAttribute('aria-expanded')).toBe('false')
			await toggle.click()
			expect(await toggle.getAttribute('aria-expanded')).toBe('true')

			// 成員和職責分兩組；成員寫顯示名稱和帳號名稱。
			const memberOption = picker.locator(`[data-mention-group="account"] [data-mention-candidate="account:${member.id}"]`)
			const roleOption = picker.locator(`[data-mention-group="role"] [data-mention-candidate="role:${reviewerRole}"]`)
			await memberOption.waitFor({ timeout: 15_000 })
			expect(await memberOption.innerText()).toContain(member.username)
			expect(await roleOption.innerText()).toContain(reviewerRoleName)
			// 篩選：只剩符合的。內文已經寫好時在篩選框按 Enter 不會把訊息送出去（挑選器在表單裡面）。
			let sentEarly = 0
			const early = (request: Request) => { if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/review-threads')) sentEarly += 1 }
			page.on('request', early)
			await page.locator('[data-thread-open-body]').fill('Not ready to send yet.')
			await picker.locator('[data-mention-filter]').fill(member.username)
			await expect.poll(() => picker.locator('[data-mention-candidate]').count(), { timeout: 15_000 }).toBe(1)
			await picker.locator('[data-mention-filter]').press('Enter')
			await picker.locator('[data-mention-filter]').fill('')

			await memberOption.click()
			await roleOption.click()
			expect(await memberOption.getAttribute('aria-pressed')).toBe('true')
			expect(await roleOption.getAttribute('aria-pressed')).toBe('true')
			expect(await picker.locator('[data-mention-selected-item]').count()).toBe(2)
			expect((await picker.locator('[data-mention-count]').innerText()).trim()).toBe('2 of 50 chosen')

			// 內文裡的「@」不會被解析；送出的是結構化欄位。
			expect(sentEarly).toBe(0)
			page.off('request', early)
			expect(await page.locator('[data-review-thread]').count()).toBe(0)
			await page.locator('[data-thread-open-body]').fill('@nobody please look at the refund window.')
			const request = posted(page, '/review-threads')
			await page.locator('[data-thread-open-submit]').click()
			expect(sentBody(await request).mentions).toEqual([{ accountId: member.id }, { roleId: reviewerRole }])

			const message = page.locator('[data-review-thread] [data-thread-message="0"]')
			await message.locator('[data-message-mentions]').waitFor({ timeout: 15_000 })
			const mentions = await message.locator('[data-message-mentions]').innerText()
			expect(mentions).toContain(memberName)
			expect(mentions).toContain(reviewerRoleName)
			// 送出之後選擇清空。
			expect(await picker.locator('[data-mention-selected]').count()).toBe(0)

			// 直接被提及的成員、經由職責被提及的成員都收到；作者自己不收。
			expect(await unread(member)).toBe(before.member + 1)
			expect(await unread(reviewer)).toBe(before.reviewer + 1)
		}
		finally {
			await close(context, page)
		}
	}, 120_000)

	it('sends the chosen mention with a reply, and no mentions field when nothing is chosen', async () => {
		const id = await openChangeSet('Mention in a reply')
		const threadId = await openThread(id, 'Is 7 days enough?')
		const before = await unread(server.account)
		const { context, page } = await signedIn(member)
		try {
			await go(page, detailPath(id))
			const item = page.locator(`[data-review-thread="${threadId}"]`)
			await item.locator('[data-thread-actions]').waitFor({ timeout: 15_000 })
			const picker = item.locator('[data-thread-actions] [data-mention-picker]')
			await picker.locator('[data-mention-toggle]').click()
			const owner = picker.locator(`[data-mention-candidate="account:${server.account.id}"]`)
			await owner.waitFor({ timeout: 15_000 })
			await owner.click()

			await item.locator('[data-thread-body]').fill('Yes, see the policy.')
			const withMention = posted(page, '/messages')
			await item.locator('[data-thread-reply]').click()
			expect(sentBody(await withMention).mentions).toEqual([{ accountId: server.account.id }])
			await item.locator('[data-thread-message="1"] [data-message-mentions]').waitFor({ timeout: 15_000 })
			expect(await item.locator('[data-thread-message="1"] [data-message-mentions]').innerText()).toContain(await displayName(server.account.id))
			expect(await picker.locator('[data-mention-selected]').count()).toBe(0)
			expect(await unread(server.account)).toBe(before + 1)

			// 沒挑任何對象：請求和沒有這個功能時一樣，不帶 `mentions`。
			await item.locator('[data-thread-body]').fill('One more thing.')
			const plain = posted(page, '/messages')
			await item.locator('[data-thread-reply]').click()
			expect('mentions' in sentBody(await plain)).toBe(false)
			await item.locator('[data-thread-message="2"] [data-message-body]').waitFor({ timeout: 15_000 })
			expect(await item.locator('[data-thread-message="2"] [data-message-mentions]').count()).toBe(0)
		}
		finally {
			await close(context, page)
		}
	}, 120_000)

	it('keeps the message after a refusal for a member who left meanwhile, and drops that member from the mentions with a note', async () => {
		const leaver = await addMember('leaver', [])
		const leaverName = await displayName(leaver.id)
		const id = await openChangeSet('Mention someone who leaves')
		const threadId = await openThread(id, 'Who owns this?')
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, detailPath(id))
			const item = page.locator(`[data-review-thread="${threadId}"]`)
			await item.locator('[data-thread-actions]').waitFor({ timeout: 15_000 })
			const picker = item.locator('[data-thread-actions] [data-mention-picker]')
			await picker.locator('[data-mention-toggle]').click()
			await picker.locator(`[data-mention-candidate="account:${leaver.id}"]`).click()
			expect(await picker.locator(`[data-mention-selected-item="account:${leaver.id}"]`).count()).toBe(1)

			// 這一頁讀到候選之後，對方被移出專案：伺服器整則拒絕（27 §5）。
			expect((await api(server.account, 'DELETE', `${base()}/members/${leaver.id}`)).status).toBe(200)
			await item.locator('[data-thread-body]').fill('Please take this one.')
			await item.locator('[data-thread-reply]').click()
			// 英文介面顯示伺服器自己的訊息（`diagnosticText`）。
			await page.getByText('is not a member of this project', { exact: false }).first().waitFor({ timeout: 15_000 })

			// 候選重讀之後，這個人從選擇和候選裡拿掉，並說明拿掉了誰；訊息內容留著。
			const dropped = picker.locator('[data-mention-dropped]')
			await dropped.waitFor({ timeout: 15_000 })
			expect(await dropped.innerText()).toContain(leaverName)
			expect(await picker.locator(`[data-mention-selected-item="account:${leaver.id}"]`).count()).toBe(0)
			expect(await picker.locator(`[data-mention-candidate="account:${leaver.id}"]`).count()).toBe(0)
			expect(await item.locator('[data-thread-body]').inputValue()).toBe('Please take this one.')

			// 再送一次就成功，不帶 mention。
			const retried = posted(page, '/messages')
			await item.locator('[data-thread-reply]').click()
			expect('mentions' in sentBody(await retried)).toBe(false)
			await item.locator('[data-thread-message="1"] [data-message-body]').waitFor({ timeout: 15_000 })
		}
		finally {
			await close(context, page)
		}
	}, 120_000)
})
