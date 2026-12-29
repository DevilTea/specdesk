import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { resourceJsonBytes } from '../src/persistence/file-native'
import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import { ChangeSetError, ChangeSetStore } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectStateError } from '../src/platform/projects/state'
import { TokenError, TokenService } from '../src/platform/projects/tokens'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { LastValidSettingsStore } from '../src/platform/workspace/last-valid-settings'
import { WorkspaceSettingsError } from '../src/platform/workspace/settings'
import { createChangeSetService, type ChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createWorkspaceSettingsService, type WorkspaceSettingsRead, type WorkspaceSettingsService } from '../src/server/projects/workspace-settings'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { currentManifest } from './support/workspace-layout'

// 驗收依據（P0-15，docs/plan/phase-0.md）：「未初始化的專案透過初始化變更集變成正常狀態」。其他行為照 RFC 推導：
// - 29 §6、§8、20 §6、D56、D131、D181：G0 之後 repo 沒有 Workspace 就是「未初始化」，只開放初始化變更集需要的工具（Workspace
//   配置的寫入、變更集、核准、merge）；步驟 1–5 合起來是第一個變更集，走一般的核准規則；預設分支上有 Workspace 就是「正常」。
// - 23 §2 第 1.6 點：初始化變更集只能以預設分支為目標；repo 的預設分支是預設目標分支和歸檔分支的初始值。
// - 20 §6、22 §1（D56、D122）：Workspace 配置由有「Workspace 配置：撰寫」（`config.write`）的成員或 Agent 修改，都要經過變更集。
// - 23 §2 第 4 點、D166：整個專案共用的設定（預設目標分支、個人 token 政策等）以專案預設分支上的版本為準（覆寫優先）；跟著
//   變更集判斷的設定以目標分支上的版本為準，所以變更集裡還沒 merge 的修改不算。
// - 22 §1.2、D85：Workspace 設定可以禁止個人 token 帶不能授予 Agent token 的權限，關掉之後既有 token 上的這些權限立即失效。
// - 23 §4 第 4 點：繞過服務直接改 Workspace 的 commit 在 fetch 之後重新驗證、標出來。
// - D82：初始化時只啟用核心；D475 (1)：Workspace 設定沒有 Partition，初始化不建立 `default`；D475 (7)：新增、改名、刪除 Partition
//   的修改不再接受。
// - 帶著舊的 `partitions` 的 Workspace 設定不合法（`workspace.unknown_field`），用變更集的 `replace` 修正（D481 的暫時相容 2026-12-29 移除，
//   docs/plan/spec-migration-record.md §4.8）。
// 合併由 P0-13 執行，這裡把變更集的 head 直接 push 到遠端的預設分支來模擬 merge 之後的狀態。SQLite 和 PostgreSQL 跑同一份。

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
const YEAR_MS = 300 * 24 * 60 * 60 * 1000

// 每個測試都在本機建 bare repo、走完 G0、開 worktree；整套測試一起跑時會超過 5 秒的預設值（`timeouts.ts`）。
describe.each(TEST_DATABASE_KINDS)('Workspace configuration on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let lastValidStore: LastValidSettingsStore
	let base: string
	let keyring: SecretKeyring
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
		lastValidStore = new LastValidSettingsStore({ db: database.db })
		base = await makeDirectoryOutsideGit('specdesk-workspace-config-')
	})

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
	})

	afterAll(async () => {
		await target.dispose()
		await rm(base, { recursive: true, force: true })
	})

	async function account(): Promise<Extract<ProjectActor, { kind: 'account' }>> {
		const created = await accounts.createAccount({ username: `u-${randomBytes(4).toString('hex')}` }, { kind: 'system' })
		return { kind: 'account', accountId: created.account.id }
	}

	async function refusal(promise: Promise<unknown>): Promise<WorkspaceSettingsError | ProjectError | ProjectStateError | ChangeSetError | TokenError> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof WorkspaceSettingsError || error instanceof ProjectError || error instanceof ProjectStateError || error instanceof ChangeSetError || error instanceof TokenError) return error
			throw error
		}
		throw new Error('expected a refusal')
	}

	/** 一個走完 G0 的專案，加上和伺服器 runtime 一樣接起來的變更集、Workspace 設定、token 服務和定期 fetch。 */
	async function harness(options: Readonly<{ prepare?: (workTree: string) => Promise<unknown>; beforeMarkInitialized?: (projectId: string) => Promise<void>; afterRefreshRead?: (projectId: string, read: WorkspaceSettingsRead) => Promise<void> }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: options.prepare ?? (async workTree => writeFile(join(workTree, 'README.md'), '# spec\n')) })
		cleanups.push(remote.dispose)
		const g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote })
		const writeGate = createProjectWriteGate()
		const gitLock = createProjectGitLock()
		const holder: { changeSets?: ChangeSetService; settings?: WorkspaceSettingsService } = {}
		const tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }), workspacePersonalTokenPolicy: (id, policyOptions) => holder.settings!.personalTokenPolicy(id, policyOptions) })
		/** 政策改變的通知（伺服器接到 token 服務，`runtime.ts`）。 */
		const policyChanges: string[] = []
		const registry = createProjectRuntimeRegistry({
			dataDirectory: home,
			lookup: createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home }),
			extensions: [{ name: 'change-sets', open: context => holder.changeSets!.extension.open(context) }],
		})
		const fetcher = createProjectFetcher({
			projects: async () => projects,
			repositories: async () => repositories,
			dataDirectory: home,
			allowLocalRemotes: true,
			gitLock,
			onFetched: async (id) => {
				await holder.settings!.afterFetch(id)
				await holder.changeSets!.afterFetch(id)
			},
			onRecloned: async (id) => {
				await registry.unload(id)
				await holder.changeSets!.afterReclone(id)
			},
		})
		holder.changeSets = createChangeSetService({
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
			defaultTargetBranch: id => holder.settings!.defaultTargetBranch(id),
		})
		holder.settings = createWorkspaceSettingsService({
			projects: async () => projects,
			repositories: async () => repositories,
			changeSets: () => holder.changeSets!,
			lastValidSettings: async () => lastValidStore,
			dataDirectory: home,
			gitLock,
			onPolicyChange: (id) => {
				policyChanges.push(id)
				tokens.notifyPolicyChange(id)
			},
			...(options.beforeMarkInitialized ? { beforeMarkInitialized: options.beforeMarkInitialized } : {}),
			...(options.afterRefreshRead ? { afterRefreshRead: options.afterRefreshRead } : {}),
		})
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry, dataDirectory: home, writeGate, hooks: { stopFetch: id => fetcher.stopFetch(id), resumeFetch: async (id) => { fetcher.resumeFetch(id) } } })
		cleanups.push(async () => {
			await fetcher.close()
			await holder.changeSets!.close()
			await registry.close()
		})
		return { ...g0, home, admin, remote, tokens, fetcher, lifecycle, gitLock, policyChanges, changeSets: holder.changeSets, settings: holder.settings, layout: projectDataLayout(home, g0.projectId) }
	}
	type Harness = Awaited<ReturnType<typeof harness>>

	/** 模擬 P0-13 的 merge：把變更集的 head 推到遠端的分支（fast-forward），再 fetch。 */
	async function mergeByPush(h: Harness, changeSetId: string, branch = 'main'): Promise<string> {
		const head = git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${changeSetId}`).trim()
		git(h.clone, 'push', '-q', h.remote.path, `${head}:refs/heads/${branch}`)
		await h.fetcher.fetchNow(h.projectId)
		return head
	}

	/** 在遠端的工作目錄改檔案、commit、push（繞過服務的修改，23 §4 第 4 點）。 */
	async function pushToRemote(remote: BareRepository, mutate: (workTree: string) => Promise<void> | void, branch = 'main'): Promise<string> {
		git(remote.workTree, 'checkout', '-q', branch)
		// 遠端可能已經被模擬的 merge 推進（`mergeByPush`）：先跟上。
		git(remote.workTree, 'fetch', '-q', 'origin')
		if (git(remote.workTree, 'branch', '-r', '--list', `origin/${branch}`).trim() !== '') git(remote.workTree, 'reset', '-q', '--hard', `origin/${branch}`)
		await mutate(remote.workTree)
		git(remote.workTree, 'add', '-A')
		git(remote.workTree, 'commit', '-q', '-m', 'outside change')
		git(remote.workTree, 'push', '-q', 'origin', branch)
		return git(remote.workTree, 'rev-parse', 'HEAD').trim()
	}

	async function writeWorkspace(workTree: string, manifest: unknown): Promise<void> {
		await mkdir(join(workTree, '.specdesk'), { recursive: true })
		await writeFile(join(workTree, '.specdesk', 'workspace.json'), resourceJsonBytes(manifest))
	}

	async function member(projectId: string, templates: readonly string[]): Promise<Extract<ProjectActor, { kind: 'account' }>> {
		const actor = await account()
		const roles = await projects.listRoles(projectId, CLI)
		await projects.addMember(projectId, { accountId: actor.accountId, roleIds: roles.filter(role => role.template !== null && templates.includes(role.template)).map(role => role.id) }, CLI)
		return actor
	}

	it('turns an uninitialized project into a normal one through the initialization change set (acceptance, 29 §8, D56, D131, D181)', async () => {
		const h = await harness()
		expect((await projects.projectState(h.projectId))?.phase).toBe('uninitialized')
		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'absent', branch: 'main' })

		const opened = await h.changeSets.open(h.projectId, { title: '初始化 Workspace' }, h.admin)
		expect(opened.targetBranch).toBe('main')
		const initialized = await h.settings.configure(h.projectId, opened.id, { op: 'initialize' }, h.admin)
		expect(initialized).toMatchObject({ written: true, changeSet: { writeSequence: 1 } })
		expect(initialized.settings.branches).toEqual({ longLived: ['main'], changeSetTargets: ['main'], branchMerges: [], defaultTarget: 'main', archive: 'main' })
		expect(initialized.settings.modules).toEqual([])
		expect(Object.keys(initialized.settings)).not.toContain('partitions')
		expect(Object.keys(JSON.parse(git(h.clone, 'show', `${initialized.changeSet.headCommit}:.specdesk/workspace.json`)))).not.toContain('partitions')
		expect(Object.keys(initialized)).not.toContain('partitionId')
		// 之後的步驟在同一個變更集裡繼續寫（20 §6）。
		const modules = await h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'test' }, h.admin)
		const second = await h.settings.configure(h.projectId, opened.id, { op: 'update', modules: ['api'] }, h.admin, { expectedRevision: modules.revision })
		expect(second.changeSet.writeSequence).toBe(3)
		expect(git(h.clone, 'diff', '--name-only', opened.baseCommit, second.changeSet.headCommit)).toBe('.specdesk/workspace.json\n')
		expect((await h.changeSets.get(h.projectId, opened.id, h.admin)).authors).toEqual([expect.objectContaining({ accountId: h.admin.accountId, categories: ['config'] })])
		const inChangeSet = await h.settings.readInChangeSet(h.projectId, opened.id, h.admin)
		expect(inChangeSet).toMatchObject({ state: 'valid', revision: second.revision, settings: { modules: ['api'] } })

		// 變更集還沒 merge：預設分支上沒有 Workspace，fetch 之後仍然是未初始化。
		await h.fetcher.fetchNow(h.projectId)
		expect((await projects.projectState(h.projectId))?.phase).toBe('uninitialized')

		const merged = await mergeByPush(h, opened.id)
		expect((await projects.projectState(h.projectId))?.phase).toBe('ready')
		const read = await h.settings.projectSettings(h.projectId)
		expect(read).toMatchObject({ state: 'valid', branch: 'main', commit: merged, settings: { modules: ['api'] } })
		const transitions = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).filter(event => event.action === 'project.state_changed' && JSON.stringify(event.details?.to) === '["ready"]')
		expect(transitions).toEqual([expect.objectContaining({ actor: expect.objectContaining({ kind: 'system' }), details: expect.objectContaining({ from: ['uninitialized'], to: ['ready'], branch: 'main', commit: merged }) })])
		// 之後的 fetch 不再轉換、不重複記錄。
		await h.fetcher.fetchNow(h.projectId)
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId })).filter(event => event.action === 'project.state_changed' && JSON.stringify(event.details?.to) === '["ready"]')).toHaveLength(1)
	})

	it('also becomes normal when someone pushes a Workspace to the default branch directly, as G0 would judge it; not for a Workspace it cannot open (23 §4.4, D181)', async () => {
		const h = await harness()
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest({ schemaVersion: 2 })))
		await h.fetcher.fetchNow(h.projectId)
		expect((await projects.projectState(h.projectId))?.phase).toBe('uninitialized')
		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'unsupported', schemaVersion: 2 })

		await pushToRemote(h.remote, async (workTree) => {
			await rm(join(workTree, '.specdesk', 'workspace.json'))
			await symlink('../README.md', join(workTree, '.specdesk', 'workspace.json'))
		})
		await h.fetcher.fetchNow(h.projectId)
		expect((await projects.projectState(h.projectId))?.phase).toBe('uninitialized')
		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'unopenable' })

		const commit = await pushToRemote(h.remote, async (workTree) => {
			await rm(join(workTree, '.specdesk', 'workspace.json'))
			await writeWorkspace(workTree, currentManifest())
		})
		await h.fetcher.fetchNow(h.projectId)
		expect((await projects.projectState(h.projectId))?.phase).toBe('ready')
		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'valid', commit })
	})

	it('lets a concurrent transition win without an error (P0-13 merging at the same time)', async () => {
		const h = await harness({ beforeMarkInitialized: async id => void await projects.markInitialized(id, CLI) })
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest()))
		// 只更新遠端追蹤分支（定期 fetch 的那一步），再自己檢查。
		git(h.clone, 'fetch', '-q', h.remote.path, '+refs/heads/*:refs/remotes/origin/*')
		expect(await h.settings.detectInitialized(h.projectId)).toBe(false)
		expect((await projects.projectState(h.projectId))?.phase).toBe('ready')
	})

	it('opens on the repository default branch while uninitialized, even once the default branch already names another default target (23 §2.1.6)', async () => {
		const h = await harness()
		git(h.remote.workTree, 'checkout', '-q', '-b', 'develop')
		await pushToRemote(h.remote, workTree => writeFile(join(workTree, 'notes.md'), 'develop\n'), 'develop')
		const settings = currentManifest() as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, { ...settings, branches: { ...settings.branches, defaultTarget: 'develop' } }))
		git(h.clone, 'fetch', '-q', h.remote.path, '+refs/heads/*:refs/remotes/origin/*')
		h.settings.invalidate(h.projectId)
		expect((await projects.projectState(h.projectId))?.phase).toBe('uninitialized')
		expect(await h.settings.defaultTargetBranch(h.projectId)).toBe('develop')
		expect((await h.changeSets.open(h.projectId, { title: '還沒轉換' }, h.admin)).targetBranch).toBe('main')
	})

	it('counts a Workspace at the current schemaVersion with invalid settings as a Workspace, like G0, and flags the settings (23 §4.4, D181)', async () => {
		const h = await harness()
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, { ...currentManifest(), modules: ['views'] }))
		await h.fetcher.fetchNow(h.projectId)
		expect((await projects.projectState(h.projectId))?.phase).toBe('ready')
		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'invalid', diagnostics: [expect.objectContaining({ code: 'workspace.unknown_module', path: '/modules/0' })] })
	})

	it('writes Workspace configuration only inside a change set, with config.write, and only valid settings (D56, D122, 22 §1.1)', async () => {
		const h = await harness()
		const opened = await h.changeSets.open(h.projectId, { title: '初始化' }, h.admin)
		// 還沒初始化的變更集只能先初始化。
		expect(await refusal(h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'ui' }, h.admin))).toMatchObject({ code: 'workspace.not_initialized' })
		const first = await h.settings.configure(h.projectId, opened.id, { op: 'initialize' }, h.admin)
		expect(await refusal(h.settings.configure(h.projectId, opened.id, { op: 'initialize' }, h.admin))).toMatchObject({ code: 'workspace.already_initialized' })
		// 不合法的結果整個不算：寫入序號不變，worktree 還原。
		const bad = await refusal(h.settings.configure(h.projectId, opened.id, { op: 'update', branches: { defaultTarget: 'refs/heads/main' } }, h.admin))
		expect(bad).toMatchObject({ code: 'workspace.invalid_settings', diagnostics: [expect.objectContaining({ path: '/branches/defaultTarget' })] })
		expect(await refusal(h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'api' }, h.admin, { expectedRevision: 'r_stale' }))).toMatchObject({ code: 'workspace.revision_conflict' })
		expect((await h.changeSets.get(h.projectId, opened.id, h.admin)).writeSequence).toBe(1)
		expect(await h.settings.readInChangeSet(h.projectId, opened.id, h.admin)).toMatchObject({ state: 'valid', revision: first.revision })
		// 設定沒有改變時不產生寫入。
		const unchanged = await h.settings.configure(h.projectId, opened.id, { op: 'disable_module', module: 'ui' }, h.admin)
		expect(unchanged).toMatchObject({ written: false, revision: first.revision, changeSet: { writeSequence: 1 } })

		// 沒有 `config.write` 的成員（PM 範本）不能寫 Workspace 配置；Agent token 帶著 `config.write` 可以，作者算擁有者（D85）。
		const pm = await member(h.projectId, ['pm'])
		expect(await refusal(h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'api' }, pm))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['config.write'] })
		const created = await h.tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + YEAR_MS, permissions: ['config.write'] }, h.admin)
		const viaAgent = await h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'test' }, { ...h.admin, via: { tokenId: created.token.id, projectId: h.projectId, permissions: ['config.write'] } })
		expect(viaAgent.changeSet.writeSequence).toBe(2)
		expect(viaAgent.settings.modules).toEqual(['test'])
		const outsider = await account()
		expect(await refusal(h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'api' }, outsider))).toMatchObject({ code: 'project.not_found' })

		// 封存時 Workspace 配置的寫入暫停（29 §8、D197）。
		await h.lifecycle.archive(h.projectId, CLI)
		expect(await refusal(h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'api' }, h.admin))).toMatchObject({ code: 'project.archived' })
	})

	// D230（23 §4 第 1 點）：寫入衝突中的資源一律要帶目標分支版本的 expectedRevision；沒帶或帶我方的舊 revision 都拒絕，回傳衝突的
	// 診斷。worktree 裡就是目標分支的版本，所以「目標版本的 revision」是在變更集裡讀到的 revision。
	it('refuses a write to conflicted settings without the target version\'s expectedRevision or with the change set\'s old one, whatever the op; the target revision resolves it (D230, 23 §4)', async () => {
		const h = await harness({ prepare: workTree => writeWorkspace(workTree, currentManifest()) })
		const opened = await h.changeSets.open(h.projectId, { title: '衝突' }, h.admin)
		const ours = await h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'api' }, h.admin)
		// 有人直接在目標分支改了同一個資源，內容不同：同步之後是衝突。
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest({ personalTokenElevatedPermissions: 'deny' })))
		await h.fetcher.fetchNow(h.projectId)
		const conflicted = await h.changeSets.get(h.projectId, opened.id, h.admin)
		expect(conflicted.conflicts).toEqual([{ path: 'workspace.json', kind: 'workspace', key: 'workspace' }])
		const target = await h.settings.readInChangeSet(h.projectId, opened.id, h.admin)
		expect(target).toMatchObject({ state: 'valid', settings: { personalTokenElevatedPermissions: 'deny' } })
		expect(target.state === 'valid' && target.revision).not.toBe(ours.revision)
		const worktreeBefore = git(join(h.layout.worktrees, opened.id), 'show', 'HEAD:.specdesk/workspace.json')
		const attempts: readonly (readonly [Parameters<WorkspaceSettingsService['configure']>[2], Readonly<{ expectedRevision?: string }>])[] = [
			[{ op: 'disable_module', module: 'api' }, {}],
			[{ op: 'update', modules: ['i18n'] }, { expectedRevision: ours.revision }],
			[{ op: 'enable_module', module: 'ui' }, {}],
			[{ op: 'update', approvals: { allowSelfApproval: false } }, { expectedRevision: ours.revision }],
			[{ op: 'replace', settings: currentManifest() }, {}],
			[{ op: 'initialize' }, {}],
		]
		for (const [change, options] of attempts) {
			const refused = await refusal(h.settings.configure(h.projectId, opened.id, change, h.admin, options))
			expect(refused, JSON.stringify(change)).toMatchObject({ code: 'workspace.revision_conflict', message: expect.stringContaining('target') })
		}
		// 拒絕的寫入什麼都不留：寫入序號、衝突和 worktree 都不變。
		expect(await h.changeSets.get(h.projectId, opened.id, h.admin)).toMatchObject({ writeSequence: conflicted.writeSequence, headCommit: conflicted.headCommit, conflicts: [{ path: 'workspace.json' }] })
		expect(git(join(h.layout.worktrees, opened.id), 'show', 'HEAD:.specdesk/workspace.json')).toBe(worktreeBefore)
		expect(git(join(h.layout.worktrees, opened.id), 'status', '--porcelain').trim()).toBe('')
		// 以目標分支的版本為基礎（帶它的 revision）就能寫，解決衝突、算一次寫入。
		const resolved = await h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'api' }, h.admin, { expectedRevision: target.state === 'valid' ? target.revision : '' })
		expect(resolved).toMatchObject({ written: true, changeSet: { writeSequence: conflicted.writeSequence + 1, conflicts: [] }, settings: { personalTokenElevatedPermissions: 'deny' } })
		// 解決之後回到一般的規則：expectedRevision 可以不帶。
		expect(await h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'ui' }, h.admin)).toMatchObject({ written: true, changeSet: { conflicts: [] } })
	})

	it('refuses to write settings the target branch deleted while they are conflicted; taking the target version first, then initializing, recreates them (D230, 23 §4 item 2)', async () => {
		const h = await harness({ prepare: workTree => writeWorkspace(workTree, currentManifest()) })
		const opened = await h.changeSets.open(h.projectId, { title: '目標刪掉了' }, h.admin)
		const ours = await h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'api' }, h.admin)
		await pushToRemote(h.remote, async (workTree) => {
			await rm(join(workTree, '.specdesk'), { recursive: true, force: true })
			await writeFile(join(workTree, 'notes.md'), 'x')
		})
		await h.fetcher.fetchNow(h.projectId)
		const conflicted = await h.changeSets.get(h.projectId, opened.id, h.admin)
		expect(conflicted.conflicts).toEqual([{ path: 'workspace.json', kind: 'workspace', key: 'workspace' }])
		expect(await h.settings.readInChangeSet(h.projectId, opened.id, h.admin)).toMatchObject({ state: 'absent' })
		// 目標分支上沒有這個資源，就沒有目標版本的 revision 可以帶：不論帶什麼都拒絕。
		for (const options of [{}, { expectedRevision: ours.revision }]) {
			expect(await refusal(h.settings.configure(h.projectId, opened.id, { op: 'initialize' }, h.admin, options))).toMatchObject({ code: 'workspace.revision_conflict', message: expect.stringContaining('accept_target_version') })
			expect(await refusal(h.settings.configure(h.projectId, opened.id, { op: 'enable_module', module: 'api' }, h.admin, options))).toMatchObject({ code: 'workspace.revision_conflict' })
		}
		expect(await h.changeSets.get(h.projectId, opened.id, h.admin)).toMatchObject({ writeSequence: conflicted.writeSequence, conflicts: [{ path: 'workspace.json' }] })
		// 採用目標的版本是另一個明確的解決方式（照舊）；之後照一般的寫入重新建立。
		expect(await h.changeSets.acceptTarget(h.projectId, opened.id, { path: 'workspace.json' }, h.admin)).toMatchObject({ conflicts: [] })
		expect(await h.settings.configure(h.projectId, opened.id, { op: 'initialize' }, h.admin)).toMatchObject({ written: true, changeSet: { conflicts: [] } })
	})

	it('reads the settings that are merged on a branch, not a change set\'s unmerged edits; project-wide ones from the default branch, its override first (D166)', async () => {
		const h = await harness({ prepare: workTree => writeWorkspace(workTree, currentManifest()) })
		expect((await projects.projectState(h.projectId))?.phase).toBe('ready')
		git(h.remote.workTree, 'checkout', '-q', '-b', 'develop')
		const developCommit = await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest({ personalTokenElevatedPermissions: 'deny' })), 'develop')
		await h.fetcher.fetchNow(h.projectId)

		const opened = await h.changeSets.open(h.projectId, { title: '改核准規則' }, h.admin)
		await h.settings.configure(h.projectId, opened.id, { op: 'update', approvals: { allowSelfApproval: false } }, h.admin)
		// 目標分支上的版本（D166）：變更集裡的修改還沒 merge，不算。
		expect(await h.settings.readAt(h.projectId, { branch: 'main' })).toMatchObject({ state: 'valid', settings: { approvals: { allowSelfApproval: true } } })
		expect(await h.settings.readInChangeSet(h.projectId, opened.id, h.admin)).toMatchObject({ state: 'valid', settings: { approvals: { allowSelfApproval: false } } })
		expect(await h.settings.readAt(h.projectId, { commit: developCommit })).toMatchObject({ state: 'valid', commit: developCommit, settings: { personalTokenElevatedPermissions: 'deny' } })
		expect(await h.settings.readAt(h.projectId, { branch: 'nope' })).toEqual({ state: 'missing_ref', branch: 'nope' })
		expect(await h.settings.readAt(h.projectId, { branch: '../main' })).toEqual({ state: 'missing_ref', branch: '../main' })
		expect(await h.settings.readAt(h.projectId, { commit: 'HEAD' })).toEqual({ state: 'missing_ref', commit: 'HEAD' })
		// 只讀分支：`refs/remotes/origin/HEAD` 不是分支，`develop^` 這種 revision 寫法也不是。
		expect(await h.settings.readAt(h.projectId, { branch: 'HEAD' })).toEqual({ state: 'missing_ref', branch: 'HEAD' })
		expect(await h.settings.readAt(h.projectId, { branch: 'develop^' })).toEqual({ state: 'missing_ref', branch: 'develop^' })

		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'valid', branch: 'main', settings: { personalTokenElevatedPermissions: 'allow' } })
		// 專案預設分支的覆寫優先（D166）。
		await repositories.saveRepository(h.projectId, { defaultBranchOverride: 'develop' }, CLI)
		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'valid', branch: 'develop', settings: { personalTokenElevatedPermissions: 'deny' } })
	})

	it('opens new change sets on the default target branch the default branch\'s settings name (D21, D83, D166)', async () => {
		const h = await harness({ prepare: workTree => writeWorkspace(workTree, currentManifest()) })
		git(h.remote.workTree, 'checkout', '-q', '-b', 'develop')
		await pushToRemote(h.remote, workTree => writeFile(join(workTree, 'notes.md'), 'develop\n'), 'develop')
		const setting = await h.changeSets.open(h.projectId, { title: '預設目標改成 develop' }, h.admin)
		expect(setting.targetBranch).toBe('main')
		await h.settings.configure(h.projectId, setting.id, { op: 'update', branches: { defaultTarget: 'develop', longLived: ['main', 'develop'], changeSetTargets: ['develop'] } }, h.admin)
		await mergeByPush(h, setting.id)
		expect((await h.changeSets.open(h.projectId, { title: '之後的變更' }, h.admin)).targetBranch).toBe('develop')
		expect((await h.changeSets.open(h.projectId, { title: '明確指定', targetBranch: 'main' }, h.admin)).targetBranch).toBe('main')
		// 設定不合法時用 repo 的預設分支（預設目標分支的初始值，23 §2 第 1.6 點）。
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, { ...currentManifest(), extra: true }))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.changeSets.open(h.projectId, { title: '設定壞掉' }, h.admin)).targetBranch).toBe('main')
	})

	it('applies the Workspace personal token policy from the default branch, failing closed when it cannot be read (22 §1.2, D85, D166)', async () => {
		const h = await harness()
		const created = await h.tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + YEAR_MS, permissions: ['config.write', 'changeset.merge'] }, h.admin)
		const permissions = async () => {
			const checked = await h.tokens.recheck(created.token.id, h.projectId)
			return checked.ok ? checked.identity.permissions : []
		}
		// 未初始化：還沒有 Workspace 設定，Workspace 這一邊沒有禁止。
		expect(await h.settings.personalTokenPolicy(h.projectId)).toBe('allow')
		expect(await permissions()).toEqual(['config.write', 'changeset.merge'])

		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest({ personalTokenElevatedPermissions: 'deny' })))
		await h.fetcher.fetchNow(h.projectId)
		expect(await h.settings.personalTokenPolicy(h.projectId)).toBe('deny')
		// 既有 token 上不能授予 Agent token 的權限立即失效（22 §1.2）；新的個人 token 也帶不上。
		expect(await permissions()).toEqual(['config.write'])
		expect(await refusal(h.tokens.create(h.projectId, { name: 'CI 2', type: 'personal', expiresAt: Date.now() + YEAR_MS, permissions: ['changeset.merge'] }, h.admin))).toMatchObject({ code: 'token.policy_forbids' })

		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest({ personalTokenElevatedPermissions: 'allow' })))
		await h.fetcher.fetchNow(h.projectId)
		expect(await permissions()).toEqual(['config.write', 'changeset.merge'])

		// 設定不合法或讀不到時當成禁止（fail closed）。
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, { ...currentManifest(), personalTokenElevatedPermissions: 'allow', tokens: {} }))
		await h.fetcher.fetchNow(h.projectId)
		expect(await h.settings.personalTokenPolicy(h.projectId)).toBe('deny')
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest()))
		await h.fetcher.fetchNow(h.projectId)
		expect(await h.settings.personalTokenPolicy(h.projectId)).toBe('allow')
		await rm(h.layout.clone, { recursive: true, force: true })
		h.settings.invalidate(h.projectId)
		await expect(h.settings.projectSettings(h.projectId)).rejects.toMatchObject({ code: 'workspace.settings_unreadable' })
		expect(await h.settings.personalTokenPolicy(h.projectId)).toBe('deny')
		expect(await permissions()).toEqual(['config.write'])
	})

	it('answers the personal token policy without reading Git, so a check made while holding the git lock does not wait on a queued re-clone (lock order)', async () => {
		const h = await harness()
		const created = await h.tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + YEAR_MS, permissions: ['config.write', 'changeset.merge'] }, h.admin)
		let exclusiveRan = false
		let queued: Promise<void> | undefined
		const permissions = await h.gitLock.shared(h.projectId, async () => {
			// 例如變更集補齊時在 git 鎖的共用區段裡重新檢查寫入者的 token，同時有一次重新 clone 在排隊。
			queued = h.gitLock.exclusive(h.projectId, async () => { exclusiveRan = true })
			h.settings.invalidate(h.projectId)
			const checked = await h.tokens.recheck(created.token.id, h.projectId)
			return checked.ok ? checked.identity.permissions : []
		})
		await queued
		expect(exclusiveRan).toBe(true)
		// 重新讀完之前照舊用上一次的結果（未初始化：Workspace 這一邊沒有禁止）。
		expect(permissions).toEqual(['config.write', 'changeset.merge'])
	})

	it('answers deny while it knows nothing yet, reads in the background, and creating a token waits for the read (fail closed)', async () => {
		const h = await harness()
		const created = await h.tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + YEAR_MS, permissions: ['config.write', 'changeset.merge'] }, h.admin)
		// 新的服務實例（例如伺服器剛啟動）：還沒有讀過設定。
		const cold = createWorkspaceSettingsService({ projects: async () => projects, repositories: async () => repositories, changeSets: () => h.changeSets, lastValidSettings: async () => lastValidStore, dataDirectory: h.home, gitLock: h.gitLock })
		const coldTokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }), workspacePersonalTokenPolicy: (id, policyOptions) => cold.personalTokenPolicy(id, policyOptions) })
		const first = await coldTokens.recheck(created.token.id, h.projectId)
		expect(first.ok ? first.identity.permissions : []).toEqual(['config.write'])
		await cold.projectSettings(h.projectId)
		const second = await coldTokens.recheck(created.token.id, h.projectId)
		expect(second.ok ? second.identity.permissions : []).toEqual(['config.write', 'changeset.merge'])
		const coldAgain = createWorkspaceSettingsService({ projects: async () => projects, repositories: async () => repositories, changeSets: () => h.changeSets, lastValidSettings: async () => lastValidStore, dataDirectory: h.home, gitLock: h.gitLock })
		const waitingTokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }), workspacePersonalTokenPolicy: (id, policyOptions) => coldAgain.personalTokenPolicy(id, policyOptions) })
		expect((await waitingTokens.create(h.projectId, { name: 'CI 2', type: 'personal', expiresAt: Date.now() + YEAR_MS, permissions: ['changeset.merge'] }, h.admin)).token.permissions).toEqual(['changeset.merge'])
	})

	it('makes the next read wait for the re-read invalidate starts (P0-13 moving a remote-tracking branch itself)', async () => {
		const h = await harness()
		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'absent' })
		const commit = await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest()))
		git(h.clone, 'fetch', '-q', h.remote.path, '+refs/heads/*:refs/remotes/origin/*')
		h.settings.invalidate(h.projectId)
		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'valid', commit })
	})

	it('keeps the newest read when an older one finishes later', async () => {
		const gate: { hold?: Promise<void>; release?: () => void; reached?: () => void } = {}
		const reached = new Promise<void>((resolve) => { gate.reached = resolve })
		gate.hold = new Promise<void>((resolve) => { gate.release = resolve })
		const h = await harness({ afterRefreshRead: async (_id, read) => {
			if (read.state !== 'absent' || !gate.reached) return
			const signal = gate.reached
			gate.reached = undefined
			signal()
			await gate.hold
		} })
		// 第一次讀到移動之前的分支（沒有 Workspace），停在寫進快取之前。
		const older = h.settings.projectSettings(h.projectId)
		await reached
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest()))
		git(h.clone, 'fetch', '-q', h.remote.path, '+refs/heads/*:refs/remotes/origin/*')
		h.settings.invalidate(h.projectId)
		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'valid' })
		gate.release!()
		expect(await older).toMatchObject({ state: 'absent' })
		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'valid' })
	})

	it('notices a moved remote-tracking branch without invalidate when checking for initialization (fresh read)', async () => {
		const h = await harness()
		expect(await h.settings.projectSettings(h.projectId)).toMatchObject({ state: 'absent' })
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest()))
		git(h.clone, 'fetch', '-q', h.remote.path, '+refs/heads/*:refs/remotes/origin/*')
		expect(await h.settings.detectInitialized(h.projectId)).toBe(true)
		expect((await projects.projectState(h.projectId))?.phase).toBe('ready')
	})

	it('treats a ready project whose default branch lost its Workspace as invalid settings: personal tokens denied, flagged, no way back to uninitialized (23 §2, D166, D181)', async () => {
		const h = await harness({ prepare: workTree => writeWorkspace(workTree, currentManifest()) })
		const created = await h.tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + YEAR_MS, permissions: ['config.write', 'changeset.merge'] }, h.admin)
		await pushToRemote(h.remote, async (workTree) => {
			await rm(join(workTree, '.specdesk'), { recursive: true, force: true })
			await writeFile(join(workTree, 'notes.md'), 'x')
		})
		await h.fetcher.fetchNow(h.projectId)
		expect((await projects.projectState(h.projectId))?.phase).toBe('ready')
		expect(await h.settings.personalTokenPolicy(h.projectId)).toBe('deny')
		const checked = await h.tokens.recheck(created.token.id, h.projectId)
		expect(checked.ok ? checked.identity.permissions : []).toEqual(['config.write'])
		expect((await h.settings.view(h.projectId, h.admin)).read).toMatchObject({ state: 'invalid', diagnostics: [expect.objectContaining({ code: 'workspace.missing' })] })
	})

	it('tells the token service when the effective policy changes, so open streams and leases are checked at once (22 §1.2)', async () => {
		const h = await harness({ prepare: workTree => writeWorkspace(workTree, currentManifest()) })
		await h.settings.projectSettings(h.projectId)
		const events: string[] = []
		const stop = h.tokens.onChange(change => events.push(change.projectId))
		h.policyChanges.splice(0)
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest({ personalTokenElevatedPermissions: 'deny' })))
		await h.fetcher.fetchNow(h.projectId)
		expect(h.policyChanges).toEqual([h.projectId])
		expect(events).toContain(h.projectId)
		// 政策沒有改變的 fetch 不通知。
		await pushToRemote(h.remote, workTree => writeFile(join(workTree, 'notes.md'), 'x'))
		await h.fetcher.fetchNow(h.projectId)
		expect(h.policyChanges).toEqual([h.projectId])
		stop()
	})

	it('re-reads the policy after a re-clone (23 §6)', async () => {
		const h = await harness({ prepare: workTree => writeWorkspace(workTree, currentManifest({ personalTokenElevatedPermissions: 'deny' })) })
		expect(await h.settings.personalTokenPolicy(h.projectId, { wait: true })).toBe('deny')
		await pushToRemote(h.remote, workTree => writeWorkspace(workTree, currentManifest({ personalTokenElevatedPermissions: 'allow' })))
		await rm(h.layout.clone, { recursive: true, force: true })
		expect(await h.fetcher.fetchNow(h.projectId)).toEqual({ fetched: true, recloned: true })
		expect(await h.settings.personalTokenPolicy(h.projectId)).toBe('allow')
	})

	it('no longer takes the Partition changes D475 removed: refused before anything is written, saying why (D475 (7))', async () => {
		const h = await harness()
		const opened = await h.changeSets.open(h.projectId, { title: '初始化' }, h.admin)
		const removed = [{ op: 'add_partition', name: '後台' }, { op: 'rename_partition', partitionId: '01936b3e-7d2a-7c4e-8f00-0000000000aa', name: 'x' }, { op: 'remove_partition', partitionId: '01936b3e-7d2a-7c4e-8f00-0000000000aa' }]
		const refuseAll = async () => {
			for (const change of removed) {
				const refused = await refusal(h.settings.configure(h.projectId, opened.id, change as never, h.admin))
				expect(refused, change.op).toMatchObject({ code: 'workspace.invalid_change', message: expect.stringContaining(`"${change.op}" is no longer a Workspace settings change`) })
			}
		}
		// 還沒初始化時也是同一個拒絕（不是 `workspace.not_initialized`）。
		await refuseAll()
		const initialized = await h.settings.configure(h.projectId, opened.id, { op: 'initialize' }, h.admin)
		await refuseAll()
		expect(await h.changeSets.get(h.projectId, opened.id, h.admin)).toMatchObject({ writeSequence: 1, headCommit: initialized.changeSet.headCommit })
	})

	it('reads a Workspace that still carries partitions as invalid (workspace.unknown_field), and a replacement in a change set repairs it (D475 (8), D481, spec-migration-record §4.8)', async () => {
		const legacy = currentManifest({ partitions: { '01936b3e-7d2a-7c4e-8f00-000000000001': { name: 'default' } } })
		const h = await harness({ prepare: workTree => writeWorkspace(workTree, legacy) })
		await h.fetcher.fetchNow(h.projectId)
		const unknown = expect.objectContaining({ code: 'workspace.unknown_field', path: '/partitions' })
		expect(await h.settings.view(h.projectId, h.admin)).toMatchObject({ read: { state: 'invalid', diagnostics: [unknown] } })
		const opened = await h.changeSets.open(h.projectId, { title: '拿掉 partitions' }, h.admin)
		expect(await h.settings.readInChangeSet(h.projectId, opened.id, h.admin)).toMatchObject({ state: 'invalid', diagnostics: [unknown] })
		expect(await refusal(h.settings.configure(h.projectId, opened.id, { op: 'disable_module', module: 'ui' }, h.admin))).toMatchObject({ code: 'workspace.invalid_settings', diagnostics: [unknown] })
		const { schemaVersion: _version, ...settings } = currentManifest() as Record<string, unknown>
		void _version
		const written = await h.settings.configure(h.projectId, opened.id, { op: 'replace', settings: settings as never }, h.admin)
		expect(JSON.parse(git(h.clone, 'show', `${written.changeSet.headCommit}:.specdesk/workspace.json`))).toEqual(currentManifest())
		const merged = await mergeByPush(h, opened.id)
		expect(await h.settings.view(h.projectId, h.admin)).toMatchObject({ read: { state: 'valid', commit: merged }, warnings: [] })
	})

	it('refuses Workspace configuration while the credentials have failed (29 §8, D197)', async () => {
		const h = await harness()
		const opened = await h.changeSets.open(h.projectId, { title: '初始化' }, h.admin)
		await projects.setCredentialsFailed(h.projectId, true, CLI, 'auth')
		expect(await refusal(h.settings.configure(h.projectId, opened.id, { op: 'initialize' }, h.admin))).toMatchObject({ code: 'project.credentials_invalid' })
		// 讀取照常（`config.read`）。
		expect(await h.settings.view(h.projectId, h.admin)).toMatchObject({ phase: 'uninitialized' })
	})

	it('refuses an initialization change set on another branch while uninitialized (23 §2.1.6), and content writes stay closed (29 §8)', async () => {
		const h = await harness()
		git(h.remote.workTree, 'checkout', '-q', '-b', 'other')
		await pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'other.txt'), 'x'), 'other')
		await h.fetcher.fetchNow(h.projectId)
		expect(await refusal(h.changeSets.open(h.projectId, { title: 'x', targetBranch: 'other' }, h.admin))).toMatchObject({ code: 'change_set.invalid_target' })
		const opened = await h.changeSets.open(h.projectId, { title: '初始化' }, h.admin)
		await h.settings.configure(h.projectId, opened.id, { op: 'initialize' }, h.admin)
		const ux = await member(h.projectId, ['ux'])
		expect(await refusal(h.changeSets.write(h.projectId, opened.id, ux, { categories: ['ui'], run: async () => {} }))).toMatchObject({ code: 'project.uninitialized' })
	})
})
