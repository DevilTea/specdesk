import { randomBytes } from 'node:crypto'
import { mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { resourceJsonBytes } from '../src/persistence/file-native'
import { AccountService } from '../src/platform/accounts/service'
import { ApprovalError, ApprovalStore } from '../src/platform/change-sets/approvals'
import { BranchMergeError, BranchMergeStore, deleteProjectBranchMergeRows } from '../src/platform/change-sets/branch-merges'
import { MergeError } from '../src/platform/change-sets/merge'
import { ChangeSetError, ChangeSetStore, deleteProjectChangeSetRows } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { TokenService } from '../src/platform/projects/tokens'
import { deleteProjectRepositoryRows, ProjectRepositoryStore } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { deleteProjectLastValidSettingsRows, LastValidSettingsStore } from '../src/platform/workspace/last-valid-settings'
import { WorkspaceSettingsError } from '../src/platform/workspace/settings'
import { createApprovalService, workspaceApprovalRules } from '../src/server/projects/approvals'
import { createBranchMergeService, type BranchMergeServiceOptions } from '../src/server/projects/branch-merges'
import { createChangeSetService, type ChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { createMergeService, type MergeService, type MergeServiceOptions } from '../src/server/projects/merge'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from '../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { currentManifest, writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（D225、23 §2「最後一份有效設定」，GitHub issue #42）：
// - 服務記下每個分支最後一次讀到的有效 Workspace 設定；分支上的設定讀不到或不合法時，核准規則、合併前的限制、長期分支和
//   merge 方向改用這一份，所以修正設定的變更集照常核准後可以 merge；直接 push 壞掉的設定不能拿來放寬規則。
// - 從來沒有讀到有效設定的分支維持擋下；個人 token 政策仍照禁止處理。
// - D166 不變：核准規則和方向讀目標分支，長期分支清單和個人 token 政策讀專案預設分支。
// - 「最後」是最新讀到的有效設定，不是最嚴格的那一份；變更集的內容不記。
// 遠端都是本機的 bare repo，「直接 push」用遠端的工作目錄模擬。SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
type Account = Extract<ProjectActor, { kind: 'account' }>
const GIT_HEAVY_MS = 60_000
const YEAR_MS = 300 * 24 * 60 * 60 * 1000

/** config 要 n 位有核准權限的人（D124）；允許核准自己的變更（D23）。 */
function approvalsNeeding(count: number) {
	return { allowSelfApproval: true, distinctApprovers: false, rules: { config: [{ kind: 'permission', count }] } }
}

describe.each(TEST_DATABASE_KINDS)('last valid Workspace settings on %s', (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
	let branchStore: BranchMergeStore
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
		branchStore = new BranchMergeStore({ db: database.db })
		lastValidStore = new LastValidSettingsStore({ db: database.db })
		base = await makeDirectoryOutsideGit('specdesk-last-valid-')
	})

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
	})

	afterAll(async () => {
		await target.dispose()
		await rm(base, { recursive: true, force: true })
	})

	async function account(): Promise<Account> {
		const created = await accounts.createAccount({ username: `u-${randomBytes(4).toString('hex')}` }, { kind: 'system' })
		return { kind: 'account', accountId: created.account.id }
	}

	async function refusal(promise: Promise<unknown>): Promise<ApprovalError | MergeError | ChangeSetError | BranchMergeError | WorkspaceSettingsError> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof ApprovalError || error instanceof MergeError || error instanceof ChangeSetError || error instanceof BranchMergeError || error instanceof WorkspaceSettingsError) return error
			throw error
		}
		throw new Error('expected a refusal')
	}

	function quietly<T>(work: () => Promise<T>): Promise<T> {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		const info = vi.spyOn(console, 'info').mockImplementation(() => {})
		return work().finally(() => {
			warn.mockRestore()
			info.mockRestore()
		})
	}

	/**
	 * 走完 G0 的專案，加上和伺服器 runtime 一樣接起來的變更集、Workspace 設定（含最後一份有效設定）、核准（讀目標分支上的真正
	 * 規則）、merge、定期 fetch 和刪除專案。`manifest` 是遠端一開始的 `workspace.json`。
	 */
	/** `manifest` 是 null 時遠端沒有 Workspace（未初始化的專案）。 */
	async function harness(manifest: unknown, harnessOptions: Readonly<{ merge?: Partial<MergeServiceOptions>; branchMerges?: Partial<BranchMergeServiceOptions> }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: async (workTree) => {
			if (manifest === null) return writeFile(join(workTree, 'README.md'), '# spec\n')
			await writeCurrentWorkspace(join(workTree, '.specdesk'))
			await writeFile(join(workTree, '.specdesk', 'workspace.json'), resourceJsonBytes(manifest))
		} })
		cleanups.push(remote.dispose)
		const g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote })
		const writeGate = createProjectWriteGate()
		const gitLock = createProjectGitLock()
		const holder: { service?: ChangeSetService; merges?: MergeService; settings?: WorkspaceSettingsService; branches?: ReturnType<typeof createBranchMergeService> } = {}
		tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }), workspacePersonalTokenPolicy: (id, policyOptions) => holder.settings!.personalTokenPolicy(id, policyOptions), workspacePersonalTokenPolicyDetail: (id, policyOptions) => holder.settings!.personalTokenPolicyDetail(id, policyOptions) })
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
				await holder.branches!.afterFetch(id)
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
			backupDelayMs: 60_000,
			backupSigner: () => keyring.changeSetBackups,
			fetchNow: id => fetcher.fetchNow(id),
			defaultTargetBranch: id => settings.defaultTargetBranch(id),
			longLivedBranches: id => settings.longLivedBranches(id),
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
			...harnessOptions.merge,
		})
		holder.merges = merges
		const branches = createBranchMergeService({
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
			...harnessOptions.branchMerges,
		})
		holder.branches = branches
		const lifecycle = createProjectLifecycle({
			projects: async () => projects,
			registry,
			dataDirectory: home,
			writeGate,
			hooks: {
				deleteTables: [deleteProjectChangeSetRows, deleteProjectBranchMergeRows, deleteProjectLastValidSettingsRows, deleteProjectRepositoryRows],
				stopMerges: async id => merges.stopMerges(id),
				resumeMerges: async id => merges.resumeMerges(id),
				drainMergeQueue: id => merges.drainMergeQueue(id),
				stopFetch: id => fetcher.stopFetch(id),
				resumeFetch: async id => fetcher.resumeFetch(id),
			},
		})
		cleanups.push(async () => {
			await fetcher.close()
			await service.close()
			await registry.close()
		})
		const roleOf = async (template: string) => (await projects.listRoles(g0.projectId, CLI)).find(role => role.template === template)!.id
		const settingsRole = await roleOf('project-settings')
		// 分支合併要 `branch.merge`（「Release 負責人」範本）。
		await projects.setMemberRoles(g0.projectId, admin.accountId, [await roleOf('project-admin'), settingsRole, await roleOf('release')], CLI)
		await quietly(() => fetcher.fetchNow(g0.projectId))
		return { ...g0, home, admin, gitLock, settings, service, approvals, merges, branches, fetcher, lifecycle, settingsRole }
	}
	type Harness = Awaited<ReturnType<typeof harness>>

	/** 直接 push 到遠端的分支（繞過服務；分支還不存在時從 main 開出來），再 fetch。回傳新的 commit。 */
	async function pushDirectly(h: Harness, mutate: (workTree: string) => Promise<void>, branch = 'main'): Promise<string> {
		const workTree = h.remote.workTree
		git(workTree, 'fetch', '-q', '--prune', 'origin')
		const from = git(workTree, 'branch', '-r', '--list', `origin/${branch}`).trim() === '' ? 'origin/main' : `origin/${branch}`
		git(workTree, 'checkout', '-q', '-B', branch, from)
		await mutate(workTree)
		git(workTree, 'add', '-A')
		git(workTree, 'commit', '-q', '--allow-empty', '-m', 'direct push')
		git(workTree, 'push', '-q', 'origin', branch)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		return git(workTree, 'rev-parse', 'HEAD').trim()
	}

	const writeManifest = (manifest: unknown) => async (workTree: string) => writeFile(join(workTree, '.specdesk', 'workspace.json'), resourceJsonBytes(manifest))

	async function member(projectId: string, roleIds: readonly string[]): Promise<Account> {
		const actor = await account()
		await projects.addMember(projectId, { accountId: actor.accountId, roleIds }, CLI)
		return actor
	}

	function remoteHead(remote: BareRepository, branch = 'main'): string {
		return git(remote.path, 'rev-parse', `refs/heads/${branch}`).trim()
	}

	it('lets a change set that fixes broken settings pushed to the target be approved under the last valid rules and merge (acceptance, D225)', async () => {
		const strict = currentManifest({ approvals: approvalsNeeding(2) })
		const h = await harness(strict)
		const validCommit = remoteHead(h.remote)
		// fetch 之後讀到專案預設分支上的有效設定，記下來。
		expect(await lastValidStore.get(h.projectId, 'main')).toMatchObject({ commit: validCommit })
		// 有人直接 push 壞掉的設定：內容宣稱 config 不需要核准，但多了一個不認得的欄位，整份不合法。
		const broken = await pushDirectly(h, writeManifest({ ...currentManifest({ approvals: approvalsNeeding(0) }), unexpected: true }))
		const rules = await h.settings.rulesAt(h.projectId, 'main')
		expect(rules).toMatchObject({ state: 'valid', commit: validCommit, settings: { approvals: approvalsNeeding(2) }, fallback: { current: { state: 'invalid', commit: broken } } })
		// 設定的檢視標出規則來自哪一份（commit 和時間）。
		const view = await h.settings.view(h.projectId, h.admin)
		expect(view).toMatchObject({ read: { state: 'invalid', commit: broken }, lastValid: { commit: validCommit, settings: { approvals: approvalsNeeding(2) } } })
		expect(view.warnings.map(item => item.code)).toEqual(['workspace.last_valid_settings'])
		expect(Date.parse(view.lastValid!.recordedAt)).not.toBeNaN()

		// 修正設定的變更集：把設定換回合法的版本。
		const opened = await h.service.open(h.projectId, { title: '修正 Workspace 設定' }, h.admin)
		const fixed = await h.settings.configure(h.projectId, opened.id, { op: 'replace', settings: strict }, h.admin)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		const { writeSequence, targetGeneration } = fixed.changeSet
		// 一位核准不夠：照最後一份有效設定要兩位，壞掉的設定說的 0 位不算（不能放寬規則）。
		const first = await h.approvals.approve(h.projectId, opened.id, { writeSequence, targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		expect(first.evaluation).toMatchObject({ satisfied: false, rules: { source: 'workspace', lastValid: { commit: validCommit } }, categories: [{ category: 'config', required: true, conditions: [{ kind: 'permission', count: 2, filled: 1 }] }] })
		expect(first.evaluation.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining(['approval.rules_from_last_valid', 'approval.category_unsatisfied']))
		const held = await quietly(() => refusal(h.merges.merge(h.projectId, opened.id, h.admin))) as MergeError
		const codes = held.diagnostics.map(item => item.code)
		expect(codes).toContain('merge.approvals')
		expect(codes).not.toContain('merge.target_unreadable')
		expect(codes).not.toContain('merge.direction')
		expect(codes).not.toContain('approval.rules_unavailable')
		expect(remoteHead(h.remote)).toBe(broken)

		const reviewer = await member(h.projectId, [h.settingsRole])
		expect((await h.approvals.approve(h.projectId, opened.id, { writeSequence, targetGeneration, roleIds: [h.settingsRole] }, reviewer)).evaluation.satisfied).toBe(true)
		const merged = await quietly(() => h.merges.merge(h.projectId, opened.id, h.admin))
		expect(merged.changeSet.state).toBe('merged')
		expect(JSON.parse(git(h.remote.path, 'show', `${merged.commit}:.specdesk/workspace.json`))).toEqual(strict)
		// 修好之後，紀錄是 merge 的結果（預設分支的重新讀也會記下；merge 落地時就記下的保證在後面的測試）。
		await vi.waitFor(async () => expect(await lastValidStore.get(h.projectId, 'main')).toMatchObject({ commit: merged.commit }), { timeout: 10_000 })
		expect((await h.settings.view(h.projectId, h.admin)).lastValid).toBeUndefined()
	}, GIT_HEAVY_MS)

	it('takes the newest valid read, not the strictest, and never falls back to defaults or to the broken content, also when the Workspace is gone (D225)', async () => {
		const h = await harness(currentManifest({ approvals: approvalsNeeding(3) }))
		// 合法、比較寬鬆的設定直接 push 上去：不在 D225 的範圍，它就是新的最後一份有效設定。
		const lax = await pushDirectly(h, writeManifest(currentManifest({ approvals: approvalsNeeding(2) })))
		expect(await lastValidStore.get(h.projectId, 'main')).toMatchObject({ commit: lax })
		const rulesOf = workspaceApprovalRules(h.settings)
		// 壞掉的設定（宣稱 0 位）：用最新的那一份（2 位），不是最嚴格的（3 位），也不是壞掉的內容。
		const broken = await pushDirectly(h, writeManifest({ ...currentManifest({ approvals: approvalsNeeding(0) }), unexpected: true }))
		expect(await rulesOf(h.projectId, 'main')).toMatchObject({ categories: { config: [{ count: 2 }] }, lastValid: { commit: lax } })
		// 壞掉的設定讀到之後，紀錄不變。
		expect(await lastValidStore.get(h.projectId, 'main')).toMatchObject({ commit: lax })
		// Workspace 整個被刪掉：不退回「還沒有 Workspace」的預設規則（config 1 位），照樣用最後一份有效設定。
		const gone = await pushDirectly(h, async workTree => rm(join(workTree, '.specdesk'), { recursive: true, force: true }))
		expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ state: 'valid', commit: lax, fallback: { current: { state: 'absent', commit: gone, diagnostics: [{ code: 'workspace.missing' }] } } })
		// 有最後一份有效設定：檢視的指引是用變更集還原。
		expect((await h.settings.view(h.projectId, h.admin)).read).toMatchObject({ state: 'invalid', diagnostics: [{ code: 'workspace.missing', message: expect.stringContaining('through a change set') }] })
		expect(await rulesOf(h.projectId, 'main')).toMatchObject({ categories: { config: [{ count: 2 }] }, lastValid: { commit: lax } })
		expect(broken).not.toBe(gone)
	}, GIT_HEAVY_MS)

	it('keeps a branch that never had valid settings blocked (D225)', async () => {
		const h = await quietly(() => harness({ ...currentManifest(), unexpected: true }))
		expect(await lastValidStore.get(h.projectId, 'main')).toBeUndefined()
		expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ state: 'invalid' })
		expect((await h.settings.view(h.projectId, h.admin)).lastValid).toBeUndefined()
		expect(await h.settings.longLivedBranches(h.projectId)).toEqual(['main'])
		const opened = await h.service.open(h.projectId, { title: '修正 Workspace 設定' }, h.admin)
		const fixed = await h.settings.configure(h.projectId, opened.id, { op: 'replace', settings: currentManifest() }, h.admin)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		const { writeSequence, targetGeneration } = fixed.changeSet
		expect(await quietly(() => refusal(h.approvals.approve(h.projectId, opened.id, { writeSequence, targetGeneration, roleIds: [h.settingsRole] }, h.admin)))).toMatchObject({ code: 'approval.rules_unavailable' })
		const blocked = await quietly(() => refusal(h.merges.merge(h.projectId, opened.id, h.admin))) as MergeError
		expect(blocked.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining(['merge.target_unreadable', 'merge.approvals', 'approval.rules_unavailable']))
	}, GIT_HEAVY_MS)

	it('keeps the last valid long-lived branches of the default branch, while the personal token policy still denies (D225, D166, 23 §5.1)', async () => {
		const branches = { longLived: ['main', 'develop'], changeSetTargets: ['main', 'develop'], branchMerges: [], defaultTarget: 'main', archive: 'main' }
		const valid = currentManifest({ branches, personalTokenElevatedPermissions: 'allow' })
		const h = await harness(valid)
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/develop')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const validCommit = remoteHead(h.remote)
		expect(await h.settings.longLivedBranches(h.projectId)).toEqual(['main', 'develop'])
		expect(await h.settings.personalTokenPolicy(h.projectId, { wait: true })).toBe('allow')
		expect(await tokens.effectivePolicy(h.projectId, h.admin)).toMatchObject({ personalTokenElevatedPermissions: 'allow', deniedBy: null })
		const created = await tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + YEAR_MS, permissions: ['config.write', 'changeset.merge'] }, h.admin)
		// 長期分支 develop 在 fetch 之後也讀過、記下來。
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: validCommit })

		await pushDirectly(h, writeManifest({ ...valid, personalTokenElevatedPermissions: 'allow', unexpected: true }))
		// 個人 token 政策：照禁止處理（fail closed），不用最後一份有效設定。
		expect(await h.settings.personalTokenPolicy(h.projectId)).toBe('deny')
		// 有最後一份有效設定也一樣（D225）：Workbench 標成「讀不到或不合法」（23 §2），不是 Workspace 設定禁止。
		expect(await h.settings.personalTokenPolicyDetail(h.projectId, { wait: true })).toEqual({ policy: 'deny', readable: false })
		expect(await tokens.effectivePolicy(h.projectId, h.admin)).toMatchObject({ personalTokenElevatedPermissions: 'deny', deniedBy: 'workspace_unreadable' })
		const checked = await tokens.recheck(created.token.id, h.projectId)
		expect(checked.ok ? checked.identity.permissions : []).toEqual(['config.write'])
		// 長期分支清單：用預設分支最後一份有效設定，develop 照樣是長期分支，變更集照樣能以它為目標。
		expect(await h.settings.longLivedBranches(h.projectId)).toEqual(['main', 'develop'])
		const onDevelop = await h.service.open(h.projectId, { title: 'on develop', targetBranch: 'develop' }, h.admin)
		expect(onDevelop.targetBranch).toBe('develop')
		expect((await h.settings.view(h.projectId, h.admin)).lastValid).toMatchObject({ commit: validCommit, settings: { branches } })
	}, GIT_HEAVY_MS)

	it('keeps the last valid settings across a restart, in the platform database (D225)', async () => {
		const h = await harness(currentManifest({ approvals: approvalsNeeding(2) }))
		const validCommit = remoteHead(h.remote)
		const recorded = await lastValidStore.get(h.projectId, 'main')
		expect(recorded).toMatchObject({ commit: validCommit })
		await pushDirectly(h, writeManifest({ ...currentManifest(), unexpected: true }))
		// 伺服器重新啟動：新的資料庫連線、新的服務實例，記憶體裡什麼都沒有。
		const reopened = await target.open()
		const restarted = createWorkspaceSettingsService({ projects: async () => projects, repositories: async () => repositories, changeSets: () => h.service, lastValidSettings: async () => new LastValidSettingsStore({ db: reopened.db }), dataDirectory: h.home, gitLock: h.gitLock })
		expect(await restarted.rulesAt(h.projectId, 'main')).toMatchObject({ state: 'valid', commit: validCommit, settings: { approvals: approvalsNeeding(2) }, fallback: { recordedAt: recorded!.recordedAt } })
		expect(await workspaceApprovalRules(restarted)(h.projectId, 'main')).toMatchObject({ categories: { config: [{ count: 2 }] } })
	}, GIT_HEAVY_MS)

	it('records only remote branch tips, never change set heads; forgets deleted branches and deleted projects (D225, 29 §7)', async () => {
		const h = await harness(currentManifest())
		const mainTip = remoteHead(h.remote)
		const opened = await h.service.open(h.projectId, { title: '放寬規則' }, h.admin)
		const written = await h.settings.configure(h.projectId, opened.id, { op: 'update', approvals: approvalsNeeding(0) }, h.admin)
		const head = written.changeSet.headCommit
		// 變更集的內容（以 commit 讀、或當成目標分支上的某個 commit 讀）都不記。
		expect(await h.settings.readAt(h.projectId, { commit: head })).toMatchObject({ state: 'valid' })
		expect(await h.settings.rulesAt(h.projectId, 'main', { commit: head })).toMatchObject({ state: 'valid', commit: head })
		expect(await lastValidStore.get(h.projectId, 'main')).toMatchObject({ commit: mainTip })
		// 不是長期分支的分支：讀到它的最新 commit 時記下；遠端刪掉之後，下一次 fetch 刪掉紀錄。
		const feature = await pushDirectly(h, writeManifest(currentManifest({ approvals: approvalsNeeding(1) })), 'feature')
		expect(await h.settings.rulesAt(h.projectId, 'feature')).toMatchObject({ state: 'valid', commit: feature })
		expect(await lastValidStore.get(h.projectId, 'feature')).toMatchObject({ commit: feature })
		git(h.remote.path, 'update-ref', '-d', 'refs/heads/feature')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await lastValidStore.get(h.projectId, 'feature')).toBeUndefined()
		expect(await h.settings.rulesAt(h.projectId, 'feature')).toMatchObject({ state: 'missing_ref' })
		// 刪除專案時一起刪掉。
		const platformAdmin = await accounts.createAccount({ username: `pa-${randomBytes(4).toString('hex')}`, admin: true }, { kind: 'system' })
		const actor: ProjectActor = { kind: 'account', accountId: platformAdmin.account.id }
		await quietly(() => h.lifecycle.archive(h.projectId, actor))
		const name = (await projects.findProject(h.projectId))!.name
		await quietly(() => h.lifecycle.delete(h.projectId, { confirmName: name }, actor))
		expect(await database.db.selectFrom('workspace_last_valid_settings').select('branch').where('project_id', '=', h.projectId).execute()).toEqual([])
	}, GIT_HEAVY_MS)

	/** Workspace 裡、但不是 workspace.json 的修改：放一個檔案（直接 push 時就是外部 commit，D180）。 */
	const pushedNote = (name: string) => async (workTree: string) => {
		await writeFile(join(workTree, '.specdesk', 'notes.txt'), `${name}\n`)
	}

	/** 有 develop 的分支設定。 */
	const withDevelop = { longLived: ['main', 'develop'], changeSetTargets: ['main', 'develop'], branchMerges: [], defaultTarget: 'main', archive: 'main' }

	it('blocks a ready project whose default branch lost its Workspace without last valid settings, instead of taking the initialization path (23 §2, D181, D225)', async () => {
		const h = await harness(currentManifest({ approvals: approvalsNeeding(2) }))
		const before = await pushDirectly(h, async workTree => rm(join(workTree, '.specdesk'), { recursive: true, force: true }))
		// 紀錄不在（例如升級前就刪掉了）：專案仍然是正常的，不退回未初始化。
		await database.db.deleteFrom('workspace_last_valid_settings').where('project_id', '=', h.projectId).execute()
		expect((await projects.projectState(h.projectId))?.phase).not.toBe('uninitialized')
		expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ state: 'invalid', commit: before, diagnostics: [{ code: 'workspace.missing_blocked' }] })
		// 檢視的指引：變更集修不了，只能直接在分支上還原。
		expect((await h.settings.view(h.projectId, h.admin)).read).toMatchObject({ state: 'invalid', diagnostics: [{ code: 'workspace.missing_blocked', message: expect.stringContaining('on the branch directly') }] })
		// 作者自己重新初始化、把 config 改成不需要核准、核准自己：不能走初始化的預設規則。
		const opened = await h.service.open(h.projectId, { title: '重新建立 Workspace' }, h.admin)
		await h.settings.configure(h.projectId, opened.id, { op: 'initialize' }, h.admin)
		const written = await h.settings.configure(h.projectId, opened.id, { op: 'update', approvals: approvalsNeeding(0) }, h.admin)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		expect(await quietly(() => refusal(h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: written.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)))).toMatchObject({ code: 'approval.rules_unavailable' })
		const blocked = await quietly(() => refusal(h.merges.merge(h.projectId, opened.id, h.admin))) as MergeError
		expect(blocked.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining(['merge.target_unreadable', 'merge.approvals', 'approval.rules_unavailable']))
		expect(remoteHead(h.remote)).toBe(before)
	}, GIT_HEAVY_MS)

	it('treats a manifest that is not JSON, not an object or has no integer schemaVersion as invalid: rules use the last valid settings and a change set rewrites it; another integer version stays unsupported (23 §2, D62, D225)', async () => {
		const strict = currentManifest({ approvals: approvalsNeeding(1) })
		const h = await harness(strict)
		const validCommit = remoteHead(h.remote)
		const { schemaVersion: _dropped, ...withoutVersion } = strict
		void _dropped
		// 沒有 schemaVersion：不合法，改用最後一份有效設定；變更集可以整份換掉（不是 `workspace.schema_unsupported`）。
		const missing = await pushDirectly(h, writeManifest(withoutVersion))
		expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ state: 'valid', commit: validCommit, fallback: { current: { state: 'invalid', commit: missing } } })
		const rewrite = await h.service.open(h.projectId, { title: '補上 schemaVersion' }, h.admin)
		expect(await h.settings.readInChangeSet(h.projectId, rewrite.id, h.admin)).toMatchObject({ state: 'invalid' })
		expect((await h.settings.configure(h.projectId, rewrite.id, { op: 'replace', settings: strict }, h.admin)).written).toBe(true)
		await h.service.abandon(h.projectId, rewrite.id, h.admin)
		// schemaVersion 不是整數、manifest 不是 object：一樣改用最後一份有效設定。
		const text = await pushDirectly(h, writeManifest({ ...strict, schemaVersion: '1' }))
		expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ commit: validCommit, fallback: { current: { state: 'invalid', commit: text } } })
		const list = await pushDirectly(h, writeManifest([strict]))
		expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ commit: validCommit, fallback: { current: { state: 'unopenable', commit: list } } })
		// 別的整數版本：照 D62 先升級，不改用最後一份有效設定。
		await pushDirectly(h, writeManifest({ ...strict, schemaVersion: 99 }))
		const other = await h.settings.rulesAt(h.projectId, 'main')
		expect(other).toMatchObject({ state: 'unsupported' })
		expect('fallback' in other).toBe(false)
		// 不是 JSON（開不了）：改用最後一份有效設定；修正它的變更集照常核准、merge。
		const garbled = await pushDirectly(h, async workTree => writeFile(join(workTree, '.specdesk', 'workspace.json'), '{ "schemaVersion": 1,\n'))
		expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ state: 'valid', commit: validCommit, fallback: { current: { state: 'unopenable', commit: garbled } } })
		const opened = await h.service.open(h.projectId, { title: '修正 Workspace 設定' }, h.admin)
		const fixed = await h.settings.configure(h.projectId, opened.id, { op: 'replace', settings: strict }, h.admin)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		const approved = await h.approvals.approve(h.projectId, opened.id, { writeSequence: fixed.changeSet.writeSequence, targetGeneration: fixed.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		expect(approved.evaluation).toMatchObject({ satisfied: true, rules: { lastValid: { commit: validCommit } } })
		const merged = await quietly(() => h.merges.merge(h.projectId, opened.id, h.admin))
		// merge 的結果就是替換的內容。
		expect(JSON.parse(git(h.remote.path, 'show', `${merged.commit}:.specdesk/workspace.json`))).toEqual(strict)
	}, GIT_HEAVY_MS * 2)

	it('records the settings a merge validated as the last valid ones, even when a broken direct push moves the branch before the service reads it (23 §2, D225)', async () => {
		const race = { armed: false }
		const holder: { h?: Harness } = {}
		const h = await harness(currentManifest({ branches: withDevelop, approvals: approvalsNeeding(1) }), { merge: { afterPush: async () => {
			if (!race.armed) return
			race.armed = false
			// merge 剛推上 develop：有人馬上在它上面直接 push 壞掉的設定，本機的遠端追蹤分支也已經跟上（服務還沒讀到 merge 的結果）。
			const workTree = holder.h!.remote.workTree
			git(workTree, 'fetch', '-q', 'origin')
			git(workTree, 'checkout', '-q', '-B', 'develop', 'origin/develop')
			await writeFile(join(workTree, '.specdesk', 'workspace.json'), resourceJsonBytes({ ...currentManifest({ branches: withDevelop }), unexpected: true }))
			git(workTree, 'commit', '-q', '-am', 'broken right after the merge')
			git(workTree, 'push', '-q', 'origin', 'develop')
			git(holder.h!.clone, 'fetch', '-q', holder.h!.remote.path, '+refs/heads/*:refs/remotes/origin/*')
		} } })
		holder.h = h
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/develop')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const before = remoteHead(h.remote, 'develop')
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: before })
		// 變更集把 develop 的規則收緊成 2 位，核准、merge。
		const opened = await h.service.open(h.projectId, { title: '收緊規則', targetBranch: 'develop' }, h.admin)
		const written = await h.settings.configure(h.projectId, opened.id, { op: 'update', approvals: approvalsNeeding(2) }, h.admin)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: written.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		race.armed = true
		const merged = await quietly(() => h.merges.merge(h.projectId, opened.id, h.admin))
		const broken = remoteHead(h.remote, 'develop')
		expect(broken).not.toBe(merged.commit)
		// merge 驗證過的結果算讀到：紀錄是 merge commit，不是 merge 之前那一份（1 位）。
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: merged.commit, settings: { approvals: approvalsNeeding(2) } })
		expect(await h.settings.rulesAt(h.projectId, 'develop')).toMatchObject({ state: 'valid', commit: merged.commit, settings: { approvals: approvalsNeeding(2) }, fallback: { current: { state: 'invalid', commit: broken } } })
	}, GIT_HEAVY_MS)

	// D481 的暫時相容（spec-migration-record §4.8）：紀錄裡不存忽略的 `partitions`，之後拿掉相容時，紀錄才不會被重新驗證成不合法、當成沒有紀錄。
	it('records the last valid settings without the ignored partitions, both from a read of the branch and from a merge (D225, D481, spec-migration-record §4.8)', async () => {
		const legacy = (overrides: Readonly<Record<string, unknown>>) => ({ ...currentManifest({ branches: withDevelop, ...overrides }), partitions: { '01936b3e-7d2a-7c4e-8f00-000000000001': { name: 'default' } } })
		const recordedKeys = async (branch: string) => Object.keys(((await lastValidStore.get(h.projectId, branch))?.settings ?? {}) as object)
		const h = await harness(legacy({ approvals: approvalsNeeding(1) }))
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/develop')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		// 讀分支記下的：分支上的設定帶著 partitions，紀錄裡沒有。
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: remoteHead(h.remote, 'develop'), settings: { approvals: approvalsNeeding(1) } })
		expect(await recordedKeys('develop')).not.toContain('partitions')
		// merge 驗證過的結果：變更集繞過設定服務、直接寫出帶 partitions 的設定，merge 之後的紀錄裡也沒有。
		const opened = await h.service.open(h.projectId, { title: '收緊規則', targetBranch: 'develop' }, h.admin)
		const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: async (engine) => {
			const current = (await engine.workspace.read('workspace'))!
			const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: legacy({ approvals: approvalsNeeding(2) }) as never })
			if (!result.ok) throw new Error('revision conflict')
		} })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: written.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		const merged = await quietly(() => h.merges.merge(h.projectId, opened.id, h.admin))
		expect(Object.keys(JSON.parse(git(h.remote.path, 'show', `${merged.commit}:.specdesk/workspace.json`)))).toContain('partitions')
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: merged.commit, settings: { approvals: approvalsNeeding(2) } })
		expect(await recordedKeys('develop')).not.toContain('partitions')
	}, GIT_HEAVY_MS)

	it('reads a long-lived branch again after it is forced back to a commit read before, so a newer record does not linger (D225)', async () => {
		const strictA = currentManifest({ branches: withDevelop, approvals: approvalsNeeding(2) })
		const h = await harness(strictA)
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/develop')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const commitA = remoteHead(h.remote, 'develop')
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: commitA })
		// 照 A 的規則（2 位）核准、merge 一個放寬規則（0 位）的變更集進 develop：紀錄變成 merge commit M。
		const opened = await h.service.open(h.projectId, { title: '放寬規則', targetBranch: 'develop' }, h.admin)
		const written = await h.settings.configure(h.projectId, opened.id, { op: 'update', approvals: approvalsNeeding(0) }, h.admin)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		const ticket = { writeSequence: written.changeSet.writeSequence, targetGeneration: written.changeSet.targetGeneration, roleIds: [h.settingsRole] }
		await h.approvals.approve(h.projectId, opened.id, ticket, h.admin)
		await h.approvals.approve(h.projectId, opened.id, ticket, await member(h.projectId, [h.settingsRole]))
		const merged = await quietly(() => h.merges.merge(h.projectId, opened.id, h.admin))
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: merged.commit })
		// 管理者把 develop 強制推回 A（撤銷放寬）：fetch 之後重新讀到 A。
		git(h.remote.path, 'update-ref', 'refs/heads/develop', commitA)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: commitA })
		// 之後 develop 被改壞：用 A（2 位），不是放寬過的 M（0 位）。
		await pushDirectly(h, writeManifest({ ...strictA, unexpected: true }), 'develop')
		expect(await workspaceApprovalRules(h.settings)(h.projectId, 'develop')).toMatchObject({ categories: { config: [{ count: 2 }] }, lastValid: { commit: commitA } })
	}, GIT_HEAVY_MS)

	it('checks branch merge and merge change set directions against the last valid settings of the target, and stays blocked when the target never had any (D225, D28, D83)', async () => {
		const branches = { longLived: ['main', 'develop', 'release/*'], changeSetTargets: ['main', 'develop', 'release/*'], branchMerges: [{ from: 'release/*', to: 'main' }], defaultTarget: 'main', archive: 'main' }
		const valid = currentManifest({ branches })
		const h = await harness(valid)
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/develop')
		await pushDirectly(h, pushedNote('Released'), 'release/1')
		await pushDirectly(h, writeManifest({ ...valid, unexpected: true }))
		// develop → main 不在最後一份有效設定允許的方向裡：照樣擋下，不是「讀不到」。
		const refused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: 'develop', target: 'main' }, h.admin))) as BranchMergeError
		expect(refused.code).toBe('branch_merge.restrictions')
		expect(refused.diagnostics.map(item => item.code)).toContain('branch_merge.direction')
		expect(refused.diagnostics.map(item => item.code)).not.toContain('branch_merge.target_unreadable')
		// release/1 → main 允許：來源上是直接 push 的 commit，開合併變更集（D180）；merge 它時方向也照最後一份有效設定判斷。
		const opened = await quietly(() => h.branches.merge(h.projectId, { source: 'release/1', target: 'main' }, h.admin))
		expect(opened.kind).toBe('change_set')
		const changeSet = (opened as Extract<typeof opened, { kind: 'change_set' }>).changeSet
		const held = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))) as MergeError
		expect(held.code).toBe('merge.restrictions')
		const codes = held.diagnostics.map(item => item.code)
		expect(codes).not.toContain('merge.target_unreadable')
		expect(codes).not.toContain('merge.direction')
		expect(codes).not.toContain('approval.rules_unavailable')

		// 從來沒有讀到有效設定的目的分支：照舊擋下。
		const never = await quietly(() => harness({ ...valid, unexpected: true }))
		await pushDirectly(never, pushedNote('Released'), 'release/1')
		const blocked = await quietly(() => refusal(never.branches.merge(never.projectId, { source: 'release/1', target: 'main' }, never.admin))) as BranchMergeError
		expect(blocked.diagnostics.map(item => item.code)).toContain('branch_merge.target_unreadable')
	}, GIT_HEAVY_MS * 2)

	it('does not use recorded settings that no longer pass validation (D225)', async () => {
		const h = await harness(currentManifest({ branches: withDevelop }))
		await pushDirectly(h, writeManifest({ ...currentManifest({ branches: withDevelop }), unexpected: true }))
		expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ state: 'valid', fallback: { current: { state: 'invalid' } } })
		// 例如之後的版本改了驗證規則：存下來的設定重新驗證不過，當成沒有紀錄（fail closed）。
		await database.db.updateTable('workspace_last_valid_settings').set({ settings: JSON.stringify({ ...currentManifest({ branches: withDevelop }), retired: true }) }).where('project_id', '=', h.projectId).execute()
		expect(await quietly(() => h.settings.rulesAt(h.projectId, 'main'))).toMatchObject({ state: 'invalid' })
		expect(await quietly(() => h.settings.longLivedBranches(h.projectId))).toEqual(['main'])
		expect((await quietly(() => h.settings.view(h.projectId, h.admin))).lastValid).toBeUndefined()
	}, GIT_HEAVY_MS)

	/** 在遠端分支上（已經有服務推上去的 merge）直接 push 壞掉的設定，只讓本機的遠端追蹤分支跟上（不經過服務的 fetch）。 */
	async function breakOnRemote(h: Harness, branch: string): Promise<void> {
		const workTree = h.remote.workTree
		git(workTree, 'fetch', '-q', 'origin')
		git(workTree, 'checkout', '-q', '-B', branch, `origin/${branch}`)
		await writeFile(join(workTree, '.specdesk', 'workspace.json'), resourceJsonBytes({ ...currentManifest({ branches: withDevelop }), unexpected: true }))
		git(workTree, 'commit', '-q', '-am', `broken on ${branch}`)
		git(workTree, 'push', '-q', 'origin', branch)
	}

	it('re-clones a ready project whose default branch manifest is malformed or not JSON, and keeps using the last valid settings (23 §2, 23 §6, D166, D181, D225)', async () => {
		const strict = currentManifest({ approvals: approvalsNeeding(2) })
		const { schemaVersion: _dropped, ...withoutVersion } = strict
		void _dropped
		for (const broken of [writeManifest(withoutVersion), async (workTree: string) => writeFile(join(workTree, '.specdesk', 'workspace.json'), '{ "schemaVersion": 1,\n')]) {
			const h = await harness(strict)
			const validCommit = remoteHead(h.remote)
			await pushDirectly(h, broken)
			// 資料目錄的 clone 不見了（23 §6）：照樣重新 clone，不因為 Workspace 讀不到而讓專案用不了。
			await rm(h.clone, { recursive: true, force: true })
			expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toEqual({ fetched: true, recloned: true })
			expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ state: 'valid', commit: validCommit, settings: { approvals: approvalsNeeding(2) } })
		}
	}, GIT_HEAVY_MS * 2)

	it('records the merge commit of a branch merge as the target\'s last valid settings when it lands, and after a crash once a fetch settles it (23 §2, D183, D225)', async () => {
		const branches = { longLived: ['main', 'release/*'], changeSetTargets: ['main', 'release/*'], branchMerges: [{ from: 'release/*', to: 'main' }], defaultTarget: 'main', archive: 'main' }
		const hook: { mode: 'none' | 'race' | 'crash' } = { mode: 'none' }
		const holder: { h?: Harness } = {}
		const h = await harness(currentManifest({ branches }), { branchMerges: { afterPush: async () => {
			const mode = hook.mode
			hook.mode = 'none'
			if (mode === 'none') return
			// push 剛落地：有人馬上在 merge 上面直接 push 壞掉的設定。
			await breakOnRemote(holder.h!, 'main')
			// race：本機的遠端追蹤分支已經跟上（服務接著讀到的最新 commit 是壞掉的那一個）；crash：記成已 merge 之前崩潰。
			if (mode === 'race') git(holder.h!.clone, 'fetch', '-q', holder.h!.remote.path, '+refs/heads/*:refs/remotes/origin/*')
			else throw new Error('crash after the push')
		} } })
		holder.h = h
		// 只改 Workspace 以外的檔案：沒有外部 commit，直接做分支合併。
		await pushDirectly(h, async workTree => writeFile(join(workTree, 'code.txt'), 'one\n'), 'release/1')
		hook.mode = 'race'
		const landed = await quietly(() => h.branches.merge(h.projectId, { source: 'release/1', target: 'main' }, h.admin))
		expect(landed.kind).toBe('merged')
		const first = (landed as Extract<typeof landed, { kind: 'merged' }>).commit
		expect(remoteHead(h.remote)).not.toBe(first)
		expect(await lastValidStore.get(h.projectId, 'main')).toMatchObject({ commit: first })
		// 先修好 main（合法的設定），再做第二次分支合併。
		await pushDirectly(h, writeManifest(currentManifest({ branches })))
		// 崩潰：之後的 fetch 照遠端確定已 merge，也把 merge commit 記下（最新 commit 是壞掉的那一個）。
		await pushDirectly(h, async workTree => writeFile(join(workTree, 'code.txt'), 'two\n'), 'release/1')
		hook.mode = 'crash'
		await expect(quietly(() => h.branches.merge(h.projectId, { source: 'release/1', target: 'main' }, h.admin))).rejects.toThrow('crash after the push')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const merged = git(h.remote.path, 'rev-parse', 'refs/heads/main^').trim()
		expect(merged).not.toBe(first)
		expect(await lastValidStore.get(h.projectId, 'main')).toMatchObject({ commit: merged })
		expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ state: 'valid', commit: merged, fallback: { current: { state: 'invalid' } } })
	}, GIT_HEAVY_MS * 2)

	it('records the squash commit of a change set merge after a crash once a fetch settles it (23 §2, D183, D225)', async () => {
		const crash = { armed: false }
		const holder: { h?: Harness } = {}
		const h = await harness(currentManifest({ branches: withDevelop, approvals: approvalsNeeding(1) }), { merge: { afterPush: async () => {
			if (!crash.armed) return
			crash.armed = false
			await breakOnRemote(holder.h!, 'develop')
			throw new Error('crash after the push')
		} } })
		holder.h = h
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/develop')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const opened = await h.service.open(h.projectId, { title: '收緊規則', targetBranch: 'develop' }, h.admin)
		const written = await h.settings.configure(h.projectId, opened.id, { op: 'update', approvals: approvalsNeeding(2) }, h.admin)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: written.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		crash.armed = true
		await expect(quietly(() => h.merges.merge(h.projectId, opened.id, h.admin))).rejects.toThrow('crash after the push')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const squash = git(h.remote.path, 'rev-parse', 'refs/heads/develop^').trim()
		expect((await store.get(h.projectId, opened.id))?.mergedCommit).toBe(squash)
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: squash, settings: { approvals: approvalsNeeding(2) } })
	}, GIT_HEAVY_MS)

	it('does not move the record back to a merge commit that a newer valid commit already superseded, nor record one the branch no longer contains (D225)', async () => {
		const h = await harness(currentManifest({ branches: withDevelop, approvals: approvalsNeeding(1) }))
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/develop')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const before = remoteHead(h.remote, 'develop')
		const opened = await h.service.open(h.projectId, { title: '收緊規則', targetBranch: 'develop' }, h.admin)
		const written = await h.settings.configure(h.projectId, opened.id, { op: 'update', approvals: approvalsNeeding(2) }, h.admin)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: written.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		const merged = await quietly(() => h.merges.merge(h.projectId, opened.id, h.admin))
		// M 之後直接 push 合法的 V（3 位）、fetch 記成 V，再直接 push 壞掉的 B：延遲的 recordLanded(M)（例如崩潰之後才確定）不蓋回 M。
		const v = await pushDirectly(h, writeManifest(currentManifest({ branches: withDevelop, approvals: approvalsNeeding(3) })), 'develop')
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: v })
		await pushDirectly(h, writeManifest({ ...currentManifest({ branches: withDevelop }), unexpected: true }), 'develop')
		await h.settings.recordLanded(h.projectId, 'develop', merged.commit)
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: v })
		// develop 被強制推回 merge 之前、再在上面直接 push 壞掉的設定：分支已經不含 M，recordLanded(M) 不記。
		git(h.remote.path, 'update-ref', 'refs/heads/develop', before)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: before })
		await pushDirectly(h, writeManifest({ ...currentManifest({ branches: withDevelop }), unexpected: true }), 'develop')
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: before })
		await h.settings.recordLanded(h.projectId, 'develop', merged.commit)
		expect(await lastValidStore.get(h.projectId, 'develop')).toMatchObject({ commit: before })
	}, GIT_HEAVY_MS)

	it('refuses a change set write when the target is at another integer schemaVersion, and allows one when schemaVersion is not an integer (D62, 23 §2, D225)', async () => {
		const strict = currentManifest({ approvals: approvalsNeeding(1) })
		const h = await harness(strict)
		const validCommit = remoteHead(h.remote)
		// schemaVersion 1.5：不是整數，算不合法，改用最後一份有效設定；變更集可以整份換掉。
		const fractional = await pushDirectly(h, writeManifest({ ...strict, schemaVersion: 1.5 }))
		expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ state: 'valid', commit: validCommit, fallback: { current: { state: 'invalid', commit: fractional } } })
		const rewrite = await h.service.open(h.projectId, { title: '修正 schemaVersion' }, h.admin)
		expect((await h.settings.configure(h.projectId, rewrite.id, { op: 'replace', settings: strict }, h.admin)).written).toBe(true)
		await h.service.abandon(h.projectId, rewrite.id, h.admin)
		// 別的整數版本（D62：先升級）：變更集不能寫。
		await pushDirectly(h, writeManifest({ ...strict, schemaVersion: 2 }))
		const other = await h.service.open(h.projectId, { title: '照舊格式寫' }, h.admin)
		expect(await h.settings.readInChangeSet(h.projectId, other.id, h.admin)).toMatchObject({ state: 'unsupported' })
		expect(await refusal(h.settings.configure(h.projectId, other.id, { op: 'replace', settings: strict }, h.admin))).toMatchObject({ code: 'workspace.schema_unsupported' })
	}, GIT_HEAVY_MS)

	it('keeps an uninitialized project uninitialized when its default branch gets a manifest without schemaVersion, like G0 (D181, 23 §2)', async () => {
		const h = await harness(null)
		expect((await projects.projectState(h.projectId))?.phase).toBe('uninitialized')
		const { schemaVersion: _dropped, ...withoutVersion } = currentManifest()
		void _dropped
		await pushDirectly(h, async (workTree) => {
			await writeCurrentWorkspace(join(workTree, '.specdesk'))
			await writeFile(join(workTree, '.specdesk', 'workspace.json'), resourceJsonBytes(withoutVersion))
		})
		expect(await h.settings.detectInitialized(h.projectId)).toBe(false)
		expect((await projects.projectState(h.projectId))?.phase).toBe('uninitialized')
		// 對照：schemaVersion 是目前的版本、設定不合法時照 G0 轉成正常。
		await pushDirectly(h, writeManifest({ ...currentManifest(), unexpected: true }))
		expect((await projects.projectState(h.projectId))?.phase).toBe('ready')
	}, GIT_HEAVY_MS)

	it('says to fix a symlinked manifest on the branch directly, since a change set cannot replace it (D225)', async () => {
		const h = await harness(currentManifest())
		const validCommit = remoteHead(h.remote)
		const linked = await pushDirectly(h, async (workTree) => {
			// 連結指向一份合法的 manifest：擋下的原因是符號連結本身，不是內容。
			await rename(join(workTree, '.specdesk', 'workspace.json'), join(workTree, '.specdesk', 'elsewhere.json'))
			await symlink('elsewhere.json', join(workTree, '.specdesk', 'workspace.json'))
		})
		expect(await h.settings.rulesAt(h.projectId, 'main')).toMatchObject({ state: 'valid', commit: validCommit, fallback: { current: { state: 'unopenable', commit: linked, diagnostics: [{ code: 'workspace.unopenable_path' }] } } })
		const view = await h.settings.view(h.projectId, h.admin)
		expect(view.warnings).toEqual([expect.objectContaining({ code: 'workspace.last_valid_settings_direct', message: expect.stringContaining('on the branch directly') })])
		// 對照：不是 JSON 的 manifest 變更集換得掉，指引是用變更集修正。
		await pushDirectly(h, async (workTree) => {
			await rm(join(workTree, '.specdesk', 'workspace.json'))
			await writeFile(join(workTree, '.specdesk', 'workspace.json'), '{ "schemaVersion": 1,\n')
		})
		expect((await h.settings.view(h.projectId, h.admin)).warnings).toEqual([expect.objectContaining({ code: 'workspace.last_valid_settings', message: expect.stringContaining('through a change set') })])
	}, GIT_HEAVY_MS)
})
