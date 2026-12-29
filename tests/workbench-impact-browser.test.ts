import { rm } from 'node:fs/promises'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileNativePersistence } from '../src/persistence'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { createPasswordAccount, signIn, uniqueUsername, type TestAccount } from './support/accounts'
import { write } from './support/expressions'
import { createBareRepository, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { createCurrentWorkspace } from './support/workspace-layout'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

const SEED: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:limit', data: { key: 'favoriteLimit', title: '收藏上限', definition: '一個人最多收藏幾個。' } },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '收藏', summary: '收藏商品。' } },
	{ op: 'create', kind: 'rule', alias: 'tmp:r1', data: { parent: 'tmp:f', statement: '收藏的數量不能超過{{ref:tmp:limit}}。' } },
	{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: 'tmp:f', statement: '達到{{ref:tmp:limit}}時顯示提示。' } },
	// 例子列（D357）：改「收藏數」的型別時，例子表的兩列和 Scenario 受影響（和上面的「收藏上限」無關）。
	{ op: 'create', kind: 'noun', alias: 'tmp:count', data: { key: 'favoriteCount', title: '收藏數', definition: '收藏的商品數。', type: { type: 'integer', min: '0' } } },
	{ op: 'create', kind: 'feature', alias: 'tmp:f2', data: { title: '收藏清單', summary: '看收藏了什麼。' } },
	{ op: 'create', kind: 'rule', alias: 'tmp:r3', data: { parent: 'tmp:f2', statement: '收藏清單照收藏的時間排序。' } },
	{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '看收藏清單', when: ['打開收藏清單'], then: ['看到收藏的商品'], demonstrates: ['tmp:r3'], examples: { inputs: ['favoriteCount'], expects: [], rows: [{ title: '只有一個', source: 'requirement', values: { favoriteCount: '1' }, expect: {} }, { source: 'requirement', values: { favoriteCount: '49' }, expect: {} }] } } },
]
/**
 * 變更集頁的 Impact 和影響確認（P1-27）。驗收依據：docs/plan/phase-1.md 結束條件 2 裡人的步驟在 Workbench 完成（看 Impact、開影響
 * 確認串、確認影響）；21 §5（Impact）、27 §3.1（影響確認串、兩組清單，D148、D149、D151、D152）、22 §3（沒確認的影響擋 merge）。
 *
 * 打真正的伺服器（打包後的 Nitro）：規格內容先寫進一個 bare repository 再 clone 成專案；變更集裡的修改由 Agent token 經 MCP 寫入
 * （沒有寫語意節點的 HTTP 路由）。等待都等畫面上的狀態，不用固定的延遲。
 */

let server: WorkbenchServer
let browser: Browser
let admin: TestAccount
let remote: BareRepository
let slug: string
let engineHome: string
let ids: Record<string, string>
let secret: string
/** 開影響確認串時另外提及的職責（定案的職責由服務自動提及）。 */
let extraRole: { id: string; name: string }
const base = () => `/api/projects/${slug}`


async function api(method: string, path: string, body?: unknown, bearer?: string): Promise<Response> {
	const cookie = await signIn(server.origin, admin)
	return fetch(`${server.origin}${path}`, { method, headers: { ...(bearer ? { authorization: `Bearer ${bearer}`, accept: 'application/json, text/event-stream' } : { cookie: `${cookie.name}=${cookie.value}`, origin: server.origin }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

type ToolResult = { written?: boolean; node: { data: Record<string, unknown> }; resource: { revision: string } }
async function mcp(name: string, args: unknown): Promise<ToolResult> {
	const response = await api('POST', `/projects/${slug}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, secret)
	const text = await response.text()
	const data = text.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? text
	return (JSON.parse(data) as { result: { structuredContent: ToolResult } }).result.structuredContent
}

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	admin = { ...await createPasswordAccount({ home: server.home, admin: true }), nickname: 'admin' }
	engineHome = await makeDirectoryOutsideGit('specdesk-impact-browser-')
	remote = await createBareRepository({ prepare: async (workTree) => {
		const engine = new FileNativePersistence({ worktreeRoot: workTree, dataDirectory: engineHome, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, collections: PRODUCT_RESOURCE_COLLECTIONS })
		await createCurrentWorkspace(engine, { branches: { longLived: ['main'], changeSetTargets: ['main'], branchMerges: [], defaultTarget: 'main', archive: 'main' } })
		git(workTree, 'add', '-A'); git(workTree, 'commit', '-q', '-m', 'workspace')
		const result = await write(engine, SEED)
		ids = Object.fromEntries(Object.entries(result.aliases).map(([alias, id]) => [alias.slice(4), id]))
	} })
	slug = `im-${uniqueUsername('s').slice(-6)}`
	expect((await api('POST', '/api/projects', { name: 'Impact', slug })).status).toBe(201)
	for (const [method, path, body] of [['PUT', 'repository', { remoteUrl: remote.path }], ['PUT', 'repository/credential', { kind: 'none' }], ['POST', 'repository/verify'], ['POST', 'repository/clone']] as const) {
		const response = await api(method, `/api/projects/${slug}/${path}`, body)
		expect(response.status, `${method} ${path}: ${await response.clone().text()}`).toBe(200)
	}
	const roles = await (await api('GET', `/api/projects/${slug}/roles`)).json() as { roles: { id: string; name: string; template: string | null; permissions: string[] }[] }
	// PM 有語意規格的撰寫和定案權限（開影響確認串、確認影響）；project-settings 有 merge 權限（合併前的清單可以按）。
	const roleIds = roles.roles.filter(role => ['project-admin', 'project-settings', 'pm'].includes(role.template ?? '')).map(role => role.id)
	expect((await api('PATCH', `/api/projects/${slug}/members/${admin.id}`, { roleIds })).status).toBe(200)
	extraRole = roles.roles.find(role => role.template === 'project-settings')!
	const token = await api('POST', `${base()}/tokens`, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['semantic.write'] })
	expect(token.status, await token.clone().text()).toBe(201)
	secret = (await token.json() as { secret: string }).secret
}, 120_000)
afterAll(async () => {
	await browser?.close()
	await server?.close()
	await remote?.dispose()
	if (engineHome) await rm(engineHome, { recursive: true, force: true })
})


async function signedIn(): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, admin)
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
	await context.addInitScript(() => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', 'en-US')
		// 既有的斷言看的是作者模式的完整內容；閱讀模式另外測（D449 (2)）。只在還沒選過時設定，測試裡切換的選擇才留得住。
		if (localStorage.getItem('specdesk.workbench.specMode') === null) localStorage.setItem('specdesk.workbench.specMode', 'author')
	})
	await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Lax' }])
	return { context, page: await context.newPage() }
}

/** Agent 在變更集裡改「收藏上限」的定義：引用它的兩條 Rule 受影響。 */
async function redefine(changeSetId: string, definition: string): Promise<void> {
	const read = await mcp('get_semantic_node', { at: { changeSetId }, id: ids.limit })
	const written = await mcp('write_semantic_nodes', { changeSetId, operations: [{ op: 'update', id: ids.limit, data: { ...read.node.data, definition } }], expectedRevisions: { [ids.limit!]: read.resource.revision } })
	expect(written.written, JSON.stringify(written)).toBe(true)
}

/** 開一個變更集，Agent 改「收藏上限」的定義，再經 HTTP 開「semantic」分類的影響確認串：兩條 Rule 在還開著的串裡等待確認。 */
async function withOpenImpactThread(title: string, definition: string): Promise<string> {
	const opened = await api('POST', `${base()}/change-sets`, { title })
	expect(opened.status, await opened.clone().text()).toBe(201)
	const id = (await opened.json() as { changeSet: { id: string } }).changeSet.id
	await redefine(id, definition)
	const thread = await api('POST', `${base()}/change-sets/${id}/impact-threads`, { category: 'semantic', body: 'Please check the limit.' })
	expect(thread.status, await thread.clone().text()).toBe(201)
	return id
}

/**
 * 「semantic」分類開著兩串影響確認串：先改「收藏上限」開第一串（兩條 Rule），再改「收藏數」的型別開第二串（Scenario 和它的兩列）。
 */
async function withTwoOpenImpactThreads(title: string, definition: string): Promise<string> {
	const id = await withOpenImpactThread(title, definition)
	await rewrite(id, ids.count!, data => ({ ...data, type: { type: 'integer', min: '1' } }))
	const second = await api('POST', `${base()}/change-sets/${id}/impact-threads`, { category: 'semantic', body: 'Rows need a look.' })
	expect(second.status, await second.clone().text()).toBe(201)
	return id
}

/** Agent 在變更集裡改一個節點：`change` 拿讀到的內容回傳新的內容。 */
async function rewrite(changeSetId: string, id: string, change: (data: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
	const read = await mcp('get_semantic_node', { at: { changeSetId }, id })
	const written = await mcp('write_semantic_nodes', { changeSetId, operations: [{ op: 'update', id, data: change(read.node.data) }], expectedRevisions: { [id]: read.resource.revision } })
	expect(written.written, JSON.stringify(written)).toBe(true)
}

type Confirmations = { changeSet: { writeSequence: number }; resources: { id: string; status: string; changed: boolean }[]; threads: { id: string; state: string; superseded: unknown[]; outcome?: { adjusted: string[]; unaffected: string[] } }[] }
const confirmationsOf = async (id: string) => await (await api('GET', `${base()}/change-sets/${id}/impact-confirmations`)).json() as Confirmations
const waitChecklist = (page: Page, key: string, status: string) => page.locator(`[data-checklist-item="${key}"][data-checklist-status="${status}"]`).waitFor({ timeout: 15_000 })
const go = (page: Page, id: string) => page.goto(`${server.origin}/projects/${slug}/change-sets/${id}`, { waitUntil: 'networkidle' })

describe('Impact and impact confirmation on the change set page (P1-27; phase 1 exit condition 2)', () => {
	it('shows what is affected, opens an impact thread, confirms it, and asks again after a later write', async () => {
		const opened = await api('POST', `${base()}/change-sets`, { title: 'Raise the favourite limit' })
		expect(opened.status, await opened.clone().text()).toBe(201)
		const id = (await opened.json() as { changeSet: { id: string } }).changeSet.id
		await redefine(id, '一個人最多收藏 200 個。')

		const { context, page } = await signedIn()
		try {
			await go(page, id)
			const panel = page.locator('[data-impact-panel]')
			await panel.waitFor({ timeout: 15_000 })

			// 1. 改了什麼（頁面上方）、影響到誰（Impact）：改的是名詞，引用它的兩條 Rule 受影響、還沒列進影響確認串。名稱來自變更集的大綱，
			// 連到語意規格分頁。
			const source = page.locator(`[data-change-set-content] [data-change-node="${ids.limit}"]`)
			await source.getByRole('link', { name: '收藏上限' }).waitFor({ timeout: 15_000 })
			expect(await source.getAttribute('data-change-status')).toBe('modified')
			expect(await source.getByRole('link').getAttribute('href')).toBe(`/projects/${slug}/spec?changeSetId=${id}&node=${ids.limit}`)
			expect(await panel.locator('[data-impact-source]').count()).toBe(0)
			const group = panel.locator('[data-impact-category="semantic"]')
			await group.waitFor({ timeout: 15_000 })
			for (const rule of [ids.r1, ids.r2]) {
				const row = group.locator(`[data-impact-resource="${rule}"]`)
				expect(await row.getAttribute('data-impact-status')).toBe('unlisted')
				expect(await row.getAttribute('data-impact-needs')).toBe('true')
				expect(await row.locator(`[data-impact-cause="${ids.limit}"]`).innerText()).toContain('收藏上限')
			}
			expect(await group.locator('[data-impact-resource]').count()).toBe(2)
			expect((await group.locator('[data-impact-pending]').innerText()).trim()).toBe('2 still to confirm')
			expect(await group.locator('[data-impact-no-finalizers]').count()).toBe(0)
			// 沒確認的影響擋 merge（22 §3）；這個分類有人能確認。
			await waitChecklist(page, 'merge.impact_confirmations', 'blocked')
			await waitChecklist(page, 'merge.impact_finalizers', 'ok')

			// 2. 開影響確認串：受影響的資源自動列進去，內容照原樣顯示。定案的職責由服務自動提及，這裡另外提及一個職責（27 §3.1、§5）。
			const submit = group.locator('[data-impact-open-submit]')
			expect(await submit.isDisabled()).toBe(true)
			await group.locator('[data-impact-open-body]').fill('The limit is now <b>200</b>.')
			const picker = group.locator('[data-impact-open-form] [data-mention-picker]')
			expect(await picker.innerText()).toContain('mentioned automatically')
			await picker.locator('[data-mention-toggle]').click()
			await picker.locator(`[data-mention-candidate="role:${extraRole.id}"]`).click()
			const opening = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/impact-threads'))
			await submit.click()
			expect((await opening).postDataJSON()).toMatchObject({ category: 'semantic', mentions: [{ roleId: extraRole.id }] })
			const thread = group.locator('[data-impact-thread][data-impact-thread-state="open"]')
			await thread.waitFor({ timeout: 15_000 })
			await group.locator(`[data-impact-resource="${ids.r1}"][data-impact-status="pending"]`).waitFor({ timeout: 15_000 })
			// 都列了，沒有東西可以再開一串。
			expect(await group.locator('[data-impact-open-form]').count()).toBe(0)
			// 兩組清單（D151）：這個變更集沒有改到那兩條 Rule，現在確認的話都記成「判定不受影響」。
			expect((await thread.locator('[data-impact-list="adjusted"] p').first().innerText()).trim()).toBe('Adjusted (0)')
			expect((await thread.locator('[data-impact-list="unaffected"] p').first().innerText()).trim()).toBe('Judged unaffected (2)')
			expect(await thread.locator('[data-impact-list="unaffected"] [data-impact-node]').count()).toBe(2)
			await thread.locator('[data-thread-message="0"] [data-message-body]').waitFor({ timeout: 15_000 })
			expect(await thread.locator('[data-thread-message="0"] [data-message-body]').innerText()).toBe('The limit is now <b>200</b>.')
			expect(await thread.locator('[data-message-body] b').count()).toBe(0)
			expect(await thread.locator('[data-thread-message="0"] [data-message-mentions]').innerText()).toContain(extraRole.name)
			// 影響確認串不能駁回、不能改阻擋性，也不走一般的解決（27 §3.1）；可以回覆。
			expect(await thread.locator('[data-thread-reply]').count()).toBe(1)
			for (const action of ['dismiss', 'resolve', 'set-blocking']) expect(await thread.locator(`[data-thread-${action}]`).count(), action).toBe(0)
			// 影響確認串不算進一般的 Review 留言串。
			expect(await page.locator('[data-review-threads-panel] [data-review-thread]').count()).toBe(0)
			await waitChecklist(page, 'merge.review_threads', 'ok')
			await waitChecklist(page, 'merge.impact_confirmations', 'blocked')

			// 3. 確認：先確認框，之後記下兩組清單，merge 不再被影響確認擋。
			await thread.locator('[data-impact-confirm]').click()
			await page.getByRole('dialog').waitFor()
			await page.getByRole('dialog').getByRole('button', { name: 'Confirm', exact: true }).click()
			await group.locator('[data-impact-thread][data-impact-thread-state="resolved"]').waitFor({ timeout: 15_000 })
			await group.locator(`[data-impact-resource="${ids.r2}"][data-impact-status="confirmed"]`).waitFor({ timeout: 15_000 })
			expect((await group.locator('[data-impact-pending]').innerText()).trim()).toBe('Nothing left to confirm')
			await waitChecklist(page, 'merge.impact_confirmations', 'ok')
			expect(await group.locator('[data-impact-confirm]').count()).toBe(0)
			const confirmed = await confirmationsOf(id)
			expect(confirmed.threads.map(item => item.state)).toEqual(['resolved'])
			expect(confirmed.resources.map(item => item.status)).toEqual(['confirmed', 'confirmed'])

			// 4. 之後上游又被修改（D152）：服務自動重開一串，原本那一串的節點標成被取代，merge 又被擋。
			await redefine(id, '一個人最多收藏 300 個。')
			await go(page, id)
			await group.locator('[data-impact-thread][data-impact-thread-state="open"]').waitFor({ timeout: 15_000 })
			expect(await group.locator('[data-impact-thread]').count()).toBe(2)
			// 確認過的那一串的清單來自留言串的讀取（和影響確認分開讀），等它到。
			await expect.poll(() => group.locator('[data-impact-thread][data-impact-thread-state="resolved"] [data-impact-superseded]').count(), { timeout: 15_000 }).toBe(2)
			expect(await group.locator('[data-impact-thread][data-impact-thread-state="open"] [data-impact-superseded]').count()).toBe(0)
			await waitChecklist(page, 'merge.impact_confirmations', 'blocked')
		}
		finally {
			await page.unrouteAll({ behavior: 'ignoreErrors' })
			await context.close()
		}
	}, 120_000)

	it('folds the affected resources this change set also changes, which need no confirmation (D149)', async () => {
		const opened = await api('POST', `${base()}/change-sets`, { title: 'Raise the limit and reword its rule' })
		expect(opened.status, await opened.clone().text()).toBe(201)
		const id = (await opened.json() as { changeSet: { id: string } }).changeSet.id
		await redefine(id, '一個人最多收藏 300 個。')
		const read = await mcp('get_semantic_node', { at: { changeSetId: id }, id: ids.r1 })
		const written = await mcp('write_semantic_nodes', { changeSetId: id, operations: [{ op: 'update', id: ids.r1, data: { ...read.node.data, statement: '收藏的數量最多到{{ref:' + ids.limit + '}}。' } }], expectedRevisions: { [ids.r1!]: read.resource.revision } })
		expect(written.written, JSON.stringify(written)).toBe(true)

		const { context, page } = await signedIn()
		try {
			await go(page, id)
			const group = page.locator('[data-impact-panel] [data-impact-category="semantic"]')
			await group.waitFor({ timeout: 15_000 })
			// 要確認的只有沒改到的那條 Rule；改到的那條收在數量後面，預設不展開。
			await group.locator(`[data-impact-resource="${ids.r2}"]`).waitFor({ timeout: 15_000 })
			const folded = group.locator('[data-impact-changed-here-list]')
			expect((await folded.locator('summary').innerText()).trim()).toBe('1 affected resource is also changed by this change set and needs no confirmation')
			expect(await folded.evaluate(element => (element as HTMLDetailsElement).open)).toBe(false)
			expect(await folded.locator(`[data-impact-resource="${ids.r1}"]`).count()).toBe(1)
			expect(await group.locator(`[data-impact-resource="${ids.r1}"]`).count()).toBe(1)
			await folded.locator('summary').click()
			await folded.locator(`[data-impact-resource="${ids.r1}"]`).getByRole('link', { name: /收藏的數量最多到/u }).waitFor({ timeout: 10_000 })
		}
		finally { await context.close() }
	}, 120_000)

	// homelab 回報第 8a 項：資源都在還開著的串裡「等待確認」時，分類標題原本寫「都不用再確認」（只數還要開串的資源）。
	it('counts the resources waiting in an open impact thread in the category heading (27 §3.1, D148)', async () => {
		const id = await withOpenImpactThread('Heading counts', '一個人最多收藏 120 個。')
		const { context, page } = await signedIn()
		try {
			await go(page, id)
			const group = page.locator('[data-impact-panel] [data-impact-category="semantic"]')
			await group.locator(`[data-impact-resource="${ids.r1}"][data-impact-status="pending"]`).waitFor({ timeout: 15_000 })
			expect(await group.locator('[data-impact-resource][data-impact-status="pending"]').count()).toBe(2)
			expect((await group.locator('[data-impact-pending]').innerText()).trim()).toBe('2 waiting for confirmation')
			// 都列在串裡了：沒有要開的串，也沒有選擇性的連結。
			expect(await group.locator('[data-impact-open-form], [data-impact-open-more]').count()).toBe(0)
		}
		finally { await context.close() }
	}, 120_000)

	// homelab 回報第 7 項：影響確認串（27 §7：留在影響區塊）還開著時，討論區原本寫「沒有還開著的留言串」。
	it('says the discussion has no other threads while an impact confirmation thread is elsewhere (27 §7, D449)', async () => {
		const opened = await api('POST', `${base()}/change-sets`, { title: 'Discussion copy' })
		expect(opened.status, await opened.clone().text()).toBe(201)
		const id = (await opened.json() as { changeSet: { id: string } }).changeSet.id
		await redefine(id, '一個人最多收藏 150 個。')
		const { context, page } = await signedIn()
		try {
			await go(page, id)
			const empty = page.locator('[data-review-threads-panel] [data-threads-empty]')
			await empty.waitFor({ timeout: 15_000 })
			// 還沒有影響確認串：照原本的寫法。
			expect((await empty.innerText()).trim()).toBe('This change set has no review threads that are still open.')
			const thread = await api('POST', `${base()}/change-sets/${id}/impact-threads`, { category: 'semantic', body: 'Please check the limit.' })
			expect(thread.status, await thread.clone().text()).toBe(201)
			await go(page, id)
			await page.locator('[data-impact-panel] [data-impact-thread][data-impact-thread-state="open"]').waitFor({ timeout: 15_000 })
			await expect.poll(() => empty.innerText(), { timeout: 15_000 }).toBe('This change set has no other review threads that are still open. Impact confirmation threads are under “Who does this affect?”.')
			// 討論區列的串不變：影響確認串不在這裡。
			expect(await page.locator('[data-review-threads-panel] [data-review-thread]').count()).toBe(0)
			await page.locator('[data-review-threads-panel] [data-thread-filter] [data-choice="all"]').click()
			await expect.poll(() => empty.innerText(), { timeout: 15_000 }).toBe('This change set has no other review threads. Impact confirmation threads are under “Who does this affect?”.')
		}
		finally { await context.close() }
	}, 120_000)

	// homelab 回報第 5 項：確認的對話框沒有說明欄，確認時寫的說明送不出去（resolve 的 `body` 選填，27 §2）。
	it('sends the note written in the confirmation dialog with the confirmation (27 §3.1)', async () => {
		const id = await withOpenImpactThread('Confirm with a note', '一個人最多收藏 180 個。')
		const { context, page } = await signedIn()
		try {
			await go(page, id)
			const group = page.locator('[data-impact-panel] [data-impact-category="semantic"]')
			const thread = group.locator('[data-impact-thread][data-impact-thread-state="open"]')
			await thread.locator('[data-impact-confirm]').click()
			const dialog = page.getByRole('dialog')
			await dialog.waitFor()
			await dialog.locator('[data-impact-confirm-note]').fill('  Checked with the catalogue team.  ')
			const resolving = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/resolve'))
			await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
			const sent = (await resolving).postDataJSON() as Record<string, unknown>
			expect(sent).toEqual({ writeSequence: expect.any(Number), body: 'Checked with the catalogue team.' })
			const resolved = group.locator('[data-impact-thread][data-impact-thread-state="resolved"]')
			await resolved.waitFor({ timeout: 15_000 })
			await resolved.locator('[data-message-body]', { hasText: 'Checked with the catalogue team.' }).waitFor({ timeout: 15_000 })
		}
		finally { await context.close() }
	}, 120_000)

	// homelab 回報第 8b 項：影響確認串的兩組清單裡，例子列原本只顯示列的 ID。
	it('names example rows in the lists of an impact thread by their Scenario and row (D357)', async () => {
		const opened = await api('POST', `${base()}/change-sets`, { title: 'At least one favourite' })
		expect(opened.status, await opened.clone().text()).toBe(201)
		const id = (await opened.json() as { changeSet: { id: string } }).changeSet.id
		const read = await mcp('get_semantic_node', { at: { changeSetId: id }, id: ids.count })
		const written = await mcp('write_semantic_nodes', { changeSetId: id, operations: [{ op: 'update', id: ids.count, data: { ...read.node.data, type: { type: 'integer', min: '1' } } }], expectedRevisions: { [ids.count!]: read.resource.revision } })
		expect(written.written, JSON.stringify(written)).toBe(true)
		const thread = await api('POST', `${base()}/change-sets/${id}/impact-threads`, { category: 'semantic', body: 'Rows need a look.' })
		expect(thread.status, await thread.clone().text()).toBe(201)
		const rows = (await confirmationsOf(id)).resources.filter(item => item.id !== ids.s).map(item => item.id)
		expect(rows).toHaveLength(2)
		const { context, page } = await signedIn()
		try {
			await go(page, id)
			const list = page.locator('[data-impact-panel] [data-impact-thread][data-impact-thread-state="open"] [data-impact-list="unaffected"]')
			await list.waitFor({ timeout: 15_000 })
			expect((await list.locator('p').first().innerText()).trim()).toBe('Judged unaffected (3)')
			for (const row of rows) {
				const label = list.locator(`[data-impact-node="${row}"]`)
				await label.locator('[data-impact-row-holder]').waitFor({ timeout: 15_000 })
				expect((await label.locator('[data-impact-row-holder]').innerText()).trim()).toBe('看收藏清單')
				expect(await label.locator('code').count()).toBe(0)
			}
			await expect.poll(async () => (await list.locator('[data-impact-row-label]').allInnerTexts()).map(text => text.trim()).filter(Boolean).sort(), { timeout: 15_000 }).toEqual(['2', '只有一個'])
			expect((await list.innerText()).includes(rows[0]!)).toBe(false)
			expect((await list.innerText()).includes(rows[1]!)).toBe(false)
		}
		finally { await context.close() }
	}, 120_000)

	// 確認框的說明（第 5 項）：送出被拒絕時留著，重新打開同一串還在；換另一串確認時是空的。
	it('keeps the confirmation note of a thread after a refused confirmation and starts empty for another thread', async () => {
		const id = await withTwoOpenImpactThreads('Notes per thread', '一個人最多收藏 210 個。')
		const { context, page } = await signedIn()
		try {
			await go(page, id)
			const threads = page.locator('[data-impact-panel] [data-impact-category="semantic"] [data-impact-thread][data-impact-thread-state="open"]')
			await expect.poll(() => threads.count(), { timeout: 15_000 }).toBe(2)
			const [first, second] = [threads.nth(0), threads.nth(1)]
			const dialog = page.getByRole('dialog')
			const note = dialog.locator('[data-impact-confirm-note]')
			const ask = async (thread: typeof first) => {
				await thread.locator('[data-impact-confirm]').click()
				await note.waitFor()
			}
			const cancel = async () => {
				await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
				await dialog.waitFor({ state: 'hidden' })
			}
			// 伺服器拒絕確認（變更集在讀了清單之後又被寫入，27 §3.1）。
			await page.route('**/review-threads/*/resolve', route => route.fulfill({ status: 409, json: { code: 'review.impact_stale', message: 'The change set was written to after you read the list.' } }))
			await ask(first)
			expect(await note.inputValue()).toBe('')
			await note.fill('Checked the limit with the team.')
			const refused = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/resolve'))
			await dialog.getByRole('button', { name: 'Confirm', exact: true }).click()
			expect((await refused).status()).toBe(409)
			await dialog.waitFor({ state: 'hidden' })
			await ask(first)
			expect(await note.inputValue()).toBe('Checked the limit with the team.')
			await cancel()
			await ask(second)
			expect(await note.inputValue()).toBe('')
			await cancel()
			await ask(first)
			expect(await note.inputValue()).toBe('')
			await cancel()
			expect(await threads.count()).toBe(2)
		}
		finally {
			await page.unrouteAll({ behavior: 'ignoreErrors' })
			await context.close()
		}
	}, 120_000)

	// 第 8a 項：串裡只剩這個變更集也改了的資源（D149 不用確認），但開著的串照樣擋 merge（D148），標題寫還有幾串沒確認。
	it('heads the category with the open threads when only resources this change set also changes are left in them (D148, D149)', async () => {
		const id = await withTwoOpenImpactThreads('Only adjusted resources', '一個人最多收藏 240 個。')
		await rewrite(id, ids.r1!, data => ({ ...data, statement: '收藏的數量最多到{{ref:' + ids.limit + '}}。' }))
		await rewrite(id, ids.r2!, data => ({ ...data, statement: '收藏數量到{{ref:' + ids.limit + '}}時顯示提示。' }))
		await rewrite(id, ids.s!, (data) => {
			const examples = data.examples as { rows: { values: Record<string, string> }[] }
			// Scenario 自己也要改（例子列是另外的節點）。
			return { ...data, title: '看收藏清單的順序', examples: { ...examples, rows: examples.rows.map(row => ({ ...row, values: { ...row.values, favoriteCount: String(Number(row.values.favoriteCount) + 1) } })) } }
		})
		const confirmations = await confirmationsOf(id)
		expect(confirmations.resources.map(item => [item.status, item.changed])).toEqual(Array.from({ length: 5 }, () => ['pending', true]))
		expect(confirmations.threads.map(item => item.state)).toEqual(['open', 'open'])
		const { context, page } = await signedIn()
		try {
			await go(page, id)
			const group = page.locator('[data-impact-panel] [data-impact-category="semantic"]')
			await group.waitFor({ timeout: 15_000 })
			await expect.poll(() => group.locator('[data-impact-pending]').getAttribute('data-impact-headline'), { timeout: 15_000 }).toBe('openThreads')
			expect((await group.locator('[data-impact-pending]').innerText()).trim()).toBe('2 impact confirmation threads are not confirmed yet; they have to be confirmed before the merge')
			// 資源都收在「這個變更集也改了」裡。
			expect((await group.locator('[data-impact-changed-here-list] summary').innerText()).trim()).toBe('5 affected resources are also changed by this change set and need no confirmation')
		}
		finally { await context.close() }
	}, 120_000)

	// 第 7 項：變更集關閉之後沒有影響區塊（只有開啟中的變更集顯示），影響確認串不列在討論區，也沒有地方可以指過去。
	it('says impact confirmation threads are not listed when a closed change set has no other threads (27 §7)', async () => {
		const id = await withOpenImpactThread('Abandoned with an impact thread', '一個人最多收藏 260 個。')
		const abandoned = await api('POST', `${base()}/change-sets/${id}/abandon`)
		expect(abandoned.status, await abandoned.clone().text()).toBe(200)
		const { context, page } = await signedIn()
		try {
			await go(page, id)
			const panel = page.locator('[data-review-threads-panel]')
			await panel.waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-impact-panel]').count()).toBe(0)
			await panel.locator('[data-thread-filter] [data-choice="all"]').click()
			await expect.poll(() => panel.locator('[data-threads-empty]').innerText(), { timeout: 15_000 }).toBe('This change set has no other review threads. Impact confirmation threads are not listed here.')
			expect(await panel.locator('[data-review-thread]').count()).toBe(0)
		}
		finally { await context.close() }
	}, 120_000)
})
