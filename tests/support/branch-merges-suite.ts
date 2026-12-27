// 分支合併的測試共用的 setup 和 helper：tests/platform-projects-branch-merges-*.test.ts 各自呼叫 `useBranchMergesSuite`，
// 每個測試檔有自己的資料庫、暫時目錄和清理清單，不共用可變的狀態。
//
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

import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, vi } from 'vitest'

import type { WorkspaceManifest } from '../../src/domain/workspace/schema'
import type { FileNativePersistence } from '../../src/persistence/file-native'
import { listAudit } from '../../src/platform/accounts/audit'
import { AccountService } from '../../src/platform/accounts/service'
import { ApprovalStore } from '../../src/platform/change-sets/approvals'
import { BranchMergeError, BranchMergeStore } from '../../src/platform/change-sets/branch-merges'
import { MergeError } from '../../src/platform/change-sets/merge'
import { ChangeSetError, ChangeSetStore } from '../../src/platform/change-sets/store'
import type { PlatformDatabase, DatabaseKind } from '../../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../../src/platform/database/migrations'
import { migrateToLatest } from '../../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../../src/platform/projects/service'
import { ProjectStateError } from '../../src/platform/projects/state'
import { TokenService } from '../../src/platform/projects/tokens'
import { ProjectRepositoryStore } from '../../src/platform/repositories/store'
import { SecretKeyring } from '../../src/platform/secret-key'
import { LastValidSettingsStore } from '../../src/platform/workspace/last-valid-settings'
import { createApprovalService, workspaceApprovalRules, type ApprovalService } from '../../src/server/projects/approvals'
import { createBranchMergeService, type BranchMergeService, type BranchMergeServiceOptions } from '../../src/server/projects/branch-merges'
import { createChangeSetService, type ChangeSetService } from '../../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../../src/server/projects/database-lookup'
import { createProjectFetcher } from '../../src/server/projects/fetcher'
import { createProjectGitLock } from '../../src/server/projects/git-lock'
import { createMergeService, type MergeService, type MergeServiceOptions } from '../../src/server/projects/merge'
import { createProjectRuntimeRegistry } from '../../src/server/projects/registry'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from '../../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../../src/server/projects/write-gate'
import { createTestDatabase, type TestDatabaseTarget } from './database'
import { createBareRepository, createG0Project, type BareRepository } from './g0'
import { git, makeDirectoryOutsideGit } from './git'
import { startGitHttpServer, type GitHttpServer } from './git-http-server'
import { renameTestNote, TEST_NOTE_PATH, TEST_NOTES, writeTestNote } from './test-resource'
import { writeCurrentWorkspace } from './workspace-layout'

export const CLI: ProjectActor = { kind: 'cli', label: 'test' }
export type Account = Extract<ProjectActor, { kind: 'account' }>
export const GIT_HEAVY_MS = 90_000
export const RELEASE = 'release/1.0'

/** Git flow 的設定（23 §5.1 的表格）。 */
export const GIT_FLOW = {
	longLived: ['main', 'develop', 'release/*', 'hotfix/*'],
	changeSetTargets: ['develop', 'release/*', 'hotfix/*'],
	branchMerges: [{ from: 'release/*', to: 'main' }, { from: 'release/*', to: 'develop' }, { from: 'hotfix/*', to: 'main' }, { from: 'hotfix/*', to: 'develop' }],
	defaultTarget: 'develop',
	archive: 'main',
}

export async function setModules(engine: FileNativePersistence, modules: readonly string[]): Promise<void> {
	const current = (await engine.workspace.read('workspace'))!
	const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, modules } as unknown as WorkspaceManifest })
	if (!result.ok) throw new Error('revision conflict')
}

/** 另一個資源（測試用 note，也算 `config`）：改它的標題，不碰 workspace.json。 */
export async function renameNote(engine: FileNativePersistence, name: string): Promise<void> {
	await renameTestNote(engine, name)
}

/** 繞過服務直接改 note 的標題（`workTree` 是 repo 的工作目錄）。 */
export function editNote(workTree: string, title: string): void {
	const path = join(workTree, '.specdesk', ...TEST_NOTE_PATH.split('/'))
	writeFileSync(path, `${JSON.stringify({ ...(JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>), title }, null, '\t')}\n`)
}

/** 繞過服務直接 push 到遠端的 `branch`（外部 commit）：改檔案、commit、push。回傳新的 commit。 */
export function pushTo(remote: BareRepository, branch: string, mutate: (workTree: string) => void, message = 'external change'): string {
	git(remote.workTree, 'fetch', '-q', 'origin')
	git(remote.workTree, 'checkout', '-q', '-B', `local-${branch}`, `origin/${branch}`)
	mutate(remote.workTree)
	git(remote.workTree, 'add', '-A')
	git(remote.workTree, 'commit', '-q', '--allow-empty', '-m', message)
	git(remote.workTree, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`)
	return git(remote.workTree, 'rev-parse', 'HEAD').trim()
}

export function editJson(workTree: string, file: string, change: (value: Record<string, unknown>) => Record<string, unknown>): void {
	const path = join(workTree, '.specdesk', file)
	writeFileSync(path, `${JSON.stringify(change(JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>), null, '\t')}\n`)
}

export function remoteHead(remote: BareRepository, branch: string): string {
	return git(remote.path, 'rev-parse', `refs/heads/${branch}`).trim()
}

export function parentsOf(remote: BareRepository, commit: string): string[] {
	return git(remote.path, 'rev-parse', `${commit}^@`).trim().split('\n').filter(line => line !== '')
}

export function messageOf(remote: BareRepository, commit: string): string {
	return git(remote.path, 'cat-file', 'commit', commit).split('\n\n').slice(1).join('\n\n')
}

export async function installHook(remote: BareRepository, options: Readonly<{ branch: string; reject?: string }>): Promise<Readonly<{ attempts: () => number; remove: () => Promise<void> }>> {
	const log = join(remote.path, `pushes-${randomBytes(3).toString('hex')}.log`)
	await writeFile(log, '')
	const hook = join(remote.path, 'hooks', 'pre-receive')
	await writeFile(hook, ['#!/bin/sh', 'status=0', 'while read old new ref; do', `  if [ "$ref" = "refs/heads/${options.branch}" ]; then`, `    echo "$new" >> "${log}"`, ...(options.reject ? [`    echo "${options.reject}" >&2`, '    status=1'] : []), '  fi', 'done', 'exit $status', ''].join('\n'))
	await chmod(hook, 0o755)
	return { attempts: () => readFileSync(log, 'utf8').split('\n').filter(line => line.trim() !== '').length, remove: () => rm(hook, { force: true }) }
}

export type Opened = Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'change_set' }>

/**
 * 在目前的 describe 裡登記 beforeAll／afterEach／afterAll：建立資料庫、跑 migration、建立服務和暫時目錄，每個測試之後
 * 依相反順序執行 `cleanups`。回傳的 helper 都綁在這組狀態上。
 */
export function useBranchMergesSuite(kind: DatabaseKind) {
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
			},
			afterFetched: id => holder.service!.afterFetch(id),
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
			fetchNow: id => fetcher.fetchFirst(id),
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
			fetchNow: id => fetcher.fetchFirst(id),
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
				return fetcher.fetchFirst(id)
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
		return { ...g0, http, home, admin, service, approvals, merges, branches, makeBranches, holder, settings, fetcher, registry, gitLock, settingsRole: roleOf('project-settings'), releaseRole: roleOf('release') }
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

	/** beforeAll 之後才有值的共用狀態：各測試檔在自己的 beforeAll 取出。 */
	const state = () => ({ target, database, accounts, projects, repositories, store, approvalStore, branchStore, tokens, keyring, base })

	return { state, cleanups, account, refusal, quietly, harness, changeOn, auditOf, mirrorOf, noteRenamed }
}

/** `harness()` 回傳的專案和接好的服務。 */
export type Harness = Awaited<ReturnType<ReturnType<typeof useBranchMergesSuite>['harness']>>
