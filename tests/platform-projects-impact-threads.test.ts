import { randomBytes } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { resourceJsonBytes } from '../src/persistence/file-native'
import { AccountService } from '../src/platform/accounts/service'
import { ApprovalStore } from '../src/platform/change-sets/approvals'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { impactArchiveBytes, impactThreadBudget } from '../src/platform/reviews/impact-threads'
import { InboxStore } from '../src/platform/reviews/mentions'
import { ReviewThreadStore } from '../src/platform/reviews/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { LastValidSettingsStore } from '../src/platform/workspace/last-valid-settings'
import { REVIEW_ARCHIVE_SETTING_LIMITS } from '../src/platform/workspace/settings'
import { BranchMergeStore } from '../src/platform/change-sets/branch-merges'
import { createApprovalService, workspaceApprovalRules } from '../src/server/projects/approvals'
import { createBranchMergeService, type BranchMergeService } from '../src/server/projects/branch-merges'
import { createChangeSetService, type ChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { createInboxService } from '../src/server/projects/inbox'
import { createMergeService, type MergeService } from '../src/server/projects/merge'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createReviewArchiver, type ReviewArchiver } from '../src/server/projects/review-archive'
import { createArchiveReader } from '../src/server/projects/review-archive-reader'
import { createReviewService, type ReviewService } from '../src/server/projects/reviews'
import { createFixtureService } from '../src/server/projects/fixtures'
import { createSemanticService } from '../src/server/projects/semantic'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from '../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { keyViewOf } from './support/lifecycle-elements'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { currentManifest, writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P1-14，docs/plan/phase-1.md）：「結束條件 2 的第 4 步」（第二個變更集修改被 Scenario 引用的 Rule：Impact 列出那個
// Scenario；開影響確認串之前 merge 被擋，確認之後可以 merge）；「確認後上游再被修改，自動開新的一串，舊確認標示『已被之後的修改
// 取代』」；「某個受影響分類沒有人有定案權限時擋 merge」。照 RFC：
// - 27 §3.1（D148、D151）：每個受影響的分類一串，系統帶入受影響資源清單；自動 mention 有該分類定案權限的職責，改動者可以再加；
//   人和 Agent 都能開，一律是阻擋性；有分類定案權限的一位 resolve 就算確認，發起人自己 resolve 不適用；不能 dismiss；結果只有兩種、
//   由系統依這個變更集改過什麼判斷（改過的是「已調整」，其餘是「沒有影響」），確認的人看過清單後送出。
// - 27 §3.1（D152、D275）：確認之後造成影響的上游又被修改（只改 notes 不算）時自動開新的一串，只列受這次修改影響的資源，附上舊確認串
//   的連結和差異，通知上次確認的人和該分類的職責；舊確認串維持已 resolve，對這些資源的確認標示已被取代，merge 前只看最新的確認；
//   改到其他資源時已做的確認維持有效，新出現的受影響資源要補確認。
// - 27 §3.1（D302）：確認綁定「下游資源 × 確認當時造成影響的上游」；之後改了另一個會影響已確認資源的上游，也為那些資源自動開新的一串，
//   只列這個新上游造成的影響，merge 前舊確認不涵蓋它；不影響已確認資源的修改，確認照樣有效。推得的細節：D23 的改動者是在造成影響的
//   上游所屬分類寫過資源的人（D178）。
// - 22 §3（D149）：每個受影響資源，要嘛這個變更集也改到它，要嘛列在已 resolve 的影響確認串裡；受影響的分類都有成員擁有定案權限。合併變更集
//   只看重新撰寫的資源。27 §4 第 8 點：merge 前的檢查同時讀資料庫和歸檔分支。
// SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
/** 分支合併、歸檔、改目標和幾百個 Scenario 的情境比較慢（機器忙的時候超過整個 suite 的 20 秒）。 */
const HEAVY_TEST_MS = 60_000
type Account = Extract<ProjectActor, { kind: 'account' }>

/** 遠端一開始就有的 Feature（Rule R0、R1，每條 Rule 一個檔案，D321），Scenario S0 demonstrates R0、S1 demonstrates R1。 */
const FEATURE = '01936b3e-7d2a-7c4e-8f00-0000000000c1'
const R0 = '01936b3e-7d2a-7c4e-8f00-0000000000c2'
const R1 = '01936b3e-7d2a-7c4e-8f00-0000000000c3'
const S0 = '01936b3e-7d2a-7c4e-8f00-0000000000c4'
const S1 = '01936b3e-7d2a-7c4e-8f00-0000000000c5'
/** 另一個 Feature（Rule A、B、C）：SAB demonstrates A 和 B，SC demonstrates C（D302 的情境）。 */
const FEATURE2 = '01936b3e-7d2a-7c4e-8f00-0000000000c6'
const A = '01936b3e-7d2a-7c4e-8f00-0000000000c7'
const B = '01936b3e-7d2a-7c4e-8f00-0000000000c8'
const C = '01936b3e-7d2a-7c4e-8f00-0000000000c9'
const SAB = '01936b3e-7d2a-7c4e-8f00-0000000000ca'
const SC = '01936b3e-7d2a-7c4e-8f00-0000000000cb'
/** Rule D（FEATURE2）、範例資料 FX、Scenario SF demonstrates D 並引用 FX（跨分類的上游，D23）；主題 TOPIC（`derivedFrom`，D271）。 */
const D = '01936b3e-7d2a-7c4e-8f00-0000000000cc'
const FX = '01936b3e-7d2a-7c4e-8f00-0000000000cd'
const SF = '01936b3e-7d2a-7c4e-8f00-0000000000ce'
const TOPIC = '01936b3e-7d2a-7c4e-8f00-0000000000cf'
/** Scenario SFE demonstrates FEATURE2 本身（改 Feature 自己的欄位時受影響，D247）。 */
const SFE = '01936b3e-7d2a-7c4e-8f00-0000000000d0'
/** 每條 Rule 的檔案內容（`parent`、`rank`，D321）。 */
const RULES = [
	{ id: R0, parent: FEATURE, rank: 'a2', statement: [{ text: '收藏最多 50 個' }] },
	{ id: R1, parent: FEATURE, rank: 'a4', statement: [{ text: '收藏的順序可以調整' }] },
	{ id: A, parent: FEATURE2, rank: 'a0', statement: [{ text: '只能分享給成員' }] },
	{ id: B, parent: FEATURE2, rank: 'a1', statement: [{ text: '分享連結七天後失效' }] },
	{ id: C, parent: FEATURE2, rank: 'a2', statement: [{ text: '分享的人可以撤回' }] },
	{ id: D, parent: FEATURE2, rank: 'a3', statement: [{ text: '分享的收藏照範例資料顯示' }] },
]
const RELEASE = 'release/1.0'
/** Git flow 的分支設定（23 §5.1）：合併變更集的情境用。 */
const GIT_FLOW = {
	longLived: ['main', 'develop', 'release/*', 'hotfix/*'],
	changeSetTargets: ['develop', 'release/*', 'hotfix/*'],
	branchMerges: [{ from: 'release/*', to: 'main' }, { from: 'release/*', to: 'develop' }],
	defaultTarget: 'develop',
	archive: 'main',
}

/** 另外 `extra` 個 demonstrates R1 的 Scenario（清單拆成好幾串的情境）。 */
async function seed(workspace: string, extra = 0): Promise<void> {
	await mkdir(join(workspace, 'semantic', 'features'), { recursive: true })
	await mkdir(join(workspace, 'semantic', 'rules'), { recursive: true })
	await mkdir(join(workspace, 'semantic', 'scenarios'), { recursive: true })
	await writeFile(join(workspace, 'semantic', 'features', `${FEATURE}.json`), resourceJsonBytes({ id: FEATURE, title: '收藏專案', summary: '收藏常用的專案', rank: 'a0' }))
	await writeFile(join(workspace, 'semantic', 'features', `${FEATURE2}.json`), resourceJsonBytes({ id: FEATURE2, title: '分享收藏', summary: '把收藏分享給別人', rank: 'a1' }))
	for (const rule of RULES) await writeFile(join(workspace, 'semantic', 'rules', `${rule.id}.json`), resourceJsonBytes(rule))
	for (const [id, rules] of [[S0, [R0]], [S1, [R1]], [SAB, [A, B]], [SC, [C]]] as const)
		await writeFile(join(workspace, 'semantic', 'scenarios', `${id}.json`), resourceJsonBytes({ id, title: `示範 ${id.slice(-2)}`, given: [], when: [{ text: [{ text: '收藏' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [...rules] }))
	await writeFile(join(workspace, 'semantic', 'scenarios', `${SFE}.json`), resourceJsonBytes({ id: SFE, title: '示範分享', given: [], when: [{ text: [{ text: '分享' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [FEATURE2] }))
	await writeFile(join(workspace, 'semantic', 'scenarios', `${SF}.json`), resourceJsonBytes({ id: SF, title: '示範範例資料', given: [], when: [{ text: [{ text: '分享' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [D], fixtures: [FX] }))
	await mkdir(join(workspace, 'fixtures'), { recursive: true })
	await writeFile(join(workspace, 'fixtures', `${FX}.json`), resourceJsonBytes({ id: FX, name: '三個收藏', value: [1, 2, 3] }))
	await mkdir(join(workspace, 'topics'), { recursive: true })
	await writeFile(join(workspace, 'topics', `${TOPIC}.json`), resourceJsonBytes({ id: TOPIC, title: '收藏', status: 'active' }))
	for (let index = 0; index < extra; index++) {
		const id = `01936b3e-7d2a-7c4e-8f00-${(0x100000 + index).toString(16).padStart(12, '0')}`
		await writeFile(join(workspace, 'semantic', 'scenarios', `${id}.json`), resourceJsonBytes({ id, title: `順序 ${index}`, given: [], when: [{ text: [{ text: '拖曳' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [R1] }))
	}
}

describe.each(TEST_DATABASE_KINDS)('impact confirmation threads on %s (P1-14)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
	let lastValidStore: LastValidSettingsStore
	let reviewStore: ReviewThreadStore
	let inboxStore: InboxStore
	let branchStore: BranchMergeStore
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
		reviewStore = new ReviewThreadStore({ db: database.db })
		inboxStore = new InboxStore({ db: database.db })
		branchStore = new BranchMergeStore({ db: database.db })
		tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }) })
		base = await makeDirectoryOutsideGit('specdesk-impact-threads-')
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

	async function refusal(promise: Promise<unknown>): Promise<Error & { code?: string; diagnostics?: readonly { code: string; path: string; message: string }[] }> {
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
	 * 走完 G0 的專案（遠端有兩個 Feature 和四個 Scenario），加上和伺服器 runtime 一樣接起來的變更集、核准、merge、留言串和收件匣。
	 * `settings`：Workspace 設定；`gitFlow`：Git flow 的分支（遠端另外有 develop、release/1.0）和分支合併；`archive`：歸檔的讀取和歸檔服務。
	 */
	async function harness(options: Readonly<{ settings?: Record<string, unknown>; gitFlow?: boolean; archive?: boolean; extraScenarios?: number }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: async (workTree) => {
			await writeCurrentWorkspace(join(workTree, '.specdesk'), { ...(options.gitFlow ? { branches: GIT_FLOW } : {}), ...options.settings })
			await seed(join(workTree, '.specdesk'), options.extraScenarios)
		} })
		cleanups.push(remote.dispose)
		if (options.gitFlow) git(remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/develop', `main:refs/heads/${RELEASE}`)
		const g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote })
		const writeGate = createProjectWriteGate()
		const gitLock = createProjectGitLock()
		const holder: { service?: ChangeSetService; merges?: MergeService; settings?: WorkspaceSettingsService; reviews?: ReviewService; branches?: BranchMergeService; archiver?: ReviewArchiver } = {}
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
				await holder.branches?.afterFetch(id)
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
			// 和伺服器 runtime 一樣：寫入之後看要不要自動開新的影響確認串（D152）。
			afterWrite: async (projectId, changeSetId, actor, previousHead) => { await holder.reviews!.reconcileImpact(projectId, changeSetId, actor, previousHead) },
			afterSync: async (projectId, changeSetId, actor) => { await holder.reviews!.reconcileImpact(projectId, changeSetId, actor) },
		})
		holder.service = service
		const approvals = createApprovalService({
			projects: async () => projects,
			changeSets: async () => store,
			approvals: async () => approvalStore,
			tokens: async () => tokens,
			changeSetService: () => service,
			writeGate,
			rules: workspaceApprovalRules(settings),
		})
		/** 寫入之後的影響確認檢查走了哪一條路（快速判斷或完整計算）。 */
		const reconciles: ('skipped' | 'full')[] = []
		const archive = options.archive ? createArchiveReader({ repositories: async () => repositories, workspaceSettings: () => settings, dataDirectory: home, gitLock }) : undefined
		const reviews = createReviewService({
			...(archive ? { archive, archiveClaims: { isActive: claim => holder.archiver!.isActiveClaim(claim), cleanup: projectId => holder.archiver!.cleanupObjects(projectId) } } : {}),
			projects: async () => projects,
			changeSets: async () => store,
			changeSetService: () => service,
			reviews: async () => reviewStore,
			tokens: async () => tokens,
			repositories: async () => repositories,
			workspaceSettings: () => settings,
			dataDirectory: home,
			gitLock,
			onImpactReconcile: kind => reconciles.push(kind),
		})
		holder.reviews = reviews
		const inbox = createInboxService({ projects: async () => projects, reviews: () => reviews, inbox: async () => inboxStore, tokens: async () => tokens })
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
			impactBlockers: (projectId, changeSetId) => reviews.impactMergeDiagnostics(projectId, changeSetId),
		})
		holder.merges = merges
		if (options.gitFlow) {
			holder.branches = createBranchMergeService({
				projects: async () => projects,
				repositories: async () => repositories,
				changeSets: async () => store,
				branchMerges: async () => branchStore,
				tokens: async () => tokens,
				changeSetService: () => service,
				workspaceSettings: () => settings,
				merges: () => merges,
				dataDirectory: home,
				writeGate,
				gitLock,
				allowLocalRemotes: true,
				fetchNow: id => fetcher.fetchNow(id),
				mergeSigner: () => keyring.changeSetMerges,
			})
		}
		if (options.archive) {
			holder.archiver = createReviewArchiver({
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
				listProjects: async () => [g0.projectId],
			})
		}
		cleanups.push(async () => {
			await holder.archiver?.close()
			await merges.close()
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
		const memberWith = async (permissions: readonly string[]): Promise<Account & { roleId: string }> => {
			const role = await projects.createRole(g0.projectId, { name: `r-${randomBytes(3).toString('hex')}`, permissions }, CLI)
			const actor = await account()
			await projects.addMember(g0.projectId, { accountId: actor.accountId, roleIds: [role.id] }, CLI)
			return { ...actor, roleId: role.id }
		}
		const agentOf = async (owner: Account, permissions: readonly string[]): Promise<ProjectActor> => {
			const created = await tokens.create(g0.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: [...permissions] }, owner)
			return { kind: 'account', accountId: owner.accountId, via: { tokenId: created.token.id, projectId: g0.projectId, permissions } }
		}
		const semantic = createSemanticService({ changeSets: () => service })
		/** 改一條 Rule（`extra` 蓋在新的內容上，例如只改 notes）。 */
		const editRule = async (changeSetId: string, ruleId: string, statement: string, actor: ProjectActor, extra: Readonly<Record<string, unknown>> = {}) => {
			const rule = await semantic.node(g0.projectId, changeSetId, ruleId, actor)
			return semantic.write(g0.projectId, changeSetId, { operations: [{ op: 'update', id: ruleId, data: { statement, ...extra } }], expectedRevisions: { [ruleId]: rule.resource.revision } }, actor)
		}
		/** 改一個 Scenario 的標題（下游在同一個變更集裡調整，D151）。 */
		const editScenario = async (changeSetId: string, id: string, title: string, actor: ProjectActor) => {
			const scenario = await semantic.node(g0.projectId, changeSetId, id, actor)
			return semantic.write(g0.projectId, changeSetId, { operations: [{ op: 'update', id, data: { ...scenario.node.data, title } }], expectedRevisions: { [id]: scenario.resource.revision } }, actor)
		}
		/** 核准（`approver` 用 `roleId` 的職責）之後 merge。 */
		const approveAndMerge = async (changeSetId: string, approver: Account, approverRole: string) => {
			const current = await service.get(g0.projectId, changeSetId, approver)
			await approvals.approve(g0.projectId, changeSetId, { writeSequence: current.writeSequence, targetGeneration: current.targetGeneration, roleIds: [approverRole] }, approver)
			return merges.merge(g0.projectId, changeSetId, admin)
		}
		const writeSequenceOf = async (changeSetId: string) => (await service.get(g0.projectId, changeSetId, admin)).writeSequence
		if (options.gitFlow) {
			const roles = await projects.listRoles(g0.projectId, CLI)
			await projects.setMemberRoles(g0.projectId, admin.accountId, roles.filter(role => ['project-admin', 'project-settings', 'release'].includes(role.template ?? '')).map(role => role.id), CLI)
			await fetcher.fetchNow(g0.projectId)
		}
		/** 有人繞過服務直接在遠端的分支上改了一條 Rule（外部 commit）。 */
		const pushRuleTo = (branch: string, ruleId: string, statement: string) => {
			const work = remote.workTree
			git(work, 'fetch', '-q', 'origin')
			git(work, 'checkout', '-q', '-B', `local-${branch}`, `origin/${branch}`)
			const path = join(work, '.specdesk', 'semantic', 'rules', `${ruleId}.json`)
			const value = JSON.parse(git(work, 'show', `HEAD:.specdesk/semantic/rules/${ruleId}.json`)) as Record<string, unknown>
			return writeFile(path, resourceJsonBytes({ ...value, statement: [{ text: statement }] })).then(() => {
				git(work, 'add', '-A')
				git(work, 'commit', '-q', '-m', 'external change')
				git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`)
			})
		}
		const fixtures = createFixtureService({ changeSets: () => service })
		/** 直接改資料庫裡影響確認串的資料（模擬讀不到的確認、被改過的紀錄）。 */
		const tamper = async (threadId: string, change: (impact: Record<string, unknown>) => Record<string, unknown>) => {
			const row = await database.db.selectFrom('review_threads').select('impact').where('id', '=', threadId).executeTakeFirstOrThrow()
			await database.db.updateTable('review_threads').set({ impact: JSON.stringify(change(JSON.parse(row.impact!) as Record<string, unknown>)) }).where('id', '=', threadId).execute()
		}
		/** 外部 commit：在遠端分支上改一個資源的 JSON（Scenario 的 demonstrates、範例資料的值）。 */
		const pushJsonTo = async (branch: string, path: string, change: (value: Record<string, unknown>) => Record<string, unknown>) => {
			const work = remote.workTree
			git(work, 'fetch', '-q', 'origin')
			git(work, 'checkout', '-q', '-B', `local-${branch}`, `origin/${branch}`)
			await writeFile(join(work, '.specdesk', path), resourceJsonBytes(change(JSON.parse(git(work, 'show', `HEAD:.specdesk/${path}`)) as Record<string, unknown>)))
			git(work, 'add', '-A')
			git(work, 'commit', '-q', '-m', 'external change')
			git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`)
		}
		const pushScenarioTo = (branch: string, id: string, demonstrates: readonly string[]) => pushJsonTo(branch, `semantic/scenarios/${id}.json`, value => ({ ...value, demonstrates: [...demonstrates] }))
		const pushFixtureTo = (branch: string, value: unknown) => pushJsonTo(branch, `fixtures/${FX}.json`, current => ({ ...current, value }))
		return { ...g0, admin, service, approvals, merges, reviews, inbox, semantic, fixtures, roleId, member, memberWith, agentOf, editRule, editScenario, approveAndMerge, writeSequenceOf, branches: holder.branches, archiver: holder.archiver, pushRuleTo, pushScenarioTo, pushFixtureTo, reconciles, tamper }
	}

	// P1-24：影響確認的讀取帶這個變更集改到的 Lifecycle 的行為差異，和 get_impact 同一份（比較的起點和內容是這個變更集的）。
	it('attaches the Lifecycle behavior difference of the change set to the impact confirmations (P1-24)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const changeSet = await h.service.open(h.projectId, { title: '加上門的 Lifecycle' }, pm)
		const door = keyViewOf({ subject: { title: '門', summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } }, events: {} } as never)
		const written = await h.semantic.write(h.projectId, changeSet.id, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: door as never }] }, pm)
		const lifecycle = written.aliases['tmp:l']!
		const confirmations = await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)
		// 比較的起點沒有這份 Lifecycle：沒有結果，原因寫明是哪一邊。
		expect(confirmations.lifecycles).toEqual({ truncated: [], changes: [expect.objectContaining({ lifecycle, status: 'unavailable', reason: expect.stringContaining('before: no Lifecycle') })] })
		expect(confirmations.lifecycles).toEqual((await h.semantic.impact(h.projectId, changeSet.id, pm)).lifecycles)
	})

	it('blocks the merge of a change set to a Rule a Scenario demonstrates until its impact thread is confirmed (acceptance: exit criterion 2, step 4; D148, D149, D151, 22 §3)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const pmRole = await h.roleId('pm')
		const changeSet = await h.service.open(h.projectId, { title: '收藏上限改成 100' }, pm)
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', pm)
		await h.service.markReady(h.projectId, changeSet.id, pm)
		// Impact 列出 demonstrates R0 的 S0（P1-13）。
		const confirmations = await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)
		expect(confirmations.resources).toEqual([expect.objectContaining({ id: S0, kind: 'scenario', category: 'semantic', changed: false, status: 'unlisted', thread: null })])
		expect(confirmations.categories).toEqual([{ category: 'semantic', finalizers: true, roles: [pmRole] }])
		// 這個變更集沒有改到 Lifecycle：行為差異是空的（P1-24；有差異時的內容在 lifecycle-impact.test.ts）。
		expect(confirmations.lifecycles).toEqual({ changes: [], truncated: [] })
		// 開影響確認串之前 merge 被擋：S0 沒有被這個變更集改到，也沒有列在已確認的影響確認串裡。
		const current = await h.service.get(h.projectId, changeSet.id, reviewer)
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: current.writeSequence, targetGeneration: current.targetGeneration, roleIds: [pmRole] }, reviewer)
		const before = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))
		expect(before).toMatchObject({ code: 'merge.restrictions' })
		expect(before.diagnostics).toEqual([expect.objectContaining({ code: 'merge.impact_confirmations', path: `/impact/${S0}` })])
		// 改動者的 Agent 開影響確認串：一律是阻擋性（D148，不受 D126 限制），清單是 S0，自動 mention 點亮 semantic.finalize 的職責。
		const agent = await h.agentOf(pm, ['semantic.write'])
		const opened = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '收藏上限從 50 改成 100，示範的情境要看一下' }, agent)
		expect(opened.thread).toMatchObject({ kind: 'impact', anchor: { changeSetId: changeSet.id }, state: 'open', blocking: true, changeSetId: changeSet.id, openedBy: { accountId: pm.accountId, agent: true } })
		expect(opened.thread.impact).toMatchObject({ category: 'semantic', affected: [{ id: S0, kind: 'scenario', deleted: false, via: [{ changed: R0, relation: 'demonstrates', direction: 'referrer' }] }], upstream: [{ id: R0, kind: 'rule', category: 'semantic' }] })
		expect(opened.message.mentions).toEqual([expect.objectContaining({ roleId: pmRole })])
		// 擁有那個職責的人都收到通知（Agent 寫的訊息也通知它的擁有者，D295）。
		expect(opened.notified).toEqual([pm.accountId, reviewer.accountId].sort())
		const listed = (await h.inbox.list(h.projectId, reviewer)).items.find(item => item.threadId === opened.thread.id)
		// 列表不帶受影響的節點和確認（可能有幾百 KB，#427）；讀那一個留言串時才有。
		const { impact, ...withoutImpact } = opened.thread
		expect(impact?.affected.length).toBeGreaterThan(0)
		expect(listed?.thread).toEqual(withoutImpact)
		// 開著的影響確認串擋 merge（阻擋性）。
		const pending = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))
		expect(pending.diagnostics?.map(item => item.path)).toEqual([`/reviewThreads/${opened.thread.id}`])
		// 有 semantic.finalize 的人看過清單後確認：結果由系統判斷，S0 沒有被這個變更集改過，記為「沒有影響」。
		const resolved = await h.reviews.resolve(h.projectId, opened.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		expect(resolved.thread).toMatchObject({ state: 'resolved', closedBy: reviewer.accountId })
		expect(resolved.thread.impact?.confirmation).toMatchObject({ adjusted: [], unaffected: [S0], writeSequence: 1 })
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)).resources).toEqual([expect.objectContaining({ id: S0, status: 'confirmed', thread: opened.thread.id })])
		expect(await h.merges.merge(h.projectId, changeSet.id, h.admin)).toMatchObject({ changeSet: { state: 'merged' } })
	})

	// W-03f（21 §5〔共識：D357〕、27 §3.1）：Impact 以例子列為單位，影響確認串的清單列出受影響的列和它的 Scenario（「Scenario 加列」），確認、merge 前的檢查
	// 都照列判斷；這個變更集改到的列算改到（D149）。
	it('lists the examples table rows a change affects, each with its Scenario, and checks the merge by row (W-03f, D149, D357)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const pmRole = await h.roleId('pm')
		const first = await h.service.open(h.projectId, { title: '例子表' }, pm)
		const written = await h.semantic.write(h.projectId, first.id, { operations: [
			{ op: 'create', kind: 'noun', alias: 'tmp:count', data: { key: 'favoriteCount', title: '收藏數', definition: '收藏的專案數。', type: { type: 'integer', min: '0' } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '收藏', when: ['收藏一個專案'], then: ['收藏成功'], demonstrates: [R0], examples: { inputs: ['favoriteCount'], expects: [], rows: [{ title: 'A', source: 'requirement', values: { favoriteCount: '1' }, expect: {} }, { title: 'B', source: 'requirement', values: { favoriteCount: '49' }, expect: {} }] } } },
		] }, pm)
		await h.service.markReady(h.projectId, first.id, pm)
		expect(await h.approveAndMerge(first.id, reviewer, pmRole)).toMatchObject({ changeSet: { state: 'merged' } })
		const scenario = written.aliases['tmp:s']!
		const count = written.aliases['tmp:count']!
		// 改名詞的型別（值的語意改變）：兩列沿依賴受影響，Scenario 本身因為欄直接引用名詞也受影響（D147、D330）。
		const second = await h.service.open(h.projectId, { title: '收藏數至少 1' }, pm)
		const noun = await h.semantic.node(h.projectId, second.id, count, pm)
		await h.semantic.write(h.projectId, second.id, { operations: [{ op: 'update', id: count, data: { ...noun.node.data, type: { type: 'integer', min: '1' } } }], expectedRevisions: { [count]: noun.resource.revision } }, pm)
		const read = await h.semantic.node(h.projectId, second.id, scenario, pm)
		const rows = ((read.node.data.examples as Record<string, unknown>).rows as { id: string }[]).map(row => row.id)
		const confirmations = await h.reviews.impactConfirmations(h.projectId, second.id, pm)
		expect(confirmations.resources.map(item => [item.id, item.kind]).sort()).toEqual([[scenario, 'scenario'], [rows[0]!, 'exampleRow'], [rows[1]!, 'exampleRow']].sort())
		const opened = await h.reviews.openImpact(h.projectId, second.id, { category: 'semantic', body: '收藏數至少 1，例子要看一下' }, pm)
		const listed = opened.thread.impact!.affected.filter(node => node.kind === 'exampleRow')
		expect(listed.map(node => [node.id, node.holder, node.via.map(via => via.relation)]).sort()).toEqual(rows.map(row => [row, scenario, ['examples.dependency']]).sort())
		// 在同一個變更集裡改了第一列：那一列算「這個變更集也改到」（D149），確認時記為已調整；另一列和 Scenario 記為沒有影響。
		await h.semantic.write(h.projectId, second.id, { operations: [{ op: 'update', id: scenario, data: { title: '收藏', when: ['收藏一個專案'], then: ['收藏成功'], demonstrates: [R0], examples: { inputs: ['favoriteCount'], expects: [], rows: [{ title: 'A', source: 'requirement', values: { favoriteCount: '2' }, expect: {} }, { title: 'B', source: 'requirement', values: { favoriteCount: '49' }, expect: {} }] } } }], expectedRevisions: { [scenario]: read.resource.revision } }, pm)
		const resolved = await h.reviews.resolve(h.projectId, opened.thread.id, { writeSequence: await h.writeSequenceOf(second.id) }, reviewer)
		expect(resolved.thread.impact?.confirmation).toMatchObject({ adjusted: [rows[0]], unaffected: [scenario, rows[1]].sort() })
		await h.service.markReady(h.projectId, second.id, pm)
		expect(await h.approveAndMerge(second.id, reviewer, pmRole)).toMatchObject({ changeSet: { state: 'merged' } })
	})

	it('records the adjusted resources from what the change set changes, refuses dismiss, opener resolve, Agents, stale reads and changing blocking (D148, D151, D125, D126)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const qa = await h.member('qa')
		const changeSet = await h.service.open(h.projectId, { title: '兩條 Rule 都改' }, pm)
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', pm)
		await h.editRule(changeSet.id, R1, '收藏的順序可以拖曳調整', pm)
		// 沒有定案權限的 QA 也能開（權限和留言相同），開的人另外 mention 的對象和自動 mention 的職責一起記下。
		const opened = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '兩條 Rule 都改了', mentions: [{ accountId: qa.accountId }] }, qa)
		expect(opened.thread.impact?.affected.map(node => node.id)).toEqual([S0, S1].sort())
		expect(opened.message.mentions.map(mention => 'roleId' in mention ? 'role' : mention.accountId)).toEqual(['role', qa.accountId])
		// 已經被開著的留言串涵蓋：再開一串沒有可以列的（27 §3.1）。
		expect(await refusal(h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '再開一次' }, pm))).toMatchObject({ code: 'review.impact_nothing_to_confirm' })
		// 沒有受影響資源的分類也沒有可以列的。
		expect(await refusal(h.reviews.openImpact(h.projectId, changeSet.id, { category: 'fixture', body: '範例資料' }, pm))).toMatchObject({ code: 'review.impact_nothing_to_confirm' })
		// 下游的人讓自己的 Agent 在同一個變更集調整 S1（D151）。
		const qaAgent = await h.agentOf(qa, ['semantic.write'])
		await h.editScenario(changeSet.id, S1, '示範拖曳調整順序', qaAgent)
		// 不能 dismiss（D151）；開的人沒有定案權限時不能自己 resolve（D125 不適用）；Agent 不能確認；不能改阻擋性（D148）。
		expect(await refusal(h.reviews.dismiss(h.projectId, opened.thread.id, {}, reviewer))).toMatchObject({ code: 'review.invalid_transition' })
		expect(await refusal(h.reviews.resolve(h.projectId, opened.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, qa))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['semantic.finalize'] })
		expect(await refusal(h.reviews.resolve(h.projectId, opened.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, await h.agentOf(reviewer, ['semantic.write'])))).toMatchObject({ code: 'review.agent_not_allowed' })
		expect(await refusal(h.reviews.setBlocking(h.projectId, opened.thread.id, { blocking: false }, reviewer))).toMatchObject({ code: 'review.blocking_not_allowed' })
		// 確認的人看過清單後送出：看過之後又有寫入時拒絕；沒帶寫入序號也拒絕。
		expect(await refusal(h.reviews.resolve(h.projectId, opened.thread.id, {}, reviewer))).toMatchObject({ code: 'review.invalid_input' })
		expect(await refusal(h.reviews.resolve(h.projectId, opened.thread.id, { writeSequence: 2 }, reviewer))).toMatchObject({ code: 'review.impact_stale' })
		// 現在 resolve 會記下的兩組結果（Workbench 給確認的人看的清單）。
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, reviewer)).threads).toEqual([expect.objectContaining({ id: opened.thread.id, state: 'open', outcome: { adjusted: [S1], unaffected: [S0] } })])
		const resolved = await h.reviews.resolve(h.projectId, opened.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id), body: '看過了' }, reviewer)
		expect(resolved.thread.impact?.confirmation).toMatchObject({ adjusted: [S1], unaffected: [S0], writeSequence: 3 })
		expect(await refusal(h.reviews.resolve(h.projectId, opened.thread.id, { writeSequence: 3 }, reviewer))).toMatchObject({ code: 'review.invalid_transition' })
	})

	it('opens a new thread by itself when the confirmed upstream changes again, marks the old confirmation superseded, and keeps confirmations of other changes (acceptance; D152, D275)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const pmRole = await h.roleId('pm')
		const changeSet = await h.service.open(h.projectId, { title: '收藏上限' }, pm)
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', pm)
		const first = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '上限改了' }, pm)
		const confirmedAt = await h.writeSequenceOf(changeSet.id)
		await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: confirmedAt }, reviewer)
		const confirmed = (await h.reviews.get(h.projectId, first.thread.id, pm)).thread.impact!.confirmation!
		// 只改 R0 的 notes：不算修改（D152、D275），不開新的一串。
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', pm, { notes: '只是備註' })
		expect((await h.reviews.list(h.projectId, pm, { changeSetId: changeSet.id })).threads.map(thread => thread.id)).toEqual([first.thread.id])
		// 確認之後又改了 R0：系統自動開新的一串，只列受這次修改影響的 S0，附上舊確認串和差異，通知上次確認的人和職責。
		await h.editRule(changeSet.id, R0, '收藏最多 200 個', pm)
		const threads = (await h.reviews.list(h.projectId, pm, { changeSetId: changeSet.id })).threads
		expect(threads.map(thread => [thread.id === first.thread.id ? 'first' : 'new', thread.state, thread.blocking])).toEqual([['first', 'resolved', true], ['new', 'open', true]])
		const reopened = threads[1]!
		expect(reopened.impact).toMatchObject({ category: 'semantic', affected: [{ id: S0 }], reopened: { previous: [{ thread: first.thread.id, base: confirmed.base, head: confirmed.head }], modified: [{ id: R0, kind: 'rule', status: 'modified' }] } })
		const detail = await h.reviews.get(h.projectId, reopened.id, pm)
		expect(detail.messages[0]).toMatchObject({ author: { accountId: pm.accountId }, mentions: [expect.objectContaining({ roleId: pmRole }), expect.objectContaining({ accountId: reviewer.accountId })] })
		expect(detail.messages[0]!.body).toContain(R0)
		expect(detail.messages[0]!.body).toContain(first.thread.id)
		expect((await h.inbox.list(h.projectId, reviewer)).items.map(item => item.threadId)).toContain(reopened.id)
		// 舊確認串維持已 resolve、紀錄不變，但對 S0 的確認已被之後的修改取代；merge 前只看最新的確認。
		const old = await h.reviews.get(h.projectId, first.thread.id, pm)
		expect(old.thread).toMatchObject({ state: 'resolved', impact: { confirmation: { unaffected: [S0] }, superseded: [{ id: S0, upstream: R0, by: reopened.id }] } })
		const status = await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)
		expect(status.resources).toEqual([expect.objectContaining({ id: S0, status: 'pending', thread: reopened.id })])
		expect(status.threads.find(thread => thread.id === first.thread.id)?.superseded).toEqual([{ id: S0, upstream: R0, by: reopened.id }])
		await h.service.markReady(h.projectId, changeSet.id, pm)
		const blocked = await refusal(h.approveAndMerge(changeSet.id, reviewer, pmRole))
		expect(blocked.diagnostics?.map(item => [item.code, item.path])).toEqual([['merge.impact_confirmations', `/reviewThreads/${reopened.id}`]])
		await h.reviews.resolve(h.projectId, reopened.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		// 改到其他資源（R1）：對 S0 的確認維持有效，不開新的一串；新出現的 S1 要補確認，補開的一串只列 S1。
		await h.editRule(changeSet.id, R1, '收藏的順序可以拖曳調整', pm)
		expect((await h.reviews.list(h.projectId, pm, { changeSetId: changeSet.id })).threads).toHaveLength(2)
		const unlisted = await refusal(h.approveAndMerge(changeSet.id, reviewer, pmRole))
		expect(unlisted.diagnostics?.map(item => [item.code, item.path])).toEqual([['merge.impact_confirmations', `/impact/${S1}`]])
		const more = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '順序的 Rule 也改了' }, pm)
		expect(more.thread.impact?.affected.map(node => node.id)).toEqual([S1])
		await h.reviews.resolve(h.projectId, more.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		expect(await h.approveAndMerge(changeSet.id, reviewer, pmRole)).toMatchObject({ changeSet: { state: 'merged' } })
	})

	it('blocks the merge while no member may finalize an affected category, and lets it merge once a member holds the role (acceptance; D149)', async () => {
		const h = await harness()
		// 只有撰寫和核准權限：這個專案沒有任何成員擁有 semantic.finalize（PM 職責存在但沒有人擁有）。
		const writer = await h.memberWith(['semantic.write', 'semantic.approve'])
		const changeSet = await h.service.open(h.projectId, { title: '收藏上限' }, writer)
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', writer)
		await h.service.markReady(h.projectId, changeSet.id, writer)
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, writer)).categories).toEqual([expect.objectContaining({ category: 'semantic', finalizers: false })])
		const opened = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '上限改了' }, writer)
		const blocked = await refusal(h.approveAndMerge(changeSet.id, writer, writer.roleId))
		expect(blocked.diagnostics?.map(item => [item.code, item.path])).toEqual([['merge.impact_confirmations', `/reviewThreads/${opened.thread.id}`], ['merge.impact_finalizers', '/impact/categories/semantic']])
		// 專案管理者補上職責：有人能確認之後，確認了就能 merge。
		const finalizer = await h.member('pm')
		await h.reviews.resolve(h.projectId, opened.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, finalizer)
		expect(await h.approveAndMerge(changeSet.id, writer, writer.roleId)).toMatchObject({ changeSet: { state: 'merged' } })
	})

	it('needs no confirmation for affected resources the change set changes itself (D149)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const pmRole = await h.roleId('pm')
		const changeSet = await h.service.open(h.projectId, { title: 'Rule 和情境一起改' }, pm)
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', pm)
		await h.editScenario(changeSet.id, S0, '示範收藏 100 個', pm)
		await h.service.markReady(h.projectId, changeSet.id, pm)
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)).resources).toEqual([expect.objectContaining({ id: S0, changed: true, status: 'unlisted' })])
		expect(await h.approveAndMerge(changeSet.id, pm, pmRole)).toMatchObject({ changeSet: { state: 'merged' } })
	})

	it('binds a confirmation to the upstream causes at that time: a newly changed upstream affecting a confirmed resource opens a new thread, an unrelated change does not (D302)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const pmRole = await h.roleId('pm')
		const changeSet = await h.service.open(h.projectId, { title: '分享的規則' }, pm)
		await h.editRule(changeSet.id, A, '只能分享給專案成員', pm)
		const first = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: 'A 改了' }, pm)
		expect(first.thread.impact?.affected.map(node => node.id)).toEqual([SAB])
		// 確認綁定 SAB × 確認當時的上游 A。
		const confirmed = await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		expect(confirmed.thread.impact?.confirmation?.causes).toEqual([{ node: SAB, upstream: [A] }])
		// 改了不影響 SAB 的 C：SAB 的確認照樣有效，不開新的一串；新受影響的 SC 要補確認。
		await h.editRule(changeSet.id, C, '分享的人和管理者可以撤回', pm)
		// 寫入之後的快速判斷：C 和任何一串都沒有關係，不重新計算整個 Impact。
		expect(h.reconciles.at(-1)).toBe('skipped')
		expect((await h.reviews.list(h.projectId, pm, { changeSetId: changeSet.id })).threads.map(thread => thread.id)).toEqual([first.thread.id])
		const unrelated = await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)
		expect(unrelated.resources.map(item => [item.id, item.status])).toEqual([[SAB, 'confirmed'], [SC, 'unlisted']])
		// 改了原本不在確認原因裡、但會影響 SAB 的 B：為 SAB 自動開新的一串，只列 B 造成的影響，內容和通知照 D152。
		await h.editRule(changeSet.id, B, '分享連結三天後失效', pm)
		// B 被引用它的 SAB 列在某一串裡：快速判斷不能跳過（D302）。
		expect(h.reconciles.at(-1)).toBe('full')
		const threads = (await h.reviews.list(h.projectId, pm, { changeSetId: changeSet.id })).threads
		expect(threads.map(thread => thread.state)).toEqual(['resolved', 'open'])
		const reopened = threads[1]!
		expect(reopened.impact).toMatchObject({
			category: 'semantic',
			affected: [{ id: SAB, via: [{ changed: B, relation: 'demonstrates', direction: 'referrer' }] }],
			upstream: [{ id: B, kind: 'rule', category: 'semantic' }],
			reopened: { previous: [{ thread: first.thread.id }], modified: [{ id: B, kind: 'rule', status: 'modified' }] },
		})
		const detail = await h.reviews.get(h.projectId, reopened.id, pm)
		expect(detail.messages[0]!.body).toContain(B)
		expect(detail.messages[0]!.body).toContain(first.thread.id)
		expect(detail.messages[0]!.mentions).toEqual([expect.objectContaining({ roleId: pmRole }), expect.objectContaining({ accountId: reviewer.accountId })])
		// 舊確認對 SAB × A 照樣有效（沒有被取代）；SAB × B 等新的一串確認（D302：確認以「節點 × 上游」為單位）。
		expect((await h.reviews.get(h.projectId, first.thread.id, pm)).thread.impact?.superseded).toEqual([])
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)).resources.find(item => item.id === SAB)?.causes).toEqual([{ upstream: A, status: 'confirmed', thread: first.thread.id }, { upstream: B, status: 'pending', thread: reopened.id }])
		// merge 前，舊確認不涵蓋 B 這個新原因：新的一串和 SC 都擋。
		await h.service.markReady(h.projectId, changeSet.id, pm)
		const blocked = await refusal(h.approveAndMerge(changeSet.id, reviewer, pmRole))
		expect(blocked.diagnostics?.map(item => [item.code, item.path])).toEqual([['merge.impact_confirmations', `/reviewThreads/${reopened.id}`], ['merge.impact_confirmations', `/impact/${SC}`]])
		await h.reviews.resolve(h.projectId, reopened.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		const more = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: 'C 改了' }, pm)
		expect(more.thread.impact?.affected.map(node => node.id)).toEqual([SC])
		await h.reviews.resolve(h.projectId, more.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		expect(await h.approveAndMerge(changeSet.id, reviewer, pmRole)).toMatchObject({ changeSet: { state: 'merged' } })
	})

	it('refuses the confirmation by the person who wrote the upstream when approvers must not be authors, and lets someone else confirm (D23, D178)', async () => {
		const h = await harness({ settings: { approvals: { ...(currentManifest().approvals as Record<string, unknown>), allowSelfApproval: false } } })
		const writer = await h.member('pm')
		const other = await h.member('pm')
		const changeSet = await h.service.open(h.projectId, { title: '收藏上限' }, writer)
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', writer)
		const opened = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '上限改了' }, writer)
		const writeSequence = await h.writeSequenceOf(changeSet.id)
		// 寫了上游（semantic）的人有 semantic.finalize，照樣不能確認。
		expect(await refusal(h.reviews.resolve(h.projectId, opened.thread.id, { writeSequence }, writer))).toMatchObject({ code: 'review.impact_self_confirm' })
		expect((await h.reviews.get(h.projectId, opened.thread.id, writer)).thread.state).toBe('open')
		expect((await h.reviews.resolve(h.projectId, opened.thread.id, { writeSequence }, other)).thread).toMatchObject({ state: 'resolved', closedBy: other.accountId })
	})

	it('reads confirmations archived on the archive branch at merge time and when the upstream changes again (27 §3.1, §4 item 8, D152)', async () => {
		const h = await harness({ archive: true })
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const pmRole = await h.roleId('pm')
		const changeSet = await h.service.open(h.projectId, { title: '收藏上限' }, pm)
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', pm)
		const first = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '上限改了' }, pm)
		await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		// 歸檔落地之後，留言串從資料庫刪掉，從歸檔分支讀。
		expect((await h.archiver!.runProject(h.projectId, { immediate: true })).archivedThreads).toEqual([first.thread.id])
		expect((await h.reviews.get(h.projectId, first.thread.id, pm)).thread).toMatchObject({ archive: { state: 'archived' }, impact: { confirmation: { unaffected: [S0] } } })
		expect(await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).toEqual([])
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)).resources).toEqual([expect.objectContaining({ id: S0, status: 'confirmed', thread: first.thread.id })])
		// 確認過的上游又被修改：照歸檔的確認自動開新的一串（D152）。
		await h.editRule(changeSet.id, R0, '收藏最多 200 個', pm)
		const threads = (await h.reviews.list(h.projectId, pm, { changeSetId: changeSet.id })).threads
		expect(threads.map(thread => [thread.id === first.thread.id ? 'first' : 'new', thread.state, thread.archive.state])).toEqual([['first', 'resolved', 'archived'], ['new', 'open', 'pending']])
		expect((await h.reviews.get(h.projectId, first.thread.id, pm)).thread.impact?.superseded).toEqual([{ id: S0, upstream: R0, by: threads[1]!.id }])
		await h.reviews.resolve(h.projectId, threads[1]!.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		await h.service.markReady(h.projectId, changeSet.id, pm)
		expect(await h.approveAndMerge(changeSet.id, reviewer, pmRole)).toMatchObject({ changeSet: { state: 'merged' } })
	}, HEAVY_TEST_MS)

	it('looks only at the re-authored resources of a merge change set (22 §3, 23 §5.1)', async () => {
		const h = await harness({ gitFlow: true })
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const pmRole = await h.roleId('pm')
		// release 上走完一個變更集：C 改了，SC 在那時就確認過。
		const onRelease = await h.service.open(h.projectId, { title: '撤回的規則', targetBranch: RELEASE }, pm)
		await h.editRule(onRelease.id, C, '分享的人和管理者可以撤回', pm)
		await h.service.markReady(h.projectId, onRelease.id, pm)
		const confirmed = await h.reviews.openImpact(h.projectId, onRelease.id, { category: 'semantic', body: 'C 改了' }, pm)
		await h.reviews.resolve(h.projectId, confirmed.thread.id, { writeSequence: await h.writeSequenceOf(onRelease.id) }, reviewer)
		expect(await h.approveAndMerge(onRelease.id, reviewer, pmRole)).toMatchObject({ changeSet: { state: 'merged' } })
		// 有人繞過服務直接改了 release 上的 R0（外部 commit）：合併變更集要核准它，也要確認它的影響。
		await h.pushRuleTo(RELEASE, R0, '收藏最多 80 個')
		const opened = await h.branches!.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(opened).toMatchObject({ kind: 'change_set', changeSet: { kind: 'merge-change-set' } })
		const mergeChangeSet = (opened as Extract<typeof opened, { kind: 'change_set' }>).changeSet
		// 只看重新撰寫的資源（外部 commit 改到的 R0 → S0）；release 上已經核准過的 C 不算，SC 不列。
		expect((await h.reviews.impactConfirmations(h.projectId, mergeChangeSet.id, pm)).resources.map(item => [item.id, item.status])).toEqual([[S0, 'unlisted']])
		const blocked = await refusal(h.approveAndMerge(mergeChangeSet.id, reviewer, pmRole))
		expect(blocked.diagnostics?.filter(item => item.code.startsWith('merge.impact')).map(item => item.path)).toEqual([`/impact/${S0}`])
		const thread = await h.reviews.openImpact(h.projectId, mergeChangeSet.id, { category: 'semantic', body: '外部改了上限' }, pm)
		expect(thread.thread.impact?.affected.map(node => node.id)).toEqual([S0])
		await h.reviews.resolve(h.projectId, thread.thread.id, { writeSequence: await h.writeSequenceOf(mergeChangeSet.id) }, reviewer)
		expect(await h.approveAndMerge(mergeChangeSet.id, reviewer, pmRole)).toMatchObject({ changeSet: { state: 'merged' } })
	}, HEAVY_TEST_MS)

	it('keeps a confirmation after an order-only, move-only or derivedFrom-only change of its upstream (D275, D254, D271; F-01 acceptance 4)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const changeSet = await h.service.open(h.projectId, { title: '收藏和分享' }, pm)
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', pm)
		// 改 FEATURE2 自己的欄位：demonstrates 它的 SFE 受影響（D247）。
		const feature2 = { title: '分享收藏', summary: '把收藏分享給成員' }
		const before = await h.semantic.node(h.projectId, changeSet.id, FEATURE2, pm)
		await h.semantic.write(h.projectId, changeSet.id, { operations: [{ op: 'update', id: FEATURE2, data: feature2 }], expectedRevisions: { [FEATURE2]: before.resource.revision } }, pm)
		const first = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: 'R0 和分享的摘要改了' }, pm)
		expect(first.thread.impact?.affected.map(node => node.id).sort()).toEqual([S0, SFE].sort())
		await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		// 把 R0 搬到另一個 Feature（只改 `parent`，D321），再搬回來排到 R1 後面（只改 `rank`，D254）：內容不變，確認不重開（D152）。
		const revisionOf = async (id: string) => (await h.semantic.node(h.projectId, changeSet.id, id, pm)).resource.revision
		await h.semantic.write(h.projectId, changeSet.id, { operations: [{ op: 'move', id: R0, parent: FEATURE2 }], expectedRevisions: { [R0]: await revisionOf(R0) } }, pm)
		expect((await h.semantic.node(h.projectId, changeSet.id, FEATURE2, pm)).rules!.map(rule => rule.id)).toEqual([A, B, C, D, R0])
		expect((await h.reviews.list(h.projectId, pm, { changeSetId: changeSet.id })).threads.map(thread => thread.id)).toEqual([first.thread.id])
		await h.semantic.write(h.projectId, changeSet.id, { operations: [{ op: 'move', id: R0, parent: FEATURE, place: { after: R1 } }], expectedRevisions: { [R0]: await revisionOf(R0) } }, pm)
		expect((await h.semantic.node(h.projectId, changeSet.id, FEATURE, pm)).rules!.map(rule => rule.id)).toEqual([R1, R0])
		// 只改 FEATURE2 的 `derivedFrom`（D271）。
		const current = await h.semantic.node(h.projectId, changeSet.id, FEATURE2, pm)
		await h.semantic.write(h.projectId, changeSet.id, { operations: [{ op: 'update', id: FEATURE2, data: { ...feature2, derivedFrom: [TOPIC] } }], expectedRevisions: { [FEATURE2]: current.resource.revision } }, pm)
		expect((await h.reviews.list(h.projectId, pm, { changeSetId: changeSet.id })).threads.map(thread => thread.id)).toEqual([first.thread.id])
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)).resources.map(item => [item.id, item.status]).sort()).toEqual([[S0, 'confirmed'], [SFE, 'confirmed']].sort())
		expect(await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).toEqual([])
	})

	// F-01 驗收 (4)：只改 `rank`、搬到另一個 Feature 的變更集沒有受影響的一方要確認，但它仍然是 `semantic` 分類的修改，要核准才能
	// merge（D149、D254、D321，21 §5 的推得）。
	it('lists nothing to confirm for a change set that only reorders and moves Rules, and still needs its approval to merge (F-01 acceptance 4; D149, D254, D321)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const pmRole = await h.roleId('pm')
		const changeSet = await h.service.open(h.projectId, { title: '重排和搬移' }, pm)
		const revisionOf = async (id: string) => (await h.semantic.node(h.projectId, changeSet.id, id, pm)).resource.revision
		await h.semantic.write(h.projectId, changeSet.id, { operations: [{ op: 'move', id: R1, place: { first: true } }, { op: 'move', id: C, parent: FEATURE }], expectedRevisions: { [R1]: await revisionOf(R1), [C]: await revisionOf(C) } }, pm)
		expect((await h.semantic.node(h.projectId, changeSet.id, FEATURE, pm)).rules!.map(rule => rule.id)).toEqual([R1, R0, C])
		await h.service.markReady(h.projectId, changeSet.id, pm)
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)).resources).toEqual([])
		expect(await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).toEqual([])
		expect(await h.approvals.status(h.projectId, changeSet.id, pm)).toMatchObject({ changedCategories: ['semantic'], satisfied: false })
		const blocked = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))
		expect(blocked).toMatchObject({ code: 'merge.restrictions' })
		expect(blocked.diagnostics?.some(item => item.code.startsWith('merge.impact'))).toBe(false)
		expect(await h.approveAndMerge(changeSet.id, reviewer, pmRole)).toMatchObject({ changeSet: { state: 'merged' } })
	})

	it('fails closed when the confirmation commit cannot be read, or a resolved thread holds no confirmation (27 §3.1 derived; review rulings 5)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const changeSet = await h.service.open(h.projectId, { title: '收藏上限' }, pm)
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', pm)
		const first = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '上限改了' }, pm)
		await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		expect(await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).toEqual([])
		// 確認時的 commit 讀不到：分不出上游有沒有又被修改，當成不再涵蓋。
		await h.tamper(first.thread.id, impact => ({ ...impact, confirmation: { ...(impact.confirmation as Record<string, unknown>), head: 'a'.repeat(40) } }))
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)).resources[0]).toMatchObject({ id: S0, status: 'stale', causes: [{ upstream: R0, status: 'stale', reason: 'unreadable' }] })
		expect((await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).map(item => item.path)).toEqual([`/impact/${S0}`])
		// resolve 了卻沒有確認紀錄（例如被改過的歸檔檔案）：不算確認。
		await h.tamper(first.thread.id, impact => Object.fromEntries(Object.entries(impact).filter(([key]) => key !== 'confirmation')))
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)).resources[0]).toMatchObject({ id: S0, status: 'stale', causes: [{ upstream: R0, status: 'stale', reason: 'unconfirmed' }] })
		expect((await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).map(item => item.path)).toEqual([`/impact/${S0}`])
	})

	it('covers only the causes listed in the thread: a cross-category upstream that appears later gets its own thread, which its author may not confirm (D23, D151, D302)', async () => {
		const h = await harness({ settings: { approvals: { ...(currentManifest().approvals as Record<string, unknown>), allowSelfApproval: false } } })
		const alice = await h.member('pm')
		const bob = await h.memberWith(['semantic.finalize', 'fixture.write'])
		const changeSet = await h.service.open(h.projectId, { title: '分享的顯示' }, alice)
		await h.editRule(changeSet.id, D, '分享的收藏照範例資料排序', alice)
		const first = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: 'D 改了' }, alice)
		expect(first.thread.impact?.affected.map(node => [node.id, node.via.map(via => via.changed)])).toEqual([[SF, [D]]])
		// Bob 改了 SF 引用的範例資料（fixture 分類）：FX 沒有列在任何清單上，系統為 SF 另外開一串（D302），開的人是 Bob。
		const fixture = await h.fixtures.get(h.projectId, changeSet.id, FX, bob)
		await h.fixtures.update(h.projectId, changeSet.id, FX, { expectedRevision: fixture.fixture.revision, value: [1, 2, 3, 4] }, bob)
		const threads = (await h.reviews.list(h.projectId, alice, { changeSetId: changeSet.id })).threads
		expect(threads.map(thread => [thread.state, thread.impact?.affected.map(node => [node.id, node.via.map(via => via.changed)])])).toEqual([['open', [[SF, [D]]]], ['open', [[SF, [FX]]]]])
		const forFixture = threads[1]!
		// 第一串只涵蓋清單上的 D：Bob 不是 semantic 的作者，可以確認，記下的原因只有 D，不吸收之後才出現的 FX。
		const confirmed = await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, bob)
		expect(confirmed.thread.impact?.confirmation?.causes).toEqual([{ node: SF, upstream: [D] }])
		// 第二串涵蓋 FX：Bob 寫了 fixture，不能確認（D23）。
		expect(await refusal(h.reviews.resolve(h.projectId, forFixture.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, bob))).toMatchObject({ code: 'review.impact_self_confirm' })
		expect((await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).map(item => item.path)).toEqual([`/reviewThreads/${forFixture.id}`])
		await h.reviews.resolve(h.projectId, forFixture.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, await h.member('pm'))
		expect(await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).toEqual([])
	})

	it('opens nothing when a confirmed upstream is reverted, so there is no empty thread its reverter could confirm (D23, D302)', async () => {
		const h = await harness({ settings: { approvals: { ...(currentManifest().approvals as Record<string, unknown>), allowSelfApproval: false } } })
		const alice = await h.member('pm')
		const bob = await h.member('pm')
		const carol = await h.member('pm')
		const changeSet = await h.service.open(h.projectId, { title: '分享的規則' }, alice)
		await h.editRule(changeSet.id, A, '只能分享給專案成員', alice)
		await h.editRule(changeSet.id, B, '分享連結三天後失效', alice)
		const first = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: 'A、B 改了' }, alice)
		await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, carol)
		// Bob 把 A 改回目標分支的內容：A 不再影響 SAB，沒有東西要確認，也不開空的一串。
		await h.editRule(changeSet.id, A, '只能分享給成員', bob)
		expect((await h.reviews.list(h.projectId, alice, { changeSetId: changeSet.id })).threads.map(thread => thread.id)).toEqual([first.thread.id])
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, alice)).resources).toEqual([expect.objectContaining({ id: SAB, status: 'confirmed', causes: [{ upstream: B, status: 'confirmed', thread: first.thread.id }] })])
		expect(await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).toEqual([])
	})

	it('drops a confirmation at merge once its confirmer writes in a covered category, whatever the order, and lets someone else confirm again (D23, D303)', async () => {
		const h = await harness({ settings: { approvals: { ...(currentManifest().approvals as Record<string, unknown>), allowSelfApproval: false } } })
		const alice = await h.member('pm')
		const bob = await h.member('pm')
		const carol = await h.member('pm')
		const changeSet = await h.service.open(h.projectId, { title: '收藏' }, alice)
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', alice)
		await h.editRule(changeSet.id, R1, '收藏的順序可以拖曳調整', alice)
		const first = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: 'R0、R1 改了' }, alice)
		await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, bob)
		expect(await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).toEqual([])
		// 確認之後 Bob 寫了 semantic（調整 S0）：他成了涵蓋的上游所屬分類的作者，他的確認在 merge 前不算；S0 被這個變更集改到，不用確認。
		await h.editScenario(changeSet.id, S0, '示範收藏 100 個', bob)
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, alice)).resources.find(item => item.id === S1)).toMatchObject({ status: 'stale', causes: [{ upstream: R1, status: 'stale', reason: 'author', thread: first.thread.id }] })
		expect((await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).map(item => item.path)).toEqual([`/impact/${S1}`])
		// 由別人重新確認：手動開的一串列出不再被涵蓋的 S0 × R0、S1 × R1（S0 已經調整過，確認時記為已調整）。
		const again = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '請別人重新確認' }, alice)
		expect(again.thread.impact?.affected.map(node => [node.id, node.via.map(via => via.changed)])).toEqual([[S0, [R0]], [S1, [R1]]])
		await h.reviews.resolve(h.projectId, again.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, carol)
		expect(await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).toEqual([])
	})

	it('opens a thread for another confirmed cause changed while the auto-opened thread is still open (D152, D302; review ruling 2)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const changeSet = await h.service.open(h.projectId, { title: '分享的規則' }, pm)
		await h.editRule(changeSet.id, A, 'A1', pm)
		await h.editRule(changeSet.id, B, 'B1', pm)
		const first = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: 'A、B 改了' }, pm)
		await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		await h.editRule(changeSet.id, A, 'A2', pm)
		// 為 A 開的那一串還開著時又改了 B：B 不在那一串的清單上，照樣為它開新的一串（不被「最新的一串還開著」蓋掉）。
		await h.editRule(changeSet.id, B, 'B2', pm)
		const threads = (await h.reviews.list(h.projectId, pm, { changeSetId: changeSet.id })).threads
		expect(threads.map(thread => [thread.state, thread.impact?.affected.map(node => [node.id, node.via.map(via => via.changed)]), thread.impact?.reopened?.previous.map(item => item.thread), thread.impact?.reopened?.modified.map(item => item.id)])).toEqual([
			['resolved', [[SAB, [A, B]]], undefined, undefined],
			['open', [[SAB, [A]]], [first.thread.id], [A]],
			['open', [[SAB, [B]]], [first.thread.id], [B]],
		])
		// 只確認為 A 開的一串時，B 照樣擋。
		await h.reviews.resolve(h.projectId, threads[1]!.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		expect((await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).map(item => item.path)).toEqual([`/reviewThreads/${threads[2]!.id}`])
	})

	it('always mentions every role holding the finalize key, beyond the 50 a person may add (27 §5 derived; review ruling 6)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const pmRole = await h.roleId('pm')
		const extra: string[] = []
		for (let index = 0; index < 51; index++) extra.push((await projects.createRole(h.projectId, { name: `定案 ${index}`, permissions: ['semantic.finalize'] }, CLI)).id)
		const changeSet = await h.service.open(h.projectId, { title: '收藏上限' }, pm)
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', pm)
		const opened = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '上限改了', mentions: [{ accountId: pm.accountId }] }, pm)
		expect(opened.message.mentions.flatMap(mention => 'roleId' in mention ? [mention.roleId] : []).sort()).toEqual([pmRole, ...extra].sort())
		expect(opened.message.mentions.some(mention => 'accountId' in mention && mention.accountId === pm.accountId)).toBe(true)
		// 使用者自己加的 mention 照樣最多 50 個。
		const tooMany = Array.from({ length: 51 }, () => ({ roleId: extra[0]! })).map((item, index) => ({ roleId: extra[index]! }))
		expect(await refusal(h.reviews.reply(h.projectId, opened.thread.id, { body: '太多', mentions: tooMany }, pm))).toMatchObject({ code: 'review.invalid_input' })
	})

	it('drops confirmations when the change set is retargeted, like approvals (D182 derived; review ruling 7)', async () => {
		const h = await harness({ gitFlow: true })
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const changeSet = await h.service.open(h.projectId, { title: '收藏上限' }, pm)
		expect(changeSet.targetBranch).toBe('develop')
		await h.editRule(changeSet.id, R0, '收藏最多 100 個', pm)
		const first = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '上限改了' }, pm)
		const confirmed = await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		expect(confirmed.thread.impact?.confirmation?.targetGeneration).toBe(0)
		expect(await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).toEqual([])
		await h.service.retarget(h.projectId, changeSet.id, { targetBranch: RELEASE }, pm)
		expect((await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)).resources).toEqual([expect.objectContaining({ id: S0, status: 'stale', causes: [{ upstream: R0, status: 'stale', reason: 'retargeted', thread: first.thread.id }] })])
		expect((await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).map(item => item.path)).toEqual([`/impact/${S0}`])
		const again = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '改了目標，重新確認' }, pm)
		expect(again.thread.impact?.affected.map(node => node.id)).toEqual([S0])
		await h.reviews.resolve(h.projectId, again.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		expect(await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).toEqual([])
	}, HEAVY_TEST_MS)

	it('splits a long list into threads that each fit the archive commit limit, opening all of them at once (D74, D99; review ruling 3)', async () => {
		const h = await harness({ extraScenarios: 250, settings: { review: { archive: { maxCommitBytes: REVIEW_ARCHIVE_SETTING_LIMITS.maxCommitBytes.min } } } })
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const changeSet = await h.service.open(h.projectId, { title: '順序' }, pm)
		await h.editRule(changeSet.id, R1, '收藏的順序可以拖曳調整', pm)
		const affected = (await h.reviews.impactConfirmations(h.projectId, changeSet.id, pm)).resources.map(item => item.id)
		expect(affected).toHaveLength(251)
		const opened = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: '順序的 Rule 改了' }, pm)
		expect(opened.threads.length).toBeGreaterThan(1)
		expect(opened.thread.id).toBe(opened.threads[0]!.id)
		const listed = opened.threads.flatMap(thread => thread.impact!.affected.map(node => node.id))
		expect([...listed].sort()).toEqual([...affected].sort())
		for (const thread of opened.threads) expect(impactArchiveBytes(thread.impact!)).toBeLessThanOrEqual(impactThreadBudget(REVIEW_ARCHIVE_SETTING_LIMITS.maxCommitBytes.min))
		const writeSequence = await h.writeSequenceOf(changeSet.id)
		for (const thread of opened.threads) await h.reviews.resolve(h.projectId, thread.id, { writeSequence }, reviewer)
		expect(await h.reviews.impactMergeDiagnostics(h.projectId, changeSet.id)).toEqual([])
	}, HEAVY_TEST_MS)


	it('checks in full after a sync, so a cause the target brings in to a listed node gets its own thread (D302; review round 4)', async () => {
		const h = await harness()
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const changeSet = await h.service.open(h.projectId, { title: 'A 和 C' }, pm)
		await h.editRule(changeSet.id, A, '只能分享給專案成員', pm)
		await h.editRule(changeSet.id, C, '分享的人和管理者可以撤回', pm)
		const first = await h.reviews.openImpact(h.projectId, changeSet.id, { category: 'semantic', body: 'A、C 改了' }, pm)
		expect(first.thread.impact?.affected.map(node => [node.id, node.via.map(via => via.changed)])).toEqual([[SAB, [A]], [SC, [C]]])
		await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: await h.writeSequenceOf(changeSet.id) }, reviewer)
		// 目標分支上有人讓 SAB 也 demonstrates C：同步之後 C 成了 SAB 的新原因，沒有列在任何清單上。
		await h.pushScenarioTo('main', SAB, [A, B, C])
		await h.service.sync(h.projectId, changeSet.id, pm)
		const threads = (await h.reviews.list(h.projectId, pm, { changeSetId: changeSet.id })).threads
		expect(threads.map(thread => [thread.state, thread.impact?.affected.map(node => [node.id, node.via.map(via => via.changed)])])).toEqual([
			['resolved', [[SAB, [A]], [SC, [C]]]],
			['open', [[SAB, [C]]]],
		])
		expect(threads[1]!.impact?.reopened?.previous.map(item => item.thread)).toEqual([first.thread.id])
	})

	it('does not take the write fast path in a merge change set, where re-authoring a file makes its unreviewed nodes new upstream (22 §3; review round 4)', async () => {
		const h = await harness({ gitFlow: true })
		const pm = await h.member('pm')
		const reviewer = await h.member('pm')
		const pmRole = await h.roleId('pm')
		// release 上走完一個改 D 的變更集（SF 在那時就確認過）。
		const onRelease = await h.service.open(h.projectId, { title: 'D', targetBranch: RELEASE }, pm)
		await h.editRule(onRelease.id, D, '分享的收藏照範例資料排序', pm)
		await h.service.markReady(h.projectId, onRelease.id, pm)
		const confirmed = await h.reviews.openImpact(h.projectId, onRelease.id, { category: 'semantic', body: 'D 改了' }, pm)
		await h.reviews.resolve(h.projectId, confirmed.thread.id, { writeSequence: await h.writeSequenceOf(onRelease.id) }, reviewer)
		expect(await h.approveAndMerge(onRelease.id, reviewer, pmRole)).toMatchObject({ changeSet: { state: 'merged' } })
		// 外部 commit 改了 release 上的範例資料：合併變更集只看它（FX → SF），release 上已經核准的 D 不算。
		await h.pushFixtureTo(RELEASE, [9, 9, 9])
		const opened = await h.branches!.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		const mergeChangeSet = (opened as Extract<typeof opened, { kind: 'change_set' }>).changeSet
		const first = await h.reviews.openImpact(h.projectId, mergeChangeSet.id, { category: 'semantic', body: '外部改了範例資料' }, pm)
		expect(first.thread.impact?.affected.map(node => [node.id, node.via.map(via => via.changed)])).toEqual([[SF, [FX]]])
		await h.reviews.resolve(h.projectId, first.thread.id, { writeSequence: await h.writeSequenceOf(mergeChangeSet.id) }, reviewer)
		// 在合併變更集裡重新撰寫 D 的檔案（只加 notes）：D 和目標分支不同（release 上改過），重新撰寫之後成了上游，SF × D 沒有列在
		// 任何清單上（22 §3）。
		await h.editRule(mergeChangeSet.id, D, '分享的收藏照範例資料排序', pm, { notes: '補充說明' })
		expect(h.reconciles.at(-1)).toBe('full')
		const threads = (await h.reviews.list(h.projectId, pm, { changeSetId: mergeChangeSet.id })).threads
		expect(threads.map(thread => [thread.state, thread.impact?.affected.map(node => [node.id, node.via.map(via => via.changed)])])).toEqual([
			['resolved', [[SF, [FX]]]],
			['open', [[SF, [D]]]],
		])
	}, HEAVY_TEST_MS)

})
