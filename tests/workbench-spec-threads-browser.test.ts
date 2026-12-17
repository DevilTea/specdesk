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
/** 門禁（Feature f）：r1 的 permission 錨點在門的 `open` 事件；r2 是決策表。Scenario s2 示範 r2，例子表兩列。 */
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
type Thread = { id: string; state: string; blocking: boolean; anchor: Record<string, string>; changeSetId: string | null; openedOn: Record<string, string>; messageCount: number; decision: { body: string } | null }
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
		const read = await mcp('get_semantic_node', { changeSetId, id: ids.r1 })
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
			expect(await discussion.locator('[data-review-thread]').innerText()).toContain('Ready for review?')
			expect((await discussion.locator('[data-threads-elsewhere]').innerText()).trim()).toBe('1 more open thread is on a node under “What changed”; use the number next to the node.')

			// 點 pin：側邊只列這個節點在這個變更集的串，附上到語意 Spec 頁的連結。
			await pin.click()
			const sheet = page.getByRole('dialog')
			const panel = sheet.locator('[data-review-threads-panel]')
			await panel.locator('[data-review-thread]').first().waitFor({ timeout: 15_000 })
			expect((await panel.locator('[data-threads-heading]').innerText()).trim()).toBe('Review threads on this node in this change set')
			expect(await panel.locator('[data-review-thread]').count()).toBe(1)
			expect(await panel.locator('[data-review-thread]').innerText()).toContain('Do tenants count as residents?')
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
