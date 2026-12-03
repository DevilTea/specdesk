import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { resourceJsonBytes, type FileNativePersistence } from '../src/persistence/file-native'
import { applySemanticBatch, type SemanticBatchInput } from '../src/platform/semantic/batch'
import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import { ApprovalStore } from '../src/platform/change-sets/approvals'
import { BRANCH_MERGE_ERROR_HTTP_STATUS, BranchMergeError, BranchMergeStore, deleteProjectBranchMergeRows } from '../src/platform/change-sets/branch-merges'
import { MergeError } from '../src/platform/change-sets/merge'
import { signMergeMessage, verifyBackupMessage, verifyMergeMessage } from '../src/platform/change-sets/signature'
import { ChangeSetError, ChangeSetStore, deleteProjectChangeSetRows } from '../src/platform/change-sets/store'
import { formatBackupMessage, formatMergeMessage } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectStateError } from '../src/platform/projects/state'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { deleteProjectRepositoryRows, ProjectRepositoryStore } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { deleteProjectLastValidSettingsRows, LastValidSettingsStore } from '../src/platform/workspace/last-valid-settings'
import { createApprovalService, workspaceApprovalRules, type ApprovalService } from '../src/server/projects/approvals'
import { createBranchMergeService, type BranchMergeService, type BranchMergeServiceOptions } from '../src/server/projects/branch-merges'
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
import { startGitHttpServer, type GitHttpServer } from './support/git-http-server'
import { deferred } from './support/storage-project'
import { renameTestNote, TEST_NOTE_PATH, TEST_NOTES, testNoteTitle, writeTestNote } from './support/test-resource'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-14，docs/plan/phase-0.md）：「Git flow 的設定下，`release/*` → `main` 的分支合併可以執行；外部 commit 被找出來要求
// 核准」。其他行為照 RFC：
// - 23 §5.1：兩種分支、兩種 merge；方向讀目的分支上的設定、長期分支清單讀專案預設分支上的設定（D166）；來源和目的都要是長期分支、
//   不是同一條；變更集的目標也要是長期分支（〔推得：D83〕）。一律產生 merge commit，不 squash（D83、D86），trailer 是
//   `Specdesk-Kind: branch-merge`（22 §4.1、D128）。
// - D180、23 §5.1〔推得：D180、D216〕：外部 commit 是 `目的..來源` 裡 Kind 和簽章不對、又有和每一個 parent 都不同的 Workspace 路徑的
//   commit；有的話開合併變更集，那些資源照核准規則核准。D222：沒有衝突時一開始就是「可以審查」，有衝突時是草稿。
// - 23 §5.1〔推得：D127、D180〕：合併變更集的核准範圍是外部 commit 的資源加上寫入過的資源；採用目的分支的版本不需要核准。
// - D176、D221：以資源為單位合併，雙方改成相同的內容不算衝突。D220：Workspace 以外照 Git 的 merge 帶過去，有衝突時拒絕。
// - 23 §5.1〔推得：D182、D83〕：來源固定；同一組只有一個開啟中的合併變更集；合併變更集不能改目標。
// - 23 §5.1〔推得：D128、D184〕：合併變更集的備份帶 `Specdesk-Source`、`Specdesk-Source-Commit`，來源 commit 也是 parent；還原之後
//   仍然是合併變更集。
// - 23 §5.1〔推得：D183〕：分支合併先記下要推的 commit，push 帶租約；崩潰在 push 前後都不會 merge 兩次。
// - 23 §5.1 第 5 點〔推得：D83〕：建立長期分支要 `branch.create`；名稱符合長期分支的樣式；tag 要在某條長期分支的歷史裡；已經存在時拒絕。
// 遠端都是本機的 bare repo，分支保護用 pre-receive hook 模擬。SQLite 和 PostgreSQL 跑同一份。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

const CLI: ProjectActor = { kind: 'cli', label: 'test' }
type Account = Extract<ProjectActor, { kind: 'account' }>
const GIT_HEAVY_MS = 90_000
const RELEASE = 'release/1.0'

/** Git flow 的設定（23 §5.1 的表格）。 */
const GIT_FLOW = {
	longLived: ['main', 'develop', 'release/*', 'hotfix/*'],
	changeSetTargets: ['develop', 'release/*', 'hotfix/*'],
	branchMerges: [{ from: 'release/*', to: 'main' }, { from: 'release/*', to: 'develop' }, { from: 'hotfix/*', to: 'main' }, { from: 'hotfix/*', to: 'develop' }],
	defaultTarget: 'develop',
	archive: 'main',
}

async function setModules(engine: FileNativePersistence, modules: readonly string[]): Promise<void> {
	const current = (await engine.workspace.read('workspace'))!
	const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, modules } as unknown as WorkspaceManifest })
	if (!result.ok) throw new Error('revision conflict')
}

/** 另一個資源（測試用 note，也算 `config`）：改它的標題，不碰 workspace.json。 */
async function renameNote(engine: FileNativePersistence, name: string): Promise<void> {
	await renameTestNote(engine, name)
}

/** 繞過服務直接改 note 的標題（`workTree` 是 repo 的工作目錄）。 */
function editNote(workTree: string, title: string): void {
	const path = join(workTree, '.specdesk', ...TEST_NOTE_PATH.split('/'))
	writeFileSync(path, `${JSON.stringify({ ...(JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>), title }, null, '\t')}\n`)
}

/** 繞過服務直接 push 到遠端的 `branch`（外部 commit）：改檔案、commit、push。回傳新的 commit。 */
function pushTo(remote: BareRepository, branch: string, mutate: (workTree: string) => void, message = 'external change'): string {
	git(remote.workTree, 'fetch', '-q', 'origin')
	git(remote.workTree, 'checkout', '-q', '-B', `local-${branch}`, `origin/${branch}`)
	mutate(remote.workTree)
	git(remote.workTree, 'add', '-A')
	git(remote.workTree, 'commit', '-q', '--allow-empty', '-m', message)
	git(remote.workTree, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`)
	return git(remote.workTree, 'rev-parse', 'HEAD').trim()
}

function editJson(workTree: string, file: string, change: (value: Record<string, unknown>) => Record<string, unknown>): void {
	const path = join(workTree, '.specdesk', file)
	writeFileSync(path, `${JSON.stringify(change(JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>), null, '\t')}\n`)
}

function remoteHead(remote: BareRepository, branch: string): string {
	return git(remote.path, 'rev-parse', `refs/heads/${branch}`).trim()
}

function parentsOf(remote: BareRepository, commit: string): string[] {
	return git(remote.path, 'rev-parse', `${commit}^@`).trim().split('\n').filter(line => line !== '')
}

function messageOf(remote: BareRepository, commit: string): string {
	return git(remote.path, 'cat-file', 'commit', commit).split('\n\n').slice(1).join('\n\n')
}

async function installHook(remote: BareRepository, options: Readonly<{ branch: string; reject?: string }>): Promise<Readonly<{ attempts: () => number; remove: () => Promise<void> }>> {
	const log = join(remote.path, `pushes-${randomBytes(3).toString('hex')}.log`)
	await writeFile(log, '')
	const hook = join(remote.path, 'hooks', 'pre-receive')
	await writeFile(hook, ['#!/bin/sh', 'status=0', 'while read old new ref; do', `  if [ "$ref" = "refs/heads/${options.branch}" ]; then`, `    echo "$new" >> "${log}"`, ...(options.reject ? [`    echo "${options.reject}" >&2`, '    status=1'] : []), '  fi', 'done', 'exit $status', ''].join('\n'))
	await chmod(hook, 0o755)
	return { attempts: () => readFileSync(log, 'utf8').split('\n').filter(line => line.trim() !== '').length, remove: () => rm(hook, { force: true }) }
}

describe.each(TEST_DATABASE_KINDS)('branch merges on %s', (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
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
		branchStore = new BranchMergeStore({ db: database.db })
		tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }) })
		base = await makeDirectoryOutsideGit('specdesk-branch-merges-')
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

	type Refusal = ChangeSetError | ProjectError | ProjectStateError | MergeError | BranchMergeError
	async function refusal(promise: Promise<unknown>): Promise<Refusal> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof ChangeSetError || error instanceof ProjectError || error instanceof ProjectStateError || error instanceof MergeError || error instanceof BranchMergeError) return error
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

	type Harness = Awaited<ReturnType<typeof harness>>

	/**
	 * Git flow 的專案：main 上的 Workspace 設定是 {@link GIT_FLOW}，另外有 develop 和 release/1.0（都從 main 開出來）。服務照伺服器
	 * runtime 接起來：fetch 之後依序是 merge 的復原 → 分支合併的復原 → Workspace 設定 → 變更集的同步。管理者另外有「Release 負責人」。
	 */
	/**
	 * `remote`：沿用既有的遠端（不再建立分支）；`slug`：專案的 slug（重建專案時沿用同一個，D224）；`branches`：main 上的分支設定
	 * （預設 {@link GIT_FLOW}）；`workspacePath`：Workspace 在 repo 裡的路徑。
	 */
	async function harness(options: Readonly<{ branchMerges?: Partial<BranchMergeServiceOptions>; merge?: Partial<MergeServiceOptions>; remote?: BareRepository; slug?: string; branches?: Record<string, unknown>; workspacePath?: string; branchNames?: readonly string[]; onQueued?: () => void; onFetchNow?: () => void; http?: boolean }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const workspacePath = options.workspacePath ?? '.specdesk'
		let remote = options.remote
		if (!remote) {
			const created = await createBareRepository({ prepare: async (workTree) => {
				await writeCurrentWorkspace(join(workTree, ...workspacePath.split('/')), { branches: options.branches ?? GIT_FLOW })
				await writeTestNote(join(workTree, ...workspacePath.split('/')))
				// Workspace 以外的檔案（人用一般的 Git 流程維護，D70、D220）。
				await writeFile(join(workTree, 'README.md'), 'one\ntwo\nthree\nfour\nfive\n')
			} })
			cleanups.push(created.dispose)
			git(created.workTree, 'push', '-q', 'origin', ...(options.branchNames ?? ['develop', RELEASE]).map(name => `main:refs/heads/${name}`))
			remote = created
		}
		// `http`：遠端是本機的 git http-backend，用 HTTPS token 認證，可以模擬 HTTP 403 的 push 拒絕（D227）。
		let http: GitHttpServer | undefined
		let https: { url: string; token: string } | undefined
		if (options.http) {
			const token = `ghp_${randomBytes(12).toString('hex')}`
			const server = await startGitHttpServer(remote.path, { token })
			http = server
			https = { url: server.url, token }
			cleanups.push(() => server.close())
		}
		const gitOptions = http ? { git: { allowInsecureHttp: true } } : {}
		const g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote, ...(options.slug ? { slug: options.slug } : {}), ...(options.workspacePath ? { workspacePath: options.workspacePath } : {}), ...(https ? { https } : {}) })
		const roles = await projects.listRoles(g0.projectId, CLI)
		const roleOf = (template: string) => roles.find(role => role.template === template)!.id
		await projects.setMemberRoles(g0.projectId, admin.accountId, [roleOf('project-admin'), roleOf('project-settings'), roleOf('release')], CLI)
		const writeGate = createProjectWriteGate()
		const gitLock = createProjectGitLock()
		const holder: { service?: ChangeSetService; merges?: MergeService; settings?: WorkspaceSettingsService; branches?: BranchMergeService } = {}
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
			...gitOptions,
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
		const lastValidStore = new LastValidSettingsStore({ db: database.db })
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
			...gitOptions,
			backupDelayMs: 20,
			backupRetryMs: 50,
			backupSigner: () => keyring.changeSetBackups,
			mergeSigner: () => keyring.changeSetMerges,
			fetchNow: id => fetcher.fetchNow(id),
			defaultTargetBranch: id => settings.defaultTargetBranch(id),
			longLivedBranches: id => settings.longLivedBranches(id),
		})
		holder.service = service
		const approvals: ApprovalService = createApprovalService({ projects: async () => projects, changeSets: async () => store, approvals: async () => approvalStore, tokens: async () => tokens, changeSetService: () => service, writeGate, rules: workspaceApprovalRules(settings) })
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
			...gitOptions,
			mergeSigner: () => keyring.changeSetMerges,
			fetchNow: id => fetcher.fetchNow(id),
			...options.merge,
		})
		holder.merges = merges
		const makeBranches = (extra: Partial<BranchMergeServiceOptions> = {}) => createBranchMergeService({
			projects: async () => projects,
			repositories: async () => repositories,
			changeSets: async () => store,
			branchMerges: async () => branchStore,
			tokens: async () => tokens,
			changeSetService: () => service,
			workspaceSettings: () => settings,
			// 分支合併排進目的分支的佇列時通知測試（佇列在呼叫的當下就接在前一個後面）。
			merges: () => ({ ...merges, runTracked: (projectId, branch, stop, run) => {
				options.onQueued?.()
				return merges.runTracked(projectId, branch, stop, run)
			} }),
			dataDirectory: home,
			writeGate,
			gitLock,
			allowLocalRemotes: true,
			...gitOptions,
			// 分支合併前的 fetch 開始之前通知測試（D244 的測試讓第二輪的 fetch 失敗）。
			fetchNow: (id) => {
				options.onFetchNow?.()
				return fetcher.fetchNow(id)
			},
			mergeSigner: () => keyring.changeSetMerges,
			...options.branchMerges,
			...extra,
		})
		const branches = makeBranches()
		holder.branches = branches
		cleanups.push(async () => {
			await merges.close()
			await fetcher.close()
			await service.close()
			await registry.close()
		})
		await fetcher.fetchNow(g0.projectId)
		return { ...g0, http, home, admin, service, approvals, merges, branches, makeBranches, holder, settings, fetcher, registry, settingsRole: roleOf('project-settings'), releaseRole: roleOf('release') }
	}

	/** 在 `branch` 上走完一個變更集（寫入、標成可以審查、核准、merge）：分支上出現一個服務簽章的 squash commit。 */
	async function changeOn(h: Harness, branch: string, write: (engine: FileNativePersistence) => Promise<void>): Promise<string> {
		const opened = await h.service.open(h.projectId, { title: `change on ${branch}`, targetBranch: branch }, h.admin)
		const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: write })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: written.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		return (await h.merges.merge(h.projectId, opened.id, h.admin)).commit
	}

	async function auditOf(projectId: string) {
		return [...await listAudit(database.db, { scope: 'project', projectId, limit: 1000 })].reverse()
	}

	it('merges release/* into main under Git flow as a merge commit with the branch-merge trailers, carrying files outside the Workspace (acceptance; 23 §5.1, D83, D128, D220)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		// Workspace 以外的檔案：release 和 main 各自改了 README 的不同行（照 Git 的 merge 帶過去，D220）；這不是外部 commit（沒有改到 Workspace）。
		pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'README.md'), 'one\ntwo\nthree\nfour\nfive (release)\n'), 'release note')
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'README.md'), 'one (main)\ntwo\nthree\nfour\nfive\n'), 'main note')
		const mainBefore = remoteHead(h.remote, 'main')
		const releaseTip = remoteHead(h.remote, RELEASE)
		const result = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(result).toMatchObject({ kind: 'merged', sourceCommit: releaseTip, recovered: false })
		const commit = (result as Extract<typeof result, { kind: 'merged' }>).commit
		expect(remoteHead(h.remote, 'main')).toBe(commit)
		// 一律產生 merge commit：兩個 parent，依序是目的分支和來源（23 §5.1）。
		expect(parentsOf(h.remote, commit)).toEqual([mainBefore, releaseTip])
		const name = (await accounts.getAccount(h.admin.accountId)).displayName
		expect(messageOf(h.remote, commit)).toBe(`Merge branch '${RELEASE}' into main\n\nSpecdesk-Format: 1\nSpecdesk-Kind: branch-merge\nSpecdesk-Source: ${RELEASE}\nSpecdesk-Target: main\nSpecdesk-Merged-By: ${name} <account:${h.admin.accountId}>\n`)
		expect(git(h.remote.path, 'show', '-s', '--format=%an <%ae>|%cn <%ce>', commit).trim()).toBe('specdesk <specdesk@specdesk.invalid>|specdesk <specdesk@specdesk.invalid>')
		expect(JSON.parse(git(h.remote.path, 'show', `${commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui'] })
		expect(git(h.remote.path, 'show', `${commit}:README.md`)).toBe('one (main)\ntwo\nthree\nfour\nfive (release)\n')
		const merged = (await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.merged')
		expect(merged).toMatchObject([{ details: { sourceBranch: RELEASE, targetBranch: 'main', mergeCommit: commit, sourceCommit: releaseTip, recovered: false } }])
		expect(await branchStore.pending(h.projectId)).toEqual([])
		// 再按一次：已經是最新，不產生空的 merge commit。
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))).toMatchObject({ code: 'branch_merge.up_to_date' })
		expect(remoteHead(h.remote, 'main')).toBe(commit)
		// 不 squash：release 之後的修改再合併一次，不會再遇到已經合併過的內容（沒有衝突、不開合併變更集）。
		await changeOn(h, RELEASE, engine => renameNote(engine, 'Second'))
		const again = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(again).toMatchObject({ kind: 'merged' })
		expect(parentsOf(h.remote, (again as Extract<typeof again, { kind: 'merged' }>).commit)[0]).toBe(commit)
	}, GIT_HEAVY_MS)

	it('enforces the direction on the target branch\'s settings, long-lived ends, two branches and both schema versions (23 §5.1, D28, D83, D166, D189, D62)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote, 'main')
		const codes = async (source: string, target_: string) => ((await refusal(h.branches.merge(h.projectId, { source, target: target_ }, h.admin))) as BranchMergeError).diagnostics.map(item => item.code)
		expect(await codes('develop', 'main')).toEqual(['branch_merge.direction'])
		expect(await codes('main', RELEASE)).toEqual(['branch_merge.direction'])
		expect(await codes(RELEASE, RELEASE)).toEqual(['branch_merge.same_branch', 'branch_merge.direction'])
		// `release/*` 不符合 `release/1.0/rc`（D189）：不是長期分支。
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/feature/x', 'main:refs/heads/release/1.0-rc')
		await h.fetcher.fetchNow(h.projectId)
		expect(await codes('feature/x', 'main')).toEqual(['branch_merge.not_long_lived', 'branch_merge.direction'])
		expect(await codes('main', 'nope')).toContain('branch_merge.target_missing')
		// 來源分支上的設定允許 develop → main 也不算：方向讀目的分支上的版本（D166）。
		pushTo(h.remote, 'develop', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, branches: { ...GIT_FLOW, branchMerges: [...GIT_FLOW.branchMerges, { from: 'develop', to: 'main' }] } })))
		expect(await codes('develop', 'main')).toEqual(['branch_merge.direction'])
		// 來源的 Workspace 是不支援的 schema 版本（22 §3：兩邊都要）。
		pushTo(h.remote, RELEASE, workTree => editJson(workTree, 'workspace.json', value => ({ ...value, schemaVersion: 999 })))
		expect(await quietly(() => codes(RELEASE, 'main'))).toEqual(['branch_merge.source_schema'])
		expect(remoteHead(h.remote, 'main')).toBe(before)
		const refused = (await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.refused')
		expect(refused.at(-1)).toMatchObject({ details: { reason: 'restrictions', sourceBranch: RELEASE, targetBranch: 'main', codes: ['branch_merge.source_schema'] } })
	}, GIT_HEAVY_MS)

	it('needs branch.merge, refuses Agent tokens and writes via personal-token for a personal token (22 §1.1, §1.2, D129)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const agent = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['config.write'] }, h.admin)
		const viaAgent: ProjectActor = { kind: 'account', accountId: h.admin.accountId, via: { tokenId: agent.token.id, projectId: h.projectId, permissions: ['config.write'] } }
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, viaAgent))).toMatchObject({ code: 'branch_merge.agent_token' })
		const mergerRole = (await projects.createRole(h.projectId, { name: 'merge only', permissions: ['changeset.merge'] }, CLI)).id
		const merger = await account()
		await projects.addMember(h.projectId, { accountId: merger.accountId, roleIds: [mergerRole] }, CLI)
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, merger))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['branch.merge'] })
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, await account()))).toMatchObject({ code: 'project.not_found' })
		const personal = await tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['branch.merge'] }, h.admin)
		const viaPersonal: ProjectActor = { kind: 'account', accountId: h.admin.accountId, via: { tokenId: personal.token.id, projectId: h.projectId, permissions: ['branch.merge'] } }
		const result = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, viaPersonal) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'merged' }>
		expect(messageOf(h.remote, result.commit)).toContain(`<account:${h.admin.accountId}> via personal-token:${personal.token.id}\n`)
	}, GIT_HEAVY_MS)

	it('finds an external commit, opens a ready merge change set that needs approval, pins the source, and merges it as a signed two-parent merge commit (acceptance; D180, D222, 23 §5.1)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		// 有人繞過服務直接改了 release 上的 Workspace（外部 commit）。
		const external = pushTo(h.remote, RELEASE, workTree => editNote(workTree, 'Pushed'))
		const mainBefore = remoteHead(h.remote, 'main')
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(opened).toMatchObject({ kind: 'change_set', conflicts: [], externalCommits: [{ commit: external, paths: [`.specdesk/${TEST_NOTE_PATH}`] }] })
		expect(remoteHead(h.remote, 'main')).toBe(mainBefore)
		const changeSet = (opened as Extract<typeof opened, { kind: 'change_set' }>).changeSet
		// D222：沒有衝突、只因為外部 commit 而開的一開始就是「可以審查」。
		expect(changeSet).toMatchObject({ kind: 'merge-change-set', source: { branch: RELEASE, commit: external }, targetBranch: 'main', draft: false, baseCommit: mainBefore })
		expect(await h.service.get(h.projectId, changeSet.id, h.admin)).toMatchObject({ externalCommits: [{ commit: external, paths: [TEST_NOTE_PATH] }] })
		// 核准範圍是外部 commit 改到的資源（config）；還沒核准時不能 merge。
		expect((await h.approvals.status(h.projectId, changeSet.id, h.admin)).changedCategories).toEqual(['config'])
		const unapproved = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(unapproved.diagnostics.map(item => item.code)).toContain('merge.approvals')
		// 來源固定（〔推得：D182〕）：之後 release 再前進，合併變更集照樣是建立時的那個 commit。
		const later = pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'later.txt'), 'later\n'), 'later on release')
		// 同一組有開啟中的合併變更集時，分支合併指向它；合併變更集不能改目標。
		const blocked = await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))
		expect(blocked).toMatchObject({ code: 'branch_merge.merge_change_set_open', changeSetId: changeSet.id })
		expect(await refusal(h.service.retarget(h.projectId, changeSet.id, { targetBranch: 'develop' }, h.admin))).toMatchObject({ code: 'change_set.merge_change_set_retarget' })
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: changeSet.writeSequence, targetGeneration: changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		// P1-10（D167）：關閉時記下改到的分類，和開啟中同一個判斷（合併變更集照它的核准範圍）。
		const whileOpen = await h.service.changedCategories(h.projectId, (await store.get(h.projectId, changeSet.id))!)
		// main 不在 changeSetTargets 裡也能 merge：合併變更集的方向是分支合併的方向（22 §3）。
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged.changeSet.state).toBe('merged')
		expect((await store.get(h.projectId, changeSet.id))!.closedCategories).toEqual({ categories: whileOpen.categories, assets: false })
		expect(whileOpen.categories).toEqual(['config'])
		expect(parentsOf(h.remote, merged.commit)).toEqual([mainBefore, external])
		const body = messageOf(h.remote, merged.commit)
		expect(body).toContain(`\n\nSpecdesk-Format: 1\nSpecdesk-Kind: merge-change-set\nSpecdesk-Change-Set: ${changeSet.id}\nSpecdesk-Source: ${RELEASE}\nSpecdesk-Target: main\n`)
		expect(body).toMatch(/\nSpecdesk-Approved-By: .+ as .+ for config\n/u)
		const tree = git(h.remote.path, 'rev-parse', `${merged.commit}^{tree}`).trim()
		expect(verifyMergeMessage({ signer: keyring.changeSetMerges, project: h.slug }, body, tree, [mainBefore, external])).toBe(true)
		expect(testNoteTitle(git(h.remote.path, 'show', `${merged.commit}:.specdesk/${TEST_NOTE_PATH}`))).toBe('Pushed')
		expect(JSON.parse(git(h.remote.path, 'show', `${merged.commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui'] })
		// 之後的 fetch 照簽章認得它（不是自稱的 merge），release 之後的 commit 另外再合併一次。
		await h.fetcher.fetchNow(h.projectId)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergeClaimCommit: null })
		const next = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(next).toMatchObject({ kind: 'merged', sourceCommit: later })
	}, GIT_HEAVY_MS)

	it('cannot be talked out of the external-commit check by forged trailers, backup commits, cherry-picked signed commits or evil merges; clean merges and commits outside the Workspace pass (D180, D216, 23 §5.1)', async () => {
		const h = await harness()
		const signedOnDevelop = await changeOn(h, 'develop', engine => setModules(engine, ['ui']))
		const forgedKind = pushTo(h.remote, RELEASE, workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['i18n'] })), `forged\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: 01936b3e-7d2a-7c4e-8f00-00000000abcd\nSpecdesk-Target: ${RELEASE}\nSpecdesk-Signature: v1.k.AAAA\n`)
		const backupKind = pushTo(h.remote, RELEASE, workTree => editNote(workTree, 'B'), `backup\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set-backup\nSpecdesk-Change-Set: 01936b3e-7d2a-7c4e-8f00-00000000abce\nSpecdesk-Target: ${RELEASE}\n`)
		// 服務簽過章的 commit 搬到另一個分支：parent 不同，簽章驗不過。
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		const picked = pushTo(h.remote, RELEASE, workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['ui'] })), messageOf(h.remote, signedOnDevelop))
		// 只改 Workspace 以外的檔案：不是外部 commit（D180 只看改到 Workspace 的）。
		pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'notes.txt'), 'n\n'), 'notes')
		// 乾淨的人工 merge：內容都和某個 parent 相同，不算（帶進來的外部 commit 本身另外算）；evil merge 在 merge 時另外改了 Workspace，算。
		const tip = remoteHead(h.remote, RELEASE)
		git(h.remote.workTree, 'checkout', '-q', '-B', 'side', tip)
		editJson(h.remote.workTree, 'workspace.json', value => ({ ...value, modules: ['ui', 'i18n'] }))
		git(h.remote.workTree, 'add', '-A')
		git(h.remote.workTree, 'commit', '-q', '-m', 'side work')
		const sideWork = git(h.remote.workTree, 'rev-parse', 'HEAD').trim()
		git(h.remote.workTree, 'checkout', '-q', '-B', 'clean', tip)
		writeFileSync(join(h.remote.workTree, 'other.txt'), 'o\n')
		git(h.remote.workTree, 'add', '-A')
		git(h.remote.workTree, 'commit', '-q', '-m', 'other work')
		git(h.remote.workTree, 'merge', '-q', '--no-ff', '-m', 'clean merge', 'side')
		const cleanMerge = git(h.remote.workTree, 'rev-parse', 'HEAD').trim()
		git(h.remote.workTree, 'checkout', '-q', '-B', 'side2', cleanMerge)
		writeFileSync(join(h.remote.workTree, 'side2.txt'), 's\n')
		git(h.remote.workTree, 'add', '-A')
		git(h.remote.workTree, 'commit', '-q', '-m', 'side2 work')
		git(h.remote.workTree, 'checkout', '-q', '-B', 'evil', cleanMerge)
		git(h.remote.workTree, 'merge', '-q', '--no-ff', '--no-commit', 'side2')
		editJson(h.remote.workTree, 'workspace.json', value => ({ ...value, modules: [] }))
		git(h.remote.workTree, 'add', '-A')
		git(h.remote.workTree, 'commit', '-q', '-m', 'evil merge')
		const evilMerge = git(h.remote.workTree, 'rev-parse', 'HEAD').trim()
		git(h.remote.workTree, 'push', '-q', 'origin', `HEAD:refs/heads/${RELEASE}`)
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(opened.kind).toBe('change_set')
		const found = (opened as Extract<typeof opened, { kind: 'change_set' }>).externalCommits
		expect(found.map(item => item.commit).sort()).toEqual([forgedKind, backupKind, picked, sideWork, evilMerge].sort())
		expect(found.map(item => item.commit)).not.toContain(cleanMerge)
		expect(found.find(item => item.commit === evilMerge)?.paths).toEqual(['.specdesk/workspace.json'])
	}, GIT_HEAVY_MS)

	it('opens a draft merge change set on a resource conflict; a rewrite needs approval, taking the target version does not (D176, D222, 23 §5.1)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await changeOn(h, RELEASE, engine => renameNote(engine, 'From release'))
		// main 上同一個資源改成別的內容（直接 push：main 不是變更集的目標）。
		const mainTip = pushTo(h.remote, 'main', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['i18n'] })))
		const releaseTip = remoteHead(h.remote, RELEASE)
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(opened).toMatchObject({ kind: 'change_set', externalCommits: [], conflicts: ['.specdesk/workspace.json'] })
		const changeSet = (opened as Extract<typeof opened, { kind: 'change_set' }>).changeSet
		expect(changeSet).toMatchObject({ draft: true, conflicts: [{ path: 'workspace.json' }] })
		// 衝突的雙方版本都在 Git ref 裡：我方是來源 commit。
		const conflicts = await h.service.conflicts(h.projectId, changeSet.id, h.admin)
		expect(conflicts[0]).toMatchObject({ ours: { commit: releaseTip }, theirs: { commit: mainTip } })
		// 只有來源改到的資源（測試用 note）照來源的版本帶過去，不需要核准；衝突還沒解，核准範圍是空的。
		expect((await h.approvals.status(h.projectId, changeSet.id, h.admin)).changedCategories).toEqual([])
		const rewritten = await h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['ui', 'i18n']) })
		expect(rewritten.changeSet.conflicts).toEqual([])
		expect((await h.approvals.status(h.projectId, changeSet.id, h.admin)).changedCategories).toEqual(['config'])
		await h.service.markReady(h.projectId, changeSet.id, h.admin)
		const unapproved = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(unapproved.diagnostics.map(item => item.code)).toContain('merge.approvals')
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: rewritten.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(parentsOf(h.remote, merged.commit)).toEqual([mainTip, releaseTip])
		expect(JSON.parse(git(h.remote.path, 'show', `${merged.commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui', 'i18n'] })
		expect(testNoteTitle(git(h.remote.path, 'show', `${merged.commit}:.specdesk/${TEST_NOTE_PATH}`))).toBe('From release')
		expect(messageOf(h.remote, merged.commit)).toMatch(/\nSpecdesk-Author: .+\n/u)

		// 採用目的分支的版本解衝突：內容已經在目的分支上核准過，不需要核准（23 §5.1〔推得：D127、D180〕）。
		await changeOn(h, RELEASE, engine => setModules(engine, ['test']))
		const mainAgain = pushTo(h.remote, 'main', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['api'] })))
		const second = (await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'change_set' }>
		await h.service.acceptTarget(h.projectId, second.changeSet.id, { path: 'workspace.json' }, h.admin)
		expect((await h.approvals.status(h.projectId, second.changeSet.id, h.admin)).changedCategories).toEqual([])
		await h.service.markReady(h.projectId, second.changeSet.id, h.admin)
		const kept = await h.merges.merge(h.projectId, second.changeSet.id, h.admin)
		expect(parentsOf(h.remote, kept.commit)[0]).toBe(mainAgain)
		expect(JSON.parse(git(h.remote.path, 'show', `${kept.commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['api'] })
	}, GIT_HEAVY_MS)

	it('does not treat identical changes on both sides as a conflict in a branch merge (D221)', async () => {
		const h = await harness()
		const signed = await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const same = git(h.remote.path, 'show', `${signed}:.specdesk/workspace.json`)
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, '.specdesk', 'workspace.json'), same))
		const result = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(result.kind).toBe('merged')
	}, GIT_HEAVY_MS)

	it('rejects the branch merge when files outside the Workspace conflict, and opens no merge change set (D220)', async () => {
		const h = await harness()
		pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'NOTES.md'), 'release\n'))
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'NOTES.md'), 'main\n'))
		const before = remoteHead(h.remote, 'main')
		const refused = await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)) as BranchMergeError
		expect(refused).toMatchObject({ code: 'branch_merge.restrictions' })
		expect(refused.diagnostics.map(item => item.code)).toEqual(['branch_merge.outside_conflict'])
		expect(remoteHead(h.remote, 'main')).toBe(before)
		expect((await store.list(h.projectId, ['open'])).filter(record => record.kind === 'merge-change-set')).toEqual([])
	}, GIT_HEAVY_MS)

	it('treats an access-presets.json an older Workspace still has as a file of no resource: not validated in the result, and an external change to it cannot pass the approval rules (D122, D180, 22 §3)', async () => {
		const h = await harness()
		// uiux 名冊留下的 Access presets 檔案已經在 main 上（內容也不合法），release 從 main 重新開出來；D122 之後它不在 Workspace 格式裡。
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 5 }\n'), 'leftover on main')
		const resetRelease = () => {
			git(h.remote.workTree, 'fetch', '-q', 'origin')
			git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/main:refs/heads/${RELEASE}`)
		}
		resetRelease()
		// 有人在 release 上直接改它（外部 commit，D180）：開合併變更集，它對不到任何內容分類，核准規則照 fail closed 擋下
		// （`approval.unknown_resource`），不會因為不認得就放行。
		const external = pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 6 }\n'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.externalCommits).toEqual([{ commit: external, paths: ['.specdesk/access-presets.json'] }])
		const status = await h.approvals.status(h.projectId, opened.changeSet.id, h.admin)
		expect(status).toMatchObject({ satisfied: false, unclassifiedPaths: ['access-presets.json'] })
		expect(status.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'approval.unknown_resource', path: 'access-presets.json' })]))
		await h.service.abandon(h.projectId, opened.changeSet.id, h.admin)
		// 沒有改到它的分支合併照常執行：merge 之後的結果裡有這個壞掉的檔案，但不驗證它（不是 `branch_merge.invalid_result`）。
		resetRelease()
		await changeOn(h, RELEASE, engine => setModules(engine, ['api']))
		const merged = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(merged).toMatchObject({ kind: 'merged' })
		const commit = (merged as Extract<typeof merged, { kind: 'merged' }>).commit
		expect(git(h.remote.path, 'show', `${commit}:.specdesk/access-presets.json`)).toBe('{ "presets": 5 }\n')
		expect(JSON.parse(git(h.remote.path, 'show', `${commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['api'] })
	}, GIT_HEAVY_MS)

	// P1-10（D167）：合併變更集裡不屬於任何資源的檔案（`file`）採用目的分支的版本解衝突之後放棄，關閉時記下的分類和開啟中相同。
	it('records what a merge change set changed when it is abandoned after taking the target version of a file of no resource (P1-10, D167)', async () => {
		const h = await harness()
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 5 }\n'), 'leftover on main')
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/main:refs/heads/${RELEASE}`)
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 7 }\n'), 'main changes it')
		pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 6 }\n'), 'release changes it')
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.changeSet.conflicts).toEqual([expect.objectContaining({ path: 'access-presets.json', kind: 'file' })])
		await h.service.acceptTarget(h.projectId, opened.changeSet.id, { path: 'access-presets.json' }, h.admin)
		expect((await store.authors(opened.changeSet.id)).map(author => author.category)).toContain('*')
		const whileOpen = await h.service.changedCategories(h.projectId, (await store.get(h.projectId, opened.changeSet.id))!)
		await h.service.abandon(h.projectId, opened.changeSet.id, h.admin)
		expect((await store.get(h.projectId, opened.changeSet.id))!.closedCategories).toEqual({ categories: whileOpen.categories, assets: false })
	}, GIT_HEAVY_MS)

	// P1-04（22 §3「分支合併」那一欄、D110、D58）：分支合併的結果也要通過衍生索引的驗證。目的分支上有人直接 push 了指向不存在目標的
	// Scenario：分支合併被擋；修正成指向已軟刪除的 Feature 之後照常 merge，回應帶警告。
	it('blocks a branch merge whose result references a missing target, and only warns about a soft-deleted one (P1-04; 22 §3, D110, D58)', async () => {
		const h = await harness()
		const scenarioId = generateUuidV7()
		const featureId = generateUuidV7()
		const missing = generateUuidV7()
		const scenario = (target: string) => resourceJsonBytes({ id: scenarioId, title: '送出', steps: [{ keyword: 'when', text: '送出' }, { keyword: 'then', text: '看到結果' }], demonstrates: [target] })
		pushTo(h.remote, 'main', (workTree) => {
			mkdirSync(join(workTree, '.specdesk/semantic/scenarios'), { recursive: true })
			mkdirSync(join(workTree, '.specdesk/semantic/features'), { recursive: true })
			writeFileSync(join(workTree, `.specdesk/semantic/scenarios/${scenarioId}.json`), scenario(missing))
			writeFileSync(join(workTree, `.specdesk/semantic/features/${featureId}.json`), resourceJsonBytes({ id: featureId, deleted: true, title: '舊的', summary: '已刪除', rules: [] }))
		}, 'a dangling reference pushed outside specdesk')
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const before = remoteHead(h.remote, 'main')
		const refused = await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)) as BranchMergeError
		expect(refused.code).toBe('branch_merge.restrictions')
		expect(refused.diagnostics).toEqual([
			expect.objectContaining({ code: 'branch_merge.invalid_result', path: '/' }),
			expect.objectContaining({ code: 'validation.target_missing', level: 'error', file: `semantic/scenarios/${scenarioId}.json`, target: missing }),
		])
		expect(remoteHead(h.remote, 'main')).toBe(before)
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, `.specdesk/semantic/scenarios/${scenarioId}.json`), scenario(featureId)), 'point it at a deleted Feature')
		const merged = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(merged).toMatchObject({ kind: 'merged', recovered: false, warnings: [{ code: 'validation.target_deleted', level: 'warning', target: featureId }] })
	}, GIT_HEAVY_MS)

	// P1-04（21 §4〔推得：D58、D252〕）：資源一律軟刪除；有人直接在來源分支 push 刪掉整個 Feature 檔（外部 commit，D180），開出的
	// 合併變更集核准之後，merge 照樣被擋：目的分支上的 Feature 在 merge 結果裡整個不見了。
	it('blocks merging a merge change set whose external commit deleted a Feature file outright (P1-04; 21 §4)', async () => {
		const h = await harness()
		const featureId = generateUuidV7()
		const file = `.specdesk/semantic/features/${featureId}.json`
		pushTo(h.remote, 'main', (workTree) => {
			mkdirSync(join(workTree, '.specdesk/semantic/features'), { recursive: true })
			writeFileSync(join(workTree, file), resourceJsonBytes({ id: featureId, title: '表單', summary: '送出表單', rules: [] }))
		}, 'a Feature on main')
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/main:refs/heads/${RELEASE}`)
		const external = pushTo(h.remote, RELEASE, workTree => rmSync(join(workTree, file)), 'delete the Feature file outside specdesk')
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.externalCommits).toEqual([{ commit: external, paths: [file] }])
		const role = (await projects.listRoles(h.projectId, CLI)).find(item => item.id === h.settingsRole)!
		await projects.updateRole(h.projectId, h.settingsRole, { permissions: [...role.permissions, 'semantic.write', 'semantic.approve'] }, CLI)
		await h.approvals.approve(h.projectId, opened.changeSet.id, { writeSequence: opened.changeSet.writeSequence, targetGeneration: opened.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		const before = remoteHead(h.remote, 'main')
		const blocked = await refusal(h.merges.merge(h.projectId, opened.changeSet.id, h.admin)) as MergeError
		expect(blocked.diagnostics).toEqual([
			expect.objectContaining({ code: 'merge.invalid_result' }),
			expect.objectContaining({ code: 'validation.resource_vanished', level: 'error', node: featureId, file: `semantic/features/${featureId}.json` }),
		])
		expect(remoteHead(h.remote, 'main')).toBe(before)
	}, GIT_HEAVY_MS)

	/** 讓「專案設定」職責也能寫和核准語意節點（changeOn 用它核准）。 */
	async function allowSemantic(h: Harness): Promise<void> {
		const role = (await projects.listRoles(h.projectId, CLI)).find(item => item.id === h.settingsRole)!
		await projects.updateRole(h.projectId, h.settingsRole, { permissions: [...role.permissions, 'semantic.write', 'semantic.approve'] }, CLI)
	}

	/** 在 `branch` 上透過變更集寫一批語意節點（核准、merge）。 */
	async function semanticOn(h: Harness, branch: string, batch: (engine: FileNativePersistence) => Promise<SemanticBatchInput>): Promise<void> {
		// 直接 push 的內容要先 fetch 進來，變更集才看得到。
		await h.fetcher.fetchNow(h.projectId)
		await changeOn(h, branch, async (engine) => { await applySemanticBatch(engine, await batch(engine)) })
	}

	// P1-04：錯誤只在來源分支那一邊才看得到。main 上有人直接刪掉 Feature 檔；release 上（透過服務，那時 Feature 還在）新增指向它的
	// Rule 的 Scenario。兩邊各自都通過驗證，合起來的結果裡 Scenario 指向不存在的 Rule，分支合併被擋。
	it('blocks a branch merge whose result is broken only by combining both sides: a reference added on the source to a Rule deleted on the target (P1-04)', async () => {
		const h = await harness()
		await allowSemantic(h)
		const featureId = generateUuidV7()
		const ruleId = generateUuidV7()
		const file = `.specdesk/semantic/features/${featureId}.json`
		pushTo(h.remote, 'main', (workTree) => {
			mkdirSync(join(workTree, '.specdesk/semantic/features'), { recursive: true })
			writeFileSync(join(workTree, file), resourceJsonBytes({ id: featureId, title: '表單', summary: '送出表單', rules: [{ id: ruleId, statement: '標題必填' }] }))
		}, 'a Feature on main')
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/main:refs/heads/${RELEASE}`)
		pushTo(h.remote, 'main', workTree => rmSync(join(workTree, file)), 'delete the Feature on main outside specdesk')
		await semanticOn(h, RELEASE, async () => ({ operations: [{ op: 'create', kind: 'scenario', data: { title: '送出', steps: [{ keyword: 'when', text: '送出' }, { keyword: 'then', text: '看到結果' }], demonstrates: [ruleId] } }] }))
		const before = remoteHead(h.remote, 'main')
		const refused = await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)) as BranchMergeError
		expect(refused.diagnostics).toEqual([
			expect.objectContaining({ code: 'branch_merge.invalid_result' }),
			expect.objectContaining({ code: 'validation.target_missing', level: 'error', target: ruleId }),
		])
		expect(remoteHead(h.remote, 'main')).toBe(before)
	}, GIT_HEAVY_MS)

	// P1-04（11 §2〔推得：D252、D255〕）：重複的 Rule 在 release 拿掉一份、在 develop 拿掉另一份，分支合併的結果裡 Rule 完全不見了。
	it('blocks a branch merge that makes an embedded ID on the target disappear: release and develop each dropped a different copy of a duplicate Rule (P1-04; 11 §2, D255)', async () => {
		const h = await harness()
		await allowSemantic(h)
		const ruleId = generateUuidV7()
		const [first, second] = [generateUuidV7(), generateUuidV7()].sort()
		pushTo(h.remote, 'main', (workTree) => {
			mkdirSync(join(workTree, '.specdesk/semantic/features'), { recursive: true })
			for (const id of [first!, second!]) writeFileSync(join(workTree, `.specdesk/semantic/features/${id}.json`), resourceJsonBytes({ id, title: `Feature ${id.slice(-4)}`, summary: '同一條 Rule 的兩份', rules: [{ id: ruleId, statement: '標題必填' }] }))
		}, 'a duplicate Rule on main')
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/main:refs/heads/${RELEASE}`, 'origin/main:refs/heads/develop')
		const drop = (owner: string) => async (engine: FileNativePersistence): Promise<SemanticBatchInput> => ({ operations: [{ op: 'delete', id: ruleId, owner }], expectedRevisions: { [owner]: (await engine.collection('feature').read(owner))!.revision } })
		await semanticOn(h, RELEASE, drop(first!))
		await semanticOn(h, 'develop', drop(second!))
		const refused = await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'develop' }, h.admin)) as BranchMergeError
		expect(refused.diagnostics).toEqual([
			expect.objectContaining({ code: 'branch_merge.invalid_result' }),
			expect.objectContaining({ code: 'validation.embedded_node_vanished', node: ruleId, file: `semantic/features/${first}.json` }),
		])
	}, GIT_HEAVY_MS)

	it('refuses to merge a merge change set whose source the target already contains (nothing left to merge)', async () => {
		const h = await harness()
		const external = pushTo(h.remote, RELEASE, workTree => editNote(workTree, 'Pushed'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'change_set' }>
		// 有人繞過服務把 release 直接 merge 進 main（fast-forward）。
		git(h.remote.workTree, 'push', '-q', 'origin', `${external}:refs/heads/main`)
		await h.approvals.approve(h.projectId, opened.changeSet.id, { writeSequence: 0, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		const refused = await refusal(h.merges.merge(h.projectId, opened.changeSet.id, h.admin)) as MergeError
		expect(refused.diagnostics.map(item => item.code)).toContain('merge.source_merged')
		expect(remoteHead(h.remote, 'main')).toBe(external)
	}, GIT_HEAVY_MS)

	it('never merges twice: a crash before the push re-pushes the same commit once; a crash after the push is settled by the next fetch and on startup (23 §5.1, D183)', async () => {
		const crash = { before: true, after: false }
		const h = await harness({ branchMerges: {
			afterRecordPending: async () => { if (crash.before) throw new Error('crash before the push') },
			afterPush: async () => { if (crash.after) throw new Error('crash after the push') },
		} })
		const hook = await installHook(h.remote, { branch: 'main' })
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const before = remoteHead(h.remote, 'main')
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash before the push')
		const [pending] = await branchStore.pending(h.projectId)
		expect(pending).toMatchObject({ sourceBranch: RELEASE, targetBranch: 'main', baseCommit: before })
		expect(remoteHead(h.remote, 'main')).toBe(before)
		// fetch 之後目的分支還是 base：結果不明，紀錄留著。
		await h.fetcher.fetchNow(h.projectId)
		expect(await branchStore.pending(h.projectId)).toHaveLength(1)
		crash.before = false
		const again = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(again).toMatchObject({ kind: 'merged', commit: pending!.mergeCommit, recovered: true })
		expect(hook.attempts()).toBe(1)
		// push 之後崩潰：遠端已經有 merge commit；下一次 fetch 照祖先關係記成已 merge，再按也不會有第二個 merge commit。
		crash.after = true
		await changeOn(h, RELEASE, engine => renameNote(engine, 'After'))
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash after the push')
		const landed = remoteHead(h.remote, 'main')
		const [unsettled] = await branchStore.pending(h.projectId)
		expect(unsettled?.mergeCommit).toBe(landed)
		// 服務重新啟動：有結果不明的紀錄的專案先 fetch，fetch 之後確定。
		const restarted = h.makeBranches()
		h.holder.branches = restarted
		await restarted.recoverOnStartup()
		expect(await branchStore.pending(h.projectId)).toEqual([])
		expect(await branchStore.get(h.projectId, unsettled!.id)).toMatchObject({ state: 'merged' })
		expect(await refusal(restarted.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))).toMatchObject({ code: 'branch_merge.up_to_date' })
		expect(hook.attempts()).toBe(2)
		const merges = git(h.remote.path, 'log', '--format=%H', '--merges', `${before}..main`).trim().split('\n')
		expect(merges).toHaveLength(2)
	}, GIT_HEAVY_MS)

	it('retries a non-fast-forward push over the new target, and does not retry a push refused by branch protection (D183, D24)', async () => {
		let moved: string | undefined
		const ref: { remote?: BareRepository } = {}
		const h = await harness({ branchMerges: { beforePush: async (attempt) => {
			if (attempt === 1 && moved === undefined && ref.remote) moved = pushTo(ref.remote, 'main', workTree => writeFileSync(join(workTree, 'code.txt'), 'c\n'), 'code PR')
		} } })
		ref.remote = h.remote
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const result = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'merged' }>
		expect(parentsOf(h.remote, result.commit)[0]).toBe(moved)
		const cleared = (await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.pending_cleared')
		expect(cleared).toHaveLength(1)
		// 分支保護：遠端明確拒絕、分支沒有動，不重試。
		await changeOn(h, RELEASE, engine => renameNote(engine, 'Protected'))
		const hook = await installHook(h.remote, { branch: 'main', reject: 'GH006: Protected branch update failed for refs/heads/main.' })
		const before = remoteHead(h.remote, 'main')
		const refused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
		expect(refused).toMatchObject({ code: 'branch_merge.push_rejected' })
		expect(hook.attempts()).toBe(1)
		expect(remoteHead(h.remote, 'main')).toBe(before)
		expect(await branchStore.pending(h.projectId)).toEqual([])
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.refused').at(-1)).toMatchObject({ details: { reason: 'push_rejected' } })
	}, GIT_HEAVY_MS)

	/** 專案的 fetch 健康紀錄（`project.fetch_failing`／`project.fetch_recovered`，22 §4〔推得：D202〕），由舊到新。 */
	async function fetchHealth(projectId: string) {
		return (await auditOf(projectId)).filter(event => event.action.startsWith('project.fetch_')).map(event => [event.action, event.details])
	}

	it('stops a branch merge whose fetch fails for a reason other than the credentials: nothing is recorded or refused and the project keeps its credentials (〔推得：D244〕, D205, D202)', async () => {
		const h = await harness({ http: true })
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const before = remoteHead(h.remote, 'main')
		const events = (await auditOf(h.projectId)).filter(event => event.action.startsWith('branch_merge.')).length
		// 遠端暫時連不上（HTTP 503）：暫時性的網路錯誤（D202）。人重試一次，還是失敗。
		h.http!.setUnavailable(true)
		for (let round = 0; round < 2; round++) {
			const refused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
			expect(refused).toMatchObject({ code: 'branch_merge.fetch_failed', failure: 'network' })
			expect(refused.message).toContain('nothing was merged')
			expect(refused.message).not.toMatch(/unable to access|503|127\.0\.0\.1/u)
		}
		expect(BRANCH_MERGE_ERROR_HTTP_STATUS['branch_merge.fetch_failed']).toBe(502)
		expect(await branchStore.pending(h.projectId)).toEqual([])
		expect((await auditOf(h.projectId)).filter(event => event.action.startsWith('branch_merge.'))).toHaveLength(events)
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(await fetchHealth(h.projectId)).toEqual([['project.fetch_failing', { failure: 'network' }]])
		expect(remoteHead(h.remote, 'main')).toBe(before)
		h.http!.setUnavailable(false)
		expect(await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).toMatchObject({ kind: 'merged' })
	}, GIT_HEAVY_MS)

	it('keeps an unknown branch merge and answers branch_merge.result_unknown when the fetch before merging again fails, also in the round after a non-fast-forward push (〔推得：D244〕, D183)', async () => {
		const crash = { before: true }
		const ref: { h?: Harness; moved?: string; armed: boolean; moveOnPush: boolean } = { armed: false, moveOnPush: false }
		const h = await harness({
			http: true,
			onFetchNow: () => {
				if (ref.armed) ref.h!.http!.setUnavailable(true)
			},
			branchMerges: {
				afterRecordPending: async () => { if (crash.before) throw new Error('crash before the push') },
				beforePush: async (attempt) => {
					// 第一次 push 之前有人推了別的 commit：non-fast-forward，紀錄留著，從 fetch 再做一次；第二輪的 fetch 連不上。
					if (!ref.moveOnPush || attempt !== 1) return
					ref.moveOnPush = false
					ref.moved = pushTo(ref.h!.remote, 'main', workTree => writeFileSync(join(workTree, 'code.txt'), 'c\n'), 'code PR')
					ref.armed = true
				},
			},
		})
		ref.h = h
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const before = remoteHead(h.remote, 'main')
		// 記下 commit 之後、push 之前中斷：結果不明（目的分支還是 base）。
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash before the push')
		crash.before = false
		const [pending] = await branchStore.pending(h.projectId)
		expect(pending).toMatchObject({ sourceBranch: RELEASE, targetBranch: 'main', baseCommit: before })
		h.http!.setUnavailable(true)
		const unknown = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
		expect(unknown).toMatchObject({ code: 'branch_merge.result_unknown', failure: 'network', recordedSourceCommit: pending!.sourceCommit })
		expect(unknown.message).not.toContain('nothing was merged')
		// 只有同一組來源和目的的紀錄算數：同一個目的分支、別的來源，這次請求確實沒有 merge 任何東西，照樣回應 fetch_failed。
		expect(await quietly(() => refusal(h.branches.merge(h.projectId, { source: 'develop', target: 'main' }, h.admin)))).toMatchObject({ code: 'branch_merge.fetch_failed', failure: 'network' })
		expect((await branchStore.pending(h.projectId)).map(item => item.id)).toEqual([pending!.id])
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.refused')).toEqual([])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 連線恢復：再按一次推同一個 commit。
		h.http!.setUnavailable(false)
		expect(await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).toMatchObject({ kind: 'merged', commit: pending!.mergeCommit, recovered: true })
		// non-fast-forward 之後的第二輪 fetch 失敗：紀錄留著，回應結果不明。
		await changeOn(h, RELEASE, engine => renameNote(engine, 'Second'))
		ref.moveOnPush = true
		const second = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
		ref.armed = false
		expect(second).toMatchObject({ code: 'branch_merge.result_unknown', failure: 'network' })
		const [kept] = await branchStore.pending(h.projectId)
		expect(kept).toBeDefined()
		expect(remoteHead(h.remote, 'main')).toBe(ref.moved)
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.refused')).toEqual([])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 連線恢復、fetch：目的分支已經移到不含記下的 commit 的地方，確定沒有落地，紀錄清掉；再合併照常進行。
		h.http!.setUnavailable(false)
		await h.fetcher.fetchNow(h.projectId)
		expect(await branchStore.pending(h.projectId)).toEqual([])
		const merged = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'merged' }>
		expect(parentsOf(h.remote, merged.commit)[0]).toBe(ref.moved)
	}, GIT_HEAVY_MS)

	it('answers branch.push_rejected, not failed credentials, when branch protection refuses creating a branch (D24, 23 §5.1 item 5)', async () => {
		const h = await harness()
		// GitLab 對不能建立保護分支的 deploy key 或 token：ref 層級的拒絕（`git push --porcelain` 把它寫到標準輸出）。
		const hook = await installHook(h.remote, { branch: 'release/2.0', reject: 'GitLab: You are not allowed to push code to protected branches on this project.' })
		const refused = await quietly(() => refusal(h.branches.createBranch(h.projectId, { name: 'release/2.0', from: { branch: 'develop' } }, h.admin)))
		expect(refused).toMatchObject({ code: 'branch.push_rejected', failure: 'rejected' })
		expect(hook.attempts()).toBe(1)
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(git(h.remote.path, 'for-each-ref', 'refs/heads/release/2.0').trim()).toBe('')
	}, GIT_HEAVY_MS)

	it('treats a branch merge or branch creation the host refuses for lack of write permission (HTTP 403) as a permission refusal, not as failed credentials; a 401 still is (D227, D119)', async () => {
		const crash = { before: false }
		const h = await harness({ http: true, branchMerges: { afterRecordPending: async () => { if (crash.before) throw new Error('crash before the push') } } })
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const before = remoteHead(h.remote, 'main')
		// GitHub 對沒有寫入權限的 token：通過認證之後回 HTTP 403。
		h.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
		const refused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
		expect(refused).toMatchObject({ code: 'branch_merge.push_rejected', failure: 'push_denied' })
		expect(refused.message).toContain('D227')
		expect(remoteHead(h.remote, 'main')).toBe(before)
		// 第一次 push 被明確拒絕：確定沒有落地，不留紀錄（23 §5 第 5 點）。
		expect(await branchStore.pending(h.projectId)).toEqual([])
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.refused').at(-1)).toMatchObject({ details: { reason: 'push_rejected', failure: 'push_denied' } })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 建立長期分支的 push 也一樣。
		expect(await quietly(() => refusal(h.branches.createBranch(h.projectId, { name: 'release/2.0', from: { branch: 'develop' } }, h.admin)))).toMatchObject({ code: 'branch.push_rejected', failure: 'push_denied' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 重推（記下 commit 之後崩潰，再按一次）被拒：只代表這一次沒有成功，紀錄留著，結果不明（23 §5 第 5 點〔推得：D183〕）。
		h.http!.setPushDenied(undefined)
		crash.before = true
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash before the push')
		const [pending] = await branchStore.pending(h.projectId)
		expect(pending).toBeDefined()
		crash.before = false
		h.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
		const repushRefused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
		expect(repushRefused).toMatchObject({ code: 'branch_merge.result_unknown', failure: 'push_denied' })
		expect(repushRefused.message).toContain('refused pushing the branch merge to main again')
		expect(repushRefused.message).toContain('D227')
		expect((await branchStore.pending(h.projectId)).map(item => item.mergeCommit)).toEqual([pending!.mergeCommit])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 補上寫入權限之後照常進行（推同一個 commit），不必更新認證。
		h.http!.setPushDenied(undefined)
		expect(await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).toMatchObject({ kind: 'merged', commit: pending!.mergeCommit, recovered: true })
		// token 在 push 時不被接受（401）才是認證失效（D119）。
		await changeOn(h, RELEASE, engine => renameNote(engine, 'After'))
		h.http!.setPushDenied('Invalid username or token.', { status: 401 })
		expect(await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))).toMatchObject({ code: 'project.credentials_invalid' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(true)
	}, GIT_HEAVY_MS)

	it('refuses a source that moved since the caller looked, and stops when the project is being archived (D185)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const seen = remoteHead(h.remote, RELEASE)
		pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'late.txt'), 'l\n'))
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main', expectedSourceCommit: seen }, h.admin))).toMatchObject({ code: 'branch_merge.source_moved' })
		expect(await refusal(h.branches.merge(h.projectId, { source: '../x', target: 'main' }, h.admin))).toMatchObject({ code: 'branch_merge.invalid_input' })
		h.merges.stopMerges(h.projectId)
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))).toMatchObject({ code: 'branch_merge.stopped' })
		h.merges.resumeMerges(h.projectId)
	}, GIT_HEAVY_MS)

	it('merges branches in the same process after the project is unarchived (D185)', async () => {
		const h = await harness()
		// 和伺服器 runtime 一樣接起來的封存流程（`runtime.ts` 的 hooks）。
		const lifecycle = createProjectLifecycle({
			projects: async () => projects,
			registry: h.registry,
			dataDirectory: h.home,
			hooks: {
				stopMerges: id => h.merges.stopMerges(id),
				resumeMerges: id => h.merges.resumeMerges(id),
				drainMergeQueue: id => h.merges.drainMergeQueue(id),
				stopFetch: id => h.fetcher.stopFetch(id),
				resumeFetch: id => h.fetcher.resumeFetch(id),
			},
		})
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await quietly(() => lifecycle.archive(h.projectId, h.admin))
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))).toMatchObject({ code: 'project.archived' })
		await lifecycle.unarchive(h.projectId, h.admin)
		expect(await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).toMatchObject({ kind: 'merged' })
	}, GIT_HEAVY_MS)

	it('queues a branch merge behind a change set merge into the same target (22 §3, 23 §5 item 6)', async () => {
		const gate = deferred()
		const entered = deferred()
		const queued = deferred()
		const hold = { on: false }
		const h = await harness({ merge: { beforePush: async () => {
			if (!hold.on) return
			entered.resolve()
			await gate.promise
		} }, onQueued: () => queued.resolve() })
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		// develop 上的變更集 merge 停在 push 之前；同時執行 release → develop 的分支合併。
		const opened = await h.service.open(h.projectId, { title: 'on develop', targetBranch: 'develop' }, h.admin)
		const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => renameNote(engine, 'Develop') })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		hold.on = true
		const changeSetMerge = h.merges.merge(h.projectId, opened.id, h.admin)
		await entered.promise
		hold.on = false
		const hook = await installHook(h.remote, { branch: 'develop' })
		const branchMerge = h.branches.merge(h.projectId, { source: RELEASE, target: 'develop' }, h.admin)
		// 分支合併確定已經排在佇列裡（在變更集的 merge 後面），才放行變更集的 push。
		await queued.promise
		gate.resolve()
		const first = await changeSetMerge
		const second = await branchMerge as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'merged' }>
		expect(second.kind).toBe('merged')
		expect(parentsOf(h.remote, second.commit)[0]).toBe(first.commit)
		// 兩次 push 各一次：分支合併等到變更集的 merge 落地才開始，沒有 non-fast-forward 重試。
		expect(hook.attempts()).toBe(2)
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.pending_cleared')).toEqual([])
	}, GIT_HEAVY_MS)

	it('backs up a merge change set with its source, and restores it as a merge change set with its external commits recomputed against the current target (22 §4.1, 23 §5.1, D184)', async () => {
		const h = await harness()
		const first = pushTo(h.remote, RELEASE, workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['ui'] })))
		const external = pushTo(h.remote, RELEASE, workTree => editNote(workTree, 'Pushed'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'change_set' }>
		const id = opened.changeSet.id
		await vi.waitFor(async () => expect(git(h.remote.path, 'for-each-ref', '--format=%(objectname)', `refs/specdesk/change-sets/${id}`).trim()).not.toBe(''), { timeout: 20_000, interval: 50 })
		const backup = git(h.remote.path, 'rev-parse', `refs/specdesk/change-sets/${id}`).trim()
		const body = messageOf(h.remote, backup)
		expect(body).toContain(`\nSpecdesk-Source: ${RELEASE}\nSpecdesk-Source-Commit: ${external}\n`)
		expect(parentsOf(h.remote, backup)).toContain(external)
		const tree = git(h.remote.path, 'rev-parse', `${backup}^{tree}`).trim()
		expect(verifyBackupMessage({ signer: keyring.changeSetBackups, project: h.slug }, body, tree, parentsOf(h.remote, backup))).toBe(true)
		expect(opened.externalCommits.map(item => item.commit)).toEqual([external, first])
		// 之後有人把第一個外部 commit 直接推進 main（fast-forward）：還原時以目前的 main 重新計算，不照備份的 Base。
		git(h.remote.workTree, 'push', '-q', 'origin', `${first}:refs/heads/main`)
		// 資料庫遺失（這個變更集的紀錄不見了），再從備份還原：仍然是合併變更集，外部 commit 照簽章重新找出來。
		await h.service.close()
		await database.db.deleteFrom('change_set_external_commits').where('change_set_id', '=', id).execute()
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', id).execute()
		await database.db.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', id).execute()
		// 這裡不 fetch：還原自己先 fetch，以遠端目前的 main 計算（本機的遠端追蹤分支還是舊的）。
		expect(git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()).not.toBe(first)
		const restored = await quietly(() => h.service.restoreBackup(h.projectId, id, h.admin))
		expect(restored).toMatchObject({ id, kind: 'merge-change-set', source: { branch: RELEASE, commit: external }, draft: true, targetBranch: 'main' })
		expect((await h.service.get(h.projectId, id, h.admin)).externalCommits).toEqual([{ commit: external, paths: [TEST_NOTE_PATH] }])
		await h.service.markReady(h.projectId, id, h.admin)
		await h.approvals.approve(h.projectId, id, { writeSequence: restored.writeSequence, targetGeneration: restored.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		const merged = await h.merges.merge(h.projectId, id, h.admin)
		expect(parentsOf(h.remote, merged.commit)[1]).toBe(external)
	}, GIT_HEAVY_MS)

	it('takes only long-lived branches as change set targets, when opening, retargeting and merging (23 §5.1, D83)', async () => {
		const h = await harness()
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/feature/x')
		await h.fetcher.fetchNow(h.projectId)
		expect(await refusal(h.service.open(h.projectId, { title: 'x', targetBranch: 'feature/x' }, h.admin))).toMatchObject({ code: 'change_set.not_long_lived' })
		const opened = await h.service.open(h.projectId, { title: 'release work', targetBranch: RELEASE }, h.admin)
		expect(await refusal(h.service.retarget(h.projectId, opened.id, { targetBranch: 'feature/x' }, h.admin))).toMatchObject({ code: 'change_set.not_long_lived' })
		const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['ui']) })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		// 專案預設分支上的設定把 release/* 拿掉：release/1.0 不再是長期分支（D166），merge 擋下。
		pushTo(h.remote, 'main', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, branches: { ...GIT_FLOW, longLived: ['main', 'develop', 'hotfix/*'] } })))
		await h.fetcher.fetchNow(h.projectId)
		const refused = await refusal(h.merges.merge(h.projectId, opened.id, h.admin)) as MergeError
		expect(refused.diagnostics.map(item => item.code)).toContain('merge.not_long_lived')
	}, GIT_HEAVY_MS)

	it('creates long-lived branches from a long-lived branch or a reachable tag, only with branch.create, and never over an existing branch (23 §5.1 item 5, D83, D180)', async () => {
		const ref: { remote?: BareRepository } = {}
		const h = await harness({ branchMerges: { beforeCreatePush: async (name) => {
			if (name === 'release/2.2' && ref.remote) git(ref.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/release/2.2')
		} } })
		ref.remote = h.remote
		const develop = remoteHead(h.remote, 'develop')
		expect(await h.branches.createBranch(h.projectId, { name: 'release/2.0', from: { branch: 'develop' } }, h.admin)).toEqual({ branch: 'release/2.0', commit: develop })
		expect(remoteHead(h.remote, 'release/2.0')).toBe(develop)
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch.created')).toMatchObject([{ details: { branch: 'release/2.0', commit: develop, fromBranch: 'develop' } }])
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'release/2.0', from: { branch: 'main' } }, h.admin))).toMatchObject({ code: 'branch.exists' })
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'feature/y', from: { branch: 'main' } }, h.admin))).toMatchObject({ code: 'branch.not_long_lived' })
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/feature/x')
		await h.fetcher.fetchNow(h.projectId)
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'hotfix/1', from: { branch: 'feature/x' } }, h.admin))).toMatchObject({ code: 'branch.source_not_long_lived' })
		// tag：annotated tag 剝到 commit；tag 指到不在任何長期分支上的 commit 時拒絕。
		const mainTip = remoteHead(h.remote, 'main')
		git(h.remote.workTree, 'tag', '-a', '-m', 'v1', 'v1.0', mainTip)
		const orphan = pushTo(h.remote, 'feature/x', workTree => writeFileSync(join(workTree, 'x.txt'), 'x\n'))
		git(h.remote.workTree, 'tag', 'only-feature', orphan)
		git(h.remote.workTree, 'push', '-q', 'origin', 'refs/tags/v1.0', 'refs/tags/only-feature')
		expect(await h.branches.createBranch(h.projectId, { name: 'hotfix/1.0.1', from: { tag: 'v1.0' } }, h.admin)).toEqual({ branch: 'hotfix/1.0.1', commit: mainTip })
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'hotfix/x', from: { tag: 'only-feature' } }, h.admin))).toMatchObject({ code: 'branch.tag_unreachable' })
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'hotfix/y', from: { tag: 'nope' } }, h.admin))).toMatchObject({ code: 'branch.source_missing' })
		// 檢查之後、push 之前別人先建立了同名的分支：「必須不存在」的租約擋下，不覆蓋。
		expect(await quietly(() => refusal(h.branches.createBranch(h.projectId, { name: 'release/2.2', from: { branch: 'develop' } }, h.admin)))).toMatchObject({ code: 'branch.exists' })
		expect(remoteHead(h.remote, 'release/2.2')).toBe(mainTip)
		// 權限：branch.create；Agent token 不行。
		const writerRole = (await projects.createRole(h.projectId, { name: 'writer', permissions: ['config.write', 'branch.merge'] }, CLI)).id
		const writer = await account()
		await projects.addMember(h.projectId, { accountId: writer.accountId, roleIds: [writerRole] }, CLI)
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'release/3.0', from: { branch: 'main' } }, writer))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['branch.create'] })
		const agent = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['config.write'] }, h.admin)
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'release/3.0', from: { branch: 'main' } }, { kind: 'account', accountId: h.admin.accountId, via: { tokenId: agent.token.id, projectId: h.projectId, permissions: ['config.write'] } }))).toMatchObject({ code: 'branch_merge.agent_token' })
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'release/3.0', from: { branch: 'main', tag: 'v1.0' } }, h.admin))).toMatchObject({ code: 'branch.invalid_input' })
	}, GIT_HEAVY_MS)

	// ---- 第 2 輪 review（PR #37）的回歸測試 ----

	/** 在遠端的工作目錄組一個 commit：tree 從 `from` 開始，`replace` 的路徑換成另一個 commit 的版本，parent 照給的順序。不移動任何 ref。 */
	function craft(remote: BareRepository, input: Readonly<{ from: string; replace: Readonly<Record<string, string>>; parents: readonly string[]; message: string }>): string {
		const wt = remote.workTree
		git(wt, 'fetch', '-q', 'origin')
		git(wt, 'read-tree', input.from)
		for (const [path, fromCommit] of Object.entries(input.replace)) {
			const [meta] = git(wt, 'ls-tree', fromCommit, '--', path).trim().split('\t')
			const [mode, , oid] = meta!.split(' ')
			git(wt, 'update-index', '--add', '--cacheinfo', `${mode},${oid},${path}`)
		}
		const tree = git(wt, 'write-tree').trim()
		const commit = git(wt, 'commit-tree', tree, ...input.parents.flatMap(parent => ['-p', parent]), '-m', input.message).trim()
		git(wt, 'read-tree', 'HEAD')
		return commit
	}

	/** 遠端的完整複本（`--mirror`：連同 `refs/specdesk/*`），給同一個平台上另一個專案綁定（D136：不能綁同一個 repo）。 */
	async function mirrorOf(remote: BareRepository): Promise<BareRepository> {
		const dir = await makeDirectoryOutsideGit('specdesk-mirror-')
		const path = join(dir, `mirror-${randomBytes(3).toString('hex')}.git`)
		git(dir, 'clone', '-q', '--mirror', remote.path, path)
		const workTree = join(dir, 'work')
		git(dir, 'clone', '-q', path, workTree)
		git(workTree, 'config', 'user.name', 'test')
		git(workTree, 'config', 'user.email', 'test@example.invalid')
		const mirror: BareRepository = { path, url: `file://${path}`, workTree, dispose: () => rm(dir, { recursive: true, force: true }) }
		cleanups.push(mirror.dispose)
		return mirror
	}

	function noteRenamed(name: string) {
		return (workTree: string) => editNote(workTree, name)
	}

	type Opened = Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'change_set' }>

	it('flags a merge that takes a resource back to a parent from the target history: matching an out-of-range parent counts unless it also matches the merge base (review PROBE A, 23 §5.1)', async () => {
		const h = await harness()
		const initial = remoteHead(h.remote, 'main')
		const d1 = await changeOn(h, 'develop', engine => setModules(engine, ['ui']))
		// M 的 parent 是 develop 目前的 commit（D1）和舊的 commit；workspace.json 取舊的版本，等於把 develop 上核准過的修改改回去。
		const m = craft(h.remote, { from: d1, replace: { '.specdesk/workspace.json': initial }, parents: [d1, initial], message: 'innocent looking merge' })
		git(h.remote.workTree, 'push', '-q', 'origin', `${m}:refs/heads/${RELEASE}`)
		const result = await h.branches.merge(h.projectId, { source: RELEASE, target: 'develop' }, h.admin)
		expect(result).toMatchObject({ kind: 'change_set', externalCommits: [{ commit: m, paths: ['.specdesk/workspace.json'] }] })
		expect((JSON.parse(git(h.remote.path, 'show', 'refs/heads/develop:.specdesk/workspace.json')) as { modules: string[] }).modules).toEqual(['ui'])
	}, GIT_HEAVY_MS)

	it('in a criss-cross history, judges each merge against the merge base of its own parents: a clean merge passes, a revert to a target parent is flagged (23 §5.1)', async () => {
		const h = await harness()
		const a = pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'a.txt'), 'a\n'), 'main work')
		const b = pushTo(h.remote, RELEASE, workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['ui'] })), 'release work')
		// criss-cross：main 和 release 各自 merge 對方，之後的 merge base 有兩個（a 和 b）。
		const wt = h.remote.workTree
		git(wt, 'checkout', '-q', '-B', 'cc-main', a)
		git(wt, 'merge', '-q', '--no-ff', '-m', 'main takes release', b)
		const mainTip = git(wt, 'rev-parse', 'HEAD').trim()
		git(wt, 'checkout', '-q', '-B', 'cc-release', b)
		git(wt, 'merge', '-q', '--no-ff', '-m', 'release takes main', a)
		const releaseMerge = git(wt, 'rev-parse', 'HEAD').trim()
		git(wt, 'push', '-q', 'origin', `${mainTip}:refs/heads/main`, `${releaseMerge}:refs/heads/${RELEASE}`)
		expect(git(wt, 'merge-base', '--all', mainTip, releaseMerge).trim().split('\n').sort()).toEqual([a, b].sort())
		// r 的 parents 是 releaseMerge 和 a，merge base 是 a：releaseMerge 那一邊改過 workspace.json，r 卻取 a 的版本（丟掉那一邊的修改），算改到。
		const r = craft(h.remote, { from: releaseMerge, replace: { '.specdesk/workspace.json': a }, parents: [releaseMerge, a], message: 'take the old settings back' })
		git(wt, 'push', '-q', 'origin', `${r}:refs/heads/${RELEASE}`)
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.kind).toBe('change_set')
		expect(opened.externalCommits.find(item => item.commit === r)).toEqual({ commit: r, paths: ['.specdesk/workspace.json'] })
		// releaseMerge 是 b 和 a 乾淨的 merge（merge base 是最初的 commit，只有 b 那一邊改過 workspace.json，採用的就是它），不算。
		expect(opened.externalCommits.map(item => item.commit)).toEqual([r])
	}, GIT_HEAVY_MS)

	it('handles octopus merges strictly: any path that differs from any parent counts (23 §5.1)', async () => {
		const h = await harness()
		const wt = h.remote.workTree
		git(wt, 'fetch', '-q', 'origin')
		const tip = remoteHead(h.remote, RELEASE)
		git(wt, 'checkout', '-q', '-B', 'o1', tip)
		editJson(wt, 'workspace.json', value => ({ ...value, modules: ['ui'] }))
		git(wt, 'commit', '-qam', 'side one')
		const s1 = git(wt, 'rev-parse', 'HEAD').trim()
		git(wt, 'checkout', '-q', '-B', 'o2', tip)
		noteRenamed('Octo')(wt)
		git(wt, 'commit', '-qam', 'side two')
		const s2 = git(wt, 'rev-parse', 'HEAD').trim()
		git(wt, 'checkout', '-q', '-B', 'o3', tip)
		writeFileSync(join(wt, 'three.txt'), '3\n')
		git(wt, 'add', '-A')
		git(wt, 'commit', '-qm', 'side three')
		git(wt, 'merge', '-q', '--no-ff', '-m', 'octopus', 'o1', 'o2')
		const octopus = git(wt, 'rev-parse', 'HEAD').trim()
		expect(git(wt, 'rev-parse', `${octopus}^@`).trim().split('\n')).toHaveLength(3)
		// 另一個 octopus 在 merge 時另外改了 workspace.json：和三個 parent 都不同，算。
		git(wt, 'checkout', '-q', '-B', 'o4', tip)
		writeFileSync(join(wt, 'four.txt'), '4\n')
		git(wt, 'add', '-A')
		git(wt, 'commit', '-qm', 'side four')
		git(wt, 'checkout', '-q', '-B', 'o5', tip)
		writeFileSync(join(wt, 'five.txt'), '5\n')
		git(wt, 'add', '-A')
		git(wt, 'commit', '-qm', 'side five')
		git(wt, 'checkout', '-q', octopus)
		git(wt, 'merge', '-q', '--no-ff', '--no-commit', 'o4', 'o5')
		editJson(wt, 'workspace.json', value => ({ ...value, modules: ['ui', 'i18n'] }))
		git(wt, 'add', '-A')
		git(wt, 'commit', '-qm', 'evil octopus')
		const evilOctopus = git(wt, 'rev-parse', 'HEAD').trim()
		git(wt, 'push', '-q', 'origin', `HEAD:refs/heads/${RELEASE}`)
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		// 乾淨的 octopus 也算：workspace.json 和 o3 那一邊不同、測試用 note 和 o1、o3 那一邊不同（octopus 一律從嚴）。
		expect(opened.externalCommits.map(item => item.commit).sort()).toEqual([s1, s2, octopus, evilOctopus].sort())
		expect(opened.externalCommits.find(item => item.commit === octopus)?.paths).toEqual([`.specdesk/${TEST_NOTE_PATH}`, '.specdesk/workspace.json'])
		expect(opened.externalCommits.find(item => item.commit === evilOctopus)?.paths).toEqual([`.specdesk/${TEST_NOTE_PATH}`, '.specdesk/workspace.json'])
	}, GIT_HEAVY_MS)

	it('does not flag again the external commits a signed merge change set already approved downstream: main → staging → production (23 §5.1〔推得：D180、D216〕)', async () => {
		const h = await harness({
			branches: { longLived: ['main', 'staging', 'production'], changeSetTargets: ['main'], branchMerges: [{ from: 'main', to: 'staging' }, { from: 'staging', to: 'production' }], defaultTarget: 'main', archive: 'main' },
			branchNames: ['staging', 'production'],
		})
		const external = pushTo(h.remote, 'main', noteRenamed('Pushed on main'))
		const opened = await h.branches.merge(h.projectId, { source: 'main', target: 'staging' }, h.admin) as Opened
		expect(opened.externalCommits.map(item => item.commit)).toEqual([external])
		await h.approvals.approve(h.projectId, opened.changeSet.id, { writeSequence: 0, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		await h.merges.merge(h.projectId, opened.changeSet.id, h.admin)
		// staging → production：外部 commit 已經在 main → staging 的合併變更集核准過，不再找出來，直接合併。
		const downstream = await h.branches.merge(h.projectId, { source: 'staging', target: 'production' }, h.admin)
		expect(downstream.kind).toBe('merged')
	}, GIT_HEAVY_MS)

	it('treats a commit signed in another project of the same platform as external (review PROBE B, D224)', async () => {
		const hB = await harness()
		const mirror = await mirrorOf(hB.remote)
		const hA = await harness({ remote: mirror })
		// 專案 A 的管理者在 A 裡寫入、核准、merge；簽章用同一個平台金鑰。
		const signedInA = await changeOn(hA, 'develop', engine => renameNote(engine, 'Injected from project A'))
		git(hB.remote.workTree, 'fetch', '-q', mirror.path, 'develop')
		git(hB.remote.workTree, 'push', '-q', 'origin', `${signedInA}:refs/heads/${RELEASE}`)
		const before = remoteHead(hB.remote, 'main')
		const result = await hB.branches.merge(hB.projectId, { source: RELEASE, target: 'main' }, hB.admin)
		expect(result).toMatchObject({ kind: 'change_set', externalCommits: [{ commit: signedInA, paths: [`.specdesk/${TEST_NOTE_PATH}`] }] })
		expect(remoteHead(hB.remote, 'main')).toBe(before)
	}, GIT_HEAVY_MS)

	it('settles a change set as merged only from a merge commit signed for this project; one signed for another slug is a claim (D216, D224)', async () => {
		const h = await harness()
		const results: Record<string, unknown> = {}
		for (const slug of [`${h.slug}-other`, h.slug]) {
			const opened = await h.service.open(h.projectId, { title: `signed for ${slug}`, targetBranch: 'develop' }, h.admin)
			await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => renameNote(engine, `P ${slug}`) })
			const parent = remoteHead(h.remote, 'develop')
			const tree = git(h.remote.path, 'rev-parse', `${parent}^{tree}`).trim()
			const message = signMergeMessage({ signer: keyring.changeSetMerges, project: slug }, formatMergeMessage({ title: 'x', changeSetId: opened.id, targetBranch: 'develop', authors: [], approvedBy: [], mergedBy: { displayName: 'x', accountId: 'x', via: '' } }), tree, [parent])
			const commit = git(h.remote.path, 'commit-tree', tree, '-p', parent, '-m', message).trim()
			git(h.remote.path, 'update-ref', 'refs/heads/develop', commit, parent)
			await quietly(() => h.fetcher.fetchNow(h.projectId))
			const record = await store.get(h.projectId, opened.id)
			results[slug === h.slug ? 'own' : 'other'] = { state: record?.state, claim: record?.mergeClaimCommit === commit }
		}
		expect(results).toEqual({ other: { state: 'open', claim: true }, own: { state: 'merged', claim: false } })
	}, GIT_HEAVY_MS)

	it('restores a merge change set backup only with this project\'s signature: another project cannot, a project rebuilt with the same slug can (D224, 23 §5.1)', async () => {
		const h1 = await harness()
		pushTo(h1.remote, RELEASE, noteRenamed('Pushed'))
		const opened = await h1.branches.merge(h1.projectId, { source: RELEASE, target: 'main' }, h1.admin) as Opened
		const id = opened.changeSet.id
		await vi.waitFor(async () => expect(git(h1.remote.path, 'for-each-ref', `refs/specdesk/change-sets/${id}`).trim()).not.toBe(''), { timeout: 20_000, interval: 50 })
		const mirror = await mirrorOf(h1.remote)
		// 資料庫遺失：刪掉專案（遠端的備份留著）。
		await h1.service.close()
		await projects.archive(h1.projectId, h1.admin)
		const platformAdmin: Account = { kind: 'account', accountId: (await accounts.createAccount({ username: `admin-${randomBytes(4).toString('hex')}`, admin: true }, { kind: 'system' })).account.id }
		const target = await projects.beginDelete(h1.projectId, { confirmName: h1.slug }, platformAdmin)
		await projects.finishDelete(target.id, platformAdmin, {}, [deleteProjectChangeSetRows, deleteProjectBranchMergeRows, deleteProjectLastValidSettingsRows, deleteProjectRepositoryRows])
		// 同一個平台上另一個專案（slug 不同）綁定這個 repo 的複本：簽章驗不過，不能還原成合併變更集。
		const other = await harness({ remote: mirror })
		expect(await refusal(other.service.restoreBackup(other.projectId, id, other.admin))).toMatchObject({ code: 'change_set.backup_unverified' })
		expect(await store.get(other.projectId, id)).toBeUndefined()
		// 用同一個 slug 重建專案：舊的簽章仍然有效（D224）。
		const rebuilt = await harness({ remote: h1.remote, slug: h1.slug })
		const restored = await quietly(() => rebuilt.service.restoreBackup(rebuilt.projectId, id, rebuilt.admin))
		expect(restored).toMatchObject({ id, kind: 'merge-change-set', source: { branch: RELEASE } })
	}, GIT_HEAVY_MS)

	it('refuses a hand-made merge change set backup, and needs branch.merge to restore one (review PROBE E, 23 §5.1)', async () => {
		const h = await harness()
		const wt = h.remote.workTree
		git(wt, 'fetch', '-q', 'origin')
		const mainTip = remoteHead(h.remote, 'main')
		git(wt, 'checkout', '-q', '-B', 'evil-x', mainTip)
		await mkdir(join(wt, '.github', 'workflows'), { recursive: true })
		writeFileSync(join(wt, '.github', 'workflows', 'evil.yml'), 'on: push\n')
		git(wt, 'add', '-A')
		git(wt, 'commit', '-q', '-m', 'never on any branch')
		const x = git(wt, 'rev-parse', 'HEAD').trim()
		const id = generateUuidV7()
		const name = (await accounts.getAccount(h.admin.accountId)).displayName
		const message = formatBackupMessage({ changeSetId: id, targetBranch: 'main', baseCommit: mainTip, createdBy: { accountId: h.admin.accountId, displayName: name, via: '' }, title: `Merge branch '${RELEASE}' into main`, authors: [], conflicts: [], sequence: 0, source: { branch: RELEASE, commit: x } })
		const backup = git(wt, 'commit-tree', git(wt, 'rev-parse', `${x}^{tree}`).trim(), '-p', x, '-m', message).trim()
		git(wt, 'push', '-q', 'origin', `${backup}:refs/specdesk/change-sets/${id}`)
		const writerRole = (await projects.createRole(h.projectId, { name: 'writer', permissions: ['config.write'] }, CLI)).id
		const writer = await account()
		await projects.addMember(h.projectId, { accountId: writer.accountId, roleIds: [writerRole] }, CLI)
		expect(await refusal(h.service.restoreBackup(h.projectId, id, writer))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['branch.merge'] })
		// 沒有撰寫權限、也沒有 branch.merge 的人：在讀遠端的備份之前就拒絕，不洩漏備份存不存在（不存在的 ID 也一樣）。
		const readerRole = (await projects.createRole(h.projectId, { name: 'reader', permissions: [] }, CLI)).id
		const reader = await account()
		await projects.addMember(h.projectId, { accountId: reader.accountId, roleIds: [readerRole] }, CLI)
		expect(await refusal(h.service.restoreBackup(h.projectId, id, reader))).toMatchObject({ code: 'auth.scope_denied' })
		expect(await refusal(h.service.restoreBackup(h.projectId, generateUuidV7(), reader))).toMatchObject({ code: 'auth.scope_denied' })
		expect(await refusal(h.service.restoreBackup(h.projectId, id, h.admin))).toMatchObject({ code: 'change_set.backup_unverified' })
		expect(await store.get(h.projectId, id)).toBeUndefined()
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/change-sets/${id}`).trim()).toBe('')
	}, GIT_HEAVY_MS)

	it('needs approval for a write that takes a source change back to the target version (review PROBE C, 23 §5.1)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await changeOn(h, RELEASE, engine => renameNote(engine, 'From release'))
		pushTo(h.remote, 'main', noteRenamed('From main'))
		const mainModules = (JSON.parse(git(h.remote.path, 'show', 'refs/heads/main:.specdesk/workspace.json')) as { modules: string[] }).modules
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.conflicts).toEqual([`.specdesk/${TEST_NOTE_PATH}`])
		// 衝突採用目的分支的版本：唯一不需要核准的情況。
		await h.service.acceptTarget(h.projectId, opened.changeSet.id, { path: TEST_NOTE_PATH }, h.admin)
		expect((await h.approvals.status(h.projectId, opened.changeSet.id, h.admin)).changedCategories).toEqual([])
		expect((await h.service.get(h.projectId, opened.changeSet.id, h.admin)).reviewPaths).toEqual([])
		// 把來源的 workspace.json 修改改回目的分支的版本：head 和 base 相同，但和以資源為單位合併的結果不同，算寫入、要核准。
		await h.service.write(h.projectId, opened.changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, mainModules) })
		expect((await h.approvals.status(h.projectId, opened.changeSet.id, h.admin)).changedCategories).toEqual(['config'])
		// 詳細頁列出核准範圍：改回目的分支版本的資源也在裡面（`changedPaths` 看不到它，因為 head 和 base 相同）。
		const detail = await h.service.get(h.projectId, opened.changeSet.id, h.admin)
		expect(detail.changedPaths).not.toContain('workspace.json')
		expect(detail.reviewPaths).toEqual([{ path: 'workspace.json', category: 'config' }])
		await h.service.markReady(h.projectId, opened.changeSet.id, h.admin)
		const refused = await refusal(h.merges.merge(h.projectId, opened.changeSet.id, h.admin)) as MergeError
		expect(refused.diagnostics.map(item => item.code)).toContain('merge.approvals')
		// 核准範圍讀不到（例如 git 失敗：這裡讓來源 commit 不存在）時，詳細頁照樣回應，這一欄是空的，和 `changedPaths` 一樣。
		await database.db.updateTable('change_sets').set({ source_commit: 'f'.repeat(40) }).where('id', '=', opened.changeSet.id).execute()
		expect(await quietly(() => h.service.get(h.projectId, opened.changeSet.id, h.admin))).toMatchObject({ id: opened.changeSet.id, reviewPaths: [] })
	}, GIT_HEAVY_MS)

	it('recomputes the approval scope after the target advances and the merge change set syncs (23 §5.1)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await changeOn(h, RELEASE, engine => renameNote(engine, 'From release'))
		pushTo(h.remote, 'main', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['i18n'] })))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		const id = opened.changeSet.id
		expect((await h.approvals.status(h.projectId, id, h.admin)).changedCategories).toEqual([])
		// 目的分支前進（Workspace 以外的檔案），同步之後 base 換了：只有來源改到的資源照樣不需要核准。
		const advanced = pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'code.txt'), 'c\n'), 'code PR')
		await h.fetcher.fetchNow(h.projectId)
		expect((await store.get(h.projectId, id))?.baseCommit).toBe(advanced)
		expect((await h.approvals.status(h.projectId, id, h.admin)).changedCategories).toEqual([])
		// 把來源的 note 修改改回目的分支的版本，再前進一次、同步：寫入照樣算進核准範圍。
		await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: engine => renameNote(engine, 'Owner') })
		const original = testNoteTitle(git(h.remote.path, 'show', `refs/heads/main:.specdesk/${TEST_NOTE_PATH}`)) as string
		await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: engine => renameNote(engine, original) })
		const again = pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'code2.txt'), 'c\n'), 'code PR 2')
		await h.fetcher.fetchNow(h.projectId)
		expect((await store.get(h.projectId, id))?.baseCommit).toBe(again)
		expect((await h.approvals.status(h.projectId, id, h.admin)).changedCategories).toEqual(['config'])
	}, GIT_HEAVY_MS)

	it('keeps the default branch settings valid when defaultTarget or archive is inconsistent: other long-lived branches keep working, the view warns (P0-14)', async () => {
		const h = await harness()
		pushTo(h.remote, 'main', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, branches: { ...GIT_FLOW, defaultTarget: 'main', archive: 'notes' } })))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.settings.projectSettings(h.projectId)).state).toBe('valid')
		expect(await h.settings.longLivedBranches(h.projectId)).toEqual(GIT_FLOW.longLived)
		expect((await h.service.open(h.projectId, { title: 'on develop', targetBranch: 'develop' }, h.admin)).targetBranch).toBe('develop')
		expect((await h.settings.view(h.projectId, h.admin)).warnings.map(item => item.code)).toEqual(['workspace.default_target_not_allowed', 'workspace.archive_not_long_lived'])
	}, GIT_HEAVY_MS)

	it('blocks merging a merge change set whose content went back to the target version, and merges one rebuilt from an older backup after approval (D208, 23 §5.1)', async () => {
		for (const source of ['none', 'backup'] as const) {
			const h = await harness()
			pushTo(h.remote, RELEASE, noteRenamed('Pushed'))
			const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
			const record = (await store.get(h.projectId, opened.changeSet.id))!
			// 重建的紀錄（資料目錄遺失之後，23 §6）：`none` 是沒有任何備份、內容回到目的分支的版本；`backup` 是從比較舊的備份還原，
			// 只少了最後幾次寫入（兩種都標成內容遺失，D208）。這裡只看 merge 的限制，內容沿用原本的 head。
			const rebuilt = await store.recordRebuilt(h.projectId, record.id, { baseCommit: record.baseCommit, headCommit: record.headCommit, source, contentLost: true, contentReset: source === 'none', lostReason: source === 'none' ? 'no_backup' : 'stale_backup', conflicts: [], syncCount: record.syncCount, ignoredPaths: [], droppedConflicts: [], salvagedPath: null, salvaged: false, backupCommit: null, backupSequence: null, foreignBackup: null })
			expect(rebuilt.contentLostAt).not.toBeNull()
			if (source === 'none') {
				// 合併變更集的來源（P0-18：Workbench 看得到 merge 會不會捨棄來源的修改，D127、D180）：讀它固定的來源 commit。
				const detail = await h.service.get(h.projectId, record.id, h.admin)
				expect(await h.settings.readAtChangeSetPoint(h.projectId, record.id, 'source', h.admin)).toMatchObject({ state: 'valid', commit: detail.source!.commit })
				expect(await h.settings.readAtChangeSetPoint(h.projectId, record.id, 'base', h.admin)).toMatchObject({ commit: detail.baseCommit })
				await expect(h.settings.readAtChangeSetPoint(h.projectId, record.id, detail.source!.commit, h.admin)).rejects.toMatchObject({ code: 'workspace.invalid_at' })
			}
			// Workbench 照 `contentResetAt` 分辨兩種（P0-18）：只有內容整個回到目的分支的合併變更集被擋。
			const view = await h.service.get(h.projectId, record.id, h.admin)
			expect(view.contentLostAt).not.toBeNull()
			if (source === 'none') expect(view.contentResetAt).not.toBeNull()
			else expect(view.contentResetAt).toBeNull()
			await h.service.markReady(h.projectId, record.id, h.admin)
			await h.approvals.approve(h.projectId, record.id, { writeSequence: rebuilt.writeSequence, targetGeneration: rebuilt.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
			const before = remoteHead(h.remote, 'main')
			if (source === 'none') {
				const refused = await refusal(h.merges.merge(h.projectId, record.id, h.admin)) as MergeError
				expect(refused.diagnostics.map(item => item.code)).toContain('merge.content_lost')
				expect(remoteHead(h.remote, 'main')).toBe(before)
				expect((await h.service.abandon(h.projectId, record.id, h.admin)).state).toBe('abandoned')
			}
			else {
				const merged = await h.merges.merge(h.projectId, record.id, h.admin)
				expect(merged.changeSet.state).toBe('merged')
			}
		}
	}, GIT_HEAVY_MS * 2)

	// P0-18：Workbench 的分支頁（遠端的分支、長期分支、結果還不明的分支合併；只讀，成員就能看）。
	it('shows members the remote branches, which are long-lived, and the branch merges whose outcome is unknown', async () => {
		const crash = { before: true }
		const during: { h?: Harness; seen?: unknown } = {}
		const h = await harness({ branchMerges: { afterRecordPending: async () => {
			if (!crash.before) return
			// push 進行中（紀錄已經寫下）：這個程序自己正在 push 的不算結果不明。
			during.seen = (await during.h!.branches.overview(during.h!.projectId, during.h!.admin)).pendingMerges
			throw new Error('crash before the push')
		} } })
		during.h = h
		const first = await h.branches.overview(h.projectId, h.admin)
		expect(first.longLived).toEqual(GIT_FLOW.longLived)
		expect(first.branches.map(branch => [branch.name, branch.longLived])).toEqual([['develop', true], ['main', true], [RELEASE, true]])
		expect(first.branches.find(branch => branch.name === 'main')!.commit).toBe(remoteHead(h.remote, 'main'))
		expect(first.pendingMerges).toEqual([])
		// 長期分支樣式以外的分支也列出來（標成不是長期分支）；變更集備份用的 specdesk/<id> 不列。
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/feature/x', `main:refs/heads/specdesk/${'0'.repeat(8)}-0000-7000-8000-000000000000`)
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.branches.overview(h.projectId, h.admin)).branches.map(branch => [branch.name, branch.longLived])).toEqual([['develop', true], ['feature/x', false], ['main', true], [RELEASE, true]])
		// 結果不明的分支合併（push 之前崩潰，紀錄留著）。
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash before the push')
		expect(during.seen).toEqual([])
		const pending = (await h.branches.overview(h.projectId, h.admin)).pendingMerges
		expect(pending).toEqual([expect.objectContaining({ source: RELEASE, target: 'main', sourceCommit: remoteHead(h.remote, RELEASE) })])
		// 不是成員的人：找不到專案（不分辨專案存不存在）。
		const outsider = await account()
		await expect(h.branches.overview(h.projectId, outsider)).rejects.toMatchObject({ code: 'project.not_found' })
		crash.before = false
	}, GIT_HEAVY_MS)

	it('labels a merge change set backup with its source, which restoring it needs branch.merge for (23 §5.1)', async () => {
		const h = await harness()
		pushTo(h.remote, RELEASE, noteRenamed('Pushed'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		await expect.poll(async () => (await h.service.listBackups(h.projectId, h.admin)).find(backup => backup.id === opened.changeSet.id)?.source ?? null, { timeout: 4_000 }).toEqual({ branch: RELEASE, commit: opened.changeSet.source!.commit })
	}, GIT_HEAVY_MS)

	it('lists only merge change set backups to someone with branch.merge and no write permission; writers see all of them (23 §5.1〔推得：D83〕)', async () => {
		const h = await harness()
		pushTo(h.remote, RELEASE, noteRenamed('Pushed'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		await expect.poll(async () => (await h.service.listBackups(h.projectId, h.admin)).some(backup => backup.id === opened.changeSet.id), { timeout: 4_000 }).toBe(true)
		// 一般變更集的備份，和讀不出種類的 ref（只看 trailer，不需要真的變更集）。
		const mainTip = remoteHead(h.remote, 'main')
		const name = (await accounts.getAccount(h.admin.accountId)).displayName
		const plain = generateUuidV7()
		const message = formatBackupMessage({ changeSetId: plain, targetBranch: 'main', baseCommit: mainTip, createdBy: { accountId: h.admin.accountId, displayName: name, via: '' }, title: 'plain', authors: [], conflicts: [], sequence: 0 })
		const wt = h.remote.workTree
		git(wt, 'fetch', '-q', 'origin')
		const tree = git(wt, 'rev-parse', `${mainTip}^{tree}`).trim()
		git(wt, 'push', '-q', 'origin', `${git(wt, 'commit-tree', tree, '-p', mainTip, '-m', message).trim()}:refs/specdesk/change-sets/${plain}`)
		const broken = generateUuidV7()
		git(wt, 'push', '-q', 'origin', `${git(wt, 'commit-tree', tree, '-p', mainTip, '-m', 'not a backup').trim()}:refs/specdesk/change-sets/${broken}`)
		const role = async (name: string, permissions: string[]) => {
			const roleId = (await projects.createRole(h.projectId, { name, permissions }, CLI)).id
			const member = await account()
			await projects.addMember(h.projectId, { accountId: member.accountId, roleIds: [roleId] }, CLI)
			return member
		}
		const ids = (backups: readonly { id: string }[]) => backups.map(backup => backup.id).sort()
		const merger = await role('merger', ['branch.merge'])
		const writer = await role('writer', ['config.write'])
		const both = await role('both', ['config.write', 'branch.merge'])
		const reader = await role('reader', [])
		const all = [opened.changeSet.id, plain, broken].sort()
		expect(ids(await h.service.listBackups(h.projectId, h.admin))).toEqual(all)
		expect(ids(await h.service.listBackups(h.projectId, writer))).toEqual(all)
		expect(ids(await h.service.listBackups(h.projectId, both))).toEqual(all)
		const mergerView = await h.service.listBackups(h.projectId, merger)
		expect(ids(mergerView)).toEqual([opened.changeSet.id])
		expect(mergerView[0]).toMatchObject({ status: 'open', source: { branch: RELEASE } })
		expect(await refusal(h.service.listBackups(h.projectId, reader))).toMatchObject({ code: 'auth.scope_denied' })
	}, GIT_HEAVY_MS)

	it('does not re-push a recorded merge of another source than the caller saw; answers result-unknown with the recorded source (23 §5.1〔推得：D183〕)', async () => {
		const crash = { before: true }
		const h = await harness({ branchMerges: { afterRecordPending: async () => { if (crash.before) throw new Error('crash before the push') } } })
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const recorded = remoteHead(h.remote, RELEASE)
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash before the push')
		crash.before = false
		const newer = pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'later.txt'), 'l\n'))
		const before = remoteHead(h.remote, 'main')
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main', expectedSourceCommit: newer }, h.admin))).toMatchObject({ code: 'branch_merge.result_unknown', recordedSourceCommit: recorded })
		expect(remoteHead(h.remote, 'main')).toBe(before)
		const landed = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main', expectedSourceCommit: recorded }, h.admin)
		expect(landed).toMatchObject({ kind: 'merged', sourceCommit: recorded, recovered: true })
	}, GIT_HEAVY_MS)

	it('counts a target deleted during a re-push as definitely not landed (23 §5 item 5)', async () => {
		const crash = { before: true }
		const ref: { remote?: BareRepository; armed: boolean } = { armed: false }
		const h = await harness({ branchMerges: {
			afterRecordPending: async () => { if (crash.before) throw new Error('crash before the push') },
			beforePush: async () => { if (ref.armed && ref.remote) git(ref.remote.path, 'update-ref', '-d', 'refs/heads/develop') },
		} })
		ref.remote = h.remote
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'develop' }, h.admin)).rejects.toThrow('crash before the push')
		const [pending] = await branchStore.pending(h.projectId)
		crash.before = false
		ref.armed = true
		const refused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'develop' }, h.admin))) as BranchMergeError
		expect(refused.diagnostics.map(item => item.code)).toEqual(['branch_merge.target_missing'])
		expect(await branchStore.get(h.projectId, pending!.id)).toMatchObject({ state: 'refused' })
	}, GIT_HEAVY_MS)

	it('maps a branch name that clashes with existing branches (a and a/b) to its own error, and ignores backup branches when checking tags (23 §5.1, D87)', async () => {
		const h = await harness({ branches: { ...GIT_FLOW, longLived: [...GIT_FLOW.longLived, 'release', 'specdesk/**'] } })
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'release', from: { branch: 'main' } }, h.admin))).toMatchObject({ code: 'branch.name_conflict' })
		// 一個 commit 只在 `specdesk/<id>` 備份分支上：tag 指到它時不算在長期分支的歷史裡。
		const backupBranch = `specdesk/${generateUuidV7()}`
		git(h.remote.workTree, 'push', '-q', 'origin', `main:refs/heads/${backupBranch}`)
		const onlyBackup = pushTo(h.remote, backupBranch, workTree => writeFileSync(join(workTree, 'b.txt'), 'b\n'))
		git(h.remote.workTree, 'tag', 'from-backup', onlyBackup)
		git(h.remote.workTree, 'push', '-q', 'origin', 'refs/tags/from-backup')
		await h.fetcher.fetchNow(h.projectId)
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'hotfix/9', from: { tag: 'from-backup' } }, h.admin))).toMatchObject({ code: 'branch.tag_unreachable' })
	}, GIT_HEAVY_MS)

	it('rejects a source whose nested Workspace folder became a symlink, and opens nothing (D220)', async () => {
		const h = await harness({ workspacePath: 'spec/.specdesk' })
		pushTo(h.remote, RELEASE, (workTree) => {
			rmSync(join(workTree, 'spec'), { recursive: true, force: true })
			symlinkSync('elsewhere', join(workTree, 'spec'))
		})
		const before = remoteHead(h.remote, 'main')
		const refused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))) as BranchMergeError
		expect(refused.code).toBe('branch_merge.restrictions')
		expect(remoteHead(h.remote, 'main')).toBe(before)
		expect((await store.list(h.projectId, ['open'])).filter(record => record.kind === 'merge-change-set')).toEqual([])
	}, GIT_HEAVY_MS)

	it('deletes the branch merge records with the project (29 §7)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		await database.db.transaction().execute(async (trx) => {
			await deleteProjectChangeSetRows(trx, h.projectId)
			await deleteProjectBranchMergeRows(trx, h.projectId)
			await deleteProjectRepositoryRows(trx, h.projectId)
		})
		expect(await database.db.selectFrom('branch_merges').select('id').where('project_id', '=', h.projectId).execute()).toEqual([])
	}, GIT_HEAVY_MS)
})
