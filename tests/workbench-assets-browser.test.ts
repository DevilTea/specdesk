import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createPasswordAccount, signIn, type TestAccount } from './support/accounts'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * 變更集頁的 Asset（D251，P1-27 的 Asset 部分；20 §8）。驗收依據：人在 Workbench 上傳、替換、改名、軟刪除和復原 Asset，權限和 MCP
 * 相同（D154：有任何一個內容分類撰寫權限的人看得到寫入的按鈕，其他成員只能看和下載）；大小上限（D249）在選檔案時先提示；
 * 點陣圖顯示縮圖、在新分頁開啟，其他類型下載；兩種語言；目標大小（Rule 01a116f0-9461-77fe-8ce2-ee89ba0d4ef0）。
 *
 * 主要情境打真正的伺服器（打包後的 Nitro）：上傳的位元組進到變更集。等待用 promise 放行或等畫面上的狀態，不用固定的延遲。
 */

let server: WorkbenchServer
let browser: Browser
let reader: TestAccount

/** 1×1 的透明 PNG。 */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64')
/** 1×1 的另一張 PNG（內容不同，digest 不同）。 */
const PNG2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	// Owner 另外拿一個只有 topic.write 的職責（D154：任何一個內容分類的撰寫權限就能寫 Asset）。
	const role = await api(server.account, 'POST', `/api/projects/${server.project.slug}/roles`, { name: 'Topic writer', permissions: ['topic.write'] })
	expect(role.status, await role.clone().text()).toBe(201)
	const writerRole = (await role.json() as { role: { id: string } }).role.id
	const roles = await (await api(server.account, 'GET', `/api/projects/${server.project.slug}/roles`)).json() as { roles: { id: string; template: string | null }[] }
	const adminRole = roles.roles.find(item => item.template === 'project-admin')!.id
	expect((await api(server.account, 'PATCH', `/api/projects/${server.project.slug}/members/${server.account.id}`, { roleIds: [adminRole, writerRole] })).status).toBe(200)
	// 只能核准、沒有任何撰寫權限的成員。
	reader = { ...await createPasswordAccount({ home: server.home }), nickname: 'reader' }
	const approver = await api(server.account, 'POST', `/api/projects/${server.project.slug}/roles`, { name: 'Topic approver', permissions: ['topic.approve'] })
	const approverRole = (await approver.json() as { role: { id: string } }).role.id
	expect((await api(server.account, 'POST', `/api/projects/${server.project.slug}/members`, { account: reader.username, roleIds: [approverRole] })).status).toBe(201)
}, 60_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
})

async function api(account: Readonly<{ username: string; password: string }>, method: string, path: string, body?: unknown): Promise<Response> {
	const cookie = await signIn(server.origin, account)
	return fetch(`${server.origin}${path}`, { method, headers: { cookie: `${cookie.name}=${cookie.value}`, origin: server.origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function signedIn(account: Readonly<{ username: string; password: string }>, options: Readonly<{ touch?: boolean; locale?: 'en-US' | 'zh-TW' }> = {}): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, account)
	const touch = options.touch === true
	const context = await browser.newContext({ viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 }, colorScheme: 'light', ...(touch ? { hasTouch: true, isMobile: true } : {}) })
	await context.addInitScript((chosen) => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', chosen)
		// 既有的斷言看的是作者模式的完整內容；閱讀模式另外測（D449 (2)）。只在還沒選過時設定，測試裡切換的選擇才留得住。
		if (localStorage.getItem('specdesk.workbench.specMode') === null) localStorage.setItem('specdesk.workbench.specMode', 'author')
	}, options.locale ?? 'en-US')
	await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Lax' }])
	return { context, page: await context.newPage() }
}

async function close(context: BrowserContext, page: Page): Promise<void> {
	await page.unrouteAll({ behavior: 'ignoreErrors' })
	await context.close()
}

const go = (page: Page, path: string) => page.goto(`${server.origin}${path}`, { waitUntil: 'networkidle' })
const dialog = (page: Page) => page.getByRole('dialog')
const painted = (page: Page) => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

async function openChangeSet(title: string): Promise<string> {
	const response = await api(server.account, 'POST', `/api/projects/${server.project.slug}/change-sets`, { title })
	expect(response.status, await response.clone().text()).toBe(201)
	return (await response.json() as { changeSet: { id: string } }).changeSet.id
}

const detailPath = (id: string) => `/projects/${server.project.slug}/change-sets/${id}`
const assetsApi = (id: string) => `/api/projects/${server.project.slug}/change-sets/${id}/assets`

/** 選一個瀏覽器不知道類型的檔案（`File.type` 是空字串）：在頁面裡建立 File，不經過 Playwright 照檔名猜類型。 */
async function pickUntyped(page: Page, name: string, bytes: Buffer): Promise<void> {
	await page.locator('[data-asset-file-input]').evaluate((input: HTMLInputElement, [fileName, data]) => {
		const transfer = new DataTransfer()
		transfer.items.add(new File([new Uint8Array(data)], fileName, { type: '' }))
		input.files = transfer.files
		input.dispatchEvent(new Event('change', { bubbles: true }))
	}, [name, [...bytes]] as const)
	expect(await page.locator('[data-asset-file-input]').evaluate((input: HTMLInputElement) => input.files?.[0]?.type)).toBe('')
}

type ListedAsset = { id: string; name: string; digest: string; deleted: boolean; revision: string }
async function listed(id: string, query = ''): Promise<ListedAsset[]> {
	return (await (await api(server.account, 'GET', `${assetsApi(id)}${query}`)).json() as { assets: ListedAsset[] }).assets
}

describe('Assets on the change set page (D251)', () => {
	it('uploads, renames, replaces, deletes and restores an Asset, sending the raw file once however often upload is pressed', async () => {
		const id = await openChangeSet('Assets in the Workbench')
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, detailPath(id))
			await page.locator('[data-assets-empty]').waitFor({ timeout: 15_000 })
			// 上傳：名稱預設是檔名；送出時卡住，再按也只送一次。
			let posts = 0
			let release!: () => void
			const held = new Promise<void>((resolve) => { release = resolve })
			let sent: { contentType: string | undefined; url: string; body: Buffer | null } | undefined
			await page.route(url => url.pathname === assetsApi(id), async (route) => {
				if (route.request().method() !== 'POST') return route.fallback()
				posts++
				sent = { contentType: route.request().headers()['content-type'], url: route.request().url(), body: route.request().postDataBuffer() }
				await held
				await route.fallback()
			})
			await page.locator('[data-asset-upload]').click()
			await dialog(page).waitFor()
			await page.locator('[data-asset-file-input]').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: PNG })
			expect(await page.locator('[data-asset-name-input]').inputValue()).toBe('logo.png')
			await page.locator('[data-asset-name-input]').fill('品牌標誌.png')
			const submit = page.locator('[data-asset-file-submit]')
			await submit.click()
			await submit.click({ force: true }).catch(() => undefined)
			await expect.poll(() => posts, { timeout: 5_000 }).toBe(1)
			release()
			await page.locator('[data-asset-name]', { hasText: '品牌標誌.png' }).waitFor({ timeout: 15_000 })
			await dialog(page).waitFor({ state: 'hidden' })
			expect(posts).toBe(1)
			// 送出的是原始位元組（不是 base64、不是 multipart），名稱和類型在 query。
			expect(sent?.contentType).toBe('application/octet-stream')
			expect(sent?.body).toEqual(PNG)
			expect(new URL(sent!.url).searchParams.get('name')).toBe('品牌標誌.png')
			expect(new URL(sent!.url).searchParams.get('mediaType')).toBe('image/png')
			const [uploaded] = await listed(id)
			expect(uploaded).toMatchObject({ name: '品牌標誌.png', deleted: false })
			// 點陣圖：縮圖和在新分頁開啟。
			const row = page.locator(`[data-asset="${uploaded!.id}"]`)
			await row.locator('[data-asset-thumbnail]').waitFor()
			expect(await row.locator('[data-asset-open]').getAttribute('target')).toBe('_blank')
			expect(await row.locator('[data-asset-open]').innerText()).toBe('Open')
			// 頁面跟著重新讀變更集：寫入序號變成 1。
			await page.locator('[data-change-set-sequence]', { hasText: /\b1\b/u }).waitFor({ timeout: 10_000 })

			// 改名。
			await row.locator('[data-asset-rename]').click()
			await page.locator('[data-asset-rename-input]').fill('logo.png')
			await page.locator('[data-asset-rename-submit]').click()
			await row.locator('[data-asset-name]', { hasText: /^logo\.png$/u }).waitFor({ timeout: 15_000 })

			// 替換：名稱不變，內容換掉。
			await row.locator('[data-asset-replace]').click()
			await dialog(page).getByText(/Replace ⁨?logo\.png⁩?/u).first().waitFor()
			expect(await page.locator('[data-asset-name-input]').count()).toBe(0)
			await page.locator('[data-asset-file-input]').setInputFiles({ name: 'other.png', mimeType: 'image/png', buffer: PNG2 })
			await page.locator('[data-asset-file-submit]').click()
			await dialog(page).waitFor({ state: 'hidden', timeout: 15_000 })
			await expect.poll(async () => (await listed(id))[0]?.digest, { timeout: 10_000 }).not.toBe(uploaded!.digest)
			const content = await api(server.account, 'GET', `${assetsApi(id)}/${uploaded!.id}/content`)
			expect(Buffer.from(await content.arrayBuffer())).toEqual(PNG2)

			// 軟刪除要先確認；之後只在「包括已刪除的」裡，可以復原。
			await row.locator('[data-asset-delete]').click()
			await dialog(page).getByText('can be restored in this change set').waitFor()
			await page.locator('[data-confirm-submit]').click()
			await page.locator('[data-assets-empty]').waitFor({ timeout: 15_000 })
			await page.locator('[data-asset-filter] [data-choice="all"]').click()
			const deletedRow = page.locator(`[data-asset="${uploaded!.id}"][data-asset-deleted]`)
			await deletedRow.waitFor({ timeout: 15_000 })
			expect(await deletedRow.locator('[data-asset-open], [data-asset-rename], [data-asset-replace], [data-asset-delete]').count()).toBe(0)
			await deletedRow.locator('[data-asset-restore]').click()
			await page.locator(`[data-asset="${uploaded!.id}"]:not([data-asset-deleted])`).waitFor({ timeout: 15_000 })
			expect(await listed(id)).toMatchObject([{ id: uploaded!.id, name: 'logo.png', deleted: false }])
			// 沒有引用的（第 1 階段還沒有資源能引用 Asset，所以每個都列出來）。
			await page.locator('[data-asset-filter] [data-choice="unreferenced"]').click()
			await page.locator(`[data-asset="${uploaded!.id}"]`).waitFor({ timeout: 15_000 })
		}
		finally { await close(context, page) }
	}, 180_000)

	it('says a file is over the platform limit before sending it, and offers other types as downloads', async () => {
		const id = await openChangeSet('Limits')
		const { context, page } = await signedIn(server.account)
		try {
			let posts = 0
			await page.route(url => url.pathname === assetsApi(id), route => route.request().method() === 'POST' ? (posts++, route.fallback()) : route.fallback())
			await go(page, detailPath(id))
			await page.locator('[data-asset-upload]').click()
			// 預設的上限是 2 MiB。
			await page.locator('[data-asset-file-input]').setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: Buffer.alloc(2 * 1024 * 1024 + 1) })
			// 四捨五入之後看起來一樣大時，改用位元組數說。
			expect(await dialog(page).locator('[data-slot="error"]').innerText()).toBe('This file is 2,097,153 B; each file can be at most 2,097,152 B.')
			expect(await page.locator('[data-asset-file-submit]').isDisabled()).toBe(true)
			await page.locator('[data-asset-file-input]').setInputFiles({ name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) })
			await dialog(page).locator('[data-slot="error"]', { hasText: 'This file is empty.' }).waitFor()
			expect(await page.locator('[data-asset-file-submit]').isDisabled()).toBe(true)
			// 文字檔：上傳之後是下載連結，不在新分頁開啟。
			await page.locator('[data-asset-file-input]').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') })
			await page.locator('[data-asset-file-submit]').click()
			await page.locator('[data-asset-name]', { hasText: 'notes.txt' }).waitFor({ timeout: 15_000 })
			const open = page.locator('[data-asset-open]')
			expect(await open.innerText()).toBe('Download')
			expect(await open.getAttribute('download')).toBe('notes.txt')
			expect(await open.getAttribute('target')).toBeNull()
			expect(await page.locator('[data-asset-thumbnail]').count()).toBe(0)
			expect(posts).toBe(1)
		}
		finally { await close(context, page) }
	}, 120_000)

	it('shows the server\'s refusal, reloads the list and lets the same dialog retry with the new revision when the Asset changed meanwhile', async () => {
		const id = await openChangeSet('Stale')
		const upload = await fetch(`${server.origin}${assetsApi(id)}?name=a.png&mediaType=image%2Fpng`, { method: 'POST', headers: { ...server.headers, 'content-type': 'application/octet-stream' }, body: PNG })
		expect(upload.status, await upload.clone().text()).toBe(201)
		const { asset } = await upload.json() as { asset: ListedAsset }
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, detailPath(id))
			const row = page.locator(`[data-asset="${asset.id}"]`)
			await row.waitFor({ timeout: 15_000 })
			const sent: { method: string; revision: string | null }[] = []
			page.on('request', (request) => {
				const url = new URL(request.url())
				if (!url.pathname.startsWith(`${assetsApi(id)}/`)) return
				if (request.method() === 'PATCH') sent.push({ method: 'PATCH', revision: (request.postDataJSON() as { expectedRevision: string }).expectedRevision })
				if (request.method() === 'PUT') sent.push({ method: 'PUT', revision: url.searchParams.get('expectedRevision') })
			})
			// 頁面讀到之後，有人（例如 Agent）改了名稱。
			const renamed = await api(server.account, 'PATCH', `${assetsApi(id)}/${asset.id}`, { expectedRevision: asset.revision, name: 'by-agent.png' })
			expect(renamed.status).toBe(200)
			await row.locator('[data-asset-rename]').click()
			await page.locator('[data-asset-rename-input]').fill('mine.png')
			await page.locator('[data-asset-rename-submit]').click()
			// en-US 顯示伺服器自己的訊息。
			await page.getByText(/changed since it was read/u).first().waitFor({ timeout: 15_000 })
			await row.locator('[data-asset-name]', { hasText: 'by-agent.png' }).waitFor({ timeout: 15_000 })
			expect((await listed(id))[0]?.name).toBe('by-agent.png')
			// 對話框還開著、輸入的保留；再按一次帶重新讀到的 revision，成功。
			expect(await page.locator('[data-asset-rename-input]').inputValue()).toBe('mine.png')
			await page.locator('[data-asset-rename-submit]').click()
			await row.locator('[data-asset-name]', { hasText: 'mine.png' }).waitFor({ timeout: 15_000 })
			await dialog(page).waitFor({ state: 'hidden' })
			const afterAgent = (await (await api(server.account, 'GET', `${assetsApi(id)}/${asset.id}`)).json() as { asset: ListedAsset }).asset
			expect(afterAgent.name).toBe('mine.png')
			expect(sent.map(item => item.method)).toEqual(['PATCH', 'PATCH'])
			expect(sent[0]!.revision).toBe(asset.revision)
			expect(sent[1]!.revision).not.toBe(asset.revision)

			// 替換也一樣：選好檔案之後有人又改了，第一次 409，同一個對話框再按一次成功。
			await row.locator('[data-asset-replace]').click()
			await page.locator('[data-asset-file-input]').setInputFiles({ name: 'other.png', mimeType: 'image/png', buffer: PNG2 })
			expect((await api(server.account, 'PATCH', `${assetsApi(id)}/${asset.id}`, { expectedRevision: afterAgent.revision, name: 'agent-again.png' })).status).toBe(200)
			await page.locator('[data-asset-file-submit]').click()
			await row.locator('[data-asset-name]', { hasText: 'agent-again.png' }).waitFor({ timeout: 15_000 })
			expect(await dialog(page).isVisible()).toBe(true)
			await page.locator('[data-asset-file-submit]').click()
			await dialog(page).waitFor({ state: 'hidden', timeout: 15_000 })
			const content = await api(server.account, 'GET', `${assetsApi(id)}/${asset.id}/content`)
			expect(Buffer.from(await content.arrayBuffer())).toEqual(PNG2)
			expect(sent.slice(2).map(item => item.method)).toEqual(['PUT', 'PUT'])
			expect(sent[2]!.revision).toBe(afterAgent.revision)
			expect(sent[3]!.revision).not.toBe(afterAgent.revision)
		}
		finally { await close(context, page) }
	}, 120_000)

	it('declares the type from the extension when the browser gives none, and asks for it when that is unknown too', async () => {
		const id = await openChangeSet('Types')
		const { context, page } = await signedIn(server.account)
		try {
			const declared: (string | null)[] = []
			page.on('request', (request) => {
				const url = new URL(request.url())
				if (request.method() === 'POST' && url.pathname === assetsApi(id)) declared.push(url.searchParams.get('mediaType'))
			})
			await go(page, detailPath(id))
			// 瀏覽器沒給類型、副檔名認得：照副檔名宣告，不必選。
			await page.locator('[data-asset-upload]').click()
			await pickUntyped(page, 'photo.PNG', PNG)
			expect(await page.locator('[data-asset-type-detected]').innerText()).toContain('image/png')
			expect(await page.locator('[data-asset-type-select]').count()).toBe(0)
			await page.locator('[data-asset-file-submit]').click()
			await page.locator('[data-asset-name]', { hasText: 'photo.PNG' }).waitFor({ timeout: 15_000 })
			await dialog(page).waitFor({ state: 'hidden' })
			// 沒有副檔名：要選類型才能送出；選了 PNG，認得出的 PNG 內容就不會因為宣告成 octet-stream 被拒絕。
			await page.locator('[data-asset-upload]').click()
			await pickUntyped(page, 'logo', PNG)
			expect(await page.locator('[data-asset-type-detected]').count()).toBe(0)
			expect(await page.locator('[data-asset-file-submit]').isDisabled()).toBe(true)
			await page.locator('[data-asset-type-select]').click()
			await page.getByRole('option', { name: 'image/png', exact: true }).click()
			await page.locator('[data-asset-file-submit]').click()
			await page.locator('[data-asset-name]', { hasText: /^logo$/u }).waitFor({ timeout: 15_000 })
			expect(declared).toEqual(['image/png', 'image/png'])
			expect((await listed(id)).map(item => item.name).sort()).toEqual(['logo', 'photo.PNG'])
		}
		finally { await close(context, page) }
	}, 120_000)

	it('lets a member without any write permission see and open Assets, with no write controls', async () => {
		const id = await openChangeSet('Read only')
		const upload = await fetch(`${server.origin}${assetsApi(id)}?name=a.png&mediaType=image%2Fpng`, { method: 'POST', headers: { ...server.headers, 'content-type': 'application/octet-stream' }, body: PNG })
		expect(upload.status).toBe(201)
		const { context, page } = await signedIn(reader)
		try {
			await go(page, detailPath(id))
			await page.locator('[data-asset-name]', { hasText: 'a.png' }).waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-asset-open]').count()).toBe(1)
			for (const control of ['[data-asset-upload]', '[data-asset-rename]', '[data-asset-replace]', '[data-asset-delete]', '[data-asset-restore]'])
				expect(await page.locator(control).count(), control).toBe(0)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('speaks Traditional Chinese with Asset kept in English', async () => {
		const id = await openChangeSet('zh-TW')
		const { context, page } = await signedIn(server.account, { locale: 'zh-TW' })
		try {
			await go(page, detailPath(id))
			await page.locator('[data-assets-empty]').waitFor({ timeout: 15_000 })
			expect(await page.locator('#assets-heading').innerText()).toBe('Asset')
			expect(await page.locator('[data-assets-empty]').innerText()).toBe('這個變更集裡沒有 Asset。')
			expect(await page.locator('[data-asset-upload]').innerText()).toBe('上傳 Asset')
		}
		finally { await close(context, page) }
	}, 90_000)

	it('keeps its targets at least 24 by 24 on desktop and 44 by 44 on touch, in the panel and its dialogs', async () => {
		const id = await openChangeSet('Targets')
		const upload = await fetch(`${server.origin}${assetsApi(id)}?name=a.png&mediaType=image%2Fpng`, { method: 'POST', headers: { ...server.headers, 'content-type': 'application/octet-stream' }, body: PNG })
		expect(upload.status).toBe(201)
		const findings: string[] = []
		const measure = (page: Page, scope: string, min: number) => page.evaluate(([selector, minimum]) => {
			const found: string[] = []
			for (const element of Array.from(document.querySelectorAll<HTMLElement>(`${selector} :is(button, a[href], input:not([type="hidden"]), textarea, [role="checkbox"], [role="radio"])`))) {
				const rect = element.getBoundingClientRect()
				if (rect.width <= 1 || rect.height <= 1 || (element as HTMLInputElement).disabled || element.matches('.sr-only')) continue
				if (rect.width < minimum - 0.01 || rect.height < minimum - 0.01) found.push(`${Math.round(rect.width)}x${Math.round(rect.height)} ${element.tagName} ${(element.textContent || element.getAttribute('aria-label') || '').trim().slice(0, 30)}`)
			}
			return found
		}, [scope, min] as const)
		for (const touch of [false, true]) {
			const { context, page } = await signedIn(server.account, { touch })
			try {
				const min = touch ? 44 : 24
				await go(page, detailPath(id))
				await page.locator('[data-asset-thumbnail]').waitFor({ timeout: 15_000 })
				findings.push(...(await measure(page, '[data-asset-panel]', min)).map(item => `${touch ? 'touch' : 'desktop'} panel: ${item}`))
				for (const open of ['[data-asset-upload]', '[data-asset-rename]', '[data-asset-replace]', '[data-asset-delete]']) {
					await page.locator(open).click()
					await dialog(page).waitFor()
					await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'))
					await painted(page)
					findings.push(...(await measure(page, '[role="dialog"]', min)).map(item => `${touch ? 'touch' : 'desktop'} ${open}: ${item}`))
					await page.keyboard.press('Escape')
					await dialog(page).waitFor({ state: 'hidden' })
				}
			}
			finally { await close(context, page) }
		}
		expect(findings).toEqual([])
	}, 180_000)
})
