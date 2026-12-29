import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { resourceJsonBytes } from '../src/persistence/file-native'
import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import { ApprovalStore } from '../src/platform/change-sets/approvals'
import { MERGE_PUSH_ATTEMPTS } from '../src/platform/change-sets/merge'
import { verifyMergeMessage } from '../src/platform/change-sets/signature'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { ARCHIVE_THREAD_MAX_MESSAGES } from '../src/platform/reviews/archive-format'
import { ReviewThreadStore } from '../src/platform/reviews/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { LastValidSettingsStore } from '../src/platform/workspace/last-valid-settings'
import { createApprovalService, workspaceApprovalRules } from '../src/server/projects/approvals'
import { createChangeSetService, type ChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { createMergeService, type MergeService } from '../src/server/projects/merge'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createReviewArchiver, type ReviewArchiverOptions } from '../src/server/projects/review-archive'
import { createArchiveReader } from '../src/server/projects/review-archive-reader'
import { createReviewService } from '../src/server/projects/reviews'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from '../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTopicService } from '../src/server/projects/topics'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-11，docs/plan/phase-1.md）：「違反任一條件的歸檔退回一般流程；同一批超過上限時拆成多個 commit；歸檔後只能用新的紀錄
// 標記刪除」，加上工作項目的範圍：resolve 時記錄 Decision、等待時間內可以修改或撤回、系統歸檔只新增歸檔路徑下的檔案、trailer
// `Specdesk-Kind: archive`、讀取時合併資料庫和歸檔分支。照 RFC：
// - 27 §4（D73–D76、D99）：定案後歸檔進 Git；Decision 是 resolve 時的紀錄，跟著留言串歸檔；歸檔前的等待時間（預設 24 小時）內可以修改
//   或撤回，之後只能用新的紀錄標記刪除；定期自動歸檔（預設每天一次、沒有東西時跳過），只限服務產生、只新增歸檔路徑下的檔案、通過
//   schema 驗證，任何一項不符合就退回一般流程；trailer 標明系統歸檔；超過單次上限拆成多個 commit；讀取時合併資料庫和歸檔分支，已歸檔
//   的部分讀歸檔分支的最新狀態。
// - D125：記錄 Decision 要有定案權限；D265：Decision 綁定節點的 digest。
// - 22 §3「系統歸檔」那一欄、§4.1：只能是歸檔分支、和其他 merge 序列化、簽章（〔推得：D180、D216〕）。29 §7、D185：封存專案時立刻歸檔。
// SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
type Account = Extract<ProjectActor, { kind: 'account' }>
const HOUR = 60 * 60 * 1000

const FEATURE = '01936b3e-7d2a-7c4e-8f00-0000000000c2'
const R0 = '01936b3e-7d2a-7c4e-8f00-0000000000c3'
const R1 = '01936b3e-7d2a-7c4e-8f00-0000000000c4'

const TOPIC = '01936b3e-7d2a-7c4e-8f00-0000000000c5'
/** 帶例子表的 Scenario（W-03f）：名詞、Scenario、欄和兩列。 */
const N0 = '01936b3e-7d2a-7c4e-8f00-0000000000c6'
const S0 = '01936b3e-7d2a-7c4e-8f00-0000000000c7'
const C0 = '01936b3e-7d2a-7c4e-8f00-0000000000c8'
const ROW0 = '01936b3e-7d2a-7c4e-8f00-0000000000c9'
const ROW1 = '01936b3e-7d2a-7c4e-8f00-0000000000ca'
const ROW2 = '01936b3e-7d2a-7c4e-8f00-0000000000cb'

async function seedExamples(workspace: string): Promise<void> {
	await mkdir(join(workspace, 'semantic', 'nouns'), { recursive: true })
	await mkdir(join(workspace, 'semantic', 'scenarios'), { recursive: true })
	await writeFile(join(workspace, 'semantic', 'nouns', `${N0}.json`), resourceJsonBytes({ id: N0, key: 'favoriteCount', title: '收藏數', definition: [{ text: '收藏的專案數。' }], type: { type: 'integer', min: '0' } }))
	await writeFile(join(workspace, 'semantic', 'scenarios', `${S0}.json`), resourceJsonBytes({ id: S0, title: '收藏', given: [], when: [{ text: [{ text: '收藏' }] }], then: [{ text: [{ text: '收藏成功' }] }], demonstrates: [R0], examples: { inputs: [{ id: C0, source: { noun: N0 } }], expects: [], rows: [{ id: ROW0, source: 'requirement', values: { [C0]: '1' }, expect: {} }, { id: ROW1, source: 'requirement', values: { [C0]: '49' }, expect: {} }, { id: ROW2, source: 'requirement', values: { [C0]: '10' }, expect: {} }] } }))
}

async function seed(workspace: string): Promise<void> {
	await mkdir(join(workspace, 'topics'), { recursive: true })
	await writeFile(join(workspace, 'topics', `${TOPIC}.json`), resourceJsonBytes({ id: TOPIC, title: '收藏', status: 'active' }))
	await mkdir(join(workspace, 'semantic', 'features'), { recursive: true })
	await mkdir(join(workspace, 'semantic', 'rules'), { recursive: true })
	await writeFile(join(workspace, 'semantic', 'features', `${FEATURE}.json`), resourceJsonBytes({ id: FEATURE, title: '收藏專案', summary: '收藏常用的專案', rank: 'a0' }))
	await writeFile(join(workspace, 'semantic', 'rules', `${R0}.json`), resourceJsonBytes({ id: R0, parent: FEATURE, rank: 'a2', statement: [{ text: '收藏最多 50 個' }] }))
	await writeFile(join(workspace, 'semantic', 'rules', `${R1}.json`), resourceJsonBytes({ id: R1, parent: FEATURE, rank: 'a4', statement: [{ text: '收藏的順序可以調整' }] }))
}

describe.each(TEST_DATABASE_KINDS)('review archive and Decisions on %s (P1-11)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS * 2 }, (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
	let lastValidStore: LastValidSettingsStore
	let tokens: TokenService
	let keyring: SecretKeyring
	let base: string
	const cleanups: (() => Promise<void>)[] = []

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		keyring = SecretKeyring.fromKeys(randomBytes(32))
		accounts = new AccountService({ db: database.db, signer: keyring.sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
		projects = new ProjectService({ db: database.db, policy: { projectCreators: 'admins' } })
		repositories = new ProjectRepositoryStore({ db: database.db, cipher: keyring.gitCredentials })
		store = new ChangeSetStore({ db: database.db })
		approvalStore = new ApprovalStore({ db: database.db })
		lastValidStore = new LastValidSettingsStore({ db: database.db })
		tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }) })
		base = await makeDirectoryOutsideGit('specdesk-review-archive-')
	})

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
	})

	afterAll(async () => {
		await target.dispose()
		await rm(base, { recursive: true, force: true })
	})

	async function account(): Promise<Account> {
		const name = `u-${randomBytes(4).toString('hex')}`
		const created = await accounts.createAccount({ username: name, displayName: `Person ${name}` }, { kind: 'system' })
		return { kind: 'account', accountId: created.account.id }
	}

	async function refusal(promise: Promise<unknown>): Promise<Error> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof Error) return error
			throw error
		}
		throw new Error('expected a refusal')
	}

	/**
	 * 走完 G0 的專案（遠端有一個 Feature，Rule R0、R1），接起和伺服器 runtime 一樣的變更集、merge、留言串、歸檔的讀取和定期歸檔。`clock` 是
	 * 留言串的資料、服務和歸檔共用的時間（測試把它往後撥，跳過等待時間）。
	 */
	async function harness(options: Readonly<{ examples?: boolean; settings?: Readonly<Record<string, unknown>>; archiver?: Partial<ReviewArchiverOptions>; serviceLagMs?: number; onList?: (projectId: string, tree: string) => void; mergeBeforePush?: (changeSetId: string, attempt: number) => Promise<void> }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: async (workTree) => {
			await writeCurrentWorkspace(join(workTree, '.specdesk'), options.settings ?? {})
			await seed(join(workTree, '.specdesk'))
			if (options.examples) await seedExamples(join(workTree, '.specdesk'))
		} })
		cleanups.push(remote.dispose)
		const g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote })
		const clock = { now: Date.now() }
		const now = () => clock.now
		const reviewStore = new ReviewThreadStore({ db: database.db, now })
		const writeGate = createProjectWriteGate()
		const gitLock = createProjectGitLock()
		const holder: { service?: ChangeSetService; merges?: MergeService; settings?: WorkspaceSettingsService; archiver?: ReturnType<typeof createReviewArchiver> } = {}
		const registry = createProjectRuntimeRegistry({
			dataDirectory: home,
			lookup: createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home }),
			extensions: [{ name: 'change-sets', open: context => holder.service!.extension.open(context) }],
		})
		const fetcher = createProjectFetcher({
			projects: async () => projects,
			repositories: async () => repositories,
			dataDirectory: home,
			allowLocalRemotes: true,
			gitLock,
			onFetched: async (id) => {
				await holder.merges!.afterFetch(id)
				await holder.settings!.afterFetch(id)
				await holder.service!.afterFetch(id)
			},
			onRecloned: async (id) => {
				await registry.unload(id)
				await holder.service!.afterReclone(id)
			},
		})
		const settings = createWorkspaceSettingsService({ projects: async () => projects, repositories: async () => repositories, changeSets: () => holder.service!, lastValidSettings: async () => lastValidStore, dataDirectory: home, gitLock })
		holder.settings = settings
		const service = createChangeSetService({
			projects: async () => projects,
			repositories: async () => repositories,
			changeSets: async () => store,
			tokens: async () => tokens,
			registry: () => registry,
			dataDirectory: home,
			writeGate,
			gitLock,
			allowLocalRemotes: true,
			backupDelayMs: 20,
			backupRetryMs: 50,
			backupSigner: () => keyring.changeSetBackups,
			fetchNow: id => fetcher.fetchNow(id),
			defaultTargetBranch: id => settings.defaultTargetBranch(id),
		})
		holder.service = service
		const approvals = createApprovalService({ projects: async () => projects, changeSets: async () => store, approvals: async () => approvalStore, tokens: async () => tokens, changeSetService: () => service, writeGate, rules: workspaceApprovalRules(settings) })
		const archive = createArchiveReader({ repositories: async () => repositories, workspaceSettings: () => settings, dataDirectory: home, gitLock, ...(options.onList ? { onList: options.onList } : {}) })
		const reviews = createReviewService({
			projects: async () => projects,
			changeSets: async () => store,
			changeSetService: () => service,
			reviews: async () => reviewStore,
			tokens: async () => tokens,
			repositories: async () => repositories,
			workspaceSettings: () => settings,
			dataDirectory: home,
			gitLock,
			archive,
			now: () => clock.now - (options.serviceLagMs ?? 0),
			archiveClaims: { isActive: claim => holder.archiver!.isActiveClaim(claim), cleanup: projectId => holder.archiver!.cleanupObjects(projectId) },
		})
		const merges = createMergeService({
			projects: async () => projects,
			repositories: async () => repositories,
			changeSets: async () => store,
			tokens: async () => tokens,
			changeSetService: () => service,
			approvals: () => approvals,
			workspaceSettings: () => settings,
			registry: () => registry,
			dataDirectory: home,
			writeGate,
			gitLock,
			allowLocalRemotes: true,
			mergeSigner: () => keyring.changeSetMerges,
			fetchNow: id => fetcher.fetchNow(id),
			reviewBlockers: (projectId, changeSetId) => reviews.mergeBlockers(projectId, changeSetId),
			...(options.mergeBeforePush ? { beforePush: options.mergeBeforePush } : {}),
		})
		holder.merges = merges
		/** 和這個專案共用資料庫、clone 和佇列的歸檔服務（`makeArchiver` 模擬重新啟動）。 */
		const makeArchiver = (overrides: Partial<ReviewArchiverOptions> = {}) => createReviewArchiver({
			projects: async () => projects,
			repositories: async () => repositories,
			reviews: async () => reviewStore,
			workspaceSettings: () => settings,
			merges: () => merges,
			dataDirectory: home,
			writeGate,
			gitLock,
			allowLocalRemotes: true,
			fetchNow: id => fetcher.fetchNow(id),
			mergeSigner: () => keyring.changeSetMerges,
			now,
			// 共用資料庫：排程只看這個專案。
			listProjects: async () => [g0.projectId],
			...options.archiver,
			...overrides,
		})
		const archiver = makeArchiver()
		holder.archiver = archiver
		cleanups.push(async () => {
			await archiver.close()
			await fetcher.close()
			await service.close()
			await registry.close()
		})
		const roleId = async (template: string) => (await projects.listRoles(g0.projectId, CLI)).find(role => role.template === template)!.id
		const member = async (template: string): Promise<Account> => {
			const actor = await account()
			await projects.addMember(g0.projectId, { accountId: actor.accountId, roleIds: [await roleId(template)] }, CLI)
			return actor
		}
		const agentOf = async (owner: Account, permissions: readonly string[]): Promise<ProjectActor> => {
			const created = await tokens.create(g0.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: [...permissions] }, owner)
			return { kind: 'account', accountId: owner.accountId, via: { tokenId: created.token.id, projectId: g0.projectId, permissions } }
		}
		/** 在 main 上對 Rule 開一個留言串、由 PM resolve（`decision` 一起記錄）。 */
		const resolvedThread = async (opener: Account, pm: Account, input: Readonly<{ node?: string; row?: string; body?: string; decision?: string }> = {}) => {
			const opened = await reviews.open(g0.projectId, { anchor: { node: input.node ?? R0, ...(input.row === undefined ? {} : { row: input.row }) }, at: { branch: 'main' }, body: input.body ?? '上限要再確認' }, opener)
			const resolved = await reviews.resolve(g0.projectId, opened.thread.id, { at: { branch: 'main' }, ...(input.decision !== undefined ? { decision: input.decision } : {}) }, pm)
			return { opened, resolved, id: opened.thread.id }
		}
		const remoteTip = () => git(remote.path, 'rev-parse', 'refs/heads/main').trim()
		const auditOf = async () => [...await listAudit(database.db, { scope: 'project', projectId: g0.projectId, limit: 1000 })].reverse()
		return { ...g0, remote, home, admin, clock, reviewStore, service, fetcher, merges, reviews, archiver, makeArchiver, roleId, member, agentOf, resolvedThread, remoteTip, auditOf }
	}

	type Harness = Awaited<ReturnType<typeof harness>>

	/** 立刻歸檔（封存專案那一次）因為遠端已經有內容不同的檔案被退回：這些留言串的內容寫進了 clone、記了紀錄。 */
	async function heldWithBlobs(h: Harness, threadIds: readonly string[]): Promise<void> {
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		for (const id of threadIds) {
			await mkdir(join(work, '.specdesk', 'reviews', id, 'messages'), { recursive: true })
			await writeFile(join(work, '.specdesk', 'reviews', id, 'messages', '1.json'), '{"not":"ours"}\n')
		}
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'external')
		git(work, 'push', '-q', 'origin', 'main')
		await h.archiver.archiveFinalizedThreads(h.projectId)
	}

	/**
	 * 等待時間一小時的專案：B 可以歸檔；A 還在等待時間內，但內容（`body`）已經寫進 clone（之前被退回的立刻歸檔），作者還能修改。
	 */
	async function busyThreads(h: Harness, writer: Parameters<Harness["resolvedThread"]>[0], pm: Parameters<Harness["resolvedThread"]>[1], body: string) {
		const b = await h.resolvedThread(writer, pm, { node: R0, body: '可以歸檔的 B' })
		h.clock.now += 2 * HOUR
		const a = await h.resolvedThread(writer, pm, { node: R1, body })
		await heldWithBlobs(h, [b.id, a.id])
		const work = h.remote.workTree
		git(work, 'rm', '-q', '-r', `.specdesk/reviews/${b.id}`)
		git(work, 'commit', '-q', '-m', 'drop the conflict of B')
		git(work, 'push', '-q', 'origin', 'main')
		return { b, a }
	}

	it('records a Decision on resolve with the digest of the version decided on; it needs the finalize permission and is not taken by dismiss (D76, D125, D265)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const opened = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '上限要再確認' }, writer)
		// 發起人可以自己 resolve，但記錄 Decision 仍然要定案權限（D125）。
		expect(await refusal(h.reviews.resolve(h.projectId, opened.thread.id, { at: { branch: 'main' }, decision: '維持 50 個' }, writer))).toMatchObject({ code: 'auth.scope_denied' })
		// Decision 綁定記錄當下的 digest（D265）：錨點不是變更集時要寫看的版本。
		expect(await refusal(h.reviews.resolve(h.projectId, opened.thread.id, { decision: '維持 50 個' }, pm))).toMatchObject({ code: 'review.invalid_input' })
		// dismiss 不帶 Decision（D76）。
		expect(await refusal(h.reviews.dismiss(h.projectId, opened.thread.id, { at: { branch: 'main' }, decision: '不處理' }, pm))).toMatchObject({ code: 'review.invalid_input' })
		const resolved = await h.reviews.resolve(h.projectId, opened.thread.id, { at: { branch: 'main' }, body: '確認過了', decision: '維持 50 個，超過時提示' }, pm)
		expect(resolved.thread).toMatchObject({ state: 'resolved', decision: { body: '維持 50 個，超過時提示', author: { accountId: pm.accountId }, seen: { branch: 'main', anchor: 'present' }, editedAt: null }, archive: { state: 'pending' } })
		// 和第一則訊息同一個版本、同一個 digest（P1-10 記下的 digest 就是交接的 pin，D247）。
		expect(resolved.thread.decision!.seen!.digest).toMatch(/^sha256:[0-9a-f]{64}$/u)
		expect(resolved.thread.decision!.seen).toMatchObject({ commit: opened.message.seen!.commit, digest: opened.message.seen!.digest })
		expect(resolved.thread.archive).toEqual({ state: 'pending', editableUntil: new Date(resolved.thread.closedAt === null ? 0 : Date.parse(resolved.thread.closedAt) + 24 * HOUR).toISOString() })
		expect((await h.reviews.get(h.projectId, opened.thread.id, pm)).thread.decision).toMatchObject({ body: '維持 50 個，超過時提示' })
		// Decision 只有記錄的人能改，有定案權限的別人也不行。
		const otherPm = await h.member('pm')
		expect(await refusal(h.reviews.editDecision(h.projectId, opened.thread.id, { body: '改成 100 個' }, otherPm))).toMatchObject({ code: 'review.not_author' })
		expect(await refusal(h.reviews.removeDecision(h.projectId, opened.thread.id, otherPm))).toMatchObject({ code: 'review.not_author' })
		// 記錄的人要現在還有定案權限（D125）。
		await projects.setMemberRoles(h.projectId, pm.accountId, [await h.roleId('qa')], CLI)
		expect(await refusal(h.reviews.editDecision(h.projectId, opened.thread.id, { body: '改成 100 個' }, pm))).toMatchObject({ code: 'auth.scope_denied' })
		await projects.setMemberRoles(h.projectId, pm.accountId, [await h.roleId('pm')], CLI)
		// 等待時間內撤回 Decision：刪掉，不留內容。
		expect(await h.reviews.removeDecision(h.projectId, opened.thread.id, pm)).toMatchObject({ removal: 'withdrawn', thread: { decision: null } })
		expect((await h.reviews.get(h.projectId, opened.thread.id, pm)).thread.decision).toBeNull()
		// 發起人自己 resolve、不帶 Decision 照樣可以（D125）。
		const own = await h.reviews.open(h.projectId, { anchor: { node: R1 }, at: { branch: 'main' }, body: '順序存哪裡？' }, writer)
		expect((await h.reviews.resolve(h.projectId, own.thread.id, {}, writer)).thread).toMatchObject({ state: 'resolved', decision: null })
	})

	it('keeps messages and the Decision editable within the waiting period, archives in the next run after it, then only marks them deleted (acceptance; D75, D99)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const other = await h.member('qa')
		const opened = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '上限要再確認' }, writer)
		await h.reviews.reply(h.projectId, opened.thread.id, { body: '補充：手機版也一樣', at: { branch: 'main' } }, writer)
		// 還開著：寫的人可以改，別人不行。
		expect((await h.reviews.editMessage(h.projectId, opened.thread.id, 0, { body: '上限 50 要再確認' }, writer)).message).toMatchObject({ body: '上限 50 要再確認', editedAt: expect.any(String) })
		expect(await refusal(h.reviews.editMessage(h.projectId, opened.thread.id, 0, { body: '改掉' }, other))).toMatchObject({ code: 'review.not_author' })
		expect(await refusal(h.reviews.removeMessage(h.projectId, opened.thread.id, 0, other))).toMatchObject({ code: 'review.not_author' })
		const resolved = await h.reviews.resolve(h.projectId, opened.thread.id, { at: { branch: 'main' }, decision: '維持 50 個' }, pm)
		const closedAt = Date.parse(resolved.thread.closedAt!)
		const before = h.remoteTip()

		// 23 小時後：還在等待時間內，歸檔跳過它、不產生 commit（D99）；Decision 可以改，訊息可以撤回。
		h.clock.now = closedAt + 23 * HOUR
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'nothing', commits: [] })
		expect(h.remoteTip()).toBe(before)
		expect((await h.reviews.editDecision(h.projectId, opened.thread.id, { body: '維持 50 個，超過時提示' }, pm)).thread.decision).toMatchObject({ body: '維持 50 個，超過時提示', editedAt: expect.any(String) })
		const withdrawn = await h.reviews.removeMessage(h.projectId, opened.thread.id, 1, writer)
		expect(withdrawn).toMatchObject({ removal: 'withdrawn', message: { position: 1, body: '', withdrawn: true } })
		// 撤回的訊息不能再改、再撤回；留言不能改成空的。
		expect(await refusal(h.reviews.editMessage(h.projectId, opened.thread.id, 1, { body: '復活' }, writer))).toMatchObject({ code: 'review.not_editable' })
		expect(await refusal(h.reviews.removeMessage(h.projectId, opened.thread.id, 1, writer))).toMatchObject({ code: 'review.not_editable' })
		expect(await refusal(h.reviews.editMessage(h.projectId, opened.thread.id, 0, { body: '   ' }, writer))).toMatchObject({ code: 'review.invalid_input' })

		// 等待時間過了、還沒歸檔：不能再改，只能標記刪除（D75）。
		h.clock.now = closedAt + 24 * HOUR
		expect(await refusal(h.reviews.editMessage(h.projectId, opened.thread.id, 0, { body: '再改一次' }, writer))).toMatchObject({ code: 'review.not_editable' })
		expect(await refusal(h.reviews.editDecision(h.projectId, opened.thread.id, { body: '改不了' }, pm))).toMatchObject({ code: 'review.not_editable' })

		// 歸檔：一個 commit，只新增 `.specdesk/reviews/<留言串>/` 底下的檔案，trailer 是系統歸檔、簽章驗得過。
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', branch: 'main', archivedThreads: [opened.thread.id], held: [] })
		expect(run.commits).toHaveLength(1)
		const commit = run.commits[0]!
		expect(h.remoteTip()).toBe(commit)
		expect(git(h.remote.path, 'rev-parse', `${commit}^@`).trim()).toBe(before)
		expect(git(h.remote.path, 'diff', '--name-status', before, commit).trim().split('\n').sort()).toEqual([
			`A\t.specdesk/reviews/${opened.thread.id}/messages/0.json`,
			`A\t.specdesk/reviews/${opened.thread.id}/messages/1.json`,
			`A\t.specdesk/reviews/${opened.thread.id}/messages/2.json`,
			`A\t.specdesk/reviews/${opened.thread.id}/thread.json`,
		])
		const body = git(h.remote.path, 'cat-file', 'commit', commit).split('\n\n').slice(1).join('\n\n')
		expect(body).toMatch(/^Archive review threads\n\nSpecdesk-Format: 1\nSpecdesk-Kind: archive\nSpecdesk-Target: main\nSpecdesk-Signature: v1\./u)
		expect(verifyMergeMessage({ signer: keyring.changeSetMerges, project: h.slug }, body, git(h.remote.path, 'rev-parse', `${commit}^{tree}`).trim(), [before])).toBe(true)
		const archivedThread = JSON.parse(git(h.remote.path, 'show', `${commit}:.specdesk/reviews/${opened.thread.id}/thread.json`)) as Record<string, unknown>
		expect(archivedThread).toMatchObject({ id: opened.thread.id, state: 'resolved', anchor: { node: R0 }, decision: { body: '維持 50 個，超過時提示', seen: { digest: resolved.thread.decision!.seen!.digest } } })
		const withdrawnFile = JSON.parse(git(h.remote.path, 'show', `${commit}:.specdesk/reviews/${opened.thread.id}/messages/1.json`)) as Record<string, unknown>
		expect(withdrawnFile).toMatchObject({ withdrawn: true })
		expect(withdrawnFile).not.toHaveProperty('body')
		expect((await h.auditOf()).filter(event => event.action === 'review.archived')).toMatchObject([{ actor: { kind: 'system' }, details: { commits: [commit], threads: 1 } }])

		// 資料庫裡已經沒有它（D72）；讀取改從歸檔分支讀，內容一樣。
		expect(await h.reviewStore.get(h.projectId, opened.thread.id)).toBeUndefined()
		const read = await h.reviews.get(h.projectId, opened.thread.id, other)
		expect(read.thread).toMatchObject({ id: opened.thread.id, state: 'resolved', archive: { state: 'archived' }, decision: { body: '維持 50 個，超過時提示' }, messageCount: 3 })
		expect(read.messages.map(message => [message.position, message.body, message.withdrawn ?? false])).toEqual([[0, '上限 50 要再確認', false], [1, '', true], [2, '', false]])

		// 歸檔之後：修改一律拒絕；移除變成新增一筆刪除標記，Git 裡的檔案不變（D75）。
		expect(await refusal(h.reviews.editMessage(h.projectId, opened.thread.id, 0, { body: '改掉' }, writer))).toMatchObject({ code: 'review.not_editable' })
		expect(await refusal(h.reviews.removeMessage(h.projectId, opened.thread.id, 0, other))).toMatchObject({ code: 'review.not_author' })
		expect(await refusal(h.reviews.removeMessage(h.projectId, opened.thread.id, 1, writer))).toMatchObject({ code: 'review.not_editable' })
		const deleted = await h.reviews.removeMessage(h.projectId, opened.thread.id, 0, writer)
		expect(deleted).toMatchObject({ removal: 'tombstone', message: { position: 0, body: '', deleted: { by: writer.accountId } }, thread: { archive: { state: 'archived' } } })
		expect(await refusal(h.reviews.removeMessage(h.projectId, opened.thread.id, 0, writer))).toMatchObject({ code: 'review.invalid_transition' })
		expect(await refusal(h.reviews.removeDecision(h.projectId, opened.thread.id, await h.member('pm')))).toMatchObject({ code: 'review.not_author' })
		expect((await h.reviews.removeDecision(h.projectId, opened.thread.id, pm))).toMatchObject({ removal: 'tombstone', thread: { decision: { body: '', deleted: { by: pm.accountId } } } })
		// 下一次歸檔把刪除標記寫成新的檔案，原本的檔案不動。
		const second = await h.archiver.runProject(h.projectId)
		expect(second).toMatchObject({ kind: 'archived', archivedThreads: [] })
		expect(second.archivedTombstones).toHaveLength(2)
		const added = git(h.remote.path, 'diff', '--name-status', commit, second.commits[0]!).trim().split('\n')
		expect(added).toHaveLength(2)
		for (const line of added) expect(line).toMatch(new RegExp(`^A\t\\.specdesk/reviews/${opened.thread.id}/tombstones/[0-9a-f-]{36}\\.json$`, 'u'))
		expect(JSON.parse(git(h.remote.path, 'show', `${second.commits[0]}:.specdesk/reviews/${opened.thread.id}/messages/0.json`))).toMatchObject({ body: '上限 50 要再確認' })
		expect(await h.reviewStore.tombstones(h.projectId)).toEqual([])
		const after = await h.reviews.get(h.projectId, opened.thread.id, other)
		expect(after.messages[0]).toMatchObject({ body: '', deleted: { by: writer.accountId } })
		expect(after.thread.decision).toMatchObject({ body: '', deleted: { by: pm.accountId } })
		// 已經寫進 Git 的刪除標記一樣算：不能再標一次。
		expect(await refusal(h.reviews.removeMessage(h.projectId, opened.thread.id, 0, writer))).toMatchObject({ code: 'review.invalid_transition' })
		expect(await refusal(h.reviews.removeDecision(h.projectId, opened.thread.id, pm))).toMatchObject({ code: 'review.invalid_transition' })
		// 歸檔的留言串不再改變（27 §2）。
		expect(await refusal(h.reviews.reply(h.projectId, opened.thread.id, { body: 'x', at: { branch: 'main' } }, writer))).toMatchObject({ code: 'review.invalid_transition' })
	})

	it('merges the database and the archive branch when listing, in ID order with the same filters (27 §4 §8)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const first = await h.resolvedThread(writer, pm, { decision: '第一個' })
		h.clock.now += 25 * HOUR
		expect((await h.archiver.runProject(h.projectId)).archivedThreads).toEqual([first.id])
		const second = await h.resolvedThread(writer, pm, { node: R1 })
		const third = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '還開著' }, writer)
		const all = await h.reviews.list(h.projectId, writer)
		expect(all.threads.map(thread => [thread.id, thread.archive.state])).toEqual([[first.id, 'archived'], [second.id, 'pending'], [third.thread.id, 'pending']])
		expect(all.threads[0]).toMatchObject({ decision: { body: '第一個' } })
		expect((await h.reviews.list(h.projectId, writer, { states: ['resolved'] })).threads.map(thread => thread.id)).toEqual([first.id, second.id])
		expect((await h.reviews.list(h.projectId, writer, { anchor: { node: R0 } })).threads.map(thread => thread.id)).toEqual([first.id, third.thread.id])
		// 條件一樣套在已經歸檔的留言串上。
		expect((await h.reviews.list(h.projectId, writer, { states: ['open'] })).threads.map(thread => thread.id)).toEqual([third.thread.id])
		expect((await h.reviews.list(h.projectId, writer, { anchor: { node: R1 } })).threads.map(thread => thread.id)).toEqual([second.id])
		expect((await h.reviews.list(h.projectId, writer, { blocking: false })).threads).toEqual([])
		expect((await h.reviews.list(h.projectId, writer, { changeSetId: '01936b3e-7d2a-7c4e-8f00-0000000000ee' })).threads).toEqual([])
		// 分頁跨兩邊。
		const seen: string[] = []
		let cursor: string | undefined
		do {
			const page = await h.reviews.list(h.projectId, writer, { limit: 1, ...(cursor ? { cursor } : {}) })
			seen.push(...page.threads.map(thread => thread.id))
			cursor = page.nextCursor
		} while (cursor)
		expect(seen).toEqual([first.id, second.id, third.thread.id])
	})

	// W-03f（27 §3〔共識：D357、D382〕）：已經歸檔的留言串照同樣的錨點篩選：給了列只列那一列；只給 Scenario 時是 Scenario 本身和它所有列上的留言串
	// （本身 1 串＋列上 3 串 → 4 串，和資料庫那一邊相同，platform-projects-reviews.test.ts）。
	it('filters archived threads anchored on rows of a Scenario\'s examples table the same way as the database (W-03f, D357)', async () => {
		const h = await harness({ examples: true })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const onRow = await h.resolvedThread(writer, pm, { node: S0, row: ROW0 })
		const onOther = await h.resolvedThread(writer, pm, { node: S0, row: ROW1 })
		const onThird = await h.resolvedThread(writer, pm, { node: S0, row: ROW2 })
		const onScenario = await h.resolvedThread(writer, pm, { node: S0 })
		h.clock.now += 25 * HOUR
		expect([...(await h.archiver.runProject(h.projectId)).archivedThreads].sort()).toEqual([onRow.id, onOther.id, onThird.id, onScenario.id].sort())
		expect((await h.reviews.list(h.projectId, writer, { anchor: { node: S0, row: ROW0 } })).threads.map(thread => [thread.id, thread.archive.state])).toEqual([[onRow.id, 'archived']])
		expect((await h.reviews.list(h.projectId, writer, { anchor: { node: S0 } })).threads.map(thread => thread.id).sort()).toEqual([onRow.id, onOther.id, onThird.id, onScenario.id].sort())
	})

	it('splits a batch over the size limit into several commits, each signed, with thread.json after its messages (acceptance; D74, D99)', async () => {
		const limit = 4000
		const h = await harness({ archiver: { commitMaxBytes: limit } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const ids: string[] = []
		for (const node of [R0, R1]) {
			const opened = await h.reviews.open(h.projectId, { anchor: { node }, at: { branch: 'main' }, body: `長訊息 ${'甲'.repeat(600)}` }, writer)
			for (let index = 0; index < 3; index++) await h.reviews.reply(h.projectId, opened.thread.id, { body: `回覆 ${index} ${'乙'.repeat(600)}`, at: { branch: 'main' } }, writer)
			await h.reviews.resolve(h.projectId, opened.thread.id, { at: { branch: 'main' } }, pm)
			ids.push(opened.thread.id)
		}
		const before = h.remoteTip()
		h.clock.now += 25 * HOUR
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', archivedThreads: ids })
		expect(run.commits.length).toBeGreaterThan(2)
		// 一串 commit：每個的 parent 是前一個，新增的內容不超過上限，trailer 標明第幾個，簽章驗得過。
		const where = new Map<string, number>()
		let parent = before
		for (const [index, commit] of run.commits.entries()) {
			expect(git(h.remote.path, 'rev-parse', `${commit}^@`).trim()).toBe(parent)
			const files = git(h.remote.path, 'diff', '--name-status', parent, commit).trim().split('\n')
			let bytes = 0
			for (const line of files) {
				const [status, path] = line.split('\t')
				expect(status).toBe('A')
				bytes += Number(git(h.remote.path, 'cat-file', '-s', `${commit}:${path}`).trim())
				where.set(path!, index)
			}
			expect(bytes).toBeLessThanOrEqual(limit)
			const body = git(h.remote.path, 'cat-file', 'commit', commit).split('\n\n').slice(1).join('\n\n')
			expect(body.startsWith(`Archive review threads (${index + 1}/${run.commits.length})\n`)).toBe(true)
			expect(verifyMergeMessage({ signer: keyring.changeSetMerges, project: h.slug }, body, git(h.remote.path, 'rev-parse', `${commit}^{tree}`).trim(), [parent])).toBe(true)
			parent = commit
		}
		expect(h.remoteTip()).toBe(run.commits.at(-1))
		for (const id of ids) {
			const header = where.get(`.specdesk/reviews/${id}/thread.json`)!
			for (let position = 0; position < 4; position++) expect(where.get(`.specdesk/reviews/${id}/messages/${position}.json`)).toBeLessThanOrEqual(header)
			expect((await h.reviews.get(h.projectId, id, writer)).messages).toHaveLength(5)
		}
	})

	it('falls back to the normal flow for a thread whose archive files would change an existing file or break the schema, and archives the rest (acceptance; 27 §4 §5)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const clash = await h.resolvedThread(writer, pm)
		const broken = await h.resolvedThread(writer, pm, { node: R1 })
		const fine = await h.resolvedThread(writer, pm)
		// 繞過服務：有人直接在歸檔分支上放了同一個路徑、內容不同的檔案。
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		await mkdir(join(work, '.specdesk', 'reviews', clash.id, 'messages'), { recursive: true })
		await writeFile(join(work, '.specdesk', 'reviews', clash.id, 'messages', '0.json'), '{"not":"ours"}\n')
		// 歸檔分支上驗不過 schema 的留言串檔案：讀取時不採用。
		const forged = '01936b3e-7d2a-7c4e-8f00-0000000000cf'
		await mkdir(join(work, '.specdesk', 'reviews', forged), { recursive: true })
		await writeFile(join(work, '.specdesk', 'reviews', forged, 'thread.json'), '{"id":"forged"}\n')
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'external')
		git(work, 'push', '-q', 'origin', 'main')
		// 資料庫裡的內容產生的檔案驗不過 schema（例如繞過服務改了資料）。
		await database.db.updateTable('review_messages').set({ author_via: 'bogus' }).where('thread_id', '=', broken.id).where('position', '=', 0).execute()
		h.clock.now += 25 * HOUR
		// 等待時間過了：移除變成刪除標記；它的留言串這一次沒有歸檔，標記也留在資料庫，不寫進 Git。
		expect(await h.reviews.removeMessage(h.projectId, clash.id, 0, writer)).toMatchObject({ removal: 'tombstone' })
		const external = git(h.remote.path, 'rev-parse', 'refs/heads/main').trim()
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', archivedThreads: [fine.id], archivedTombstones: [] })
		expect(await h.reviewStore.tombstones(h.projectId, clash.id)).toHaveLength(1)
		expect(new Map(run.held.map(item => [item.threadId, item.codes]))).toEqual(new Map([[clash.id, ['review_archive.existing_differs']], [broken.id, ['review_archive.invalid_schema']]]))
		// 外部的檔案沒有被改；退回的留言串留在資料庫，標出原因。
		expect(git(h.remote.path, 'show', `${run.commits[0]}:.specdesk/reviews/${clash.id}/messages/0.json`)).toBe('{"not":"ours"}\n')
		expect(git(h.remote.path, 'rev-parse', `${run.commits[0]}^@`).trim()).toBe(external)
		expect((await h.reviews.get(h.projectId, clash.id, writer)).thread.archive).toMatchObject({ state: 'pending', held: ['review_archive.existing_differs'] })
		expect((await h.reviews.get(h.projectId, broken.id, writer)).thread.archive).toMatchObject({ state: 'pending', held: ['review_archive.invalid_schema'] })
		expect((await h.auditOf()).filter(event => event.action === 'review.archive_held')).toMatchObject([{ actor: { kind: 'system' }, details: { reason: 'conditions' } }])
		expect((await h.reviews.list(h.projectId, writer)).threads.map(thread => thread.id)).toEqual([clash.id, broken.id, fine.id])
		expect(await refusal(h.reviews.get(h.projectId, forged, writer))).toMatchObject({ code: 'review.not_found' })
		// 原因消失後下一次自動歸檔。
		await database.db.updateTable('review_messages').set({ author_via: '' }).where('thread_id', '=', broken.id).where('position', '=', 0).execute()
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [broken.id], held: [{ threadId: clash.id }] })
		// 原因沒變：操作紀錄不再記一次（不是每次歸檔都記）。
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'held', held: [{ threadId: clash.id }] })
		expect((await h.auditOf()).filter(event => event.action === 'review.archive_held')).toHaveLength(1)
	})

	it('does not merge any of a batch whose commits break the archive conditions (the enforced check on the commits themselves; 27 §4 §5)', async () => {
		for (const [adjust, code] of [
			[async (entries: readonly { path: string; oid: string }[], blobOf: (content: string) => Promise<string>) => [...entries, { path: 'README.md', oid: await blobOf('# changed\n') }], 'review_archive.outside_archive'],
			[async (entries: readonly { path: string; oid: string }[], blobOf: (content: string) => Promise<string>) => [...entries.slice(1), { path: entries[0]!.path, oid: await blobOf('{"not":"valid"}\n') }], 'review_archive.invalid_schema'],
			[async (entries: readonly { path: string; oid: string }[], blobOf: (content: string) => Promise<string>) => [...entries, { path: '.specdesk/workspace.json', oid: await blobOf('{}\n') }], 'review_archive.modifies_existing'],
		] as const) {
			const h = await harness({ archiver: { adjustEntries: adjust } })
			const pm = await h.member('pm')
			const writer = await h.member('qa')
			const one = await h.resolvedThread(writer, pm)
			const two = await h.resolvedThread(writer, pm, { node: R1 })
			const before = h.remoteTip()
			h.clock.now += 25 * HOUR
			const run = await h.archiver.runProject(h.projectId)
			expect(run).toMatchObject({ kind: 'held', commits: [], archivedThreads: [] })
			expect(run.held.map(item => item.threadId).sort()).toEqual([one.id, two.id].sort())
			for (const item of run.held) expect(item.codes).toContain(code)
			expect(h.remoteTip()).toBe(before)
			expect((await h.reviews.get(h.projectId, one.id, writer)).thread.archive).toMatchObject({ state: 'pending', held: expect.arrayContaining([code]) })
		}
	})

	it('settles an archive that landed before a crash by the files on the branch, without a second commit (23 §5 §5)', async () => {
		let crash = true
		const h = await harness({ archiver: { afterPush: async () => { if (crash) throw new Error('crash after the push') } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm, { decision: '維持' })
		h.clock.now += 25 * HOUR
		expect(await refusal(h.archiver.runProject(h.projectId))).toMatchObject({ message: 'crash after the push' })
		const landed = h.remoteTip()
		const kept = await h.reviewStore.get(h.projectId, thread.id)
		expect(kept?.archiveClaim).not.toBeNull()
		// push 之後中斷：標記留著，不能修改；不存在的訊息（404）也不改動留言串的任何東西。
		expect(await refusal(h.reviews.editMessage(h.projectId, thread.id, 0, { body: '改' }, writer))).toMatchObject({ code: 'review.not_editable' })
		expect(await refusal(h.reviews.editMessage(h.projectId, thread.id, 99, { body: '改' }, writer))).toMatchObject({ code: 'review.not_found' })
		expect(await h.reviewStore.get(h.projectId, thread.id)).toEqual(kept)
		// 已經落地的 blob 就算被標成要刪也不刪（D292：落地的內容只是不顯示），紀錄照樣清掉。
		await database.db.updateTable('review_archive_objects').set({ doomed: 1 }).where('thread_id', '=', thread.id).execute()
		await h.archiver.cleanupObjects(h.projectId)
		const landedBlob = git(h.clone, 'rev-parse', `${landed}:.specdesk/reviews/${thread.id}/messages/0.json`).trim()
		expect(git(h.clone, 'cat-file', '-t', landedBlob).trim()).toBe('blob')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
		// 兩邊都有同一個留言串的這段期間，列表只列一次（以資料庫為準）。
		expect((await h.reviews.list(h.projectId, writer)).threads.map(item => [item.id, item.archive.state])).toEqual([[thread.id, 'pending']])
		crash = false
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', commits: [], archivedThreads: [thread.id] })
		expect(h.remoteTip()).toBe(landed)
		expect(await h.reviewStore.get(h.projectId, thread.id)).toBeUndefined()
		expect((await h.reviews.get(h.projectId, thread.id, writer)).thread).toMatchObject({ archive: { state: 'archived' }, decision: { body: '維持' } })
	})

	it('retries on top of the new commit when the archive branch moves during the push (D183)', async () => {
		const holder: { push?: () => void } = {}
		const h = await harness({ archiver: { beforePush: async (_projectId, attempt) => { if (attempt === 1) holder.push?.() } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		holder.push = () => {
			const work = h.remote.workTree
			git(work, 'pull', '-q', 'origin', 'main')
			git(work, 'commit', '-q', '--allow-empty', '-m', 'meanwhile')
			git(work, 'push', '-q', 'origin', 'main')
		}
		h.clock.now += 25 * HOUR
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', archivedThreads: [thread.id] })
		expect(git(h.remote.path, 'log', '-1', '--format=%s', `${run.commits[0]}^`).trim()).toBe('meanwhile')
	})

	it('gives up after the archive branch keeps moving, keeping the claim and refreshing why a thread was held (D183)', async () => {
		const holder: { push?: () => void } = {}
		const h = await harness({ archiver: { beforePush: async () => holder.push?.() } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const broken = await h.resolvedThread(writer, pm)
		await database.db.updateTable('review_messages').set({ author_via: 'bogus' }).where('thread_id', '=', broken.id).where('position', '=', 0).execute()
		h.clock.now += 25 * HOUR
		expect((await h.archiver.runProject(h.projectId)).held).toEqual([{ threadId: broken.id, codes: ['review_archive.invalid_schema'] }])
		await database.db.updateTable('review_messages').set({ author_via: '' }).where('thread_id', '=', broken.id).where('position', '=', 0).execute()
		holder.push = () => {
			const work = h.remote.workTree
			git(work, 'pull', '-q', 'origin', 'main')
			git(work, 'commit', '-q', '--allow-empty', '-m', 'meanwhile')
			git(work, 'push', '-q', 'origin', 'main')
		}
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'failed', reason: 'target_moving' })
		// 沒有歸檔：留在資料庫、標記放開；原因已經消失，不再標出。
		// 可能已經落地又被別人接上：標記留著，原因已經消失、不再標出；下一次照遠端確定。
		expect(await h.reviewStore.get(h.projectId, broken.id)).toMatchObject({ archiveClaim: expect.any(String), archiveHeld: null })
		expect((await h.auditOf()).filter(event => event.action === 'review.archive_failed')).toMatchObject([{ details: { reason: 'target_moving' } }])
		holder.push = undefined
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [broken.id] })
	})

	it('holds a tombstone whose file on the archive branch differs, leaving it in the database (27 §4 §5)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		h.clock.now += 25 * HOUR
		await h.archiver.runProject(h.projectId)
		await h.reviews.removeMessage(h.projectId, thread.id, 0, writer)
		const [tombstone] = await h.reviewStore.tombstones(h.projectId)
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		await mkdir(join(work, '.specdesk', 'reviews', thread.id, 'tombstones'), { recursive: true })
		await writeFile(join(work, '.specdesk', 'reviews', thread.id, 'tombstones', `${tombstone!.id}.json`), '{"not":"ours"}\n')
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'external tombstone')
		git(work, 'push', '-q', 'origin', 'main')
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'held', commits: [], archivedTombstones: [] })
		expect(await h.reviewStore.tombstones(h.projectId)).toHaveLength(1)
		expect((await h.auditOf()).filter(event => event.action === 'review.archive_held')).toMatchObject([{ details: { reason: 'conditions', tombstones: [tombstone!.id] } }])
	})

	it('decides the edit window again inside the transaction: a withdraw that arrives as the window closes becomes a tombstone (D75)', async () => {
		// 服務的時間比資料存取的慢兩小時：服務以為還在等待時間內，交易裡的判斷已經過了。
		const h = await harness({ serviceLagMs: 2 * HOUR })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm, { decision: '維持' })
		const closedAt = Date.parse((await h.reviews.get(h.projectId, thread.id, writer)).thread.closedAt!)
		h.clock.now = closedAt + 25 * HOUR
		expect(await h.reviews.removeMessage(h.projectId, thread.id, 0, writer)).toMatchObject({ removal: 'tombstone', message: { deleted: { by: writer.accountId } } })
		expect(await h.reviews.removeDecision(h.projectId, thread.id, pm)).toMatchObject({ removal: 'tombstone', thread: { decision: { deleted: { by: pm.accountId } } } })
		expect(await h.reviewStore.tombstones(h.projectId, thread.id)).toHaveLength(2)
		// 還沒歸檔，讀取時照樣標成已刪除。
		const read = await h.reviews.get(h.projectId, thread.id, writer)
		expect(read.messages[0]).toMatchObject({ body: '', deleted: { by: writer.accountId } })
		expect(read.thread.decision).toMatchObject({ body: '', deleted: { by: pm.accountId } })
	})

	it('recovers a claim left by a crash during the immediate archive of a project archive, whatever the closing time (D185, 23 §5 §5)', async () => {
		let crash = true
		const h = await harness({ archiver: { afterPush: async () => { if (crash) throw new Error('process died after the push') } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		// 剛 resolve、還在等待時間內：只有封存專案的那一次會歸檔它。
		const thread = await h.resolvedThread(writer, pm, { decision: '維持' })
		expect(await refusal(h.archiver.archiveFinalizedThreads(h.projectId))).toMatchObject({ message: 'process died after the push' })
		const landed = h.remoteTip()
		expect((await h.reviewStore.get(h.projectId, thread.id))?.archiveClaim).not.toBeNull()
		// 標記留著：可能已經在 Git 裡，不能再改（等待時間還沒過也一樣）。
		expect(await refusal(h.reviews.editDecision(h.projectId, thread.id, { body: '改' }, pm))).toMatchObject({ code: 'review.not_editable' })
		crash = false
		// 下一次定期歸檔（時間沒有往後撥）照樣重新歸檔它，照遠端確定，不產生新的 commit。
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', commits: [], archivedThreads: [thread.id] })
		expect(h.remoteTip()).toBe(landed)
		expect(await h.reviewStore.get(h.projectId, thread.id)).toBeUndefined()
	})

	it('holds only the deletion mark whose own file fails the schema (each tombstone validated alone)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '第一則' }, writer)
		await h.reviews.reply(h.projectId, thread.thread.id, { body: '第二則', at: { branch: 'main' } }, writer)
		await h.reviews.resolve(h.projectId, thread.thread.id, { at: { branch: 'main' } }, pm)
		h.clock.now += 25 * HOUR
		await h.archiver.runProject(h.projectId)
		await h.reviews.removeMessage(h.projectId, thread.thread.id, 0, writer)
		await h.reviews.removeMessage(h.projectId, thread.thread.id, 1, writer)
		const [bad, good] = await h.reviewStore.tombstones(h.projectId)
		await database.db.updateTable('review_tombstones').set({ author_via: 'bogus' }).where('id', '=', bad!.id).execute()
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', archivedTombstones: [good!.id] })
		expect(await h.reviewStore.tombstones(h.projectId)).toMatchObject([{ id: bad!.id, archiveHeld: ['review_archive.invalid_schema'] }])
	})

	it('runs due projects from the schedule at the configured UTC hour (D99)', async () => {
		// 排程的鐘點是 25 小時後的那個整點（UTC）；時間撥到它的前一秒，排程一秒後跑一次。
		const top = Math.ceil((Date.now() + 25 * HOUR) / HOUR) * HOUR
		const h = await harness({ archiver: { hour: new Date(top).getUTCHours() } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		h.clock.now = top - 1000
		const scheduled = h.archiver
		scheduled.start()
		// 排程算好計時器（一秒後）之後，把時間撥過整點：計時器到的時候已經過了整點。
		await new Promise(resolve => setTimeout(resolve, 200))
		h.clock.now = top + 1000
		const deadline = Date.now() + 30_000
		while (await h.reviewStore.get(h.projectId, thread.id) !== undefined && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 200))
		await scheduled.close()
		expect(await h.reviewStore.get(h.projectId, thread.id)).toBeUndefined()
		expect((await h.reviews.get(h.projectId, thread.id, writer)).thread.archive).toEqual({ state: 'archived' })
	})

	it('archives a thread anchored on a change set (27 §3, D77)', async () => {
		const h = await harness()
		const writer = await h.member('qa')
		const release = await h.member('release')
		const changeSet = await h.service.open(h.projectId, { title: '方向討論' }, writer)
		const opened = await h.reviews.open(h.projectId, { anchor: { changeSetId: changeSet.id }, body: '這批改動方向不對' }, writer)
		// 還沒改到任何資源：有「merge 變更集」權限的人定案（D167）；Decision 的版本是那個變更集。
		const resolved = await h.reviews.resolve(h.projectId, opened.thread.id, { decision: '改走另一個方案' }, release)
		expect(resolved.thread.decision?.seen).toMatchObject({ changeSetId: changeSet.id, anchor: null, digest: null })
		h.clock.now += 25 * HOUR
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', archivedThreads: [opened.thread.id] })
		const file = JSON.parse(git(h.remote.path, 'show', `${run.commits[0]}:.specdesk/reviews/${opened.thread.id}/thread.json`)) as Record<string, unknown>
		expect(file).toMatchObject({ anchor: { changeSetId: changeSet.id }, anchorKind: 'change-set', changeSetId: changeSet.id, openedOn: { changeSetId: changeSet.id } })
		expect((await h.reviews.get(h.projectId, opened.thread.id, writer)).thread).toMatchObject({ anchor: { changeSetId: changeSet.id }, archive: { state: 'archived' }, decision: { body: '改走另一個方案' } })
	})

	it('reads only consistent archived threads and caches the parsed listing by tree (availability, performance)', async () => {
		const listed: string[] = []
		const h = await harness({ onList: (_projectId, tree) => listed.push(tree) })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		h.clock.now += 25 * HOUR
		await h.archiver.runProject(h.projectId)
		await h.reviews.list(h.projectId, writer)
		await h.reviews.list(h.projectId, writer)
		await h.reviews.get(h.projectId, thread.id, writer)
		// 歸檔分支沒變：只列一次。
		expect(listed).toHaveLength(1)
		// 繞過服務：放一個 schema 合法、但訊息檔案和 messageCount 對不上的留言串。
		const forged = '01936b3e-7d2a-7c4e-8f00-0000000000ce'
		const header = JSON.parse(git(h.remote.path, 'show', `refs/heads/main:.specdesk/reviews/${thread.id}/thread.json`)) as Record<string, unknown>
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		await mkdir(join(work, '.specdesk', 'reviews', forged, 'messages'), { recursive: true })
		await writeFile(join(work, '.specdesk', 'reviews', forged, 'thread.json'), resourceJsonBytes({ ...header, id: forged, messageCount: 100_000 }))
		await writeFile(join(work, '.specdesk', 'reviews', forged, 'messages', '0.json'), git(h.remote.path, 'show', `refs/heads/main:.specdesk/reviews/${thread.id}/messages/0.json`))
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'forged')
		git(work, 'push', '-q', 'origin', 'main')
		await h.archiver.runProject(h.projectId)
		expect((await h.reviews.list(h.projectId, writer)).threads.map(item => item.id)).toEqual([thread.id])
		expect(await refusal(h.reviews.get(h.projectId, forged, writer))).toMatchObject({ code: 'review.not_found' })
		expect(listed).toHaveLength(2)
	})

	it('refuses new messages once a thread reaches the archive limit, keeping the last place for resolving it (D74)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const opened = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '很長的討論' }, writer)
		await database.db.updateTable('review_threads').set({ message_count: ARCHIVE_THREAD_MAX_MESSAGES - 1 }).where('id', '=', opened.thread.id).execute()
		for (const run of [
			() => h.reviews.reply(h.projectId, opened.thread.id, { body: '再一則', at: { branch: 'main' } }, writer),
			() => h.reviews.markReady(h.projectId, opened.thread.id, {}, writer),
			() => h.reviews.setBlocking(h.projectId, opened.thread.id, { blocking: false }, writer),
		]) expect(await refusal(run())).toMatchObject({ code: 'review.too_many_messages' })
		// 最後一個位置留給定案：resolve 照樣可以，之後訊息數剛好是上限，歸檔的 schema 接受。
		expect((await h.reviews.resolve(h.projectId, opened.thread.id, { at: { branch: 'main' } }, pm)).thread).toMatchObject({ state: 'resolved', messageCount: ARCHIVE_THREAD_MAX_MESSAGES })
	})

	it('keeps the claim when the push breaks off with an unknown result, and settles at the next run (D183)', async () => {
		// 在 git 前面放一層：旗標在的時候 push 直接斷掉（沒有明確的拒絕，遠端沒有動），其他照常交給真的 git。
		const bin = join(base, `git-${randomBytes(4).toString('hex')}`)
		const flag = join(bin, 'break-push')
		const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
		await mkdir(bin, { recursive: true })
		await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = push ] && [ -f '${flag}' ]; then echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128; fi; done\nexec '${real}' "$@"\n`)
		await chmod(join(bin, 'git'), 0o755)
		const path = process.env.PATH
		process.env.PATH = `${bin}:${path ?? ''}`
		cleanups.push(async () => { process.env.PATH = path })
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		h.clock.now += 25 * HOUR
		const before = h.remoteTip()
		await writeFile(flag, '')
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'failed', reason: 'result_unknown' })
		expect(h.remoteTip()).toBe(before)
		// 可能已經落地：標記留著，不能修改。
		expect((await h.reviewStore.get(h.projectId, thread.id))?.archiveClaim).not.toBeNull()
		expect(await refusal(h.reviews.editMessage(h.projectId, thread.id, 0, { body: '改' }, writer))).toMatchObject({ code: 'review.not_editable' })
		await rm(flag)
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [thread.id] })
	})

	it('reads the wait period, the off-peak UTC hour and the commit limit from the Workspace settings of each project (D291)', async () => {
		// 等待 1 小時、離峰是兩小時後的那個 UTC 整點、每個 commit 256 KiB。
		const top = Math.ceil((Date.now() + 2 * HOUR) / HOUR) * HOUR
		const h = await harness({ settings: { review: { archive: { waitHours: 1, offPeakHour: new Date(top).getUTCHours(), maxCommitBytes: 256 * 1024 } } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const opened = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '甲'.repeat(20_000) }, writer)
		for (let index = 0; index < 4; index++) await h.reviews.reply(h.projectId, opened.thread.id, { body: '乙'.repeat(20_000), at: { branch: 'main' } }, writer)
		const resolved = await h.reviews.resolve(h.projectId, opened.thread.id, { at: { branch: 'main' } }, pm)
		const closedAt = Date.parse(resolved.thread.closedAt!)
		// 等待時間照設定（1 小時）：editableUntil 也一樣。
		expect(resolved.thread.archive).toMatchObject({ editableUntil: new Date(closedAt + HOUR).toISOString() })
		// 排程照離峰時段：整點之前不跑，過了整點跑一次。
		h.clock.now = top - 30 * 60 * 1000
		await h.archiver.runDue()
		expect(await h.reviewStore.get(h.projectId, opened.thread.id)).toBeDefined()
		h.clock.now = top + 60 * 1000
		await h.archiver.runDue()
		expect(await h.reviewStore.get(h.projectId, opened.thread.id)).toBeUndefined()
		// 每則約 60 KB，五則超過 256 KiB：拆成兩個以上的 commit，每個不超過上限。
		const commits = git(h.remote.path, 'log', '--format=%H', '--grep=Specdesk-Kind: archive', 'refs/heads/main').trim().split('\n')
		expect(commits.length).toBeGreaterThan(1)
		for (const commit of commits) {
			const sizes = git(h.remote.path, 'diff', '--name-only', `${commit}^`, commit).trim().split('\n').map(path => Number(git(h.remote.path, 'cat-file', '-s', `${commit}:${path}`).trim()))
			expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(256 * 1024)
		}
	})

	it('skips a project whose Workspace settings cannot be read (D291)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		await h.resolvedThread(writer, pm)
		h.clock.now += 25 * HOUR
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		const manifest = join(work, '.specdesk', 'workspace.json')
		await writeFile(manifest, `${JSON.stringify({ ...JSON.parse(git(work, 'show', 'HEAD:.specdesk/workspace.json')) as Record<string, unknown>, review: { archive: { waitHours: 0 } } }, null, 2)}\n`)
		git(work, 'commit', '-q', '-am', 'out of range')
		git(work, 'push', '-q', 'origin', 'main')
		// 歸檔前的 fetch 讀到不合法的設定：第一次就不歸檔（不照 fetch 之前的設定歸檔）。
		const before = h.remoteTip()
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'skipped', reason: 'settings_unreadable' })
		expect(h.remoteTip()).toBe(before)
	})

	it('lets project and platform administrators mark anyone\'s message deleted, recorded with who did it, but not edit or withdraw it (D292)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const other = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		const platformAdmin = await account()
		await accounts.setAdmin(platformAdmin.accountId, true, { kind: 'system' })
		await projects.addMember(h.projectId, { accountId: platformAdmin.accountId, roleIds: [await h.roleId('qa')] }, CLI)
		const opened = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '不小心貼了 token: abc' }, writer)
		await h.reviews.reply(h.projectId, opened.thread.id, { body: '另一則', at: { branch: 'main' } }, writer)
		// 一般成員不行；管理者也不能修改別人的內容。
		expect(await refusal(h.reviews.removeMessage(h.projectId, opened.thread.id, 0, other))).toMatchObject({ code: 'review.not_author' })
		expect(await refusal(h.reviews.editMessage(h.projectId, opened.thread.id, 0, { body: '改掉' }, projectAdmin))).toMatchObject({ code: 'review.not_author' })
		// 管理者的 Agent token 不算管理者。
		await projects.setMemberRoles(h.projectId, projectAdmin.accountId, [await h.roleId('project-admin'), await h.roleId('qa')], CLI)
		const agent = await h.agentOf(projectAdmin, ['semantic.write'])
		expect(await refusal(h.reviews.removeMessage(h.projectId, opened.thread.id, 0, agent))).toMatchObject({ code: 'review.not_author' })
		// 還開著的留言串：管理者移除別人的訊息是標記刪除（不是撤回），讀取時不顯示內容。
		const byProjectAdmin = await h.reviews.removeMessage(h.projectId, opened.thread.id, 0, projectAdmin)
		expect(byProjectAdmin).toMatchObject({ removal: 'tombstone', message: { body: '', deleted: { by: projectAdmin.accountId } } })
		expect((await h.reviews.get(h.projectId, opened.thread.id, other)).messages[0]).toMatchObject({ body: '', deleted: { by: projectAdmin.accountId } })
		// 還沒歸檔：內容同時從資料庫清掉（D297），specdesk 裡找不回來。
		expect(await h.reviewStore.messages(h.projectId, opened.thread.id)).toMatchObject([{ body: '', redactedAt: expect.any(Number), withdrawnAt: null }, { body: '另一則', redactedAt: null }])
		// 沒有內容可以改：寫的人的修改被拒絕（撤回照舊可以）。
		expect(await refusal(h.reviews.editMessage(h.projectId, opened.thread.id, 0, { body: '已經拿掉 token' }, writer))).toMatchObject({ code: 'review.not_editable' })
		const byPlatformAdmin = await h.reviews.removeMessage(h.projectId, opened.thread.id, 1, platformAdmin)
		expect(byPlatformAdmin).toMatchObject({ removal: 'tombstone', message: { deleted: { by: platformAdmin.accountId } } })
		const deletions = (await h.auditOf()).filter(event => event.action === 'review.message_deleted')
		expect(deletions).toMatchObject([
			{ actor: { accountId: projectAdmin.accountId }, target: { kind: 'review_thread', id: opened.thread.id }, details: { position: 0, messageAuthor: writer.accountId } },
			{ actor: { accountId: platformAdmin.accountId }, details: { position: 1, messageAuthor: writer.accountId } },
		])
		// 留言串定案、歸檔時，刪除標記跟著寫進 Git。
		await h.reviews.resolve(h.projectId, opened.thread.id, { at: { branch: 'main' } }, pm)
		h.clock.now += 25 * HOUR
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', archivedThreads: [opened.thread.id] })
		expect(run.archivedTombstones).toHaveLength(2)
		expect((await h.reviews.get(h.projectId, opened.thread.id, other)).messages.map(message => message.deleted?.by)).toEqual([projectAdmin.accountId, platformAdmin.accountId, undefined])
		// 歸檔前就標記刪除：Git 裡沒有內容，只有刪除的事實（D297）；操作紀錄也不記內容。
		for (const position of [0, 1]) {
			const file = JSON.parse(git(h.remote.path, 'show', `${run.commits[0]}:.specdesk/reviews/${opened.thread.id}/messages/${position}.json`)) as Record<string, unknown>
			expect(file).toMatchObject({ redacted: true })
			expect(file).not.toHaveProperty('body')
		}
		expect(git(h.remote.path, 'log', '-p', 'refs/heads/main')).not.toContain('不小心貼了 token')
		expect(JSON.stringify(await h.auditOf())).not.toContain('不小心貼了 token')
	})

	it('lets administrators mark someone\'s Decision deleted: only its explanation goes, cleared before the archive; the Decision and its digest stay (D298, D297)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		const thread = await h.resolvedThread(writer, pm, { decision: '豁免：理由裡不小心貼了密碼 hunter2' })
		const digest = (await h.reviews.get(h.projectId, thread.id, writer)).thread.decision!.seen!.digest
		// 一般成員不行；管理者也不能修改別人的 Decision。
		expect(await refusal(h.reviews.removeDecision(h.projectId, thread.id, writer))).toMatchObject({ code: 'review.not_author' })
		// 還在等待時間內：管理者移除是標記刪除，不是撤回；說明立刻從資料庫清掉。
		const removed = await h.reviews.removeDecision(h.projectId, thread.id, projectAdmin)
		expect(removed).toMatchObject({ removal: 'tombstone', thread: { decision: { body: '', deleted: { by: projectAdmin.accountId }, seen: { digest } } } })
		expect(await h.reviewStore.decision(h.projectId, thread.id)).toMatchObject({ body: '', redactedAt: expect.any(Number), seen: { digest }, author: { accountId: pm.accountId } })
		expect(await refusal(h.reviews.editDecision(h.projectId, thread.id, { body: '重寫' }, pm))).toMatchObject({ code: 'review.not_editable' })
		expect((await h.auditOf()).filter(event => event.action === 'review.decision_deleted')).toMatchObject([{ actor: { accountId: projectAdmin.accountId }, details: { decisionAuthor: pm.accountId } }])
		// 歸檔：thread.json 的 Decision 沒有說明，記錄的人和 digest 照舊；Git 歷史裡找不到原本的說明。
		h.clock.now += 25 * HOUR
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', archivedThreads: [thread.id] })
		const file = JSON.parse(git(h.remote.path, 'show', `${run.commits[0]}:.specdesk/reviews/${thread.id}/thread.json`)) as { decision: Record<string, unknown> }
		expect(file.decision).toMatchObject({ redacted: true, author: { accountId: pm.accountId }, seen: { digest } })
		expect(file.decision).not.toHaveProperty('body')
		expect(git(h.remote.path, 'log', '-p', 'refs/heads/main')).not.toContain('hunter2')
		expect((await h.reviews.get(h.projectId, thread.id, writer)).thread.decision).toMatchObject({ body: '', deleted: { by: projectAdmin.accountId }, seen: { digest } })
	})

	/** D583 的兩種狀態：封存（只能讀）和認證失效（暫停寫入）。`restore` 讓專案回到正常。 */
	const CLOSED_STATES = [
		{ state: 'archived', code: 'project.archived', close: (id: string) => projects.archive(id, CLI), restore: (id: string) => projects.unarchive(id, CLI) },
		{ state: 'credentials failed', code: 'project.credentials_invalid', close: (id: string) => projects.setCredentialsFailed(id, true, { kind: 'system' }), restore: (id: string) => projects.setCredentialsFailed(id, false, { kind: 'system' }) },
	] as const

	for (const closed of CLOSED_STATES) {
		it(`only marks deleted, never withdraws, while the project is ${closed.state} (D583)`, async () => {
			const h = await harness()
			const pm = await h.member('pm')
			const writer = await h.member('qa')
			const other = await h.member('qa')
			const projectAdmin = await h.member('project-admin')
			// 還開著的留言串：平常寫的人刪自己的是撤回。
			const open = (await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '貼錯的 token s3cr3t-a' }, writer)).thread
			await h.reviews.reply(h.projectId, open.id, { body: '別人刪的 s3cr3t-b', at: { branch: 'main' } }, writer)
			await h.reviews.reply(h.projectId, open.id, { body: '留著', at: { branch: 'main' } }, writer)
			await closed.close(h.projectId)

			// 修改、新留言、定案照舊拒絕（D197）。
			expect(await refusal(h.reviews.editMessage(h.projectId, open.id, 0, { body: 'x' }, writer))).toMatchObject({ code: closed.code })
			expect(await refusal(h.reviews.reply(h.projectId, open.id, { body: 'x', at: { branch: 'main' } }, writer))).toMatchObject({ code: closed.code })
			expect(await refusal(h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: 'x' }, writer))).toMatchObject({ code: closed.code })
			expect(await refusal(h.reviews.resolve(h.projectId, open.id, { at: { branch: 'main' } }, pm))).toMatchObject({ code: closed.code })
			expect(await refusal(h.reviews.editDecision(h.projectId, open.id, { body: 'x' }, pm))).toMatchObject({ code: closed.code })

			// 誰能刪不變：別的成員不行，寫的人和管理者可以；都是標記刪除，內容立刻清掉（D297）。
			expect(await refusal(h.reviews.removeMessage(h.projectId, open.id, 0, other))).toMatchObject({ code: 'review.not_author' })
			expect(await h.reviews.removeMessage(h.projectId, open.id, 0, writer)).toMatchObject({ removal: 'tombstone', contentInGitHistory: false, message: { body: '', deleted: { by: writer.accountId } } })
			expect(await h.reviews.removeMessage(h.projectId, open.id, 1, projectAdmin)).toMatchObject({ removal: 'tombstone', message: { deleted: { by: projectAdmin.accountId } } })
			expect(await h.reviewStore.messages(h.projectId, open.id)).toMatchObject([
				{ body: '', redactedAt: expect.any(Number), withdrawnAt: null },
				{ body: '', redactedAt: expect.any(Number), withdrawnAt: null },
				{ body: '留著', redactedAt: null },
			])
			// 管理者刪別人的照舊記進操作紀錄（D292）。
			expect((await h.auditOf()).filter(event => event.action === 'review.message_deleted')).toMatchObject([{ actor: { accountId: projectAdmin.accountId }, details: { position: 1, messageAuthor: writer.accountId } }])
			expect(await refusal(h.reviews.removeMessage(h.projectId, open.id, 0, writer))).toMatchObject({ code: 'review.invalid_transition' })

			// 回到正常之後，還在期限內刪自己的又是撤回。
			await closed.restore(h.projectId)
			expect(await h.reviews.removeMessage(h.projectId, open.id, 2, writer)).toMatchObject({ removal: 'withdrawn' })
		})
	}

	for (const closed of CLOSED_STATES) {
		it(`keeps the Decision in effect when its recorder deletes it while the project is ${closed.state}: only the explanation goes (D583, D298)`, async () => {
			const h = await harness()
			const pm = await h.member('pm')
			const writer = await h.member('qa')
			const thread = await h.resolvedThread(writer, pm, { decision: '理由裡貼了密碼 hunter2' })
			const digest = (await h.reviews.get(h.projectId, thread.id, writer)).thread.decision!.seen!.digest
			await closed.close(h.projectId)
			// 還在等待時間內：平常是撤回，會拿掉 Decision 的效力。
			expect(await h.reviews.removeDecision(h.projectId, thread.id, pm)).toMatchObject({ removal: 'tombstone', contentInGitHistory: false, thread: { decision: { body: '', deleted: { by: pm.accountId }, seen: { digest } } } })
			expect(await h.reviewStore.decision(h.projectId, thread.id)).toMatchObject({ body: '', redactedAt: expect.any(Number), seen: { digest }, author: { accountId: pm.accountId } })
		})

		it(`does not withdraw or edit when the project becomes ${closed.state} after the request started (D583)`, async () => {
			const h = await harness()
			const pm = await h.member('pm')
			const writer = await h.member('qa')
			const thread = await h.resolvedThread(writer, pm, { decision: '維持 50 個' })
			// 請求已經看過專案狀態，寫入的交易還沒開始時才封存或認證失效。
			const closeBefore = (method: 'mutateMessage' | 'mutateDecision') => {
				const original = (h.reviewStore[method] as (...args: unknown[]) => Promise<unknown>).bind(h.reviewStore)
				vi.spyOn(h.reviewStore, method).mockImplementationOnce((async (...args: unknown[]) => {
					await closed.close(h.projectId)
					return original(...args)
				}) as never)
			}
			closeBefore('mutateMessage')
			expect(await refusal(h.reviews.editMessage(h.projectId, thread.id, 0, { body: '改掉' }, writer))).toMatchObject({ code: closed.code })
			await closed.restore(h.projectId)
			closeBefore('mutateDecision')
			expect(await refusal(h.reviews.editDecision(h.projectId, thread.id, { body: '改掉' }, pm))).toMatchObject({ code: closed.code })
			await closed.restore(h.projectId)
			expect(await h.reviewStore.messages(h.projectId, thread.id)).toMatchObject([{ body: '上限要再確認', editedAt: null }, {}])
			closeBefore('mutateMessage')
			expect(await h.reviews.removeMessage(h.projectId, thread.id, 0, writer)).toMatchObject({ removal: 'tombstone' })
			await closed.restore(h.projectId)
			closeBefore('mutateDecision')
			expect(await h.reviews.removeDecision(h.projectId, thread.id, pm)).toMatchObject({ removal: 'tombstone' })
			expect(await h.reviewStore.messages(h.projectId, thread.id)).toMatchObject([{ body: '', withdrawnAt: null, redactedAt: expect.any(Number) }, {}])
			expect(await h.reviewStore.decision(h.projectId, thread.id)).toMatchObject({ body: '', redactedAt: expect.any(Number) })
		})
	}

	it('lets the recorder mark a Decision on a change set deleted in an archived project even when the clone cannot be read (D583)', async () => {
		const h = await harness()
		const release = await h.member('release')
		const writer = await h.member('qa')
		const changeSet = await h.service.open(h.projectId, { title: '調整上限' }, writer)
		const opened = await h.reviews.open(h.projectId, { anchor: { changeSetId: changeSet.id }, body: '方向不對' }, writer)
		await h.reviews.resolve(h.projectId, opened.thread.id, { decision: '理由裡貼了密碼 hunter2' }, release)
		await projects.archive(h.projectId, CLI)
		// 定案權限要讀變更集改了什麼才算得出來；封存中不再 fetch，讀不到時重試也沒有用。
		await database.db.updateTable('change_sets').set({ head_commit: 'f'.repeat(40) }).where('id', '=', changeSet.id).execute()
		expect(await h.reviews.removeDecision(h.projectId, opened.thread.id, release)).toMatchObject({ removal: 'tombstone', thread: { decision: { body: '', deleted: { by: release.accountId } } } })
	})

	it('hides an archived thread at once while the project is archived and writes the marks to Git after it is unarchived (D583, D292)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm, { decision: '維持 50 個' })
		h.clock.now += 25 * HOUR
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [thread.id] })
		await projects.archive(h.projectId, CLI)
		const before = h.remoteTip()
		expect(await h.reviews.removeMessage(h.projectId, thread.id, 0, writer)).toMatchObject({ removal: 'tombstone', contentInGitHistory: true })
		expect(await h.reviews.removeDecision(h.projectId, thread.id, pm)).toMatchObject({ removal: 'tombstone', contentInGitHistory: true })
		// specdesk 立刻不顯示；封存中不寫 Git。
		expect(await h.reviews.get(h.projectId, thread.id, writer)).toMatchObject({ messages: [{ body: '', deleted: { by: writer.accountId } }, {}], thread: { decision: { body: '', deleted: { by: pm.accountId } } } })
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'skipped', reason: 'project.archived' })
		expect(h.remoteTip()).toBe(before)
		// 解除封存之後，下一次歸檔補上。
		await projects.unarchive(h.projectId, CLI)
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', archivedThreads: [] })
		expect(run.archivedTombstones).toHaveLength(2)
		expect(await h.reviewStore.tombstones(h.projectId)).toEqual([])
	})

	it('removes the content of a message marked deleted before the archive, by its author too (D297)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm, { body: '貼錯的機密 s3cr3t' })
		// 等待時間過了、還沒歸檔：寫的人標記刪除，內容同時清掉。
		h.clock.now += 25 * HOUR
		expect(await h.reviews.removeMessage(h.projectId, thread.id, 0, writer)).toMatchObject({ removal: 'tombstone', contentInGitHistory: false })
		expect(await h.reviewStore.messages(h.projectId, thread.id)).toMatchObject([{ body: '', redactedAt: expect.any(Number) }, {}])
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', archivedThreads: [thread.id] })
		expect(run.archivedTombstones).toHaveLength(1)
		expect(git(h.remote.path, 'log', '-p', 'refs/heads/main')).not.toContain('s3cr3t')
		expect((await h.reviews.get(h.projectId, thread.id, writer)).messages[0]).toMatchObject({ body: '', deleted: { by: writer.accountId } })
	})

	it('uses up a daily slot that passed with nothing to archive, and never runs the same slot twice, even after a restart (D99, D291)', async () => {
		const top = Math.ceil((Date.now() + HOUR) / HOUR) * HOUR
		const h = await harness({ settings: { review: { archive: { waitHours: 1, offPeakHour: new Date(top).getUTCHours() } } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		// 離峰時段過了，那時沒有東西要歸檔：時段用掉了。
		h.clock.now = top + 60 * 1000
		await h.archiver.runDue()
		expect(await h.reviewStore.lastArchiveSlot(h.projectId)).toBe(top)
		// 之後才有東西：同一天不補跑（不是錯過的時段）。
		const late = await h.resolvedThread(writer, pm)
		h.clock.now = top + 12 * HOUR
		await h.archiver.runDue()
		expect(await h.reviewStore.get(h.projectId, late.id)).toBeDefined()
		// 第二天的離峰時段之前，又有一個留言串（它被退回，留在資料庫：之後一直有東西要歸檔）。
		h.clock.now = top + 22 * HOUR
		const again = await h.resolvedThread(writer, pm)
		await database.db.updateTable('review_messages').set({ author_via: 'bogus' }).where('thread_id', '=', again.id).where('position', '=', 0).execute()
		// 第二天的離峰時段跑一次。
		h.clock.now = top + 24 * HOUR + 60 * 1000
		await h.archiver.runDue()
		expect(await h.reviewStore.get(h.projectId, late.id)).toBeUndefined()
		expect(await h.reviewStore.get(h.projectId, again.id)).toMatchObject({ archiveHeld: ['review_archive.invalid_schema'] })
		// 同一個時段的一小時內重新啟動（新的歸檔服務、同一個資料庫）：這個時段已經處理過，不會再歸檔（沒有紀錄的話會被當成剛過的時段）。
		h.clock.now = top + 24 * HOUR + 30 * 60 * 1000
		const claims = vi.spyOn(h.reviewStore, 'claimArchive')
		const restarted = h.makeArchiver()
		await restarted.runDue()
		await restarted.runDue()
		expect(claims).not.toHaveBeenCalled()
		claims.mockRestore()
		await restarted.close()
	})

	it('removes the plaintext of an attempt that did not land from the local clone once the message is redacted (D297)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		const secret = 'PLAINTEXT-SECRET-3f9a'
		const thread = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: `token ${secret}` }, writer)
		await h.reviews.reply(h.projectId, thread.thread.id, { body: '另一則', at: { branch: 'main' } }, writer)
		await h.reviews.resolve(h.projectId, thread.thread.id, { at: { branch: 'main' } }, pm)
		// 歸檔分支上有一個內容不同的同名檔案：這一次退回，但內容已經寫進本機 clone 的物件。
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		await mkdir(join(work, '.specdesk', 'reviews', thread.thread.id, 'messages'), { recursive: true })
		await writeFile(join(work, '.specdesk', 'reviews', thread.thread.id, 'messages', '1.json'), '{"not":"ours"}\n')
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'external')
		git(work, 'push', '-q', 'origin', 'main')
		h.clock.now += 25 * HOUR
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'held' })
		const objects = () => execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: h.clone, maxBuffer: 256 * 1024 * 1024 }).toString('latin1')
		expect(objects()).toContain(secret)
		// 管理者標記刪除：內容從資料庫清掉，clone 裡沒有被引用的物件也一起清掉。
		await h.reviews.removeMessage(h.projectId, thread.thread.id, 0, projectAdmin)
		expect(objects()).not.toContain(secret)
		// 衝突排除之後歸檔成功：clone 和 Git 歷史裡都沒有原本的內容。
		git(work, 'rm', '-q', `.specdesk/reviews/${thread.thread.id}/messages/1.json`)
		git(work, 'commit', '-q', '-m', 'remove the external file')
		git(work, 'push', '-q', 'origin', 'main')
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [thread.thread.id] })
		expect(objects()).not.toContain(secret)
		expect(git(h.remote.path, 'log', '-p', 'refs/heads/main')).not.toContain(secret)
	})

	it('removes the plaintext an uncertain push wrote into the clone once the deletion mark is applied, and archives afterwards (D297)', async () => {
		// push 斷掉、遠端沒有動：結果不明（同 D183 的測試，在 git 前面放一層）。
		const bin = join(base, `git-${randomBytes(4).toString('hex')}`)
		const flag = join(bin, 'break-push')
		const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
		await mkdir(bin, { recursive: true })
		await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = push ] && [ -f '${flag}' ]; then echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128; fi; done\nexec '${real}' "$@"\n`)
		await chmod(join(bin, 'git'), 0o755)
		const path = process.env.PATH
		process.env.PATH = `${bin}:${path ?? ''}`
		cleanups.push(async () => { process.env.PATH = path })
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		const secret = 'UNCERTAIN-PUSH-SECRET-7c1d'
		const thread = await h.resolvedThread(writer, pm, { body: `token ${secret}` })
		h.clock.now += 25 * HOUR
		await writeFile(flag, '')
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'failed', reason: 'result_unknown' })
		const objects = () => execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: h.clone, maxBuffer: 256 * 1024 * 1024 }).toString('latin1')
		expect(objects()).toContain(secret)
		// 結果不明之後標記刪除：下一次歸檔照遠端確定（沒有落地），先清掉內容、刪掉之前寫進 clone 的 blob，再歸檔。
		await h.reviews.removeMessage(h.projectId, thread.id, 0, projectAdmin)
		await rm(flag)
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [thread.id] })
		expect(objects()).not.toContain(secret)
		expect(git(h.remote.path, 'log', '-p', 'refs/heads/main')).not.toContain(secret)
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
	})

	it('keeps a recorded cleanup when the attempt throws after writing the blobs, and finishes it when the content is removed (D297)', async () => {
		let fail = true
		const h = await harness({ archiver: { beforePush: async () => { if (fail) throw new Error('boom before the push') } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const secret = 'THROWN-ATTEMPT-SECRET-91e0'
		const thread = await h.resolvedThread(writer, pm, { body: `token ${secret}` })
		h.clock.now += 25 * HOUR
		expect(await refusal(h.archiver.runProject(h.projectId))).toMatchObject({ message: 'boom before the push' })
		const objects = () => execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: h.clone, maxBuffer: 256 * 1024 * 1024 }).toString('latin1')
		expect(objects()).toContain(secret)
		// 寫進 clone 之前就記下了：紀錄在，標記刪除時照紀錄刪掉。
		const recorded = await database.db.selectFrom('review_archive_objects').select('oid').where('thread_id', '=', thread.id).execute()
		expect(recorded.length).toBeGreaterThan(0)
		expect(await h.reviews.removeMessage(h.projectId, thread.id, 0, writer)).toMatchObject({ removal: 'tombstone' })
		expect(objects()).not.toContain(secret)
		// 只刪了內容被清掉的那個檔案：其他檔案（內容沒變）的紀錄照舊、沒有標成要刪。
		const left = await database.db.selectFrom('review_archive_objects').select(['path', 'doomed']).where('thread_id', '=', thread.id).orderBy('path').execute()
		expect(left).toEqual([{ path: `reviews/${thread.id}/messages/1.json`, doomed: 0 }, { path: `reviews/${thread.id}/thread.json`, doomed: 0 }])
		fail = false
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [thread.id] })
		expect(objects()).not.toContain(secret)
		expect(await database.db.selectFrom('review_archive_objects').select('oid').where('thread_id', '=', thread.id).execute()).toEqual([])
	})

	it('leaves a pending merge commit alone while removing review content, so the merge still pushes it (D297, D183)', async () => {
		const holder: { during?: () => Promise<void> } = {}
		const h = await harness({ mergeBeforePush: async () => { await holder.during?.() } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		// 一個被退回的留言串：內容寫進了 clone（有紀錄）。
		const thread = await h.resolvedThread(writer, pm, { body: 'held secret H3' })
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		await mkdir(join(work, '.specdesk', 'reviews', thread.id, 'messages'), { recursive: true })
		await writeFile(join(work, '.specdesk', 'reviews', thread.id, 'messages', '1.json'), '{"not":"ours"}\n')
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'external')
		git(work, 'push', '-q', 'origin', 'main')
		h.clock.now += 25 * HOUR
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'held' })
		// 變更集 merge：squash commit 已經做好、記在資料庫，還沒 push 的時候，管理者標記刪除那則訊息（刪 clone 裡的 blob）。
		const topics = createTopicService({ changeSets: () => h.service })
		const changeSet = await h.service.open(h.projectId, { title: '改主題' }, pm)
		const current = await topics.get(h.projectId, changeSet.id, TOPIC, pm)
		await topics.update(h.projectId, changeSet.id, TOPIC, { expectedRevision: current.topic.revision, title: '收藏（改）' }, pm)
		await h.service.markReady(h.projectId, changeSet.id, pm)
		let pendingCommit: string | undefined
		holder.during = async () => {
			holder.during = undefined
			pendingCommit = (await store.get(h.projectId, changeSet.id))?.mergePending?.commit
			await h.reviews.removeMessage(h.projectId, thread.id, 0, projectAdmin)
			// 只刪了那些 blob：記下的 squash commit 還在（還能推、能重推）。
			expect(execFileSync('git', ['cat-file', '-t', pendingCommit!], { cwd: h.clone }).toString().trim()).toBe('commit')
		}
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(pendingCommit).toBeDefined()
		expect(merged).toMatchObject({ commit: pendingCommit, changeSet: { state: 'merged' } })
		expect(execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: h.clone, maxBuffer: 256 * 1024 * 1024 }).toString('latin1')).not.toContain('held secret H3')
	})

	it('does not delete a blob an archive pass is about to push when another thread\'s deletion asks for a cleanup (D297)', async () => {
		const bin = join(base, `git-${randomBytes(4).toString('hex')}`)
		const flag = join(bin, 'break-push')
		const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
		await mkdir(bin, { recursive: true })
		await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = push ] && [ -f '${flag}' ]; then echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128; fi; done\nexec '${real}' "$@"\n`)
		await chmod(join(bin, 'git'), 0o755)
		const path = process.env.PATH
		process.env.PATH = `${bin}:${path ?? ''}`
		cleanups.push(async () => { process.env.PATH = path })
		const holder: { during?: () => Promise<void> } = {}
		const h = await harness({ archiver: { beforePush: async () => { await holder.during?.() } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		// B：結果不明的歸檔之後，寫的人標記刪除第一則（等著清）。
		const b = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: 'B secret B9' }, writer)
		await h.reviews.reply(h.projectId, b.thread.id, { body: 'B 另一則', at: { branch: 'main' } }, writer)
		await h.reviews.resolve(h.projectId, b.thread.id, { at: { branch: 'main' } }, pm)
		h.clock.now += 25 * HOUR
		await writeFile(flag, '')
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'failed', reason: 'result_unknown' })
		await rm(flag)
		await h.reviews.removeMessage(h.projectId, b.thread.id, 0, projectAdmin)
		// A：還開著的留言串。B 的歸檔正在 push 的時候，A 的刪除觸發刪 blob：這時候跳過，由 B 那一次結束時刪。
		const a = await h.reviews.open(h.projectId, { anchor: { node: R1 }, at: { branch: 'main' }, body: 'A 誤貼' }, writer)
		let during: unknown
		holder.during = async () => {
			holder.during = undefined
			await h.reviews.removeMessage(h.projectId, a.thread.id, 0, projectAdmin)
			during = await h.archiver.cleanupObjects(h.projectId)
		}
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [b.thread.id] })
		expect(during).toBe('busy')
		// 落地的樹完整：每個檔案在 clone 裡都還在；被清掉的內容不在。
		const tip = git(h.remote.path, 'rev-parse', 'refs/heads/main').trim()
		for (const line of git(h.clone, 'ls-tree', '-r', tip, '--', `.specdesk/reviews/${b.thread.id}`).trim().split('\n'))
			expect(git(h.clone, 'cat-file', '-t', line.split(/\s+/u)[2]!).trim()).toBe('blob')
		expect(execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: h.clone, maxBuffer: 256 * 1024 * 1024 }).toString('latin1')).not.toContain('B secret B9')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
	})

	it('removes the superseded version of an edited message or Decision that an archive wrote into the clone (D75, D292)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm, { body: '第一版 OLD-MSG-v1', decision: '第一版 OLD-DEC-v1' })
		// 立刻歸檔（封存專案那一次）被退回：內容寫進了 clone，等待時間還沒過。
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		await mkdir(join(work, '.specdesk', 'reviews', thread.id, 'messages'), { recursive: true })
		await writeFile(join(work, '.specdesk', 'reviews', thread.id, 'messages', '1.json'), '{"not":"ours"}\n')
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'external')
		git(work, 'push', '-q', 'origin', 'main')
		await h.archiver.archiveFinalizedThreads(h.projectId)
		const objects = () => execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: h.clone, maxBuffer: 256 * 1024 * 1024 }).toString('latin1')
		expect(objects()).toContain('OLD-MSG-v1')
		expect(objects()).toContain('OLD-DEC-v1')
		// 寫的人修改訊息、記錄的人修改 Decision：舊版本不保留，clone 裡也刪掉。
		await h.reviews.editMessage(h.projectId, thread.id, 0, { body: '第二版' }, writer)
		expect(objects()).not.toContain('OLD-MSG-v1')
		await h.reviews.editDecision(h.projectId, thread.id, { body: '第二版的決定' }, pm)
		expect(objects()).not.toContain('OLD-DEC-v1')
	})

	it('keeps a blob that landed on an archive branch the project used before, not only the one configured now (D297, D83)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		// 之前的歸檔分支（現在設定的是 main）上有這個檔案。
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		git(work, 'checkout', '-q', '-b', 'old-archive')
		const relative = `reviews/${thread.id}/thread.json`
		await mkdir(join(work, '.specdesk', 'reviews', thread.id), { recursive: true })
		await writeFile(join(work, '.specdesk', relative), '{"landed":"on the old archive branch"}\n')
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'archive on the old branch')
		git(work, 'push', '-q', 'origin', 'old-archive')
		git(work, 'checkout', '-q', 'main')
		expect((await h.fetcher.fetchNow(h.projectId)).fetched).toBe(true)
		const oid = git(h.clone, 'rev-parse', `refs/remotes/origin/old-archive:.specdesk/${relative}`).trim()
		await h.reviewStore.recordArchiveObjects(h.projectId, [{ threadId: thread.id, path: relative, oid }])
		await database.db.updateTable('review_archive_objects').set({ doomed: 1 }).where('oid', '=', oid).execute()
		expect(await h.archiver.cleanupObjects(h.projectId)).toBe('done')
		expect(git(h.clone, 'cat-file', '-t', oid).trim()).toBe('blob')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
	})

	it('does not remove blobs after a push whose result is unknown until a fetch shows what landed (D297, D183)', async () => {
		// push 其實落地了，但回報失敗、遠端追蹤分支沒有更新，也查不到遠端：結果不明。
		const bin = join(base, `git-${randomBytes(4).toString('hex')}`)
		const flag = join(bin, 'break-push')
		const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
		await mkdir(bin, { recursive: true })
		await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = ls-remote ] && [ -f '${flag}' ]; then echo 'fatal: unable to access the remote' >&2; exit 128; fi; if [ "$arg" = push ] && [ -f '${flag}' ]; then old=$('${real}' rev-parse refs/remotes/origin/main); '${real}' "$@" >/dev/null 2>&1; '${real}' update-ref refs/remotes/origin/main "$old"; echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128; fi; done\nexec '${real}' "$@"\n`)
		await chmod(join(bin, 'git'), 0o755)
		const path = process.env.PATH
		process.env.PATH = `${bin}:${path ?? ''}`
		cleanups.push(async () => { process.env.PATH = path })
		const holder: { threadId?: string } = {}
		// 防線測試：push 前把要 push 的 thread.json 的紀錄標成要刪（模擬任何讓 push 中的 blob 被標記的情況）。
		const h = await harness({ archiver: { beforePush: async () => {
			if (holder.threadId !== undefined) await database.db.updateTable('review_archive_objects').set({ doomed: 1 }).where('thread_id', '=', holder.threadId).where('path', '=', `reviews/${holder.threadId}/thread.json`).execute()
		} } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		holder.threadId = thread.id
		h.clock.now += 25 * HOUR
		await writeFile(flag, '')
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'failed', reason: 'result_unknown' })
		await rm(flag)
		holder.threadId = undefined
		const oid = git(h.remote.path, 'rev-parse', `refs/heads/main:.specdesk/reviews/${thread.id}/thread.json`).trim()
		expect(git(h.clone, 'cat-file', '-t', oid).trim()).toBe('blob')
		// 下一次歸檔：fetch 之後看得到落地的檔案，不刪，照遠端確定。
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [thread.id] })
		expect(git(h.clone, 'cat-file', '-t', oid).trim()).toBe('blob')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
	})

	it('keeps content that landed under an unknown push result after someone edits the archived file: hides it, never redacts it or removes its blob (D297, D292)', async () => {
		// push 其實落地了，但回報失敗、遠端追蹤分支沒有更新，也查不到遠端：結果不明。
		const bin = join(base, `git-${randomBytes(4).toString('hex')}`)
		const flag = join(bin, 'break-push')
		const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
		await mkdir(bin, { recursive: true })
		await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = ls-remote ] && [ -f '${flag}' ]; then echo 'fatal: unable to access the remote' >&2; exit 128; fi; if [ "$arg" = push ] && [ -f '${flag}' ]; then old=$('${real}' rev-parse refs/remotes/origin/main); '${real}' "$@" >/dev/null 2>&1; '${real}' update-ref refs/remotes/origin/main "$old"; echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128; fi; done\nexec '${real}' "$@"\n`)
		await chmod(join(bin, 'git'), 0o755)
		const path = process.env.PATH
		process.env.PATH = `${bin}:${path ?? ''}`
		cleanups.push(async () => { process.env.PATH = path })
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		const thread = await h.resolvedThread(writer, pm, { body: 'LANDED-THEN-EDITED' })
		h.clock.now += 25 * HOUR
		await writeFile(flag, '')
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'failed', reason: 'result_unknown' })
		await rm(flag)
		const landed = git(h.remote.path, 'rev-parse', 'refs/heads/main').trim()
		const oldOid = git(h.remote.path, 'rev-parse', `${landed}:.specdesk/reviews/${thread.id}/messages/0.json`).trim()
		expect((await h.reviews.removeMessage(h.projectId, thread.id, 0, projectAdmin)).removal).toBe('tombstone')
		// 落地之後，有人在歸檔分支上改了這個檔案。
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		await writeFile(join(work, '.specdesk', 'reviews', thread.id, 'messages', '0.json'), '{"touched":"by a person"}\n')
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'someone edits the archived file')
		git(work, 'push', '-q', 'origin', 'main')
		// 內容已經在 Git 的歷史裡：不清內容（D292 只是不顯示），留言串照分支上的檔案不同退回，刪除標記跟著留在資料庫。
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'held', held: [{ threadId: thread.id, codes: ['review_archive.existing_differs'] }] })
		expect(await database.db.selectFrom('review_messages').select(['body', 'redacted_at']).where('thread_id', '=', thread.id).where('position', '=', 0).executeTakeFirstOrThrow()).toEqual({ body: 'LANDED-THEN-EDITED', redacted_at: null })
		expect(await h.reviewStore.tombstones(h.projectId, thread.id)).toHaveLength(1)
		expect(git(h.clone, 'cat-file', '-t', oldOid).trim()).toBe('blob')
		execFileSync('git', ['rev-list', '--objects', 'refs/remotes/origin/main'], { cwd: h.clone, stdio: 'ignore' })
	})

	it('keeps a blob that only an older commit of a remote branch still refers to (D297)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		// 歸檔分支的一個舊 commit 有這個檔案，之後被改掉了。
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		const relative = `reviews/${thread.id}/thread.json`
		await mkdir(join(work, '.specdesk', 'reviews', thread.id), { recursive: true })
		await writeFile(join(work, '.specdesk', relative), '{"landed":"once"}\n')
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'archive')
		const oid = git(work, 'rev-parse', `HEAD:.specdesk/${relative}`).trim()
		// 改了兩次：最新的 commit 自己的差異也不會提到這個 blob。
		await writeFile(join(work, '.specdesk', relative), '{"changed":"later"}\n')
		git(work, 'commit', '-q', '-am', 'changed later')
		await writeFile(join(work, '.specdesk', relative), '{"changed":"again"}\n')
		git(work, 'commit', '-q', '-am', 'changed again')
		git(work, 'push', '-q', 'origin', 'main')
		expect((await h.fetcher.fetchNow(h.projectId)).fetched).toBe(true)
		await h.reviewStore.recordArchiveObjects(h.projectId, [{ threadId: thread.id, path: relative, oid }])
		await database.db.updateTable('review_archive_objects').set({ doomed: 1 }).where('oid', '=', oid).execute()
		expect(await h.archiver.cleanupObjects(h.projectId)).toBe('done')
		expect(git(h.clone, 'cat-file', '-t', oid).trim()).toBe('blob')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
	})

	it('removes the blobs of a superseded version that a deletion during an archive run skipped as busy (after the run\'s last cleanup read its list), once the run lets go (D297)', async () => {
		const flag = { on: false }
		const h = await harness({ archiver: { waitMs: HOUR, afterPush: async () => { flag.on = true } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const objects = () => execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: h.clone, maxBuffer: 256 * 1024 * 1024 }).toString('latin1')
		const { b, a } = await busyThreads(h, writer, pm, 'LATE-OLD-A')
		const original = h.reviewStore.doomedArchiveObjects.bind(h.reviewStore)
		let during: unknown
		h.reviewStore.doomedArchiveObjects = async (projectId?: string) => {
			const listed = await original(projectId)
			// 歸檔最後一次刪除剛讀完清單：這時候才修改，刪除被當成 busy 跳過。
			if (flag.on && projectId !== undefined) {
				flag.on = false
				await h.reviews.editMessage(h.projectId, a.id, 0, { body: '新的版本' }, writer)
				during = await h.archiver.cleanupObjects(h.projectId)
			}
			return listed
		}
		cleanups.push(async () => { h.reviewStore.doomedArchiveObjects = original })
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [b.id] })
		expect(during).toBe('busy')
		expect(objects()).not.toContain('LATE-OLD-A')
		expect(await original(h.projectId)).toEqual([])
	})

	it('counts blobs left to remove as archive work, so the next scheduled run removes them (D297)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		expect(await h.reviewStore.projectsWithArchiveWork(0)).not.toContain(h.projectId)
		await h.reviewStore.recordArchiveObjects(h.projectId, [{ threadId: thread.id, path: `reviews/${thread.id}/thread.json`, oid: 'b'.repeat(40) }])
		expect(await h.reviewStore.projectsWithArchiveWork(0)).not.toContain(h.projectId)
		await database.db.updateTable('review_archive_objects').set({ doomed: 1 }).where('oid', '=', 'b'.repeat(40)).execute()
		expect(await h.reviewStore.projectsWithArchiveWork(0)).toContain(h.projectId)
	})

	it('removes the blobs of a withdrawn message and a withdrawn Decision that an archive wrote into the clone (D75, D297)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm, { body: 'WITHDRAWN-MSG-v1', decision: 'WITHDRAWN-DEC-v1' })
		await heldWithBlobs(h, [thread.id])
		const objects = () => execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: h.clone, maxBuffer: 256 * 1024 * 1024 }).toString('latin1')
		expect(objects()).toContain('WITHDRAWN-MSG-v1')
		expect(objects()).toContain('WITHDRAWN-DEC-v1')
		expect(await h.reviews.removeMessage(h.projectId, thread.id, 0, writer)).toMatchObject({ removal: 'withdrawn' })
		expect(objects()).not.toContain('WITHDRAWN-MSG-v1')
		expect(await h.reviews.removeDecision(h.projectId, thread.id, pm)).toMatchObject({ removal: 'withdrawn' })
		expect(objects()).not.toContain('WITHDRAWN-DEC-v1')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
	})

	it('does not remove blobs at startup when the fetch fails, and removes them at a later archive run (D297)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		const objects = () => execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: h.clone, maxBuffer: 256 * 1024 * 1024 }).toString('latin1')
		const thread = await h.resolvedThread(writer, pm, { body: 'STARTUP-FETCH-FAILS' })
		await heldWithBlobs(h, [thread.id])
		// 請求的路徑刪不掉（資料夾唯讀），紀錄留著。
		const store = resolve(h.clone, git(h.clone, 'rev-parse', '--git-path', 'objects').trim())
		const oids = (await database.db.selectFrom('review_archive_objects').select('oid').where('thread_id', '=', thread.id).execute()).map(row => row.oid)
		const folders = [...new Set(oids.map(oid => join(store, oid.slice(0, 2))))]
		for (const folder of folders) await chmod(folder, 0o555)
		await h.reviews.removeMessage(h.projectId, thread.id, 0, projectAdmin)
		for (const folder of folders) await chmod(folder, 0o755)
		expect(objects()).toContain('STARTUP-FETCH-FAILS')
		// 重新啟動時 fetch 失敗：不刪（遠端的狀態不確定）。
		let fetched: () => void = () => {}
		const attempted = new Promise<void>((done) => { fetched = done })
		const restarted = h.makeArchiver({ fetchNow: async () => { fetched(); return { fetched: false, reason: 'closed' } } })
		restarted.start()
		await attempted
		await new Promise(r => setTimeout(r, 1000))
		await restarted.close()
		expect(objects()).toContain('STARTUP-FETCH-FAILS')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toHaveLength(1)
		// 之後的歸檔 fetch 成功：刪掉。
		await h.archiver.runProject(h.projectId)
		expect(objects()).not.toContain('STARTUP-FETCH-FAILS')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
	})

	it('does not remove blobs before retrying when the archive branch moved during the push, since the push may have landed (D297, D183)', async () => {
		// push 其實落地了，接著別人又在上面加了 commit；push 回報失敗、遠端追蹤分支沒有更新：重試。
		const bin = join(base, `git-${randomBytes(4).toString('hex')}`)
		const flag = join(bin, 'land-then-move')
		const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
		await mkdir(bin, { recursive: true })
		const holder: { threadId?: string; fetch?: (id: string) => ReturnType<ReviewArchiverOptions['fetchNow']>; fetches: number; presentAtRefetch?: boolean } = { fetches: 0 }
		const h = await harness({ archiver: {
			beforePush: async (_projectId, attempt) => {
				// 防線：第一次 push 前把要 push 的 thread.json 標成要刪（模擬 push 中的 blob 被標記）。
				if (attempt === 1 && holder.threadId !== undefined) await database.db.updateTable('review_archive_objects').set({ doomed: 1 }).where('thread_id', '=', holder.threadId).where('path', '=', `reviews/${holder.threadId}/thread.json`).execute()
			},
			// 重試的 fetch 之前：可能已經落地的 blob 要還在 clone 裡（之後的 fetch 不一定會把它補回來）。
			fetchNow: async (id) => {
				holder.fetches++
				if (holder.fetches === 2 && holder.threadId !== undefined) {
					const landed = git(h.remote.path, 'rev-parse', `refs/heads/main:.specdesk/reviews/${holder.threadId}/thread.json`).trim()
					try {
						execFileSync('git', ['cat-file', '-e', landed], { cwd: h.clone, stdio: 'ignore' })
						holder.presentAtRefetch = true
					}
					catch {
						holder.presentAtRefetch = false
					}
				}
				return holder.fetch!(id)
			},
		} })
		holder.fetch = id => h.fetcher.fetchNow(id)
		const remote = h.remote.path
		await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = push ] && [ -f '${flag}' ]; then rm -f '${flag}'; old=$('${real}' rev-parse refs/remotes/origin/main); '${real}' "$@" >/dev/null 2>&1; top=$('${real}' --git-dir='${remote}' rev-parse refs/heads/main); tree=$('${real}' --git-dir='${remote}' rev-parse "$top^{tree}"); next=$(echo meanwhile | GIT_AUTHOR_NAME=x GIT_AUTHOR_EMAIL=x@example.com GIT_COMMITTER_NAME=x GIT_COMMITTER_EMAIL=x@example.com '${real}' --git-dir='${remote}' commit-tree "$tree" -p "$top"); '${real}' --git-dir='${remote}' update-ref refs/heads/main "$next"; '${real}' update-ref refs/remotes/origin/main "$old"; echo ' ! [rejected] main -> main (stale info)' >&2; exit 1; fi; done\nexec '${real}' "$@"\n`)
		await chmod(join(bin, 'git'), 0o755)
		const path = process.env.PATH
		process.env.PATH = `${bin}:${path ?? ''}`
		cleanups.push(async () => { process.env.PATH = path })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		holder.threadId = thread.id
		h.clock.now += 25 * HOUR
		await writeFile(flag, '')
		// 第二次照遠端確定：已經落地，不再 commit。
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [thread.id], commits: [] })
		expect(holder.fetches).toBe(2)
		expect(holder.presentAtRefetch).toBe(true)
		const oid = git(h.remote.path, 'rev-parse', `refs/heads/main:.specdesk/reviews/${thread.id}/thread.json`).trim()
		expect(git(h.clone, 'cat-file', '-t', oid).trim()).toBe('blob')
		execFileSync('git', ['rev-list', '--objects', 'refs/remotes/origin/main'], { cwd: h.clone, stdio: 'ignore' })
	})

	it('treats content that landed under an unknown push result as archived once a run sees it in the history: later deletions only hide it (D292, D297)', async () => {
		// push 其實落地了，但回報失敗、遠端追蹤分支沒有更新，也查不到遠端：結果不明。
		const bin = join(base, `git-${randomBytes(4).toString('hex')}`)
		const flag = join(bin, 'break-push')
		const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
		await mkdir(bin, { recursive: true })
		await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = ls-remote ] && [ -f '${flag}' ]; then echo 'fatal: unable to access the remote' >&2; exit 128; fi; if [ "$arg" = push ] && [ -f '${flag}' ]; then old=$('${real}' rev-parse refs/remotes/origin/main); '${real}' "$@" >/dev/null 2>&1; '${real}' update-ref refs/remotes/origin/main "$old"; echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128; fi; done\nexec '${real}' "$@"\n`)
		await chmod(join(bin, 'git'), 0o755)
		const path = process.env.PATH
		process.env.PATH = `${bin}:${path ?? ''}`
		cleanups.push(async () => { process.env.PATH = path })
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		const thread = await h.resolvedThread(writer, pm, { body: 'LANDED-MESSAGE', decision: 'LANDED-DECISION' })
		h.clock.now += 25 * HOUR
		await writeFile(flag, '')
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'failed', reason: 'result_unknown' })
		await rm(flag)
		// 落地之後，有人在歸檔分支上改了一則訊息的檔案。
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		await writeFile(join(work, '.specdesk', 'reviews', thread.id, 'messages', '0.json'), '{"touched":"by a person"}\n')
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'someone edits the archived file')
		git(work, 'push', '-q', 'origin', 'main')
		// 下一次歸檔：照分支上的檔案不同退回（要人把遠端的檔案改回來），但記下內容已經在歷史裡。
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'held', held: [{ threadId: thread.id, codes: ['review_archive.existing_differs'] }] })
		expect(await h.reviewStore.get(h.projectId, thread.id)).toMatchObject({ archiveClaim: null, archiveLanded: expect.any(Number) })
		expect((await h.reviews.get(h.projectId, thread.id, writer)).thread.archive).toMatchObject({ state: 'pending', inGitHistory: true })
		// 之後的刪除標記只是不顯示：內容已經在 Git 的歷史裡，要換掉裡面的秘密。
		expect(await h.reviews.removeDecision(h.projectId, thread.id, pm)).toMatchObject({ removal: 'tombstone', contentInGitHistory: true })
		expect(await h.reviews.removeMessage(h.projectId, thread.id, 0, projectAdmin)).toMatchObject({ removal: 'tombstone', contentInGitHistory: true })
		expect(await database.db.selectFrom('review_decisions').select(['body', 'redacted_at']).where('thread_id', '=', thread.id).executeTakeFirstOrThrow()).toEqual({ body: 'LANDED-DECISION', redacted_at: null })
		expect(await database.db.selectFrom('review_messages').select(['body', 'redacted_at']).where('thread_id', '=', thread.id).where('position', '=', 0).executeTakeFirstOrThrow()).toEqual({ body: 'LANDED-MESSAGE', redacted_at: null })
		expect(git(h.remote.path, 'log', '-p', 'refs/heads/main')).toContain('LANDED-DECISION')
		// 檢視裡照樣不顯示。
		const detail = await h.reviews.get(h.projectId, thread.id, writer)
		expect(detail.thread.decision).toMatchObject({ body: '', deleted: { by: pm.accountId } })
		expect(detail.messages[0]).toMatchObject({ body: '', deleted: { by: projectAdmin.accountId } })
	})

	it('does not remove blobs after the archive gives up on a moving branch, since the last push may have landed (D297, D183)', async () => {
		// 前幾次：別人一直在歸檔分支上加 commit。最後一次：push 其實落地，接著別人又加 commit，push 回報失敗、追蹤分支沒有更新。
		const bin = join(base, `git-${randomBytes(4).toString('hex')}`)
		const flag = join(bin, 'land-then-move')
		const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
		await mkdir(bin, { recursive: true })
		const holder: { threadId?: string } = {}
		const h = await harness({ archiver: { beforePush: async (_projectId, attempt) => {
			if (holder.threadId === undefined) return
			if (attempt < MERGE_PUSH_ATTEMPTS) {
				const work = h.remote.workTree
				git(work, 'pull', '-q', 'origin', 'main')
				git(work, 'commit', '-q', '--allow-empty', '-m', 'meanwhile')
				git(work, 'push', '-q', 'origin', 'main')
				return
			}
			await writeFile(flag, '')
			// 防線：最後一次 push 前把要 push 的 thread.json 標成要刪（模擬 push 中的 blob 被標記）。
			await database.db.updateTable('review_archive_objects').set({ doomed: 1 }).where('thread_id', '=', holder.threadId).where('path', '=', `reviews/${holder.threadId}/thread.json`).execute()
		} } })
		const remote = h.remote.path
		await writeFile(join(bin, 'git'), `#!/bin/sh\nfor arg in "$@"; do if [ "$arg" = push ] && [ -f '${flag}' ]; then rm -f '${flag}'; old=$('${real}' rev-parse refs/remotes/origin/main); '${real}' "$@" >/dev/null 2>&1; top=$('${real}' --git-dir='${remote}' rev-parse refs/heads/main); tree=$('${real}' --git-dir='${remote}' rev-parse "$top^{tree}"); next=$(echo meanwhile | GIT_AUTHOR_NAME=x GIT_AUTHOR_EMAIL=x@example.com GIT_COMMITTER_NAME=x GIT_COMMITTER_EMAIL=x@example.com '${real}' --git-dir='${remote}' commit-tree "$tree" -p "$top"); '${real}' --git-dir='${remote}' update-ref refs/heads/main "$next"; '${real}' update-ref refs/remotes/origin/main "$old"; echo ' ! [rejected] main -> main (stale info)' >&2; exit 1; fi; done\nexec '${real}' "$@"\n`)
		await chmod(join(bin, 'git'), 0o755)
		const path = process.env.PATH
		process.env.PATH = `${bin}:${path ?? ''}`
		cleanups.push(async () => { process.env.PATH = path })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		holder.threadId = thread.id
		h.clock.now += 25 * HOUR
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'failed', reason: 'target_moving' })
		holder.threadId = undefined
		const oid = git(h.remote.path, 'rev-parse', `refs/heads/main:.specdesk/reviews/${thread.id}/thread.json`).trim()
		expect(git(h.clone, 'cat-file', '-t', oid).trim()).toBe('blob')
		// 下一次照遠端確定：已經落地。
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [thread.id], commits: [] })
		expect(git(h.clone, 'cat-file', '-t', oid).trim()).toBe('blob')
		execFileSync('git', ['rev-list', '--objects', 'refs/remotes/origin/main'], { cwd: h.clone, stdio: 'ignore' })
	})

	it('keeps a blob that only a merged side branch refers to, even when the merge kept the other side (full history; D297)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		const relative = `reviews/${thread.id}/thread.json`
		await mkdir(join(work, '.specdesk', 'reviews', thread.id), { recursive: true })
		await writeFile(join(work, '.specdesk', relative), '{"on":"main"}\n')
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'main version')
		// 旁支上有另一個版本，合併時保留 main 這邊（-s ours）：歷史簡化會略過旁支。
		git(work, 'checkout', '-q', '-b', 'side', 'HEAD~1')
		await mkdir(join(work, '.specdesk', 'reviews', thread.id), { recursive: true })
		await writeFile(join(work, '.specdesk', relative), '{"on":"side"}\n')
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'side version')
		const oid = git(work, 'rev-parse', `HEAD:.specdesk/${relative}`).trim()
		git(work, 'checkout', '-q', 'main')
		git(work, 'merge', '-q', '-s', 'ours', '--no-edit', 'side')
		git(work, 'branch', '-q', '-D', 'side')
		git(work, 'push', '-q', 'origin', 'main')
		expect((await h.fetcher.fetchNow(h.projectId)).fetched).toBe(true)
		await h.reviewStore.recordArchiveObjects(h.projectId, [{ threadId: thread.id, path: relative, oid }])
		await database.db.updateTable('review_archive_objects').set({ doomed: 1 }).where('oid', '=', oid).execute()
		expect(await h.archiver.cleanupObjects(h.projectId)).toBe('done')
		expect(git(h.clone, 'cat-file', '-t', oid).trim()).toBe('blob')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
	})

	it('marks a packed blob as a terminal state: no more retries, not archive work (D297)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		// clone 裡一個被打包的 blob（例如有人手動 gc 過）。
		const oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: h.clone, input: 'PACKED-SECRET\n' }).toString().trim()
		const objects = resolve(h.clone, git(h.clone, 'rev-parse', '--git-path', 'objects').trim())
		execFileSync('git', ['pack-objects', '-q', join(objects, 'pack', 'pack')], { cwd: h.clone, input: `${oid}\n` })
		git(h.clone, 'prune-packed')
		await h.reviewStore.recordArchiveObjects(h.projectId, [{ threadId: thread.id, path: `reviews/${thread.id}/messages/0.json`, oid }])
		await database.db.updateTable('review_archive_objects').set({ doomed: 1 }).where('oid', '=', oid).execute()
		expect(await h.reviewStore.projectsWithArchiveWork(0)).toContain(h.projectId)
		expect(await h.archiver.cleanupObjects(h.projectId)).toBe('done')
		expect(await database.db.selectFrom('review_archive_objects').select('doomed').where('oid', '=', oid).executeTakeFirstOrThrow()).toEqual({ doomed: 2 })
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
		expect(await h.reviewStore.projectsWithArchiveWork(0)).not.toContain(h.projectId)
		expect(git(h.clone, 'cat-file', '-t', oid).trim()).toBe('blob')
	})

	it('refuses edits and turns a withdraw into a hide-only deletion while the content is known to be in the Git history, even within the waiting period (D75, D292)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm, { body: 'IN-HISTORY' })
		// 例如封存專案的立刻歸檔：等待時間還沒過，但內容已經在歷史裡。
		await database.db.updateTable('review_threads').set({ archive_landed: h.clock.now }).where('id', '=', thread.id).execute()
		expect(await refusal(h.reviews.editMessage(h.projectId, thread.id, 0, { body: '改掉' }, writer))).toMatchObject({ code: 'review.not_editable' })
		expect(await h.reviews.removeMessage(h.projectId, thread.id, 0, writer)).toMatchObject({ removal: 'tombstone', contentInGitHistory: true })
		expect(await database.db.selectFrom('review_messages').select(['body', 'redacted_at']).where('thread_id', '=', thread.id).where('position', '=', 0).executeTakeFirstOrThrow()).toEqual({ body: 'IN-HISTORY', redacted_at: null })
	})

	it('records a blob again as needed when the same content comes back (D297)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		const oid = 'a'.repeat(40)
		await h.reviewStore.recordArchiveObjects(h.projectId, [{ threadId: thread.id, path: `reviews/${thread.id}/thread.json`, oid }])
		await database.db.updateTable('review_archive_objects').set({ doomed: 1 }).where('oid', '=', oid).execute()
		await h.reviewStore.recordArchiveObjects(h.projectId, [{ threadId: thread.id, path: `reviews/${thread.id}/thread.json`, oid }])
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
	})

	it('retries a cleanup that failed on the request path at the next archive run and at startup (D297)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		const objects = () => execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: h.clone, maxBuffer: 256 * 1024 * 1024 }).toString('latin1')
		const store = resolve(h.clone, git(h.clone, 'rev-parse', '--git-path', 'objects').trim())
		/** 讓這個留言串的 blob 刪不掉（它們所在的資料夾唯讀），回傳還原的方法。 */
		const lock = async (threadId: string) => {
			const oids = (await database.db.selectFrom('review_archive_objects').select('oid').where('thread_id', '=', threadId).execute()).map(row => row.oid)
			const folders = [...new Set(oids.map(oid => join(store, oid.slice(0, 2))))]
			for (const folder of folders) await chmod(folder, 0o555)
			return async () => { for (const folder of folders) await chmod(folder, 0o755) }
		}
		// 兩個被退回的留言串：內容在 clone 裡。
		const threads = []
		for (const [node, body] of [[R0, 'RETRY-ONE'], [R1, 'RETRY-TWO']] as const) {
			threads.push(await h.resolvedThread(writer, pm, { node, body }))
		}
		h.clock.now += 25 * HOUR
		// 遠端已經有內容不同的同名檔案：寫完 blob 之後才退回。
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		for (const thread of threads) {
			await mkdir(join(work, '.specdesk', 'reviews', thread.id, 'messages'), { recursive: true })
			await writeFile(join(work, '.specdesk', 'reviews', thread.id, 'messages', '1.json'), '{"not":"ours"}\n')
		}
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', 'external')
		git(work, 'push', '-q', 'origin', 'main')
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'held' })
		// 第一個：請求的路徑刪不掉（資料夾唯讀），紀錄留著；下一次歸檔刪掉。
		let unlock = await lock(threads[0]!.id)
		await h.reviews.removeMessage(h.projectId, threads[0]!.id, 0, projectAdmin)
		expect(objects()).toContain('RETRY-ONE')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toHaveLength(1)
		await unlock()
		await h.archiver.runProject(h.projectId)
		expect(objects()).not.toContain('RETRY-ONE')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
		// 第二個：請求的路徑刪不掉；服務重新啟動時刪掉。
		unlock = await lock(threads[1]!.id)
		await h.reviews.removeMessage(h.projectId, threads[1]!.id, 0, projectAdmin)
		expect(objects()).toContain('RETRY-TWO')
		await unlock()
		const restarted = h.makeArchiver()
		restarted.start()
		const deadline = Date.now() + 30_000
		while ((await h.reviewStore.doomedArchiveObjects(h.projectId)).length > 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 200))
		await restarted.close()
		expect(objects()).not.toContain('RETRY-TWO')
		expect(await h.reviewStore.doomedArchiveObjects(h.projectId)).toEqual([])
	})

	it('takes a deletion mark during a stale claim: if the earlier archive landed it only hides the content, otherwise the content is removed before archiving (D297, D292)', async () => {
		let crash = true
		const h = await harness({ archiver: { afterPush: async () => { if (crash) throw new Error('crash after the push') } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		const landed = await h.resolvedThread(writer, pm, { body: 'landed secret L1' })
		h.clock.now += 25 * HOUR
		// 結果不明（push 之後中斷）：標記留著，但不是正在進行的歸檔，刪除標記照樣接受。
		await refusal(h.archiver.runProject(h.projectId))
		expect((await h.reviewStore.get(h.projectId, landed.id))?.archiveClaim).not.toBeNull()
		expect(await h.reviews.removeMessage(h.projectId, landed.id, 0, projectAdmin)).toMatchObject({ removal: 'tombstone', message: { body: '', deleted: { by: projectAdmin.accountId } } })
		crash = false
		// 已經落地：歸檔後的刪除（D292，只是不顯示）：檔案照舊，多一個刪除標記。
		const run = await h.archiver.runProject(h.projectId)
		expect(run).toMatchObject({ kind: 'archived', archivedThreads: [landed.id] })
		expect(run.archivedTombstones).toHaveLength(1)
		expect(JSON.parse(git(h.remote.path, 'show', `refs/heads/main:.specdesk/reviews/${landed.id}/messages/0.json`))).toMatchObject({ body: 'landed secret L1' })
		expect((await h.reviews.get(h.projectId, landed.id, writer)).messages[0]).toMatchObject({ body: '', deleted: { by: projectAdmin.accountId } })
		// 沒有落地的那種：結果不明留下的標記（不是正在進行的），刪除標記接受；下一次歸檔先清掉內容再產生。
		const missed = await h.resolvedThread(writer, pm, { body: 'missed secret M2' })
		h.clock.now += 25 * HOUR
		await h.reviewStore.claimArchive(h.projectId, { claim: 'uncertain-earlier-run', closedBefore: null })
		expect(await h.reviews.removeMessage(h.projectId, missed.id, 0, projectAdmin)).toMatchObject({ removal: 'tombstone' })
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived', archivedThreads: [missed.id] })
		expect(git(h.remote.path, 'log', '-p', 'refs/heads/main')).not.toContain('missed secret M2')
		// 本機 clone 也沒有（等著清掉的內容只算 ID，沒有寫進物件庫）。
		expect(execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: h.clone, maxBuffer: 256 * 1024 * 1024 }).toString('latin1')).not.toContain('missed secret M2')
	})

	it('refuses a deletion mark only while an archive pass is running for the thread, telling to retry and rotate (D297)', async () => {
		const holder: { attempt?: () => Promise<unknown> } = {}
		let refused: unknown
		const h = await harness({ archiver: { beforePush: async () => { refused = await holder.attempt?.().catch((error: unknown) => error) } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm, { body: '正在歸檔時想刪' })
		holder.attempt = () => h.reviews.removeMessage(h.projectId, thread.id, 0, writer)
		h.clock.now += 25 * HOUR
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'archived' })
		expect(refused).toMatchObject({ code: 'review.not_editable', message: expect.stringMatching(/try again in a moment.*rotate/su) })
	})

	it('lets the person who recorded a Decision mark it deleted even after losing the finalize permission (D75, D298)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm, { decision: '我記的' })
		await projects.setMemberRoles(h.projectId, pm.accountId, [await h.roleId('qa')], CLI)
		// 還在等待時間內，但沒有定案權限了：不能撤回，改成標記刪除（說明清掉）。
		expect(await h.reviews.removeDecision(h.projectId, thread.id, pm)).toMatchObject({ removal: 'tombstone', thread: { decision: { body: '', deleted: { by: pm.accountId } } } })
		expect(await h.reviewStore.decision(h.projectId, thread.id)).toMatchObject({ body: '', redactedAt: expect.any(Number) })
	})

	it('lists a thread as held when only its deletion mark was held back, the same as its view (D290)', async () => {
		const h = await harness()
		const writer = await h.member('qa')
		const projectAdmin = await h.member('project-admin')
		const opened = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '誤貼' }, writer)
		await h.reviews.removeMessage(h.projectId, opened.thread.id, 0, projectAdmin)
		await database.db.updateTable('review_tombstones').set({ author_via: 'bogus' }).where('thread_id', '=', opened.thread.id).execute()
		await h.archiver.runProject(h.projectId)
		expect((await h.reviews.get(h.projectId, opened.thread.id, writer)).thread.archive).toMatchObject({ held: ['review_archive.invalid_schema'] })
		expect((await h.reviews.list(h.projectId, writer, { archiveHeld: true })).threads.map(thread => thread.id)).toEqual([opened.thread.id])
		expect((await h.reviews.list(h.projectId, writer, { archiveHeld: false })).threads).toEqual([])
	})

	it('lists the threads the archive held back, with the reason, for administrators to look into (D290)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const broken = await h.resolvedThread(writer, pm)
		const fine = await h.resolvedThread(writer, pm, { node: R1 })
		const open = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '還開著' }, writer)
		await database.db.updateTable('review_messages').set({ author_via: 'bogus' }).where('thread_id', '=', broken.id).where('position', '=', 0).execute()
		h.clock.now += 25 * HOUR
		await h.archiver.runProject(h.projectId)
		expect((await h.reviews.list(h.projectId, writer, { archiveHeld: true })).threads).toMatchObject([{ id: broken.id, archive: { state: 'pending', held: ['review_archive.invalid_schema'] } }])
		expect((await h.reviews.list(h.projectId, writer, { archiveHeld: false })).threads.map(thread => thread.id)).toEqual([fine.id, open.thread.id])
	})

	it('refuses edits while the thread is being archived (the archive claim; D75)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm, { decision: '維持' })
		await h.reviewStore.claimArchive(h.projectId, { claim: 'test-claim', closedBefore: null })
		expect(await refusal(h.reviews.editMessage(h.projectId, thread.id, 0, { body: '改' }, writer))).toMatchObject({ code: 'review.not_editable' })
		expect(await refusal(h.reviews.editDecision(h.projectId, thread.id, { body: '改' }, pm))).toMatchObject({ code: 'review.not_editable' })
		await h.reviewStore.finishArchive(h.projectId, { claim: 'test-claim', archived: [], archivedTombstones: [], held: new Map(), evaluated: false })
		expect((await h.reviews.editMessage(h.projectId, thread.id, 0, { body: '改' }, writer)).message.body).toBe('改')
	})

	it('lets a person change the messages of their own Agent, and an Agent only the messages of its own token (D85, D178)', async () => {
		const h = await harness()
		const writer = await h.member('qa')
		const agent = await h.agentOf(writer, ['semantic.write'])
		const opened = await h.reviews.open(h.projectId, { anchor: { node: R0 }, at: { branch: 'main' }, body: '人寫的' }, writer)
		await h.reviews.reply(h.projectId, opened.thread.id, { body: 'Agent 寫的', at: { branch: 'main' } }, agent)
		expect(await refusal(h.reviews.editMessage(h.projectId, opened.thread.id, 0, { body: 'Agent 改人寫的' }, agent))).toMatchObject({ code: 'review.not_author' })
		expect((await h.reviews.editMessage(h.projectId, opened.thread.id, 1, { body: 'Agent 改自己的' }, agent)).message.body).toBe('Agent 改自己的')
		expect((await h.reviews.editMessage(h.projectId, opened.thread.id, 1, { body: '人改 Agent 的' }, writer)).message.body).toBe('人改 Agent 的')
	})

	it('archives finalized threads at once when the project is archived, while merges are stopped (29 §7, D136, D185)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		const thread = await h.resolvedThread(writer, pm)
		const open = await h.reviews.open(h.projectId, { anchor: { node: R1 }, at: { branch: 'main' }, body: '還開著' }, writer)
		h.merges.stopMerges(h.projectId)
		// 定期歸檔照 merge 的規則拒絕；封存流程的那一次不等等待時間。
		expect(await refusal(h.archiver.runProject(h.projectId))).toMatchObject({ code: 'review_archive.stopped' })
		expect(await h.archiver.archiveFinalizedThreads(h.projectId)).toEqual({ unarchived: [] })
		expect((await h.reviews.get(h.projectId, thread.id, writer)).thread.archive).toEqual({ state: 'archived' })
		expect((await h.reviews.get(h.projectId, open.thread.id, writer)).thread.archive.state).toBe('pending')
	})

	it('does not archive while the project is archived, or when the archive branch has another Workspace schema version (22 §3)', async () => {
		// 歸檔分支是另一條長期分支 `archive`（設定照專案預設分支 main 讀，D166）。
		const h = await harness({ settings: { branches: { longLived: ['main', 'archive'], changeSetTargets: ['main'], branchMerges: [], defaultTarget: 'main', archive: 'archive' } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		await h.resolvedThread(writer, pm)
		h.clock.now += 25 * HOUR
		// 歸檔分支上的 Workspace 是別的 schema 版本（D62：先升級）。
		const work = h.remote.workTree
		git(work, 'pull', '-q', 'origin', 'main')
		git(work, 'checkout', '-q', '-b', 'archive')
		const manifest = join(work, '.specdesk', 'workspace.json')
		const original = git(work, 'show', 'HEAD:.specdesk/workspace.json')
		await writeFile(manifest, `${JSON.stringify({ ...JSON.parse(original) as Record<string, unknown>, schemaVersion: 999 }, null, 2)}\n`)
		git(work, 'commit', '-q', '-am', 'future schema')
		git(work, 'push', '-q', 'origin', 'archive')
		const before = git(h.remote.path, 'rev-parse', 'refs/heads/archive').trim()
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'skipped', reason: 'target_schema' })
		expect(git(h.remote.path, 'rev-parse', 'refs/heads/archive').trim()).toBe(before)
		git(work, 'checkout', '-q', 'main')
		// 封存的專案是唯讀的。
		await projects.archive(h.projectId, CLI)
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'skipped', reason: 'project.archived' })
	})

	it('does not archive into a branch that is not long-lived (22 §3: only the archive branch, D83)', async () => {
		const h = await harness({ settings: { branches: { longLived: ['main'], changeSetTargets: ['main'], branchMerges: [], defaultTarget: 'main', archive: 'archive' } } })
		const pm = await h.member('pm')
		const writer = await h.member('qa')
		await h.resolvedThread(writer, pm)
		h.clock.now += 25 * HOUR
		expect(await h.archiver.runProject(h.projectId)).toMatchObject({ kind: 'skipped', reason: 'archive_not_long_lived' })
	})
})
