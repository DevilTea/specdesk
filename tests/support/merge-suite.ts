// 變更集 merge 的測試共用的 setup 和 helper：tests/platform-projects-merge-*.test.ts 各自呼叫 `useMergeSuite`，
// 每個測試檔有自己的資料庫、暫時目錄和清理清單，不共用可變的狀態。
//
// 驗收依據（P0-13，docs/plan/phase-0.md）：「崩潰在 push 前後都不會 merge 兩次；分支保護造成的拒絕不重試」。其他行為照 RFC：
// - 23 §5 第 2 點、D183：fetch → 同步 → 合併前的限制 → squash → push；non-fast-forward 時重新 fetch、從同步再做一次（有上限）；
//   權限或分支保護的拒絕不重試，回傳設定指引（D24、23 §2 第 2 點）。
// - 23 §5 第 5 點、D183、D216：以遠端 Git 為準；服務啟動（有開啟中變更集的專案先 fetch）和每次 fetch 後，記下的 commit 已經在
//   目標分支上、或目標分支上有簽章驗得過的 merge 就標成已 merge；push 帶租約，目標分支移到不含記下的 commit 的地方才算確定沒有
//   落地，還是 base 時結果不明、紀錄留著，重按 merge 推同一個 commit。簽章驗不過的自稱 merge 不算，擋住 merge（D216、D218）。
// - 22 §3、D127、D187：第 0 階段生效的合併前限制，每一項回傳診斷碼；同一個目標分支上的 merge 排隊。
// - D86、D128、D129、22 §4.1：squash 成一個 commit，trailer 記錄寫入的人、核准人（`for -`）、執行 merge 的人和變更集 ID；
//   Git 的 author 和 committer 是 bot 的身分（23 §2 第 4 點）。
// - D182：merge 期間持有變更集的寫入鎖；22 §1.2、§2：Agent token 不能 merge，個人 token 可以（`via personal-token`）。
// - D206：「退回」記進操作紀錄；D202：push 因為認證失敗時進入認證失效；D227：認證通過、只是沒有寫入權限的 push 拒絕（HTTPS 的
//   403、唯讀的 deploy key）是權限造成的拒絕，不重試、不進入認證失效；D185：封存先停止接受新的 merge、等佇列清空。
// - 29 §8、D181：初始化變更集 merge 之後，未初始化的專案進入正常。
// 遠端都是本機的 bare repo，分支保護用 bare repo 的 pre-receive hook 模擬。SQLite 和 PostgreSQL 跑同一份。

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, vi } from 'vitest'

import type { WorkspaceManifest } from '../../src/domain/workspace/schema'
import type { FileNativePersistence } from '../../src/persistence/file-native'
import { listAudit } from '../../src/platform/accounts/audit'
import { AccountService } from '../../src/platform/accounts/service'
import { ApprovalStore } from '../../src/platform/change-sets/approvals'
import { MergeError } from '../../src/platform/change-sets/merge'
import { ChangeSetError, ChangeSetStore, deleteProjectChangeSetRows } from '../../src/platform/change-sets/store'
import type { PlatformDatabase, DatabaseKind } from '../../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../../src/platform/database/migrations'
import { migrateToLatest } from '../../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../../src/platform/projects/service'
import { ProjectStateError } from '../../src/platform/projects/state'
import { TokenService } from '../../src/platform/projects/tokens'
import { deleteProjectRepositoryRows, ProjectRepositoryStore, RepositoryError } from '../../src/platform/repositories/store'
import { SecretKeyring } from '../../src/platform/secret-key'
import { deleteProjectLastValidSettingsRows, LastValidSettingsStore } from '../../src/platform/workspace/last-valid-settings'
import { createApprovalService, workspaceApprovalRules, type ApprovalService } from '../../src/server/projects/approvals'
import { createChangeSetService, type ChangeSetService, type ChangeSetServiceOptions } from '../../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../../src/server/projects/database-lookup'
import { createProjectFetcher } from '../../src/server/projects/fetcher'
import { createProjectGitLock } from '../../src/server/projects/git-lock'
import { projectDataLayout } from '../../src/server/projects/layout'
import { createProjectLifecycle, type ProjectLifecycleHooks } from '../../src/server/projects/lifecycle'
import { createMergeService, type MergeService, type MergeServiceOptions } from '../../src/server/projects/merge'
import { createProjectRuntimeRegistry } from '../../src/server/projects/registry'
import { createProjectSetup } from '../../src/server/projects/setup'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from '../../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../../src/server/projects/write-gate'
import { createTestDatabase, type TestDatabaseTarget } from './database'
import { createBareRepository, createG0Project, type BareRepository, type G0Project } from './g0'
import { startGitHttpServer, type GitHttpServer } from './git-http-server'
import type { SshServer } from './ssh-server'
import { git, makeDirectoryOutsideGit } from './git'
import { renameTestNote, TEST_NOTES, writeTestNote } from './test-resource'
import { writeCurrentWorkspace } from './workspace-layout'

export const WORKSPACE = async (workTree: string) => {
	await writeCurrentWorkspace(join(workTree, '.specdesk'))
	await writeTestNote(join(workTree, '.specdesk'))
}
export const CLI: ProjectActor = { kind: 'cli', label: 'test' }
export type Account = Extract<ProjectActor, { kind: 'account' }>
/** 走完整個 Git 流程的測試（fetch、push、多次 clone）給明確的 timeout：CI 比本機慢很多。 */
export const GIT_HEAVY_MS = 60_000

/** 合法的 Workspace 設定變更（P0-15 的嚴格驗證）：啟用的模組。 */
export async function setModules(engine: FileNativePersistence, modules: readonly string[]): Promise<void> {
	const current = (await engine.workspace.read('workspace'))!
	const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, modules } as unknown as WorkspaceManifest })
	if (!result.ok) throw new Error('revision conflict')
}

/** 測試用的 note（也算 `config`）：改它的標題，不碰 workspace.json。 */
export async function renameNote(engine: FileNativePersistence, name: string): Promise<void> {
	await renameTestNote(engine, name)
}

/** 在遠端的工作目錄改檔案、commit、push 到 `branch`（目標分支前進，例如程式碼 PR merge 進來）。回傳新的 commit。 */
export function pushToRemote(remote: BareRepository, mutate: (workTree: string) => void, options: Readonly<{ branch?: string; message?: string }> = {}): string {
	const branch = options.branch ?? 'main'
	git(remote.workTree, 'checkout', '-q', branch)
	git(remote.workTree, 'pull', '-q', '--ff-only', 'origin', branch)
	mutate(remote.workTree)
	git(remote.workTree, 'add', '-A')
	git(remote.workTree, 'commit', '-q', '--allow-empty', '-m', options.message ?? 'upstream change')
	git(remote.workTree, 'push', '-q', 'origin', branch)
	return git(remote.workTree, 'rev-parse', 'HEAD').trim()
}

/** 遠端分支現在的 commit。 */
export function remoteHead(remote: BareRepository, branch = 'main'): string {
	return git(remote.path, 'rev-parse', `refs/heads/${branch}`).trim()
}

/** 遠端分支上 trailer 提到這個變更集 ID、Kind 是 change-set 的 commit（不會 merge 兩次的檢查）。 */
export function mergesOf(remote: BareRepository, changeSetId: string, branch = 'main'): string[] {
	const commits = git(remote.path, 'log', '--format=%H', '-F', `--grep=Specdesk-Change-Set: ${changeSetId}`, `refs/heads/${branch}`).split('\n').filter(line => line.trim() !== '')
	return commits.filter(commit => git(remote.path, 'show', '-s', '--format=%B', commit).includes('Specdesk-Kind: change-set\n'))
}

/**
 * bare repo 的 pre-receive hook（模擬分支保護和平台的拒絕）：每次 push 到 `refs/heads/<branch>` 都在 `log` 記一行；`reject` 給了
 * 時印出那段訊息並拒絕（只擋那個分支，備份的 ref 照常接受）。回傳記錄檔的路徑和拿掉 hook 的函式。
 */
export async function installHook(remote: BareRepository, options: Readonly<{ branch?: string; reject?: string }> = {}): Promise<Readonly<{ log: string; attempts: () => number; remove: () => Promise<void> }>> {
	const log = join(remote.path, `pushes-${randomBytes(3).toString('hex')}.log`)
	await writeFile(log, '')
	const ref = `refs/heads/${options.branch ?? 'main'}`
	const hook = join(remote.path, 'hooks', 'pre-receive')
	const script = [
		'#!/bin/sh',
		'status=0',
		'while read old new ref; do',
		`  if [ "$ref" = "${ref}" ]; then`,
		`    echo "$new" >> "${log}"`,
		...(options.reject ? [`    echo "${options.reject}" >&2`, '    status=1'] : []),
		'  fi',
		'done',
		'exit $status',
		'',
	].join('\n')
	await writeFile(hook, script)
	await chmod(hook, 0o755)
	return {
		log,
		attempts: () => readFileSync(log, 'utf8').split('\n').filter(line => line.trim() !== '').length,
		remove: () => rm(hook, { force: true }),
	}
}

/**
 * 在目前的 describe 裡登記 beforeAll／afterEach／afterAll：建立資料庫、跑 migration、建立服務和暫時目錄，每個測試之後
 * 依相反順序執行 `cleanups`。回傳的 helper 都綁在這組狀態上。
 */
export function useMergeSuite(kind: DatabaseKind) {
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
	/** keyring 的主金鑰（金鑰輪替的測試把它放進舊金鑰清單）。 */
	let previousKey: Buffer
	let base: string
	const cleanups: (() => Promise<void>)[] = []

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		previousKey = randomBytes(32)
		keyring = SecretKeyring.fromKeys(previousKey)
		accounts = new AccountService({ db: database.db, signer: keyring.sessions, policy: { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } })
		projects = new ProjectService({ db: database.db, policy: { projectCreators: 'admins' } })
		repositories = new ProjectRepositoryStore({ db: database.db, cipher: keyring.gitCredentials })
		store = new ChangeSetStore({ db: database.db })
		approvalStore = new ApprovalStore({ db: database.db })
		lastValidStore = new LastValidSettingsStore({ db: database.db })
		tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }) })
		base = await makeDirectoryOutsideGit('specdesk-merges-')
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

	async function refusal(promise: Promise<unknown>): Promise<ChangeSetError | ProjectError | ProjectStateError | MergeError | RepositoryError> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof ChangeSetError || error instanceof ProjectError || error instanceof ProjectStateError || error instanceof MergeError || error instanceof RepositoryError) return error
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

	async function auditOf(projectId: string, changeSetId: string) {
		return [...await listAudit(database.db, { scope: 'project', projectId, targetId: changeSetId, limit: 1000 })].reverse()
	}

	type Harness = Awaited<ReturnType<typeof harness>>

	/**
	 * 走完 G0 的專案，加上和伺服器 runtime 一樣接起來的變更集、Workspace 設定、核准、merge、定期 fetch 和封存流程。fetch 之後的
	 * 順序和 runtime 一樣：merge 的復原 → Workspace 設定，放掉 fetch 佇列之後才是變更集的同步。
	 */
	async function harness(options: Readonly<{ prepare?: (workTree: string) => Promise<unknown>; merge?: Partial<MergeServiceOptions>; changeSets?: Partial<ChangeSetServiceOptions>; hooks?: ProjectLifecycleHooks; onLockRequest?: (changeSetId: string) => void; onFetchNow?: () => void; http?: boolean; ssh?: Readonly<{ server: SshServer; authorize: (publicKey: string) => Promise<void> }>; onFetchedGate?: () => Promise<void> }> = {}) {
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const admin = await account()
		const remote = await createBareRepository({ prepare: options.prepare ?? WORKSPACE })
		cleanups.push(remote.dispose)
		// `http`：遠端是本機的 git http-backend，用 HTTPS token 的認證（像 GitHub、GitLab 的 token），可以模擬 HTTP 403 的 push 拒絕。
		const gitOptions = options.http ? { allowInsecureHttp: true } : undefined
		let http: GitHttpServer | undefined
		let g0: G0Project
		if (options.http) {
			const token = `ghp_${randomBytes(12).toString('hex')}`
			const server = await startGitHttpServer(remote.path, { token })
			http = server
			cleanups.push(() => server.close())
			const slug = `m-${randomBytes(4).toString('hex')}`
			const created = await projects.createProject({ name: slug, slug, assignments: [{ accountId: admin.accountId, templates: ['project-admin', 'project-settings'] }] }, CLI)
			const g0Setup = createProjectSetup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home, writeGate: createProjectWriteGate(), git: { allowInsecureHttp: true } })
			await g0Setup.configure(created.project.id, { remoteUrl: server.url }, CLI)
			await g0Setup.setCredential(created.project.id, { kind: 'https_token', token, username: 'x-access-token' }, CLI)
			await g0Setup.verify(created.project.id, CLI)
			await g0Setup.complete(created.project.id, CLI)
			const clone = projectDataLayout(home, created.project.id).clone
			g0 = { projectId: created.project.id, slug, clone, workspaceRoot: join(clone, '.specdesk'), remote, adminAccountId: admin.accountId }
		}
		else if (options.ssh) {
			// `ssh`：遠端走本機的 sshd，用服務產生的 SSH 金鑰（像 GitHub、GitLab 的 deploy key）；`authorize` 決定 authorized_keys 那一行。
			const slug = `m-${randomBytes(4).toString('hex')}`
			const created = await projects.createProject({ name: slug, slug, assignments: [{ accountId: admin.accountId, templates: ['project-admin', 'project-settings'] }] }, CLI)
			const g0Setup = createProjectSetup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home, writeGate: createProjectWriteGate() })
			await g0Setup.configure(created.project.id, { remoteUrl: options.ssh.server.urlFor(remote.path), knownHosts: options.ssh.server.knownHosts }, CLI)
			const { credential } = await g0Setup.setCredential(created.project.id, { kind: 'ssh_generate' }, CLI)
			await options.ssh.authorize(credential.publicKey!)
			await g0Setup.verify(created.project.id, CLI)
			await g0Setup.complete(created.project.id, CLI)
			const clone = projectDataLayout(home, created.project.id).clone
			g0 = { projectId: created.project.id, slug, clone, workspaceRoot: join(clone, '.specdesk'), remote, adminAccountId: admin.accountId }
		}
		else {
			g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote })
		}
		const writeGate = createProjectWriteGate()
		const gitLock = createProjectGitLock()
		const holder: { service?: ChangeSetService; merges?: MergeService; settings?: WorkspaceSettingsService } = {}
		const registry = createProjectRuntimeRegistry({
			dataDirectory: home,
			engine: { collections: [TEST_NOTES] },
			lookup: createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home }),
			extensions: [{ name: 'change-sets', open: context => holder.service!.extension.open(context) }],
		})
		const fetcher = createProjectFetcher({
			projects: async () => projects,
			repositories: async () => repositories,
			dataDirectory: home,
			allowLocalRemotes: true,
			...(gitOptions ? { git: gitOptions } : {}),
			gitLock,
			onFetched: async (id) => {
				await options.onFetchedGate?.()
				await holder.merges!.afterFetch(id)
				await holder.settings!.afterFetch(id)
			},
			afterFetched: id => holder.service!.afterFetch(id),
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
			...(gitOptions ? { git: gitOptions } : {}),
			backupDelayMs: 20,
			backupRetryMs: 50,
			backupSigner: () => keyring.changeSetBackups,
			fetchNow: id => fetcher.fetchFirst(id),
			defaultTargetBranch: id => settings.defaultTargetBranch(id),
			...options.changeSets,
		})
		holder.service = service
		const approvals: ApprovalService = createApprovalService({
			projects: async () => projects,
			changeSets: async () => store,
			approvals: async () => approvalStore,
			tokens: async () => tokens,
			changeSetService: () => service,
			writeGate,
			rules: workspaceApprovalRules(settings),
		})
		// merge 要變更集的鎖時通知測試（merge 從這時起算進進行中的 merge，封存會等它）。
		const watched: ChangeSetService = { ...service, withChangeSetLock: (projectId, id, run) => {
			options.onLockRequest?.(id)
			return service.withChangeSetLock(projectId, id, run)
		} }
		const makeMerges = (extra: Partial<MergeServiceOptions> = {}) => createMergeService({
			projects: async () => projects,
			repositories: async () => repositories,
			changeSets: async () => store,
			tokens: async () => tokens,
			changeSetService: () => watched,
			approvals: () => approvals,
			workspaceSettings: () => settings,
			registry: () => registry,
			dataDirectory: home,
			writeGate,
			gitLock,
			allowLocalRemotes: true,
			...(gitOptions ? { git: gitOptions } : {}),
			mergeSigner: () => keyring.changeSetMerges,
			fetchNow: (id) => {
				options.onFetchNow?.()
				return fetcher.fetchFirst(id)
			},
			...options.merge,
			...extra,
		})
		const merges = makeMerges()
		holder.merges = merges
		const hooks = options.hooks ?? {}
		const lifecycle = createProjectLifecycle({
			projects: async () => projects,
			registry,
			dataDirectory: home,
			writeGate,
			hooks: {
				...hooks,
				deleteTables: [deleteProjectChangeSetRows, deleteProjectLastValidSettingsRows, deleteProjectRepositoryRows],
				// 和 runtime 一樣：刪除專案時 merge 服務丟掉它的掃描結果。
				removeProjectFiles: async (id) => {
					holder.merges!.forgetProject(id)
					await hooks.removeProjectFiles?.(id)
				},
				stopMerges: async (id) => {
					holder.merges!.stopMerges(id)
					await hooks.stopMerges?.(id)
				},
				resumeMerges: id => holder.merges!.resumeMerges(id),
				drainMergeQueue: id => holder.merges!.drainMergeQueue(id),
				stopFetch: id => fetcher.stopFetch(id),
				resumeFetch: id => fetcher.resumeFetch(id),
			},
		})
		const setup = createProjectSetup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home, writeGate, allowLocalRemotes: true, ...(gitOptions ? { git: gitOptions } : {}) })
		cleanups.push(async () => {
			await fetcher.close()
			await service.close()
			await registry.close()
		})
		const settingsRole = (await projects.listRoles(g0.projectId, CLI)).find(role => role.template === 'project-settings')!.id
		return { ...g0, http, home, admin, service, approvals, merges, makeMerges, holder, settings, registry, fetcher, gitLock, lifecycle, setup, settingsRole }
	}

	/** 開一個變更集、寫一次 Workspace 設定（`config`）、標成可以審查，再用「專案設定」職責核准（預設允許核准自己的變更）。 */
	async function approvedChangeSet(h: Harness, options: Readonly<{ write?: (engine: FileNativePersistence) => Promise<void>; title?: string; approve?: boolean }> = {}) {
		const opened = await h.service.open(h.projectId, { title: options.title ?? '啟用 UI 模組' }, h.admin)
		const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: options.write ?? (engine => setModules(engine, ['ui'])) })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		if (options.approve !== false) await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: written.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		return written.changeSet
	}

	/** beforeAll 之後才有值的共用狀態：各測試檔在自己的 beforeAll 取出。 */
	const state = () => ({ target, database, accounts, projects, repositories, store, approvalStore, lastValidStore, tokens, keyring, previousKey, base })

	return { state, cleanups, account, refusal, quietly, auditOf, harness, approvedChangeSet }
}

/** `harness()` 回傳的專案和接好的服務。 */
export type Harness = Awaited<ReturnType<ReturnType<typeof useMergeSuite>['harness']>>
