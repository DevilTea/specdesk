import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import type { FileNativePersistence } from '../src/persistence/file-native'
import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import { ApprovalError, ApprovalStore, type ApprovalSettings } from '../src/platform/change-sets/approvals'
import { ChangeSetError, ChangeSetStore, deleteProjectChangeSetRows } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectStateError } from '../src/platform/projects/state'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { deleteProjectLastValidSettingsRows, LastValidSettingsStore } from '../src/platform/workspace/last-valid-settings'
import { createApprovalService, workspaceApprovalRules, type ApprovalService } from '../src/server/projects/approvals'
import { createChangeSetService, type ChangeSetService, type ChangeSetServiceOptions } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createWorkspaceSettingsService } from '../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project, type BareRepository } from './support/g0'
import { git, makeDirectoryOutsideGit } from './support/git'
import { deferred } from './support/storage-project'
import { renameTestNote, TEST_NOTES, writeTestNote } from './support/test-resource'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { currentManifest, settingsMarked, writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-12，docs/plan/phase-0.md）：「核准帶的寫入序號不符就拒絕；一人多職勾兩個職責能滿足兩個條件」。其他行為照 RFC：
// - 22 §2.1、D124、D177：以職責身分核准、計數、「不同的人」開關、merge 時用當下的職責和權限重新計算；核准之後又寫入就作廢。
// - D166：核准規則以目標分支上的版本為準（規則來源收到變更集的目標分支）；D173：解析不到的職責改成權限條件。
// - D23、D178、D85：設定成嚴格時，作者（依分類；token 寫的算擁有者寫的）對自己寫的分類的核准不算；`*` 算作每個分類的作者
//   （23 §3 第 7 點〔推得：D184〕）。
// - 23 §3 第 8 點、D182：核准同時比對寫入序號和目標世代；改目標讓核准作廢；沒有衝突的同步不加寫入序號，核准還在。
// - D132、D145：只有標成可以審查之後才能核准。22 §1.2、§2：Agent token 不能核准；個人 token 可以，記成 `via personal-token`；
//   政策禁止個人 token 帶核准權限時，既有的權限立即失效。
// - 29 §8、D197：認證失效和封存時暫停核准；未初始化的專案開放初始化變更集的核准。
// - 22 §4：核准、撤回和作廢都記進操作紀錄（和資料變更同一個交易）。
// SQLite 和 PostgreSQL 跑同一份。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

const WORKSPACE = async (workTree: string) => {
	await writeCurrentWorkspace(join(workTree, '.specdesk'))
	await writeTestNote(join(workTree, '.specdesk'))
}
const CLI: ProjectActor = { kind: 'cli', label: 'test' }
type Account = Extract<ProjectActor, { kind: 'account' }>

async function setLocale(engine: FileNativePersistence, locale: string): Promise<void> {
	const current = (await engine.workspace.read('workspace'))!
	const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, ...settingsMarked(locale) } as WorkspaceManifest })
	if (!result.ok) throw new Error('revision conflict')
}

function pushToRemote(remote: BareRepository, mutate: (workTree: string) => void, branch = 'main'): string {
	git(remote.workTree, 'checkout', '-q', branch)
	mutate(remote.workTree)
	git(remote.workTree, 'add', '-A')
	git(remote.workTree, 'commit', '-q', '-m', 'upstream change')
	git(remote.workTree, 'push', '-q', 'origin', branch)
	return git(remote.workTree, 'rev-parse', 'HEAD').trim()
}

describe.each(TEST_DATABASE_KINDS)('change set approvals on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
	let tokens: TokenService
	let keyring: SecretKeyring
	let base: string
	const policy = { elevated: 'allow' as 'allow' | 'deny' }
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
		tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: policy.elevated }) })
		base = await makeDirectoryOutsideGit('specdesk-approvals-')
	})

	afterEach(async () => {
		policy.elevated = 'allow'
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

	async function refusal(promise: Promise<unknown>): Promise<ChangeSetError | ProjectError | ProjectStateError | ApprovalError> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof ChangeSetError || error instanceof ProjectError || error instanceof ProjectStateError || error instanceof ApprovalError) return error
			throw error
		}
		throw new Error('expected a refusal')
	}

	type Harness = Awaited<ReturnType<typeof harness>>

	/** 走完 G0 的專案，加上和伺服器 runtime 一樣接起來的變更集、核准服務和定期 fetch。`rules` 是目標分支上的核准規則。 */
	async function harness(options: Readonly<{ prepare?: (workTree: string) => Promise<unknown>; service?: Partial<ChangeSetServiceOptions>; realRules?: boolean }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: options.prepare ?? WORKSPACE })
		cleanups.push(remote.dispose)
		const g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote })
		const writeGate = createProjectWriteGate()
		const gitLock = createProjectGitLock()
		const holder: { service?: ChangeSetService } = {}
		const registry = createProjectRuntimeRegistry({
			engine: { collections: [TEST_NOTES] },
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
			onFetched: id => holder.service!.afterFetch(id),
			onRecloned: async (id) => {
				await registry.unload(id)
				await holder.service!.afterReclone(id)
			},
		})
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
			...options.service,
		})
		holder.service = service
		const lastValidStore = new LastValidSettingsStore({ db: database.db })
		const workspaceSettings = createWorkspaceSettingsService({ projects: async () => projects, repositories: async () => repositories, changeSets: () => service, lastValidSettings: async () => lastValidStore, dataDirectory: home, gitLock })
		const workspaceRules = workspaceApprovalRules(workspaceSettings)
		const rules: { value: ApprovalSettings | undefined | Error; calls: string[] } = { value: undefined, calls: [] }
		// 核准服務要變更集的鎖時通知測試（確認核准在鎖裡進行，不靠時間）。
		const lockRequests: { onRequest?: (id: string) => void } = {}
		const watched: ChangeSetService = { ...service, withChangeSetLock: (projectId, id, run) => {
			lockRequests.onRequest?.(id)
			return service.withChangeSetLock(projectId, id, run)
		} }
		const approvals: ApprovalService = createApprovalService({
			projects: async () => projects,
			changeSets: async () => store,
			approvals: async () => approvalStore,
			tokens: async () => tokens,
			changeSetService: () => watched,
			writeGate,
			rules: async (projectId, targetBranch) => {
				rules.calls.push(`${projectId}:${targetBranch}`)
				// `realRules`：和伺服器一樣讀目標分支上的 Workspace 設定（P0-15）；其他測試用 `rules.value` 直接給規則。
				if (options.realRules) return workspaceRules(projectId, targetBranch)
				if (rules.value instanceof Error) throw rules.value
				return rules.value
			},
		})
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry, dataDirectory: home, writeGate, hooks: { deleteTables: [deleteProjectChangeSetRows, deleteProjectLastValidSettingsRows] } })
		cleanups.push(async () => {
			await fetcher.close()
			await service.close()
			await registry.close()
		})
		return { ...g0, home, admin, service, workspaceSettings, approvals, rules, lockRequests, registry, fetcher, lifecycle }
	}

	/** 專案裡加一位成員，給他這些職責（ID）。 */
	async function memberWith(projectId: string, roleIds: readonly string[]): Promise<Account> {
		const actor = await account()
		await projects.addMember(projectId, { accountId: actor.accountId, roleIds }, CLI)
		return actor
	}

	async function templateRole(projectId: string, template: string): Promise<string> {
		return (await projects.listRoles(projectId, CLI)).find(role => role.template === template)!.id
	}

	async function role(projectId: string, name: string, permissions: readonly string[]): Promise<string> {
		return (await projects.createRole(projectId, { name, permissions }, CLI)).id
	}

	/** 開一個變更集、寫一次 Workspace 配置（`config`）、標成可以審查。 */
	async function readyChangeSet(h: Harness, actor: ProjectActor = h.admin) {
		const opened = await h.service.open(h.projectId, { title: '核准測試' }, actor)
		const written = await h.service.write(h.projectId, opened.id, actor, { categories: ['config'], run: engine => setLocale(engine, 'zh-TW') })
		await h.service.markReady(h.projectId, opened.id, actor)
		return written.changeSet
	}

	/** 在變更集的 worktree commit 一次寫入並移動 ref，但不記進資料庫（寫入 commit 之後崩潰的情形）。回傳新的 head。 */
	function commitUnrecordedWrite(h: Harness, changeSetId: string, locale: string): string {
		const worktree = join(projectDataLayout(h.home, h.projectId).worktrees, changeSetId)
		const path = join(worktree, '.specdesk', 'workspace.json')
		const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
		writeFileSync(path, `${JSON.stringify({ ...manifest, ...settingsMarked(locale) }, null, '\t')}\n`)
		git(worktree, 'add', '-A')
		git(worktree, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'unrecorded write')
		const head = git(worktree, 'rev-parse', 'HEAD').trim()
		git(h.clone, 'update-ref', `refs/specdesk/change-sets/${changeSetId}`, head)
		return head
	}

	function quietly<T>(work: () => Promise<T>): Promise<T> {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		return work().finally(() => warn.mockRestore())
	}

	async function auditActions(projectId: string, changeSetId: string): Promise<string[]> {
		return (await listAudit(database.db, { scope: 'project', projectId, targetId: changeSetId, limit: 1000 })).map(event => event.action).reverse()
	}

	it('refuses an approval that carries a mismatched write sequence and records a matching one (acceptance; 23 §3, D182)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		expect(changeSet.writeSequence).toBe(1)
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 0, targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'approval.stale' })
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 1, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'approval.stale' })
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: '1', targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'approval.invalid_input' })
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [] }, reviewer))).toMatchObject({ code: 'approval.invalid_input' })
		expect((await approvalStore.list(changeSet.id))).toEqual([])
		const { approval, evaluation } = await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		expect(approval).toMatchObject({ accountId: reviewer.accountId, via: '', writeSequence: 1, targetGeneration: 0, current: true, roles: [{ roleId: settings, roleName: '專案設定', categories: ['config'] }] })
		expect(evaluation).toMatchObject({ satisfied: true, changedCategories: ['config'], rules: { source: 'default', selfApproval: 'allow', distinctApprovers: false } })
		expect(await auditActions(h.projectId, changeSet.id)).toContain('change_set.approved')
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId, targetId: changeSet.id })).find(item => item.action === 'change_set.approved')!
		expect(event).toMatchObject({ actor: { accountId: reviewer.accountId }, details: { sequence: 1, targetGeneration: 0, roles: [settings], roleNames: ['專案設定'], categories: ['config'], replaced: false } })
		// 規則來源收到的是變更集的目標分支（D166）。
		expect(h.rules.calls).toContain(`${h.projectId}:main`)
	})

	it('refuses a stale approval in the storing transaction too, not only before it (23 §3, D182)', async () => {
		const h = await harness()
		const reviewer = await account()
		const changeSet = await readyChangeSet(h)
		const input = { accountId: reviewer.accountId, via: '' as const, displayName: 'R', writeSequence: 0, targetGeneration: 0, roles: [], categories: [] }
		expect(await refusal(approvalStore.approve(h.projectId, changeSet.id, input, reviewer))).toMatchObject({ code: 'approval.stale' })
		expect(await refusal(approvalStore.approve(h.projectId, changeSet.id, { ...input, writeSequence: 1, targetGeneration: 1 }, reviewer))).toMatchObject({ code: 'approval.stale' })
		const draft = await h.service.open(h.projectId, { title: 'draft' }, h.admin)
		expect(await refusal(approvalStore.approve(h.projectId, draft.id, input, reviewer))).toMatchObject({ code: 'approval.draft' })
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		await approvalStore.approve(h.projectId, changeSet.id, { ...input, writeSequence: 1 }, reviewer)
		expect(await approvalStore.list(changeSet.id)).toHaveLength(1)
	})

	it('lets one person holding two roles tick both and satisfy two conditions (acceptance; D177)', async () => {
		const h = await harness()
		const backend = await role(h.projectId, '設定後端', ['config.approve'])
		const frontend = await role(h.projectId, '設定前端', ['config.approve'])
		h.rules.value = { categories: { config: [{ count: 1, roleId: backend }, { count: 1, roleId: frontend }] } }
		const both = await memberWith(h.projectId, [backend, frontend])
		const changeSet = await readyChangeSet(h)
		const first = await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [backend] }, both)
		expect(first.evaluation.satisfied).toBe(false)
		expect(first.evaluation.categories[0]!.conditions.map(condition => condition.satisfied)).toEqual([true, false])
		// 再核准一次取代原本的核准（同一個人只有一份）。
		const second = await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [backend, frontend] }, both)
		expect(second.evaluation.satisfied).toBe(true)
		expect(second.evaluation.approvals).toHaveLength(1)
		const merge = await h.approvals.evaluateForMerge(h.projectId, changeSet.id)
		expect(merge.satisfied).toBe(true)
		expect(merge.approvedBy.map(entry => [entry.roleName, entry.categories])).toEqual([['設定前端', ['config']], ['設定後端', ['config']]])
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId, targetId: changeSet.id })).find(event => event.action === 'change_set.approved')?.details).toMatchObject({ replaced: true })
		// 開關打開：同一分類的兩個條件要由不同的人滿足（D177）。
		h.rules.value = { distinctApprovers: true, categories: { config: [{ count: 1, roleId: backend }, { count: 1, roleId: frontend }] } }
		expect((await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).satisfied).toBe(false)
		const other = await memberWith(h.projectId, [frontend])
		expect((await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [frontend] }, other)).evaluation.satisfied).toBe(true)
	})

	it('voids every approval when the change set is written again, in the same transaction; a sync without conflicts keeps them (D124, D182, D133)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		// 目標分支前進、改到 Workspace 以外的檔案：沒有衝突的同步不加寫入序號（D133、D182），核准還在。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'code change\n'))
		const synced = await h.service.sync(h.projectId, changeSet.id, h.admin)
		expect(synced.writeSequence).toBe(1)
		expect(synced.baseCommit).not.toBe(changeSet.baseCommit)
		expect(await approvalStore.list(changeSet.id)).toHaveLength(1)
		expect((await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).satisfied).toBe(true)
		// 又寫入：核准全部作廢，記進操作紀錄。
		await h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setLocale(engine, 'ja-JP') })
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		const voided = (await listAudit(database.db, { scope: 'project', projectId: h.projectId, targetId: changeSet.id })).find(event => event.action === 'change_set.approvals_invalidated')!
		expect(voided).toMatchObject({ actor: { accountId: h.admin.accountId }, details: { reason: 'written', approvers: [reviewer.accountId], sequence: 2, targetGeneration: 0 } })
		const status = await h.approvals.status(h.projectId, changeSet.id, reviewer)
		expect(status).toMatchObject({ satisfied: false, writeSequence: 2, approvals: [] })
		// 寫入之前的序號已經不能用了。
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'approval.stale' })
	})

	it('refuses an approval when the change set was retargeted after it was reviewed, and retargeting voids approvals (23 §3, D182)', async () => {
		const h = await harness()
		git(h.remote.workTree, 'checkout', '-q', '-b', 'release')
		git(h.remote.workTree, 'push', '-q', 'origin', 'release')
		git(h.remote.workTree, 'checkout', '-q', 'main')
		await h.fetcher.fetchNow(h.projectId)
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		const retargeted = await h.service.retarget(h.projectId, changeSet.id, { targetBranch: 'release' }, h.admin)
		expect(retargeted).toMatchObject({ targetBranch: 'release', targetGeneration: 1, writeSequence: 1 })
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId, targetId: changeSet.id })).find(event => event.action === 'change_set.approvals_invalidated')?.details).toMatchObject({ reason: 'retargeted', targetGeneration: 1 })
		// 審查人看到的是改目標之前的版本（寫入序號一樣，目標世代不同）。
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'approval.stale' })
		const again = await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 1, roleIds: [settings] }, reviewer)
		expect(again.evaluation.satisfied).toBe(true)
		// 規則照新的目標分支讀（D166）。
		expect(h.rules.calls.at(-1)).toBe(`${h.projectId}:release`)
	})

	it('approves only ready change sets, as held roles, with an approve permission; Agent tokens never; non-members see nothing (D145, D177, 22 §1.2)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const writer = await role(h.projectId, '只能寫設定', ['config.write'])
		const reviewer = await memberWith(h.projectId, [settings])
		const draft = await h.service.open(h.projectId, { title: '草稿' }, h.admin)
		await h.service.write(h.projectId, draft.id, h.admin, { categories: ['config'], run: engine => setLocale(engine, 'zh-TW') })
		expect(await refusal(h.approvals.approve(h.projectId, draft.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'approval.draft' })
		// 草稿先拒絕，不先回報其他問題（例如沒有權限）。
		const noApprove = await memberWith(h.projectId, [writer])
		expect(await refusal(h.approvals.approve(h.projectId, draft.id, { writeSequence: 1, targetGeneration: 0, roleIds: [writer] }, noApprove))).toMatchObject({ code: 'approval.draft' })
		const changeSet = await readyChangeSet(h)
		// 過時的核准先拒絕，不照目前的內容判斷其他問題。
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 0, targetGeneration: 0, roleIds: [writer] }, noApprove))).toMatchObject({ code: 'approval.stale' })
		// 沒有任何改到的分類的核准權限。
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [writer] }, noApprove))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['config.approve'] })
		// 勾了自己沒有的職責。
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings, writer] }, reviewer))).toMatchObject({ code: 'approval.role_not_held' })
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: ['0193a1b2-0000-7000-8000-000000000000'] }, reviewer))).toMatchObject({ code: 'approval.role_not_held' })
		// 勾了一個不會算進任何分類的職責（自己擁有，但沒有改到的分類的核准權限）。
		const both = await memberWith(h.projectId, [settings, writer])
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings, writer] }, both))).toMatchObject({ code: 'approval.role_not_applicable' })
		// Agent token：即使擁有者有核准權限也不行（22 §1.2）。
		const created = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['config.write'] }, reviewer)
		const viaAgent: ProjectActor = { kind: 'account', accountId: reviewer.accountId, via: { tokenId: created.token.id, projectId: h.projectId, permissions: ['config.write'] } }
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, viaAgent))).toMatchObject({ code: 'approval.agent_token' })
		expect(await refusal(h.approvals.withdraw(h.projectId, changeSet.id, viaAgent))).toMatchObject({ code: 'approval.agent_token' })
		// 不是成員：找不到專案（不能拿來探測），先於輸入檢查。
		const stranger = await account()
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 'x', targetGeneration: 0, roleIds: [] }, stranger))).toMatchObject({ code: 'project.not_found' })
		expect(await refusal(h.approvals.status(h.projectId, changeSet.id, stranger))).toMatchObject({ code: 'project.not_found' })
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, CLI))).toMatchObject({ code: 'project.not_found' })
		// 沒有核准落地。
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		expect(await approvalStore.list(draft.id)).toEqual([])
		// 放棄之後不能核准。
		await h.service.abandon(h.projectId, changeSet.id, h.admin)
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'change_set.closed' })
	})

	it('does not count an author\'s approval for what they wrote when self-approval is off; a token\'s writes count as its owner\'s (D23, D178, D85)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		// 管理者透過自己的 Agent token 寫入（D85：算擁有者寫的）。
		const created = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['config.write'] }, h.admin)
		const agent: ProjectActor = { kind: 'account', accountId: h.admin.accountId, via: { tokenId: created.token.id, projectId: h.projectId, permissions: ['config.write'] } }
		const changeSet = await readyChangeSet(h, agent)
		// 預設允許：作者可以核准自己的變更（D23）。
		expect((await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, h.admin)).evaluation.satisfied).toBe(true)
		h.rules.value = { selfApproval: 'deny' }
		const evaluation = await h.approvals.evaluateForMerge(h.projectId, changeSet.id)
		expect(evaluation).toMatchObject({ satisfied: false, approvals: [{ roles: [{ categories: [], selfAuthored: ['config'], reason: 'self_authored' }] }] })
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, h.admin))).toMatchObject({ code: 'approval.self_approval' })
		const reviewer = await memberWith(h.projectId, [settings])
		expect((await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)).evaluation.satisfied).toBe(true)
	})

	it('counts writers restored without categories as authors of every changed category (23 §3, D184, D178)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		await store.recordAuthors(changeSet.id, { accountId: reviewer.accountId, displayName: 'R', via: '' }, ['*'])
		h.rules.value = { selfApproval: 'deny' }
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'approval.self_approval' })
	})

	it('recomputes at merge with current roles: a renamed role keeps its old name in the trailer; a removed or deleted role, or a removed member, stops counting (D177, D173)', async () => {
		const h = await harness()
		const approver = await role(h.projectId, '設定審查', ['config.approve'])
		const reviewer = await memberWith(h.projectId, [approver])
		const changeSet = await readyChangeSet(h)
		h.rules.value = { categories: { config: [{ count: 1, roleId: approver }] } }
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [approver] }, reviewer)
		await projects.updateRole(h.projectId, approver, { name: '設定審查人' }, CLI)
		const renamed = await h.approvals.evaluateForMerge(h.projectId, changeSet.id)
		expect(renamed.satisfied).toBe(true)
		expect(renamed.approvedBy[0]).toMatchObject({ roleName: '設定審查' })
		expect(renamed.approvals[0]!.roles[0]).toMatchObject({ roleName: '設定審查', currentRoleName: '設定審查人' })
		// 職責被拿掉。
		await projects.setMemberRoles(h.projectId, reviewer.accountId, [], CLI)
		expect(await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).toMatchObject({ satisfied: false, approvals: [{ roles: [{ reason: 'role_not_held' }] }] })
		// 職責被刪掉：核准不算；規則裡引用它的條件改成「1 位有 config 核准權限的人」並提示修改（D173）。
		const settings = await templateRole(h.projectId, 'project-settings')
		await projects.setMemberRoles(h.projectId, reviewer.accountId, [approver, settings], CLI)
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [approver] }, reviewer)
		await projects.deleteRole(h.projectId, approver, CLI)
		const deleted = await h.approvals.evaluateForMerge(h.projectId, changeSet.id)
		expect(deleted).toMatchObject({ satisfied: false, approvals: [{ roles: [{ reason: 'role_deleted', currentRoleName: null }] }] })
		expect(deleted.categories[0]!.conditions[0]).toMatchObject({ kind: 'permission', unresolvedRoleId: approver, count: 1 })
		expect(deleted.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining(['approval.rule_needs_fix', 'approval.category_unsatisfied']))
		// 用其他有 config 核准權限的職責核准，就能滿足改成權限條件的規則（修正規則的變更集不會卡死，D173）。
		expect((await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)).evaluation.satisfied).toBe(true)
		// 核准之後被移出專案：核准刪掉（見下一個測試）。
		await projects.removeMember(h.projectId, reviewer.accountId, CLI)
		expect(await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).toMatchObject({ satisfied: false, approvals: [] })
	})

	it('deletes the approvals of a member who is removed or whose account is deactivated; re-adding or restoring does not bring them back (〔推得：D123、D177〕)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const other = await memberWith(h.projectId, [settings])
		const first = await readyChangeSet(h)
		const second = await readyChangeSet(h)
		for (const changeSet of [first, second]) await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		await h.approvals.approve(h.projectId, first.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, other)
		await projects.removeMember(h.projectId, reviewer.accountId, CLI)
		expect((await approvalStore.list(first.id)).map(item => item.accountId)).toEqual([other.accountId])
		expect(await approvalStore.list(second.id)).toEqual([])
		const voided = (await listAudit(database.db, { scope: 'project', projectId: h.projectId, limit: 1000 })).filter(event => event.action === 'change_set.approvals_invalidated')
		expect(voided.map(event => [event.target?.id, event.details?.reason, event.details?.approvers]).sort()).toEqual([[first.id, 'member_removed', [reviewer.accountId]], [second.id, 'member_removed', [reviewer.accountId]]].sort())
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId, limit: 1000 })).find(event => event.action === 'project.member_removed')?.details).toMatchObject({ removedApprovals: expect.arrayContaining([expect.any(String)]) })
		// 重新加入：之前的核准不會回來。
		await projects.addMember(h.projectId, { accountId: reviewer.accountId, roleIds: [settings] }, CLI)
		expect(await h.approvals.evaluateForMerge(h.projectId, second.id)).toMatchObject({ satisfied: false, approvals: [], approvedBy: [] })

		// 帳號停用：在每個專案的核准都刪掉；恢復之後也不會回來。
		await h.approvals.approve(h.projectId, second.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		await accounts.deactivate(reviewer.accountId, { kind: 'system' })
		expect(await approvalStore.list(second.id)).toEqual([])
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId, targetId: second.id, limit: 1000 })).find(event => event.action === 'change_set.approvals_invalidated' && event.details?.reason === 'account_deactivated')).toBeDefined()
		await accounts.restore(reviewer.accountId, { kind: 'system' })
		expect(await h.approvals.evaluateForMerge(h.projectId, second.id)).toMatchObject({ satisfied: false, approvals: [] })
		// 另一位成員的核准不受影響。
		expect((await approvalStore.list(first.id)).map(item => item.accountId)).toEqual([other.accountId])
	}, 30_000)

	it('does not count an approval row whose approver is not a member, even if one is left behind', async () => {
		const h = await harness()
		const changeSet = await readyChangeSet(h)
		const settings = await templateRole(h.projectId, 'project-settings')
		const stranger = await account()
		// 例如資料庫從比較舊的備份還原：核准還在、成員關係已經沒有了。
		await approvalStore.approve(h.projectId, changeSet.id, { accountId: stranger.accountId, via: '', displayName: 'S', writeSequence: 1, targetGeneration: 0, roles: [{ roleId: settings, roleName: '專案設定' }], categories: ['config'] }, stranger)
		expect(await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).toMatchObject({ satisfied: false, approvals: [{ roles: [{ reason: 'not_member' }] }] })
	})

	it('refreshes an interrupted write before approving, and does not pass the merge evaluation while the Git ref is ahead of the record (D182)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		expect((await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).satisfied).toBe(true)
		// 寫入已經 commit、ref 也移動了，資料庫還沒記到（崩潰的情形）。
		const unrecorded = commitUnrecordedWrite(h, changeSet.id, 'fr-FR')
		expect((await store.get(h.projectId, changeSet.id))?.headCommit).not.toBe(unrecorded)
		const ahead = await h.approvals.evaluateForMerge(h.projectId, changeSet.id)
		expect(ahead.satisfied).toBe(false)
		expect(ahead.diagnostics.map(item => item.code)).toContain('approval.not_reconciled')
		// 核准前先照 Git 補齊：寫入序號加一、既有的核准作廢，看過舊版本的核准過時。
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'approval.stale' })
		const repaired = (await store.get(h.projectId, changeSet.id))!
		expect(repaired).toMatchObject({ writeSequence: 2, headCommit: unrecorded })
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId, targetId: changeSet.id, limit: 1000 })).find(event => event.action === 'change_set.approvals_invalidated')?.details).toMatchObject({ reason: 'recovered' })
		expect((await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 2, targetGeneration: 0, roleIds: [settings] }, reviewer)).evaluation.satisfied).toBe(true)
	}, 30_000)

	it.each(['accept-target', 'rewrite'] as const)('keeps approvals through a conflicting sync, and voids them when the conflict is resolved (%s; 23 §4, D133, D182)', async (resolve) => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const conflicting = (workTree: string) => {
			const path = join(workTree, '.specdesk', 'workspace.json')
			const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
			writeFileSync(path, `${JSON.stringify({ ...manifest, ...settingsMarked(`de-${randomBytes(2).toString('hex')}`) }, null, '\t')}\n`)
		}
		const changeSet = await readyChangeSet(h)
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		const ours = await h.workspaceSettings.readInChangeSet(h.projectId, changeSet.id, h.admin)
		const oursRevision = ours.state === 'valid' ? ours.revision : ''
		expect(oursRevision).not.toBe('')
		pushToRemote(h.remote, conflicting)
		const synced = await h.service.sync(h.projectId, changeSet.id, h.admin)
		// 有衝突的同步不加寫入序號（D182），核准還在；衝突要解掉才能 merge（P0-13）。
		expect(synced.conflicts.map(conflict => conflict.path)).toEqual(['workspace.json'])
		expect(synced.writeSequence).toBe(1)
		expect(await approvalStore.list(changeSet.id)).toHaveLength(1)
		// 寫入衝突中的資源時沒帶 expectedRevision 或帶我方的舊 revision 都被拒（D230）：不算寫入，核准照樣留著。
		for (const options of [{}, { expectedRevision: oursRevision }]) {
			await expect(h.workspaceSettings.configure(h.projectId, changeSet.id, { op: 'enable_module', module: 'ui' }, h.admin, options)).rejects.toMatchObject({ code: 'workspace.revision_conflict' })
		}
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ writeSequence: 1 })
		expect(await approvalStore.list(changeSet.id)).toHaveLength(1)
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId, targetId: changeSet.id, limit: 1000 })).some(event => event.action === 'change_set.approvals_invalidated')).toBe(false)
		if (resolve === 'accept-target') await h.service.acceptTarget(h.projectId, changeSet.id, { path: 'workspace.json' }, h.admin)
		else await h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setLocale(engine, 'ja-JP') })
		const after = (await store.get(h.projectId, changeSet.id))!
		expect(after.writeSequence).toBe(2)
		expect(await store.conflicts(changeSet.id)).toEqual([])
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId, targetId: changeSet.id, limit: 1000 })).find(event => event.action === 'change_set.approvals_invalidated')?.details).toMatchObject({ reason: 'written', sequence: 2 })
	}, 30_000)

	it('voids approvals when a lost data directory rebuilds the change set (D208, D184)', async () => {
		const h = await harness()
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		await rm(projectDataLayout(h.home, h.projectId).root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		expect((await store.get(h.projectId, changeSet.id))).toMatchObject({ draft: true, writeSequence: 2 })
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId, targetId: changeSet.id, limit: 1000 })).find(event => event.action === 'change_set.approvals_invalidated')?.details).toMatchObject({ reason: 'rebuilt' })
	}, 30_000)

	it('accepts personal tokens (trailer says via personal-token) until policy disables their elevated permissions or the token is revoked (22 §1.2, §2, D85, D129)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const created = await tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['config.approve'] }, reviewer)
		const viaToken: ProjectActor = { kind: 'account', accountId: reviewer.accountId, via: { tokenId: created.token.id, projectId: h.projectId, permissions: ['config.approve'] } }
		const changeSet = await readyChangeSet(h)
		const { approval } = await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, viaToken)
		expect(approval.via).toBe(`personal-token:${created.token.id}`)
		const merge = await h.approvals.evaluateForMerge(h.projectId, changeSet.id)
		expect(merge.satisfied).toBe(true)
		expect(merge.approvedBy[0]!.identity).toEqual({ accountId: reviewer.accountId, displayName: expect.any(String), via: `personal-token:${created.token.id}` })
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId, targetId: changeSet.id })).find(item => item.action === 'change_set.approved')!
		expect(event.actor).toMatchObject({ accountId: reviewer.accountId, token: { id: created.token.id, type: 'personal' } })
		// 政策禁止個人 token 帶不能授予 Agent token 的權限：既有 token 上的核准權限立即失效（22 §1.2），這份核准也不算。
		policy.elevated = 'deny'
		expect(await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).toMatchObject({ satisfied: false, approvals: [{ roles: [{ reason: 'not_applicable' }] }] })
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, viaToken))).toMatchObject({ code: 'auth.scope_denied' })
		policy.elevated = 'allow'
		expect((await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).satisfied).toBe(true)
		// token 被撤銷：透過它的核准不算。
		await tokens.revoke(h.projectId, created.token.id, reviewer)
		expect(await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).toMatchObject({ satisfied: false, approvals: [{ roles: [{ reason: 'token_inactive' }] }] })
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, viaToken))).toMatchObject({ code: 'project.not_found' })
	})

	it('withdraws under the same limits as approving: a personal token needs an approve permission, a signed-in member does not (D546 (1), D212)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		const via = async (permissions: readonly string[]): Promise<ProjectActor> => {
			const created = await tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + 30 * DAY_MS, permissions }, reviewer)
			return { kind: 'account', accountId: reviewer.accountId, via: { tokenId: created.token.id, projectId: h.projectId, permissions } }
		}
		const approve = () => h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		await approve()
		// 只能寫的個人 token 不能撤回擁有者的核准；核准還在，也沒有紀錄。
		const writeOnly = await via(['config.write'])
		expect(await refusal(h.approvals.withdraw(h.projectId, changeSet.id, writeOnly))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: expect.arrayContaining(['config.approve', 'api.approve']) })
		expect(await approvalStore.list(changeSet.id)).toHaveLength(1)
		expect(await auditActions(h.projectId, changeSet.id)).not.toContain('change_set.approval_withdrawn')
		// 帶核准權限的可以；政策禁止個人 token 帶核准權限時又不行（看當下的權限，不是選定的）。
		const approver = await via(['config.approve'])
		policy.elevated = 'deny'
		expect(await refusal(h.approvals.withdraw(h.projectId, changeSet.id, approver))).toMatchObject({ code: 'auth.scope_denied' })
		policy.elevated = 'allow'
		// 等變更集的鎖時權限被拿掉：拿到鎖之後重新檢查，照樣拒絕。
		let waiting!: Promise<unknown>
		await h.service.withChangeSetLock(h.projectId, changeSet.id, async () => {
			waiting = refusal(h.approvals.withdraw(h.projectId, changeSet.id, approver))
			await new Promise(resolve => setTimeout(resolve, 300))
			policy.elevated = 'deny'
		})
		expect(await waiting).toMatchObject({ code: 'auth.scope_denied' })
		expect(await approvalStore.list(changeSet.id)).toHaveLength(1)
		policy.elevated = 'allow'
		await h.approvals.withdraw(h.projectId, changeSet.id, approver)
		expect(await approvalStore.list(changeSet.id)).toHaveLength(0)
		// 登入的人不必還有核准權限：職責被拿掉之後照樣可以撤回自己給過的核准。
		await approve()
		await projects.setMemberRoles(h.projectId, reviewer.accountId, [], CLI)
		await h.approvals.withdraw(h.projectId, changeSet.id, reviewer)
		expect(await approvalStore.list(changeSet.id)).toHaveLength(0)
	}, 30_000)

	it('pauses approvals while credentials fail or the project is archived, and opens them for the initialization change set (29 §8, D197, D181)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		await projects.setCredentialsFailed(h.projectId, true, CLI)
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'project.credentials_invalid' })
		expect(await refusal(h.approvals.withdraw(h.projectId, changeSet.id, reviewer))).toMatchObject({ code: 'project.credentials_invalid' })
		await projects.setCredentialsFailed(h.projectId, false, CLI)
		await h.lifecycle.archive(h.projectId, h.admin)
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'project.archived' })
		expect(await refusal(h.approvals.withdraw(h.projectId, changeSet.id, reviewer))).toMatchObject({ code: 'project.archived' })
		// 讀取照常（封存中唯讀）。
		expect((await h.approvals.status(h.projectId, changeSet.id, reviewer)).approvals).toHaveLength(1)

		const fresh = await harness({ prepare: async workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
		expect((await projects.projectState(fresh.projectId))?.phase).toBe('uninitialized')
		const opened = await fresh.service.open(fresh.projectId, { title: '初始化 Workspace' }, fresh.admin)
		const created = await fresh.service.write(fresh.projectId, opened.id, fresh.admin, { categories: ['config'], run: engine => engine.workspace.create(currentManifest() as WorkspaceManifest) })
		await fresh.service.markReady(fresh.projectId, opened.id, fresh.admin)
		const initSettings = await templateRole(fresh.projectId, 'project-settings')
		const result = await fresh.approvals.approve(fresh.projectId, opened.id, { writeSequence: created.changeSet.writeSequence, targetGeneration: 0, roleIds: [initSettings] }, fresh.admin)
		expect(result.evaluation).toMatchObject({ satisfied: true, changedCategories: ['config'] })
	})

	it('makes an approval racing a write wait for it and then refuses it as stale (D182: approvals and writes on one change set are serialized)', async () => {
		const pause = { on: false, reached: deferred(), release: deferred() }
		const h = await harness({ service: { afterWriteCommit: async () => {
			if (!pause.on) return
			pause.reached.resolve()
			await pause.release.promise
		} } })
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		pause.on = true
		const writing = h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setLocale(engine, 'ja-JP') })
		await pause.reached.promise
		// 寫入已經 commit、資料庫還沒加寫入序號：核准帶的序號在這一刻還「相符」。
		const approving = refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer))
		pause.release.resolve()
		expect((await writing).changeSet.writeSequence).toBe(2)
		expect(await approving).toMatchObject({ code: 'approval.stale' })
		expect(await approvalStore.list(changeSet.id)).toEqual([])
	})

	it('approves inside the change set lock: an approval queued behind a holder (P0-13\'s merge) sees what the holder wrote (D182)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		const requested = deferred()
		h.lockRequests.onRequest = id => { if (id === changeSet.id) requested.resolve() }
		let approving: Promise<unknown> | undefined
		await h.service.withChangeSetLock(h.projectId, changeSet.id, async () => {
			const before = h.rules.calls.length
			approving = refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer))
			await requested.promise
			// 核准在排隊：還沒讀規則、還沒比對。持有鎖的人這時寫入（例如 merge 前的同步補齊了一次寫入）。
			expect(h.rules.calls.length).toBe(before)
			await store.recordWrite(h.projectId, changeSet.id, { headCommit: changeSet.headCommit, resolved: [], categories: ['config'] }, h.admin)
		})
		expect(await approving).toMatchObject({ code: 'approval.stale' })
		expect(await approvalStore.list(changeSet.id)).toEqual([])
	})

	it('voids approvals stored before a write that the store records (the write and the approval lock the same row)', async () => {
		const h = await harness()
		const reviewer = await account()
		const changeSet = await readyChangeSet(h)
		await approvalStore.approve(h.projectId, changeSet.id, { accountId: reviewer.accountId, via: '', displayName: 'R', writeSequence: 1, targetGeneration: 0, roles: [], categories: [] }, reviewer)
		await store.recordWrite(h.projectId, changeSet.id, { headCommit: changeSet.headCommit, resolved: [], categories: ['config'] }, h.admin)
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		await approvalStore.approve(h.projectId, changeSet.id, { accountId: reviewer.accountId, via: '', displayName: 'R', writeSequence: 2, targetGeneration: 0, roles: [], categories: [] }, reviewer)
		await store.recordRecovered(h.projectId, changeSet.id, { expectedHead: changeSet.headCommit, headCommit: changeSet.headCommit, baseCommit: changeSet.baseCommit, syncCount: 0, conflicts: [], unknownWriters: false, reason: 'test' })
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		await approvalStore.approve(h.projectId, changeSet.id, { accountId: reviewer.accountId, via: '', displayName: 'R', writeSequence: 3, targetGeneration: 0, roles: [], categories: [] }, reviewer)
		await store.recordRebuilt(h.projectId, changeSet.id, { baseCommit: changeSet.baseCommit, headCommit: changeSet.headCommit, source: 'backup', contentLost: false, lostReason: null, conflicts: [], syncCount: 0, ignoredPaths: [], droppedConflicts: [], salvagedPath: null, salvaged: false, backupCommit: null, backupSequence: null, foreignBackup: null })
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		const reasons = (await listAudit(database.db, { scope: 'project', projectId: h.projectId, targetId: changeSet.id, limit: 1000 })).filter(event => event.action === 'change_set.approvals_invalidated').map(event => event.details?.reason)
		expect(reasons.sort()).toEqual(['rebuilt', 'recovered', 'written'])
		// 重建之後回到草稿（D184），也不能核准。
		expect((await store.get(h.projectId, changeSet.id))?.draft).toBe(true)
	})

	it('reads the rules of the target branch and fails closed when they cannot be read (D166)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		h.rules.value = new Error('the Workspace settings on main are broken')
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'approval.rules_unavailable' })
		h.rules.value = undefined
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		h.rules.value = { categories: { config: [{ count: -1 }] } }
		const broken = await h.approvals.evaluateForMerge(h.projectId, changeSet.id)
		expect(broken).toMatchObject({ satisfied: false, rules: null })
		expect(broken.diagnostics.map(item => item.code)).toContain('approval.rules_unavailable')
		// 規則把 config 設成 0：不需要核准（D124）。
		h.rules.value = { categories: { config: [] } }
		expect(await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).toMatchObject({ satisfied: true, categories: [{ category: 'config', required: false }] })
	})

	/** 在遠端的分支上改 Workspace 設定的 `approvals`（直接 push，例如之前 merge 的變更集），再 fetch。 */
	async function pushApprovals(h: Harness, approvals: unknown, branch = 'main'): Promise<void> {
		pushToRemote(h.remote, (workTree) => {
			const path = join(workTree, '.specdesk', 'workspace.json')
			const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
			writeFileSync(path, `${JSON.stringify({ ...manifest, approvals }, null, '\t')}\n`)
		}, branch)
		await h.fetcher.fetchNow(h.projectId)
	}

	it('reads the real Workspace settings on the target branch: a role and a permission condition, distinctApprovers, allowSelfApproval false (P0-15, D23, D124, D166, D177)', async () => {
		const h = await harness({ realRules: true })
		const roleA = await role(h.projectId, '設定甲', ['config.approve'])
		const roleB = await role(h.projectId, '設定乙', ['config.approve'])
		const settings = await templateRole(h.projectId, 'project-settings')
		await pushApprovals(h, { allowSelfApproval: false, distinctApprovers: true, rules: { config: [{ kind: 'role', roleId: roleA, count: 1 }, { kind: 'permission', count: 1 }] } })
		const changeSet = await readyChangeSet(h)
		const status = await h.approvals.status(h.projectId, changeSet.id, h.admin)
		expect(status).toMatchObject({ satisfied: false, rules: { source: 'workspace', selfApproval: 'deny', distinctApprovers: true } })
		expect(status.categories[0]!.conditions.map(condition => [condition.kind, condition.roleId, condition.count])).toEqual([['role', roleA, 1], ['permission', null, 1]])
		// 作者（管理者寫了 config）不能核准自己寫的分類。
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, h.admin))).toMatchObject({ code: 'approval.self_approval' })
		// 開關打開：同一個人勾兩個職責只填一個條件。
		const both = await memberWith(h.projectId, [roleA, roleB])
		expect((await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [roleA, roleB] }, both)).evaluation.satisfied).toBe(false)
		const other = await memberWith(h.projectId, [roleB])
		const done = await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [roleB] }, other)
		expect(done.evaluation.satisfied).toBe(true)
		expect((await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).satisfied).toBe(true)
	}, 30_000)

	it('reads the rules of the new target after a retarget (D166, D182)', async () => {
		const h = await harness({ realRules: true })
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		await pushApprovals(h, { allowSelfApproval: true, distinctApprovers: false, rules: { config: [{ kind: 'permission', count: 0 }] } })
		git(h.remote.workTree, 'checkout', '-q', '-b', 'release')
		await pushApprovals(h, { allowSelfApproval: true, distinctApprovers: false, rules: { config: [{ kind: 'permission', count: 2 }] } }, 'release')
		git(h.remote.workTree, 'checkout', '-q', 'main')
		// 變更集改測試用 note（也是 config），不碰兩個分支各自改過的 workspace.json，改目標時才不會衝突。
		const changeSet = await h.service.open(h.projectId, { title: '改目標' }, h.admin)
		await h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => renameTestNote(engine, 'Renamed') })
		await h.service.markReady(h.projectId, changeSet.id, h.admin)
		// main 上 config 不需要核准。
		expect(await h.approvals.evaluateForMerge(h.projectId, changeSet.id)).toMatchObject({ satisfied: true, categories: [{ category: 'config', required: false }] })
		await h.service.retarget(h.projectId, changeSet.id, { targetBranch: 'release' }, h.admin)
		const onRelease = await h.approvals.evaluateForMerge(h.projectId, changeSet.id)
		expect(onRelease).toMatchObject({ satisfied: false, categories: [{ category: 'config', required: true, conditions: [{ kind: 'permission', count: 2 }] }] })
		const record = (await store.get(h.projectId, changeSet.id))!
		expect((await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: record.writeSequence, targetGeneration: 1, roleIds: [settings] }, reviewer)).evaluation.satisfied).toBe(false)
	}, 30_000)

	it('keeps using the last valid rules of the target branch when its settings become invalid, and marks them (D166, D225)', async () => {
		const h = await harness({ realRules: true })
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		// 變更集改測試用 note（也是 config），不碰之後被改壞的 workspace.json，同步時才不會衝突。
		const changeSet = await h.service.open(h.projectId, { title: '改 note' }, h.admin)
		await h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => renameTestNote(engine, 'Renamed') })
		await h.service.markReady(h.projectId, changeSet.id, h.admin)
		// 核准時讀到目標分支上的有效設定，記成最後一份有效設定（D225）。
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		const validCommit = git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()
		// 目標分支上的設定被改壞（例如有人直接 push）：一個分類列了 11 個條件。
		await quietly(() => pushApprovals(h, { allowSelfApproval: true, distinctApprovers: false, rules: { config: Array.from({ length: 11 }, () => ({ kind: 'permission', count: 1 })) } }))
		const again = await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		expect(again.evaluation).toMatchObject({ satisfied: true, rules: { source: 'workspace', lastValid: { commit: validCommit } } })
		const merge = await h.approvals.evaluateForMerge(h.projectId, changeSet.id)
		expect(merge).toMatchObject({ satisfied: true, rules: { lastValid: { commit: validCommit } } })
		expect(merge.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'approval.rules_from_last_valid', severity: 'warning' })]))
	}, 30_000)

	it('takes the rules from the target branch, so a change set cannot loosen its own rules (D166)', async () => {
		const h = await harness({ realRules: true })
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		await pushApprovals(h, { allowSelfApproval: true, distinctApprovers: false, rules: { config: [{ kind: 'permission', count: 2 }] } })
		const opened = await h.service.open(h.projectId, { title: '放寬自己的規則' }, h.admin)
		// 變更集把自己的 Workspace 設定改成 config 不需要核准。
		await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: async (engine) => {
			const current = (await engine.workspace.read('workspace'))!
			const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, approvals: { allowSelfApproval: true, distinctApprovers: false, rules: { config: [{ kind: 'permission', count: 0 }] } } } as WorkspaceManifest })
			if (!result.ok) throw new Error('revision conflict')
		} })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		const evaluation = (await h.approvals.approve(h.projectId, opened.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)).evaluation
		expect(evaluation).toMatchObject({ satisfied: false, categories: [{ category: 'config', required: true, conditions: [{ kind: 'permission', count: 2, filled: 1 }] }] })
	}, 30_000)

	it('derives the changed categories from the change set\'s diff and lists Workspace files that belong to no category (fail closed)', async () => {
		const h = await harness()
		const mainHead = git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()
		git(h.remote.workTree, 'checkout', '-q', '-b', 'side')
		const sideHead = pushToRemote(h.remote, (workTree) => {
			writeFileSync(join(workTree, '.specdesk', 'notes.txt'), 'not a resource\n')
			writeFileSync(join(workTree, 'README.md'), 'outside the Workspace\n')
			const manifest = JSON.parse(git(workTree, 'show', 'HEAD:.specdesk/workspace.json')) as Record<string, unknown>
			writeFileSync(join(workTree, '.specdesk', 'workspace.json'), `${JSON.stringify({ ...manifest, ...settingsMarked('fr-FR') }, null, '\t')}\n`)
		}, 'side')
		git(h.remote.workTree, 'checkout', '-q', 'main')
		await h.fetcher.fetchNow(h.projectId)
		const changeSet = await readyChangeSet(h)
		const record = (await store.get(h.projectId, changeSet.id))!
		expect(await h.service.changedCategories(h.projectId, record)).toEqual({ categories: ['config'], unclassified: [] })
		expect(await h.service.changedCategories(h.projectId, { ...record, baseCommit: mainHead, headCommit: mainHead })).toEqual({ categories: [], unclassified: [] })
		expect(await h.service.changedCategories(h.projectId, { ...record, baseCommit: mainHead, headCommit: sideHead })).toEqual({ categories: ['config'], unclassified: ['notes.txt'] })
	})

	it('lets approvers withdraw their own approval (recorded in the operation log)', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const other = await memberWith(h.projectId, [settings])
		const changeSet = await readyChangeSet(h)
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		expect(await refusal(h.approvals.withdraw(h.projectId, changeSet.id, other))).toMatchObject({ code: 'approval.not_found' })
		const { evaluation } = await h.approvals.withdraw(h.projectId, changeSet.id, reviewer)
		expect(evaluation).toMatchObject({ satisfied: false, approvals: [] })
		expect(await auditActions(h.projectId, changeSet.id)).toEqual(expect.arrayContaining(['change_set.approved', 'change_set.approval_withdrawn']))
		expect(await refusal(h.approvals.withdraw(h.projectId, changeSet.id, reviewer))).toMatchObject({ code: 'approval.not_found' })
	})

	it('has nothing to approve on a change set that changes nothing, and drops approvals when a change set closes or the project is deleted', async () => {
		const h = await harness()
		const settings = await templateRole(h.projectId, 'project-settings')
		const reviewer = await memberWith(h.projectId, [settings])
		const empty = await h.service.open(h.projectId, { title: '空的' }, h.admin)
		await h.service.markReady(h.projectId, empty.id, h.admin)
		expect(await refusal(h.approvals.approve(h.projectId, empty.id, { writeSequence: 0, targetGeneration: 0, roleIds: [settings] }, reviewer))).toMatchObject({ code: 'approval.nothing_to_approve' })
		const abandoned = await readyChangeSet(h)
		await h.approvals.approve(h.projectId, abandoned.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		await h.service.abandon(h.projectId, abandoned.id, h.admin)
		expect(await approvalStore.list(abandoned.id)).toEqual([])
		const kept = await readyChangeSet(h)
		await h.approvals.approve(h.projectId, kept.id, { writeSequence: 1, targetGeneration: 0, roleIds: [settings] }, reviewer)
		await database.db.transaction().execute(trx => deleteProjectChangeSetRows(trx, h.projectId))
		expect(await approvalStore.list(kept.id)).toEqual([])
		expect(await database.db.selectFrom('change_set_approval_roles').selectAll().execute()).toEqual(expect.not.arrayContaining([expect.objectContaining({ role_id: settings })]))
	})
})
