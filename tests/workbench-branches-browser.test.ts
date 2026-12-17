import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { createPasswordAccount, signIn, uniqueUsername, type TestAccount } from './support/accounts'
import { createBareRepository, type BareRepository } from './support/g0'
import { git } from './support/git'
import { writeCurrentWorkspace } from './support/workspace-layout'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

/**
 * 分支、分支合併、建立長期分支和遠端備份的 Workbench（P0-18 最後一個 PR）。驗收依據：23 §5.1（分支合併、合併變更集、建立長期分支）、
 * 23 §5 第 5 點和〔推得：D183〕（結果不明）、23 §3 第 7 點（備份的列出和還原，D87、D184、D209、D210）、22 §1.1（`branch.merge`、
 * `branch.create`）、D166、D225（方向以目的分支上的設定為準，讀不到時用最後一份有效設定）。
 *
 * 主要情境打真正的伺服器：平台管理員用 git flow 的 Workspace 設定建立專案（本機的 bare repo，main、develop、release/1.0），在
 * Workbench 合併 release/1.0 進 main（直接推 merge commit）、遇到外部 commit 時開合併變更集、建立 release/2.0。少見的狀態（結果
 * 不明、限制、最後一份有效設定、慢的回應、備份）用 `page.route` 回答，等待用 promise 放行。
 */

const GIT_FLOW = {
	longLived: ['main', 'develop', 'release/*', 'hotfix/*'],
	changeSetTargets: ['develop', 'release/*', 'hotfix/*'],
	branchMerges: [{ from: 'release/*', to: 'main' }, { from: 'release/*', to: 'develop' }, { from: 'hotfix/*', to: 'main' }, { from: 'hotfix/*', to: 'develop' }],
	defaultTarget: 'develop',
	archive: 'main',
}

let server: WorkbenchServer
let browser: Browser
let admin: TestAccount
let remote: BareRepository
let slug: string

beforeAll(async () => {
	server = await startWorkbenchServer()
	browser = await chromium.launch({ headless: true })
	admin = { ...await createPasswordAccount({ home: server.home, admin: true }), nickname: 'admin' }
	remote = await createBareRepository({ prepare: async (workTree) => {
		await writeCurrentWorkspace(join(workTree, '.specdesk'), { branches: GIT_FLOW })
		await writeFile(join(workTree, 'README.md'), 'one\n')
	} })
	git(remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/develop', 'main:refs/heads/release/1.0')
	slug = `br-${uniqueUsername('b').slice(-6)}`
	expect((await api(admin, 'POST', '/api/projects', { name: 'Branches', slug })).status).toBe(201)
	for (const [method, path, body] of [['PUT', 'repository', { remoteUrl: remote.path }], ['PUT', 'repository/credential', { kind: 'none' }], ['POST', 'repository/verify'], ['POST', 'repository/clone']] as const) {
		const response = await api(admin, method, `/api/projects/${slug}/${path}`, body)
		expect(response.status, `${method} ${path}: ${await response.clone().text()}`).toBe(200)
	}
	// 平台管理員另外拿「Release 負責人」職責（branch.merge、branch.create）。
	const roles = await (await api(admin, 'GET', `/api/projects/${slug}/roles`)).json() as { roles: { id: string; template: string | null }[] }
	const ids = roles.roles.filter(role => ['project-admin', 'project-settings', 'release'].includes(role.template ?? '')).map(role => role.id)
	expect((await api(admin, 'PATCH', `/api/projects/${slug}/members/${admin.id}`, { roleIds: ids })).status).toBe(200)
}, 90_000)

afterAll(async () => {
	await browser?.close()
	await server?.close()
	await remote?.dispose()
})

async function api(account: Readonly<{ username: string; password: string }>, method: string, path: string, body?: unknown): Promise<Response> {
	const cookie = await signIn(server.origin, account)
	return fetch(`${server.origin}${path}`, { method, headers: { cookie: `${cookie.name}=${cookie.value}`, origin: server.origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
}

async function signedIn(account: Readonly<{ username: string; password: string }>, touch = false): Promise<{ context: BrowserContext; page: Page }> {
	const cookie = await signIn(server.origin, account)
	const context = await browser.newContext({ viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 }, colorScheme: 'light', ...(touch ? { hasTouch: true, isMobile: true } : {}) })
	await context.addInitScript(() => {
		localStorage.setItem('nuxt-color-mode', 'light')
		localStorage.setItem('specdesk.workbench.locale', 'en-US')
		// 既有的斷言看的是作者模式的完整內容；閱讀模式另外測（D449 (2)）。只在還沒選過時設定，測試裡切換的選擇才留得住。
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
const dialog = (page: Page) => page.getByRole('dialog')
const head = (branch: string) => git(remote.path, 'rev-parse', `refs/heads/${branch}`).trim()
/** 在遠端的某條分支上加一個 commit（人用一般的 Git 流程推的，不是 specdesk 產生的）。 */
function pushTo(branch: string, change: (workTree: string) => Promise<void> | void): Promise<void> {
	return (async () => {
		git(remote.workTree, 'fetch', '-q', 'origin')
		git(remote.workTree, 'checkout', '-q', '-B', 'work', `origin/${branch}`)
		await change(remote.workTree)
		git(remote.workTree, 'add', '-A')
		git(remote.workTree, 'commit', '-q', '-m', `change on ${branch}`)
		git(remote.workTree, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`)
	})()
}

describe('branches and branch merges in the Workbench (23 §5.1)', () => {
	it('lists the branches, offers only the sources the destination allows, and merges with a merge commit', async () => {
		const { context, page } = await signedIn(admin)
		try {
			await go(page, `/projects/${slug}/branches`)
			await page.locator('[data-branches-list]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-branch="release/1.0"]').innerText()).toContain('Long-lived')
			// develop 允許 release/* 合併進來，不允許 main（D166：照目的分支上的方向）。
			await page.locator('[data-branch-merge-target] [data-choice="develop"]').click()
			await page.locator('[data-branch-merge-source]').waitFor({ timeout: 10_000 })
			await expect.poll(() => page.locator('[data-branch-merge-source] [data-choice]').evaluateAll(items => items.map(item => item.getAttribute('data-choice'))), { timeout: 10_000 }).toEqual(['release/1.0'])
			await page.locator('[data-branch-merge-target] [data-choice="main"]').click()
			await page.locator('[data-branch-merge-source] [data-choice="release/1.0"]').click()
			const before = head('main')
			// 頁面讀好之後才有人推到 release/1.0：頁面上的是舊的 commit，伺服器 merge 前先從遠端更新，發現來源移動了，什麼都不做
			// （不論中間有沒有定期的 fetch）。頁面重新讀到新的 commit。
			await pushTo('release/1.0', workTree => writeFile(join(workTree, 'README.md'), 'one\ntwo\n'))
			await page.locator('[data-branch-merge-submit]').click()
			await dialog(page).getByText('a merge commit with two parents is pushed').waitFor()
			expect(await page.locator('[data-confirm-submit]').getAttribute('class')).toContain('bg-error')
			await page.locator('[data-confirm-submit]').click()
			await page.locator('[data-branch-merge-outcome="moved"]').waitFor({ timeout: 60_000 })
			expect(head('main')).toBe(before)
			await page.locator(`[data-branch-merge-source] [data-choice="release/1.0"]`).getByText(head('release/1.0').slice(0, 12)).waitFor({ timeout: 10_000 })
			await page.locator('[data-branch-merge-submit]').click()
			await page.locator('[data-confirm-submit]').click()
			await page.locator('[data-branch-merge-outcome="merged"]').waitFor({ timeout: 60_000 })
			const commit = (await page.locator('[data-branch-merge-outcome="merged"] code').innerText()).trim()
			expect(head('main')).toBe(commit)
			expect(git(remote.path, 'rev-list', '--parents', '-n', '1', commit).trim().split(' ').slice(1)).toEqual([before, head('release/1.0')])
		}
		finally { await close(context, page) }
	}, 180_000)

	it('opens a merge change set for outside commits, links to it, and points to it on the next attempt', async () => {
		const { context, page } = await signedIn(admin)
		try {
			await go(page, `/projects/${slug}/branches`)
			await page.locator('[data-branch-merge-target] [data-choice="develop"]').click()
			await page.locator('[data-branch-merge-source] [data-choice="release/1.0"]').click()
			// 頁面讀好之後，release/1.0 上有人直接改了 Workspace（外部 commit，D180）：要開合併變更集核准。
			await pushTo('release/1.0', async (workTree) => {
				const manifest = JSON.parse(git(workTree, 'show', 'HEAD:.specdesk/workspace.json')) as Record<string, unknown>
				await writeFile(join(workTree, '.specdesk', 'workspace.json'), `${JSON.stringify({ ...manifest, modules: ['ui'] }, null, 2)}\n`)
			})
			await page.locator('[data-branch-merge-submit]').click()
			await page.locator('[data-confirm-submit]').click()
			// 一樣：先發現來源移動了，重新讀之後再合併。
			await page.locator('[data-branch-merge-outcome="moved"]').waitFor({ timeout: 60_000 })
			await page.locator(`[data-branch-merge-source] [data-choice="release/1.0"]`).getByText(head('release/1.0').slice(0, 12)).waitFor({ timeout: 10_000 })
			await page.locator('[data-branch-merge-submit]').click()
			await page.locator('[data-confirm-submit]').click()
			await page.locator('[data-branch-merge-outcome="change_set"]').waitFor({ timeout: 60_000 })
			expect(await page.locator('[data-branch-merge-outcome="change_set"]').innerText()).toMatch(/1 outside commit, 0 conflicts/u)
			const link = await page.locator('[data-branch-merge-change-set]').getAttribute('href')
			expect(link).toMatch(new RegExp(`^/projects/${slug}/change-sets/[0-9a-f-]{36}$`, 'u'))
			// 同一組再合併一次：指向開著的那一個（23 §5.1〔推得：D83、D182〕）。
			await page.locator('[data-branch-merge-target] [data-choice="main"]').click()
			await page.locator('[data-branch-merge-target] [data-choice="develop"]').click()
			await page.locator('[data-branch-merge-source] [data-choice="release/1.0"]').click()
			await page.locator('[data-branch-merge-submit]').click()
			await page.locator('[data-confirm-submit]').click()
			await page.locator('[data-branch-merge-outcome="open"]').waitFor({ timeout: 60_000 })
			expect(await page.locator('[data-branch-merge-change-set]').getAttribute('href')).toBe(link)
			await page.locator('[data-branch-merge-change-set]').click()
			await page.waitForURL(url => url.pathname === link)
			await page.locator('[data-change-set-state="merge-change-set"]').waitFor({ timeout: 15_000 })
		}
		finally { await close(context, page) }
	}, 180_000)

	it('creates a long-lived branch only with a matching name, after a confirmation', async () => {
		const { context, page } = await signedIn(admin)
		try {
			await go(page, `/projects/${slug}/branches`)
			await page.locator('[data-branch-create]').click()
			await page.locator('[data-branch-create-name]').fill('feature/x')
			await page.locator('[data-branch-create-from-branch] [data-choice="main"]').click()
			await page.getByText('This name does not match the long-lived branches.').waitFor()
			expect(await page.locator('[data-branch-create-submit]').isDisabled()).toBe(true)
			await page.locator('[data-branch-create-name]').fill('release/2.0')
			await page.locator('[data-branch-create-submit]').click()
			await dialog(page).getByText('specdesk never deletes long-lived branches').first().waitFor()
			await page.locator('[data-confirm-submit]').last().click()
			await page.locator('[data-branch="release/2.0"]').waitFor({ timeout: 60_000 })
			expect(head('release/2.0')).toBe(head('main'))
		}
		finally { await close(context, page) }
	}, 180_000)
})

describe('unusual branch merge outcomes (D183, D225)', () => {
	const overviewPath = () => `**/api/projects/${slug}/branches`

	it('lists a merge whose outcome is unknown and merges it again with the recorded source commit', async () => {
		const { context, page } = await signedIn(admin)
		try {
			const recorded = 'a'.repeat(40)
			await page.route(overviewPath(), async (route) => {
				if (route.request().method() !== 'GET') return route.fallback()
				const response = await route.fetch()
				const body = await response.json() as Record<string, unknown>
				await route.fulfill({ response, json: { ...body, pendingMerges: [{ id: 'p1', source: 'release/1.0', target: 'main', sourceCommit: recorded, mergeCommit: 'b'.repeat(40), since: new Date().toISOString() }] } })
			})
			let sent: unknown
			await page.route(`**/api/projects/${slug}/branch-merges`, async (route) => {
				sent = route.request().postDataJSON()
				await route.fulfill({ status: 409, json: { status: 'refused', code: 'branch_merge.result_unknown', message: 'Unknown.', recordedSourceCommit: recorded } })
			})
			await go(page, `/projects/${slug}/branches`)
			const pending = page.locator('[data-branch-merge-pending="release/1.0→main"]')
			await pending.waitFor({ timeout: 15_000 })
			await pending.getByRole('button', { name: 'Merge again' }).click()
			await dialog(page).getByText('the same merge commit is pushed again').waitFor()
			// 目的分支已經移動時，上一次確定沒有落地，伺服器用記下的來源 commit 重新執行分支合併（可能推新的 merge commit）。
			await dialog(page).getByText('the branch merge runs again from the recorded source commit').waitFor()
			await dialog(page).getByText('cannot be taken back here').waitFor()
			expect(await page.locator('[data-confirm-submit]').getAttribute('class')).toContain('bg-error')
			expect(sent).toBeUndefined()
			await page.locator('[data-confirm-submit]').click()
			await expect.poll(() => sent, { timeout: 4_000 }).toEqual({ source: 'release/1.0', target: 'main', expectedSourceCommit: recorded })
			await page.locator('[data-branch-merge-outcome="unknown"]').waitFor({ timeout: 10_000 })
		}
		finally { await close(context, page) }
	}, 90_000)

	it('lists the restrictions a refused merge reports', async () => {
		const { context, page } = await signedIn(admin)
		try {
			await page.route(`**/api/projects/${slug}/branch-merges`, route => route.fulfill({ status: 409, json: { status: 'refused', code: 'branch_merge.restrictions', message: 'No.', diagnostics: [
				{ code: 'branch_merge.not_long_lived', path: '/source', message: 'Source feature/x is not long-lived.' },
				{ code: 'branch_merge.not_long_lived', path: '/target', message: 'Target feature/y is not long-lived.' },
				{ code: 'branch_merge.invalid_result', path: '/', message: 'The result is not valid (workspace.bad /modules).' },
				{ code: 'workspace.bad', path: '/modules', message: 'Modules are bad.' },
				{ code: 'branch_merge.invalid_result', path: '/.specdesk/workspace.json', message: 'The manifest is not valid.' },
				{ code: 'branch_merge.outside_conflict', path: '/', message: 'Files outside the Workspace conflict (docs/a.md, docs/b.md).' },
			] } }))
			await go(page, `/projects/${slug}/branches`)
			await page.locator('[data-branch-merge-target] [data-choice="main"]').click()
			await page.locator('[data-branch-merge-source] [data-choice="release/1.0"]').click()
			await page.locator('[data-branch-merge-submit]').click()
			await page.locator('[data-confirm-submit]').click()
			await page.locator('[data-branch-merge-outcome="restrictions"]').waitFor({ timeout: 10_000 })
			const items = page.locator('[data-branch-merge-outcome="restrictions"] li[data-restriction]')
			await expect.poll(() => items.count(), { timeout: 10_000 }).toBe(6)
			// en-US 是伺服器訊息的語言：照伺服器的句子顯示，細節（路徑、分支）都在。
			await expect.poll(() => items.allInnerTexts(), { timeout: 10_000 }).toEqual(['Source feature/x is not long-lived.', 'Target feature/y is not long-lived.', 'The result is not valid (workspace.bad /modules).', 'Modules are bad.', 'The manifest is not valid.', 'Files outside the Workspace conflict (docs/a.md, docs/b.md).'])
			expect(await page.locator('[data-branch-merge-outcome="restrictions"] [data-error-details]').count()).toBe(1)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('uses the destination\'s last valid settings for the directions, and ignores a slower answer for an earlier destination', async () => {
		const { context, page } = await signedIn(admin)
		try {
			let releaseDevelop!: () => void
			const developHeld = new Promise<void>((resolve) => { releaseDevelop = resolve })
			await page.route(`**/api/projects/${slug}/workspace?*`, async (route) => {
				const branch = new URL(route.request().url()).searchParams.get('branch')
				if (branch === 'develop') {
					// develop 的回答卡住，晚到；答案是「沒有任何方向」。
					await developHeld
					return route.fulfill({ json: { phase: 'ready', branch, read: { state: 'valid', commit: 'c'.repeat(40), settings: { branches: { ...GIT_FLOW, branchMerges: [] } } }, warnings: [] } })
				}
				// main 的設定不能用：方向來自最後一份有效設定（D225）。
				await route.fulfill({ json: { phase: 'ready', branch, read: { state: 'invalid', commit: 'd'.repeat(40), diagnostics: [] }, warnings: [], lastValid: { commit: 'e'.repeat(40), recordedAt: new Date().toISOString(), settings: { branches: GIT_FLOW } } } })
			})
			await go(page, `/projects/${slug}/branches`)
			await page.locator('[data-branch-merge-target] [data-choice="develop"]').click()
			await page.locator('[data-branch-merge-target] [data-choice="main"]').click()
			await page.locator('[data-branch-merge-last-valid]').waitFor({ timeout: 10_000 })
			await page.locator('[data-branch-merge-source] [data-choice="release/1.0"]').waitFor()
			releaseDevelop()
			await page.waitForResponse(response => response.url().includes('branch=develop'))
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
			expect(await page.locator('[data-branch-merge-no-sources]').count()).toBe(0)
			expect(await page.locator('[data-branch-merge-source] [data-choice="release/1.0"]').count()).toBe(1)
		}
		finally { await close(context, page) }
	}, 90_000)

	it('says why a destination has no directions: another schema version, a missing branch, or settings never valid (D62, D225)', async () => {
		const { context, page } = await signedIn(admin)
		try {
			const reads: Record<string, unknown> = {
				'main': { state: 'unsupported', commit: 'd'.repeat(40), schemaVersion: 9, diagnostics: [] },
				'develop': { state: 'missing_ref', branch: 'develop' },
				'release/1.0': { state: 'invalid', commit: 'd'.repeat(40), diagnostics: [] },
			}
			await page.route(`**/api/projects/${slug}/workspace?*`, async (route) => {
				const branch = new URL(route.request().url()).searchParams.get('branch')!
				await route.fulfill({ json: { phase: 'ready', branch, read: reads[branch], warnings: [] } })
			})
			await go(page, `/projects/${slug}/branches`)
			const expected = { 'main': ['unsupported', 'Upgrade it first'], 'develop': ['missing_ref', 'is not in the repository'], 'release/1.0': ['unreadable', 'no valid version was ever recorded'] } as const
			for (const [branch, [reason, text]] of Object.entries(expected)) {
				await page.locator(`[data-branch-merge-target] [data-choice="${branch}"]`).click()
				const note = page.locator(`[data-branch-merge-unavailable="${reason}"]`)
				await note.waitFor({ timeout: 10_000 })
				expect(await note.innerText()).toContain(text)
				expect(await page.locator('[data-branch-merge-submit]').isDisabled()).toBe(true)
			}
		}
		finally { await close(context, page) }
	}, 90_000)

	it('disables merging, merging again, creating branches and restoring while the project is archived or its credentials failed (29 §8)', async () => {
		for (const flags of [{ archived: true }, { credentialsFailed: true }]) {
			const { context, page } = await signedIn(admin)
			try {
				await page.route(`**/api/projects/${slug}`, async (route) => {
					if (route.request().method() !== 'GET') return route.fallback()
					const response = await route.fetch()
					const body = await response.json() as { project: Record<string, unknown> }
					await route.fulfill({ response, json: { ...body, project: { ...body.project, ...flags } } })
				})
				await page.route(`**/api/projects/${slug}/branches`, async (route) => {
					if (route.request().method() !== 'GET') return route.fallback()
					const response = await route.fetch()
					const body = await response.json() as Record<string, unknown>
					await route.fulfill({ response, json: { ...body, pendingMerges: [pendingMerge] } })
				})
				await page.route(`**/api/projects/${slug}/change-sets/backups`, route => route.fulfill({ json: backupsOf() }))
				await go(page, `/projects/${slug}/branches`)
				await page.locator('[data-branch-merge-pending]').waitFor({ timeout: 15_000 })
				const label = JSON.stringify(flags)
				expect(await page.locator('[data-branch-merge-pending] button').count(), label).toBe(0)
				expect(await page.locator('[data-branch-create]').isDisabled(), label).toBe(true)
				expect(await page.locator('[data-branch-merge-target] [data-choice="main"]').isDisabled(), label).toBe(true)
				expect(await page.locator('[data-branch-merge-submit]').isDisabled(), label).toBe(true)
				await go(page, `/projects/${slug}/change-sets/backups`)
				await page.locator('[data-backups-list]').waitFor({ timeout: 15_000 })
				const restores = page.locator('[data-backup-restore]')
				await expect.poll(() => restores.count(), { timeout: 10_000, message: label }).toBeGreaterThan(0)
				for (const button of await restores.all()) expect(await button.isDisabled(), label).toBe(true)
			}
			finally { await close(context, page) }
		}
	}, 120_000)
})

/** 結果不明的分支合併（假的紀錄）。 */
const pendingMerge = { id: 'p1', source: 'release/1.0', target: 'main', sourceCommit: 'a'.repeat(40), mergeCommit: 'b'.repeat(40), since: '2026-12-01T00:00:00.000Z' }

/** 固定的備份清單：一般的、合併變更集的（要 branch.merge），和這裡已經開著的。 */
const backupsOf = (canMergeSource = true) => ({ backups: [
	{ id: '01970000-0000-7000-8000-0000000000d1', commit: '1'.repeat(40), status: 'restorable', title: 'Lost tweak', targetBranch: 'develop', baseCommit: '2'.repeat(40), createdBy: { accountId: 'x', displayName: 'Mei', via: '' }, authors: [], conflicts: ['workspace.json'], source: null },
	{ id: '01970000-0000-7000-8000-0000000000d2', commit: '3'.repeat(40), status: 'restorable', title: 'Release merge', targetBranch: 'main', baseCommit: '4'.repeat(40), createdBy: null, authors: [], conflicts: [], source: canMergeSource ? { branch: 'release/1.0', commit: '5'.repeat(40) } : null },
	{ id: '01970000-0000-7000-8000-0000000000d3', commit: '6'.repeat(40), status: 'open', title: 'Open here', targetBranch: 'develop', baseCommit: '7'.repeat(40), createdBy: null, authors: [], conflicts: [], source: null },
	skippedBackup,
] })
/** 超過一次列出上限、還沒讀的備份：種類不明。 */
const skippedBackup = { id: '01970000-0000-7000-8000-0000000000d4', commit: '8'.repeat(40), status: 'skipped', title: null, targetBranch: null, baseCommit: null, createdBy: null, authors: [], conflicts: [], source: null }

describe('remote change set backups (23 §3, D184, 23 §5.1)', () => {

	it('restores a backup after a confirmation that says what restoring does, and opens the restored change set', async () => {
		const { context, page } = await signedIn(admin)
		try {
			await page.route(`**/api/projects/${slug}/change-sets/backups`, route => route.fulfill({ json: backupsOf() }))
			let restored = ''
			await page.route(`**/api/projects/${slug}/change-sets/backups/*/restore`, async (route) => {
				restored = new URL(route.request().url()).pathname.split('/').at(-2)!
				await route.fulfill({ status: 201, json: { changeSet: { id: restored } } })
			})
			await page.route(`**/api/projects/${slug}/change-sets/01970000-0000-7000-8000-0000000000d2*`, route => route.fulfill({ status: 404, json: { status: 'not_found', code: 'change_set.not_found', message: 'x' } }))
			await go(page, `/projects/${slug}/change-sets/backups?changeSet=01970000-0000-7000-8000-0000000000d3`)
			await page.locator('[data-backups-list]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d3"]').getAttribute('aria-current')).toBe('true')
			// 有撰寫權限的人（也有 branch.merge）看到全部的備份，沒有「只列出合併變更集」的說明。
			expect(await page.locator('[data-backups-merge-only]').count()).toBe(0)
			expect(await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d3"] [data-backup-restore]').count()).toBe(0)
			await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d1"] [data-backup-restore]').click()
			await dialog(page).getByText('without any approvals').waitFor()
			await page.keyboard.press('Escape')
			await dialog(page).waitFor({ state: 'hidden' })
			await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d2"] [data-backup-restore]').click()
			await dialog(page).getByText('finds the outside commits again').waitFor()
			expect(restored).toBe('')
			await page.locator('[data-confirm-submit]').click()
			await page.waitForURL(url => url.pathname === `/projects/${slug}/change-sets/01970000-0000-7000-8000-0000000000d2`, { timeout: 10_000 })
			expect(restored).toBe('01970000-0000-7000-8000-0000000000d2')
		}
		finally { await close(context, page) }
	}, 90_000)

	it('keeps a merge change set backup unrestorable without the branch merge permission', async () => {
		const member = { ...await createPasswordAccount({ home: server.home }), nickname: 'writer' }
		const roles = await (await api(admin, 'GET', `/api/projects/${slug}/roles`)).json() as { roles: { id: string; template: string | null }[] }
		expect((await api(admin, 'POST', `/api/projects/${slug}/members`, { account: member.username, roleIds: [roles.roles.find(role => role.template === 'project-settings')!.id] })).status).toBe(201)
		const { context, page } = await signedIn(member)
		try {
			await page.route(`**/api/projects/${slug}/change-sets/backups`, route => route.fulfill({ json: backupsOf() }))
			await go(page, `/projects/${slug}/change-sets/backups`)
			await page.locator('[data-backups-list]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d2"] [data-backup-source]').innerText()).toContain('needs the branch merge permission')
			expect(await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d2"] [data-backup-restore]').isDisabled()).toBe(true)
			expect(await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d1"] [data-backup-restore]').isEnabled()).toBe(true)
			expect(await page.locator('[data-backups-merge-only]').count()).toBe(0)
			expect(await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d4"] [data-backup-unknown-kind]').count()).toBe(1)
			await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d4"] [data-backup-restore]').click()
			await dialog(page).getByText('its kind is not known').waitFor()
			expect(await page.locator('[data-backup-restore-unknown-kind]').innerText()).toContain('if it is a merge change set, restoring it is refused')
			await page.keyboard.press('Escape')
			await dialog(page).waitFor({ state: 'hidden' })
			await page.route(`**/api/projects/${slug}/branches`, async (route) => {
				const response = await route.fetch()
				await route.fulfill({ response, json: { ...await response.json() as Record<string, unknown>, pendingMerges: [pendingMerge] } })
			})
			// 分支頁：看得到分支，但沒有分支合併和建立分支；結果不明的提示不叫他再 merge 一次。
			await go(page, `/projects/${slug}/branches`)
			await page.locator('[data-branches-list]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-branch-merge], [data-branch-create]').count()).toBe(0)
			const pending = page.locator('[data-branch-merge-pending]')
			expect(await pending.innerText()).toContain('someone who can merge branches merges again')
			expect(await pending.locator('button').count()).toBe(0)
		}
		finally { await close(context, page) }
	}, 90_000)
})

describe('backups for someone who can only merge branches (23 §5.1〔推得：D83〕)', () => {
	it('shows the backups entry and says only merge change set backups are listed; someone without either permission gets no entry', async () => {
		const memberWith = async (name: string, permissions: string[]) => {
			const member = await createPasswordAccount({ home: server.home })
			const created = await api(admin, 'POST', `/api/projects/${slug}/roles`, { name, permissions })
			expect(created.status, await created.clone().text()).toBe(201)
			const role = (await created.json() as { role: { id: string } }).role
			expect((await api(admin, 'POST', `/api/projects/${slug}/members`, { account: member.username, roleIds: [role.id] })).status).toBe(201)
			return member
		}
		const merger = await memberWith('Release manager', ['branch.merge'])
		const reader = await memberWith('Watcher', [])
		const { context, page } = await signedIn(merger)
		try {
			await page.route(`**/api/projects/${slug}/change-sets/backups`, route => route.fulfill({ json: { backups: [backupsOf().backups[1], skippedBackup] } }))
			await go(page, `/projects/${slug}/change-sets`)
			await page.locator('[data-backups-open]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-change-set-open]').count()).toBe(0)
			await page.locator('[data-backups-open]').click()
			await page.locator('[data-backups-list]').waitFor({ timeout: 15_000 })
			expect(await page.locator('[data-backups-merge-only]').innerText()).toContain('only merge change set backups are listed')
			expect(await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d2"] [data-backup-restore]').isEnabled()).toBe(true)
			await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d4"] [data-backup-restore]').click()
			await dialog(page).getByText('its kind is not known').waitFor()
			expect(await page.locator('[data-backup-restore-unknown-kind]').innerText()).toContain('if it is a change set, restoring it is refused')
		}
		finally { await close(context, page) }
		const other = await signedIn(reader)
		try {
			await go(other.page, `/projects/${slug}/change-sets`)
			await other.page.locator('[data-change-sets-list], [data-change-sets-empty]').first().waitFor({ timeout: 15_000 })
			expect(await other.page.locator('[data-backups-open]').count()).toBe(0)
		}
		finally { await close(other.context, other.page) }
	}, 90_000)
})

describe('branch and backup page targets (Rule 01a116f0-9461-77fe-8ce2-ee89ba0d4ef0)', () => {
	it('keeps targets at least 24 by 24 on desktop and 44 by 44 on touch, dialogs included', async () => {
		const findings: string[] = []
		const probe = (page: Page, min: number, scope: string) => page.evaluate(([minimum, selector]) => {
			const found: string[] = []
			for (const element of Array.from(document.querySelectorAll<HTMLElement>(`${selector} :is(button, a[href], input:not([type="hidden"]), textarea, [role="checkbox"], [role="radio"])`))) {
				const rect = element.getBoundingClientRect()
				if (rect.width <= 1 || rect.height <= 1 || (element as HTMLInputElement).disabled || element.matches('.sr-only')) continue
				if (rect.width < (minimum as number) - 0.01 || rect.height < (minimum as number) - 0.01) found.push(`${Math.round(rect.width)}x${Math.round(rect.height)} ${element.tagName} ${(element.textContent || element.getAttribute('aria-label') || '').trim().slice(0, 30)}`)
			}
			return found
		}, [min, scope] as const)
		const settle = async (page: Page) => {
			await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'))
			await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
		}
		for (const touch of [false, true]) {
			const minimum = touch ? 44 : 24
			const { context, page } = await signedIn(admin, touch)
			try {
				await page.route(`**/api/projects/${slug}/change-sets/backups`, route => route.fulfill({ json: backupsOf() }))
				await page.route(`**/api/projects/${slug}/branches`, async (route) => {
					if (route.request().method() !== 'GET') return route.fallback()
					const response = await route.fetch()
					await route.fulfill({ response, json: { ...await response.json() as Record<string, unknown>, pendingMerges: [pendingMerge] } })
				})
				const where = touch ? 'touch' : 'desktop'
				await go(page, `/projects/${slug}/branches`)
				await page.locator('[data-branch-merge-pending] button').waitFor({ timeout: 15_000 })
				await page.locator('[data-branch-merge-target] [data-choice="main"]').click()
				await page.locator('[data-branch-merge-source] [data-choice="release/1.0"]').click()
				await settle(page)
				findings.push(...(await probe(page, minimum, 'main')).map(item => `${where} branches: ${item}`))
				await page.locator('[data-branch-merge-submit]').click()
				await dialog(page).waitFor()
				await settle(page)
				findings.push(...(await probe(page, minimum, '[role="dialog"]')).map(item => `${where} merge confirmation: ${item}`))
				await page.keyboard.press('Escape')
				await dialog(page).waitFor({ state: 'hidden' })
				await page.locator('[data-branch-merge-pending] button').click()
				await dialog(page).waitFor()
				await settle(page)
				findings.push(...(await probe(page, minimum, '[role="dialog"]')).map(item => `${where} merge again confirmation: ${item}`))
				await page.keyboard.press('Escape')
				await dialog(page).waitFor({ state: 'hidden' })
				await page.locator('[data-branch-create]').click()
				await dialog(page).waitFor()
				await settle(page)
				findings.push(...(await probe(page, minimum, '[role="dialog"]')).map(item => `${touch ? 'touch' : 'desktop'} create dialog: ${item}`))
				await go(page, `/projects/${slug}/change-sets/backups`)
				await page.locator('[data-backups-list]').waitFor({ timeout: 15_000 })
				await settle(page)
				findings.push(...(await probe(page, minimum, 'main')).map(item => `${where} backups: ${item}`))
				await page.locator('[data-backup="01970000-0000-7000-8000-0000000000d1"] [data-backup-restore]').click()
				await dialog(page).waitFor()
				await settle(page)
				findings.push(...(await probe(page, minimum, '[role="dialog"]')).map(item => `${where} restore confirmation: ${item}`))
			}
			finally { await close(context, page) }
		}
		expect(findings).toEqual([])
	}, 180_000)
})

