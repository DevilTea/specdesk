import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright'
import { provisionTokenDetails } from './support/access'
import { addWorkspaceProjectMember, createPasswordAccount, signIn, uniqueUsername, type TestAccount } from './support/accounts'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * 專案設定和平台管理的 Workbench：破壞性和安全相關的動作（P0-18 第二個 PR 的 review）。驗收依據：22 §1.2（移除成員和停用帳號之前
 * 列出受影響的 token、D198 比照 D27 的確認、D200）、23 §2（讀不到 Workspace 設定時標出來）、23 §7（D27、D201、D226）、29 §2–§8
 * （封存、解除封存、刪除、平台管理員）、Rule 01a116f0-9461-77fe-8ce2-ee89ba0d4ef0（點擊目標）。少見的伺服器狀態（SSH 遠端、
 * HTTPS token、刪不掉的備份 ref、慢的或失敗的回應）用 `page.route` 改寫回應，其他都打真正的伺服器（暫時的 SPECDESK_HOME、
 * 本機的 bare repo）。
 */

let server: WorkbenchServer
let browser: Browser
/** 平台管理員，不是伺服器專案的成員。 */
let admin: TestAccount
/** 伺服器專案的成員，只有 UX 職責（沒有專案管理）。 */
let reader: TestAccount

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	admin = { ...await createPasswordAccount({ home: server.home, admin: true }), nickname: 'admin' }
	reader = { ...await createPasswordAccount({ home: server.home }), nickname: 'reader' }
	await addWorkspaceProjectMember(server.workspaceRoot, reader.id, { home: server.home, templates: ['ux'] })
}, 60_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
})

const slug = () => server.project.slug

async function signedIn(account: Readonly<{ username: string; password: string }>, touch = false): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, account)
	const context = await browser.newContext({ viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 }, colorScheme: 'light', ...(touch ? { hasTouch: true, isMobile: true } : {}) })
	await context.addInitScript(() => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', 'en-US')
	})
	await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Lax' }])
	return { context, page: await context.newPage() }
}

const go = (page: Page, path: string) => page.goto(`${server.origin}${path}`, { waitUntil: 'networkidle' })
const dialog = (page: Page) => page.getByRole('dialog')

/** 帶著某個帳號的 session 呼叫 API（改變狀態的請求帶 Origin）。 */
async function api(account: Readonly<{ username: string; password: string }>, method: string, path: string, body?: unknown): Promise<Response> {
	const cookie = await signIn(server.origin, account)
	return fetch(`${server.origin}${path}`, { method, headers: { cookie: `${cookie.name}=${cookie.value}`, origin: server.origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

/** 平台管理員建立一個設定中的專案，初始職責給 `owner`（預設是平台管理員自己）。 */
async function createProject(owner: TestAccount = admin): Promise<Readonly<{ slug: string; name: string }>> {
	const name = `Fresh ${uniqueUsername('p').slice(-6)}`
	const projectSlug = name.toLowerCase().replace(/[^a-z0-9]+/gu, '-')
	const response = await api(admin, 'POST', '/api/projects', { name, slug: projectSlug, assignments: [{ account: owner.username, templates: ['project-admin', 'project-settings'] }] })
	expect(response.status, await response.clone().text()).toBe(201)
	return { slug: projectSlug, name }
}

/** 頁面裡小於 `minimum` 的互動元件（對話框裡）。和 chrome-quality-browser 的 TARGET_PROBE 同一套規則。 */
function smallTargets(page: Page, minimum: number): Promise<string[]> {
	return page.evaluate((min) => {
		const found: string[] = []
		const selector = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="switch"], [role="checkbox"], [role="radio"], [role="tab"], [role="option"]'
		for (const element of Array.from(document.querySelectorAll<HTMLElement>(`[role="dialog"] :is(${selector})`))) {
			const style = getComputedStyle(element)
			if (style.display === 'none' || style.visibility === 'hidden' || (element as HTMLInputElement).disabled) continue
			const rect = element.getBoundingClientRect()
			if (rect.width <= 1 || rect.height <= 1 || element.matches('.sr-only')) continue
			if (rect.width < min - 0.01 || rect.height < min - 0.01) found.push(`${Math.round(rect.width)}x${Math.round(rect.height)} ${element.tagName.toLowerCase()} ${(element.getAttribute('aria-label') || element.textContent || '').trim().slice(0, 30)}`)
		}
		return found
	}, minimum)
}

describe('dialog targets (Rule 01a116f0-9461-77fe-8ce2-ee89ba0d4ef0)', () => {
	it('are at least 24 by 24 CSS pixels on desktop and 44 by 44 on touch in the forms that open in dialogs', async () => {
		const findings: string[] = []
		for (const touch of [false, true]) {
			const minimum = touch ? 44 : 24
			for (const [who, path, trigger, ready] of [
				['owner', `/projects/${slug()}/tokens`, '[data-token-create]', '[data-token-form]'],
				['owner', `/projects/${slug()}/roles`, '[data-role-create]', '[data-role-form]'],
				['owner', `/projects/${slug()}/members`, '[data-member-add]', '[data-member-add-form]'],
				['admin', '/admin/accounts', '[data-account-create]', '[data-account-create-form]'],
			] as const) {
				const { context, page } = await signedIn(who === 'admin' ? admin : server.account, touch)
				try {
					await go(page, path)
					await page.locator(trigger).click()
					await page.locator(ready).waitFor()
					// 對話框開啟的動畫（縮放）結束之後再量：固定等 300 毫秒，在慢的 runner 上會量到還在縮放的對話框（issue #108）。
					await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'))
					for (const finding of await smallTargets(page, minimum)) findings.push(`${touch ? 'touch' : 'desktop'} ${path}: ${finding}`)
				}
				// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
			}
		}
		expect(findings).toEqual([])
	}, 240_000)
})

describe('removing a member (22 §1.2) and revoking their tokens (D200)', () => {
	it('lists only the tokens of the member being removed, and confirms only after they are listed', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, `/projects/${slug()}/members`)
			// 讀者的回應由測試放行（確認鈕停用的檢查做完之後），Owner 的兩個舊回應放在它之後才回來：舊的回應比新的晚到，也不能
			// 蓋掉讀者的清單。
			let releaseReader!: () => void
			const readerHeld = new Promise<void>((resolve) => { releaseReader = resolve })
			let ownerHeld = Promise.resolve()
			await page.route('**/members/*/tokens', async (route) => {
				if (route.request().url().includes(server.account.id)) {
					const waitFor = readerHeld.then(() => new Promise<void>(resolve => setTimeout(resolve, 300)))
					ownerHeld = ownerHeld.then(() => waitFor)
					await waitFor
				}
				else await readerHeld
				await route.continue()
			})
			// 先開 Owner 的 token 清單和 Owner 的移除確認（都還在讀），關掉之後再開讀者的移除確認。
			for (const button of ['[data-member-tokens]', '[data-member-remove]']) {
				await page.locator(`[data-member="${server.account.username}"] ${button}`).click()
				await dialog(page).waitFor()
				await page.keyboard.press('Escape')
				await dialog(page).waitFor({ state: 'hidden' })
			}
			await page.locator(`[data-member="${reader.username}"] [data-member-remove]`).click()
			await page.locator('[data-member-remove-tokens]').waitFor()
			expect(await page.locator('[data-confirm-submit]').isDisabled()).toBe(true)
			releaseReader()
			// 等 Owner 的兩個舊回應都回來（在讀者的之後）再看。
			await ownerHeld
			await page.waitForResponse(response => response.url().includes(server.account.id), { timeout: 5_000 }).catch(() => undefined)
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
			const listed = await page.locator('[data-member-remove-tokens]').innerText()
			expect(listed).not.toContain('test tester')
			expect(listed).toContain('No active tokens.')
			expect(await page.locator('[data-confirm-submit]').isEnabled()).toBe(true)
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('keeps the removal unconfirmable when the tokens cannot be listed, and offers a retry', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, `/projects/${slug()}/members`)
			await page.route('**/members/*/tokens', route => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ status: 'failed', code: 'request.internal_error', message: 'boom' }) }))
			await page.locator(`[data-member="${reader.username}"] [data-member-remove]`).click()
			await page.locator('[data-member-remove-tokens] [data-load-error]').waitFor({ timeout: 10_000 })
			expect(await page.locator('[data-confirm-submit]').isDisabled()).toBe(true)
			await page.unroute('**/members/*/tokens')
			await page.locator('[data-member-remove-tokens] [data-load-error]').getByRole('button', { name: 'Retry' }).click()
			await page.locator('[data-member-remove-tokens]').getByText('No active tokens.').waitFor({ timeout: 10_000 })
			expect(await page.locator('[data-confirm-submit]').isEnabled()).toBe(true)
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('lets a project administrator revoke a member\'s token (D200)', async () => {
		const token = await provisionTokenDetails(server.workspaceRoot, { nickname: 'reader', kind: 'agent', accountId: reader.id }, { home: server.home })
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, `/projects/${slug()}/members`)
			await page.locator(`[data-member="${reader.username}"] [data-member-tokens]`).click()
			await page.locator('[data-member-token-revoke="test reader"]').click()
			await dialog(page).getByText('No active tokens.').waitFor({ timeout: 10_000 })
			expect((await fetch(`${server.origin}/api/projects/${slug()}/workspace`, { headers: { authorization: `Bearer ${token.token}` } })).status).toBe(401)
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('says the token can no longer be used, and not that it was revoked, when it already ended (D545 (7))', async () => {
		const token = await provisionTokenDetails(server.workspaceRoot, { nickname: 'late', kind: 'agent', accountId: reader.id }, { home: server.home })
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, `/projects/${slug()}/members`)
			await page.locator(`[data-member="${reader.username}"] [data-member-tokens]`).click()
			await page.locator('[data-member-token-revoke="test late"]').waitFor()
			// 清單讀好之後，另一位管理者先撤銷了。
			expect((await api(server.account, 'DELETE', `/api/projects/${slug()}/tokens/${token.tokenId}`)).status).toBe(200)
			await page.locator('[data-member-token-revoke="test late"]').click()
			await page.locator('[data-slot="title"]').filter({ hasText: 'This token can no longer be used' }).first().waitFor({ timeout: 10_000 })
			await dialog(page).getByText('No active tokens.').waitFor({ timeout: 10_000 })
			expect(await page.locator('[data-slot="title"]').filter({ hasText: 'Revoked test late' }).count()).toBe(0)
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)
})

describe('platform accounts (22 §1.2, 29 §2–§3, D187, D195)', () => {
	it('lists what deactivating affects before it confirms, then deactivates, restores and resets the password', async () => {
		const person = await createPasswordAccount({ home: server.home })
		const project = await createProject({ ...person, nickname: 'person' })
		const created = await api(person, 'POST', `/api/projects/${project.slug}/tokens`, { name: 'person laptop', type: 'personal', expiresInDays: 5 })
		expect(created.status, await created.clone().text()).toBe(201)
		const { context, page } = await signedIn(admin)
		try {
			await go(page, '/admin/accounts')
			const row = page.locator(`[data-account="${person.username}"]`)
			await row.locator('[data-account-deactivate]').click()
			await page.locator('[data-account-impact-tokens]').waitFor({ timeout: 10_000 })
			expect(await page.locator('[data-account-impact-tokens]').innerText()).toContain('person laptop')
			expect(await page.locator('[data-account-impact-unmanaged]').innerText()).toContain(project.name)
			await page.locator('[data-confirm-submit]').click()
			await row.locator('[data-account-inactive]').waitFor({ timeout: 10_000 })
			// 他的 token 已經撤銷（恢復之後也不會回來）。
			expect((await (await api(admin, 'GET', `/api/platform/accounts/${person.id}/deactivation-impact`)).json() as { tokens: unknown[] }).tokens).toEqual([])
			await row.locator('[data-account-restore]').click()
			await page.locator('[data-confirm-submit]').click()
			await row.locator('[data-account-inactive]').waitFor({ state: 'detached', timeout: 10_000 })
			await row.locator('[data-account-reset]').click()
			await page.locator('[data-confirm-submit]').click()
			const link = (await page.locator('[data-secret-value]').textContent({ timeout: 10_000 }))!.trim()
			expect(link).toMatch(/\/setup-password#specdesk_setup_/u)
			await page.locator('[data-account-link-done]').click()
			expect(await page.content()).not.toContain(link.split('#')[1])
			// 重設密碼清掉了目前的密碼。
			expect((await fetch(`${server.origin}/api/auth/sign-in`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.origin }, body: JSON.stringify({ identifier: person.username, password: person.password }) })).status).toBe(401)
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 120_000)

	it('waits for the impact list before deactivating, and says so when it cannot be read', async () => {
		const person = await createPasswordAccount({ home: server.home })
		const { context, page } = await signedIn(admin)
		try {
			await go(page, '/admin/accounts')
			await page.route('**/deactivation-impact', route => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ status: 'failed', code: 'request.internal_error', message: 'boom' }) }))
			await page.locator(`[data-account="${person.username}"] [data-account-deactivate]`).click()
			await page.locator('[data-account-impact] [data-load-error]').waitFor({ timeout: 10_000 })
			expect(await page.locator('[data-confirm-submit]').isDisabled()).toBe(true)
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)
})

describe('archiving, unarchiving and deleting projects (29 §2, §7, D197)', () => {
	it('archives and unarchives a project from its settings', async () => {
		const project = await createProject()
		const { context, page } = await signedIn(admin)
		try {
			await go(page, `/projects/${project.slug}/settings`)
			await page.locator('[data-project-archive-open]').click()
			await page.locator('[data-confirm-submit]').click()
			await page.locator('[data-project-archived]').waitFor({ timeout: 30_000 })
			await page.locator('[data-project-unarchive]').click()
			await page.locator('[data-project-archived]').waitFor({ state: 'detached', timeout: 15_000 })
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('lets a platform administrator who is not a member unarchive, and only then make himself a project administrator', async () => {
		const project = await createProject(reader)
		expect((await api(admin, 'POST', `/api/projects/${project.slug}/archive`)).status).toBe(200)
		const { context, page } = await signedIn(admin)
		try {
			await go(page, `/projects/${project.slug}`)
			const notice = page.locator('[data-project-not-member]')
			await notice.waitFor({ timeout: 15_000 })
			// 封存中不能加成員（D197）：不提供「把我加成專案管理」，只提供解除封存。
			expect(await notice.getByRole('button', { name: 'Make me a project administrator' }).count()).toBe(0)
			await notice.getByRole('button', { name: 'Unarchive project' }).click()
			await page.locator('[data-project-archived]').waitFor({ state: 'detached', timeout: 15_000 })
			await notice.getByRole('button', { name: 'Make me a project administrator' }).click()
			await page.locator('[data-project-tabs]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-project-not-member]').count()).toBe(0)
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('offers unarchive instead of assignment on the platform project list', async () => {
		const project = await createProject(reader)
		expect((await api(admin, 'POST', `/api/projects/${project.slug}/archive`)).status).toBe(200)
		const { context, page } = await signedIn(admin)
		try {
			await go(page, '/admin/projects')
			const row = page.locator(`[data-admin-project="${project.slug}"]`)
			await row.waitFor()
			expect(await row.locator('[data-admin-project-assign]').count()).toBe(0)
			await row.locator('[data-admin-project-unarchive]').click()
			await row.locator('[data-admin-project-assign]').waitFor({ timeout: 15_000 })
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('deletes an archived project only after its name is typed, and lists the backup refs left on the Git host', async () => {
		const project = await createProject()
		expect((await api(admin, 'POST', `/api/projects/${project.slug}/archive`)).status).toBe(200)
		const { context, page } = await signedIn(admin)
		try {
			// 真的刪除；回應另外加上一個刪不掉的備份 ref（本機的測試沒有遠端備份）。
			await page.route(`**/api/platform/projects/${project.slug}/delete`, async (route: Route) => {
				const response = await route.fetch()
				const body = await response.json() as Record<string, unknown>
				await route.fulfill({ response, json: { ...body, remainingBackupRefs: ['refs/specdesk/backups/left-behind'] } })
			})
			await go(page, '/admin/projects')
			await page.locator(`[data-admin-project="${project.slug}"] [data-admin-project-delete]`).click()
			expect(await page.locator('[data-confirm-submit]').isDisabled()).toBe(true)
			await page.locator('[data-confirm-text]').fill(project.name.toUpperCase())
			expect(await page.locator('[data-confirm-submit]').isDisabled()).toBe(true)
			await page.locator('[data-confirm-text]').fill(project.name)
			await page.locator('[data-confirm-submit]').click()
			await page.locator('[data-admin-project-leftover]').waitFor({ timeout: 30_000 })
			expect(await page.locator('[data-admin-project-leftover]').innerText()).toContain('refs/specdesk/backups/left-behind')
			await page.locator(`[data-admin-project="${project.slug}"]`).waitFor({ state: 'detached', timeout: 15_000 })
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)
})

describe('the connection settings (23 §2, §7)', () => {
	/** 讓連線設定看起來是 SSH 遠端（認證、主機金鑰由呼叫端給）。 */
	async function sshRemote(page: Page, credential: unknown): Promise<void> {
		await page.route(`**/api/projects/${slug()}/repository`, async (route) => {
			if (route.request().method() !== 'GET') return route.continue()
			const response = await route.fetch()
			const body = await response.json() as { repository: Record<string, unknown> }
			await route.fulfill({ response, json: { ...body, repository: { ...body.repository, transport: 'ssh', remoteUrl: 'git@git.example:team/spec.git', knownHosts: null, credential } } })
		})
	}

	it('is read-only for a member without project administration', async () => {
		const { context, page } = await signedIn(reader)
		try {
			await go(page, `/projects/${slug()}/setup`)
			await page.locator('[data-g0-credential]').waitFor({ timeout: 15_000 })
			await expect.poll(() => page.getByText('Only a project administrator can change these settings.').count(), { timeout: 10_000 }).toBe(1)
			expect(await page.locator('[data-g0-credential-replace], [data-g0-credential-form], [data-g0-verify-submit]').count()).toBe(0)
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('keeps unsaved edits of the server copy settings when the settings are read again', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, `/projects/${slug()}/setup`)
			const botName = page.locator('[data-g0-operations] input').nth(1)
			await botName.waitFor({ timeout: 15_000 })
			await botName.fill('Unsaved bot')
			// 驗證會重新讀連線設定。
			const reread = page.waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${slug()}/repository` && response.request().method() === 'GET')
			await page.locator('[data-g0-verify-submit]').click()
			await reread
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
			expect(await botName.inputValue()).toBe('Unsaved bot')
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('confirms the SSH host keys a project administrator checked, never a first connection by itself (D201)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await sshRemote(page, null)
			let confirmed: unknown
			await page.route(`**/api/projects/${slug()}/repository/host-keys/scan`, route => route.fulfill({ json: { host: 'git.example', keys: [{ keyType: 'ssh-ed25519', fingerprint: 'SHA256:aaaa' }, { keyType: 'ecdsa-sha2-nistp256', fingerprint: 'SHA256:bbbb' }] } }))
			await page.route(`**/api/projects/${slug()}/repository/host-keys/confirm`, async (route) => {
				confirmed = route.request().postDataJSON()
				await route.fulfill({ json: { repository: {} } })
			})
			await go(page, `/projects/${slug()}/setup`)
			await page.locator('[data-g0-host-keys-scan]').click()
			const choices = page.locator('[data-g0-host-key-choices]')
			await choices.waitFor()
			const trust = page.getByRole('button', { name: 'Trust checked keys' })
			expect(await trust.isDisabled()).toBe(true)
			await choices.locator('[data-choice="SHA256:aaaa"]').click()
			await trust.click()
			await expect.poll(() => confirmed, { timeout: 4_000 }).toEqual({ fingerprints: ['SHA256:aaaa'] })
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('warns before importing an existing private key and sends it only after the confirmation (D27)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await sshRemote(page, null)
			const sent: unknown[] = []
			await page.route(`**/api/projects/${slug()}/repository/credential`, async (route) => {
				sent.push(route.request().postDataJSON())
				await route.fulfill({ json: { credential: { kind: 'ssh_imported', publicKey: 'ssh-ed25519 AAAA test', fingerprint: 'SHA256:cccc', username: null, expiresAt: null, updatedAt: new Date().toISOString() } } })
			})
			await go(page, `/projects/${slug()}/setup`)
			await page.locator('[data-g0-credential-choice] [data-choice="ssh_import"]').click()
			await page.locator('[data-g0-import-warning]').waitFor()
			await page.locator('[data-g0-credential-form] textarea').fill('-----BEGIN OPENSSH PRIVATE KEY-----\nnot a real key\n-----END OPENSSH PRIVATE KEY-----')
			await page.locator('[data-g0-credential-submit]').click()
			await dialog(page).getByText('An imported key can reach more than this repo').waitFor()
			expect(sent).toEqual([])
			await page.locator('[data-confirm-submit]').click()
			await expect.poll(() => sent.length, { timeout: 4_000 }).toBe(1)
			expect(sent[0]).toMatchObject({ kind: 'ssh_import' })
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('replaces a working credential only behind an explicit action and a confirmation', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			const sent: unknown[] = []
			await page.route(`**/api/projects/${slug()}/repository/credential`, async (route) => {
				sent.push(route.request().postDataJSON())
				await route.continue()
			})
			await go(page, `/projects/${slug()}/setup`)
			await page.locator('[data-g0-credential-current]').waitFor({ timeout: 15_000 })
			// 已經有認證：表單收在「更換認證」後面，不會一按就換掉。
			expect(await page.locator('[data-g0-credential-form]').count()).toBe(0)
			await page.locator('[data-g0-credential-replace]').click()
			await page.locator('[data-g0-credential-submit]').click()
			await dialog(page).getByText('Replace the credential?').waitFor()
			await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
			await dialog(page).waitFor({ state: 'hidden' })
			expect(sent).toEqual([])
			await page.locator('[data-g0-credential-submit]').click()
			await page.locator('[data-confirm-submit]').click()
			await expect.poll(() => sent.length, { timeout: 4_000 }).toBe(1)
			await page.locator('[data-g0-credential-form]').waitFor({ state: 'detached', timeout: 10_000 })
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('updates the HTTPS token expiry reminder as soon as the token is replaced (D226)', async () => {
		const DAY = 86_400_000
		let expiresAt = new Date(Date.now() + 3 * DAY).toISOString()
		const { context, page } = await signedIn(server.account)
		try {
			await page.route(`**/api/projects/${slug()}/repository`, async (route) => {
				if (route.request().method() !== 'GET') return route.continue()
				const response = await route.fetch()
				const body = await response.json() as { repository: Record<string, unknown> }
				await route.fulfill({ response, json: { ...body, repository: { ...body.repository, transport: 'https', credential: { kind: 'https_token', publicKey: null, fingerprint: null, username: null, expiresAt, updatedAt: new Date().toISOString() } } } })
			})
			await page.route(`**/api/projects/${slug()}/repository/credential`, async (route) => {
				expiresAt = new Date(Date.now() + 60 * DAY).toISOString()
				await route.fulfill({ json: { credential: { kind: 'https_token', publicKey: null, fingerprint: null, username: null, expiresAt, updatedAt: new Date().toISOString() } } })
			})
			await go(page, `/projects/${slug()}/setup`)
			await page.locator('[data-credential-expiry="soon"]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-g0-credential-expires]').innerText()).toContain('UTC')
			await page.locator('[data-g0-credential-replace]').click()
			await page.locator('[data-g0-credential-form] input[type="password"]').fill('github_pat_new')
			await page.locator('[data-g0-credential-submit]').click()
			await page.locator('[data-confirm-submit]').click()
			await page.locator('[data-credential-expiry]').waitFor({ state: 'detached', timeout: 10_000 })
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)
})

describe('my tokens (22 §1.2, D179, D186, D198)', () => {
	it('starts a new token with no permissions, says it is read-only, and keeps only what was checked', async () => {
		// 專案管理的權限都不能給 Agent token；加上 UX 職責，上限裡才有撰寫類的權限可勾。
		const roles = await (await api(server.account, 'GET', `/api/projects/${slug()}/roles`)).json() as { roles: { id: string; name: string }[] }
		const adminRole = roles.roles.find(role => role.name === '專案管理')!
		const uxRole = roles.roles.find(role => role.name === 'UX')!
		expect((await api(server.account, 'PATCH', `/api/projects/${slug()}/members/${server.account.id}`, { roleIds: [adminRole.id, uxRole.id] })).status).toBe(200)
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, `/projects/${slug()}/tokens`)
			await page.locator('[data-token-policy]').waitFor({ timeout: 15_000 })
			await page.locator('[data-token-create]').click()
			await page.locator('[data-token-form]').waitFor()
			// 一開始不勾任何權限（沒勾就是唯讀），不會替成員帶上寫入或交付的權限。
			expect(await page.locator('[data-token-form] [data-permission][aria-pressed="true"]').count()).toBe(0)
			expect(await page.locator('[data-token-permissions-help]').innerText()).toContain('can only read')
			// 說明在建立按鈕旁邊，一打開就看得到，不用捲到表單底部。
			const help = (await page.locator('[data-token-permissions-help]').boundingBox())!
			expect(help.y + help.height).toBeLessThanOrEqual(page.viewportSize()!.height)
			const key = page.locator('[data-token-form] [data-permission]:not([disabled])').first()
			const chosen = (await key.getAttribute('data-permission'))!
			await key.click()
			expect(await page.locator('[data-token-permissions-help]').innerText()).not.toContain('can only read')
			// 換類型再換回來：上限變了也不會替成員勾回其他權限。
			await page.locator('[data-token-type]').getByText('Personal token', { exact: true }).click()
			await page.locator('[data-token-type]').getByText('Agent token', { exact: true }).click()
			expect(await page.locator('[data-token-form] [data-permission][aria-pressed="true"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-permission')))).toEqual([chosen])
			await page.locator('[data-token-name]').fill('one key agent')
			await page.locator('[data-token-submit]').click()
			await page.locator('[data-token-reveal-done]').click()
			await page.locator('[data-token="one key agent"]').waitFor({ timeout: 10_000 })
			const listed = await (await api(server.account, 'GET', `/api/projects/${slug()}/tokens`)).json() as { tokens: { name: string; selected: string[] }[] }
			expect(listed.tokens.find(token => token.name === 'one key agent')?.selected).toEqual([chosen])
		}
		finally {
			// 還在處理的 route 不能在關掉之後才讀回應。
			await page.unrouteAll({ behavior: 'ignoreErrors' })
			await context.close()
			await api(server.account, 'PATCH', `/api/projects/${slug()}/members/${server.account.id}`, { roleIds: [adminRole.id] })
		}
	}, 90_000)

	it('adjusts a token\'s name and role restriction, removes the restriction, and revokes it', async () => {
		const roles = await (await api(server.account, 'GET', `/api/projects/${slug()}/roles`)).json() as { roles: { id: string; name: string }[] }
		const adminRole = roles.roles.find(role => role.name === '專案管理')!
		const created = await api(server.account, 'POST', `/api/projects/${slug()}/tokens`, { name: 'scoped agent', type: 'agent', expiresInDays: 5, roleIds: [adminRole.id] })
		expect(created.status, await created.clone().text()).toBe(201)
		const tokenId = (await created.json() as { token: { id: string } }).token.id
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, `/projects/${slug()}/tokens`)
			await page.locator('[data-token="scoped agent"] [data-token-edit]').click()
			const roleChoice = page.locator('[data-token-edit-roles] [data-choice]').first()
			await roleChoice.waitFor()
			expect(await roleChoice.getAttribute('aria-pressed')).toBe('true')
			await roleChoice.click()
			await dialog(page).locator('input').first().fill('unscoped agent')
			await dialog(page).getByRole('button', { name: 'Save' }).click()
			await page.locator('[data-token="unscoped agent"]').waitFor({ timeout: 10_000 })
			const listed = await (await api(server.account, 'GET', `/api/projects/${slug()}/tokens`)).json() as { tokens: { id: string; roleIds: string[] | null; status: string }[] }
			expect(listed.tokens.find(token => token.id === tokenId)).toMatchObject({ roleIds: null })
			await page.locator('[data-token="unscoped agent"] [data-token-revoke]').click()
			await page.locator('[data-confirm-submit]').click()
			await page.locator('[data-token="unscoped agent"] [data-token-status="revoked"]').waitFor({ timeout: 10_000 })
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('marks the selected permissions that a narrower role restriction leaves without effect (D179, D198)', async () => {
		const roles = await (await api(server.account, 'GET', `/api/projects/${slug()}/roles`)).json() as { roles: { id: string; name: string }[] }
		const adminRole = roles.roles.find(role => role.name === '專案管理')!
		const uxRole = roles.roles.find(role => role.name === 'UX')!
		expect((await api(server.account, 'PATCH', `/api/projects/${slug()}/members/${server.account.id}`, { roleIds: [adminRole.id, uxRole.id] })).status).toBe(200)
		const { context, page } = await signedIn(server.account)
		try {
			const created = await api(server.account, 'POST', `/api/projects/${slug()}/tokens`, { name: 'wide agent', type: 'agent', expiresInDays: 5 })
			expect(created.status, await created.clone().text()).toBe(201)
			await go(page, `/projects/${slug()}/tokens`)
			await page.locator('[data-token="wide agent"] [data-token-edit]').click()
			await page.locator('[data-token-edit-roles]').waitFor()
			expect(await page.locator('[data-token-ineffective]').count()).toBe(0)
			// 只代表專案管理的職責：UX 的撰寫權限超出上限，不會生效。
			await page.locator('[data-token-edit-roles]').getByText('專案管理', { exact: true }).click()
			await page.locator('[data-token-ineffective]').waitFor()
			expect(await page.locator('[data-token-ineffective]').innerText()).toContain('ui.write')
		}
		finally {
			await page.unrouteAll({ behavior: 'ignoreErrors' })
			await context.close()
			await api(server.account, 'PATCH', `/api/projects/${slug()}/members/${server.account.id}`, { roleIds: [adminRole.id] })
		}
	}, 90_000)

	it('keeps the expiry within the platform maximum lifetime (D186, D192)', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await page.route(`**/api/projects/${slug()}/tokens`, async (route) => {
				if (route.request().method() !== 'GET') return route.continue()
				const response = await route.fetch()
				const body = await response.json() as { policy: Record<string, unknown> }
				await route.fulfill({ response, json: { ...body, policy: { ...body.policy, maxLifetimeDays: 10 } } })
			})
			await go(page, `/projects/${slug()}/tokens`)
			await page.locator('[data-token-create]').click()
			await page.locator('[data-token-name]').fill('short lived')
			expect(await page.locator('[data-token-days]').inputValue()).toBe('10')
			await page.locator('[data-token-days]').fill('11')
			await page.getByText('Choose 1 to 10 days.').waitFor()
			expect(await page.locator('[data-token-submit]').isDisabled()).toBe(true)
			await page.locator('[data-token-days]').fill('10')
			expect(await page.locator('[data-token-submit]').isEnabled()).toBe(true)
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('says why personal tokens lose elevated permissions, marking unreadable settings (23 §2)', async () => {
		// 原因由伺服器算（tests/platform-projects-tokens.test.ts、tests/platform-projects-last-valid-settings.test.ts）；這裡改寫回應，
		// 只看 Workbench 照原因顯示，不依賴 fixture Workspace 的設定合不合法。
		const { context, page } = await signedIn(server.account)
		try {
			let deniedBy = 'workspace_unreadable'
			await page.route(`**/api/projects/${slug()}/tokens`, async (route) => {
				if (route.request().method() !== 'GET') return route.continue()
				const response = await route.fetch()
				const body = await response.json() as { policy: Record<string, unknown> }
				await route.fulfill({ response, json: { ...body, policy: { ...body.policy, personalTokenElevatedPermissions: 'deny', deniedBy } } })
			})
			const expected = { workspace_unreadable: 'unreadable or invalid', workspace: 'the Workspace settings of this project forbid it', platform: 'the platform settings forbid it' } as const
			for (const reason of Object.keys(expected) as (keyof typeof expected)[]) {
				deniedBy = reason
				await go(page, `/projects/${slug()}/tokens`)
				await page.locator('[data-token-policy]').waitFor({ timeout: 15_000 })
				expect(await page.locator('[data-token-policy]').innerText(), reason).toContain(expected[reason])
			}
		}
		// 還在處理的 route 不能在關掉之後才讀回應。
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)
})
