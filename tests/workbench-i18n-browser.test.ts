import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'
import { untranslatedWords } from './support/i18n-allowlist.mjs'

/**
 * Walks the Workbench in zh-TW against the built server and fails on English chrome: visible text
 * and accessible names (aria-label, title, placeholder, alt, aria-description, roledescription,
 * document.title) that hold an English word outside the shared allowlist
 * (tests/support/i18n-allowlist.mjs). Workspace content (View names, comments, ids, member names,
 * the session's user agent) is English in the fixture and is set aside by matching it against the
 * Workspace files and the access API; `translate="no"`, `lang="en"`, code and keyboard keys are
 * literal by markup. The static half of this guard is tests/workbench-i18n-guard.test.ts.
 * View、Flow、Review 和 Workspace 設定頁隨後續階段的程式碼移出版控（D188），只走留下的畫面。
 */

let server: WorkbenchServer
let browser: Browser
let corpus: string[] = []

function walk(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry)
		return statSync(path).isDirectory() ? walk(path) : [path]
	})
}

/** Every string a Workspace file or the access API holds: content, not chrome. */
function collectStrings(value: unknown, out: Set<string>): void {
	if (typeof value === 'string') { if (value.trim().length >= 2) out.add(value.trim()) }
	else if (Array.isArray(value)) for (const item of value) collectStrings(item, out)
	else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) { out.add(key); collectStrings(item, out) }
}

async function buildCorpus(): Promise<string[]> {
	const strings = new Set<string>([server.workspaceRoot])
	for (const file of walk(server.workspaceRoot).filter(path => path.endsWith('.json'))) {
		try { collectStrings(JSON.parse(readFileSync(file, 'utf8')), strings) }
		catch { /* not JSON content */ }
	}
	for (const path of ['/api/access/members', '/api/access/tokens', '/api/access/sessions']) {
		const response = await fetch(`${server.origin}${path}`, { headers: server.headers })
		if (response.ok) collectStrings(await response.json(), strings)
	}
	strings.add(await browser.version())
	return [...strings].sort((left, right) => right.length - left.length)
}

type Item = Readonly<{ kind: string; text: string; where: string }>

/** Visible text nodes and accessible-name attributes of the Workbench document (not the Preview iframe). */
async function collect(page: Page): Promise<Item[]> {
	return page.evaluate(() => {
		const items: { kind: string; text: string; where: string }[] = []
		const literal = 'script, style, code, kbd, pre, samp, svg, iframe, [translate="no"], [lang="en"]'
		const visible = (element: Element) => {
			const style = getComputedStyle(element)
			return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0
		}
		const where = (element: Element) => {
			const parts: string[] = []
			for (let node: Element | null = element, depth = 0; node && depth < 3; node = node.parentElement, depth++)
				parts.unshift(node.tagName.toLowerCase() + [...node.attributes].filter(attr => attr.name.startsWith('data-')).slice(0, 1).map(attr => `[${attr.name}]`).join(''))
			return parts.join(' > ')
		}
		const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const text = node.textContent?.replace(/\s+/g, ' ').trim() ?? ''
			const parent = node.parentElement
			if (!text || !/[A-Za-z]/.test(text) || !parent || parent.closest(literal) || !visible(parent)) continue
			items.push({ kind: 'text', text, where: where(parent) })
		}
		const attributes = ['aria-label', 'title', 'placeholder', 'alt', 'aria-description', 'aria-roledescription', 'aria-valuetext']
		for (const element of Array.from(document.querySelectorAll(attributes.map(name => `[${name}]`).join(', ')))) {
			if (element.closest('iframe, [translate="no"], [lang="en"]') || !visible(element)) continue
			for (const name of attributes) {
				const value = element.getAttribute(name)?.replace(/\s+/g, ' ').trim()
				if (value && /[A-Za-z]/.test(value)) items.push({ kind: name, text: value, where: where(element) })
			}
		}
		items.push({ kind: 'document.title', text: document.title, where: 'head' })
		return items
	})
}

/** The English words of one text once Workspace content is set aside. */
function englishIn(text: string): string[] {
	const bare = text.replace(/…$/, '').trim()
	// A truncated or partial rendering of one content string (a long comment, a View name).
	if (bare.length >= 12 && corpus.some(item => item.includes(bare))) return []
	let rest = ` ${text} `
	for (const item of corpus) {
		if (item.length < 3 || !rest.includes(item)) continue
		const escaped = item.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		rest = rest.replace(new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_-])`, 'g'), ' ')
	}
	return untranslatedWords(rest)
}

type Step = Readonly<{ name: string; path: string; signedOut?: boolean; before?: (page: Page) => Promise<void>; act?: (page: Page) => Promise<void> }>

/** Answers matching requests the way the server refuses them: an English message and coded diagnostics. */
function refuse(pattern: string, status: number, body: Record<string, unknown>) {
	return async (page: Page) => {
		await page.route(pattern, route => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }))
	}
}

const pause = (page: Page, ms = 600) => page.waitForTimeout(ms)

const STEPS: readonly Step[] = [
	{ name: 'Overview', path: '/' },
	{ name: 'Access presets', path: '/workspace/access-presets' },
	{ name: 'Members', path: '/members' },
	{ name: 'Command palette', path: '/', act: async (page) => { await page.keyboard.press('ControlOrMeta+k') } },
	{ name: 'Keyboard shortcuts', path: '/', act: async (page) => { await page.keyboard.press('Shift+?'); await page.getByRole('dialog').waitFor() } },
	{ name: 'Unknown page', path: '/no-such-page' },
	{
		name: 'Access presets · load failure',
		path: '/workspace/access-presets',
		before: refuse('**/api/access-presets', 500, { status: 'failed', message: 'The Access presets file is not valid JSON.', diagnostics: [{ code: 'persistence.invalid_json', path: '/access-presets.json', message: 'Unexpected token in JSON at position 12.' }] }),
	},
	{ name: 'Sign-in', path: '/login', signedOut: true },
]

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	corpus = await buildCorpus()
}, 60_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
})

describe('Workbench in zh-TW', () => {
	it('shows no English chrome on any main screen', async () => {
		const findings: string[] = []
		for (const step of STEPS) {
			const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
			await context.addInitScript(() => { localStorage.setItem('specdesk.workbench.locale', 'zh-TW') })
			if (!step.signedOut) await context.addCookies([{ ...server.cookie, url: server.origin, httpOnly: true, sameSite: 'Strict' }])
			const page = await context.newPage()
			try {
				await step.before?.(page)
				await page.goto(`${server.origin}${step.path}`, { waitUntil: 'networkidle' })
				await pause(page)
				if (step.act) { await step.act(page); await pause(page) }
				expect(await page.evaluate(() => document.documentElement.lang), step.name).toBe('zh-TW')
				const seen = new Set<string>()
				for (const item of await collect(page)) {
					const words = englishIn(item.text)
					const key = `${item.kind}|${item.text}`
					if (!words.length || seen.has(key)) continue
					seen.add(key)
					findings.push(`${step.name} · ${item.kind} "${item.text.slice(0, 120)}" (${words.join(', ')}) at ${item.where}`)
				}
			}
			finally { await context.close() }
		}
		expect(findings).toEqual([])
	}, 240_000)
})

describe('Workbench links and the chrome (Rule 01a116f0-934e)', () => {
	/** Every `href` of the Workbench document, resolved, with its query. */
	const hrefs = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLAnchorElement>('a[href]')].map((anchor) => {
		const url = new URL(anchor.href)
		return { path: url.pathname, query: [...url.searchParams.entries()], hash: url.hash }
	}))

	it('never puts the chrome language or theme in a link', async () => {
		// The chrome is zh-TW and dark, so a chrome value in a link would show.
		const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' })
		await context.addInitScript(() => {
			localStorage.setItem('specdesk.workbench.locale', 'zh-TW')
			localStorage.setItem('nuxt-color-mode', 'dark')
		})
		await context.addCookies([{ ...server.cookie, url: server.origin, httpOnly: true, sameSite: 'Strict' }])
		const page = await context.newPage()
		try {
			const routes = ['/', '/workspace/access-presets', '/members']
			let seen = 0
			for (const route of routes) {
				await page.goto(`${server.origin}${route}`, { waitUntil: 'networkidle' })
				await page.locator('main').first().waitFor()
				await page.waitForTimeout(400)
				// The chrome really is zh-TW and dark here, or the check would prove nothing.
				expect(await page.evaluate(() => [document.documentElement.lang, document.documentElement.classList.contains('dark')]), route).toEqual(['zh-TW', true])
				for (const link of await hrefs(page)) {
					seen++
					const where = `${route} → ${link.path}${link.query.length ? `?${new URLSearchParams(link.query)}` : ''}`
					expect(link.query.map(([key]) => key).filter(key => /^(lang|chrome|colorMode|color-mode|mode|uiLocale)/iu.test(key)), where).toEqual([])
					expect(link.query.map(([, value]) => value).filter(value => value === 'zh-TW' || value === 'dark'), where).toEqual([])
				}
			}
			expect(seen).toBeGreaterThan(3)
		}
		finally { await context.close() }
	}, 120_000)
})
