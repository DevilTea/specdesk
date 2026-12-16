import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { composite, contrastRatio, parseCssColor } from './support/color'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * Browser checks against the built Workbench (`pnpm build` output) serving a copy of the
 * fixture Workspace (`tests/fixtures/workbench-workspace`). They cover the DESIGN.md token, type
 * and focus contracts of the shell. View 畫布、預覽、留言和 Flow 的檢查隨後續階段的程式碼移出版控（D188）。
 */

/** The main screens of the shell (brief a, section 5): the project list and the server's project (`:project` is its slug). */
// P0-18：專案的成員、職責、token、連線設定、專案設定和建立專案的頁面。
const MAIN_ROUTES = ['/', '/projects/:project', '/projects/:project/members', '/projects/:project/roles', '/projects/:project/tokens', '/projects/:project/setup', '/projects/:project/settings', '/projects/:project/change-sets', '/projects/:project/branches', '/new-project']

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

type ChromeSetup = Readonly<{
	mode: 'light' | 'dark'
	os?: 'light' | 'dark'
	locale?: 'en-US' | 'zh-TW'
	width?: number
	height?: number
	cookie?: Readonly<{ name: string; value: string }>
	/** Runs on the new page before it navigates (routes to hold, say). */
	prepare?: (page: Page) => Promise<unknown>
	/** `networkidle` by default; a page that holds a request never reaches it. */
	waitUntil?: 'domcontentloaded' | 'networkidle'
}>

async function openWorkbench(path: string, setup: ChromeSetup): Promise<{ context: BrowserContext; page: Page }> {
	const context = await browser.newContext({
		viewport: { width: setup.width ?? 1920, height: setup.height ?? 1080 },
		colorScheme: setup.os ?? setup.mode,
	})
	await context.addInitScript(([mode, locale]) => {
		localStorage.setItem('nuxt-color-mode', mode)
		localStorage.setItem('specdesk.workbench.locale', locale)
	}, [setup.mode, setup.locale ?? 'en-US'] as const)
	await context.addCookies([{ ...(setup.cookie ?? server.cookie), url: server.origin, httpOnly: true, sameSite: 'Strict' }])
	const page = await context.newPage()
	await setup.prepare?.(page)
	await page.goto(`${server.origin}${path.replace(':project', server.project.slug)}`, { waitUntil: setup.waitUntil ?? 'networkidle' })
	await page.waitForFunction(() => document.documentElement.classList.contains('light') || document.documentElement.classList.contains('dark'))
	await page.locator('main').first().waitFor()
	return { context, page }
}

/** Resolves CSS custom properties to computed colors through probe elements. */
async function resolveTokens(page: Page, tokens: readonly string[]): Promise<Record<string, string>> {
	return page.evaluate((names) => {
		const out: Record<string, string> = {}
		const probe = document.createElement('div')
		document.body.appendChild(probe)
		for (const name of names) {
			probe.style.color = `var(${name})`
			out[name] = getComputedStyle(probe).color
		}
		probe.remove()
		return out
	}, tokens)
}

describe('Workbench type floor', () => {
	for (const route of MAIN_ROUTES) {
		for (const locale of ['en-US', 'zh-TW'] as const) {
			it(`renders no chrome text below 12px on ${route} (${locale})`, async () => {
				const { context, page } = await openWorkbench(route, { mode: 'light', locale })
				try {
					await page.waitForTimeout(500)
					// The chrome language drives <html lang>, which selects the zh-TW type overrides.
					expect(await page.evaluate(() => document.documentElement.lang)).toBe(locale)
					const offenders = await page.evaluate(() => {
						const found: string[] = []
						for (const element of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
							if (element.closest('iframe')) continue
							const hasText = Array.from(element.childNodes).some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())
							const isField = element.matches('input, textarea, select, button')
							if (!hasText && !isField) continue
							const size = Number.parseFloat(getComputedStyle(element).fontSize)
							if (size < 12) found.push(`${element.tagName.toLowerCase()}.${element.className?.toString().slice(0, 60)} = ${size}px "${element.textContent?.trim().slice(0, 30)}"`)
						}
						return found
					})
					expect(offenders).toEqual([])
				}
				finally { await context.close() }
			}, 60_000)
		}
	}
})

describe('Workbench theme independence', () => {
	for (const [mode, os] of [['dark', 'light'], ['light', 'dark']] as const) {
		it(`keeps every control in the Workbench ${mode} theme when the OS prefers ${os}`, async () => {
			const { context, page } = await openWorkbench('/', { mode, os })
			try {
				const report = await page.evaluate(() => {
					const html = document.documentElement
					const controls = Array.from(document.querySelectorAll<HTMLElement>('button, input, textarea, select, [role="combobox"], [role="tab"]'))
					return {
						htmlClass: html.className,
						htmlScheme: getComputedStyle(html).colorScheme,
						controlSchemes: [...new Set(controls.map(control => getComputedStyle(control).colorScheme))],
						bodyBackground: getComputedStyle(document.body).backgroundColor,
					}
				})
				expect(report.htmlClass).toContain(mode)
				expect(report.htmlScheme).toBe(mode)
				expect(report.controlSchemes).toEqual([mode])
				const bodyLuminanceIsDark = contrastRatio(report.bodyBackground, 'rgb(0, 0, 0)') < 3
				expect(bodyLuminanceIsDark).toBe(mode === 'dark')
			}
			finally { await context.close() }
		}, 60_000)
	}
})

describe('Workbench contrast (DESIGN.md verified table)', () => {
	const PAIRS = {
		light: [
			['--ui-text', '--ui-bg', 14.81],
			['--ui-text-muted', '--ui-bg', 7.46],
			['--ui-text-dimmed', '--ui-bg', 4.78],
			['--ui-border-accented', '--ui-bg', 3.24],
			['--ui-primary', '--ui-bg', 5.91],
			['--ui-primary', '--wb-canvas', 5.37],
			['--ui-annotation', '--ui-bg', 6.37],
			['--ui-success', '--ui-bg', 5.82],
			['--ui-warning', '--ui-bg', 6.87],
			['--ui-error', '--ui-bg', 6.42],
			['--ui-info', '--ui-bg', 6.82],
		],
		dark: [
			['--ui-text', '--ui-bg', 14.09],
			['--ui-text-muted', '--ui-bg', 6.85],
			['--ui-text-dimmed', '--ui-bg', 5.45],
			['--ui-border-accented', '--ui-bg', 3.69],
			['--ui-primary', '--ui-bg', 6.49],
			['--ui-primary', '--wb-canvas', 7.14],
			['--ui-annotation', '--ui-bg', 7.0],
			['--ui-success', '--ui-bg', 8.69],
			['--ui-warning', '--ui-bg', 11.26],
			['--ui-error', '--ui-bg', 6.1],
			['--ui-info', '--ui-bg', 6.69],
		],
	} as const

	for (const mode of ['light', 'dark'] as const) {
		it(`matches the ${mode} contrast table within 0.05`, async () => {
			const { context, page } = await openWorkbench('/', { mode })
			try {
				const names = [...new Set(PAIRS[mode].flatMap(([fg, bg]) => [fg, bg]))]
				const colors = await resolveTokens(page, names)
				for (const [fg, bg, expected] of PAIRS[mode]) {
					const ratio = contrastRatio(colors[fg]!, colors[bg]!)
					expect(Math.abs(ratio - expected), `${fg} on ${bg}: ${ratio.toFixed(2)} (expected ${expected})`).toBeLessThan(0.05)
				}
			}
			finally { await context.close() }
		}, 60_000)
	}
})

/**
 * Focuses every visible, keyboard-focusable chrome control with `focusVisible` (as keyboard
 * focus would) and checks the indicator: a solid 2px Iris outline at 3:1 or better against
 * the surface behind the control.
 */
async function auditFocus(page: Page, mode: 'light' | 'dark', route: string): Promise<{ checked: number; failures: string[] }> {
	const primary = (await resolveTokens(page, ['--ui-primary']))['--ui-primary']!
	const count = await page.evaluate(() => {
		const selector = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"]), [role="tab"], [role="treeitem"]'
		const items = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter((element) => {
			const rect = element.getBoundingClientRect()
			const style = getComputedStyle(element)
			return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && element.tabIndex >= 0 && element.tagName !== 'IFRAME'
		})
		items.forEach((element, index) => element.setAttribute('data-focus-audit', String(index)))
		return items.length
	})
	const failures: string[] = []
	const fallbackBackground = parseCssColor(mode === 'dark' ? 'oklch(21.2% 0.007 286)' : 'rgb(255, 255, 255)')
	for (let index = 0; index < count; index++) {
		const info = await page.evaluate(async (target) => {
			const element = document.querySelector<HTMLElement>(`[data-focus-audit="${target}"]`)
			if (!element) return undefined
			element.focus({ focusVisible: true } as FocusOptions)
			if (document.activeElement !== element) return undefined
			// Read the settled indicator: Nuxt UI's `transition-colors` animates `outline-color` from
			// the unfocused 25% outline to Iris. The transition runs on the frame-driven animation
			// timeline, so a wall-clock wait is not enough: under CPU load Chromium produces fewer
			// frames and a timer can fire while the color is still at or near its start value.
			await Promise.all(element.getAnimations()
				.filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime))
				.map(animation => animation.finished.catch(() => undefined)))
			const style = getComputedStyle(element)
			let background = 'rgba(0, 0, 0, 0)'
			for (let node: HTMLElement | null = element.parentElement; node; node = node.parentElement) {
				const candidate = getComputedStyle(node).backgroundColor
				if (!/rgba\(0, 0, 0, 0\)|transparent/.test(candidate)) { background = candidate; break }
			}
			const label = element.getAttribute('aria-label') ?? element.textContent?.trim().slice(0, 24) ?? ''
			const result = { label: `${element.tagName.toLowerCase()}[${label}]`, outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, outlineColor: style.outlineColor, background }
			element.blur()
			return result
		}, index)
		if (!info) continue
		if (info.outlineStyle !== 'solid' || info.outlineWidth !== '2px') {
			failures.push(`${route} ${info.label}: focus outline is ${info.outlineStyle} ${info.outlineWidth}`)
			continue
		}
		if (contrastRatio(info.outlineColor, primary) > 1.05) failures.push(`${route} ${info.label}: focus color ${info.outlineColor} is not Iris ${primary}`)
		const ratio = contrastRatio(info.outlineColor, composite(parseCssColor(info.background), fallbackBackground))
		if (ratio < 3) failures.push(`${route} ${info.label}: focus contrast ${ratio.toFixed(2)} < 3`)
	}
	return { checked: count, failures }
}

describe('Workbench focus', () => {
	for (const mode of ['light', 'dark'] as const) {
		it(`draws a 2px Iris focus outline of at least 3:1 on every focusable control (${mode})`, async () => {
			const failures: string[] = []
			let checked = 0
			for (const route of MAIN_ROUTES) {
				const { context, page } = await openWorkbench(route, { mode })
				try {
					await page.waitForTimeout(500)
					const result = await auditFocus(page, mode, route)
					checked += result.checked
					failures.push(...result.failures)
				}
				finally { await context.close() }
			}
			expect(checked).toBeGreaterThan(5)
			expect(failures).toEqual([])
		}, 180_000)
	}
})

describe('Workbench shell (R3)', () => {
	it('shows the primary area: one Projects entry (P0-18: the shell belongs to the platform)', async () => {
		const { context, page } = await openWorkbench('/', { mode: 'light' })
		try {
			const nav = page.locator('[data-landmark="navigation"]')
			await expect.poll(() => nav.getByRole('link', { name: /^Projects/ }).count(), { timeout: 10_000 }).toBe(1)
			expect(await nav.getByRole('link', { name: /^Workspace/ }).count()).toBe(0)
			// The Overview's Views tab is the one View list: no second "Views" destination.
			expect(await nav.getByRole('link', { name: /^Views/ }).count()).toBe(0)
			const largestTablist = await page.evaluate(() => Math.max(0, ...Array.from(document.querySelectorAll('[role="tablist"]')).map(list => list.querySelectorAll('[role="tab"]').length)))
			expect(largestTablist).toBeLessThan(9)
			for (const role of ['banner', 'navigation', 'main'])
				await expect.poll(() => page.locator(`[data-landmark="${role}"]`).count(), { timeout: 10_000, message: role }).toBe(1)
		}
		finally { await context.close() }
	}, 60_000)

	it('persists sidebar collapse and resize across reloads', async () => {
		const { context, page } = await openWorkbench('/', { mode: 'light' })
		try {
			const sidebarWidth = () => page.evaluate(() => document.querySelector('[data-landmark="navigation"]')!.closest('[data-slot="root"]')!.getBoundingClientRect().width)
			const handle = page.locator('[data-slot="handle"]').first()
			const box = (await handle.boundingBox())!
			await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
			await page.mouse.down()
			await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 6 })
			await page.mouse.up()
			const resized = await sidebarWidth()
			expect(resized).toBeGreaterThan(300)
			await page.reload({ waitUntil: 'networkidle' })
			expect(Math.abs(await sidebarWidth() - resized)).toBeLessThan(2)

			await page.getByRole('button', { name: 'Collapse sidebar' }).click()
			await page.waitForFunction(() => document.querySelector('[data-landmark="navigation"]')!.closest('[data-slot="root"]')!.getBoundingClientRect().width < 80)
			await page.reload({ waitUntil: 'networkidle' })
			expect(await sidebarWidth()).toBeLessThan(80)
		}
		finally { await context.close() }
	}, 60_000)

	// 分頁列外層曾經在 UDashboardPanel 的直向 flex 裡跟 body 平分高度，分頁列和內容被推到畫面中間（homelab 回報）。
	it('starts the project tab bar right under the navbar and the project content right under the tab bar', async () => {
		for (const route of MAIN_ROUTES.filter(path => path.startsWith('/projects/'))) {
			const { context, page } = await openWorkbench(route, { mode: 'light', width: 1440, height: 900 })
			try {
				await page.locator('[data-project-tabs]').waitFor({ timeout: 15_000 })
				await page.locator('main h1').first().waitFor({ timeout: 15_000 })
				const layout = await page.evaluate(() => {
					const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
					const banner = rect('[data-landmark="banner"]')
					const toolbar = rect('[data-workbench-toolbar]')
					const heading = rect('main h1')
					return { gapAboveTabs: toolbar.top - banner.bottom, toolbarHeight: toolbar.height, gapBelowTabs: heading.top - toolbar.bottom }
				})
				expect(layout.gapAboveTabs, route).toBeLessThanOrEqual(1)
				expect(layout.toolbarHeight, route).toBeLessThanOrEqual(64)
				expect(layout.gapBelowTabs, route).toBeGreaterThanOrEqual(0)
				expect(layout.gapBelowTabs, route).toBeLessThanOrEqual(48)
			}
			finally { await context.close() }
		}
	}, 120_000)

	for (const [width, height] of [[1024, 768], [390, 844]] as const) {
		it(`does not overflow horizontally at ${width}×${height}`, async () => {
			for (const route of MAIN_ROUTES) {
				const { context, page } = await openWorkbench(route, { mode: 'light', width, height })
				try {
					await page.waitForTimeout(300)
					const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
					expect(overflow, route).toBeLessThanOrEqual(0)
				}
				finally { await context.close() }
			}
		}, 120_000)
	}
})

describe('Sign-in page (R12)', () => {
	it('treats a signed-out visitor as expected: no session probe, no console error', async () => {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
		const page = await context.newPage()
		const errors: string[] = []
		const probes: string[] = []
		page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
		page.on('request', (request) => { if (new URL(request.url()).pathname === '/api/session') probes.push(request.method()) })
		try {
			await page.goto(`${server.origin}/login`, { waitUntil: 'networkidle' })
			await page.locator('main form').waitFor()
			expect(errors).toEqual([])
			expect(probes).toEqual([])
		}
		finally { await context.close() }
	}, 60_000)
})
