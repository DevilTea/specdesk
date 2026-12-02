import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright'
import { withPlatformAccounts } from '../src/cli/platform-database'
import { signIn, uniqueUsername } from './support/accounts'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * The Workbench session in the browser (P0-05, P0-18): signing in, setting a password through a one-time link, the
 * page to come back to (`next`, which never leaves this Workbench), signing out, a session that ends mid-use, and the
 * platform shell's project list and project page. The Sign-in page builds its submit from the Kit components
 * (Discussion #379 D1, issue #380).
 */

let server: WorkbenchServer
let browser: Browser

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
}, 60_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
})

/** 畫面上 toast 的標題（不含 Nuxt UI 隱藏的朗讀區，它會複製同樣的文字）。 */
const toastTitle = (page: Page, text: string) => page.locator('[data-slot="title"]:not([aria-hidden="true"] *)').filter({ hasText: text })
const hasClass = (locator: Locator, name: string) => locator.evaluate((element, expected) => element.classList.contains(expected), name)
const UNKNOWN_KIT_TAGS = 'kitbutton, kitbadge, kiticon, kitskeleton, kitbuttongroup, kitcheckbox, kitkbd'

async function newContext(cookie?: Readonly<{ name: string; value: string }>): Promise<BrowserContext> {
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
	await context.addInitScript(() => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', 'en-US')
	})
	if (cookie) await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Lax' }])
	return context
}

async function open(path: string, cookie?: Readonly<{ name: string; value: string }>): Promise<{ context: BrowserContext; page: Page }> {
	const context = await newContext(cookie)
	const page = await context.newPage()
	await page.goto(`${server.origin}${path}`, { waitUntil: 'networkidle' })
	return { context, page }
}

/** Signs in on the sign-in page with the server's Owner and waits until the Workbench leaves it. */
async function signInThroughPage(page: Page): Promise<void> {
	await page.locator('[data-login-identifier]').fill(server.account.username)
	await page.locator('[data-login-password]').fill(server.account.password)
	await page.getByRole('button', { name: 'Sign in' }).click()
	await page.waitForURL(url => url.pathname !== '/login', { timeout: 15_000 })
}

describe('the Sign-in page uses the Kit components (#380)', () => {
	it('has a full-width Kit primary submit that stays disabled until a username and a password are typed', async () => {
		const { context, page } = await open('/login')
		try {
			const submit = page.getByRole('button', { name: 'Sign in' })
			await submit.waitFor()
			expect(await hasClass(submit, 'kit-btn--primary')).toBe(true)
			expect(await hasClass(submit, 'is-full-width')).toBe(true)
			expect(await submit.getAttribute('type')).toBe('submit')
			expect(await submit.isDisabled()).toBe(true)
			await page.locator('[data-login-identifier]').fill('someone')
			expect(await submit.isDisabled()).toBe(true)
			await page.locator('[data-login-password]').fill('a password')
			expect(await submit.isDisabled()).toBe(false)
			expect(await page.locator(UNKNOWN_KIT_TAGS).count()).toBe(0)
		}
		finally { await context.close() }
	}, 90_000)
})

describe('signing in and setting a password in the browser (P0-05)', () => {
	it('sets a password through a one-time setup link, then signs in with it and lands on an empty project list', async () => {
		const account = await createSetupLinkAccount()
		const context = await newContext()
		const page = await context.newPage()
		try {
			await page.goto(`${server.origin}/setup-password#${account.token}`, { waitUntil: 'networkidle' })
			// The secret leaves the address bar before anything else happens.
			expect(new URL(page.url()).hash).toBe('')
			await page.locator('[data-setup-new-password]').waitFor()
			expect(await page.locator('[data-setup-password]').textContent()).toContain(account.username)
			await page.locator('[data-setup-new-password]').fill('a fresh long password')
			await page.locator('[data-setup-confirm-password]').fill('a fresh long password')
			await page.getByRole('button', { name: 'Set password' }).click()
			await page.waitForURL(url => url.pathname === '/login', { timeout: 15_000 })
			await page.locator('[data-login-password-set]').waitFor()
			expect(await page.locator('[data-login-identifier]').inputValue()).toBe(account.username)
			// The used link is refused when opened again.
			const reopened = await context.newPage()
			await reopened.goto(`${server.origin}/setup-password#${account.token}`, { waitUntil: 'networkidle' })
			await reopened.locator('[data-setup-error]').waitFor()
			expect(await reopened.locator('[data-setup-error]').textContent()).toContain('already used')
			await reopened.close()
			// Signing in lands on the project list; an account that is in no project sees how to get into one (29 §2).
			await page.locator('[data-login-password]').fill('a fresh long password')
			await page.getByRole('button', { name: 'Sign in' }).click()
			await page.waitForURL(url => url.pathname === '/', { timeout: 15_000 })
			await page.locator('[data-projects-empty]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-projects-list]').count()).toBe(0)
		}
		finally { await context.close() }
	}, 90_000)

	it('says why a wrong password is refused', async () => {
		const { context, page } = await open('/login')
		try {
			await page.locator('[data-login-identifier]').fill(server.account.username)
			await page.locator('[data-login-password]').fill('not the password')
			await page.getByRole('button', { name: 'Sign in' }).click()
			await page.getByRole('alert').filter({ hasText: 'The username or password is incorrect.' }).waitFor({ timeout: 15_000 })
			expect(new URL(page.url()).pathname).toBe('/login')
		}
		finally { await context.close() }
	}, 90_000)
})

describe('the page to come back to after signing in (P0-18: no open redirect)', () => {
	it('goes back to a page of this Workbench that a signed-out visit asked for', async () => {
		const { context, page } = await open(`/projects/${server.project.slug}`)
		try {
			await page.waitForURL(url => url.pathname === '/login', { timeout: 15_000 })
			expect(new URL(page.url()).searchParams.get('next')).toBe(`/projects/${server.project.slug}`)
			await signInThroughPage(page)
			expect(new URL(page.url()).pathname).toBe(`/projects/${server.project.slug}`)
		}
		finally { await context.close() }
	}, 90_000)

	it('lands on the project list, on this origin, for a next that would leave the Workbench', async () => {
		// `/.//evil.example/` 和 `/%2e%2e//evil.example/` 經過 URL 的正規化會變成 `//evil.example/`（PR #44 的 review）；大小寫不同的
		// 登入頁和設定密碼頁是同一頁，不能當目的地。
		for (const next of ['https://evil.example/', '//evil.example/', '/\\evil.example', '/%2F%2Fevil.example', 'javascript:alert(1)', '/.//evil.example/', '/%2e%2e//evil.example/', '/LOGIN', '/Setup-password#specdesk_setup_x']) {
			const { context, page } = await open(`/login?next=${encodeURIComponent(next)}`)
			try {
				await signInThroughPage(page)
				const landed = new URL(page.url())
				expect(landed.origin, next).toBe(server.origin)
				expect(landed.pathname, next).toBe('/')
			}
			finally { await context.close() }
		}
	}, 180_000)
})

describe('the platform shell (P0-18)', () => {
	it('lists the projects the account is a member of and opens one, with its state and the account\'s permissions', async () => {
		const own = await signIn(server.origin, server.account)
		const { context, page } = await open('/', own)
		try {
			const link = page.locator(`[data-project-link="${server.project.slug}"]`)
			await link.waitFor({ timeout: 15_000 })
			await expect.poll(() => link.locator('[data-project-state="ready"]').count(), { timeout: 10_000 }).toBe(1)
			await link.click()
			await page.waitForURL(url => url.pathname === `/projects/${server.project.slug}`, { timeout: 15_000 })
			await page.locator('[data-project-permissions]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-project-permissions]').textContent()).toContain('project.admin')
			expect(await page.getByRole('heading', { level: 1 }).textContent()).toBeTruthy()
		}
		finally { await context.close() }
	}, 90_000)

	it('says a project it cannot see is not found, without telling a missing project from one it is not a member of', async () => {
		const own = await signIn(server.origin, server.account)
		const { context, page } = await open('/projects/no-such-project', own)
		try {
			await page.locator('[data-project-not-found]').waitFor({ timeout: 15_000 })
		}
		finally { await context.close() }
	}, 90_000)

	it('signs out from the account menu: the session ends on the server and the Workbench returns to the sign-in page', async () => {
		const own = await signIn(server.origin, server.account)
		const { context, page } = await open('/', own)
		try {
			await page.getByTestId('account-chip').click()
			await page.getByRole('menuitem', { name: 'Sign out' }).click()
			await page.waitForURL(url => url.pathname === '/login', { timeout: 15_000 })
			const after = await fetch(`${server.origin}/api/session`, { headers: { cookie: `${own.name}=${own.value}` } })
			expect(after.status).toBe(401)
		}
		finally { await context.close() }
	}, 90_000)
})

describe('a sign-out that fails (PR #44 review)', () => {
	it('stays signed in and says so when the server does not end the session', async () => {
		const own = await signIn(server.origin, server.account)
		const { context, page } = await open('/', own)
		try {
			await page.locator(`[data-project-link="${server.project.slug}"]`).waitFor({ timeout: 15_000 })
			// 登出的請求沒有到伺服器（例如網路斷了）：session 和 HttpOnly 的 cookie 都還有效。
			await page.route('**/api/session', route => route.request().method() === 'DELETE' ? route.abort('connectionfailed') : route.continue())
			await page.getByTestId('account-chip').click()
			await page.getByRole('menuitem', { name: 'Sign out' }).click()
			// 只看 toast 的標題：Nuxt UI 另外有一個 aria-hidden 的朗讀區複製同一段文字（時間點不一定），整頁找文字會對到兩個。
			await toastTitle(page, 'Couldn\'t sign out. You are still signed in; try again.').waitFor({ timeout: 15_000 })
			expect(new URL(page.url()).pathname).toBe('/')
			expect(await toastTitle(page, 'Signed out').count()).toBe(0)
			expect((await fetch(`${server.origin}/api/session`, { headers: { cookie: `${own.name}=${own.value}` } })).status).toBe(200)
			// 帳號選單還在：這個 Workbench 沒有忘掉登入的帳號。
			expect(await page.getByTestId('account-chip').count()).toBe(1)
		}
		finally { await context.close() }
	}, 90_000)
})

describe('a session that has ended (Rule 01a11544-08e0)', () => {
	async function endSessionsOfOwner(): Promise<void> {
		// Regenerating the setup link ends every session of the account (D187); the CLI and the Workbench do the same.
		await withPlatformAccounts({ ...process.env, SPECDESK_HOME: server.home }, async (accounts) => {
			const regenerated = await accounts.regenerateSetupLink(server.account.id, { kind: 'cli', label: 'test' })
			await accounts.setPasswordWithLink(regenerated.setupLink.token, server.account.password, { clientAddress: 'test' })
		})
	}

	it('returns the Workbench to /login with the page to come back to when its next request is refused', async () => {
		const own = await signIn(server.origin, server.account)
		const path = `/projects/${server.project.slug}`
		const { context, page } = await open(path, own)
		try {
			await page.locator('[data-project-permissions]').waitFor({ timeout: 15_000 })
			await endSessionsOfOwner()

			// The next request the Workbench makes is answered 401; it returns to the sign-in page, keeping the page it was on.
			await page.reload({ waitUntil: 'networkidle' })
			await page.waitForURL(url => url.pathname === '/login', { timeout: 15_000 })
			expect(new URL(page.url()).searchParams.get('next')).toBe(path)
			await page.getByRole('button', { name: 'Sign in' }).waitFor()
		}
		finally { await context.close() }
	}, 90_000)

	it('returns to /login without a reload when a request of the open page is refused', async () => {
		const own = await signIn(server.origin, server.account)
		const path = `/projects/${server.project.slug}`
		const { context, page } = await open(path, own)
		try {
			await page.locator('[data-project-permissions]').waitFor({ timeout: 15_000 })
			await endSessionsOfOwner()

			// A request of the open page, not a navigation.
			await page.evaluate(() => fetch('/api/projects'))
			await page.waitForURL(url => url.pathname === '/login', { timeout: 15_000 })
			expect(new URL(page.url()).searchParams.get('next')).toBe(path)
			expect(new URL(page.url()).searchParams.get('expired')).toBe('1')
		}
		finally { await context.close() }
	}, 90_000)
})

/** A platform account that has only its setup link yet (as an administrator creates one). */
async function createSetupLinkAccount(): Promise<Readonly<{ username: string; token: string }>> {
	const username = uniqueUsername('browser')
	return withPlatformAccounts({ ...process.env, SPECDESK_HOME: server.home }, async (accounts) => {
		const created = await accounts.createAccount({ username }, { kind: 'cli', label: 'test' })
		return { username, token: created.setupLink.token }
	})
}
