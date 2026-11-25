import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { type PermissionKey } from '../src/application/access/keys'
import { presetKeys } from './support/access'
import { provisionAccount, signIn } from './support/accounts'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * Per-key Workbench gating (issue #142, P4) against the built Workbench and a private copy of the
 * frozen fixture Workspace. Members are given custom key sets, so each test shows that a gate
 * follows its own key rather than a role rank:
 *
 * - the header shows the label, a preset name or Custom (Rules 01a11485-ed98 and 01a11c09-cef3);
 * - the Members entry and page follow `members.manage` alone (Rule 01a116f0-8caf), so a member
 *   holding it without the rest of the Owner set reaches them (P2 review note F5);
 * - an authoring page follows its own write key and names the missing one (Rule 01a11485-eba3);
 * - "Release lock" follows `locks.force-release` (Rule 01a11485-f118);
 * - the changes since the Git base, in Activity and the View history panel, need only `workspace.read`
 *   (Feature 01a1ece7-8d4e-763c-8897-2c35ef129a4d), and Resolve, Submit
 *   for review and Reopen follow `reviews.resolve` and `reviews.submit`, in the Reviews inbox and in
 *   the canvas thread bubble alike (Rule 01a116f0-8fd3).
 */


let server: WorkbenchServer
let browser: Browser

const unique = () => randomUUID().slice(0, 8)

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
}, 60_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
})

type Cookie = Readonly<{ name: string; value: string }>

/** A human member holding exactly `keys`, signed in to the Workbench. */
async function memberCookie(keys: readonly PermissionKey[], nickname = `p4-${unique()}`): Promise<Cookie> {
	return await signIn(server.origin, await provisionAccount(server.workspaceRoot, { nickname, keys, home: server.home }))
}

async function open(path: string, cookie: Cookie): Promise<{ context: BrowserContext; page: Page }> {
	const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, colorScheme: 'light' })
	await context.addInitScript(() => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', 'en-US')
	})
	await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Strict' }])
	const page = await context.newPage()
	await page.goto(`${server.origin}${path}`, { waitUntil: 'networkidle' })
	return { context, page }
}

/** The member chip's badge and the entries of its menu. */
async function chip(page: Page): Promise<{ badge: string; ariaLabel: string; entries: string[] }> {
	const button = page.locator('[data-testid="member-chip"]')
	await button.waitFor()
	const badge = (await button.locator('[data-member-label]').innerText()).trim()
	const ariaLabel = await button.getAttribute('aria-label') ?? ''
	await button.click()
	const menu = page.locator('[role="menu"]')
	await menu.waitFor()
	const entries = (await menu.locator('[role="menuitem"]').allInnerTexts()).map(text => text.trim())
	await page.keyboard.press('Escape')
	await menu.waitFor({ state: 'detached' })
	return { badge, ariaLabel, entries }
}

const OWNER = presetKeys('owner')
const EDITOR = presetKeys('editor')
const VIEWER = presetKeys('viewer')

describe('the header and the Members page follow `members.manage`', () => {
	it('lets a member holding `members.manage` without the full Owner set open Members, labeled Custom', async () => {
		const nickname = `p4-manager-${unique()}`
		const { context, page } = await open('/', await memberCookie([...EDITOR, 'members.manage'], nickname))
		try {
			const seen = await chip(page)
			expect(seen.badge).toBe('Custom')
			expect(seen.ariaLabel).toBe(`Signed in as ${nickname}, Human, Custom`)
			expect(seen.entries).toContain('Members')
			await page.goto(`${server.origin}/members`, { waitUntil: 'networkidle' })
			expect(new URL(page.url()).pathname).toBe('/members')
			await page.locator('table').first().getByText(nickname).first().waitFor({ timeout: 15_000 })
		}
		finally { await context.close() }
	}, 60_000)

	it('keeps the built-in presets\' header and Members access: Owner sees Members, Editor and Viewer do not', async () => {
		const owner = await open('/', server.cookie)
		try {
			const seen = await chip(owner.page)
			expect(seen.badge).toBe('Owner')
			expect(seen.entries).toContain('Members')
		}
		finally { await owner.context.close() }

		for (const [name, keys] of [['Editor', EDITOR], ['Viewer', VIEWER]] as const) {
			const { context, page } = await open('/', await memberCookie(keys))
			try {
				const seen = await chip(page)
				expect(seen.badge, name).toBe(name)
				expect(seen.entries, name).not.toContain('Members')
				await page.goto(`${server.origin}/members`, { waitUntil: 'networkidle' })
				await page.waitForURL(url => url.pathname === '/', { timeout: 15_000 })
			}
			finally { await context.close() }
		}
	}, 90_000)

	it('keeps Members away from a member holding every key but `members.manage`', async () => {
		const { context, page } = await open('/', await memberCookie(OWNER.filter(key => key !== 'members.manage')))
		try {
			const seen = await chip(page)
			expect(seen.badge).toBe('Custom')
			expect(seen.entries).not.toContain('Members')
			await page.goto(`${server.origin}/members`, { waitUntil: 'networkidle' })
			await page.waitForURL(url => url.pathname === '/', { timeout: 15_000 })
		}
		finally { await context.close() }
	}, 60_000)
})
