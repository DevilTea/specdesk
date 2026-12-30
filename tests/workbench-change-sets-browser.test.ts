import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright'
import { createPasswordAccount, signIn, uniqueUsername, type TestAccount } from './support/accounts'
import { createBareRepository, type BareRepository } from './support/g0'
import { git } from './support/git'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * 變更集的清單和詳細頁（P0-18 第三個 PR）。驗收依據：P0-18 的驗收「人在 Workbench 完成核准和 merge」，22 §2–§4（核准、合併前的限制、
 * trailer），23 §3–§5、§5.1（變更集、衝突、提早提示、merge、合併變更集），D56（在 Workbench 初始化 Workspace）、D177、D182、D183、
 * D216、D218、D219。
 *
 * 主要情境打真正的伺服器：平台管理員建立專案、走完 G0（本機的 bare repo，還沒有 Workspace）→ 在 Workbench 初始化 Workspace →
 * 標成待核准 → 另一位成員核准 → 平台管理員 merge → bare repo 的 main 上是那個 squash commit，帶核准人的 trailer，專案變成正常。
 * 少見的狀態（結果不明、自稱的 merge、合併前的限制、衝突、提早提示、合併變更集）用 `page.route` 回答固定的變更集，等待用 promise
 * 放行，不用固定的延遲。
 */

let server: WorkbenchServer
let browser: Browser
let admin: TestAccount
let reviewer: TestAccount
let remote: BareRepository

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	admin = { ...await createPasswordAccount({ home: server.home, admin: true }), nickname: 'admin' }
	reviewer = { ...await createPasswordAccount({ home: server.home }), nickname: 'reviewer' }
	// 還沒有 Workspace 的 repo（不能是空的，D175）。
	remote = await createBareRepository({ prepare: workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
	// 伺服器專案的 Owner 也拿「專案設定」職責：可以撰寫和核准設定、merge（給下面改寫回應的測試看動作）。
	const roles = await (await api(server.account, 'GET', `/api/projects/${server.project.slug}/roles`)).json() as { roles: { id: string; template: string | null }[] }
	const ids = roles.roles.filter(role => role.template === 'project-admin' || role.template === 'project-settings').map(role => role.id)
	expect((await api(server.account, 'PATCH', `/api/projects/${server.project.slug}/members/${server.account.id}`, { roleIds: ids })).status).toBe(200)
}, 60_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
	await remote?.dispose()
})

async function api(account: Readonly<{ username: string; password: string }>, method: string, path: string, body?: unknown): Promise<Response> {
	const cookie = await signIn(server.origin, account)
	return fetch(`${server.origin}${path}`, { method, headers: { cookie: `${cookie.name}=${cookie.value}`, origin: server.origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function signedIn(account: Readonly<{ username: string; password: string }>, touch = false, locale: 'en-US' | 'zh-TW' = 'en-US'): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, account)
	const context = await browser.newContext({ viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 }, colorScheme: 'light', ...(touch ? { hasTouch: true, isMobile: true } : {}) })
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
	// 還在處理的 route 不能在關掉之後才讀回應。
	await page.unrouteAll({ behavior: 'ignoreErrors' })
	await context.close()
}

const go = (page: Page, path: string) => page.goto(`${server.origin}${path}`, { waitUntil: 'networkidle' })
const dialog = (page: Page) => page.getByRole('dialog')
/** 改標題、同步、改目標和放棄收在標題旁的「⋯」裡（D449 (5)）：先打開。 */
async function openMore(page: Page): Promise<void> {
	const menu = page.locator('[data-change-set-more-menu]')
	// 上一次從選單選了動作之後，選單還在收起、頁面也可能正在重新讀：等它收完再打開，不然會點到正要消失的按鈕。
	await menu.waitFor({ state: 'hidden' })
	await page.locator('[data-change-set-more]').click()
	await menu.waitFor()
}

describe('approving and merging in the Workbench (P0-18 acceptance)', () => {
	it('initializes the Workspace, marks it ready, lets another member approve and merges it into main', async () => {
		const slug = `cs-${uniqueUsername('a').slice(-6)}`
		expect((await api(admin, 'POST', '/api/projects', { name: 'Change sets', slug })).status).toBe(201)
		for (const [method, path, body] of [['PUT', 'repository', { remoteUrl: remote.path }], ['PUT', 'repository/credential', { kind: 'none' }], ['POST', 'repository/verify'], ['POST', 'repository/clone']] as const) {
			const response = await api(admin, method, `/api/projects/${slug}/${path}`, body)
			expect(response.status, `${method} ${path}: ${await response.clone().text()}`).toBe(200)
		}
		// 審閱的人只能核准設定，不能 merge（自訂的職責，D122）。
		const createdRole = await api(admin, 'POST', `/api/projects/${slug}/roles`, { name: 'Settings approver', permissions: ['config.approve'] })
		expect(createdRole.status, await createdRole.clone().text()).toBe(201)
		const settingsRole = (await createdRole.json() as { role: { id: string } }).role
		expect((await api(admin, 'POST', `/api/projects/${slug}/members`, { account: reviewer.username, roleIds: [settingsRole.id] })).status).toBe(201)

		const owner = await signedIn(admin)
		const other = await signedIn(reviewer)
		try {
			const refusedReads: string[] = []
			owner.page.on('response', (response) => { if (response.status() === 409) refusedReads.push(new URL(response.url()).pathname) })
			// 1. 未初始化的專案：在 Workbench 開初始化變更集（D56），直接打開它。
			await go(owner.page, `/projects/${slug}`)
			await owner.page.locator('[data-project-initialize-submit]').click()
			await owner.page.waitForURL(url => /\/change-sets\/[0-9a-f-]{36}$/u.test(url.pathname), { timeout: 30_000 })
			const detailPath = new URL(owner.page.url()).pathname
			// 檔案路徑收在頁面最下面（先看「改了什麼」）：展開才看得到。
			await owner.page.locator('[data-change-set-file-list] > summary').click({ timeout: 15_000 })
			await owner.page.locator('[data-change-set-files]').getByText('workspace.json').first().waitFor({ timeout: 15_000 })
			expect(await owner.page.locator('[data-checklist-item="merge.draft"]').getAttribute('data-checklist-status')).toBe('blocked')
			expect(await owner.page.locator('[data-change-set-merge]').isDisabled()).toBe(true)
			// 已經有開著的初始化變更集：總覽連到它，不再提供開新的（未初始化的專案只開一個初始化變更集）。
			await go(owner.page, `/projects/${slug}`)
			await owner.page.locator('[data-project-initialize-existing]').waitFor({ timeout: 15_000 })
			expect(await owner.page.locator('[data-project-initialize-submit]').count()).toBe(0)
			await owner.page.locator('[data-project-initialize-link]').click()
			await owner.page.waitForURL(url => url.pathname === detailPath, { timeout: 15_000 })
			// 2. 標成待核准。
			await owner.page.locator('[data-change-set-ready]').click()
			await owner.page.locator('[data-change-set-state="ready"]').waitFor({ timeout: 15_000 })

			// 3. 另一位成員核准：預設勾他擁有、能核准設定的職責（D177）。
			await go(other.page, detailPath)
			const roleChoice = other.page.locator(`[data-approval-roles] [data-choice="${settingsRole.id}"]`)
			await roleChoice.waitFor({ timeout: 15_000 })
			expect(await roleChoice.getAttribute('aria-pressed')).toBe('true')
			await other.page.locator('[data-approve]').click()
			await other.page.locator(`[data-approval="${reviewer.id}"]`).waitFor({ timeout: 15_000 })
			expect(await other.page.locator('[data-approvals-satisfied]').innerText()).toContain('Rules met')
			// 頁首的標籤跟著寫核准規則滿足，不再寫「待核准」。
			await other.page.locator('[data-change-set-state="approvals-met"]').waitFor({ timeout: 15_000 })
			expect(await other.page.locator('[data-change-set-state="ready"]').count()).toBe(0)
			// 他沒有 merge 的權限：沒有 merge 按鈕。
			expect(await other.page.locator('[data-change-set-merge]').count()).toBe(0)

			// 4. 平台管理員（有專案設定職責，可以 merge）merge。
			await owner.page.reload({ waitUntil: 'networkidle' })
			await owner.page.locator('[data-checklist-item="merge.approvals"][data-checklist-status="ok"]').waitFor({ timeout: 15_000 })
			// 未初始化時不開放讀取和留言（29 §8、D236）：狀態句照樣寫看得到的項目都達成了（D449 (4)），不去讀留言串和影響確認，也不顯示讀取失敗。
			await owner.page.locator('[data-change-set-status="ready"]').waitFor({ timeout: 15_000 })
			expect(await owner.page.locator('[data-checklist-status="unknown"]').count()).toBe(0)
			expect(await owner.page.getByText(/Could not load/u).allInnerTexts()).toEqual([])
			expect(refusedReads).toEqual([])
			await owner.page.locator('[data-change-set-merge]').click()
			await dialog(owner.page).getByText(/Merge into \u2068?main\u2069?\?/u).waitFor()
			await owner.page.locator('[data-confirm-submit]').click()
			await owner.page.locator('[data-change-set-merged]').waitFor({ timeout: 60_000 })
			const mergedCommit = (await owner.page.locator('[data-change-set-merged-commit]').innerText()).trim()
			expect(git(remote.path, 'rev-parse', 'refs/heads/main').trim()).toBe(mergedCommit)
			const message = git(remote.path, 'log', '-1', '--format=%B', 'refs/heads/main')
			expect(message).toContain(`Specdesk-Approved-By:`)
			expect(message).toContain(reviewer.id)
			expect((await (await api(admin, 'GET', `/api/projects/${slug}`)).json() as { project: { phase: string } }).project.phase).toBe('ready')
			// 外殼跟著重新讀（不用重新整理）：狀態徽章變成正常，總覽不再提供初始化。
			await owner.page.locator('[data-project-state="ready"]').waitFor({ timeout: 15_000 })
			// 有了 Workspace 就開放讀取：討論跟著出現。
			await owner.page.locator('[data-review-threads-panel] [data-threads-empty]').waitFor({ timeout: 15_000 })
			expect(await owner.page.getByText(/Could not load/u).allInnerTexts()).toEqual([])
			await owner.page.locator('[data-project-tab="overview"], [data-project-tabs] a').first().waitFor()
			await owner.page.locator(`[data-project-tabs] a[href="/projects/${slug}"]`).click()
			await owner.page.waitForURL(url => url.pathname === `/projects/${slug}`)
			await owner.page.locator('[data-project-permissions]').waitFor({ timeout: 15_000 })
			expect(await owner.page.locator('[data-project-initialize]').count()).toBe(0)
		}
		finally {
			await close(owner.context, owner.page)
			await close(other.context, other.page)
		}
	}, 240_000)
})

// ---- 改寫回應的情境 ----

const FAKE_ID = '01970000-0000-7000-8000-000000000001'
const NOW = new Date().toISOString()

function detailOf(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: FAKE_ID,
		title: 'Tighten the approvals',
		targetBranch: 'main',
		state: 'open',
		draft: false,
		writeSequence: 3,
		targetGeneration: 0,
		baseCommit: 'a'.repeat(40),
		headCommit: 'b'.repeat(40),
		createdBy: { accountId: server.account.id, displayName: 'Owner', via: '' },
		conflicts: [],
		backup: { backedUpAt: NOW, divergedAt: null, divergedCommit: null },
		contentLostAt: null,
		contentResetAt: null,
		salvagedPath: null,
		mergePending: null,
		mergedCommit: null,
		mergeClaimCommit: null,
		kind: 'change-set',
		source: null,
		createdAt: NOW,
		updatedAt: NOW,
		readyAt: NOW,
		restoredAt: null,
		closedAt: null,
		authors: [{ accountId: server.account.id, displayName: 'Owner', via: '', categories: ['config'] }],
		changedPaths: ['workspace.json'],
		changedPathsAvailable: true,
		available: true,
		externalCommits: [],
		reviewPaths: [],
		overlaps: [],
		targetCommit: 'a'.repeat(40),
		targetMoved: false,
		...overrides,
	}
}

const evaluation = (satisfied = true) => ({
	satisfied,
	writeSequence: 3,
	targetGeneration: 0,
	changedCategories: ['config'],
	unclassifiedPaths: [],
	rules: { source: 'workspace', selfApproval: 'allow', distinctApprovers: false },
	categories: [{ category: 'config', required: true, satisfied, conditions: [{ kind: 'permission', count: 1, roleId: null, roleName: null, unresolvedRoleId: null, unresolvedReason: null, eligible: [], filled: satisfied ? 1 : 0, satisfied }] }],
	approvals: [],
	approvedBy: [],
	diagnostics: [],
})

/** 讓詳細頁讀到固定的變更集和核准；其他請求照常（或交給呼叫端另外處理）。 */
/** 語意 diff（`…/changes`）和大綱（節點名稱）：預設沒有改到規格節點。 */
type FakeContent = Readonly<{ nodes?: readonly Record<string, unknown>[]; outline?: readonly Record<string, unknown>[]; chapters?: readonly Record<string, unknown>[] }>

async function fakeChangeSet(page: Page, detail: () => Record<string, unknown>, approvals: () => unknown = () => evaluation(), content: FakeContent = {}): Promise<void> {
	const base = `**/api/projects/${server.project.slug}/change-sets/${FAKE_ID}`
	const nodes = content.nodes ?? []
	// 「改了什麼」讀語意 diff（核准等它讀到，D182）和大綱（只拿名稱和順序）。
	await page.route(url => url.pathname.endsWith(`/change-sets/${FAKE_ID}/changes`), route => route.request().method() === 'GET' ? route.fulfill({ json: { changeSet: { id: FAKE_ID, writeSequence: 3, baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40) }, base: 'a'.repeat(40), head: 'b'.repeat(40), nodes, total: nodes.length } }) : route.fallback())
	await page.route(url => url.pathname.endsWith('/semantic') && url.searchParams.get('changeSetId') === FAKE_ID, route => route.request().method() === 'GET' ? route.fulfill({ json: { entries: content.outline ?? [], ...(content.chapters ? { chapters: content.chapters } : {}), diagnostics: [] } }) : route.fallback())
	await page.route(base, route => route.request().method() === 'GET' ? route.fulfill({ json: { changeSet: detail() } }) : route.fallback())
	await page.route(`${base}/approvals`, route => route.request().method() === 'GET' ? route.fulfill({ json: { evaluation: approvals() } }) : route.fallback())
	await page.route(`${base}/workspace`, route => route.request().method() === 'GET' ? route.fulfill({ json: { workspace: { state: 'valid', revision: 'r1', settings: { schemaVersion: 1, approvals: { config: 2 } } } } }) : route.fallback())
	await page.route(`${base}/workspace?at=base`, route => route.fulfill({ json: { workspace: { state: 'valid', commit: 'a'.repeat(40), settings: { schemaVersion: 1, approvals: { config: 1 } } } } }))
	// Asset 的清單（D251）：固定的變更集沒有 Asset，不打到真正的伺服器。
	// 這個固定的變更集沒有留言串（P1-27：頁面讀屬於它的留言串和擋 merge 的留言串）。
	await page.route(url => url.pathname.endsWith('/review-threads') && url.searchParams.get('changeSetId') === FAKE_ID, route => route.request().method() === 'GET' ? route.fulfill({ json: { threads: [] } }) : route.fallback())
	await page.route(url => url.pathname.endsWith(`/change-sets/${FAKE_ID}/assets`), route => route.request().method() === 'GET' ? route.fulfill({ json: { assets: [], maxBytes: 2 * 1024 * 1024 } }) : route.fallback())
}

/** 等頁面把最新的資料畫出來（兩個 animation frame）。 */
const painted = (page: Page) => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

const detailPath = () => `/projects/${server.project.slug}/change-sets/${FAKE_ID}`

describe('reads that fail in an initialized project (D236, D449)', () => {
	it('still says the review threads and the impact confirmations could not be loaded', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await fakeChangeSet(page, () => detailOf())
			const failed = { status: 500, json: { status: 'refused', code: 'request.internal_error', message: 'Broken.' } }
			await page.route(url => url.pathname.endsWith('/review-threads') || url.pathname.endsWith('/impact-confirmations'), route => route.fulfill(failed))
			await go(page, detailPath())
			await page.locator('[data-review-threads-panel]').getByText('Could not load the review threads').waitFor({ timeout: 15_000 })
			await page.getByText('Could not load the impact confirmations').waitFor({ timeout: 15_000 })
		}
		finally { await close(context, page) }
	}, 90_000)
})

describe('unusual change set states (D183, D216, D218, D219)', () => {
	it('keeps writes and approvals waiting while a merge result is unknown, and still lets it be abandoned or merged again', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			// 核准規則還沒滿足，也照樣可以再 merge 一次（推同一個 commit，伺服器不重新檢查，23 §5 第 5 點）。
			await fakeChangeSet(page, () => detailOf({ mergePending: { commit: 'c'.repeat(40), targetBranch: 'main', since: NOW } }), () => evaluation(false))
			await go(page, detailPath())
			await page.locator('[data-change-set-pending]').waitFor({ timeout: 15_000 })
			await openMore(page)
			for (const action of ['[data-change-set-sync]', '[data-change-set-retarget]'])
				expect(await page.locator(action).isDisabled(), action).toBe(true)
			expect(await page.locator('[data-change-set-rename]').count()).toBe(0)
			expect(await page.locator('[data-approval-blocked]').innerText()).toContain('wait until the merge result is known')
			expect(await page.locator('[data-change-set-abandon]').isEnabled()).toBe(true)
			await page.keyboard.press('Escape')
			await page.locator('[data-change-set-more-menu]').waitFor({ state: 'hidden' })
			const merge = page.locator('[data-change-set-merge]')
			expect(await merge.innerText()).toContain('Merge again')
			expect(await merge.isEnabled()).toBe(true)
			await merge.click()
			await dialog(page).getByText('the checks and approvals are not evaluated again').waitFor()
			// 目標分支已經移到不含記下的 commit 的地方時，伺服器會重新同步、檢查，再推新的 commit（23 §5 第 5 點）：確認框也要說。
			await dialog(page).getByText('a new commit is pushed only if the checks pass').waitFor()
			await page.keyboard.press('Escape')
			await dialog(page).waitFor({ state: 'hidden' })
			await openMore(page)
			await page.locator('[data-change-set-abandon]').click()
			await dialog(page).getByText('if it already landed, the next fetch still shows it as merged').waitFor()
		}
		finally { await close(context, page) }
	}, 90_000)

	it('dismisses a claimed merge only after a confirmation, naming the commit it checked (D218)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const claim = 'd'.repeat(40)
			await fakeChangeSet(page, () => detailOf({ mergeClaimCommit: claim }))
			let sent: unknown
			await page.route(`**/change-sets/${FAKE_ID}/merge-claim/dismiss`, async (route) => {
				sent = route.request().postDataJSON()
				await route.fulfill({ json: { changeSet: detailOf() } })
			})
			await go(page, detailPath())
			await page.locator('[data-change-set-claim]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-checklist-item="merge.claimed"]').getAttribute('data-checklist-status')).toBe('blocked')
			expect(await page.locator('[data-change-set-merge]').isDisabled()).toBe(true)
			await page.locator('[data-change-set-claim]').getByRole('button', { name: 'Dismiss claim' }).click()
			expect(await page.locator('[data-change-set-claim-commit]').innerText()).toBe(claim)
			await dialog(page).getByText(claim).waitFor()
			expect(sent).toBeUndefined()
			await page.locator('[data-confirm-submit]').click()
			await expect.poll(() => sent, { timeout: 4_000 }).toEqual({ commit: claim })
		}
		finally { await close(context, page) }
	}, 90_000)

	it('fills the checks only the server knows from a refused merge, and sends the merge once however often it is pressed', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await fakeChangeSet(page, () => detailOf())
			let posts = 0
			let release!: () => void
			const held = new Promise<void>((resolve) => { release = resolve })
			await page.route(`**/change-sets/${FAKE_ID}/merge`, async (route) => {
				posts++
				await held
				await route.fulfill({ status: 409, json: { status: 'refused', code: 'merge.restrictions', message: 'The change set cannot be merged yet.', diagnostics: [{ code: 'merge.direction', path: '/', message: 'main is not an allowed direction.' }, { code: 'merge.empty', path: '/', message: 'Nothing changes.' }] } })
			})
			await go(page, detailPath())
			await page.locator('[data-checklist-item="merge.direction"][data-checklist-status="at_merge"]').waitFor({ timeout: 15_000 })
			await page.locator('[data-change-set-merge]').click()
			const submit = page.locator('[data-confirm-submit]')
			await submit.click()
			// 進行中：再按也不會送第二次。
			await submit.click({ force: true }).catch(() => undefined)
			release()
			await page.locator('[data-checklist-item="merge.direction"][data-checklist-status="blocked"]').waitFor({ timeout: 10_000 })
			expect(await page.locator('[data-checklist-item="merge.empty"]').getAttribute('data-checklist-status')).toBe('blocked')
			expect(await page.locator('[data-checklist-item="merge.not_long_lived"]').getAttribute('data-checklist-status')).toBe('ok')
			expect(posts).toBe(1)
			await dialog(page).waitFor({ state: 'hidden' })
		}
		finally { await close(context, page) }
	}, 90_000)
})

describe('merging once the checks are done (D506)', () => {
	const wait = (state: string, stopped: unknown = null) => ({ state, by: { accountId: server.account.id, displayName: 'Owner' }, since: NOW, stopped })
	const banner = (page: Page, state: string) => page.locator(`[data-change-set-merge-wait="${state}"]`)

	it('turns the button into “Merge when checked” when only checks are missing, sends the version shown, and shows the merge when it happens', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			let detail = detailOf({ mergeWait: null })
			await fakeChangeSet(page, () => detail)
			await page.route(`**/change-sets/${FAKE_ID}/merge`, route => route.fulfill({ status: 409, json: { status: 'blocked', code: 'merge.checks_pending', message: 'Claims are still being checked.', diagnostics: [], checksPending: { remaining: 2 } } }))
			const bodies: unknown[] = []
			await page.route(`**/change-sets/${FAKE_ID}/merge-wait`, async (route) => {
				bodies.push(route.request().postDataJSON())
				detail = detailOf({ mergeWait: wait('waiting') })
				await route.fulfill({ json: { changeSet: detail, merged: null } })
			})
			await go(page, detailPath())
			await page.locator('[data-change-set-merge=""]').click()
			await page.locator('[data-confirm-submit]').click()
			const button = page.locator('[data-change-set-merge="wait"]')
			await button.waitFor({ timeout: 10_000 })
			expect(await button.innerText()).toContain('Merge when checked')
			expect(bodies).toEqual([])
			await button.click()
			await page.locator('[data-confirm-submit]').click()
			await banner(page, 'waiting').waitFor({ timeout: 10_000 })
			expect(await banner(page, 'waiting').innerText()).toContain('Owner')
			expect(bodies).toEqual([{ writeSequence: 3, targetGeneration: 0 }])
			// 等的時候不能再按；伺服器 merge 之後頁面自己更新。
			expect(await page.locator('[data-change-set-merge]').count()).toBe(0)
			detail = detailOf({ state: 'merged', mergeWait: null, mergedCommit: 'c'.repeat(40), closedAt: NOW })
			await page.locator('[data-change-set-merged]').first().waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-change-set-merge-wait]').count()).toBe(0)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('says why it did not merge, says when a change cancelled it, and lets it be cancelled', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			let detail = detailOf({ mergeWait: wait('waiting') })
			await fakeChangeSet(page, () => detail)
			let cancelled = 0
			await page.route(`**/change-sets/${FAKE_ID}/merge-wait`, async (route) => {
				expect(route.request().method()).toBe('DELETE')
				cancelled++
				detail = detailOf({ mergeWait: null })
				await route.fulfill({ json: { changeSet: detail } })
			})
			await go(page, detailPath())
			await banner(page, 'waiting').waitFor({ timeout: 15_000 })
			// 等的時候有一次讀不到：內容留著，錯誤列在上面，之後自己恢復。
			const down = (route: Route) => route.request().method() === 'GET' ? route.fulfill({ status: 502, json: { message: 'Bad gateway' } }) : route.fallback()
			await page.route(`**/api/projects/${server.project.slug}/change-sets/${FAKE_ID}`, down)
			const failed = page.getByText('Could not load this change set', { exact: false }).first()
			await failed.waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-change-set-header]').count()).toBe(1)
			await page.unroute(`**/api/projects/${server.project.slug}/change-sets/${FAKE_ID}`, down)
			await failed.waitFor({ state: 'detached', timeout: 20_000 })
			detail = detailOf({ mergeWait: wait('stopped', { code: 'merge.restrictions', at: NOW, diagnostics: [{ code: 'merge.new_contradiction', message: 'This merge brings 1 new known contradiction.', path: '/' }] }) })
			await banner(page, 'stopped').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-change-set-merge-wait-reasons] li').allInnerTexts()).toEqual(['This merge brings 1 new known contradiction.'])
			// 停下來之後可以重新按。
			await page.locator('[data-change-set-merge=""]').waitFor()
			await page.locator('[data-change-set-merge-wait-cancel]').click()
			await banner(page, 'stopped').waitFor({ state: 'detached' })
			expect(cancelled).toBe(1)
			detail = detailOf({ mergeWait: wait('changed') })
			await go(page, detailPath())
			await banner(page, 'changed').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-change-set-merge-wait-reasons]').count()).toBe(0)
		}
		finally { await close(context, page) }
	}, 90_000)
})

describe('conflicts, early hints and merge change sets (23 §4, §5.1)', () => {
	it('shows the versions of the conflict being looked at, never a slower earlier one, and takes the target version after a confirmation', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const conflicts = [{ path: 'workspace.json', kind: 'workspace', key: 'workspace' }, { path: 'notes.txt', kind: 'file', key: 'notes.txt' }]
			await fakeChangeSet(page, () => detailOf({ conflicts }), () => evaluation(false))
			let releaseFirst!: () => void
			const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve })
			let reads = 0
			const versions = conflicts.map(conflict => ({ ...conflict, ours: { ref: 'x', commit: 'b'.repeat(40), exists: true, content: `ours ${conflict.path}` }, theirs: { commit: 'e'.repeat(40), exists: true, content: `theirs ${conflict.path}` } }))
			await page.route(`**/change-sets/${FAKE_ID}/conflicts`, async (route) => {
				// 第一次讀（看 workspace.json）卡住，第二次（看 notes.txt）立刻回來；第一次之後才放行。
				if (++reads === 1) await firstHeld
				await route.fulfill({ json: { conflicts: versions.map(item => reads === 1 ? { ...item, theirs: { ...item.theirs, content: 'STALE' } } : item) } })
			})
			let accepted: unknown
			await page.route(`**/change-sets/${FAKE_ID}/conflicts/accept-target`, async (route) => {
				accepted = route.request().postDataJSON()
				await route.fulfill({ json: { changeSet: detailOf() } })
			})
			await go(page, detailPath())
			await page.locator('[data-conflict="workspace.json"] [data-conflict-show]').click()
			await page.locator('[data-conflict="notes.txt"] [data-conflict-show]').click()
			await page.locator('[data-conflict="notes.txt"] [data-conflict-versions]').waitFor({ timeout: 10_000 })
			releaseFirst()
			await page.waitForResponse(response => response.url().endsWith('/conflicts'))
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
			expect(await page.locator('[data-conflict-versions]').count()).toBe(1)
			expect(await page.locator('[data-conflict-versions]').innerText()).toContain('theirs notes.txt')
			expect(await page.locator('[data-conflict-panel]').innerText()).not.toContain('STALE')
			await page.locator('[data-conflict="workspace.json"] [data-conflict-accept]').click()
			await dialog(page).getByText('This counts as a write').waitFor()
			expect(accepted).toBeUndefined()
			await page.locator('[data-confirm-submit]').click()
			await expect.poll(() => accepted, { timeout: 4_000 }).toEqual({ path: 'workspace.json' })
		}
		finally { await close(context, page) }
	}, 90_000)

	it('hints at other change sets changing the same files, and lists the resources a merge change set needs approved', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const other = '01970000-0000-7000-8000-000000000002'
			await fakeChangeSet(page, () => detailOf({
				kind: 'merge-change-set',
				source: { branch: 'develop', commit: 'f'.repeat(40) },
				overlaps: [{ changeSetId: other, title: 'Another tweak', paths: ['workspace.json'] }],
				reviewPaths: [{ path: 'workspace.json', category: 'config' }, { path: 'stray.txt', category: null }],
				externalCommits: [{ commit: '1'.repeat(40), paths: ['workspace.json'] }],
			}))
			await go(page, detailPath())
			await page.locator('[data-change-set-overlaps]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-change-set-overlaps] a').getAttribute('href')).toBe(`/projects/${server.project.slug}/change-sets/${other}`)
			expect(await page.locator('[data-change-set-review-paths]').innerText()).toContain('stray.txt')
			await expect.poll(() => page.locator('[data-review-path-unclassified]').count(), { timeout: 10_000 }).toBe(1)
			// 合併變更集不能改目標（D182），清單有它自己的項目（22 §3）。
			await openMore(page)
			expect(await page.locator('[data-change-set-retarget]').count()).toBe(0)
			await page.locator('[data-checklist-item="merge.source_merged"]').waitFor()
		}
		finally { await close(context, page) }
	}, 90_000)

	it('shows a title as text, never as markup', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const title = '<img src=x onerror="window.__xss=1"> ‮evil'
			await fakeChangeSet(page, () => detailOf({ title }))
			await go(page, detailPath())
			await page.locator('[data-change-set-heading]').waitFor({ timeout: 15_000 })
			expect((await page.locator('[data-change-set-heading]').innerText()).trim()).toBe(title.trim())
			expect(await page.locator('[data-change-set-heading] img').count()).toBe(0)
			expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined()
		}
		finally { await close(context, page) }
	}, 90_000)
})

describe('change set dialogs (Rule 01a116f0-9461-77fe-8ce2-ee89ba0d4ef0)', () => {
	it('keep their targets at least 24 by 24 on desktop and 44 by 44 on touch', async () => {
		const findings: string[] = []
		for (const touch of [false, true]) {
			for (const open of ['[data-change-set-merge]', '[data-change-set-retarget]']) {
				const { context, page } = await signedIn(server.account, touch)
				try {
					await fakeChangeSet(page, () => detailOf())
					await go(page, detailPath())
					if (open === '[data-change-set-retarget]') await openMore(page)
					await page.locator(open).click()
					await dialog(page).waitFor()
					// 對話框開啟的動畫（縮放）結束之後再量。
					await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'))
					await painted(page)
					const minimum = touch ? 44 : 24
					findings.push(...(await page.evaluate((min) => {
						const found: string[] = []
						for (const element of Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"] :is(button, a[href], input:not([type="hidden"]), textarea, [role="checkbox"], [role="radio"])'))) {
							const rect = element.getBoundingClientRect()
							if (rect.width <= 1 || rect.height <= 1 || (element as HTMLInputElement).disabled) continue
							if (rect.width < min - 0.01 || rect.height < min - 0.01) found.push(`${Math.round(rect.width)}x${Math.round(rect.height)} ${element.tagName} ${(element.textContent || element.getAttribute('aria-label') || '').trim().slice(0, 30)}`)
						}
						return found
					}, minimum)).map(item => `${touch ? 'touch' : 'desktop'} ${open}: ${item}`))
				}
				finally { await close(context, page) }
			}
		}
		expect(findings).toEqual([])
	}, 180_000)
})


describe('the checklist follows the version the server checked (22 §3, option A)', () => {
	it('drops a refused merge\'s results once the change set changes, in both directions', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			let state = detailOf()
			await fakeChangeSet(page, () => state)
			await page.route(`**/change-sets/${FAKE_ID}/merge`, route => route.fulfill({ status: 409, json: { status: 'refused', code: 'merge.restrictions', message: 'Not yet.', diagnostics: [{ code: 'merge.direction', path: '/', message: 'Direction.' }, { code: 'merge.conflicts', path: '/', message: 'Conflicts.' }] } }))
			await page.route(`**/change-sets/${FAKE_ID}/sync`, async (route) => {
				// 同步之後是新的版本（目標分支移動了，衝突也解決了）。
				state = detailOf({ headCommit: '9'.repeat(40), writeSequence: 4 })
				await route.fulfill({ json: { changeSet: state } })
			})
			await go(page, detailPath())
			const item = (key: string) => page.locator(`[data-checklist-item="${key}"]`)
			await item('merge.direction').waitFor({ timeout: 15_000 })
			await page.locator('[data-change-set-merge]').click()
			await page.locator('[data-confirm-submit]').click()
			await page.locator('[data-checklist-item="merge.direction"][data-checklist-status="blocked"]').waitFor({ timeout: 10_000 })
			expect(await item('merge.empty').getAttribute('data-checklist-status')).toBe('ok')
			// 頁面知道的項目照頁面重新讀到的資料：伺服器回報的衝突在重新讀到的變更集裡已經不在（例如 409 之後才解決），照頁面。
			expect(await item('merge.conflicts').getAttribute('data-checklist-status')).toBe('ok')
			// 只有伺服器能判斷的項目沒通過，不停用 merge（再按一次時伺服器重新檢查）。
			expect(await page.locator('[data-change-set-merge]').isEnabled()).toBe(true)
			await openMore(page)
			await page.locator('[data-change-set-sync]').click()
			// 新的版本：上一次的結果不再適用。被擋的回到「merge 時檢查」，通過的也不再說通過。
			await page.locator('[data-checklist-item="merge.direction"][data-checklist-status="at_merge"]').waitFor({ timeout: 10_000 })
			expect(await item('merge.empty').getAttribute('data-checklist-status')).toBe('at_merge')
		}
		finally { await close(context, page) }
	}, 90_000)
})

describe('content loss (D208, 23 §5.1)', () => {
	it('only informs on an ordinary change set, and blocks a merge change set whose content went back to the target', async () => {
		for (const [overrides, banner, blocked] of [
			[{ contentLostAt: NOW, contentResetAt: NOW }, 'reset', false],
			[{ kind: 'merge-change-set', source: { branch: 'develop', commit: 'f'.repeat(40) }, contentLostAt: NOW, contentResetAt: NOW }, 'reset', true],
			[{ kind: 'merge-change-set', source: { branch: 'develop', commit: 'f'.repeat(40) }, contentLostAt: NOW, contentResetAt: null }, 'partial', false],
		] as const) {
			const { context, page } = await signedIn(server.account)
			try {
				await fakeChangeSet(page, () => detailOf(overrides))
				await go(page, detailPath())
				await page.locator(`[data-change-set-content-lost="${banner}"]`).waitFor({ timeout: 15_000 })
				expect(await page.locator('[data-change-set-merge]').isDisabled(), JSON.stringify(overrides)).toBe(blocked)
				const contentItem = page.locator('[data-checklist-item="merge.content_lost"]')
				if (overrides.kind === 'merge-change-set') expect(await contentItem.getAttribute('data-checklist-status')).toBe(blocked ? 'blocked' : 'ok')
				else expect(await contentItem.count()).toBe(0)
			}
			finally { await close(context, page) }
		}
	}, 120_000)
})

describe('change set actions (23 §3, D182, D212)', () => {
	/** 記下送到某個路徑的請求，回答固定的變更集。 */
	async function capture(page: Page, suffix: string, method: string, reply: () => unknown = () => ({ changeSet: detailOf() })): Promise<unknown[]> {
		const bodies: unknown[] = []
		await page.route(`**/change-sets/${FAKE_ID}${suffix}`, async (route) => {
			if (route.request().method() !== method) return route.fallback()
			bodies.push(route.request().postDataJSON() ?? null)
			await route.fulfill({ json: reply() })
		})
		return bodies
	}

	it('syncs, renames, retargets, abandons and backs up again with the bodies the server expects', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await fakeChangeSet(page, () => detailOf({ backup: { backedUpAt: NOW, divergedAt: NOW, divergedCommit: '7'.repeat(40) } }))
			const synced = await capture(page, '/sync', 'POST')
			const renamed = await capture(page, '', 'PATCH')
			const retargeted = await capture(page, '/retarget', 'POST')
			const abandoned = await capture(page, '/abandon', 'POST')
			const backedUp = await capture(page, '/backup/overwrite', 'POST')
			await go(page, detailPath())
			await openMore(page)
			await page.locator('[data-change-set-sync]').click()
			await expect.poll(() => synced.length, { timeout: 4_000 }).toBe(1)
			await openMore(page)
			await page.locator('[data-change-set-rename]').click()
			await page.locator('[data-change-set-rename-input]').fill('Renamed title')
			await page.getByRole('button', { name: 'Save' }).click()
			await expect.poll(() => renamed, { timeout: 4_000 }).toEqual([{ title: 'Renamed title' }])
			await openMore(page)
			await page.locator('[data-change-set-retarget]').click()
			await dialog(page).getByText('Every approval given so far stops counting').waitFor()
			await page.locator('[data-change-set-retarget-input]').fill('develop')
			await page.locator('[data-change-set-retarget-submit]').click()
			await expect.poll(() => retargeted, { timeout: 4_000 }).toEqual([{ targetBranch: 'develop' }])
			await dialog(page).waitFor({ state: 'hidden' })
			await page.locator('[data-change-set-diverged]').getByRole('button', { name: 'Back up again' }).click()
			await page.locator('[data-confirm-submit]').click()
			await expect.poll(() => backedUp.length, { timeout: 4_000 }).toBe(1)
			await dialog(page).waitFor({ state: 'hidden' })
			await openMore(page)
			await page.locator('[data-change-set-abandon]').click()
			expect(abandoned).toEqual([])
			await page.locator('[data-confirm-submit]').click()
			await expect.poll(() => abandoned.length, { timeout: 4_000 }).toBe(1)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('offers mark ready only to the change set\'s authors', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await fakeChangeSet(page, () => detailOf({ draft: true, createdBy: { accountId: 'someone-else', displayName: 'Mei', via: '' }, authors: [{ accountId: 'someone-else', displayName: 'Mei', via: '', categories: ['config'] }] }))
			await go(page, detailPath())
			await page.locator('[data-change-set-actions]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-change-set-ready]').count()).toBe(0)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('lets me withdraw my approval without the approve permission (D212)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			// 改到 ui：Owner 沒有 ui 的核准權限，但有一份自己給過的核准，規則因此滿足；撤回之後重新讀到的核准不滿足。
			let approved = true
			await fakeChangeSet(page, () => detailOf({ changedPaths: ['ui/screen.json'] }), () => ({ ...evaluation(approved), changedCategories: ['ui'], categories: [], approvals: approved ? [{ id: 'mine', accountId: server.account.id, displayName: 'Owner', via: '', writeSequence: 3, targetGeneration: 0, approvedAt: NOW, current: true, roles: [] }] : [] }))
			const withdrawn = await capture(page, '/approvals', 'DELETE', () => {
				approved = false
				return { evaluation: evaluation(false) }
			})
			await go(page, detailPath())
			await page.locator('[data-approval-blocked]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-approval-form]').count()).toBe(0)
			await page.locator('[data-change-set-state="approvals-met"]').waitFor({ timeout: 15_000 })
			await page.locator('[data-withdraw]').click()
			await expect.poll(() => withdrawn.length, { timeout: 4_000 }).toBe(1)
			// 同一頁不重新載入：頁首回到待核准。
			await page.locator('[data-change-set-state="ready"]').waitFor({ timeout: 10_000 })
			expect(await page.locator('[data-change-set-state="approvals-met"]').count()).toBe(0)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('approves the version shown, and reloads instead when the page is behind (D182)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			let detail = detailOf()
			await fakeChangeSet(page, () => detail, () => evaluation(false))
			let detailReads = 0
			page.on('request', (request) => { if (request.method() === 'GET' && new URL(request.url()).pathname.endsWith(`/change-sets/${FAKE_ID}`)) detailReads++ })
			const approvals: unknown[] = []
			await page.route(`**/change-sets/${FAKE_ID}/approvals`, async (route) => {
				if (route.request().method() !== 'POST') return route.fallback()
				approvals.push(route.request().postDataJSON())
				// 審閱的時候又寫入了：伺服器拒絕。
				await route.fulfill({ status: 409, json: { status: 'refused', code: 'approval.stale', message: 'Stale.' } })
			})
			await go(page, detailPath())
			await page.locator('[data-approve]').waitFor({ timeout: 15_000 })
			const before = detailReads
			await page.locator('[data-approve]').click()
			await expect.poll(() => approvals.length, { timeout: 4_000 }).toBe(1)
			expect(approvals[0]).toMatchObject({ writeSequence: 3, targetGeneration: 0, headCommit: detail.headCommit })
			// 被拒絕之後重新讀。
			await expect.poll(() => detailReads, { timeout: 4_000 }).toBeGreaterThan(before)
			// 詳細資料已經是新的版本、核准區還是舊的（寫入 3）：不送出，重新讀並提醒。
			detail = detailOf({ writeSequence: 4 })
			await go(page, detailPath())
			await page.locator('[data-change-set-sequence]').getByText('write 4').waitFor({ timeout: 15_000 })
			await page.locator('[data-approve]').click()
			await page.locator('[data-slot="title"]:not([aria-hidden="true"] *)').filter({ hasText: 'changed while you were looking' }).waitFor({ timeout: 5_000 })
			expect(approvals.length).toBe(1)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('shows where the rules come from when the target\'s settings cannot be used (D225)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await fakeChangeSet(page, () => detailOf(), () => ({ ...evaluation(true), rules: { source: 'workspace', selfApproval: 'allow', distinctApprovers: false, lastValid: { commit: '5'.repeat(40), recordedAt: NOW } } }))
			await go(page, detailPath())
			await page.locator('[data-approval-panel]').getByText('the rules come from the last valid settings').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-approval-panel]').innerText()).toContain('5'.repeat(12))
		}
		finally { await close(context, page) }
	}, 90_000)

	it('says the roles could not be loaded instead of offering an empty approval form, and retries', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await fakeChangeSet(page, () => detailOf())
			await page.route(`**/api/projects/${server.project.slug}/roles`, route => route.fulfill({ status: 500, json: { status: 'failed', code: 'request.internal_error', message: 'boom' } }))
			await go(page, detailPath())
			await page.locator('[data-approval-roles-error]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-approval-form]').count()).toBe(0)
			await page.unroute(`**/api/projects/${server.project.slug}/roles`)
			await page.locator('[data-approval-roles-error]').getByRole('button', { name: 'Retry' }).click()
			await page.locator('[data-approval-form]').waitFor({ timeout: 10_000 })
		}
		finally { await close(context, page) }
	}, 90_000)

	it('says what changed as counts per kind and a list of named nodes, before the files (D182)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const nodes = [
				{ id: 'feature-1', kind: 'feature', file: 'semantic/feature-1.json', status: 'added', notesChanged: false, sourceChanged: false, reordered: false },
				{ id: 'rule-2', kind: 'rule', file: 'semantic/rule-2.json', parent: 'feature-1', status: 'added', notesChanged: false, sourceChanged: false, reordered: false },
				{ id: 'rule-1', kind: 'rule', file: 'semantic/rule-1.json', parent: 'feature-1', status: 'unchanged', notesChanged: true, sourceChanged: false, reordered: false },
				{ id: 'scenario-1', kind: 'scenario', file: 'semantic/scenario-1.json', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false },
				// 例子列是 Scenario 的一部分，不另外列，算在 Scenario 那一項（D357）。
				{ id: 'row-1', kind: 'exampleRow', file: 'semantic/scenario-1.json', holder: 'scenario-1', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false },
				// 只改了例子列的 Scenario 也要列出。
				{ id: 'row-2', kind: 'exampleRow', file: 'semantic/scenario-2.json', holder: 'scenario-2', status: 'added', notesChanged: false, sourceChanged: false, reordered: false },
				{ id: 'row-3', kind: 'exampleRow', file: 'semantic/scenario-2.json', holder: 'scenario-2', status: 'removed', notesChanged: false, sourceChanged: false, reordered: false },
				{ id: 'noun-gone', kind: 'noun', file: 'semantic/noun-gone.json', status: 'removed', notesChanged: false, sourceChanged: false, reordered: false },
			]
			const outline = [
				{ kind: 'feature', id: 'feature-1', title: 'Approve a change set', rules: [{ id: 'rule-1', statement: 'Approvals need the latest write' }, { id: 'rule-2', statement: 'Authors cannot approve alone' }] },
				{ kind: 'scenario', id: 'scenario-1', title: 'Approve after a new write' },
				{ kind: 'scenario', id: 'scenario-2', title: 'Approve with two reviewers' },
			]
			await fakeChangeSet(page, () => detailOf({ changedPaths: ['workspace.json', ...nodes.map(node => node.file)] }), () => evaluation(), { nodes, outline })
			await go(page, detailPath())
			const summary = page.locator('[data-change-summary]')
			await summary.locator('[data-change-summary-total]').waitFor({ timeout: 15_000 })
			expect(await summary.locator('[data-change-summary-status="added"]').innerText()).toBe('Added: Feature 1, Rule 1')
			expect(await summary.locator('[data-change-summary-status="modified"]').innerText()).toBe('Modified: Scenario 2')
			expect(await summary.locator('[data-change-summary-status="minor"]').innerText()).toBe('Minor change: Rule 1')
			expect(await summary.locator('[data-change-summary-status="removed"]').innerText()).toBe('Removed: Noun 1')
			expect(await summary.locator('[data-change-summary-total]').innerText()).toBe('6 spec nodes in all.')
			// 依讀規格的順序分組；組內照大綱（Feature 的 Rule 照 rank）。
			expect(await page.locator('[data-change-group]').evaluateAll(groups => groups.map(group => group.getAttribute('data-change-group')))).toEqual(['feature', 'rule', 'scenario', 'noun'])
			expect(await page.locator('[data-change-group="rule"] [data-change-node]').evaluateAll(items => items.map(item => item.getAttribute('data-change-node')))).toEqual(['rule-1', 'rule-2'])
			expect(await page.locator('[data-change-node="row-1"]').count()).toBe(0)
			expect(await page.locator('[data-change-group="scenario"] [data-change-node]').evaluateAll(items => items.map(item => item.getAttribute('data-change-node')))).toEqual(['scenario-1', 'scenario-2'])
			expect(await page.locator('[data-change-node="scenario-1"] [data-change-rows]').innerText()).toBe('example rows: Modified 1')
			expect(await page.locator('[data-change-node="scenario-2"]').getAttribute('data-change-status')).toBe('modified')
			expect(await page.locator('[data-change-node="scenario-2"] [data-change-rows]').innerText()).toBe('example rows: Added 1, Removed 1')
			// 名稱連到規格的節點，帶著這個變更集；只改了 notes 的寫出來。
			const rule = page.locator('[data-change-node="rule-1"]')
			await expect.poll(async () => rule.getByRole('link').innerText(), { timeout: 10_000 }).toBe('Approvals need the latest write')
			const href = new URL(await rule.getByRole('link').getAttribute('href') ?? '', server.origin)
			expect(href.pathname).toBe(`/projects/${server.project.slug}/spec`)
			expect(href.searchParams.get('node')).toBe('rule-1')
			expect(href.searchParams.get('changeSetId')).toBe(FAKE_ID)
			expect(await rule.locator('[data-change-details]').innerText()).toBe('only notes changed')
			// 已經移除的節點大綱裡沒有：顯示 ID，不連結。
			expect(await page.locator('[data-change-node="noun-gone"] code').innerText()).toBe('noun-gone')
			expect(await page.locator('[data-change-node="noun-gone"]').getByRole('link').count()).toBe(0)
			// 規格節點的檔案不再列成路徑；完整的檔案清單收在頁面最下面。
			expect(await page.locator('[data-content-other-paths]').count()).toBe(0)
			expect(await page.locator('[data-change-set-file-list]').evaluate(element => (element as HTMLDetailsElement).open)).toBe(false)
			// 內容讀到了，核准可以送出（D182）。
			await page.locator('[data-approval-form]').waitFor({ timeout: 10_000 })
		}
		finally { await close(context, page) }
	}, 90_000)

	it('lists a Feature moved to another chapter like a moved Rule, and the chapter list as an item of its own (owner 2026-12-19)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const nodes = [
				// diff 的 Feature 帶 `parent`（它的章）：和 Rule 的 `parent`（Feature）不同，Feature 那一行不寫「在 …」。
				{ id: 'feature-1', kind: 'feature', file: 'semantic/feature-1.json', parent: 'chapter-b', status: 'unchanged', notesChanged: false, sourceChanged: false, reordered: false, movedFrom: 'chapter-a' },
				{ id: 'feature-2', kind: 'feature', file: 'semantic/feature-2.json', parent: 'chapter-b', status: 'unchanged', notesChanged: false, sourceChanged: false, reordered: false, movedFrom: null },
				{ id: 'feature-3', kind: 'feature', file: 'semantic/feature-3.json', parent: 'chapter-b', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false },
				// 從這個變更集拿掉的章搬出來：名稱讀 base 的（章的清單那一筆的 removedTitles）。
				{ id: 'feature-4', kind: 'feature', file: 'semantic/feature-4.json', parent: 'chapter-b', status: 'unchanged', notesChanged: false, sourceChanged: false, reordered: false, movedFrom: 'chapter-gone' },
				// 改到兩個 Feature 的 Rule：每條 Rule 標出它的 Feature。
				{ id: 'rule-1', kind: 'rule', file: 'semantic/rule-1.json', parent: 'feature-1', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false },
				{ id: 'rule-2', kind: 'rule', file: 'semantic/rule-2.json', parent: 'feature-3', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false },
				{ id: 'chapters', kind: 'chapters', file: 'semantic/chapters.json', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false, affectsReferrers: false, chapterChanges: { added: ['chapter-b'], removed: ['chapter-gone'], removedTitles: { 'chapter-gone': 'Archived' }, renamed: ['chapter-a'], reordered: true } },
			]
			const outline = [
				{ kind: 'feature', id: 'feature-1', title: 'Approve a change set', chapter: 'chapter-b', rules: [{ id: 'rule-1', statement: 'Approvals need the latest write' }] },
				{ kind: 'feature', id: 'feature-2', title: 'Merge a change set', chapter: 'chapter-b', rules: [] },
				{ kind: 'feature', id: 'feature-3', title: 'Open a change set', chapter: 'chapter-b', rules: [{ id: 'rule-2', statement: 'A title is required' }] },
				{ kind: 'feature', id: 'feature-4', title: 'Back up a change set', chapter: 'chapter-b', rules: [] },
			]
			const chapters = [{ id: 'chapter-a', title: 'Reviewing' }, { id: 'chapter-b', title: 'Merging' }]
			await fakeChangeSet(page, () => detailOf({ changedPaths: nodes.map(node => node.file) }), () => evaluation(), { nodes, outline, chapters })
			await go(page, detailPath())
			const moved = page.locator('[data-change-node="feature-1"]')
			await expect.poll(async () => moved.locator('[data-change-moved-from]').innerText(), { timeout: 15_000 }).toBe('was in “Reviewing”')
			expect(await moved.locator('[data-change-details]').innerText()).toBe('only its chapter changed')
			expect(await page.locator('[data-change-node="feature-2"] [data-change-moved-from]').innerText()).toBe('was ungrouped')
			expect(await page.locator('[data-change-node="feature-4"] [data-change-moved-from]').innerText()).toBe('was in “Archived”')
			expect(await page.locator('[data-change-node="chapters"] [data-change-chapters]').innerText()).toBe('1 chapter added, 1 chapter removed, 1 chapter renamed, chapter order changed')
			// Rule 分屬兩個 Feature：Rule 標出 Feature；Feature 的那一行不把章的 ID 當成 Feature 寫出來。
			await expect.poll(async () => page.locator('[data-change-node="rule-1"]').innerText()).toContain('in Approve a change set')
			expect(await page.locator('[data-change-node="rule-2"]').innerText()).toContain('in Open a change set')
			for (const id of ['feature-1', 'feature-2', 'feature-3', 'feature-4']) expect(await page.locator(`[data-change-node="${id}"]`).innerText()).not.toMatch(/chapter-b|\bin Merging/)
			// 章的清單不是語意節點，不算進總數。
			expect(await page.locator('[data-change-summary-total]').innerText()).toBe('6 spec nodes in all.')
			// 章的清單不是規格節點：沒有連結，也沒有「看差異」。
			expect(await page.locator('[data-change-node="chapters"]').getByRole('link').count()).toBe(0)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('keeps approval open when the node names cannot be read, and shows IDs', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const nodes = [{ id: 'rule-1', kind: 'rule', file: 'semantic/rule-1.json', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false }]
			await fakeChangeSet(page, () => detailOf(), () => evaluation(), { nodes })
			await page.route(url => url.pathname.endsWith('/semantic') && url.searchParams.get('changeSetId') === FAKE_ID, route => route.fulfill({ status: 500, json: { status: 'failed', code: 'request.internal_error', message: 'boom' } }))
			await go(page, detailPath())
			await page.locator('[data-change-summary-names-error]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-change-node="rule-1"] code').innerText()).toBe('rule-1')
			await page.locator('[data-approval-form]').waitFor({ timeout: 10_000 })
		}
		finally { await close(context, page) }
	}, 90_000)

	it('shows what changed in a node in place, base against head, with unchanged lines folded', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const nodes = [
				{ id: 'rule-1', kind: 'rule', file: 'semantic/rule-1.json', parent: 'feature-1', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false },
				{ id: 'rule-2', kind: 'rule', file: 'semantic/rule-2.json', parent: 'feature-1', status: 'added', notesChanged: false, sourceChanged: false, reordered: false },
			]
			const outline = [{ kind: 'feature', id: 'feature-1', title: 'Approve a change set', rules: [{ id: 'rule-1', statement: 'Approvals need the latest write' }, { id: 'rule-2', statement: 'Authors cannot approve alone' }] }]
			await fakeChangeSet(page, () => detailOf(), () => evaluation(), { nodes, outline })
			const data = (statement: string) => ({ parent: 'feature-1', a: 1, b: 2, c: 3, d: 4, e: 5, statement: [{ text: statement }] })
			await page.route(url => url.pathname.endsWith(`/change-sets/${FAKE_ID}/semantic/nodes/rule-1`), route => route.fulfill({ json: { node: { kind: 'rule', id: 'rule-1', deleted: false, data: data(new URL(route.request().url()).searchParams.get('at') === 'base' ? 'Old wording' : 'Approvals need the latest write') } } }))
			// 這個變更集加的：base 沒有，不去讀，整段都是加的。
			const addedReads: string[] = []
			await page.route(url => url.pathname.endsWith(`/change-sets/${FAKE_ID}/semantic/nodes/rule-2`), (route) => {
				addedReads.push(new URL(route.request().url()).search)
				return route.fulfill({ json: { node: { kind: 'rule', id: 'rule-2', deleted: false, data: data('Authors cannot approve alone') } } })
			})
			await go(page, detailPath())
			const rule = page.locator('[data-change-node="rule-1"]')
			const toggle = rule.locator('[data-change-diff-toggle]')
			await toggle.waitFor({ timeout: 15_000 })
			expect(await toggle.getAttribute('aria-expanded')).toBe('false')
			await toggle.click()
			const diff = rule.locator('[data-change-diff]')
			await diff.locator('[data-diff-line="added"]').first().waitFor({ timeout: 10_000 })
			expect(await toggle.getAttribute('aria-expanded')).toBe('true')
			expect((await diff.locator('[data-diff-line="removed"]').allInnerTexts()).map(text => text.replace(/\s+/gu, ' ').trim())).toEqual(['- "text": "Old wording"'])
			expect((await diff.locator('[data-diff-line="added"]').allInnerTexts()).map(text => text.replace(/\s+/gu, ' ').trim())).toEqual(['+ "text": "Approvals need the latest write"'])
			// a 到 e 等沒變的行收成一行。
			expect(await diff.locator('[data-diff-line="folded"]').first().innerText()).toMatch(/unchanged lines/u)
			// 名稱仍然連到規格的節點；收起來就不見了。
			expect(await rule.getByRole('link').count()).toBe(1)
			await toggle.click()
			expect(await rule.locator('[data-change-diff]').count()).toBe(0)
			const added = page.locator('[data-change-node="rule-2"]')
			await added.locator('[data-change-diff-toggle]').click()
			await added.locator('[data-diff-line="added"]').first().waitFor({ timeout: 10_000 })
			expect(await added.locator('[data-diff-line="removed"]').count()).toBe(0)
			expect(addedReads).toEqual([''])
		}
		finally { await close(context, page) }
	}, 90_000)

	it('shows a row\'s comment pin only when that row is hovered, not every row in its group', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const nodes = [
				{ id: 'rule-1', kind: 'rule', file: 'semantic/rule-1.json', parent: 'feature-1', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false },
				{ id: 'rule-2', kind: 'rule', file: 'semantic/rule-2.json', parent: 'feature-1', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false },
			]
			const outline = [{ kind: 'feature', id: 'feature-1', title: 'Approve a change set', rules: [{ id: 'rule-1', statement: 'Approvals need the latest write' }, { id: 'rule-2', statement: 'Authors cannot approve alone' }] }]
			await fakeChangeSet(page, () => detailOf(), () => evaluation(), { nodes, outline })
			await go(page, detailPath())
			const first = page.locator('[data-change-node="rule-1"]')
			await first.locator('[data-change-node-pin]').waitFor({ state: 'attached', timeout: 15_000 })
			await first.getByRole('link').hover()
			const opacity = (id: string) => page.locator(`[data-change-node="${id}"] [data-change-node-pin]`).evaluate(element => getComputedStyle(element).opacity)
			await expect.poll(() => opacity('rule-1'), { timeout: 5_000 }).toBe('1')
			expect(await opacity('rule-2')).toBe('0')
		}
		finally { await close(context, page) }
	}, 90_000)

	it('puts 「What changed」 beside a node\'s name when the list is wide and under it when the list is narrow', async () => {
		for (const touch of [false, true]) {
			const { context, page } = await signedIn(server.account, touch)
			try {
				const statement = 'Approvals need the latest write before a change set can be merged into the main branch of the project'
				const nodes = [{ id: 'rule-1', kind: 'rule', file: 'semantic/rule-1.json', parent: 'feature-1', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false }]
				const outline = [{ kind: 'feature', id: 'feature-1', title: 'Approve a change set', rules: [{ id: 'rule-1', statement }] }]
				await fakeChangeSet(page, () => detailOf(), () => evaluation(), { nodes, outline })
				await go(page, detailPath())
				const rule = page.locator('[data-change-node="rule-1"]')
				const toggle = rule.locator('[data-change-diff-toggle]')
				await toggle.waitFor({ timeout: 15_000 })
				const name = (await rule.getByRole('link').boundingBox())!
				const button = (await toggle.boundingBox())!
				if (touch) {
					// 手機：排到名稱底下，名稱不被擠窄。
					expect(button.y).toBeGreaterThanOrEqual(name.y + name.height - 1)
				}
				else {
					// 寬的畫面：名稱右邊自成一欄，長名稱不會把它擠到下一行。
					expect(button.x).toBeGreaterThanOrEqual(name.x + name.width - 1)
					expect(button.y).toBeLessThan(name.y + name.height)
					// 1024 寬切成兩欄，清單比手機還窄：看清單的寬度，排到名稱底下。
					await page.setViewportSize({ width: 1024, height: 768 })
					await expect.poll(async () => {
						const narrowName = (await rule.getByRole('link').boundingBox())!
						return (await toggle.boundingBox())!.y >= narrowName.y + narrowName.height - 1
					}, { timeout: 5_000 }).toBe(true)
				}
			}
			finally { await close(context, page) }
		}
	}, 90_000)

	it('writes an approval condition as how many more approvals it needs, then approved of needed', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await fakeChangeSet(page, () => detailOf(), () => evaluation(false))
			await go(page, detailPath())
			const panel = page.locator('[data-approval-panel]')
			await panel.getByText('Needs 1 more approval from someone with the approve permission (0 of 1 approved)').waitFor({ timeout: 15_000 })
		}
		finally { await close(context, page) }
	}, 90_000)

	it('shows the Workspace settings the approval is about, target compared with the change set (D182)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await fakeChangeSet(page, () => detailOf())
			await go(page, detailPath())
			await page.locator('[data-content-diff]').waitFor({ timeout: 15_000 })
			await expect.poll(async () => (await page.locator('[data-diff-line="removed"]').allInnerTexts()).map(text => text.replace(/\s+/gu, ' ').trim()), { timeout: 10_000 }).toEqual(['- "config": 1'])
			await expect.poll(async () => (await page.locator('[data-diff-line="added"]').allInnerTexts()).map(text => text.replace(/\s+/gu, ' ').trim()), { timeout: 10_000 }).toEqual(['+ "config": 2'])
			expect(await page.locator('[data-change-set-content]').innerText()).toContain('write 3')
		}
		finally { await close(context, page) }
	}, 90_000)

	it('shows the first two layers in reading mode, the third on demand and the fourth only in author mode (D449 (2))', async () => {
		const { context, page } = await signedIn(server.account)
		// 這個測試看閱讀模式：在 signedIn 設定作者模式之後跑，覆蓋回閱讀模式。
		await context.addInitScript(() => { localStorage.setItem('specdesk.workbench.specMode', 'reading') })
		try {
			await fakeChangeSet(page, () => detailOf())
			await go(page, detailPath())
			const header = page.locator('[data-change-set-header]')
			await header.locator('[data-spec-mode="reading"][aria-pressed="true"]').waitFor({ timeout: 15_000 })
			// 標題列：目標分支在；建立者是第 3 層，寫入序號是第 4 層。
			expect(await header.locator('[data-change-set-created-by]').count()).toBe(0)
			expect(await header.locator('[data-change-set-sequence]').count()).toBe(0)
			// 改了什麼：Workspace 設定改了只留一行，比較收起來；寫入序號不提。
			const content = page.locator('[data-change-set-content]')
			await content.locator('[data-content-settings-changed]').waitFor({ timeout: 15_000 })
			expect(await content.locator('[data-content-settings]').count()).toBe(0)
			expect(await content.innerText()).not.toContain('write 3')
			// 檔案和作者整段是第 3 層。
			expect(await page.locator('[data-change-set-files] [data-reading-more]').count()).toBe(1)
			// 合併前的清單只列擋住的和還在讀的。
			const statuses = await page.locator('[data-checklist-item]').evaluateAll(items => items.map(item => item.getAttribute('data-checklist-status')))
			expect(statuses.every(status => status === 'blocked' || status === 'unknown')).toBe(true)

			// 展開標題列：建立者出現，寫入序號還是不顯示。
			const more = header.locator('[data-reading-more]')
			expect(await more.getAttribute('aria-expanded')).toBe('false')
			await more.click()
			await header.locator('[data-change-set-created-by]').waitFor()
			expect(await more.getAttribute('aria-expanded')).toBe('true')
			expect(await header.locator('[data-change-set-sequence]').count()).toBe(0)
			// 展開「改了什麼」：看得到設定的比較。
			await content.locator('[data-reading-more]').click()
			await content.locator('[data-content-diff]').waitFor()

			// 切到作者模式：全部顯示，沒有展開的按鈕；選擇記在瀏覽器。
			await header.locator('[data-spec-mode="author"]').click()
			await header.locator('[data-change-set-sequence]').waitFor()
			expect(await page.locator('[data-reading-more]').count()).toBe(0)
			expect(await content.innerText()).toContain('write 3')
			expect(await page.evaluate(() => localStorage.getItem('specdesk.workbench.specMode'))).toBe('author')
		}
		finally { await close(context, page) }
	}, 90_000)
	it('heads each section with the reader’s question, keeps the long help behind “What is this?”, and links a blocked item to the section that fixes it (D449 (4))', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await fakeChangeSet(page, () => detailOf({ draft: true }))
			await go(page, detailPath())
			const impact = page.locator('[data-impact-panel]')
			await impact.locator('#impact-heading').waitFor({ timeout: 15_000 })
			expect((await impact.locator('#impact-heading').innerText()).trim()).toBe('Who does this affect?')
			// 長說明收起來，按「這是什麼？」才看得到。
			const help = impact.locator('[data-section-help]')
			expect(await help.locator('[data-section-help-text]').isVisible()).toBe(false)
			await help.locator('summary').click()
			await help.locator('[data-section-help-text]').waitFor()
			expect((await page.locator('#checklist-heading').innerText()).trim()).toBe('What is left before merging?')
			expect((await page.locator('#files-heading').innerText()).trim()).toBe('Files and authors')

			// 草稿擋住 merge：清單寫成要做的事，按了捲到狀態、焦點在它的標題。
			const draft = page.locator('[data-checklist-item="merge.draft"] [data-checklist-go]')
			await draft.waitFor({ timeout: 15_000 })
			expect((await draft.innerText()).trim()).toBe('Ask the author to mark it ready for approval')
			await draft.click()
			await expect.poll(() => page.evaluate(() => document.activeElement?.id), { timeout: 5_000 }).toBe('status-heading')
		}
		finally { await close(context, page) }
	}, 90_000)
})

describe('the change set list and initialization (23 §3, D56)', () => {
	it('filters by state and opens a new change set', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const states: string[] = []
			await page.route(`**/api/projects/${server.project.slug}/change-sets?*`, async (route) => {
				const state = new URL(route.request().url()).searchParams.get('state') ?? ''
				states.push(state)
				await route.fulfill({ json: { changeSets: state === 'merged' ? [detailOf({ state: 'merged', title: 'Merged one', mergedCommit: '8'.repeat(40) })] : [] } })
			})
			let opened: unknown
			await page.route(`**/api/projects/${server.project.slug}/change-sets`, async (route) => {
				if (route.request().method() !== 'POST') return route.fallback()
				opened = route.request().postDataJSON()
				await route.fulfill({ status: 201, json: { changeSet: detailOf() } })
			})
			await fakeChangeSet(page, () => detailOf())
			await go(page, `/projects/${server.project.slug}/change-sets`)
			await page.locator('[data-change-sets-empty]').waitFor({ timeout: 15_000 })
			await page.locator('[data-change-set-filter] [data-choice="merged"]').click()
			await page.locator('[data-change-sets-list]').getByText('Merged one').waitFor({ timeout: 10_000 })
			expect(states).toEqual(['open', 'merged'])
			await page.locator('[data-change-set-open]').click()
			await page.locator('[data-change-set-title]').fill('Loosen approvals')
			await page.locator('[data-change-set-open-submit]').click()
			await page.waitForURL(url => url.pathname === detailPath(), { timeout: 10_000 })
			expect(opened).toEqual({ title: 'Loosen approvals' })
		}
		finally { await close(context, page) }
	}, 90_000)

	it('still opens the initialization change set when writing the Workspace fails, and says what to do', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			// 讓伺服器專案看起來還沒初始化。
			await page.route(`**/api/projects/${server.project.slug}`, async (route) => {
				if (route.request().method() !== 'GET') return route.fallback()
				const response = await route.fetch()
				const body = await response.json() as { project: Record<string, unknown> }
				await route.fulfill({ response, json: { ...body, project: { ...body.project, phase: 'uninitialized', states: ['uninitialized'] } } })
			})
			await page.route(`**/api/projects/${server.project.slug}/change-sets?*`, route => route.fulfill({ json: { changeSets: [] } }))
			await page.route(`**/api/projects/${server.project.slug}/change-sets`, route => route.request().method() === 'POST' ? route.fulfill({ status: 201, json: { changeSet: detailOf() } }) : route.fallback())
			await fakeChangeSet(page, () => detailOf())
			await page.route(`**/change-sets/${FAKE_ID}/workspace`, route => route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { status: 'failed', code: 'request.internal_error', message: 'boom' } }) : route.fallback())
			await go(page, `/projects/${server.project.slug}`)
			await page.locator('[data-project-initialize-submit]').click()
			await page.waitForURL(url => url.pathname === detailPath(), { timeout: 10_000 })
			await page.locator('[data-slot="title"]:not([aria-hidden="true"] *)').filter({ hasText: 'could not be written' }).waitFor({ timeout: 10_000 })
		}
		finally { await close(context, page) }
	}, 90_000)
})

describe('the change set detail page targets (Rule 01a116f0-9461-77fe-8ce2-ee89ba0d4ef0)', () => {
	it('keeps every target on the page at least 24 by 24 on desktop and 44 by 44 on touch', async () => {
		const findings: string[] = []
		for (const touch of [false, true]) {
			const { context, page } = await signedIn(server.account, touch)
			try {
				// 改了一個 Rule：那一行有留言 pin（D449 (3)），也要夠大。
				const nodes = [{ id: 'rule-1', kind: 'rule', file: 'semantic/rule-1.json', status: 'modified', notesChanged: false, sourceChanged: false, reordered: false }]
				const outline = [{ kind: 'feature', id: 'feature-1', title: 'Approve a change set', rules: [{ id: 'rule-1', statement: 'Approvals need the latest write' }] }]
				await fakeChangeSet(page, () => detailOf({ overlaps: [{ changeSetId: '01970000-0000-7000-8000-000000000002', title: 'Another', paths: ['workspace.json'] }], mergeClaimCommit: 'd'.repeat(40), backup: { backedUpAt: NOW, divergedAt: NOW, divergedCommit: null } }), () => evaluation(), { nodes, outline })
				await go(page, detailPath())
				await page.locator('[data-change-set-overlaps]').waitFor({ timeout: 15_000 })
				await page.locator('[data-change-node="rule-1"] [data-change-node-pin]').waitFor({ state: 'attached', timeout: 15_000 })
				await page.locator('[data-content-diff]').waitFor({ timeout: 15_000 })
				const minimum = touch ? 44 : 24
				findings.push(...(await page.evaluate((min) => {
					const found: string[] = []
					for (const element of Array.from(document.querySelectorAll<HTMLElement>('main :is(button, a[href], input:not([type="hidden"]), textarea, [role="checkbox"], [role="radio"])'))) {
						const rect = element.getBoundingClientRect()
						if (rect.width <= 1 || rect.height <= 1 || (element as HTMLInputElement).disabled || element.matches('.sr-only')) continue
						if (rect.width < min - 0.01 || rect.height < min - 0.01) found.push(`${Math.round(rect.width)}x${Math.round(rect.height)} ${element.tagName} ${(element.textContent || element.getAttribute('aria-label') || '').trim().slice(0, 30)}`)
					}
					return found
				}, minimum)).map(item => `${touch ? 'touch' : 'desktop'}: ${item}`))
			}
			finally { await close(context, page) }
		}
		expect(findings).toEqual([])
	}, 120_000)
})

describe('approving waits for the content (D182)', () => {
	it('cannot approve while the content of this version is loading, nor when it failed to load', async () => {
		for (const outcome of ['held', 'failed'] as const) {
			const { context, page } = await signedIn(server.account)
			try {
				await fakeChangeSet(page, () => detailOf())
				let release!: () => void
				const held = new Promise<void>((resolve) => { release = resolve })
				await page.route(`**/change-sets/${FAKE_ID}/workspace?at=base`, async (route) => {
					if (outcome === 'failed') return route.fulfill({ status: 500, json: { status: 'failed', code: 'request.internal_error', message: 'boom' } })
					await held
					await route.fulfill({ json: { workspace: { state: 'valid', commit: 'a'.repeat(40), settings: { schemaVersion: 1 } } } })
				})
				// 內容的請求卡著，網路不會靜下來：只等頁面載入。
				await page.goto(`${server.origin}${detailPath()}`, { waitUntil: 'domcontentloaded' })
				await page.locator('[data-approval-blocked]').waitFor({ timeout: 15_000 })
				expect(await page.locator('[data-approval-form]').count(), outcome).toBe(0)
				expect(await page.locator('[data-approval-blocked]').innerText()).toContain(outcome === 'held' ? 'waits until the content' : 'could not be loaded')
				if (outcome === 'held') {
					release()
					await page.locator('[data-approval-form]').waitFor({ timeout: 10_000 })
				}
			}
			finally { await close(context, page) }
		}
	}, 120_000)

	it('lists the files of a closed change set, and says so when the list cannot be read instead of counting 0 (23 §3, 27 §7)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			let detail: Record<string, unknown> = detailOf({ state: 'merged', mergedCommit: 'c'.repeat(40), closedAt: NOW, changedPaths: ['workspace.json', 'notes.txt'] })
			await fakeChangeSet(page, () => detail)
			await go(page, detailPath())
			const files = page.locator('[data-change-set-files]')
			await files.getByText('2 changed files').waitFor({ timeout: 15_000 })
			expect(await files.locator('[data-change-set-files-unavailable]').count()).toBe(0)
			// 已放棄、head 已經被清掉：讀不到檔案清單，不寫成改到 0 個檔案。
			detail = detailOf({ state: 'abandoned', closedAt: NOW, changedPaths: [], changedPathsAvailable: false })
			await page.reload()
			await files.locator('[data-change-set-files-unavailable]').waitFor({ timeout: 15_000 })
			expect(await files.innerText()).toContain('The list of changed files cannot be read.')
			expect(await files.innerText()).not.toMatch(/0 changed files|No files changed yet/u)
			// 第 3 層（閱讀模式下收起來，作者模式全部顯示）展開之後也一樣。
			if (await files.locator('[data-reading-more][aria-expanded="false"]').count() > 0) await files.locator('[data-reading-more]').click()
			await files.getByText('Written by').waitFor({ timeout: 15_000 })
			expect(await files.innerText()).not.toMatch(/0 changed files|No files changed yet/u)
			// 沒有寫入就放棄：讀得到，真的沒有改到檔案；關閉的變更集不寫「還沒有」。
			detail = detailOf({ state: 'abandoned', closedAt: NOW, changedPaths: [], changedPathsAvailable: true })
			await page.reload()
			await files.getByText('0 changed files').waitFor({ timeout: 15_000 })
			if (await files.locator('[data-reading-more][aria-expanded="false"]').count() > 0) await files.locator('[data-reading-more]').click()
			await files.getByText('No files were changed.').waitFor({ timeout: 15_000 })
			expect(await files.innerText()).not.toContain('No files changed yet')
		}
		finally { await close(context, page) }
	}, 90_000)

	it('compares with the change set\'s base, lists the files it does not show, and makes invisible characters visible', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await fakeChangeSet(page, () => detailOf({ changedPaths: ['workspace.json', 'notes.txt'] }))
			await page.route(`**/change-sets/${FAKE_ID}/workspace?at=base`, route => route.fulfill({ json: { workspace: { state: 'valid', commit: 'a'.repeat(40), settings: { schemaVersion: 1, label: 'safe\u202Eevil' } } } }))
			await go(page, detailPath())
			await page.locator('[data-content-diff]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-invisible-char]').first().innerText()).toBe('<U+202E>')
			// 不是規格節點的檔案只列數量，展開才看到路徑；Workspace 設定上面已經比較過，不再列。
			const other = page.locator('[data-content-other-paths]')
			expect(await other.locator('summary').innerText()).toContain('1 other changed file')
			await other.locator('summary').click()
			expect(await other.innerText()).toContain('notes.txt')
			expect(await other.innerText()).not.toContain('workspace.json')
		}
		finally { await close(context, page) }
	}, 90_000)
})

describe('the initialization entry and list badges (D56, D208)', () => {
	async function uninitialized(page: Page): Promise<void> {
		await page.route(`**/api/projects/${server.project.slug}`, async (route) => {
			if (route.request().method() !== 'GET') return route.fallback()
			const response = await route.fetch()
			const body = await response.json() as { project: Record<string, unknown> }
			await route.fulfill({ response, json: { ...body, project: { ...body.project, phase: 'uninitialized', states: ['uninitialized'] } } })
		})
	}

	it('says when open change sets cannot be read, and keeps offering init when no open change set writes the Workspace', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await uninitialized(page)
			let fail = true
			await page.route(`**/api/projects/${server.project.slug}/change-sets?*`, route => fail ? route.fulfill({ status: 500, json: { status: 'failed', code: 'request.internal_error', message: 'boom' } }) : route.fulfill({ json: { changeSets: [detailOf({ title: 'Unrelated draft', writeSequence: 0 })] } }))
			// 那個開著的變更集還沒寫入過：不是初始化變更集。總覽只看清單，不逐一讀變更集。
			let perChangeSetReads = 0
			page.on('request', (request) => { if (new URL(request.url()).pathname.endsWith(`/change-sets/${FAKE_ID}/workspace`)) perChangeSetReads++ })
			await go(page, `/projects/${server.project.slug}`)
			await page.locator('[data-project-initialize-error]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-project-initialize-submit]').count()).toBe(0)
			fail = false
			await page.locator('[data-project-initialize-error]').getByRole('button', { name: 'Retry' }).click()
			await page.locator('[data-project-initialize-submit]').waitFor({ timeout: 10_000 })
			expect(await page.locator('[data-project-initialize-existing]').count()).toBe(0)
			expect(perChangeSetReads).toBe(0)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('tells lost content from possibly missing content in the list', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await page.route(`**/api/projects/${server.project.slug}/change-sets?*`, route => route.fulfill({ json: { changeSets: [
				detailOf({ id: '01970000-0000-7000-8000-0000000000c1', title: 'Reset one', contentLostAt: NOW, contentResetAt: NOW }),
				detailOf({ id: '01970000-0000-7000-8000-0000000000c2', title: 'Partial one', contentLostAt: NOW, contentResetAt: null }),
			] } }))
			await go(page, `/projects/${server.project.slug}/change-sets`)
			await page.locator('[data-change-sets-list]').waitFor({ timeout: 15_000 })
			await expect.poll(() => page.locator('[data-change-set-link="01970000-0000-7000-8000-0000000000c1"] [data-change-set-state="content-reset"]').count(), { timeout: 10_000 }).toBe(1)
			await expect.poll(() => page.locator('[data-change-set-link="01970000-0000-7000-8000-0000000000c2"] [data-change-set-state="content-lost"]').count(), { timeout: 10_000 }).toBe(1)
		}
		finally { await close(context, page) }
	}, 90_000)
})

describe('abandoned while the merge result is unknown (D219, D245)', () => {
	const PENDING = { commit: 'e'.repeat(40), targetBranch: 'main', since: NOW }
	const UNKNOWN = '01970000-0000-7000-8000-0000000000d1'
	const PLAIN = '01970000-0000-7000-8000-0000000000d2'
	const OPEN = '01970000-0000-7000-8000-0000000000d3'

	it('marks it in the list as possibly becoming merged, apart from a plain abandoned one and an open one with an unknown result', async () => {
		for (const [locale, label] of [['en-US', 'Merge result unknown, may become merged'], ['zh-TW', 'merge 結果不明，之後可能變成已 merge']] as const) {
			const { context, page } = await signedIn(server.account, false, locale)
			try {
				await page.route(`**/api/projects/${server.project.slug}/change-sets?*`, route => route.fulfill({ json: { changeSets: [
					detailOf({ id: UNKNOWN, title: 'Abandoned, unknown', state: 'abandoned', mergePending: PENDING, closedAt: NOW }),
					detailOf({ id: PLAIN, title: 'Abandoned', state: 'abandoned', closedAt: NOW }),
					detailOf({ id: OPEN, title: 'Open, unknown', mergePending: PENDING }),
				] } }))
				await go(page, `/projects/${server.project.slug}/change-sets`)
				await page.locator('[data-change-sets-list]').waitFor({ timeout: 15_000 })
				const states = (id: string) => page.locator(`[data-change-set-link="${id}"] [data-change-set-state]`).evaluateAll(elements => elements.map(element => element.getAttribute('data-change-set-state')))
				await expect.poll(() => states(UNKNOWN), { timeout: 10_000 }).toEqual(['abandoned', 'abandoned-pending'])
				expect(await states(PLAIN), locale).toEqual(['abandoned'])
				expect(await states(OPEN), locale).toEqual(['ready', 'pending'])
				expect(await page.locator(`[data-change-set-link="${UNKNOWN}"] [data-change-set-state="abandoned-pending"]`).innerText(), locale).toBe(label)
			}
			finally { await close(context, page) }
		}
	}, 120_000)

	it('says on the detail page that it may still become merged, and shows the merged or plain abandoned banner once settled', async () => {
		for (const [locale, title] of [['en-US', 'Abandoned; the merge result is unknown (it may still become merged)'], ['zh-TW', '已放棄，merge 結果不明（之後可能變成已 merge）']] as const) {
			const { context, page } = await signedIn(server.account, false, locale)
			try {
				let detail = detailOf({ state: 'abandoned', mergePending: PENDING, closedAt: NOW })
				await fakeChangeSet(page, () => detail)
				await go(page, detailPath())
				const banner = page.locator('[data-change-set-abandoned="pending"]')
				await banner.waitFor({ timeout: 15_000 })
				const text = await banner.innerText()
				expect(text, locale).toContain(title)
				expect(text, locale).toContain(PENDING.commit.slice(0, 12))
				expect(text, locale).toContain('main')
				expect(await page.locator('[data-change-set-state="abandoned-pending"]').count(), locale).toBe(1)
				// 已經關閉：不是開啟中的「結果不明」，沒有動作。
				expect(await page.locator('[data-change-set-pending]').count(), locale).toBe(0)
				expect(await page.locator('[data-change-set-actions]').count(), locale).toBe(0)
				if (locale !== 'en-US') continue
				// 之後的 fetch 確定落地：重新讀到已 merge。
				detail = detailOf({ state: 'merged', mergedCommit: PENDING.commit, closedAt: NOW })
				await page.reload({ waitUntil: 'networkidle' })
				await page.locator('[data-change-set-merged]').waitFor({ timeout: 15_000 })
				expect(await page.locator('[data-change-set-abandoned]').count()).toBe(0)
				// 確定沒有落地：紀錄清掉，只剩一般的已放棄。
				detail = detailOf({ state: 'abandoned', closedAt: NOW })
				await page.reload({ waitUntil: 'networkidle' })
				await page.locator('[data-change-set-abandoned=""]').waitFor({ timeout: 15_000 })
				expect(await page.locator('[data-change-set-abandoned="pending"]').count()).toBe(0)
				expect(await page.locator('[data-change-set-state="abandoned-pending"]').count()).toBe(0)
			}
			finally { await close(context, page) }
		}
	}, 120_000)
})

describe('merge change sets that discard the source\'s changes (D127, D180)', () => {
	it('shows the source compared with the change set, and says when merging drops the source\'s changes', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const settings = { schemaVersion: 1, approvals: { config: 1 } }
			await fakeChangeSet(page, () => detailOf({ kind: 'merge-change-set', source: { branch: 'develop', commit: 'f'.repeat(40) } }))
			// 變更集和 base 一樣（把來源的修改改回目的分支的版本），來源不一樣。
			await page.route(`**/change-sets/${FAKE_ID}/workspace`, route => route.request().method() === 'GET' ? route.fulfill({ json: { workspace: { state: 'valid', revision: 'r', settings } } }) : route.fallback())
			await page.route(`**/change-sets/${FAKE_ID}/workspace?at=base`, route => route.fulfill({ json: { workspace: { state: 'valid', commit: 'a'.repeat(40), settings } } }))
			let sourceReads = 0
			await page.route(`**/change-sets/${FAKE_ID}/workspace?at=source`, async (route) => {
				sourceReads++
				await route.fulfill({ json: { workspace: { state: 'valid', commit: 'f'.repeat(40), settings: { ...settings, approvals: { config: 3 } } } } })
			})
			await go(page, detailPath())
			await page.locator('[data-content-unchanged]').waitFor({ timeout: 15_000 })
			await page.locator('[data-content-source-discarded]').waitFor()
			await expect.poll(async () => (await page.locator('[data-content-source-diff] [data-diff-line="removed"]').allInnerTexts()).map(text => text.replace(/\s+/gu, ' ').trim()), { timeout: 10_000 }).toEqual(['- "config": 3'])
			expect(sourceReads).toBe(1)
		}
		finally { await close(context, page) }
	}, 90_000)
})

describe('the header state label follows the approvals (23 §3 第 1、8 點, D124, D132, D182)', () => {
	// 驗收依據：變更集的狀態是開啟／已 merge／已放棄加上草稿旗標（D132）；標成可以審查之後才能核准，之後寫入、改目標讓核准作廢
	// （D124、D182，核准只對它帶的寫入序號和目標世代算數）；核准規則滿足才能 merge（23 §5 第 1 點）。頁首的標籤在核准規則滿足時寫
	// 出來，用語和右欄「誰要核准」的「符合規則」一致；RFC 的「已核准」指 merge 進長期分支（22 §2、11 §4），所以不用「已核准」。
	const twoCategories = (configMet: boolean, uiMet: boolean) => ({
		...evaluation(configMet && uiMet),
		changedCategories: ['config', 'ui'],
		categories: [
			{ category: 'config', required: true, satisfied: configMet, conditions: [{ kind: 'permission', count: 1, roleId: null, roleName: null, unresolvedRoleId: null, unresolvedReason: null, eligible: [], filled: configMet ? 1 : 0, satisfied: configMet }] },
			{ category: 'ui', required: true, satisfied: uiMet, conditions: [{ kind: 'permission', count: 1, roleId: null, roleName: null, unresolvedRoleId: null, unresolvedReason: null, eligible: [], filled: uiMet ? 1 : 0, satisfied: uiMet }] },
		],
	})

	it('says draft, ready for approval, approval rules met, back to ready after a write, merged and abandoned', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			let detail = detailOf({ draft: true, readyAt: null })
			let approvals: Record<string, unknown> = evaluation(false)
			await fakeChangeSet(page, () => detail, () => approvals)
			const label = page.locator('[data-change-set-state]').first()
			const shows = async (key: string, text: string) => {
				await go(page, detailPath())
				// 開啟中的變更集等核准讀到（右欄有「符合規則／還要核准」）再看標籤，免得在讀到核准之前就斷言「待核准」。
				if (detail.state === 'open') await page.locator('[data-approvals-satisfied]').waitFor({ timeout: 15_000 })
				else await label.waitFor({ timeout: 15_000 })
				await painted(page)
				expect(await label.getAttribute('data-change-set-state'), key).toBe(key)
				expect((await label.innerText()).trim(), key).toBe(text)
			}

			// 草稿：還不能核准，核准規則就算已經滿足（例如沒有分類需要核准）也寫草稿。
			await shows('draft', 'Draft')
			approvals = evaluation(true)
			await shows('draft', 'Draft')

			// 標成可以審查、還沒核准。
			detail = detailOf()
			approvals = evaluation(false)
			await shows('ready', 'Ready for approval')

			// 只核准了一部分（兩個分類只滿足一個）：還沒符合規則。
			approvals = twoCategories(true, false)
			await shows('ready', 'Ready for approval')

			// 核准規則滿足。
			approvals = evaluation(true)
			await shows('approvals-met', 'Approval rules are met')
			approvals = twoCategories(true, true)
			await shows('approvals-met', 'Approval rules are met')

			// 之後又寫入：伺服器刪掉核准（D124），回到待核准。
			detail = detailOf({ writeSequence: 4, headCommit: '9'.repeat(40) })
			approvals = { ...evaluation(false), writeSequence: 4 }
			await shows('ready', 'Ready for approval')
			// 讀到的核准還是舊的寫入序號（或舊的目標世代）時不算（D182）：不說符合規則。
			approvals = { ...evaluation(true), writeSequence: 3 }
			await shows('ready', 'Ready for approval')
			detail = detailOf({ targetGeneration: 1 })
			approvals = { ...evaluation(true), targetGeneration: 0 }
			await shows('ready', 'Ready for approval')

			// 已 merge、已放棄是終點，不看核准。
			detail = detailOf({ state: 'merged', mergedCommit: 'c'.repeat(40), closedAt: NOW })
			approvals = evaluation(true)
			await shows('merged', 'Merged')
			detail = detailOf({ state: 'abandoned', closedAt: NOW })
			await shows('abandoned', 'Abandoned')
		}
		finally { await close(context, page) }
	}, 120_000)

	it('goes back to ready for approval on the same page after a retarget voids the approvals (D182)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			let detail = detailOf()
			let approvals: Record<string, unknown> = evaluation(true)
			await fakeChangeSet(page, () => detail, () => approvals)
			await page.route(`**/change-sets/${FAKE_ID}/retarget`, async (route) => {
				if (route.request().method() !== 'POST') return route.fallback()
				// 改目標讓核准全部作廢（D182）：目標世代加一，伺服器刪掉核准。
				detail = detailOf({ targetBranch: 'develop', targetGeneration: 1 })
				approvals = { ...evaluation(false), targetGeneration: 1 }
				await route.fulfill({ json: { changeSet: detail } })
			})
			await go(page, detailPath())
			await page.locator('[data-change-set-state="approvals-met"]').waitFor({ timeout: 15_000 })
			await openMore(page)
			await page.locator('[data-change-set-retarget]').click()
			await page.locator('[data-change-set-retarget-input]').fill('develop')
			await page.locator('[data-change-set-retarget-submit]').click()
			await page.locator('[data-change-set-state="ready"]').waitFor({ timeout: 10_000 })
			expect(await page.locator('[data-change-set-state="approvals-met"]').count()).toBe(0)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('says ready for approval when the approvals cannot be read again, instead of keeping the last result', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			let failing = false
			await fakeChangeSet(page, () => detailOf(), () => evaluation(true))
			// 後註冊的 route 先處理：讀取失敗時回 500，否則交給上面的固定回應。
			await page.route(`**/change-sets/${FAKE_ID}/approvals`, route => failing && route.request().method() === 'GET' ? route.fulfill({ status: 500, json: { status: 'error', message: 'Boom.' } }) : route.fallback())
			await page.route(`**/change-sets/${FAKE_ID}/sync`, route => route.request().method() === 'POST' ? route.fulfill({ json: { changeSet: detailOf() } }) : route.fallback())
			await go(page, detailPath())
			await page.locator('[data-change-set-state="approvals-met"]').waitFor({ timeout: 15_000 })
			failing = true
			// 同步之後頁面重新讀變更集和核准；核准讀不到。
			await openMore(page)
			await page.locator('[data-change-set-sync]').click()
			await page.locator('[data-change-set-state="ready"]').waitFor({ timeout: 10_000 })
			expect(await page.locator('[data-change-set-state="approvals-met"]').count()).toBe(0)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('writes the approval rules met label in Taiwanese Mandarin', async () => {
		const { context, page } = await signedIn(server.account, false, 'zh-TW')
		try {
			await fakeChangeSet(page, () => detailOf(), () => evaluation(true))
			await go(page, detailPath())
			const label = page.locator('[data-change-set-state="approvals-met"]')
			await label.waitFor({ timeout: 15_000 })
			expect((await label.innerText()).trim()).toBe('符合核准規則')
		}
		finally { await close(context, page) }
	}, 90_000)
})
