import { rm } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import type { JsonObject } from '../src/domain/validation'
import { FileNativePersistence } from '../src/persistence'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { createPasswordAccount, signIn, uniqueUsername, type TestAccount } from './support/accounts'
import { write } from './support/expressions'
import { createBareRepository, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { keyViewOf } from './support/lifecycle-elements'
import { createCurrentWorkspace } from './support/workspace-layout'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * Workbench 的語意規格畫面（W-03i1；P1-26）。驗收依據：P1-26「從大綱樹打開 Rule，看到它的錨點和決策表；矩陣能用 Feature 篩選；沒啟用的模組
 * 不顯示欄位；畫面上沒有籠統的『經過檢查』字樣」，11 §6〔共識：D116、D142、D264、D265、D312〕，名詞出現在大綱（D363）。
 *
 * 打真正的伺服器：平台管理員用本機的 bare repo 建立專案，main 上有一小份規格（和 platform-projects-semantic-views.test.ts 同一份形狀），
 * `dev` 是還沒有規格的長期分支。資料和接線（來源、權限、分頁）在 platform-projects-semantic-views.test.ts；這裡只看畫面。
 */

const rule = (alias: string, parent: string, statement: string, extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent, statement, ...extra } })
const scenario = (alias: string, title: string, demonstrates: readonly string[], extra: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: { title, when: ['使用者刷卡'], then: ['門打開'], demonstrates: [...demonstrates], ...extra } })

const DOOR = { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }
const ACCESS_TABLE: JsonObject = {
	key: 'access',
	inputs: ['role'],
	outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
	hitPolicy: 'unique',
	rules: [{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }],
}
/**
 * 門禁（Feature f）：r1 的 permission 錨點在門的 `open` 事件；r2 是決策表（角色 × 允許）；r3 的 invariant 錨點在門的 `opened` 狀態；r4 只有
 * 文字。訪客登記（Feature x）：x1 只有文字。Scenario s1 示範 r1（走門的 Lifecycle），s5 示範 r2（帶例子表）。Story st 的動機是門禁。
 */
const SEED: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
	{ op: 'create', kind: 'noun', alias: 'tmp:role', data: { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } } },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '誰能開門。' } },
	rule('tmp:r1', 'tmp:f', '只有住戶能開門。', { anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'permission' }] }),
	rule('tmp:r2', 'tmp:f', '管理員可以開門，訪客不行。', { decisionTable: ACCESS_TABLE }),
	rule('tmp:r3', 'tmp:f', '門開著時才回報可通過。', { anchors: [{ lifecycleId: 'tmp:door', state: 'opened', kind: 'invariant' }] }),
	rule('tmp:r4', 'tmp:f', '進出要留下紀錄。'),
	{ op: 'create', kind: 'feature', alias: 'tmp:x', data: { title: '訪客登記', summary: '訪客的資料。' } },
	rule('tmp:x1', 'tmp:x', '訪客要留下聯絡方式。'),
	scenario('tmp:s1', '住戶刷卡開門', ['tmp:r1'], { eventPath: { lifecycleId: 'tmp:door', events: ['open'] } }),
	scenario('tmp:s5', '依角色開門', ['tmp:r2'], { examples: { inputs: ['role'], expects: ['access.allowed'], rows: [
		{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'access.allowed': 'yes' } },
		{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'access.allowed': 'no' } },
	] } }),
	{ op: 'create', kind: 'story', alias: 'tmp:st', data: { title: '管好出入口', actor: '管理員', goal: '控制誰能進門', value: '辦公室安全', motivates: ['tmp:f'] } },
]

let server: WorkbenchServer
let browser: Browser
let admin: TestAccount
let remote: BareRepository
let slug: string
let engineHome: string
let ids: Readonly<Record<string, string>>

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	admin = { ...await createPasswordAccount({ home: server.home, admin: true }), nickname: 'admin' }
	engineHome = await makeDirectoryOutsideGit('specdesk-spec-browser-engine-')
	remote = await createBareRepository({ prepare: async (workTree) => {
		const engine = new FileNativePersistence({ worktreeRoot: workTree, dataDirectory: engineHome, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, collections: PRODUCT_RESOURCE_COLLECTIONS })
		await createCurrentWorkspace(engine, { branches: { longLived: ['main', 'dev'], changeSetTargets: ['main', 'dev'], branchMerges: [], defaultTarget: 'main', archive: 'main' } })
		git(workTree, 'add', '-A')
		git(workTree, 'commit', '-q', '-m', 'workspace')
		git(workTree, 'branch', 'dev')
		const result = await write(engine, SEED)
		ids = Object.fromEntries(Object.entries(result.aliases).map(([alias, id]) => [alias.slice(4), id]))
	} })
	// dev 停在還沒有規格的 commit。
	git(remote.workTree, 'push', '-q', 'origin', 'dev')
	slug = `sp-${uniqueUsername('s').slice(-6)}`
	expect((await api('POST', '/api/projects', { name: 'Spec screens', slug })).status).toBe(201)
	for (const [method, path, body] of [['PUT', 'repository', { remoteUrl: remote.path }], ['PUT', 'repository/credential', { kind: 'none' }], ['POST', 'repository/verify'], ['POST', 'repository/clone']] as const) {
		const response = await api(method, `/api/projects/${slug}/${path}`, body)
		expect(response.status, `${method} ${path}: ${await response.clone().text()}`).toBe(200)
	}
	// 另外拿 PM 職責：開變更集（預覽用）。
	const roles = await (await api('GET', `/api/projects/${slug}/roles`)).json() as { roles: { id: string; template: string | null }[] }
	const roleIds = roles.roles.filter(role => ['project-admin', 'project-settings', 'pm'].includes(role.template ?? '')).map(role => role.id)
	expect((await api('PATCH', `/api/projects/${slug}/members/${admin.id}`, { roleIds })).status).toBe(200)
}, 90_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
	await remote?.dispose()
	if (engineHome) await rm(engineHome, { recursive: true, force: true })
})

async function api(method: string, path: string, body?: unknown): Promise<Response> {
	const cookie = await signIn(server.origin, admin)
	return fetch(`${server.origin}${path}`, { method, headers: { cookie: `${cookie.name}=${cookie.value}`, origin: server.origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function signedIn(): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, admin)
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
	await context.addInitScript(() => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', 'en-US')
	})
	await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Lax' }])
	return { context, page: await context.newPage() }
}

async function close(context: BrowserContext, page: Page): Promise<void> {
	await page.unrouteAll({ behavior: 'ignoreErrors' })
	await context.close()
}

const go = (page: Page, path: string) => page.goto(`${server.origin}${path}`, { waitUntil: 'networkidle' })
const head = (branch: string) => git(remote.path, 'rev-parse', `refs/heads/${branch}`).trim()
/** 一組元素的某個屬性，照畫面上的順序。 */
const attributes = (page: Page, selector: string, name: string) => page.locator(selector).evaluateAll((items, attribute) => items.map(item => item.getAttribute(attribute)), name)
const search = (page: Page) => new URL(page.url()).searchParams
/** 一行只有一個籠統的字（「Checked」「Verified」「Passed」），沒寫檢查了什麼（D265）。 */
const GENERIC_CHECK = /^\s*(?:checked|verified|validated|passed|ok)\s*$/imu

describe('semantic spec screens in the Workbench (P1-26, 11 §6)', () => {
	it('opens a Rule from the outline tree and shows its anchors, its decision table and what it relates to', async () => {
		const { context, page } = await signedIn()
		try {
			await go(page, `/projects/${slug}`)
			await page.locator(`[data-project-tabs] a[href="/projects/${slug}/spec"]`).click()
			await page.locator('[data-spec-outline]').waitFor({ timeout: 15_000 })
			// 沒有指定來源時是新變更集的預設目標分支（這裡是 main，不是照名稱排第一的 dev）；畫面寫出看的是哪一份和它的 commit（D83、D84）。
			expect(await page.locator('[data-spec-source]').getAttribute('data-spec-source-kind')).toBe('branch')
			expect((await page.locator('[data-spec-source-branch]').innerText()).trim()).toBe('main')
			expect((await page.locator('[data-spec-source-commit]').innerText()).trim()).toBe(head('main').slice(0, 8))
			// 大綱樹：Story → Feature → Rule，Scenario 在它示範的 Rule 底下；沒有 Story 的 Feature、名詞和 Lifecycle 各自一組（11 §6、D363）。
			const story = page.locator(`[data-spec-outline-story="${ids.st}"]`)
			expect(await story.locator('[data-spec-outline-feature]').evaluateAll(items => items.map(item => item.getAttribute('data-spec-outline-feature')))).toEqual([ids.f])
			expect(await story.locator(`[data-spec-outline-feature="${ids.f}"] [data-spec-outline-rule]`).evaluateAll(items => items.map(item => item.getAttribute('data-spec-outline-rule')))).toEqual([ids.r1, ids.r2, ids.r3, ids.r4])
			expect(await story.locator(`[data-spec-outline-rule="${ids.r1}"] [data-spec-outline-kind="scenario"]`).evaluateAll(items => items.map(item => item.getAttribute('data-spec-outline-node')))).toEqual([ids.s1])
			expect(await attributes(page, '[data-spec-outline-group="features"] [data-spec-outline-feature]', 'data-spec-outline-feature')).toEqual([ids.x])
			expect(await page.locator(`[data-spec-outline-group="nouns"] [data-spec-outline-node="${ids.role}"]`).innerText()).toContain('角色')
			expect(await page.locator(`[data-spec-outline-group="lifecycles"] [data-spec-outline-node="${ids.door}"]`).innerText()).toContain('門')
			// 收合再展開一個 Feature。
			await story.locator(`[data-spec-outline-toggle="${ids.f}"]`).click()
			await expect.poll(() => story.locator('[data-spec-outline-rule]').count()).toBe(0)
			await story.locator(`[data-spec-outline-toggle="${ids.f}"]`).click()
			await story.locator(`[data-spec-outline-rule="${ids.r1}"]`).waitFor()

			// 打開 r1：錨點（種類、Lifecycle、顯示字串）。
			await page.locator(`[data-spec-outline-node="${ids.r1}"]`).first().click()
			const node = page.locator(`[data-spec-node][data-spec-node-id="${ids.r1}"]`)
			await node.waitFor({ timeout: 15_000 })
			expect(search(page).get('node')).toBe(ids.r1)
			expect(await node.locator('[data-spec-node-heading]').innerText()).toContain('只有住戶能開門。')
			expect(await attributes(page, '[data-spec-anchor]', 'data-spec-anchor-kind')).toEqual(['permission'])
			expect((await node.locator('[data-spec-anchor] [data-spec-anchor-display]').innerText()).trim()).toBe('open')
			expect(await node.locator('[data-spec-anchor]').innerText()).toContain('門')
			expect(await page.locator(`[data-spec-outline-node="${ids.r1}"]`).first().getAttribute('aria-current')).toBe('true')
			// 局部關聯圖：一層是它的 Feature、錨定的 Lifecycle、示範它的 Scenario；兩層多出 Feature 另外連到的節點（D142）。
			const relations = page.locator('[data-spec-relations]')
			await relations.locator('[data-spec-relations-list]').waitFor({ timeout: 15_000 })
			const near = await attributes(page, '[data-spec-relations-node]', 'data-spec-relations-node')
			expect([...near].sort()).toEqual([ids.f, ids.door, ids.s1].sort())
			expect(await relations.locator('[data-spec-relations-point]').count()).toBe(4)
			await relations.locator('[data-spec-relations-depth="2"]').click()
			await relations.locator(`[data-spec-relations-node="${ids.st}"]`).waitFor({ timeout: 15_000 })
			expect(await relations.locator(`[data-spec-relations-node="${ids.st}"]`).getAttribute('data-spec-relations-distance')).toBe('2')

			// 打開 r2：決策表照輸入欄、輸出欄、每一列排出來。
			await page.locator(`[data-spec-outline-node="${ids.r2}"]`).first().click()
			const table = page.locator(`[data-spec-node][data-spec-node-id="${ids.r2}"] [data-spec-decision-table]`)
			await table.waitFor({ timeout: 15_000 })
			expect((await table.locator('[data-spec-table-input] bdi').allInnerTexts()).map(text => text.trim())).toEqual(['role'])
			expect((await table.locator('[data-spec-table-output] bdi').allInnerTexts()).map(text => text.trim())).toEqual(['allowed'])
			const rows = (await table.locator('[data-spec-table-row]').allInnerTexts()).map(text => text.split(/\s+/u).filter(Boolean))
			expect(rows).toEqual([['admin', 'admin', 'yes'], ['guest', 'guest', 'no']])
			// 從節點走到別的節點：r2 的 Scenario。
			await page.locator(`[data-spec-node] [data-spec-node-link="${ids.s5}"]`).first().click()
			await page.locator(`[data-spec-node][data-spec-node-id="${ids.s5}"] [data-spec-steps]`).waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-spec-page]').innerText()).not.toMatch(GENERIC_CHECK)
		}
		finally { await close(context, page) }
	}, 180_000)

	it('shows the traceability matrix with only the Scenario and Lifecycle columns, kind and level apart, and filters by Feature', async () => {
		const { context, page } = await signedIn()
		try {
			await go(page, `/projects/${slug}/spec`)
			await page.locator('[data-spec-view="matrix"]').click()
			const matrix = page.locator('[data-spec-matrix]')
			await matrix.locator('[data-spec-matrix-row]').first().waitFor({ timeout: 15_000 })
			expect(search(page).get('view')).toBe('matrix')
			// 沒啟用的模組沒有欄（D46）：第一階段只有 Scenario 和 Lifecycle。
			expect(await attributes(page, '[data-spec-matrix-column]', 'data-spec-matrix-column')).toEqual(['rule', 'evidence', 'scenario', 'lifecycle'])
			expect(await attributes(page, '[data-spec-matrix-row]', 'data-spec-matrix-row')).toEqual([ids.r1, ids.r2, ids.r3, ids.r4, ids.x1])
			expect(await attributes(page, '[data-spec-matrix-row]', 'data-spec-matrix-status')).toEqual(['covered', 'covered', 'covered', 'gap', 'gap'])
			expect(await matrix.locator('[data-spec-matrix-summary]').innerText()).toContain('Rules: 5 · With a basis: 3 · Gaps: 2')
			// 依據的種類和證據層級是兩個分開的標示（D312）。
			const r2 = matrix.locator(`[data-spec-matrix-row="${ids.r2}"]`)
			expect(await r2.locator('[data-spec-evidence-kind]').evaluateAll(items => items.map(item => item.getAttribute('data-spec-evidence-kind')))).toEqual(['scenario', 'decision_table'])
			expect(await r2.locator('[data-spec-evidence-level]').evaluateAll(items => items.map(item => item.getAttribute('data-spec-evidence-level')))).toEqual(['examples', 'proved'])
			expect((await r2.locator('[data-spec-evidence-kind="decision_table"]').innerText()).trim()).toBe('Decision table')
			expect((await r2.locator('[data-spec-evidence-level="proved"]').innerText()).trim()).toBe('Level: proved')
			// 空格就是缺口。
			expect(await matrix.locator('[data-spec-matrix-gap]').count()).toBe(2)
			expect(await matrix.locator(`[data-spec-matrix-row="${ids.r4}"] [data-spec-evidence]`).count()).toBe(0)
			// permission 錨點的事件可達不是依據，另外寫出來；每個檢查標示寫的是實際檢查了什麼（D264、D265）。
			const r1 = matrix.locator(`[data-spec-matrix-row="${ids.r1}"]`)
			expect(await r1.locator('[data-spec-anchor-status]').getAttribute('data-spec-anchor-status')).toBe('event_reachable')
			expect(await r1.locator('[data-spec-matrix-cell="lifecycle"]').innerText()).toContain('Event reachable (not a basis)')
			// Lifecycle 格的檢查標示就寫在那一格裡（11 §6），不是只收在「檢查的細節」。
			expect((await r1.locator('[data-spec-matrix-cell="lifecycle"] [data-spec-mark="anchored_event_on_derived_path"]').innerText()).trim()).toBe('The anchored event appears on a derived path')
			expect((await r1.locator('[data-spec-matrix-cell="scenario"] [data-spec-mark="event_path_replay"]').innerText()).trim()).toBe('The event path replayed on the Lifecycle')
			const marks = await matrix.locator('[data-spec-mark]').allInnerTexts()
			expect(marks.length).toBeGreaterThan(0)
			for (const mark of marks) expect(mark.trim().split(/\s+/u).length, mark).toBeGreaterThan(3)
			expect(await page.locator('[data-spec-page]').innerText()).not.toMatch(GENERIC_CHECK)

			// 用 Feature 篩選：只剩那個 Feature 的 Rule，網址帶著篩選。
			await matrix.locator('[data-spec-matrix-filter]').click()
			await page.getByRole('option', { name: '訪客登記', exact: true }).click()
			await expect.poll(() => attributes(page, '[data-spec-matrix-row]', 'data-spec-matrix-row'), { timeout: 15_000 }).toEqual([ids.x1])
			expect(search(page).get('feature')).toBe(ids.x)
			expect(await matrix.locator('[data-spec-matrix-summary]').innerText()).toContain('Whole Workspace. Rules: 5 · With a basis: 3 · Gaps: 2')
			await matrix.locator('[data-spec-matrix-filter]').click()
			await page.getByRole('option', { name: 'All features', exact: true }).click()
			await expect.poll(() => page.locator('[data-spec-matrix-row]').count(), { timeout: 15_000 }).toBe(5)
			expect(search(page).has('feature')).toBe(false)
			// 篩選放在網址上：直接打開帶篩選的連結。
			await go(page, `/projects/${slug}/spec?view=matrix&feature=${ids.f}`)
			await expect.poll(() => attributes(page, '[data-spec-matrix-row]', 'data-spec-matrix-row'), { timeout: 15_000 }).toEqual([ids.r1, ids.r2, ids.r3, ids.r4])
			// 從矩陣走到 Rule 的節點檢視。
			await page.locator(`[data-spec-matrix-rule-link="${ids.r3}"]`).click()
			// 節點檢視的外框先出現，內容讀到才有：等錨點出來再看。
			await page.locator(`[data-spec-node][data-spec-node-id="${ids.r3}"] [data-spec-anchor]`).first().waitFor({ timeout: 15_000 })
			expect(await attributes(page, '[data-spec-anchor]', 'data-spec-anchor-kind')).toEqual(['invariant'])
		}
		finally { await close(context, page) }
	}, 180_000)

	it('reads another long-lived branch and previews an open change set', async () => {
		const { context, page } = await signedIn()
		try {
			// dev 還沒有規格：大綱是空的，寫出來。
			await go(page, `/projects/${slug}/spec`)
			await page.locator('[data-spec-outline]').waitFor({ timeout: 15_000 })
			await page.locator('[data-spec-source-branch]').click()
			await page.getByRole('option', { name: 'dev', exact: true }).click()
			await page.locator('[data-spec-outline-empty]').waitFor({ timeout: 15_000 })
			expect(search(page).get('branch')).toBe('dev')
			expect((await page.locator('[data-spec-source-commit]').innerText()).trim()).toBe(head('dev').slice(0, 8))

			// 開啟中的變更集：詳細頁有「預覽規格」，進去看的是變更集的內容。
			const opened = await api('POST', `/api/projects/${slug}/change-sets`, { title: 'Door rules' })
			expect(opened.status, await opened.clone().text()).toBe(201)
			const changeSetId = (await opened.json() as { changeSet: { id: string } }).changeSet.id
			await go(page, `/projects/${slug}/change-sets/${changeSetId}`)
			await page.locator('[data-change-set-spec-preview]').click()
			await page.locator('[data-spec-outline]').waitFor({ timeout: 15_000 })
			expect(search(page).get('changeSetId')).toBe(changeSetId)
			expect(await page.locator('[data-spec-source]').getAttribute('data-spec-source-kind')).toBe('change-set')
			expect(await page.locator('[data-spec-source-change-set]').innerText()).toContain('Door rules')
			await page.locator(`[data-spec-outline-story="${ids.st}"] [data-spec-outline-rule="${ids.r4}"]`).waitFor({ timeout: 15_000 })
			// 預覽裡的連結留在預覽裡。
			await page.locator(`[data-spec-outline-node="${ids.r4}"]`).first().click()
			await page.locator(`[data-spec-node][data-spec-node-id="${ids.r4}"]`).waitFor({ timeout: 15_000 })
			expect(search(page).get('changeSetId')).toBe(changeSetId)
			await page.locator('[data-spec-source-back]').click()
			await page.waitForURL(url => url.pathname.endsWith(`/change-sets/${changeSetId}`), { timeout: 15_000 })
		}
		finally { await close(context, page) }
	}, 180_000)

	it('shows only what the current query read: no rows of the previous filter while the next one loads or fails, no late or newer-commit page appended', async () => {
		const { context, page } = await signedIn()
		try {
			// 控制矩陣的讀取：第一頁可以擋住、換成失敗，或假裝還有下一頁；下一頁擋到放行為止，內容是一列畫面上沒有的 Rule。
			type Matrix = { rows: { rule: { id: string } }[]; gitCommit: string; [key: string]: unknown }
			const LATE = '01a2755a-0000-7000-8000-00000000beef'
			const control: { hold?: Promise<void>; fail?: string; more: boolean; pageGate: Promise<void>; pageCommit?: string } = { more: false, pageGate: Promise.resolve() }
			await page.route(url => url.pathname === `/api/projects/${slug}/semantic/traceability`, async (route) => {
				const url = new URL(route.request().url())
				const feature = url.searchParams.get('feature')
				if (url.searchParams.get('offset') !== '0') {
					await control.pageGate
					url.searchParams.set('offset', '0')
					const response = await route.fetch({ url: url.toString() })
					const body = await response.json() as Matrix
					const rest: Record<string, unknown> = { ...body }
					delete rest.nextOffset
					await route.fulfill({ response, json: { ...rest, rows: [{ ...body.rows[0]!, rule: { ...body.rows[0]!.rule, id: LATE } }], ...(control.pageCommit ? { gitCommit: control.pageCommit } : {}) } })
					return
				}
				if (feature !== null && feature === control.fail) {
					await route.fulfill({ status: 404, json: { code: 'semantic.node_not_found', message: 'No such Feature in this source.' } })
					return
				}
				if (feature === ids.x && control.hold) await control.hold
				const response = await route.fetch()
				const body = await response.json() as Matrix
				await route.fulfill({ response, json: control.more ? { ...body, nextOffset: 100, total: body.rows.length + 1 } : body })
			})
			await go(page, `/projects/${slug}/spec?view=matrix`)
			const matrix = page.locator('[data-spec-matrix]')
			const shown = () => attributes(page, '[data-spec-matrix-row]', 'data-spec-matrix-row')
			const pick = async (name: string) => {
				await matrix.locator('[data-spec-matrix-filter]').click()
				await page.getByRole('option', { name, exact: true }).click()
			}
			const everything = [ids.r1, ids.r2, ids.r3, ids.r4, ids.x1]
			const doors = [ids.r1, ids.r2, ids.r3, ids.r4]
			await expect.poll(shown, { timeout: 15_000 }).toEqual(everything)

			// 換了篩選、新的還沒讀回來：上一個篩選的列和摘要不留在畫面上；讀回來才顯示。
			let release = (): void => {}
			control.hold = new Promise<void>((resolve) => { release = resolve })
			await pick('訪客登記')
			await expect.poll(shown, { timeout: 15_000 }).toEqual([])
			expect(await matrix.locator('[data-spec-matrix-summary]').count()).toBe(0)
			expect(await matrix.locator('[data-load-error]').count()).toBe(0)
			release()
			await expect.poll(shown, { timeout: 15_000 }).toEqual([ids.x1])
			delete control.hold

			// 這個篩選讀取失敗：寫出錯誤，不拿別的篩選的列來顯示；篩選的選單還在，可以換回去。
			await pick('All features')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(everything)
			control.fail = ids.x!
			await pick('訪客登記')
			await matrix.locator('[data-load-error]').waitFor({ timeout: 15_000 })
			expect(await shown()).toEqual([])
			delete control.fail
			await pick('All features')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(everything)
			expect(await matrix.locator('[data-load-error]').count()).toBe(0)

			// 按了「載入更多」、還沒回來就換篩選：晚回來的那一頁不接到新的篩選後面。
			control.more = true
			await pick('門禁')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(doors)
			let releasePage = (): void => {}
			control.pageGate = new Promise<void>((resolve) => { releasePage = resolve })
			await matrix.locator('[data-spec-matrix-more]').click()
			control.more = false
			await pick('All features')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(everything)
			const late = page.waitForResponse(response => new URL(response.url()).searchParams.get('offset') === '100', { timeout: 15_000 })
			releasePage()
			await late
			await page.waitForTimeout(600)
			expect(await shown()).toEqual(everything)

			// 下一頁讀到的是另一個 commit（來源在兩頁之間往前走了）：不接上去，整份從第一頁重讀。
			control.more = true
			control.pageGate = Promise.resolve()
			control.pageCommit = 'f'.repeat(40)
			await pick('門禁')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(doors)
			const reread = page.waitForResponse((response) => {
				const url = new URL(response.url())
				return url.pathname.endsWith('/semantic/traceability') && url.searchParams.get('offset') === '0'
			}, { timeout: 15_000 })
			await matrix.locator('[data-spec-matrix-more]').click()
			await reread
			await page.waitForTimeout(600)
			expect(await shown()).toEqual(doors)
			// 同一個 commit 的下一頁照常接在後面。
			delete control.pageCommit
			await matrix.locator('[data-spec-matrix-more]').click()
			await expect.poll(shown, { timeout: 15_000 }).toEqual([...doors, LATE])

			// 一打開就是讀不到的篩選（例如連結裡的 Feature 後來不在了）：還沒讀到任何一份，篩選的選單也在，可以換回全部。
			control.more = false
			control.fail = ids.x!
			await go(page, `/projects/${slug}/spec?view=matrix&feature=${ids.x}`)
			await matrix.locator('[data-load-error]').waitFor({ timeout: 15_000 })
			expect(await shown()).toEqual([])
			delete control.fail
			await pick('All features')
			await expect.poll(shown, { timeout: 15_000 }).toEqual(everything)
			expect(search(page).has('feature')).toBe(false)
		}
		finally { await close(context, page) }
	}, 180_000)

	it('writes the commit that is on screen: when a panel reads a newer commit than the outline, the outline is read again', async () => {
		const { context, page } = await signedIn()
		try {
			// 來源「往前走了」之後，每一個讀取回來的 commit 都換成新的那一個；大綱的讀取可以換成失敗。
			let moved: string | undefined
			let outlineFails = false
			await page.route(url => url.pathname === `/api/projects/${slug}/semantic` || url.pathname.startsWith(`/api/projects/${slug}/semantic/`), async (route) => {
				if (outlineFails && new URL(route.request().url()).pathname === `/api/projects/${slug}/semantic`) {
					await route.fulfill({ status: 409, json: { code: 'semantic.source_unavailable', message: 'The source cannot be read right now.' } })
					return
				}
				if (moved === undefined) {
					await route.fallback()
					return
				}
				const response = await route.fetch()
				if (!response.ok()) {
					await route.fulfill({ response })
					return
				}
				await route.fulfill({ response, json: { ...await response.json() as Record<string, unknown>, gitCommit: moved } })
			})
			const MOVED = 'f'.repeat(40)
			await go(page, `/projects/${slug}/spec`)
			await page.locator('[data-spec-outline]').waitFor({ timeout: 15_000 })
			const commit = async () => (await page.locator('[data-spec-source-commit]').innerText()).trim()
			expect(await commit()).toBe(head('main').slice(0, 8))
			// 打開一個節點：節點讀到的是新的 commit，大綱跟著重讀，畫面寫的 commit 就是節點顯示的那一個。
			moved = MOVED
			await page.locator(`[data-spec-outline-node="${ids.r1}"]`).first().click()
			await page.locator(`[data-spec-node][data-spec-node-id="${ids.r1}"] [data-spec-anchor]`).first().waitFor({ timeout: 15_000 })
			await expect.poll(commit, { timeout: 15_000 }).toBe(MOVED.slice(0, 8))
			// 大綱還在，節點也還開著。
			expect(await page.locator(`[data-spec-outline-node="${ids.r1}"]`).first().getAttribute('aria-current')).toBe('true')
			await page.locator('[data-spec-relations-list]').waitFor({ timeout: 15_000 })

			// 來源又往前走，這次大綱重讀失敗：寫出錯誤，已經讀到的大綱和打開的節點都還在；重試成功後 commit 跟上。
			const AGAIN = 'e'.repeat(40)
			moved = AGAIN
			outlineFails = true
			await page.locator(`[data-spec-outline-node="${ids.r3}"]`).first().click()
			await page.locator(`[data-spec-node][data-spec-node-id="${ids.r3}"] [data-spec-anchor]`).first().waitFor({ timeout: 15_000 })
			await page.locator('[data-spec-outline-error]').waitFor({ timeout: 15_000 })
			expect(await page.locator(`[data-spec-outline-node="${ids.r3}"]`).first().getAttribute('aria-current')).toBe('true')
			expect(await attributes(page, '[data-spec-anchor]', 'data-spec-anchor-kind')).toEqual(['invariant'])
			expect(await commit()).toBe(MOVED.slice(0, 8))
			outlineFails = false
			await page.locator('[data-spec-outline-error]').getByRole('button', { name: 'Retry', exact: true }).click()
			await expect.poll(commit, { timeout: 15_000 }).toBe(AGAIN.slice(0, 8))
			expect(await page.locator('[data-spec-outline-error]').count()).toBe(0)
			expect(await page.locator(`[data-spec-node][data-spec-node-id="${ids.r3}"] [data-spec-anchor]`).count()).toBe(1)

			// 矩陣檢視也一樣：矩陣讀到更新的 commit、大綱重讀失敗時，錯誤寫在畫面上（不會默默留著舊的 commit），重試之後跟上。
			const THIRD = 'd'.repeat(40)
			moved = THIRD
			outlineFails = true
			await page.locator('[data-spec-view="matrix"]').click()
			await page.locator('[data-spec-matrix-row]').first().waitFor({ timeout: 15_000 })
			await page.locator('[data-spec-outline-error]').waitFor({ timeout: 15_000 })
			expect(await commit()).toBe(AGAIN.slice(0, 8))
			expect(await page.locator('[data-spec-matrix-row]').count()).toBe(5)
			outlineFails = false
			await page.locator('[data-spec-outline-error]').getByRole('button', { name: 'Retry', exact: true }).click()
			await expect.poll(commit, { timeout: 15_000 }).toBe(THIRD.slice(0, 8))
			expect(await page.locator('[data-spec-outline-error]').count()).toBe(0)
			expect(await page.locator('[data-spec-matrix-row]').count()).toBe(5)
		}
		finally { await close(context, page) }
	}, 180_000)
})
