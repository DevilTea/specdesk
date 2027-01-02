import { rm } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright'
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
 * 語意規格分頁上的節點留言串（D422；P1-31）。驗收依據：docs/plan/phase-1.md 結束條件 2 第 3 步裡人的步驟在 Workbench 完成——在語意規格
 * 分頁「在這個節點上開留言串」（阻擋性），Agent 標成 ready，人 resolve 並記錄 Decision；Scenario 可以選例子表的一列（`{ node, row }`）。
 * 27 §1（留言串不綁分支）、27 §3（錨點）、27 §4（Decision）、18 §2（長期分支上的阻擋性留言串擋交接）。
 *
 * 只在 SQLite 跑（D430：畫面上的步驟只在 SQLite 的瀏覽器測試）；同一個流程在兩種資料庫上用 HTTP 和 MCP 跑的是
 * tests/platform-projects-phase1-acceptance.test.ts。打真正的伺服器（打包後的 Nitro），main 上有一小份規格；Agent 的步驟用專案管理發的
 * Agent token 打同一組 HTTP 端點。等待都等畫面上的狀態，不用固定的延遲。
 */

const DOOR = { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }
const ACCESS_TABLE: JsonObject = {
	key: 'access',
	inputs: ['role'],
	outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
	hitPolicy: 'unique',
	rules: [{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }],
}
/**
 * 門禁（Feature f）：r1 的 permission 錨點在門的 `open` 事件；r2 是決策表。Scenario s2 示範 r2，例子表兩列。Scenario s3 也示範 r2，
 * 「訪客」那一列的預期值和決策表不一致（已知矛盾 `example.mismatch`，Decision 種類的表單用，Issue #264）。
 */
const SEED: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
	{ op: 'create', kind: 'noun', alias: 'tmp:role', data: { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } } },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '誰能開門。' } },
	{ op: 'create', kind: 'rule', alias: 'tmp:r1', data: { parent: 'tmp:f', statement: '只有住戶能開門。', anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'permission' }] } },
	{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: 'tmp:f', statement: '管理員可以開門，訪客不行。', decisionTable: ACCESS_TABLE } },
	{ op: 'create', kind: 'scenario', alias: 'tmp:s2', data: { title: '依角色開門', when: ['使用者刷卡'], then: ['門打開'], demonstrates: ['tmp:r2'], examples: { inputs: ['role'], expects: ['access.allowed'], rows: [
		{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'access.allowed': 'yes' } },
		{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'access.allowed': 'no' } },
	] } } },
	{ op: 'create', kind: 'scenario', alias: 'tmp:s3', data: { title: '訪客也能開門？', when: ['使用者刷卡'], then: ['門打開'], demonstrates: ['tmp:r2'], examples: { inputs: ['role'], expects: ['access.allowed'], rows: [
		{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'access.allowed': 'yes' } },
		{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'access.allowed': 'yes' } },
	] } } },
]

let server: WorkbenchServer
let browser: Browser
let admin: TestAccount
let remote: BareRepository
let slug: string
let engineHome: string
let ids: Readonly<Record<string, string>>
let agentToken: string

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	admin = { ...await createPasswordAccount({ home: server.home, admin: true }), nickname: 'admin' }
	engineHome = await makeDirectoryOutsideGit('specdesk-spec-threads-engine-')
	remote = await createBareRepository({ prepare: async (workTree) => {
		const engine = new FileNativePersistence({ worktreeRoot: workTree, dataDirectory: engineHome, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, collections: PRODUCT_RESOURCE_COLLECTIONS })
		await createCurrentWorkspace(engine, { branches: { longLived: ['main'], changeSetTargets: ['main'], branchMerges: [], defaultTarget: 'main', archive: 'main' } })
		git(workTree, 'add', '-A')
		git(workTree, 'commit', '-q', '-m', 'workspace')
		const result = await write(engine, SEED)
		ids = Object.fromEntries(Object.entries(result.aliases).map(([alias, id]) => [alias.slice(4), id]))
	} })
	slug = `st-${uniqueUsername('s').slice(-6)}`
	expect((await api('POST', '/api/projects', { name: 'Spec threads', slug })).status).toBe(201)
	for (const [method, path, body] of [['PUT', 'repository', { remoteUrl: remote.path }], ['PUT', 'repository/credential', { kind: 'none' }], ['POST', 'repository/verify'], ['POST', 'repository/clone']] as const) {
		const response = await api(method, `/api/projects/${slug}/${path}`, body)
		expect(response.status, `${method} ${path}: ${await response.clone().text()}`).toBe(200)
	}
	// 另外拿 PM 職責：定案語意分類的留言串（`semantic.finalize`）。
	const roles = await (await api('GET', `/api/projects/${slug}/roles`)).json() as { roles: { id: string; template: string | null }[] }
	const roleIds = roles.roles.filter(role => ['project-admin', 'project-settings', 'pm'].includes(role.template ?? '')).map(role => role.id)
	expect((await api('PATCH', `/api/projects/${slug}/members/${admin.id}`, { roleIds })).status).toBe(200)
	// Agent 用專案管理發的 Agent token（D20）。
	const token = await api('POST', `/api/projects/${slug}/tokens`, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['semantic.write'] })
	expect(token.status, await token.clone().text()).toBe(201)
	agentToken = (await token.json() as { secret: string }).secret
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
		// 既有的斷言看的是作者模式的完整內容；閱讀模式另外測。
		// 這段在每次載入頁面時都會跑：只在還沒選過時設定，測試裡切換的選擇才留得住（重新載入、打開別的節點）。
		if (localStorage.getItem('specdesk.workbench.specMode') === null) localStorage.setItem('specdesk.workbench.specMode', 'author')
	})
	await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Lax' }])
	return { context, page: await context.newPage() }
}

async function close(context: BrowserContext, page: Page): Promise<void> {
	await page.unrouteAll({ behavior: 'ignoreErrors' })
	await context.close()
}

const go = (page: Page, path: string) => page.goto(`${server.origin}${path}`, { waitUntil: 'networkidle' })
/** 確認的對話框（留言串面板本身在側邊的 dialog 裡，確認框是最後開的那一個）。 */
const dialog = (page: Page) => page.getByRole('dialog').last()
const head = (branch: string) => git(remote.path, 'rev-parse', `refs/heads/${branch}`).trim()
/**
 * 打開一個節點（沒給變更集時看 main，給了時看那個變更集的預覽），按節點標題旁的 pin（給了列時按那一列的 pin），等側邊的留言串面板出來
 * （D435 (7)）。
 */
async function openNode(page: Page, id: string, changeSetId?: string, row?: string): Promise<Locator> {
	await go(page, `/projects/${slug}/spec?node=${id}${changeSetId ? `&changeSetId=${changeSetId}` : ''}`)
	const node = page.locator(`[data-spec-node][data-spec-node-id="${id}"]`)
	await node.locator('[data-spec-node-heading]').waitFor({ timeout: 15_000 })
	const pin = node.locator(`[data-spec-thread-pin="${row ?? 'node'}"]`)
	await pin.waitFor({ timeout: 15_000 })
	await pin.click()
	const panel = page.locator('[data-review-threads-panel]')
	await panel.waitFor({ timeout: 15_000 })
	return panel
}
const pinCount = async (page: Page, id: string, target: string) => page.locator(`[data-spec-node][data-spec-node-id="${id}"] [data-spec-thread-pin="${target}"]`).getAttribute('data-spec-thread-pin-count')
type Thread = { id: string; state: string; blocking: boolean; anchor: Record<string, string>; changeSetId: string | null; openedOn: Record<string, string>; messageCount: number; decision: { body: string; kind?: string; binds?: { node: string; row?: string; digest: string }[]; finding?: { code: string; node: string; path: string } } | null }
async function threadsOn(nodeId: string): Promise<Thread[]> {
	const response = await api('GET', `/api/projects/${slug}/review-threads?anchorKind=node&anchorId=${nodeId}`)
	expect(response.status, await response.clone().text()).toBe(200)
	return (await response.json() as { threads: Thread[] }).threads
}

type ToolResult = { node: { data: Record<string, unknown> }; resource: { revision: string } }
/** Agent 用 MCP 寫變更集（和 tests/workbench-impact-browser.test.ts 相同的做法）。 */
async function mcp(name: string, args: unknown): Promise<ToolResult> {
	const response = await fetch(`${server.origin}/projects/${slug}/mcp`, { method: 'POST', headers: { 'authorization': `Bearer ${agentToken}`, 'accept': 'application/json, text/event-stream', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
	const text = await response.text()
	const data = text.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? text
	return (JSON.parse(data) as { result: { structuredContent: ToolResult } }).result.structuredContent
}

describe('threads on a node in the semantic spec tab (D422; phase 1 exit condition 2, step 3)', () => {
	it('opens a blocking thread on a Rule in an open change set, shows the Agent marking it ready, and resolves it with a Decision', async () => {
		// 第 3 步：人在變更集的預覽上開阻擋性的串，擋這個變更集的 merge（27 §3）。
		const created = await api('POST', `/api/projects/${slug}/change-sets`, { title: 'Door access' })
		expect(created.status, await created.clone().text()).toBe(201)
		const changeSetId = (await created.json() as { changeSet: { id: string } }).changeSet.id
		const mainBefore = head('main')
		const { context, page } = await signedIn()
		try {
			const panel = await openNode(page, ids.r1!, changeSetId)
			await panel.locator('[data-threads-empty]').waitFor({ timeout: 15_000 })
			expect((await panel.locator('[data-threads-heading]').innerText()).trim()).toBe('Review threads on this node')
			// Rule 沒有例子表：不給選對象。
			expect(await panel.locator('[data-thread-open-where]').count()).toBe(0)
			const form = panel.locator('[data-thread-open-form]')
			expect(await form.innerText()).toContain('Open a thread on this node')
			expect(await form.innerText()).toContain('The thread is about this node as it is in this change set preview.')
			// 人開的預設是阻擋性（D126），在變更集上擋 merge。
			expect(await panel.locator('[data-thread-open-blocking] [data-choice="blocking"]').getAttribute('aria-pressed')).toBe('true')
			expect(await form.innerText()).toContain('Until it is resolved or dismissed, this change set cannot be merged.')
			await panel.locator('[data-thread-open-body]').fill('Does “resident” include tenants?')
			await panel.locator('[data-thread-open-submit]').click()
			const item = panel.locator('[data-review-thread]')
			await item.waitFor({ timeout: 15_000 })
			const [opened] = await threadsOn(ids.r1!)
			// 錨定在節點上，開在變更集的預覽上：屬於這個變更集（27 §1、D126）。
			expect(opened).toMatchObject({ state: 'open', blocking: true, anchor: { node: ids.r1 }, changeSetId, openedOn: { changeSetId }, messageCount: 1 })
			expect(await item.getAttribute('data-review-thread')).toBe(opened!.id)
			expect(await item.getAttribute('data-thread-blocking')).toBe('true')
			// 關掉側邊，節點標題旁的 pin 寫出還開著的串有幾串（D435 (7)）。
			await page.keyboard.press('Escape')
			await panel.waitFor({ state: 'detached' })
			await expect.poll(() => pinCount(page, ids.r1!, 'node'), { timeout: 15_000 }).toBe('1')

			// Agent 標成 ready（Agent token 打同一個端點）；重新整理之後看得到。
			const marked = await fetch(`${server.origin}/api/projects/${slug}/review-threads/${opened!.id}/ready`, { method: 'POST', headers: { 'authorization': `Bearer ${agentToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ body: 'Tenants are included now.' }) })
			expect(marked.status, await marked.clone().text()).toBe(200)
			await openNode(page, ids.r1!, changeSetId)
			await panel.locator('[data-review-thread][data-thread-state="ready"]').waitFor({ timeout: 15_000 })
			const second = item.locator('[data-thread-message="1"]')
			await second.waitFor({ timeout: 15_000 })
			expect(await second.innerText()).toContain('via an Agent token')

			// 人解決並記錄 Decision。
			await item.locator('[data-thread-decision-input]').fill('Residents include tenants, not visitors.')
			await item.locator('[data-thread-resolve]').click()
			await dialog(page).waitFor()
			await dialog(page).getByRole('button', { name: 'Resolve', exact: true }).click()
			await panel.locator('[data-threads-empty]').waitFor({ timeout: 15_000 })
			const [resolved] = await threadsOn(ids.r1!)
			expect(resolved).toMatchObject({ id: opened!.id, state: 'resolved', decision: { body: 'Residents include tenants, not visitors.' } })
			// main 沒有變：留言串在平台資料庫，不寫進 git（D73）。
			expect(head('main')).toBe(mainBefore)
		}
		finally {
			await close(context, page)
		}
	}, 120_000)

	it('opens a thread on one example row of a Scenario from the pin on that row, and the pins count it (D435 (7))', async () => {
		const scenario = await (await api('GET', `/api/projects/${slug}/semantic/nodes/${ids.s2}?branch=main`)).json() as { node: { data: { examples: { rows: { id: string; title: string }[] } } } }
		const guest = scenario.node.data.examples.rows.find(row => row.title === '訪客')!
		const { context, page } = await signedIn()
		try {
			// 按「訪客」那一列的 pin：面板只看那一列，對象固定，不給選。
			const panel = await openNode(page, ids.s2!, undefined, guest.id)
			await panel.locator('[data-threads-empty]').waitFor({ timeout: 15_000 })
			expect((await panel.locator('[data-threads-heading]').innerText()).trim()).toBe('Review threads on this example row')
			expect(await panel.locator('[data-thread-open-where]').count()).toBe(0)
			await panel.locator('[data-thread-open-blocking] [data-choice="advisory"]').click()
			await panel.locator('[data-thread-open-body]').fill('Should a visitor with a pass be allowed?')
			await panel.locator('[data-thread-open-submit]').click()
			await panel.locator('[data-review-thread]').waitFor({ timeout: 15_000 })
			const [opened] = await threadsOn(ids.s2!)
			expect(opened).toMatchObject({ state: 'open', blocking: false, anchor: { node: ids.s2 }, changeSetId: null })
			// 錨定的是例子表裡標題是「訪客」的那一列。
			expect(opened!.anchor).toEqual({ node: ids.s2, row: guest.id })
			expect(await panel.locator('[data-thread-open-body]').inputValue()).toBe('')
			// 留言串的對象寫列的標題，不寫 ID。
			const here = await panel.locator('[data-review-thread] [data-thread-anchor-here]').innerText()
			expect(here).toContain('About: Example row')
			expect(here).toContain('訪客')
			expect(await panel.locator('[data-review-thread] [data-thread-anchor]').count()).toBe(0)
			// 關掉側邊：那一列和整個節點的 pin 都是 1（整個節點照 D382 含列上的），其他列沒有。
			await page.keyboard.press('Escape')
			await panel.waitFor({ state: 'detached' })
			await expect.poll(() => pinCount(page, ids.s2!, guest.id), { timeout: 15_000 }).toBe('1')
			expect(await pinCount(page, ids.s2!, 'node')).toBe('1')
			const others = scenario.node.data.examples.rows.filter(row => row.id !== guest.id)
			for (const row of others) expect(await pinCount(page, ids.s2!, row.id)).toBe('0')
			// 列上的 pin 在自己的格子，不在列名（`th`）裡：列名不會念進 pin 的名稱。
			const node = page.locator(`[data-spec-node][data-spec-node-id="${ids.s2}"]`)
			expect(await node.locator('th[scope="row"] [data-spec-thread-pin]').count()).toBe(0)
			expect(await node.locator('td [data-spec-thread-pin]').count()).toBe(scenario.node.data.examples.rows.length)
			// 整個節點的 pin 打開的面板列出列上的這一串，還能選對象。
			await page.locator(`[data-spec-node][data-spec-node-id="${ids.s2}"] [data-spec-thread-pin="node"]`).click()
			await panel.locator('[data-review-thread]').waitFor({ timeout: 15_000 })
			expect(await panel.locator('[data-thread-open-where]').innerText()).toContain('The whole node')
			// 閱讀模式收起例子表：按鈕旁說列上有幾串還開著的留言。
			await page.keyboard.press('Escape')
			await panel.waitFor({ state: 'detached' })
			await node.locator('[data-spec-mode-switch] [data-spec-mode="reading"]').click()
			const hint = node.locator('[data-spec-reading-row-threads]')
			await hint.waitFor({ timeout: 15_000 })
			expect((await hint.innerText()).trim()).toBe('1 open review thread is on an example row. Show details to see it.')
			await node.locator('[data-spec-reading-full]').click()
			await hint.waitFor({ state: 'detached' })
			await node.locator('[data-spec-mode="author"]').click()
		}
		finally {
			await close(context, page)
		}
	}, 120_000)
})

describe('pins on the nodes under “What changed” on the change set page (D449 (3))', () => {
	it('counts only this change set\'s open threads on each node, lists them beside the page, and keeps them out of the discussion column', async () => {
		const created = await api('POST', `/api/projects/${slug}/change-sets`, { title: 'Door wording' })
		expect(created.status, await created.clone().text()).toBe(201)
		const changeSetId = (await created.json() as { changeSet: { id: string } }).changeSet.id
		const read = await mcp('get_semantic_node', { at: { changeSetId }, id: ids.r1 })
		await mcp('write_semantic_nodes', { changeSetId, operations: [{ op: 'update', id: ids.r1, data: { ...read.node.data, statement: '只有住戶和房客能開門。' } }], expectedRevisions: { [ids.r1!]: read.resource.revision } })
		// 三串：main 上的（不屬於這個變更集，不算）、這個變更集上錨定在 r1 的（算進 pin）、錨定在變更集上的（在右欄）。
		const open = async (body: Record<string, unknown>) => {
			const response = await api('POST', `/api/projects/${slug}/review-threads`, body)
			expect(response.status, await response.clone().text()).toBe(201)
		}
		await open({ anchor: { node: ids.r1 }, at: { branch: 'main' }, body: 'On main, not this change set.', blocking: false })
		await open({ anchor: { node: ids.r1 }, at: { changeSetId }, body: 'Do tenants count as residents?', blocking: false })
		await open({ anchor: { changeSetId }, body: 'Ready for review?', blocking: false })
		const { context, page } = await signedIn()
		try {
			await go(page, `/projects/${slug}/change-sets/${changeSetId}`)
			const row = page.locator(`[data-change-set-content] [data-change-node="${ids.r1}"]`)
			const pin = row.locator('[data-change-node-pin]')
			await expect.poll(() => pin.getAttribute('data-change-node-pin-count'), { timeout: 15_000 }).toBe('1')
			expect(await pin.getAttribute('aria-label')).toBe('Threads on “\u2068只有住戶和房客能開門。\u2069” (1)')

			// 右欄的討論只列錨定在變更集上的那一串，另外寫節點上還有幾串。
			const discussion = page.locator('aside [data-review-threads-panel]')
			await discussion.locator('[data-review-thread]').first().waitFor({ timeout: 15_000 })
			expect(await discussion.locator('[data-review-thread]').count()).toBe(1)
			await expect.poll(() => discussion.locator('[data-review-thread]').innerText(), { timeout: 15_000 }).toContain('Ready for review?')
			expect((await discussion.locator('[data-threads-elsewhere]').innerText()).trim()).toBe('1 more open thread is on a node under “What changed”; use the number next to the node.')

			// 點 pin：側邊只列這個節點在這個變更集的串，附上到語意 Spec 頁的連結。
			await pin.click()
			const sheet = page.getByRole('dialog')
			const panel = sheet.locator('[data-review-threads-panel]')
			await panel.locator('[data-review-thread]').first().waitFor({ timeout: 15_000 })
			expect((await panel.locator('[data-threads-heading]').innerText()).trim()).toBe('Review threads on this node in this change set')
			expect(await panel.locator('[data-review-thread]').count()).toBe(1)
			await expect.poll(() => panel.locator('[data-review-thread]').innerText(), { timeout: 15_000 }).toContain('Do tenants count as residents?')
			const href = new URL(await sheet.locator('[data-change-node-threads-spec]').getAttribute('href') ?? '', server.origin)
			expect(href.pathname).toBe(`/projects/${slug}/spec`)
			expect(href.searchParams.get('node')).toBe(ids.r1)
			expect(href.searchParams.get('changeSetId')).toBe(changeSetId)

			// 在側邊開新的一串：屬於這個變更集、錨定在 r1；關掉之後 pin 變成 2。
			await panel.locator('[data-thread-open-blocking] [data-choice="advisory"]').click()
			await panel.locator('[data-thread-open-body]').fill('Visitors with a pass?')
			await panel.locator('[data-thread-open-submit]').click()
			await expect.poll(() => panel.locator('[data-review-thread]').count(), { timeout: 15_000 }).toBe(2)
			const onR1 = (await threadsOn(ids.r1!)).filter(thread => thread.changeSetId === changeSetId)
			expect(onR1).toHaveLength(2)
			expect(onR1.every(thread => thread.anchor.node === ids.r1 && thread.openedOn.changeSetId === changeSetId)).toBe(true)
			await page.keyboard.press('Escape')
			await sheet.waitFor({ state: 'detached' })
			await expect.poll(() => pin.getAttribute('data-change-node-pin-count'), { timeout: 15_000 }).toBe('2')
			await expect.poll(async () => (await discussion.locator('[data-threads-elsewhere]').innerText()).trim(), { timeout: 15_000 }).toBe('2 more open threads are on nodes under “What changed”; use the number next to each node.')
		}
		finally {
			await close(context, page)
		}
	}, 120_000)
})

// 驗收依據：Issue #264（owner 2026-12-17 選定的 B2 a，原文：「解決留言串的表單加種類選擇：純文字、接受為驗證依據、豁免（挑要豁免的矛盾）；
// 伺服器的拒絕照 11 §7.4 顯示。」）；11 §7.4（豁免已知矛盾、牽涉多個節點時 `finding` 必填、記錄時的拒絕）〔共識：D265、D278、D329、D410〕
// 〔推得：D353、D357〕；27 §4 第 4 點（Decision 帶種類、綁定和 finding）。後端的規則在 tests/platform-projects-handoff.test.ts，這裡是
// Workbench 的表單：選項、挑矛盾、送出的內容、記錄之後的顯示和拒絕的顯示。
describe('the kind of Decision when resolving a thread on a node (Issue #264; 11 §7.4)', () => {
	type ScenarioRows = { node: { data: { examples: { rows: { id: string; title: string; expect: Record<string, string> }[] } } }; contradictions?: { code: string; path: string; row?: string }[] }
	async function rowsOf(id: string, at = 'branch=main'): Promise<ScenarioRows> {
		const response = await api('GET', `/api/projects/${slug}/semantic/nodes/${id}?${at}`)
		expect(response.status, await response.clone().text()).toBe(200)
		return await response.json() as ScenarioRows
	}
	async function openThread(anchor: Record<string, string>, at: Record<string, string>, body: string): Promise<string> {
		const response = await api('POST', `/api/projects/${slug}/review-threads`, { anchor, at, body, blocking: false })
		expect(response.status, await response.clone().text()).toBe(201)
		return (await response.json() as { thread: { id: string } }).thread.id
	}
	async function thread(id: string): Promise<Thread> {
		const response = await api('GET', `/api/projects/${slug}/review-threads/${id}`)
		expect(response.status, await response.clone().text()).toBe(200)
		return (await response.json() as { thread: Thread }).thread
	}
	const choices = async (group: Locator) => group.locator('[data-choice]').evaluateAll(items => items.map(item => item.getAttribute('data-choice')))

	it('waives the known contradiction picked from the node\'s list, binding every node it involves, and shows it on the thread', async () => {
		const scenario = await rowsOf(ids.s3!)
		const guest = scenario.node.data.examples.rows.find(row => row.title === '訪客')!
		const admin = scenario.node.data.examples.rows.find(row => row.title === '管理員')!
		// 節點檢視帶這個節點的已知矛盾，位置寫列 ID（和豁免的 `finding.path` 同一種寫法，D357）。
		expect(scenario.contradictions).toEqual([expect.objectContaining({ code: 'example.mismatch', row: guest.id })])
		expect(scenario.contradictions![0]!.path.startsWith(`/examples/rows/${guest.id}/`)).toBe(true)
		const threadId = await openThread({ node: ids.s3! }, { branch: 'main' }, 'Should visitors really get in?')
		const { context, page } = await signedIn()
		try {
			const panel = await openNode(page, ids.s3!)
			const item = panel.locator(`[data-review-thread="${threadId}"]`)
			await item.waitFor({ timeout: 15_000 })
			// Scenario 上沒有「接受為驗證依據」（驗證依據屬於 Rule，11 §6）；預設是純文字。
			const kinds = item.locator('[data-thread-decision-kind-choice]')
			expect(await choices(kinds)).toEqual(['plain', 'waive'])
			expect(await kinds.locator('[data-choice="plain"]').getAttribute('aria-pressed')).toBe('true')
			await kinds.locator('[data-choice="waive"]').click()
			// 清單是這個節點在看的版本（main）的已知矛盾：寫出在哪一列。
			const list = item.locator('[data-thread-decision-contradictions]')
			await list.waitFor({ timeout: 15_000 })
			const options = list.locator('[data-choice]')
			expect(await options.count()).toBe(1)
			expect(await options.first().innerText()).toContain('Example row “\u2068訪客\u2069”')
			expect(await options.first().innerText()).toContain('example.mismatch')
			// 說明和要豁免的矛盾都要有才能解決。
			const resolve = item.locator('[data-thread-resolve]')
			expect(await resolve.isDisabled()).toBe(true)
			expect(await item.locator('[data-thread-decision-incomplete]').innerText()).toContain('choose the known contradiction to waive')
			// 停用的原因連到按鈕；說明欄標成必填（標籤只用必填的記號，不另外寫「必填」的文字）。
			const reasonId = await item.locator('[data-thread-decision-incomplete]').getAttribute('id')
			expect(reasonId).toBeTruthy()
			expect(await resolve.getAttribute('aria-describedby')).toBe(reasonId)
			expect(await item.locator('[data-thread-decision-input]').getAttribute('aria-required')).toBe('true')
			expect(await item.getByText('Decision (required)').count()).toBe(0)
			await item.locator('[data-thread-decision-input]').fill('Visitors are fixed in the next version; hand over as the table says.')
			expect(await resolve.isDisabled()).toBe(true)
			await options.first().click()
			expect(await resolve.isDisabled()).toBe(false)
			expect(await resolve.getAttribute('aria-describedby')).toBeNull()
			await resolve.click()
			await dialog(page).waitFor()
			expect(await dialog(page).innerText()).toContain('recorded as a waiver of the contradiction you chose')
			await dialog(page).getByRole('button', { name: 'Resolve', exact: true }).click()
			await expect.poll(async () => (await thread(threadId)).state, { timeout: 15_000 }).toBe('resolved')
			// 送出的是挑的那一個矛盾；綁定由伺服器算：那一列、它的 Scenario、持有那張表的 Rule、表讀的名詞（D410）。
			const resolved = await thread(threadId)
			expect(resolved.decision).toMatchObject({ body: 'Visitors are fixed in the next version; hand over as the table says.', kind: 'waive', finding: { code: 'example.mismatch', node: ids.s3, path: scenario.contradictions![0]!.path } })
			const bound = resolved.decision!.binds!.map(bind => bind.row ?? bind.node).sort()
			expect(bound).toEqual([ids.s3!, guest.id, ids.r2!, ids.role!].sort())
			// 記錄之後留言串上寫出種類和豁免的矛盾（看所有的留言串）。
			await panel.locator('[data-thread-filter] [data-choice="all"]').click()
			const recorded = panel.locator(`[data-review-thread="${threadId}"] [data-thread-decision]`)
			await recorded.waitFor({ timeout: 15_000 })
			expect(await recorded.locator('[data-thread-decision-kind]').getAttribute('data-thread-decision-kind')).toBe('waive')
			expect(await recorded.innerText()).toContain('Waiver of a known contradiction')
			expect(await recorded.locator('[data-thread-decision-finding]').innerText()).toBe('example.mismatch')
			// 位置和表單同一種寫法。
			expect(await recorded.locator('[data-thread-decision-where]').innerText()).toBe('Example row “\u2068訪客\u2069”')

			// 錨定在沒有矛盾的那一列上的留言串：只看那一列，沒有可以豁免的。
			const onAdmin = await openThread({ node: ids.s3!, row: admin.id }, { branch: 'main' }, 'Is the admin row fine?')
			await page.keyboard.press('Escape')
			const rowPanel = await openNode(page, ids.s3!, undefined, admin.id)
			const rowItem = rowPanel.locator(`[data-review-thread="${onAdmin}"]`)
			await rowItem.waitFor({ timeout: 15_000 })
			await rowItem.locator('[data-thread-decision-kind-choice] [data-choice="waive"]').click()
			const nothing = rowItem.locator('[data-thread-decision-nothing]')
			await nothing.waitFor({ timeout: 15_000 })
			expect((await nothing.innerText()).trim()).toBe('This example row has no known contradiction in the version you are looking at, so there is nothing to waive.')
			expect(await rowItem.locator('[data-thread-resolve]').isDisabled()).toBe(true)
		}
		finally {
			await close(context, page)
		}
	}, 120_000)

	it('accepts other verification evidence on a Rule, without a contradiction, and shows it on the thread', async () => {
		const threadId = await openThread({ node: ids.r1! }, { branch: 'main' }, 'How is this verified?')
		const { context, page } = await signedIn()
		try {
			const panel = await openNode(page, ids.r1!)
			const item = panel.locator(`[data-review-thread="${threadId}"]`)
			await item.waitFor({ timeout: 15_000 })
			const kinds = item.locator('[data-thread-decision-kind-choice]')
			expect(await choices(kinds)).toEqual(['plain', 'accept_as_evidence', 'waive'])
			await kinds.locator('[data-choice="accept_as_evidence"]').click()
			expect(await item.locator('[data-thread-decision-waive]').count()).toBe(0)
			expect(await item.locator('[data-thread-resolve]').isDisabled()).toBe(true)
			await item.locator('[data-thread-decision-input]').fill('The guard checks residents by hand every quarter.')
			await item.locator('[data-thread-resolve]').click()
			await dialog(page).waitFor()
			expect(await dialog(page).innerText()).toContain('recorded as verification evidence for this Rule')
			await dialog(page).getByRole('button', { name: 'Resolve', exact: true }).click()
			await expect.poll(async () => (await thread(threadId)).state, { timeout: 15_000 }).toBe('resolved')
			const resolved = await thread(threadId)
			expect(resolved.decision).toMatchObject({ body: 'The guard checks residents by hand every quarter.', kind: 'accept_as_evidence', binds: [{ node: ids.r1 }] })
			expect(resolved.decision).not.toHaveProperty('finding')
			await panel.locator('[data-thread-filter] [data-choice="all"]').click()
			const recorded = panel.locator(`[data-review-thread="${threadId}"] [data-thread-decision]`)
			await recorded.waitFor({ timeout: 15_000 })
			expect(await recorded.innerText()).toContain('Accepted as verification evidence')
			expect(await recorded.locator('[data-thread-decision-finding]').count()).toBe(0)
		}
		finally {
			await close(context, page)
		}
	}, 120_000)

	it('shows why the server refused the waiver (11 §7.4) in the form, keeps the thread open and reads the list again', async () => {
		const created = await api('POST', `/api/projects/${slug}/change-sets`, { title: 'Visitors' })
		expect(created.status, await created.clone().text()).toBe(201)
		const changeSetId = (await created.json() as { changeSet: { id: string } }).changeSet.id
		const threadId = await openThread({ node: ids.s3! }, { changeSetId }, 'Visitors again?')
		const { context, page } = await signedIn()
		try {
			const panel = await openNode(page, ids.s3!, changeSetId)
			const item = panel.locator(`[data-review-thread="${threadId}"]`)
			await item.waitFor({ timeout: 15_000 })
			await item.locator('[data-thread-decision-kind-choice] [data-choice="waive"]').click()
			const options = item.locator('[data-thread-decision-contradictions] [data-choice]')
			await options.first().waitFor({ timeout: 15_000 })
			await options.first().click()
			await item.locator('[data-thread-decision-input]').fill('Leave it for now.')
			// 對不上 11 §7.4 原因的 `review.invalid_input`：表單不接手，照舊用錯誤的 toast。
			await page.route(url => url.pathname === `/api/projects/${slug}/review-threads/${threadId}/resolve`, route => route.fulfill({ status: 400, json: { code: 'review.invalid_input', message: 'Some other check refused this.' } }), { times: 1 })
			await item.locator('[data-thread-resolve]').click()
			await dialog(page).waitFor()
			await dialog(page).getByRole('button', { name: 'Resolve', exact: true }).click()
			// 側邊開著時 toast 區在 aria-hidden 底下，照文字找（朗讀區另外有一份，取第一個）。
			await page.getByText('Some other check refused this.', { exact: true }).first().waitFor({ timeout: 15_000 })
			expect(await item.locator('[data-thread-decision-refusal]').count()).toBe(0)
			// 挑了之後，Agent 在這個變更集把那一列改對了：那個版本已經沒有這個矛盾。
			const read = await mcp('get_semantic_node', { at: { changeSetId }, id: ids.s3 })
			const data = structuredClone(read.node.data) as { examples: { rows: { title: string; expect: Record<string, string> }[] } }
			data.examples.rows.find(row => row.title === '訪客')!.expect['access.allowed'] = 'no'
			await mcp('write_semantic_nodes', { changeSetId, operations: [{ op: 'update', id: ids.s3, data }], expectedRevisions: { [ids.s3!]: read.resource.revision } })
			await expect.poll(async () => (await rowsOf(ids.s3!, `changeSetId=${changeSetId}`)).contradictions, { timeout: 15_000 }).toBeUndefined()
			await item.locator('[data-thread-resolve]').click()
			await dialog(page).waitFor()
			await dialog(page).getByRole('button', { name: 'Resolve', exact: true }).click()
			// 拒絕的原因寫在表單裡（照介面語言），伺服器的原句收在詳細資料；留言串還開著，寫的說明留著。
			const refusal = item.locator('[data-thread-decision-refusal]')
			await refusal.waitFor({ timeout: 15_000 })
			expect(await refusal.getAttribute('data-refusal-reason')).toBe('noSuchContradiction')
			expect(await refusal.innerText()).toContain('That known contradiction is not in the version you are looking at any more.')
			await refusal.locator('[data-error-details] button').click()
			await expect.poll(async () => refusal.innerText(), { timeout: 15_000 }).toContain('That version has no known contradiction example.mismatch at')
			expect((await thread(threadId)).state).toBe('open')
			expect(await item.locator('[data-thread-decision-input]').inputValue()).toBe('Leave it for now.')
			// 清單重新讀過：這個版本沒有矛盾了。
			await item.locator('[data-thread-decision-nothing]').waitFor({ timeout: 15_000 })
			expect(await item.locator('[data-thread-resolve]').isDisabled()).toBe(true)
			// 清單重讀時自動清掉的選擇不會拿掉提示；改了說明之後，之前的拒絕不再適用。
			expect(await refusal.count()).toBe(1)
			await item.locator('[data-thread-decision-input]').fill('Leave it for now, really.')
			await refusal.waitFor({ state: 'detached', timeout: 15_000 })
		}
		finally {
			await close(context, page)
			await api('POST', `/api/projects/${slug}/change-sets/${changeSetId}/abandon`)
		}
	}, 120_000)

	it('reads no node view for a thread where waiving is not chosen, even when the server comes back after a lost request', async () => {
		const threads = [] as string[]
		for (const body of ['First?', 'Second?', 'Third?']) threads.push(await openThread({ node: ids.s3! }, { branch: 'main' }, body))
		const { context, page } = await signedIn()
		try {
			const panel = await openNode(page, ids.s3!)
			for (const id of threads) await panel.locator(`[data-review-thread="${id}"] [data-thread-decision-kind-choice]`).waitFor({ timeout: 15_000 })
			// 留言串讀的節點檢視只帶來源（節點檢視本身另外帶 lifecycleViews）。
			let reads = 0
			page.on('request', (request) => {
				const url = new URL(request.url())
				if (url.pathname === `/api/projects/${slug}/semantic/nodes/${ids.s3}` && !url.searchParams.has('lifecycleViews')) reads += 1
			})
			// 讓一次留言串清單的請求拿不到回應：畫面記成伺服器連不上；之後任何 API 請求有回應（或 /api/health 回應）就重新連上、重讀每一份資料，
			// 包括這份清單（第二次請求）。
			await page.route(url => url.pathname === `/api/projects/${slug}/review-threads`, route => route.abort('connectionrefused'), { times: 1 })
			let listings = 0
			page.on('requestfinished', (request) => { if (new URL(request.url()).pathname === `/api/projects/${slug}/review-threads`) listings += 1 })
			await panel.locator('[data-thread-filter] [data-choice="all"]').click()
			await expect.poll(() => listings, { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
			await page.waitForTimeout(1_500)
			expect(reads).toBe(0)
			// 選了豁免才讀那一串的。
			await panel.locator(`[data-review-thread="${threads[0]}"] [data-thread-decision-kind-choice] [data-choice="waive"]`).click()
			await expect.poll(() => reads, { timeout: 15_000 }).toBe(1)
		}
		finally {
			await close(context, page)
		}
	}, 120_000)
})
