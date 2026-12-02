import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'

import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * The Workbench draws its icons without a third party (issue #263). With `ssr: false` Nuxt Icon defaults to the
 * public Iconify API, so every page load made requests to it: not local-first, and when that API was slow or
 * unreachable (GitHub-hosted runners, 2026-10-28) a page never went idle, so
 * `page.goto(..., { waitUntil: 'networkidle' })` failed with `Timeout 30000ms exceeded`. Icons now come from the
 * client bundle (`icon.clientBundle.scan`) or, for one the scan does not find, from `/api/_nuxt_icon/:collection`
 * of the same server (Clause 01a11485-f958-7a99-9970-07cefeb5a51b).
 *
 * The test hangs every request that leaves the server's origin, as an unreachable third party would: a request
 * that goes out keeps the page from reaching idle, and is also recorded by URL.
 */

// View、Flow、Review 和其他 Workspace 頁面隨後續階段的程式碼移出版控（D188）。
/** The project list and the server's project (`:project` is its slug). */
// P0-18：專案的成員、職責、token、連線設定、專案設定、建立專案和平台管理的頁面（這位 Owner 是平台管理員）。
const ROUTES = ['/', '/projects/:project', '/projects/:project/members', '/projects/:project/roles', '/projects/:project/tokens', '/projects/:project/setup', '/projects/:project/settings', '/projects/:project/change-sets', '/projects/:project/branches', '/new-project', '/admin/accounts', '/admin/projects', '/admin/settings']

let server: WorkbenchServer
let browser: Browser

beforeAll(async () => {
	server = await startWorkbenchServer({ ownerAdmin: true })
	browser = await chromium.launch({ headless: true })
}, 60_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
})

/** Icons whose mask (the icon's drawing, injected as a style once its data is loaded) is in place. */
async function drawnIcons(page: Page): Promise<number> {
	return await page.evaluate(() => [...document.querySelectorAll('span.iconify')].filter(icon => /url\(/.test(getComputedStyle(icon).maskImage || getComputedStyle(icon).webkitMaskImage)).length)
}

describe('Workbench icons', () => {
	it('loads every main route to network idle without a request to another origin, with its icons drawn', async () => {
		const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, colorScheme: 'light' })
		await context.addInitScript(() => {
			localStorage.setItem('nuxt-color-mode', 'light')
			localStorage.setItem('specdesk.workbench.locale', 'en-US')
		})
		await context.addCookies([{ ...server.cookie, url: server.origin, httpOnly: true, sameSite: 'Strict' }])
		const foreign: string[] = []
		await context.route(url => !['data:', 'blob:', 'about:'].includes(url.protocol) && url.origin !== server.origin, () => new Promise<void>(() => {}))
		context.on('request', (request) => {
			const url = new URL(request.url())
			if (url.origin !== server.origin && !['data:', 'blob:', 'about:'].includes(url.protocol)) foreign.push(request.url())
		})
		const page = await context.newPage()
		for (const route of ROUTES) {
			await page.goto(`${server.origin}${route.replace(':project', server.project.slug)}`, { waitUntil: 'networkidle', timeout: 45_000 })
			await expect.poll(() => drawnIcons(page), { timeout: 15_000, message: route }).toBeGreaterThan(0)
		}
		await context.close()
		expect(foreign).toEqual([])
	}, 240_000)
})
