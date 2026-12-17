import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createPasswordAccount, signIn, type TestAccount } from './support/accounts'
import { provisionTokenDetails } from './support/access'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * 變更集頁的 Review 留言串（P1-27 的留言串部分）。驗收依據：docs/plan/phase-1.md 結束條件 2 第 3 步裡人的步驟在 Workbench 完成
 * （人開阻擋性留言串、Agent 標 ready、人 resolve 並記錄 Decision）；27 §2（狀態和誰能改）、27 §3（阻擋性，D126、D288）、27 §4
 * （訊息、Decision，D76、D125）、22 §3（還開著的阻擋性留言串擋 merge）。
 *
 * 打真正的伺服器（打包後的 Nitro）：留言串寫進平台資料庫，Agent 的步驟用 Agent token 打同一組 HTTP 端點。等待都等畫面上的狀態，
 * 不用固定的延遲。
 */

let server: WorkbenchServer
let browser: Browser
let member: TestAccount

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	// Owner 另外拿撰寫（開變更集）和 merge 權限：空的變更集上的留言串由有 `changeset.merge` 的人定案（D167）。
	const role = await api(server.account, 'POST', `${base()}/roles`, { name: 'Writer and merger', permissions: ['topic.write', 'changeset.merge'] })
	expect(role.status, await role.clone().text()).toBe(201)
	const extra = (await role.json() as { role: { id: string } }).role.id
	const roles = await (await api(server.account, 'GET', `${base()}/roles`)).json() as { roles: { id: string; template: string | null }[] }
	const adminRole = roles.roles.find(item => item.template === 'project-admin')!.id
	expect((await api(server.account, 'PATCH', `${base()}/members/${server.account.id}`, { roleIds: [adminRole, extra] })).status).toBe(200)
	// 沒有任何定案權限的成員：能留言、標成 ready、退回，不能解決別人開的留言串。
	member = { ...await createPasswordAccount({ home: server.home }), nickname: 'member' }
	const approver = await api(server.account, 'POST', `${base()}/roles`, { name: 'Topic approver', permissions: ['topic.approve'] })
	const approverRole = (await approver.json() as { role: { id: string } }).role.id
	expect((await api(server.account, 'POST', `${base()}/members`, { account: member.username, roleIds: [approverRole] })).status).toBe(201)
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
const dialog = (page: Page) => page.getByRole('dialog')

async function openChangeSet(title: string): Promise<string> {
	const response = await api(server.account, 'POST', `${base()}/change-sets`, { title })
	expect(response.status, await response.clone().text()).toBe(201)
	return (await response.json() as { changeSet: { id: string } }).changeSet.id
}

const detailPath = (id: string) => `/projects/${server.project.slug}/change-sets/${id}`
type Thread = { id: string; state: string; blocking: boolean; messageCount: number; decision: { body: string } | null }
async function threadsOf(id: string): Promise<Thread[]> {
	return (await (await api(server.account, 'GET', `${base()}/review-threads?changeSetId=${id}`)).json() as { threads: Thread[] }).threads
}
const checklistStatus = (page: Page, key: string) => page.locator(`[data-checklist-item="${key}"]`).getAttribute('data-checklist-status')
const waitChecklist = (page: Page, key: string, status: string) => page.locator(`[data-checklist-item="${key}"][data-checklist-status="${status}"]`).waitFor({ timeout: 15_000 })

describe('review threads on the change set page (P1-27; phase 1 exit condition 2, step 3)', () => {
	it('lets a person open a blocking thread, shows the Agent marking it ready, and resolves it with a Decision', async () => {
		const id = await openChangeSet('Threads in the Workbench')
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, detailPath(id))
			await page.locator('[data-threads-empty]').waitFor({ timeout: 15_000 })
			await waitChecklist(page, 'merge.review_threads', 'ok')

			// 1. 人開留言串：預設是阻擋性（D126）。內容是資料，照原樣顯示，不當 HTML。
			const submit = page.locator('[data-thread-open-submit]')
			expect(await submit.isDisabled()).toBe(true)
			expect(await page.locator('[data-thread-open-blocking] [data-choice="blocking"]').getAttribute('aria-pressed')).toBe('true')
			await page.locator('[data-thread-open-body]').fill('Is the <b>refund</b> window 7 days?\nSecond line.')
			await submit.click()
			const item = page.locator('[data-review-thread]')
			await item.waitFor({ timeout: 15_000 })
			const [opened] = await threadsOf(id)
			expect(opened).toMatchObject({ state: 'open', blocking: true, messageCount: 1 })
			expect(await item.getAttribute('data-review-thread')).toBe(opened!.id)
			expect(await item.getAttribute('data-thread-state')).toBe('open')
			expect(await item.getAttribute('data-thread-blocking')).toBe('true')
			expect((await item.locator('[data-thread-state-badge]').innerText()).trim()).toBe('Open')
			expect((await item.locator('[data-thread-blocking-badge]').innerText()).trim()).toBe('Blocking')
			await item.locator('[data-thread-message="0"] [data-message-body]').waitFor({ timeout: 15_000 })
			expect(await item.locator('[data-thread-message="0"] [data-message-body]').innerText()).toBe('Is the <b>refund</b> window 7 days?\nSecond line.')
			expect(await item.locator('[data-message-body] b').count()).toBe(0)
			expect(await page.locator('[data-thread-open-body]').inputValue()).toBe('')
			// 還開著的阻擋性留言串擋 merge（22 §3）。
			await waitChecklist(page, 'merge.review_threads', 'blocked')

			// 2. Agent 標成 ready（Agent token 打同一個端點）；重新整理之後看得到是誰、透過什麼標的。
			const agent = await provisionTokenDetails(server.workspaceRoot, { nickname: 'claude', kind: 'agent' }, { home: server.home })
			const marked = await fetch(`${server.origin}${base()}/review-threads/${opened!.id}/ready`, { method: 'POST', headers: { 'authorization': `Bearer ${agent.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ body: 'Changed it to 7 days.' }) })
			expect(marked.status, await marked.clone().text()).toBe(200)
			await go(page, detailPath(id))
			await page.locator('[data-review-thread][data-thread-state="ready"]').waitFor({ timeout: 15_000 })
			const second = item.locator('[data-thread-message="1"]')
			await second.waitFor({ timeout: 15_000 })
			expect(await second.getAttribute('data-message-kind')).toBe('state')
			expect((await second.locator('[data-message-change]').innerText()).trim()).toBe('Marked it ready')
			expect(await second.innerText()).toContain('via an Agent token')
			expect(await second.locator('[data-message-body]').innerText()).toBe('Changed it to 7 days.')
			// `ready` 照樣擋 merge，要等人接受。
			expect(await checklistStatus(page, 'merge.review_threads')).toBe('blocked')
			expect((await item.locator('[data-thread-resolve]').innerText()).trim()).toBe('Accept and resolve')

			// 3. 人解決並記錄 Decision：先確認（定案之後不再改變）。
			await item.locator('[data-thread-decision-input]').fill('The refund window is 7 days.')
			await item.locator('[data-thread-resolve]').click()
			await dialog(page).waitFor()
			expect(await dialog(page).innerText()).toContain('The Decision you wrote is recorded with it.')
			await dialog(page).getByRole('button', { name: 'Resolve', exact: true }).click()
			await page.locator('[data-threads-empty]').waitFor({ timeout: 15_000 })
			await waitChecklist(page, 'merge.review_threads', 'ok')
			const [resolved] = await threadsOf(id)
			expect(resolved).toMatchObject({ state: 'resolved', decision: { body: 'The refund window is 7 days.' } })

			// 定案的留言串在「全部」裡：狀態、Decision，沒有任何動作。
			await page.locator('[data-thread-filter] [data-choice="all"]').click()
			await page.locator('[data-review-thread][data-thread-state="resolved"]').waitFor({ timeout: 15_000 })
			expect(await item.locator('[data-thread-decision-body]').innerText()).toBe('The refund window is 7 days.')
			await item.locator('[data-thread-toggle]').click()
			await item.locator('[data-thread-message="2"]').waitFor({ timeout: 15_000 })
			expect((await item.locator('[data-thread-message="2"] [data-message-change]').innerText()).trim()).toBe('Resolved the thread')
			expect(await item.locator('[data-thread-actions]').count()).toBe(0)
		}
		finally {
			await close(context, page)
		}
	}, 120_000)

	it('offers each member only what they may do: reply, mark ready and take back without finalize permission; suggestion, blocking and dismiss with it', async () => {
		const id = await openChangeSet('Who may do what')
		const created = await api(server.account, 'POST', `${base()}/review-threads`, { anchor: { changeSetId: id }, body: 'Only a suggestion.', blocking: false })
		expect(created.status, await created.clone().text()).toBe(201)
		const threadId = (await created.json() as { thread: { id: string } }).thread.id
		const other = await signedIn(member)
		const owner = await signedIn(server.account, 'zh-TW')
		try {
			// 沒有定案權限的成員：回覆、標成 ready；沒有解決、駁回、Decision、阻擋性。
			await go(other.page, detailPath(id))
			const theirs = other.page.locator(`[data-review-thread="${threadId}"]`)
			await theirs.locator('[data-thread-actions]').waitFor({ timeout: 15_000 })
			expect(await theirs.getAttribute('data-thread-blocking')).toBe('false')
			expect((await theirs.locator('[data-thread-blocking-badge]').innerText()).trim()).toBe('Suggestion')
			for (const absent of ['[data-thread-resolve]', '[data-thread-dismiss]', '[data-thread-decision-input]', '[data-thread-set-blocking]', '[data-thread-reopen]'])
				expect(await theirs.locator(absent).count(), absent).toBe(0)
			expect(await theirs.locator('[data-thread-reply]').isDisabled()).toBe(true)
			await theirs.locator('[data-thread-body]').fill('I agree.')
			await theirs.locator('[data-thread-reply]').click()
			await theirs.locator('[data-thread-message="1"] [data-message-body]').waitFor({ timeout: 15_000 })
			expect(await theirs.locator('[data-thread-body]').inputValue()).toBe('')
			await theirs.locator('[data-thread-ready]').click()
			await other.page.locator(`[data-review-thread="${threadId}"][data-thread-state="ready"]`).waitFor({ timeout: 15_000 })
			// 退回成開著要寫原因（D288）。
			expect(await theirs.locator('[data-thread-ready]').count()).toBe(0)
			expect(await theirs.locator('[data-thread-reopen]').isDisabled()).toBe(true)
			await theirs.locator('[data-thread-body]').fill('Not yet: the example is missing.')
			await theirs.locator('[data-thread-reopen]').click()
			await other.page.locator(`[data-review-thread="${threadId}"][data-thread-state="open"]`).waitFor({ timeout: 15_000 })
			expect((await theirs.locator('[data-thread-message="3"] [data-message-change]').innerText()).trim()).toBe('Took it back to open')

			// 有定案權限的人（也是發起人），介面是中文：改成阻擋性就擋 merge，改回建議就不擋；駁回不記錄 Decision。
			await go(owner.page, detailPath(id))
			const mine = owner.page.locator(`[data-review-thread="${threadId}"]`)
			await mine.locator('[data-thread-actions]').waitFor({ timeout: 15_000 })
			expect((await mine.locator('[data-thread-state-badge]').innerText()).trim()).toBe('開著')
			await waitChecklist(owner.page, 'merge.review_threads', 'ok')
			expect((await mine.locator('[data-thread-set-blocking]').innerText()).trim()).toBe('改成阻擋性')
			await mine.locator('[data-thread-set-blocking]').click()
			await owner.page.locator(`[data-review-thread="${threadId}"][data-thread-blocking="true"]`).waitFor({ timeout: 15_000 })
			await waitChecklist(owner.page, 'merge.review_threads', 'blocked')
			await mine.locator('[data-thread-set-blocking]').click()
			await owner.page.locator(`[data-review-thread="${threadId}"][data-thread-blocking="false"]`).waitFor({ timeout: 15_000 })
			await waitChecklist(owner.page, 'merge.review_threads', 'ok')
			await mine.locator('[data-thread-dismiss]').click()
			await dialog(owner.page).waitFor()
			await dialog(owner.page).getByRole('button', { name: '駁回', exact: true }).click()
			await owner.page.locator('[data-threads-empty]').waitFor({ timeout: 15_000 })
			expect((await threadsOf(id)).find(thread => thread.id === threadId)).toMatchObject({ state: 'dismissed', decision: null })
		}
		finally {
			await close(other.context, other.page)
			await close(owner.context, owner.page)
		}
	}, 120_000)

	it('shows why the server refused instead of pretending the thread changed', async () => {
		const id = await openChangeSet('A refused resolve')
		const created = await api(server.account, 'POST', `${base()}/review-threads`, { anchor: { changeSetId: id }, body: 'Blocking question.' })
		const threadId = (await created.json() as { thread: { id: string } }).thread.id
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, detailPath(id))
			const item = page.locator(`[data-review-thread="${threadId}"]`)
			await item.locator('[data-thread-actions]').waitFor({ timeout: 15_000 })
			// 另一個人先駁回了：這一頁還顯示開著，按解決會被伺服器拒絕。
			expect((await api(server.account, 'POST', `${base()}/review-threads/${threadId}/dismiss`, {})).status).toBe(200)
			await item.locator('[data-thread-resolve]').click()
			await dialog(page).waitFor()
			await dialog(page).getByRole('button', { name: 'Resolve', exact: true }).click()
			// 英文介面顯示伺服器自己的訊息（`diagnosticText`）。
			await page.getByText('a finalized thread does not change', { exact: false }).first().waitFor({ timeout: 15_000 })
			// 重新讀之後照伺服器的狀態：不在還開著的清單裡，也不擋 merge。
			await page.locator('[data-threads-empty]').waitFor({ timeout: 15_000 })
			await waitChecklist(page, 'merge.review_threads', 'ok')
		}
		finally {
			await close(context, page)
		}
	}, 120_000)
})
