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
	const project = `/api/projects/${server.project.slug}`
	// P0-18：專案的成員、職責、token 和連線設定，以及平台管理的帳號、專案和設定也是資料（職責的名稱、帳號、路徑、設定值）。
	for (const path of ['/api/session', '/api/projects', `${project}/members`, `${project}/roles`, `${project}/tokens`, `${project}/repository`, '/api/platform/accounts', '/api/platform/projects', '/api/platform/settings']) {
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

const FAKE_CHANGE_SET = '01970000-0000-7000-8000-0000000000aa'
const FAKE_CHANGE_SET_STRINGS = ['Tighten approvals', 'Another tweak', 'develop', 'feature/x', 'main', 'Settings', ...['a', 'b', 'c', 'd', 'e', 'f'].map(letter => letter.repeat(12))]

/** 固定的變更集和核准（`tests/workbench-change-sets-browser.test.ts` 同一套形狀），標題和路徑是英文的資料。 */
async function fakeChangeSet(page: Page): Promise<void> {
	const now = new Date().toISOString()
	const account = server.account
	const changeSet = {
		id: FAKE_CHANGE_SET, title: 'Tighten approvals', targetBranch: 'main', state: 'open', draft: false, writeSequence: 3, targetGeneration: 0,
		baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40), createdBy: { accountId: account.id, displayName: account.username, via: 'agent-token:x' },
		conflicts: [{ path: 'workspace.json', kind: 'workspace', key: 'workspace' }], backup: { backedUpAt: now, divergedAt: now, divergedCommit: null },
		contentLostAt: now, contentResetAt: null, salvagedPath: null, mergePending: { commit: 'c'.repeat(40), targetBranch: 'main', since: now }, mergedCommit: null,
		mergeClaimCommit: 'd'.repeat(40), kind: 'merge-change-set', source: { branch: 'develop', commit: 'e'.repeat(40) }, createdAt: now, updatedAt: now,
		readyAt: now, restoredAt: null, closedAt: null, authors: [{ accountId: account.id, displayName: account.username, via: 'personal-token:y', categories: ['config'] }],
		changedPaths: ['workspace.json'], changedPathsAvailable: true, available: false, externalCommits: [{ commit: 'f'.repeat(40), paths: ['workspace.json'] }],
		reviewPaths: [{ path: 'workspace.json', category: 'config' }, { path: 'stray.txt', category: null }],
		overlaps: [{ changeSetId: '01970000-0000-7000-8000-0000000000bb', title: 'Another tweak', paths: ['workspace.json'] }],
	}
	const evaluation = {
		satisfied: false, writeSequence: 3, targetGeneration: 0, changedCategories: ['config'], unclassifiedPaths: ['stray.txt'],
		rules: { source: 'workspace', selfApproval: 'deny', distinctApprovers: true, lastValid: { commit: 'a'.repeat(40), recordedAt: now } },
		categories: [{ category: 'config', required: true, satisfied: false, conditions: [{ kind: 'role', count: 2, roleId: 'r1', roleName: 'Settings', unresolvedRoleId: 'r1', unresolvedReason: 'role_missing', eligible: [], filled: 0, satisfied: false }, { kind: 'permission', count: 1, roleId: null, roleName: null, unresolvedRoleId: null, unresolvedReason: null, eligible: [], filled: 0, satisfied: false }] }],
		approvals: [{ id: 'ap1', accountId: account.id, displayName: account.username, via: 'personal-token:y', writeSequence: 2, targetGeneration: 0, approvedAt: now, current: false, roles: [{ roleId: 'r1', roleName: 'Settings', currentRoleName: null, categories: [], selfAuthored: [], reason: 'stale' }] }],
		approvedBy: [], diagnostics: [{ code: 'approval.rules_from_last_valid', severity: 'warning', category: null, path: null, message: 'Rules come from the last valid settings.' }, { code: 'approval.category_unsatisfied', severity: 'error', category: 'config', path: null, message: 'config is not approved.' }],
	}
	const base = `**/api/projects/${server.project.slug}/change-sets/${FAKE_CHANGE_SET}`
	await page.route(base, route => route.request().method() === 'GET' ? route.fulfill({ json: { changeSet } }) : route.fallback())
	await page.route(`${base}/approvals`, route => route.request().method() === 'GET' ? route.fulfill({ json: { evaluation } }) : route.fallback())
	await page.route(`${base}/workspace`, route => route.request().method() === 'GET' ? route.fulfill({ json: { workspace: { state: 'invalid', revision: 'r', diagnostics: [{ code: 'workspace.invalid_settings', path: '/', message: 'Invalid.' }] } } }) : route.fallback())
	// 「改了什麼」：每種狀態和每種改法各一個節點，名稱是中文的資料；已經移除的節點顯示 ID。
	const node = (id: string, kind: string, status: string, extra: Record<string, unknown> = {}) => ({ id, kind, file: `semantic/${id}.json`, status, notesChanged: false, sourceChanged: false, reordered: false, ...extra })
	const nodes = [
		node('story-1', 'story', 'added'), node('feature-1', 'feature', 'modified', { hintsChanged: ['keyScenarios'] }), node('feature-2', 'feature', 'restored'),
		node('rule-1', 'rule', 'unchanged', { parent: 'feature-1', notesChanged: true, hintsChanged: ['decisionTableExample'], sourceChanged: true, reordered: true }),
		node('rule-2', 'rule', 'modified', { parent: 'feature-2', movedFrom: 'feature-1', notesChanged: true }),
		node('lifecycle-1', 'lifecycle', 'deleted'), node('noun-gone', 'noun', 'removed'), node('table-1', 'table', 'added'),
		// Asset 不算語意節點；同一個變更集新增又刪除的寫成「新增後又刪除」。
		{ ...node('asset-1', 'asset', 'added', { deleted: true }), file: 'assets/asset-1/asset.json' },
	]
	const outline = [
		{ kind: 'story', id: 'story-1', title: '審查變更集' },
		{ kind: 'feature', id: 'feature-1', title: '核准', rules: [{ id: 'rule-1', statement: '核准要看到最新的寫入' }] },
		{ kind: 'feature', id: 'feature-2', title: '合併', rules: [{ id: 'rule-2', statement: '作者不能自己核准' }] },
		{ kind: 'lifecycle', id: 'lifecycle-1', title: '變更集的狀態' },
	]
	await page.route(url => url.pathname.endsWith(`/change-sets/${FAKE_CHANGE_SET}/changes`), route => route.fulfill({ json: { changeSet: { id: FAKE_CHANGE_SET, writeSequence: 3, baseCommit: 'a'.repeat(40), headCommit: 'b'.repeat(40) }, base: 'a'.repeat(40), head: 'b'.repeat(40), nodes, total: nodes.length + 2 } }))
	await page.route(url => url.pathname.endsWith('/semantic') && url.searchParams.get('changeSetId') === FAKE_CHANGE_SET, route => route.fulfill({ json: { entries: outline, diagnostics: [] } }))
}

/** 固定的分支頁資料（分支名稱是資料）。 */
async function fakeBranches(page: Page): Promise<void> {
	await page.route(`**/api/projects/${server.project.slug}/branches`, route => route.fulfill({ json: {
		longLived: ['main', 'develop'],
		branches: [{ name: 'main', commit: 'a'.repeat(40), longLived: true }, { name: 'develop', commit: 'b'.repeat(40), longLived: true }, { name: 'feature/x', commit: 'c'.repeat(40), longLived: false }],
		pendingMerges: [{ id: 'p1', source: 'develop', target: 'main', sourceCommit: 'b'.repeat(40), mergeCommit: 'd'.repeat(40), since: new Date().toISOString() }],
	} }))
}

/** 固定的遠端備份（標題和名字是資料）。 */
async function fakeBackups(page: Page): Promise<void> {
	const base = { commit: 'e'.repeat(40), baseCommit: 'f'.repeat(40), authors: [], conflicts: [], source: null, createdBy: null, targetBranch: 'main' }
	await page.route(`**/api/projects/${server.project.slug}/change-sets/backups`, route => route.fulfill({ json: { backups: [
		{ ...base, id: '01970000-0000-7000-8000-0000000000e1', status: 'restorable', title: 'Tighten approvals', conflicts: ['workspace.json'], createdBy: { accountId: 'x', displayName: server.account.username, via: '' } },
		{ ...base, id: '01970000-0000-7000-8000-0000000000e2', status: 'restorable', title: 'Another tweak', source: { branch: 'develop', commit: 'b'.repeat(40) } },
		{ ...base, id: '01970000-0000-7000-8000-0000000000e3', status: 'open', title: 'Tighten approvals' },
		{ ...base, id: '01970000-0000-7000-8000-0000000000e4', status: 'invalid', title: null },
		{ ...base, id: '01970000-0000-7000-8000-0000000000e5', status: 'skipped', title: null, targetBranch: null },
	] } }))
}

const STEPS: readonly Step[] = [
	{ name: 'Projects', path: '/' },
	{ name: 'Project', path: '/projects/:project' },
	{ name: 'Project not found', path: '/projects/no-such-project' },
	// P0-18：專案設定和平台管理（這位 Owner 是專案管理，也是平台管理員）。
	{ name: 'Project members', path: '/projects/:project/members' },
	{ name: 'Project roles', path: '/projects/:project/roles' },
	{ name: 'Project role form', path: '/projects/:project/roles', act: async (page) => { await page.locator('[data-role-create]').click(); await page.locator('[data-role-form]').waitFor() } },
	{ name: 'Project tokens', path: '/projects/:project/tokens' },
	{ name: 'Project token form', path: '/projects/:project/tokens', act: async (page) => { await page.locator('[data-token-create]').click(); await page.locator('[data-token-form]').waitFor() } },
	{ name: 'Project connection', path: '/projects/:project/setup' },
	{ name: 'Project settings', path: '/projects/:project/settings' },
	{ name: 'Create project', path: '/new-project' },
	{ name: 'Platform accounts', path: '/admin/accounts' },
	{ name: 'Platform account form', path: '/admin/accounts', act: async (page) => { await page.locator('[data-account-create]').click(); await page.locator('[data-account-create-form]').waitFor() } },
	{ name: 'Platform projects', path: '/admin/projects' },
	{ name: 'Platform settings', path: '/admin/settings' },
	// P0-18：變更集的清單和詳細頁。詳細頁用固定的變更集（結果不明、自稱的 merge、衝突、提早提示、合併變更集都在畫面上）。
	{ name: 'Change sets', path: '/projects/:project/change-sets' },
	// P0-18：分支和遠端備份（固定的回答：分支、結果不明的分支合併、各種狀態的備份）。
	{ name: 'Branches', path: '/projects/:project/branches', before: fakeBranches },
	{ name: 'Remote backups', path: '/projects/:project/change-sets/backups', before: fakeBackups },
	{ name: 'Change set (unusual states)', path: `/projects/:project/change-sets/${FAKE_CHANGE_SET}`, before: fakeChangeSet },
	{ name: 'Change set abandon confirmation', path: `/projects/:project/change-sets/${FAKE_CHANGE_SET}`, before: fakeChangeSet, act: async (page) => { await page.locator('[data-change-set-more]').click(); await page.locator('[data-change-set-abandon]').click(); await page.getByRole('dialog').waitFor() } },
	{ name: 'Command palette', path: '/', act: async (page) => { await page.keyboard.press('ControlOrMeta+k') } },
	{ name: 'Keyboard shortcuts', path: '/', act: async (page) => { await page.keyboard.press('Shift+?'); await page.getByRole('dialog').waitFor() } },
	{ name: 'Unknown page', path: '/no-such-page' },
	{
		name: 'Projects · load failure',
		path: '/',
		before: refuse('**/api/projects', 500, { status: 'failed', code: 'persistence.invalid_json', message: 'The project list could not be read.', diagnostics: [{ code: 'persistence.invalid_json', path: '/', message: 'Unexpected token in JSON at position 12.' }] }),
	},
	{ name: 'Sign-in', path: '/login', signedOut: true },
]

beforeAll(async () => {
	server = await startWorkbenchServer({ ownerAdmin: true })
	browser = await chromium.launch({ headless: true })
	// 固定的變更集是資料（標題、分支、職責名稱、commit），和伺服器回答的資料一樣不算介面文字。
	corpus = [...await buildCorpus(), ...FAKE_CHANGE_SET_STRINGS].sort((left, right) => right.length - left.length)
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
				await page.goto(`${server.origin}${step.path.replace(':project', server.project.slug)}`, { waitUntil: 'networkidle' })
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
			const routes = ['/', `/projects/${server.project.slug}`]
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
