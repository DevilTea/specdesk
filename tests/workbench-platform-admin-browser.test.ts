import { cp } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { addWorkspaceProjectMember, createPasswordAccount, signIn, uniqueUsername, type TestAccount } from './support/accounts'
import { createBareRepository, type BareRepository } from './support/g0'
import { startWorkbenchServer, WORKBENCH_FIXTURE_WORKSPACE, type WorkbenchServer } from './support/workbench-server'

/**
 * 平台管理和專案設定的 Workbench（P0-18 的第二個 PR）。驗收依據：P0-18 的工作項目（平台管理的帳號和專案、專案的 G0 精靈、
 * 成員、職責、token、唯讀的平台設定），29 §2–§4、§6–§8，22 §1.1、§1.2，D131、D186、D196、D198、D201、D226。
 *
 * 主要情境：平台管理員建立帳號，設定連結只顯示一次 → 本人設定密碼、登入 → 管理員建立專案（設定中只有設定畫面）→ 走完 G0
 * （本機的 bare repo，D26）→ 加成員和職責 → 成員建立 Agent token，token 字串只顯示一次，重新整理之後只剩遮罩，而且真的能用。
 * 另外：唯讀的平台設定不帶任何機密字串、只給平台管理員；HTTPS token 到期前 14 天提醒專案管理者（D226）；個人 token 選了
 * 不能給 Agent 的權限時出現 D198 的警告。全部跑在暫時的 SPECDESK_HOME 和本機的 bare repo 上。
 */

let server: WorkbenchServer
let browser: Browser
let admin: TestAccount
let remote: BareRepository

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	admin = { ...await createPasswordAccount({ home: server.home, admin: true }), nickname: 'admin' }
	remote = await createBareRepository({ prepare: workTree => cp(WORKBENCH_FIXTURE_WORKSPACE, join(workTree, '.specdesk'), { recursive: true }) })
}, 60_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
	await remote?.dispose()
})

async function signedIn(account: Readonly<{ username: string; password: string }>): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, account)
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
	await context.addInitScript(() => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', 'en-US')
	})
	await context.addCookies([{ ...cookie, url: server.origin, httpOnly: true, sameSite: 'Lax' }])
	return { context, page: await context.newPage() }
}

const go = (page: Page, path: string) => page.goto(`${server.origin}${path}`, { waitUntil: 'networkidle' })

describe('platform administration and project settings in the browser (P0-18)', () => {
	it('runs the acceptance: account with a one-time link, project, G0, member and role, then an Agent token shown once', async () => {
		const username = uniqueUsername('mei')
		const slug = `pr2-${username.slice(-6)}`
		const password = 'a long enough passphrase'
		const owner = await signedIn(admin)
		const member = await browser.newContext({ viewport: { width: 1440, height: 900 } })
		await member.addInitScript(() => { localStorage.setItem('specdesk.workbench.locale', 'en-US') })
		try {
			const { page } = owner
			// 1. 平台管理員建立帳號：設定連結只顯示這一次（29 §3）。
			await go(page, '/admin/accounts')
			await page.locator('[data-admin-nav]').waitFor()
			await page.locator('[data-account-create]').click()
			await page.locator('[data-account-username]').fill(username)
			await page.locator('[data-account-display-name]').fill('Mei')
			await page.locator('[data-account-create-submit]').click()
			const link = (await page.locator('[data-secret-value]').textContent({ timeout: 15_000 }))!.trim()
			expect(link).toMatch(new RegExp(`^${server.origin}/setup-password#specdesk_setup_[a-z2-7]{52}$`, 'u'))
			await page.locator('[data-account-link-done]').click()
			await page.locator(`[data-account="${username}"]`).waitFor()
			expect(await page.content()).not.toContain(link.split('#')[1])
			await page.reload({ waitUntil: 'networkidle' })
			await page.locator(`[data-account="${username}"]`).waitFor()
			expect(await page.content()).not.toContain(link.split('#')[1])

			// 2. 本人用連結設定密碼，再登入。
			const own = await member.newPage()
			await own.goto(link, { waitUntil: 'networkidle' })
			await own.locator('[data-setup-new-password]').fill(password)
			await own.locator('[data-setup-confirm-password]').fill(password)
			await own.getByRole('button', { name: 'Set password' }).click()
			await own.waitForURL(url => url.pathname === '/login', { timeout: 15_000 })
			await own.locator('[data-login-password]').fill(password)
			await own.getByRole('button', { name: 'Sign in' }).click()
			await own.waitForURL(url => url.pathname === '/', { timeout: 15_000 })

			// 3. 管理員建立專案：slug 從名稱帶出建議（D196），建立者預設拿到專案管理和專案設定（D131），直接進入 G0。
			await go(page, '/')
			await page.locator('[data-project-create]').click()
			await page.waitForURL(url => url.pathname === '/new-project')
			await page.locator('[data-new-project-name]').fill(`PR2 ${username}`)
			expect(await page.locator('[data-new-project-slug]').inputValue()).toBe(`pr2-${username}`.slice(0, 40).replace(/-+$/u, ''))
			await page.locator('[data-new-project-slug]').fill(slug)
			await page.locator('[data-new-project-submit]').click()
			await page.waitForURL(url => url.pathname === `/projects/${slug}/setup`, { timeout: 15_000 })
			// 設定中只顯示設定畫面（29 §6、§8）：沒有總覽和 token 的分頁，直接打開時導到 G0。
			// waitForURL 不等分頁畫出來：重試到分頁列出現為止。
			const tabs = page.locator('[data-project-tabs] a')
			await expect.poll(async () => (await tabs.evaluateAll(links => links.map(link => new URL((link as HTMLAnchorElement).href).pathname))).sort(), { timeout: 10_000 }).toEqual([`/projects/${slug}/members`, `/projects/${slug}/roles`, `/projects/${slug}/settings`, `/projects/${slug}/setup`])
			await go(page, `/projects/${slug}/tokens`)
			await page.waitForURL(url => url.pathname === `/projects/${slug}/setup`, { timeout: 15_000 })

			// 4. G0：遠端是本機的 bare repo，認證只有「不用認證」，驗證讀寫，clone。
			await page.locator('[data-g0-remote-url]').fill(remote.path)
			await page.locator('[data-g0-remote-submit]').click()
			await page.locator('[data-g0-credential-form]').waitFor({ timeout: 15_000 })
			await page.locator('[data-g0-credential-submit]').click()
			await page.locator('[data-g0-credential-current]').waitFor({ timeout: 15_000 })
			await page.locator('[data-g0-verify-submit]').click()
			await page.locator('[data-g0-default-branch]').waitFor({ timeout: 30_000 })
			expect(await page.locator('[data-g0-default-branch]').textContent()).toContain('main')
			await page.locator('[data-g0-clone-submit]').click()
			await page.waitForURL(url => url.pathname === `/projects/${slug}`, { timeout: 60_000 })
			await page.locator('[data-project-state="ready"]').waitFor({ timeout: 15_000 })

			// 5. 加成員和職責：輸入完整的帳號名稱，給 UX 職責。
			await go(page, `/projects/${slug}/members`)
			await page.locator('[data-member-add]').click()
			await page.locator('[data-member-add-username]').fill(username)
			await page.locator('[data-member-add-roles]').getByText('UX', { exact: true }).click()
			await page.locator('[data-member-add-submit]').click()
			await page.locator(`[data-member="${username}"]`).waitFor({ timeout: 15_000 })
			expect(await page.locator(`[data-member="${username}"]`).textContent()).toContain('UX')

			// 6. 成員建立 Agent token：字串只顯示一次，重新整理後只剩遮罩，而且真的能讀這個專案。
			await own.goto(`${server.origin}/projects/${slug}/tokens`, { waitUntil: 'networkidle' })
			await own.locator('[data-token-policy]').waitFor({ timeout: 15_000 })
			await own.locator('[data-token-create]').click()
			await own.locator('[data-token-name]').fill('Claude Code')
			await own.locator('[data-token-submit]').click()
			const secret = (await own.locator('[data-secret-value]').textContent({ timeout: 15_000 }))!.trim()
			expect(secret).toMatch(/^specdesk_tk_[a-z2-7]{10}_[a-z2-7]{52}$/u)
			await own.locator('[data-token-reveal-done]').click()
			await own.locator('[data-token="Claude Code"]').waitFor()
			expect(await own.content()).not.toContain(secret)
			await own.reload({ waitUntil: 'networkidle' })
			await own.locator('[data-token="Claude Code"] [data-token-display]').waitFor({ timeout: 15_000 })
			expect(await own.locator('[data-token="Claude Code"] [data-token-display]').textContent()).toMatch(/^specdesk_tk_[a-z2-7]{10}_\*+$/u)
			expect(await own.content()).not.toContain(secret)
			const read = await fetch(`${server.origin}/api/projects/${slug}/workspace`, { headers: { authorization: `Bearer ${secret}` } })
			expect(read.status).toBe(200)
		}
		finally {
			await owner.context.close()
			await member.close()
		}
	}, 240_000)

	it('shows the platform settings read-only to a platform administrator, without any secret value', async () => {
		const { context, page } = await signedIn(admin)
		try {
			await go(page, '/admin/settings')
			const row = page.locator('[data-setting="SPECDESK_SECRET_KEY"]')
			await row.waitFor({ timeout: 15_000 })
			expect(await row.textContent()).toContain('Set')
			expect(await page.locator('[data-setting="SPECDESK_HOME"]').textContent()).toContain(server.home)
			expect(await page.content()).not.toContain(process.env.SPECDESK_SECRET_KEY!)
		}
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('keeps platform administration away from an account that is not a platform administrator', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await go(page, '/')
			await page.locator('[data-projects-list]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-admin-nav]').count()).toBe(0)
			expect(await page.locator('[data-project-create]').count()).toBe(0)
			await go(page, '/admin/settings')
			await page.locator('[data-load-error]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-setting]').count()).toBe(0)
		}
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)
})

describe('the HTTPS token expiry reminder (D226)', () => {
	const DAY = 86_400_000
	/** 等外殼讀完連線設定（提醒照它算）。 */
	const repositoryResponse = (page: Page) => page.waitForResponse(response => new URL(response.url()).pathname === `/api/projects/${server.project.slug}/repository` && response.request().method() === 'GET', { timeout: 15_000 })

	/** 讓專案的連線設定回答一把 HTTPS token，到期日是現在加上 `days` 天。 */
	async function httpsTokenExpiringIn(page: Page, days: number): Promise<string> {
		const expiresAt = new Date(Date.now() + days * DAY).toISOString()
		await page.route(`**/api/projects/${server.project.slug}/repository`, async (route) => {
			const response = await route.fetch()
			const body = await response.json() as { repository: Record<string, unknown> }
			body.repository = { ...body.repository, transport: 'https', credential: { kind: 'https_token', publicKey: null, fingerprint: null, username: 'x-access-token', expiresAt, updatedAt: new Date().toISOString() } }
			await route.fulfill({ response, json: body })
		})
		return expiresAt
	}

	it('reminds a project administrator from 14 days before the expiry, and always shows the expiry date', async () => {
		for (const [days, expected] of [[5, 'soon'], [13.5, 'soon'], [-1, 'expired'], [15, null], [30, null]] as const) {
			const { context, page } = await signedIn(server.account)
			try {
				await httpsTokenExpiringIn(page, days)
				const repositoryRead = repositoryResponse(page)
				await go(page, `/projects/${server.project.slug}`)
				await page.locator('[data-project-permissions]').waitFor({ timeout: 15_000 })
				await repositoryRead
				if (expected) {
					await page.locator(`[data-credential-expiry="${expected}"]`).waitFor({ timeout: 15_000 })
					if (expected === 'soon') expect(await page.locator('[data-credential-expiry]').textContent(), `${days} days`).toContain(`expires in ${Math.ceil(days)} day`)
				}
				else {
					// 連線設定已經讀到（上面等過回應），提醒照它算出來：下一個畫面更新之後就不會再出現。
					await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
					expect(await page.locator('[data-credential-expiry]').count(), `${days} days`).toBe(0)
				}
				// 到期日在連線設定一律顯示。
				await go(page, `/projects/${server.project.slug}/setup`)
				await page.locator('[data-g0-credential-expires]').waitFor({ timeout: 15_000 })
				expect(await page.locator('[data-g0-credential-expires]').textContent()).toMatch(/\d{4}/u)
			}
			finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
		}
	}, 180_000)

	it('does not remind a member without project administration', async () => {
		const reader = await createPasswordAccount({ home: server.home })
		await addWorkspaceProjectMember(server.workspaceRoot, reader.id, { home: server.home, templates: ['ux'] })
		const { context, page } = await signedIn(reader)
		try {
			await httpsTokenExpiringIn(page, 3)
			// 讓非專案管理者也讀一次連線設定（他打開 G0 頁時會讀），提醒仍然不出現。
			const repositoryRead = repositoryResponse(page)
			await go(page, `/projects/${server.project.slug}/setup`)
			await page.locator('[data-g0-credential-expires]').waitFor({ timeout: 15_000 })
			await repositoryRead
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
			expect(await page.locator('[data-credential-expiry]').count()).toBe(0)
		}
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)
})

describe('personal tokens with elevated permissions (D198)', () => {
	const ADMIN_KEY = '[data-token-form] [data-permission="project.admin"]'
	/** 讓 token 清單回答這個生效的政策（D85：平台和 Workspace 任何一邊禁止就是禁止）。 */
	async function policy(page: Page, value: 'allow' | 'deny'): Promise<void> {
		await page.route(`**/api/projects/${server.project.slug}/tokens`, async (route) => {
			if (route.request().method() !== 'GET') return route.continue()
			const response = await route.fetch()
			const body = await response.json() as { policy: Record<string, unknown> }
			await route.fulfill({ response, json: { ...body, policy: { ...body.policy, personalTokenElevatedPermissions: value } } })
		})
	}

	async function openForm(page: Page): Promise<void> {
		await go(page, `/projects/${server.project.slug}/tokens`)
		await page.locator('[data-token-policy]').waitFor({ timeout: 15_000 })
		await page.locator('[data-token-create]').click()
		await page.locator('[data-token-form]').waitFor()
	}

	it('warns before a personal token carries a key an Agent token cannot have, when the policy allows it', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await policy(page, 'allow')
			await openForm(page)
			// Agent token：專案管理一律不能勾。
			expect(await page.locator(ADMIN_KEY).isDisabled()).toBe(true)
			await page.locator('[data-token-type]').getByText('Personal token', { exact: true }).click()
			expect(await page.locator(ADMIN_KEY).isDisabled()).toBe(false)
			expect(await page.locator('[data-token-elevated-warning]').count()).toBe(0)
			await page.locator(ADMIN_KEY).click()
			await page.locator('[data-token-elevated-warning]').waitFor({ timeout: 5_000 })
			// 比照 D27 匯入私鑰的警告（22 §1.2）：送出前要再確認一次，確認之前不會送出。
			let posted = 0
			await page.route(`**/api/projects/${server.project.slug}/tokens`, async (route) => {
				if (route.request().method() === 'POST') posted++
				await route.fallback()
			})
			await page.locator('[data-token-name]').fill('elevated script')
			await page.locator('[data-token-submit]').click()
			await page.getByRole('button', { name: 'Give it these permissions' }).waitFor()
			expect(posted).toBe(0)
		}
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)

	it('keeps those keys out of a personal token when the effective policy forbids them', async () => {
		const { context, page } = await signedIn(server.account)
		try {
			await policy(page, 'deny')
			await openForm(page)
			await page.locator('[data-token-type]').getByText('Personal token', { exact: true }).click()
			expect(await page.locator(ADMIN_KEY).isDisabled()).toBe(true)
			expect(await page.locator('[data-token-policy]').textContent()).toContain('cannot carry')
		}
		finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await context.close() }
	}, 90_000)
})
