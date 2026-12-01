import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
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

async function signedIn(account: Readonly<{ username: string; password: string }>, touch = false): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, account)
	const context = await browser.newContext({ viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 }, colorScheme: 'light', ...(touch ? { hasTouch: true, isMobile: true } : {}) })
	await context.addInitScript(() => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', 'en-US')
	})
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
			// 1. 未初始化的專案：在 Workbench 開初始化變更集（D56），直接打開它。
			await go(owner.page, `/projects/${slug}`)
			await owner.page.locator('[data-project-initialize-submit]').click()
			await owner.page.waitForURL(url => /\/change-sets\/[0-9a-f-]{36}$/u.test(url.pathname), { timeout: 30_000 })
			const detailPath = new URL(owner.page.url()).pathname
			await owner.page.locator('[data-change-set-files]').getByText('workspace.json').first().waitFor({ timeout: 15_000 })
			expect(await owner.page.locator('[data-checklist-item="merge.draft"]').getAttribute('data-checklist-status')).toBe('blocked')
			expect(await owner.page.locator('[data-change-set-merge]').isDisabled()).toBe(true)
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
			// 他沒有 merge 的權限：沒有 merge 按鈕。
			expect(await other.page.locator('[data-change-set-merge]').count()).toBe(0)

			// 4. 平台管理員（有專案設定職責，可以 merge）merge。
			await owner.page.reload({ waitUntil: 'networkidle' })
			await owner.page.locator('[data-checklist-item="merge.approvals"][data-checklist-status="ok"]').waitFor({ timeout: 15_000 })
			await owner.page.locator('[data-change-set-merge]').click()
			await dialog(owner.page).getByText('Merge into main?').waitFor()
			await owner.page.locator('[data-confirm-submit]').click()
			await owner.page.locator('[data-change-set-merged]').waitFor({ timeout: 60_000 })
			const mergedCommit = (await owner.page.locator('[data-change-set-merged-commit]').innerText()).trim()
			expect(git(remote.path, 'rev-parse', 'refs/heads/main').trim()).toBe(mergedCommit)
			const message = git(remote.path, 'log', '-1', '--format=%B', 'refs/heads/main')
			expect(message).toContain(`Specdesk-Approved-By:`)
			expect(message).toContain(reviewer.id)
			expect((await (await api(admin, 'GET', `/api/projects/${slug}`)).json() as { project: { phase: string } }).project.phase).toBe('ready')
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
		available: true,
		externalCommits: [],
		reviewPaths: [],
		overlaps: [],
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
async function fakeChangeSet(page: Page, detail: () => Record<string, unknown>, approvals: () => unknown = () => evaluation()): Promise<void> {
	const base = `**/api/projects/${server.project.slug}/change-sets/${FAKE_ID}`
	await page.route(base, route => route.request().method() === 'GET' ? route.fulfill({ json: { changeSet: detail() } }) : route.fallback())
	await page.route(`${base}/approvals`, route => route.request().method() === 'GET' ? route.fulfill({ json: { evaluation: approvals() } }) : route.fallback())
}

const detailPath = () => `/projects/${server.project.slug}/change-sets/${FAKE_ID}`

describe('unusual change set states (D183, D216, D218, D219)', () => {
	it('keeps writes and approvals waiting while a merge result is unknown, and still lets it be abandoned or merged again', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await fakeChangeSet(page, () => detailOf({ mergePending: { commit: 'c'.repeat(40), targetBranch: 'main', since: NOW } }), () => evaluation(true))
			await go(page, detailPath())
			await page.locator('[data-change-set-pending]').waitFor({ timeout: 15_000 })
			for (const action of ['[data-change-set-sync]', '[data-change-set-retarget]'])
				expect(await page.locator(action).isDisabled(), action).toBe(true)
			expect(await page.locator('[data-change-set-rename]').count()).toBe(0)
			expect(await page.locator('[data-approval-blocked]').innerText()).toContain('wait until the merge result is known')
			expect(await page.locator('[data-change-set-abandon]').isEnabled()).toBe(true)
			const merge = page.locator('[data-change-set-merge]')
			expect(await merge.innerText()).toContain('Merge again')
			expect(await merge.isEnabled()).toBe(true)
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
			await dialog(page).getByText(claim.slice(0, 12)).waitFor()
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

describe('conflicts, early hints and merge change sets (23 §4, §5.1)', () => {
	it('shows the versions of the conflict being looked at, never a slower earlier one, and takes the target version after a confirmation', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const conflicts = [{ path: 'workspace.json', kind: 'workspace', key: 'workspace' }, { path: 'access-presets.json', kind: 'access-presets', key: 'access-presets' }]
			await fakeChangeSet(page, () => detailOf({ conflicts }), () => evaluation(false))
			let releaseFirst!: () => void
			const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve })
			let reads = 0
			const versions = conflicts.map(conflict => ({ ...conflict, ours: { ref: 'x', commit: 'b'.repeat(40), exists: true, content: `ours ${conflict.path}` }, theirs: { commit: 'e'.repeat(40), exists: true, content: `theirs ${conflict.path}` } }))
			await page.route(`**/change-sets/${FAKE_ID}/conflicts`, async (route) => {
				// 第一次讀（看 workspace.json）卡住，第二次（看 access-presets.json）立刻回來；第一次之後才放行。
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
			await page.locator('[data-conflict="access-presets.json"] [data-conflict-show]').click()
			await page.locator('[data-conflict="access-presets.json"] [data-conflict-versions]').waitFor({ timeout: 10_000 })
			releaseFirst()
			await page.waitForResponse(response => response.url().endsWith('/conflicts'))
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
			expect(await page.locator('[data-conflict-versions]').count()).toBe(1)
			expect(await page.locator('[data-conflict-versions]').innerText()).toContain('theirs access-presets.json')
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
			expect(await page.locator('[data-review-path-unclassified]').count()).toBe(1)
			// 合併變更集不能改目標（D182），清單有它自己的項目（22 §3）。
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
					await page.locator(open).click()
					await dialog(page).waitFor()
					await page.waitForTimeout(300)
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

