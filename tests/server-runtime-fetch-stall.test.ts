import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { resourceJsonBytes } from '../src/persistence/file-native'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { CONTENT_CATEGORIES } from '../src/platform/projects/permissions'
import type { ChangeSetStore } from '../src/platform/change-sets/store'
import type { ReviewThreadStore } from '../src/platform/reviews/store'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getChangeSetStore, getProjectRepositoryStore, getProjectService, getReviewThreadStore, resetProjectService } from '../src/server/platform-projects'
import { resetTokenService } from '../src/server/platform-tokens'
import { createProjectFetcher, type ProjectFetcherOptions } from '../src/server/projects/fetcher'
import { projectDataLayout } from '../src/server/projects/layout'
import { createSemanticService } from '../src/server/projects/semantic'
import { closeServerRuntime, startServerRuntime, type ServerRuntime, type ServerRuntimeOptions } from '../src/server/runtime'
import { createPasswordAccount } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { createG0Project, type G0Project } from './support/g0'
import { mergesOf, pushToRemote } from './support/merge-suite'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 一個專案的 fetch 佇列停住時，merge、同步和讀取不能跟著一直等（真的 `startServerRuntime`，服務照伺服器的方式接起來）。
// 驗收依據：D182（merge 期間持有變更集的鎖）、23 §2（merge 一定先 fetch）、D133 和 D302（fetch 之後同步，再開影響確認串）、D244（結果不明）。

const FEATURE = '01936b3e-7d2a-7c4e-8f00-0000000000c1'
const RULE = '01936b3e-7d2a-7c4e-8f00-0000000000c2'
const SCENARIO = '01936b3e-7d2a-7c4e-8f00-0000000000c4'

let database: TestDatabaseTarget
let g0: G0Project
let project: string
let actor: { kind: 'account'; accountId: string }
let warnings: string[]
/** 讀這個變更集的影響確認串時停住（影響確認串的處理拿變更集的鎖之前的最後一步）。 */
let pause: { id: string; reached: () => void; open: Promise<void> } | undefined
const releases: (() => void)[] = []

async function seed(workspace: string): Promise<void> {
	for (const directory of ['features', 'rules', 'scenarios']) await mkdir(join(workspace, 'semantic', directory), { recursive: true })
	await writeFile(join(workspace, 'semantic', 'features', `${FEATURE}.json`), resourceJsonBytes({ id: FEATURE, title: '收藏', summary: '收藏專案', rank: 'a0' }))
	await writeFile(join(workspace, 'semantic', 'rules', `${RULE}.json`), resourceJsonBytes({ id: RULE, parent: FEATURE, rank: 'a0', statement: [{ text: '收藏最多 50 個' }] }))
	await writeFile(join(workspace, 'semantic', 'scenarios', `${SCENARIO}.json`), resourceJsonBytes({ id: SCENARIO, title: '收藏', given: [], when: [{ text: [{ text: '收藏' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [RULE] }))
}

/** 可以從外面放行的停住點；測試結束時一律放行。 */
function gate(): Readonly<{ open: () => void; opened: Promise<void> }> {
	let open!: () => void
	const opened = new Promise<void>((resolve) => { open = resolve })
	releases.push(open)
	return { open, opened }
}

async function start(options: ServerRuntimeOptions = {}): Promise<ServerRuntime> {
	const reviews = await getReviewThreadStore()
	const paused = new Proxy(reviews, { get(target, key) {
		const value = Reflect.get(target, key) as unknown
		if (typeof value !== 'function') return value
		if (key !== 'impactThreads') return value.bind(target) as unknown
		return async (projectId: string, id: string) => {
			const found = await target.impactThreads(projectId, id)
			const current = pause
			if (current?.id === id) {
				pause = undefined
				current.reached()
				await current.open
			}
			return found
		}
	} }) as ReviewThreadStore
	return startServerRuntime({
		projects: getProjectService,
		allowLocalRemotes: true,
		changeSetBackupDelayMs: 60_000,
		reviewThreadStore: async () => paused,
		// 不需要核准：merge 只看 fetch、同步和內容。
		approvalRules: async () => ({ categories: Object.fromEntries(CONTENT_CATEGORIES.map(category => [category, []])) }),
		...options,
	})
}

/** 開一個改過規則文字的變更集。 */
async function edited(runtime: ServerRuntime, title: string): Promise<string> {
	const { id } = await runtime.changeSets.open(project, { title }, actor)
	const semantic = createSemanticService({ changeSets: () => runtime.changeSets, merges: () => runtime.merges })
	const rule = await semantic.node(project, id, RULE, actor)
	await semantic.write(project, id, { operations: [{ op: 'update', id: RULE, data: { statement: `${title} ${Date.now()}` } }], expectedRevisions: { [RULE]: rule.resource.revision } }, actor)
	return id
}

/** 開一個可以 merge 的變更集：只新增一個功能，不影響別的內容。 */
async function mergeable(runtime: ServerRuntime, title: string): Promise<string> {
	const { id } = await runtime.changeSets.open(project, { title }, actor)
	await addFeature(runtime, id, title)
	await runtime.changeSets.markReady(project, id, actor)
	return id
}

function addFeature(runtime: ServerRuntime, id: string, title: string) {
	return createSemanticService({ changeSets: () => runtime.changeSets, merges: () => runtime.merges }).write(project, id, { operations: [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title, summary: 'S' } }] }, actor)
}

/** 結果或錯誤代碼；`ms` 之內沒有結果時是 `pending`。 */
const outcome = (work: Promise<unknown>, ms = 8000) => Promise.race([
	work.then(() => 'done', (error: unknown) => (error as { code?: string }).code ?? String(error)),
	new Promise<string>(resolve => setTimeout(resolve, ms, 'pending')),
])

beforeAll(async () => {
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	const admin = await createPasswordAccount({ admin: true, accounts: await getAccountService() })
	actor = { kind: 'account', accountId: admin.id }
	g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore() }, { adminAccountId: admin.id, templates: ['project-admin', 'project-settings', 'pm', 'release'], prepare: async (workTree) => {
		await writeCurrentWorkspace(join(workTree, '.specdesk'))
		await seed(join(workTree, '.specdesk'))
	} })
	project = g0.projectId
})

beforeEach(() => {
	warnings = []
	vi.spyOn(console, 'warn').mockImplementation((...parts: unknown[]) => { warnings.push(parts.map(String).join(' ')) })
	vi.spyOn(console, 'info').mockImplementation(() => {})
})

afterEach(async () => {
	pause = undefined
	for (const release of releases.splice(0)) release()
	await closeServerRuntime()
	vi.restoreAllMocks()
})

afterAll(async () => {
	await closePlatformDatabase()
	setPlatformConfig(undefined)
	resetProjectService()
	resetAccountService()
	resetTokenService()
	await g0.remote.dispose()
	await database.dispose()
})

describe('a fetch that does not finish', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS * 5 }, () => {
	it('does not deadlock when a merge takes the change set lock while the follow-up of a fetch needs it', async () => {
		const runtime = await start()
		await runtime.fetcher.fetchNow(project)
		const x = await edited(runtime, 'X')
		await runtime.reviews.openImpact(project, x, { category: 'semantic', body: '改了' }, actor)
		const y = await edited(runtime, 'Y')
		pushToRemote(g0.remote, () => {})
		const reached = gate()
		const held = gate()
		pause = { id: x, reached: reached.open, open: held.opened }
		// 目標分支前進：這一次 fetch 同步 X，之後要拿 X 的鎖處理影響確認串，停在拿鎖之前。
		const fetching = runtime.fetcher.fetchNow(project)
		await reached.opened
		// merge 拿到 X 的鎖，在鎖裡等下一次 fetch。
		const merging = runtime.merges.merge(project, x, actor)
		await new Promise(resolve => setTimeout(resolve, 200))
		held.open()
		const syncing = runtime.changeSets.sync(project, y, actor)
		const semantic = createSemanticService({ changeSets: () => runtime.changeSets, merges: () => runtime.merges })
		const reading = semantic.node(project, x, RULE, actor)
		// merge 過了 fetch，才會看到影響確認串還開著。
		expect(await Promise.all([merging, syncing, reading, fetching].map(work => outcome(work)))).toEqual(['merge.restrictions', 'done', 'done', 'done'])
		expect(warnings.filter(line => line.includes('gave up waiting'))).toEqual([])
		await runtime.changeSets.abandon(project, x, actor)
		await runtime.changeSets.abandon(project, y, actor)
	})

	it('lets merges and syncs go on while the change sets are still being synced after a fetch', async () => {
		const runtime = await start()
		await runtime.fetcher.fetchNow(project)
		const x = await edited(runtime, 'X')
		await runtime.reviews.openImpact(project, x, { category: 'semantic', body: '改了' }, actor)
		pushToRemote(g0.remote, () => {})
		const reached = gate()
		const held = gate()
		pause = { id: x, reached: reached.open, open: held.opened }
		const fetching = runtime.fetcher.fetchNow(project)
		await reached.opened
		const y = await mergeable(runtime, 'Y')
		// 目標分支在 merge 之前又前進：merge 一定先抓到它，推上去的 commit 接在它後面。
		const tip = pushToRemote(g0.remote, () => {})
		expect(await outcome(runtime.changeSets.sync(project, y, actor))).toBe('done')
		const merged = await runtime.merges.merge(project, y, actor)
		expect(mergesOf(g0.remote, y)).toEqual([merged.commit])
		expect((await runtime.changeSets.get(project, y, actor)).baseCommit).toBe(tip)
		expect(await outcome(fetching, 100)).toBe('pending')
		held.open()
		expect(await outcome(fetching)).toBe('done')
		await runtime.changeSets.abandon(project, x, actor)
	})

	it('answers a merge and a sync with an error when the fetch takes too long, without merging, and works again afterwards', async () => {
		const held = gate()
		let stuck = false
		const runtime = await start({ onFetched: async () => { if (stuck) await held.opened }, waitLimits: { fetch: { waitMs: 1500 } } })
		await runtime.fetcher.fetchNow(project)
		const x = await mergeable(runtime, 'X')
		const y = await mergeable(runtime, 'Y')
		stuck = true
		const merging = runtime.merges.merge(project, x, actor)
		const syncing = runtime.changeSets.sync(project, y, actor)
		expect(await Promise.all([outcome(merging), outcome(syncing)])).toEqual(['merge.fetch_failed', 'change_set.git_failed'])
		// 分類照舊是 `other`，訊息寫明是等太久（D544）。
		await expect(merging).rejects.toMatchObject({ failure: 'other', message: expect.stringContaining('took too long') })
		await expect(syncing).rejects.toMatchObject({ message: expect.stringContaining('taking too long') })
		expect(mergesOf(g0.remote, x)).toEqual([])
		expect(await runtime.changeSets.get(project, x, actor)).toMatchObject({ state: 'open', mergePending: null })
		expect(warnings.filter(line => line.includes('gave up waiting for the fetch'))).toHaveLength(2)
		stuck = false
		held.open()
		// 之後照常：不用短的上限（負載高時正常的 fetch 也會超過）。
		await closeServerRuntime()
		const normal = await start()
		const merged = await normal.merges.merge(project, x, actor)
		expect(mergesOf(g0.remote, x)).toEqual([merged.commit])
		await normal.changeSets.abandon(project, y, actor)
	})

	it('releases the fetch queue when a step after the fetch never ends, and says so in the log', async () => {
		const held = gate()
		let stuck = true
		const runtime = await start({ onFetched: async () => { if (stuck) await held.opened }, waitLimits: { fetch: { stepMs: 300 } } })
		expect(await outcome(runtime.fetcher.fetchNow(project))).toBe('done')
		expect(warnings.some(line => line.includes(`a step after fetching project ${project} has not finished`))).toBe(true)
		// 停止 fetch（封存、刪除）照樣等它真的結束，不會在它還在改東西時刪掉專案。
		const stopping = runtime.fetcher.stopFetch(project)
		expect(await outcome(stopping, 300)).toBe('pending')
		stuck = false
		held.open()
		expect(await outcome(stopping)).toBe('done')
		runtime.fetcher.resumeFetch(project)
	})

	it('keeps fetching when a step after the fetch throws', async () => {
		let failing = true
		const runtime = await start({ onFetched: () => { if (failing) throw new Error('boom') } })
		const x = await mergeable(runtime, 'X')
		expect(await runtime.fetcher.fetchNow(project)).toMatchObject({ fetched: true })
		expect(warnings.some(line => line.includes('a step after fetching') && line.includes('boom'))).toBe(true)
		const merged = await runtime.merges.merge(project, x, actor)
		expect(mergesOf(g0.remote, x)).toEqual([merged.commit])
		failing = false
	})

	it('gives up on a change set lock that is never released, and does not do the work later', async () => {
		const runtime = await start({ waitLimits: { lockMs: 500 } })
		await runtime.fetcher.fetchNow(project)
		const x = await edited(runtime, 'X')
		const held = gate()
		const holding = runtime.changeSets.withChangeSetLock(project, x, () => held.opened)
		let wrote = false
		const writing = runtime.changeSets.write(project, x, actor, { categories: ['semantic'], run: async () => { wrote = true } })
		expect(await outcome(writing)).toBe('persistence.lock_busy')
		expect(await outcome(runtime.merges.merge(project, x, actor))).toBe('persistence.lock_busy')
		expect(warnings.filter(line => line.includes(`gave up waiting for the lock of change set ${x}`))).toHaveLength(2)
		held.open()
		await holding
		await runtime.changeSets.withChangeSetLock(project, x, async () => {})
		expect(wrote).toBe(false)
		expect(mergesOf(g0.remote, x)).toEqual([])
		await runtime.changeSets.abandon(project, x, actor)
	})

	it('says a change set was abandoned although its local data could not be removed yet, and removes it after a later fetch', async () => {
		const real = await getChangeSetStore()
		const closing = gate()
		const proceed = gate()
		const store = new Proxy(real, { get(target, key) {
			const value = Reflect.get(target, key) as unknown
			if (typeof value !== 'function') return value
			if (key !== 'close') return value.bind(target) as unknown
			return async (...args: Parameters<ChangeSetStore['close']>) => {
				closing.open()
				await proceed.opened
				return target.close(...args)
			}
		} }) as ChangeSetStore
		const runtime = await start({ waitLimits: { lockMs: 3000 }, changeSetStore: async () => store })
		const x = await edited(runtime, 'X')
		const abandoning = runtime.changeSets.abandon(project, x, actor)
		await closing.opened
		// 排在放棄和它的清理中間，拿著鎖不放。
		const held = gate()
		const holding = runtime.changeSets.withChangeSetLock(project, x, () => held.opened)
		proceed.open()
		expect(await abandoning).toMatchObject({ state: 'abandoned' })
		expect(await runtime.changeSets.refHead(project, x)).toBeDefined()
		held.open()
		await holding
		await runtime.fetcher.fetchNow(project)
		expect(await runtime.changeSets.refHead(project, x)).toBeUndefined()
	})

	describe('the fetcher on its own', () => {
		const fetcherWith = (options: Partial<ProjectFetcherOptions>) => createProjectFetcher({ projects: getProjectService, repositories: getProjectRepositoryStore, dataDirectory: database.home, allowLocalRemotes: true, ...options })

		it('runs the follow-up once more, not once per fetch, when fetches finish while it is running', async () => {
			const first = gate()
			let runs = 0
			const fetcher = fetcherWith({ afterFetched: async () => { if (++runs === 1) await first.opened } })
			const fetching = fetcher.fetchNow(project)
			await vi.waitFor(() => expect(runs).toBe(1), 20_000)
			await fetcher.fetchFirst(project)
			const last = fetcher.fetchNow(project)
			await fetcher.fetchFirst(project)
			expect(runs).toBe(1)
			first.open()
			await Promise.all([fetching, last])
			await fetcher.close()
			expect(runs).toBe(2)
		})

		it('does not count a fetch that fails because the server is closing as a failure of the remote', async () => {
			const moved = `${g0.remote.path}.moved`
			await rename(g0.remote.path, moved)
			try {
				const fetcher = fetcherWith({ beforeFetch: async () => { fetcher.beginClose() } })
				expect(await fetcher.fetchNow(project)).toEqual({ fetched: false, reason: 'closed' })
				expect(fetcher.status(project)).toBeUndefined()
				await fetcher.close()
			}
			finally { await rename(moved, g0.remote.path) }
		})

		it('does not clone again when an earlier new clone finishes after it gave up its turn', async () => {
			const held = gate()
			let clones = 0
			const fetcher = fetcherWith({ limits: { turnMs: 2000 }, beforeReclone: async () => {
				clones += 1
				await held.opened
			} })
			await rm(projectDataLayout(database.home, project).clone, { recursive: true, force: true })
			expect(await fetcher.fetchNow(project)).toMatchObject({ fetched: false, timedOut: true })
			const next = fetcher.fetchFirst(project)
			await new Promise(resolve => setTimeout(resolve, 300))
			held.open()
			await next
			await fetcher.close()
			expect(clones).toBe(1)
			expect(fetcher.status(project)).toMatchObject({ ok: true })
			expect(fetcher.status(project)?.recloned).toBeUndefined()
		})
	})

	it('settles merges, syncs, writes and fetches that run at the same time', async () => {
		const runtime = await start()
		await runtime.fetcher.fetchNow(project)
		const ids: string[] = []
		for (const title of ['A', 'B', 'C']) ids.push(await mergeable(runtime, title))
		pushToRemote(g0.remote, () => {})
		const [a, b, c] = ids as [string, string, string]
		const works = [
			runtime.fetcher.fetchNow(project),
			runtime.merges.merge(project, a, actor),
			runtime.changeSets.sync(project, c, actor),
			runtime.merges.merge(project, b, actor),
			addFeature(runtime, c, 'G'),
			runtime.changeSets.sync(project, c, actor),
			runtime.fetcher.fetchNow(project),
		]
		expect(await Promise.all(works.map(work => outcome(work, 25_000)))).toEqual(works.map(() => 'done'))
		expect([mergesOf(g0.remote, a).length, mergesOf(g0.remote, b).length]).toEqual([1, 1])
		await runtime.changeSets.abandon(project, c, actor)
	})
})
