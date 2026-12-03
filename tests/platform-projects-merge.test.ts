import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { resourceJsonBytes, type FileNativePersistence } from '../src/persistence/file-native'
import { SnapshotReadError } from '../src/platform/derived-index/snapshot'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import { SEMANTIC_INDEX_CONTRIBUTORS } from '../src/platform/semantic/index-contributors'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import { ApprovalStore } from '../src/platform/change-sets/approvals'
import { MERGE_ERROR_HTTP_STATUS, MergeError } from '../src/platform/change-sets/merge'
import { signMergeMessage, verifyMergeMessage } from '../src/platform/change-sets/signature'
import { ChangeSetError, ChangeSetStore, deleteProjectChangeSetRows } from '../src/platform/change-sets/store'
import { formatMergeMessage } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectStateError } from '../src/platform/projects/state'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { deleteProjectRepositoryRows, ProjectRepositoryStore, RepositoryError } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { deleteProjectLastValidSettingsRows, LastValidSettingsStore } from '../src/platform/workspace/last-valid-settings'
import { createApprovalService, workspaceApprovalRules, type ApprovalService } from '../src/server/projects/approvals'
import { createChangeSetService, type ChangeSetService } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { createProjectLifecycle, type ProjectLifecycleHooks } from '../src/server/projects/lifecycle'
import { createMergeService, type MergeService, type MergeServiceOptions } from '../src/server/projects/merge'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createProjectSetup } from '../src/server/projects/setup'
import { createWorkspaceSettingsService, type WorkspaceSettingsService } from '../src/server/projects/workspace-settings'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project, type BareRepository, type G0Project } from './support/g0'
import { startGitHttpServer, type GitHttpServer } from './support/git-http-server'
import { startSshServer, type SshServer } from './support/ssh-server'
import { git, makeDirectoryOutsideGit } from './support/git'
import { deferred } from './support/storage-project'
import { renameTestNote, TEST_NOTES, writeTestNote } from './support/test-resource'
import { writeCurrentWorkspace } from './support/workspace-layout'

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

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

const WORKSPACE = async (workTree: string) => {
	await writeCurrentWorkspace(join(workTree, '.specdesk'))
	await writeTestNote(join(workTree, '.specdesk'))
}
const CLI: ProjectActor = { kind: 'cli', label: 'test' }
type Account = Extract<ProjectActor, { kind: 'account' }>
/** 走完整個 Git 流程的測試（fetch、push、多次 clone）給明確的 timeout：CI 比本機慢很多。 */
const GIT_HEAVY_MS = 60_000

/** 合法的 Workspace 設定變更（P0-15 的嚴格驗證）：啟用的模組。 */
async function setModules(engine: FileNativePersistence, modules: readonly string[]): Promise<void> {
	const current = (await engine.workspace.read('workspace'))!
	const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, modules } as unknown as WorkspaceManifest })
	if (!result.ok) throw new Error('revision conflict')
}

/** 測試用的 note（也算 `config`）：改它的標題，不碰 workspace.json。 */
async function renameNote(engine: FileNativePersistence, name: string): Promise<void> {
	await renameTestNote(engine, name)
}

/** 在遠端的工作目錄改檔案、commit、push 到 `branch`（目標分支前進，例如程式碼 PR merge 進來）。回傳新的 commit。 */
function pushToRemote(remote: BareRepository, mutate: (workTree: string) => void, options: Readonly<{ branch?: string; message?: string }> = {}): string {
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
function remoteHead(remote: BareRepository, branch = 'main'): string {
	return git(remote.path, 'rev-parse', `refs/heads/${branch}`).trim()
}

/** 遠端分支上 trailer 提到這個變更集 ID、Kind 是 change-set 的 commit（不會 merge 兩次的檢查）。 */
function mergesOf(remote: BareRepository, changeSetId: string, branch = 'main'): string[] {
	const commits = git(remote.path, 'log', '--format=%H', '-F', `--grep=Specdesk-Change-Set: ${changeSetId}`, `refs/heads/${branch}`).split('\n').filter(line => line.trim() !== '')
	return commits.filter(commit => git(remote.path, 'show', '-s', '--format=%B', commit).includes('Specdesk-Kind: change-set\n'))
}

/**
 * bare repo 的 pre-receive hook（模擬分支保護和平台的拒絕）：每次 push 到 `refs/heads/<branch>` 都在 `log` 記一行；`reject` 給了
 * 時印出那段訊息並拒絕（只擋那個分支，備份的 ref 照常接受）。回傳記錄檔的路徑和拿掉 hook 的函式。
 */
async function installHook(remote: BareRepository, options: Readonly<{ branch?: string; reject?: string }> = {}): Promise<Readonly<{ log: string; attempts: () => number; remove: () => Promise<void> }>> {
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

describe.each(TEST_DATABASE_KINDS)('change set merges on %s', (kind) => {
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
	 * 順序和 runtime 一樣：merge 的復原 → Workspace 設定 → 變更集的同步。
	 */
	async function harness(options: Readonly<{ prepare?: (workTree: string) => Promise<unknown>; merge?: Partial<MergeServiceOptions>; hooks?: ProjectLifecycleHooks; onLockRequest?: (changeSetId: string) => void; onFetchNow?: () => void; http?: boolean; ssh?: Readonly<{ server: SshServer; authorize: (publicKey: string) => Promise<void> }>; onFetchedGate?: () => Promise<void> }> = {}) {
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
			...(gitOptions ? { git: gitOptions } : {}),
			backupDelayMs: 20,
			backupRetryMs: 50,
			backupSigner: () => keyring.changeSetBackups,
			fetchNow: id => fetcher.fetchNow(id),
			defaultTargetBranch: id => settings.defaultTargetBranch(id),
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
				return fetcher.fetchNow(id)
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
		return { ...g0, http, home, admin, service, approvals, merges, makeMerges, holder, settings, registry, fetcher, lifecycle, setup, settingsRole }
	}

	/** 開一個變更集、寫一次 Workspace 設定（`config`）、標成可以審查，再用「專案設定」職責核准（預設允許核准自己的變更）。 */
	async function approvedChangeSet(h: Harness, options: Readonly<{ write?: (engine: FileNativePersistence) => Promise<void>; title?: string; approve?: boolean }> = {}) {
		const opened = await h.service.open(h.projectId, { title: options.title ?? '啟用 UI 模組' }, h.admin)
		const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: options.write ?? (engine => setModules(engine, ['ui'])) })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		if (options.approve !== false) await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: written.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		return written.changeSet
	}

	it('merges an approved change set as one squash commit with the trailers, closes it and cleans up (acceptance flow; D86, D128, D129, 23 §5)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// 等第一次備份推上去，確認 merge 之後刪掉它（D87）。
		await vi.waitFor(async () => expect((await store.get(h.projectId, changeSet.id))!.backupCommit).not.toBeNull(), { timeout: 10_000 })
		const result = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		const after = remoteHead(h.remote)
		expect(result).toMatchObject({ commit: after, recovered: false, changeSet: { id: changeSet.id, state: 'merged', mergedCommit: after, mergePending: null } })
		// 一個 squash commit，唯一的 parent 是原本的目標分支（D86）；樹是變更集的內容。
		expect(git(h.remote.path, 'rev-parse', `${after}^@`).trim()).toBe(before)
		expect(JSON.parse(git(h.remote.path, 'show', `${after}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui'] })
		expect(git(h.remote.path, 'diff', '--name-only', before, after).trim().split('\n')).toEqual(['.specdesk/workspace.json'])
		// trailer（22 §4.1）：作者、核准人（as 職責 for 分類）、執行的人；Git 的 author 和 committer 是 bot 的身分（預設是服務內部的）。
		const name = (await accounts.getAccount(h.admin.accountId)).displayName
		const body = git(h.remote.path, 'cat-file', 'commit', after).split('\n\n').slice(1).join('\n\n')
		// 最後一行是服務的簽章（D216），用 merge 的子金鑰驗得過；備份的子金鑰驗不過。
		const signature = /\nSpecdesk-Signature: (v1\.[0-9a-f]{16}\.[\w-]{43})\n$/u.exec(body)
		expect(signature).not.toBeNull()
		const [tree, parent] = [git(h.remote.path, 'rev-parse', `${after}^{tree}`).trim(), before]
		expect(verifyMergeMessage({ signer: keyring.changeSetMerges, project: h.slug }, body, tree, [parent])).toBe(true)
		expect(verifyMergeMessage({ signer: keyring.changeSetBackups, project: h.slug }, body, tree, [parent])).toBe(false)
		expect(body.slice(0, signature!.index + 1)).toBe([
			'啟用 UI 模組',
			'',
			'Specdesk-Format: 1',
			'Specdesk-Kind: change-set',
			`Specdesk-Change-Set: ${changeSet.id}`,
			'Specdesk-Target: main',
			`Specdesk-Author: ${name} <account:${h.admin.accountId}>`,
			`Specdesk-Approved-By: ${name} <account:${h.admin.accountId}> as 專案設定 for config`,
			`Specdesk-Merged-By: ${name} <account:${h.admin.accountId}>`,
			'',
		].join('\n'))
		expect(git(h.remote.path, 'show', '-s', '--format=%an <%ae>|%cn <%ce>', after).trim()).toBe('specdesk <specdesk@specdesk.invalid>|specdesk <specdesk@specdesk.invalid>')
		// 資料庫：已 merge、核准刪掉（已經寫進 trailer），記進操作紀錄。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: after, mergePending: null })
		expect(await approvalStore.list(changeSet.id)).toEqual([])
		const merged = (await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merged')
		expect(merged).toMatchObject({ actor: { accountId: h.admin.accountId }, details: { commit: after, target: 'main', sequence: 1, recovered: false, approvers: [h.admin.accountId] } })
		// 本機：遠端追蹤分支和主要 worktree 跟上遠端（23 §5 第 5 點）；變更集的 worktree 和 ref 刪掉。
		expect(git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()).toBe(after)
		expect(git(h.clone, 'rev-parse', 'HEAD').trim()).toBe(after)
		expect(JSON.parse(readFileSync(join(h.workspaceRoot, 'workspace.json'), 'utf8'))).toMatchObject({ modules: ['ui'] })
		expect(existsSync(join(projectDataLayout(h.home, h.projectId).worktrees, changeSet.id))).toBe(false)
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/change-sets/${changeSet.id}`).trim()).toBe('')
		// 遠端的備份刪掉（D87）。
		expect(git(h.remote.path, 'for-each-ref', `refs/specdesk/change-sets/${changeSet.id}`).trim()).toBe('')
		// 不能再 merge 一次。
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'change_set.closed' })
		expect(remoteHead(h.remote)).toBe(after)
	}, GIT_HEAVY_MS)

	it('writes the bot identity from the project settings as the author and committer (23 §2 item 4, D27, D128)', async () => {
		const h = await harness()
		expect(await refusal(h.setup.configure(h.projectId, { botIdentity: { name: 'Bad <bot>', email: 'bot@example.com' } }, CLI))).toMatchObject({ code: 'repository.invalid_bot_identity' })
		expect(await refusal(h.setup.configure(h.projectId, { botIdentity: { name: 'Bot', email: 'not an email' } }, CLI))).toMatchObject({ code: 'repository.invalid_bot_identity' })
		// git 去掉頭尾的雜訊字元之後名稱是空的：每一次 merge 都會失敗，設定時就擋下（D217）。
		for (const name of [';', '.,:', '"<>"', "'"]) expect(await refusal(h.setup.configure(h.projectId, { botIdentity: { name, email: 'bot@example.com' } }, CLI))).toMatchObject({ code: 'repository.invalid_bot_identity' })
		expect((await h.setup.configure(h.projectId, { botIdentity: { name: ' Spec Bot ', email: 'spec-bot@example.com' } }, CLI)).botIdentity).toEqual({ name: 'Spec Bot', email: 'spec-bot@example.com' })
		const changeSet = await approvedChangeSet(h)
		const { commit } = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(git(h.remote.path, 'show', '-s', '--format=%an <%ae>|%cn <%ce>', commit).trim()).toBe('Spec Bot <spec-bot@example.com>|Spec Bot <spec-bot@example.com>')
		// null 改回服務內部的身分。
		expect((await h.setup.configure(h.projectId, { botIdentity: null }, CLI)).botIdentity).toBeNull()
	}, GIT_HEAVY_MS)

	it('refuses with every unmet restriction at once, records the refusal and pushes nothing (22 §3, D127, D206)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		// 草稿、沒有核准、沒有內容。
		const empty = await h.service.open(h.projectId, { title: '空的' }, h.admin)
		const error = await refusal(h.merges.merge(h.projectId, empty.id, h.admin)) as MergeError
		expect(error).toMatchObject({ code: 'merge.restrictions' })
		expect(error.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining(['merge.draft', 'merge.empty']))
		const refused = (await auditOf(h.projectId, empty.id)).find(event => event.action === 'change_set.merge_refused')
		expect(refused).toMatchObject({ actor: { accountId: h.admin.accountId }, details: { reason: 'restrictions' } })
		expect((refused!.details as { codes: string[] }).codes).toEqual(expect.arrayContaining(['merge.draft', 'merge.empty']))
		// 有內容、可以審查，但還沒有核准（config 預設要 1 位）。
		const unapproved = await approvedChangeSet(h, { approve: false })
		const missing = await refusal(h.merges.merge(h.projectId, unapproved.id, h.admin)) as MergeError
		expect(missing.diagnostics.map(item => item.code)).toEqual(['merge.approvals', 'approval.category_unsatisfied'])
		// 核准之後又寫入：核准作廢，不能 merge（D182）。
		await h.approvals.approve(h.projectId, unapproved.id, { writeSequence: 1, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		await h.service.write(h.projectId, unapproved.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['ui', 'api']) })
		expect((await refusal(h.merges.merge(h.projectId, unapproved.id, h.admin)) as MergeError).diagnostics.map(item => item.code)).toContain('merge.approvals')
		// merge 之後的結果不合法（Workspace 設定有不認得的欄位）：Workspace 設定的診斷也一起回傳。
		const invalid = await approvedChangeSet(h, { write: async (engine) => {
			const current = (await engine.workspace.read('workspace'))!
			const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, unexpected: true } as unknown as WorkspaceManifest })
			if (!result.ok) throw new Error('revision conflict')
		} })
		const bad = await refusal(h.merges.merge(h.projectId, invalid.id, h.admin)) as MergeError
		expect(bad.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining(['merge.invalid_result', 'workspace.unknown_field']))
		expect(remoteHead(h.remote)).toBe(before)
		for (const id of [empty.id, unapproved.id, invalid.id]) expect(await store.get(h.projectId, id)).toMatchObject({ state: 'open', mergePending: null })
	}, GIT_HEAVY_MS)

	// P1-04（22 §3、D110、D58）：merge 之後的結果要通過衍生索引的驗證。目標分支上已經有繞過服務 push 的語意檔案，變更集本身沒有
	// 改到它，merge 照樣被擋（和 Workspace 設定一樣看整個結果）；之後有人直接 push 修正成指向已軟刪除的 Feature，merge 成功、回應帶警告。
	it('blocks a merge whose result references a missing target, and only warns about a soft-deleted target (P1-04; 22 §3, D110, D58)', async () => {
		const featureId = generateUuidV7()
		const scenarioId = generateUuidV7()
		const missing = generateUuidV7()
		const scenarioFile = (demonstrates: string) => ({ id: scenarioId, title: '送出', steps: [{ keyword: 'when', text: '送出' }, { keyword: 'then', text: '看到結果' }], demonstrates: [demonstrates] })
		const h = await harness({ prepare: async (workTree) => {
			await WORKSPACE(workTree)
			await mkdir(join(workTree, '.specdesk/semantic/scenarios'), { recursive: true })
			await mkdir(join(workTree, '.specdesk/semantic/features'), { recursive: true })
			await writeFile(join(workTree, `.specdesk/semantic/scenarios/${scenarioId}.json`), resourceJsonBytes(scenarioFile(missing)))
			await writeFile(join(workTree, `.specdesk/semantic/features/${featureId}.json`), resourceJsonBytes({ id: featureId, deleted: true, title: '舊的', summary: '已刪除', rules: [] }))
		} })
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const blocked = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(blocked.code).toBe('merge.restrictions')
		expect(blocked.diagnostics).toEqual([
			expect.objectContaining({ code: 'merge.invalid_result', path: '/' }),
			expect.objectContaining({ code: 'validation.target_missing', level: 'error', file: `semantic/scenarios/${scenarioId}.json`, path: '/demonstrates/0', target: missing }),
		])
		expect(remoteHead(h.remote)).toBe(before)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		pushToRemote(h.remote, (workTree) => {
			writeFileSync(join(workTree, `.specdesk/semantic/scenarios/${scenarioId}.json`), resourceJsonBytes(scenarioFile(featureId)))
		}, { message: 'fix the reference outside specdesk' })
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged).toMatchObject({ recovered: false, changeSet: { state: 'merged' }, warnings: [{ code: 'validation.target_deleted', level: 'warning', target: featureId, file: `semantic/scenarios/${scenarioId}.json` }] })
		expect(remoteHead(h.remote)).toBe(merged.commit)
	}, GIT_HEAVY_MS)

	// P1-04（11 §2〔推得：D252、D255〕）：兩個檔案有同一條 Rule（例如兩個變更集各自搬了它）時，可以從其中一個直接拿掉那一份；兩個
	// 變更集各拿掉不同的一份，合起來讓 ID 完全消失。第一個 merge 得了（另一份還在），第二個同步之後 merge 被擋。
	it('blocks the merge that would make an embedded ID on the target branch disappear: two change sets each drop a different copy of a duplicate Rule (P1-04; 11 §2, D255)', async () => {
		const ruleId = generateUuidV7()
		const [first, second] = [generateUuidV7(), generateUuidV7()].sort()
		const feature = (id: string) => resourceJsonBytes({ id, title: `Feature ${id.slice(-4)}`, summary: '同一條 Rule 的兩份', rules: [{ id: ruleId, statement: '標題必填' }] })
		// 產品的語意集合一律登記在專案的引擎上（`context.ts`），測試只多登記 note。
		const h = await harness({ prepare: async (workTree) => {
			await WORKSPACE(workTree)
			await mkdir(join(workTree, '.specdesk/semantic/features'), { recursive: true })
			for (const id of [first!, second!]) await writeFile(join(workTree, `.specdesk/semantic/features/${id}.json`), feature(id))
		} })
		const role = (await projects.listRoles(h.projectId, CLI)).find(item => item.id === h.settingsRole)!
		await projects.updateRole(h.projectId, h.settingsRole, { permissions: [...role.permissions, 'semantic.write', 'semantic.approve'] }, CLI)
		const drop = async (owner: string) => {
			const opened = await h.service.open(h.projectId, { title: `拿掉 ${owner.slice(-4)} 的那一份` }, h.admin)
			const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['semantic'], run: async (engine) => {
				const revision = (await engine.collection('feature').read(owner))!.revision
				return applySemanticBatch(engine, { operations: [{ op: 'delete', id: ruleId, owner }], expectedRevisions: { [owner]: revision } })
			} })
			await h.service.markReady(h.projectId, opened.id, h.admin)
			await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: written.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
			return opened.id
		}
		const a = await drop(first!)
		const b = await drop(second!)
		// 第一個：merge 結果裡另一份還在（也不再重複），照常 merge。
		expect(await h.merges.merge(h.projectId, a, h.admin)).toMatchObject({ changeSet: { state: 'merged' }, warnings: [] })
		const before = remoteHead(h.remote)
		const blocked = await refusal(h.merges.merge(h.projectId, b, h.admin)) as MergeError
		expect(blocked.diagnostics).toEqual([
			expect.objectContaining({ code: 'merge.invalid_result' }),
			expect.objectContaining({ code: 'validation.embedded_node_vanished', level: 'error', node: ruleId, file: `semantic/features/${second}.json` }),
		])
		expect(remoteHead(h.remote)).toBe(before)
	}, GIT_HEAVY_MS)

	// P1-04（21 §4〔推得：D250、22 §3〕）：merge 結果讀不到（例如 git 逾時）時 fail closed，不當成通過。
	it('blocks the merge when the result cannot be read for validation (P1-04; fail closed)', async () => {
		const failing = { kind: 'note', directory: 'notes', extract: () => ({ diagnostics: [], nodes: [], references: [] }), check: async () => { throw new SnapshotReadError('git timed out') } }
		const h = await harness({ merge: { workspaceIndex: { ...PRODUCT_WORKSPACE_INDEX, contributors: [...SEMANTIC_INDEX_CONTRIBUTORS, failing] } } })
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const blocked = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(blocked.diagnostics).toEqual([expect.objectContaining({ code: 'merge.invalid_result', message: expect.stringContaining('could not be read') })])
		expect(remoteHead(h.remote)).toBe(before)
	}, GIT_HEAVY_MS)

	it('checks the merge direction and the schema version on the target branch (D28, D83, D189, D166, D62)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// 目標分支上的設定只允許 `release/*`：main 不在允許清單內。
		pushToRemote(h.remote, (workTree) => {
			const path = join(workTree, '.specdesk', 'workspace.json')
			const manifest = JSON.parse(readFileSync(path, 'utf8')) as { branches: Record<string, unknown> }
			writeFileSync(path, `${JSON.stringify({ ...manifest, branches: { ...manifest.branches, changeSetTargets: ['release/*'] } }, null, '\t')}\n`)
		})
		const direction = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(direction.diagnostics.map(item => item.code)).toContain('merge.direction')
		// 樣式（D189）：`[a-z]*` 符合 main。
		pushToRemote(h.remote, (workTree) => {
			const path = join(workTree, '.specdesk', 'workspace.json')
			const manifest = JSON.parse(readFileSync(path, 'utf8')) as { branches: Record<string, unknown> }
			writeFileSync(path, `${JSON.stringify({ ...manifest, branches: { ...manifest.branches, changeSetTargets: ['release/*', '[a-z]*'] } }, null, '\t')}\n`)
		})
		// 目標分支改了 workspace.json，和變更集衝突：解衝突（採用目標分支的版本）再重寫、重新核准。
		const synced = await h.service.sync(h.projectId, changeSet.id, h.admin)
		expect(synced.conflicts.map(conflict => conflict.path)).toEqual(['workspace.json'])
		await h.service.acceptTarget(h.projectId, changeSet.id, { path: 'workspace.json' }, h.admin)
		const rewritten = await h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['ui']) })
		await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: rewritten.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged.changeSet.state).toBe('merged')
		// 目標分支上的 Workspace 是不支援的 schema 版本：先升級（D62）。
		const next = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Renamed') })
		pushToRemote(h.remote, (workTree) => {
			const path = join(workTree, '.specdesk', 'workspace.json')
			const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
			writeFileSync(path, `${JSON.stringify({ ...manifest, schemaVersion: 999 }, null, '\t')}\n`)
		})
		const schema = await quietly(() => refusal(h.merges.merge(h.projectId, next.id, h.admin))) as MergeError
		expect(schema.diagnostics.map(item => item.code)).toContain('merge.target_schema')
	}, GIT_HEAVY_MS)

	it('refuses a change set that changes files outside the Workspace folder (D70)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// 繞過服務在變更集的 ref 上接一個改到 Workspace 以外的 commit（服務不會這樣寫；這是最後一道防線）。
		const worktree = join(projectDataLayout(h.home, h.projectId).worktrees, changeSet.id)
		writeFileSync(join(worktree, 'outside.txt'), 'not specdesk\n')
		git(worktree, 'add', '-A')
		git(worktree, 'commit', '-q', '-m', 'outside')
		git(h.clone, 'update-ref', `refs/specdesk/change-sets/${changeSet.id}`, git(worktree, 'rev-parse', 'HEAD').trim())
		const error = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(error.diagnostics.map(item => item.code)).toContain('merge.outside_workspace')
	}, GIT_HEAVY_MS)

	it('refuses Agent tokens and members without changeset.merge; a personal token merges as via personal-token (22 §1.2, §2, D129)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const agent = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['config.write'] }, h.admin)
		const viaAgent: ProjectActor = { kind: 'account', accountId: h.admin.accountId, via: { tokenId: agent.token.id, projectId: h.projectId, permissions: ['config.write'] } }
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, viaAgent))).toMatchObject({ code: 'merge.agent_token' })
		const writerRole = (await projects.createRole(h.projectId, { name: '設定撰寫', permissions: ['config.write'] }, CLI)).id
		const writer = await account()
		await projects.addMember(h.projectId, { accountId: writer.accountId, roleIds: [writerRole] }, CLI)
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, writer))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		const stranger = await account()
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, stranger))).toMatchObject({ code: 'project.not_found' })
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, CLI))).toMatchObject({ code: 'project.not_found' })
		const personal = await tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['changeset.merge'] }, h.admin)
		const viaPersonal: ProjectActor = { kind: 'account', accountId: h.admin.accountId, via: { tokenId: personal.token.id, projectId: h.projectId, permissions: ['changeset.merge'] } }
		const { commit } = await h.merges.merge(h.projectId, changeSet.id, viaPersonal)
		const name = (await accounts.getAccount(h.admin.accountId)).displayName
		expect(git(h.remote.path, 'show', '-s', '--format=%B', commit)).toContain(`Specdesk-Merged-By: ${name} <account:${h.admin.accountId}> via personal-token:${personal.token.id}\n`)
	}, GIT_HEAVY_MS)

	it('does not retry a push refused by branch protection; answers the guidance and records the refusal (acceptance; D183, D24, D206)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const hook = await installHook(h.remote, { reject: 'GH006: Protected branch update failed for refs/heads/main.' })
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))) as MergeError
		expect(error).toMatchObject({ code: 'merge.push_rejected', failure: 'rejected' })
		expect(error.message).toContain('bypass')
		// 只 push 了一次（不重試），遠端沒有動，變更集照常開啟、沒有留下結果不明的紀錄。
		expect(hook.attempts()).toBe(1)
		expect(remoteHead(h.remote)).toBe(before)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'push_rejected', failure: 'rejected' } })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 設定好權限之後再 merge 就成功（核准還在：沒有新的寫入）。
		await hook.remove()
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged.changeSet.state).toBe('merged')
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('re-fetches, re-syncs and retries a non-fast-forward push, up to a bound (D183)', async () => {
		let race = 0
		const h = await harness({ merge: { beforePush: async (_id, attempt) => {
			if (attempt <= race) pushToRemote(remoteOf(), workTree => writeFileSync(join(workTree, `code-${attempt}-${randomBytes(2).toString('hex')}.txt`), 'code\n'))
		} } })
		const remoteOf = () => h.remote
		// 第一次 push 之前有人推了程式碼：重新 fetch、同步，第二次成功。
		race = 1
		const changeSet = await approvedChangeSet(h)
		const result = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		const external = git(h.remote.path, 'rev-parse', `${result.commit}^`).trim()
		expect(git(h.remote.path, 'show', '-s', '--format=%s', external).trim()).toBe('upstream change')
		expect(git(h.remote.path, 'show', '--name-only', '--format=', result.commit).trim()).toBe('.specdesk/workspace.json')
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merged')).toMatchObject({ details: { attempt: 2 } })
		// 一直有人推：重試到上限就停止，記成退回，沒有 merge。
		race = Number.POSITIVE_INFINITY
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Moving') })
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, second.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.target_moving' })
		expect(await store.get(h.projectId, second.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, second.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'non_fast_forward', attempts: 3 } })
		expect(mergesOf(h.remote, second.id)).toEqual([])
	}, GIT_HEAVY_MS)

	it('treats a GitLab protected-branch refusal as a push rejection, not as failed credentials (D183, D24)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// GitLab 對不能 push 到保護分支的 deploy key 或 token 的實際訊息（ref 層級，已經通過認證）。
		const hook = await installHook(h.remote, { reject: 'GitLab: You are not allowed to push code to protected branches on this project.' })
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.push_rejected', failure: 'rejected' })
		expect(hook.attempts()).toBe(1)
		expect(remoteHead(h.remote)).toBe(before)
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'push_rejected', failure: 'rejected' } })
	}, GIT_HEAVY_MS)

	it('treats a push the host refuses for lack of write permission, like GitHub\'s HTTP 403, as a permission refusal: not retried, and the credentials stay valid (D227, D183)', async () => {
		const h = await harness({ http: true })
		const before = remoteHead(h.remote)
		// 備份關掉：這裡要看 merge 自己的 push 被拒絕（備份的 push 另外測）。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		// GitHub 對沒有寫入權限的 token：通過 Basic 認證之後、receive-pack 之前回 HTTP 403。
		h.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
		const requests = h.http!.receivePackRequests()
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.push_rejected', failure: 'push_denied' })
		expect(error.message).toContain('D227')
		// 不重試：只有一次 push（`info/refs?service=git-receive-pack` 被拒，沒有送出 pack）。
		expect(h.http!.receivePackRequests() - requests).toBe(1)
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(remoteHead(h.remote)).toBe(before)
		// 第一次 push 被明確拒絕：確定沒有落地，紀錄清掉（23 §5 第 5 點）。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'push_rejected', failure: 'push_denied' } })
		// 平台在送出 pack 的 POST 才拒絕（`RPC failed; HTTP 403`）也一樣。
		h.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.', { stage: 'post' })
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.push_rejected', failure: 'push_denied' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		// 專案沒有暫停：補上寫入權限之後直接 merge，不必更新認證。
		h.http!.setPushDenied(undefined)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged).toMatchObject({ changeSet: { state: 'merged' } })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('refuses a first push the host denies for lack of write permission even while the target moved, without retrying (D227, D183)', async () => {
		const state: { remote?: BareRepository; http?: GitHttpServer; armed: boolean } = { armed: false }
		const h = await harness({ http: true, merge: { beforePush: async () => {
			if (!state.armed || !state.remote) return
			state.armed = false
			// 這次 push 之前有人推了程式碼，目標分支前進；token 同時只剩讀取權限。
			pushToRemote(state.remote, workTree => writeFileSync(join(workTree, `code-${randomBytes(2).toString('hex')}.txt`), 'code\n'))
			state.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
		} } })
		state.remote = h.remote
		state.http = h.http
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		const requests = h.http!.receivePackRequests()
		state.armed = true
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.push_rejected', failure: 'push_denied' })
		// 不重試（不會因為目標分支前進就重新 fetch、再推一次）。
		expect(h.http!.receivePackRequests() - requests).toBe(1)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
	}, GIT_HEAVY_MS)

	it('does not let text a hook prints decide the outcome when the push breaks off: the result stays unknown and the credentials valid (23 §5 item 5, D227)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		// hook 印出像 git 自己的 403、認證失敗、找不到 repo 的文字（例如照抄 commit 訊息），接著連線中斷（receive-pack 被砍掉），
		// 沒有任何 ref 的結果。這些文字經過 sideband，git 加上 `remote: `，不能拿來判斷。
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, [
			'#!/bin/sh',
			'echo "error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403" >&2',
			'echo "fatal: unable to access \'https://example.invalid/x.git/\': The requested URL returned error: 403" >&2',
			'echo "ERROR: The key you are authenticating with has been marked as read only." >&2',
			'echo "fatal: Authentication failed for \'https://example.invalid/x.git/\'" >&2',
			'echo "ERROR: Repository not found." >&2',
			'sleep 1',
			'kill -9 $PPID',
			'sleep 5',
			'',
		].join('\n'))
		await chmod(hook, 0o755)
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		await rm(hook, { force: true })
		expect(error).toMatchObject({ code: 'merge.result_unknown' })
		expect((error as MergeError).failure).not.toMatch(/^(?:push_denied|auth|not_found|host_key)$/u)
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).not.toBeNull()
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(remoteHead(h.remote)).toBe(before)
	}, GIT_HEAVY_MS)

	it('still marks the project credentials-failed when the host does not accept the token at the push, HTTP 401 (D119, D202)', async () => {
		const h = await harness({ http: true })
		const before = remoteHead(h.remote)
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		// token 在 merge 前的 fetch 和 push 之間失效：push 時 401，git 回報 `Authentication failed`。
		h.http!.setPushDenied('Invalid username or token. Password authentication is not supported for Git operations.', { status: 401 })
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'project.credentials_invalid' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(true)
		expect(remoteHead(h.remote)).toBe(before)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'credentials', failure: 'auth' } })
		// 認證失效時 merge 暫停（29 §8）。
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'project.credentials_invalid' })
	}, GIT_HEAVY_MS)

	it('keeps the recorded merge when pushing it again is refused for lack of write permission: the earlier push may still land (23 §5 item 5, D227)', async () => {
		const crash = { before: true }
		const h = await harness({ http: true, merge: { afterRecordPending: async () => {
			if (crash.before) throw new Error('simulated crash before the push')
		} } })
		const before = remoteHead(h.remote)
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).not.toBeNull()
		// 重推被拒：只代表這一次沒有成功，紀錄留著，結果不明；專案的認證沒有失效。
		crash.before = false
		h.http!.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.result_unknown', failure: 'push_denied' })
		expect(error.message).toContain('refused pushing the merge to main again')
		// 結果不明之外也給設定指引（D227）。
		expect(error.message).toContain('D227')
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending!.commit })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(remoteHead(h.remote)).toBe(before)
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_unconfirmed')).toMatchObject({ details: { failure: 'push_denied', repushed: true } })
		// 寫入權限補上之後再按一次：推同一個 commit。
		h.http!.setPushDenied(undefined)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged.commit).toBe(pending!.commit)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending!.commit])
	}, GIT_HEAVY_MS)

	it('treats a read-only deploy key over SSH as a permission refusal, not as failed credentials (D227)', async (context) => {
		const server = await startSshServer()
		if (!server) {
			context.skip()
			return
		}
		cleanups.push(() => server.close())
		// 像 GitHub 的唯讀 deploy key：SSH 認證通過，平台在 receive-pack 之前拒絕（authorized_keys 的 forced command 模擬）；`readOnly`
		// 存在之前照常服務（G0 的寫入測試要推得上去）。
		const gateDirectory = await makeDirectoryOutsideGit('specdesk-ssh-gate-')
		cleanups.push(() => rm(gateDirectory, { recursive: true, force: true }))
		const readOnly = join(gateDirectory, 'read-only')
		const gate = join(gateDirectory, 'gate.sh')
		await writeFile(gate, [
			'#!/bin/sh',
			'case "$SSH_ORIGINAL_COMMAND" in',
			`  git-receive-pack*) if [ -e '${readOnly}' ]; then echo 'ERROR: The key you are authenticating with has been marked as read only.' >&2; exit 1; fi ;;`,
			'esac',
			'exec /bin/sh -c "$SSH_ORIGINAL_COMMAND"',
			'',
		].join('\n'))
		await chmod(gate, 0o755)
		const h = await harness({ ssh: { server, authorize: publicKey => server.authorize(`command="${gate}" ${publicKey.trim()}`) } })
		const before = remoteHead(h.remote)
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		await writeFile(readOnly, '')
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.push_rejected', failure: 'push_denied' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(remoteHead(h.remote)).toBe(before)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		// 金鑰本身被拿掉（`Permission denied (publickey)`）才是認證失敗（D119）：merge 前的 fetch 就把專案標成認證失效。
		await rm(readOnly)
		await server.authorize('')
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'project.credentials_invalid' })
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(true)
	}, GIT_HEAVY_MS)

	it('a crash after recording the merge but before the push never merges: the change set refuses changes while the target is still the base, and merging again pushes the same commit once (acceptance; 23 §5 item 5, D182, D183)', async () => {
		const crash = { before: true }
		const h = await harness({ merge: { afterRecordPending: async () => {
			if (crash.before) throw new Error('simulated crash before the push')
		} } })
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).toMatchObject({ target: 'main', sequence: 1 })
		expect(remoteHead(h.remote)).toBe(before)
		// 結果還沒確定：寫入、改標題、撤回核准一律拒絕（放棄可以，D219，另一個測試）。
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await refusal(h.service.rename(h.projectId, changeSet.id, '新標題', h.admin))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await refusal(h.approvals.withdraw(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'change_set.merge_pending' })
		// fetch 之後目標分支還是那次 push 的 parent：push 帶租約，伺服器可能稍後才更新，結果不明，紀錄留著（23 §5 第 5 點〔推得〕）。
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending!.commit })
		// 再按一次 merge：推同一個 commit（同一個租約），只有一個 squash commit。
		crash.before = false
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged).toMatchObject({ commit: pending!.commit, changeSet: { state: 'merged' } })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending!.commit])
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merged')).toMatchObject({ details: { repushed: true } })
	}, GIT_HEAVY_MS)

	it('a target deleted while the recorded merge is pushed again counts as definitely not landed: the record is cleared (23 §5 item 5)', async () => {
		const crash = { before: true }
		const state: { remote?: BareRepository; armed: boolean } = { armed: false }
		const h = await harness({ merge: {
			afterRecordPending: async () => { if (crash.before) throw new Error('simulated crash before the push') },
			beforePush: async () => { if (state.armed && state.remote) git(state.remote.path, 'update-ref', '-d', 'refs/heads/main') },
		} })
		state.remote = h.remote
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		crash.before = false
		state.armed = true
		// 重推時目標分支被刪除：租約只在目標分支還是 base 時更新，前一次 push 也不可能再落地。
		const refused = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(refused).toMatchObject({ code: 'change_set.target_missing' })
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
	}, GIT_HEAVY_MS)

	it('a crash after the push but before the database never merges twice: merging again settles it from the remote without pushing (acceptance; 23 §5 item 5, D183)', async () => {
		const crash = { after: true }
		const h = await harness({ merge: { afterPush: async () => {
			if (crash.after) throw new Error('simulated crash after the push')
		} } })
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pushed = remoteHead(h.remote)
		expect((await store.get(h.projectId, changeSet.id))!.mergePending?.commit).toBe(pushed)
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		// 再按一次 merge：fetch 之後發現目標分支已經有它，標成已 merge，不再 push。
		crash.after = false
		const hook = await installHook(h.remote)
		const again = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(again).toMatchObject({ commit: pushed, recovered: true, changeSet: { state: 'merged', mergedCommit: pushed } })
		expect(hook.attempts()).toBe(0)
		expect(remoteHead(h.remote)).toBe(pushed)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pushed])
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ actor: { kind: 'system' }, details: { commit: pushed, recovered: true } }])
		expect(git(h.clone, 'rev-parse', 'HEAD').trim()).toBe(pushed)
	}, GIT_HEAVY_MS)

	it('a crash after the push is settled by the next fetch, and on startup (23 §5 item 5: on startup and after each fetch)', async () => {
		const crash = { after: true }
		const h = await harness({ merge: { afterPush: async () => {
			if (crash.after) throw new Error('simulated crash after the push')
		} } })
		// 每次 fetch 之後（例如定期的 fetch）。
		const first = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, first.id, h.admin)).rejects.toThrow('simulated crash')
		const firstCommit = remoteHead(h.remote)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, first.id)).toMatchObject({ state: 'merged', mergedCommit: firstCommit, mergePending: null })
		expect(existsSync(join(projectDataLayout(h.home, h.projectId).worktrees, first.id))).toBe(false)
		// 服務重新啟動（新的 merge 服務）：還沒有定期 fetch 之前就照遠端確定。本機的遠端追蹤分支被拉回 push 之前的位置（例如資料目錄
		// 來自比較舊的備份），啟動時的 fetch 才看得到。
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'After restart') })
		await expect(h.merges.merge(h.projectId, second.id, h.admin)).rejects.toThrow('simulated crash')
		const secondCommit = remoteHead(h.remote)
		git(h.clone, 'update-ref', 'refs/remotes/origin/main', firstCommit)
		crash.after = false
		const restarted = h.makeMerges()
		h.holder.merges = restarted
		expect(await store.projectsWithPendingMerges()).toContain(h.projectId)
		await quietly(() => restarted.recoverOnStartup())
		expect(await store.get(h.projectId, second.id)).toMatchObject({ state: 'merged', mergedCommit: secondCommit })
		expect(mergesOf(h.remote, second.id)).toEqual([secondCommit])
		expect(await store.projectsWithPendingMerges()).not.toContain(h.projectId)
	}, GIT_HEAVY_MS)

	it('keeps an unconfirmed push while the remote cannot be read or still shows the base; merging again pushes the same commit (23 §5 item 5)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// push 被拒絕之後連遠端都讀不到（hook 把 repo 搬走）：不知道結果，紀錄留著。
		const moved = `${h.remote.path}.gone`
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, `#!/bin/sh\nmv "${h.remote.path}" "${moved}"\nexit 1\n`)
		await chmod(hook, 0o755)
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(['merge.result_unknown', 'project.credentials_invalid']).toContain(error.code)
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).not.toBeNull()
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_unconfirmed')).toMatchObject({ details: { commit: pending!.commit } })
		// repo 回來、認證恢復、fetch：目標分支還是 base，結果仍然不明，寫入照樣拒絕。
		await rename(moved, h.remote.path)
		await rm(hook, { force: true })
		if ((await projects.projectState(h.projectId))?.credentialsFailed) await quietly(() => h.setup.verify(h.projectId, CLI))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending!.commit })
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
		expect(merged.commit).toBe(pending!.commit)
	}, GIT_HEAVY_MS)

	it('does not mark an open change set merged because of a forged trailer on the target branch; it flags the claim and blocks the merge (23 §5 item 5, D216)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// 有 push 權限的人推了一個自稱是這個變更集 merge 的 commit（trailer 抄得一模一樣），內容卻不是變更集的。
		const forged = pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'forged.txt'), 'forged\n'), { message: `啟用 UI 模組\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: ${changeSet.id}\nSpecdesk-Target: main\n` })
		// 備份格式的 trailer（Kind 是 change-set-backup）不算自稱的 merge。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'backup.txt'), 'b\n'), { message: `x\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set-backup\nSpecdesk-Change-Set: ${changeSet.id}\nSpecdesk-Target: main\n` })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergeClaimCommit: forged })
		const claims = (await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merge_claim_unverified')
		expect(claims).toMatchObject([{ actor: { kind: 'system' }, details: { commit: forged, target: 'main' } }])
		// 變更集的內容還在，但在人處理之前不能 merge（D216）：記成退回，沒有 push。
		const before = remoteHead(h.remote)
		const blocked = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(blocked).toMatchObject({ code: 'merge.restrictions' })
		expect(blocked.diagnostics.map(item => item.code)).toContain('merge.claimed')
		expect(remoteHead(h.remote)).toBe(before)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([forged])
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null, mergeClaimCommit: forged })
	}, GIT_HEAVY_MS)

	it('queues merges to the same target: the second waits and lands on top of the first; a second change to the same resource is a conflict (22 §3, 23 §6)', async () => {
		const order: string[] = []
		const gate = deferred()
		const firstWaiting = deferred()
		const secondQueued = deferred()
		const ids: { first?: string; second?: string } = {}
		// 第一個的 push 落地之前，不能有其他 merge 的 fetch（第二個排在佇列裡，連 fetch 都還沒開始）。
		const state = { blocking: false, firstLanded: false, fetchesWhileFirstPending: 0 }
		const h = await harness({
			merge: {
				beforePush: async (id, attempt) => {
					order.push(`${id === ids.first ? 'first' : 'second'}:${attempt}`)
					if (id === ids.first) {
						state.blocking = true
						firstWaiting.resolve()
						await gate.promise
					}
				},
				afterPush: async (id) => { if (id === ids.first) state.firstLanded = true },
			},
			onLockRequest: (id) => { if (id === ids.second) secondQueued.resolve() },
			onFetchNow: () => { if (state.blocking && !state.firstLanded) state.fetchesWhileFirstPending += 1 },
		})
		const first = await approvedChangeSet(h)
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Second') })
		ids.first = first.id
		ids.second = second.id
		const firstMerge = h.merges.merge(h.projectId, first.id, h.admin)
		await firstWaiting.promise
		const secondMerge = h.merges.merge(h.projectId, second.id, h.admin)
		await secondQueued.promise
		gate.resolve()
		const [a, b] = await Promise.all([firstMerge, secondMerge])
		expect(state.fetchesWhileFirstPending).toBe(0)
		// 第二個排在第一個 push 之後，所以一次就成功（沒有 non-fast-forward），parent 是第一個的 commit。
		expect(order).toEqual(['first:1', 'second:1'])
		expect(git(h.remote.path, 'rev-parse', `${b.commit}^`).trim()).toBe(a.commit)
		expect(remoteHead(h.remote)).toBe(b.commit)
		// 兩個變更集改到同一個資源：先 merge 的成功，後一個在同步時列出衝突（23 §6）。
		const third = await approvedChangeSet(h, { write: engine => setModules(engine, ['ui', 'api']) })
		const fourth = await approvedChangeSet(h, { write: engine => setModules(engine, ['ui', 'test']) })
		await h.merges.merge(h.projectId, third.id, h.admin)
		const conflict = await refusal(h.merges.merge(h.projectId, fourth.id, h.admin)) as MergeError
		expect(conflict.diagnostics.map(item => item.code)).toContain('merge.conflicts')
		expect(await store.get(h.projectId, fourth.id)).toMatchObject({ state: 'open', mergePending: null })
	}, GIT_HEAVY_MS)

	it('holds the change set lock from the checks to the push: writes, abandon, retarget and approvals wait and then see a merged change set (D182)', async () => {
		const waiting = deferred()
		const release = deferred()
		const h = await harness({ merge: { beforePush: async () => {
			waiting.resolve()
			await release.promise
		} } })
		const changeSet = await approvedChangeSet(h)
		const merging = h.merges.merge(h.projectId, changeSet.id, h.admin)
		await waiting.promise
		const write = refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))
		const abandon = refusal(h.service.abandon(h.projectId, changeSet.id, h.admin))
		const retarget = refusal(h.service.retarget(h.projectId, changeSet.id, { targetBranch: 'main' }, h.admin))
		const approve = refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin))
		release.resolve()
		const merged = await merging
		expect(merged.changeSet.state).toBe('merged')
		for (const result of await Promise.all([write, abandon, retarget, approve])) expect(result).toMatchObject({ code: 'change_set.closed' })
		expect(JSON.parse(git(h.remote.path, 'show', `${merged.commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui'] })
	}, GIT_HEAVY_MS)

	it('archiving stops new merges, waits for the merges in flight and queued, then leaves the project read-only (D185, 29 §8)', async () => {
		const waiting = deferred()
		const release = deferred()
		const stopped = deferred()
		const queued = deferred()
		const ids: { first?: string; queued?: string } = {}
		const h = await harness({
			merge: { beforePush: async (id) => {
				if (id !== ids.first) return
				waiting.resolve()
				await release.promise
			} },
			hooks: { stopMerges: () => stopped.resolve() },
			onLockRequest: (id) => { if (id === ids.queued) queued.resolve() },
		})
		const first = await approvedChangeSet(h)
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Queued') })
		const third = await approvedChangeSet(h, { write: engine => setModules(engine, ['ui', 'api']), title: '太晚的' })
		ids.first = first.id
		ids.queued = second.id
		const merging = h.merges.merge(h.projectId, first.id, h.admin)
		await waiting.promise
		// 第二個在封存之前就開始，排在第一個後面（同一個目標分支）。
		const queuedMerge = h.merges.merge(h.projectId, second.id, h.admin)
		await queued.promise
		const archiving = quietly(() => h.lifecycle.archive(h.projectId, h.admin))
		await stopped.promise
		// 封存開始之後不再接受新的 merge。
		expect(await refusal(h.merges.merge(h.projectId, third.id, h.admin))).toMatchObject({ code: 'merge.stopped' })
		release.resolve()
		// 進行中和排隊中的 merge 都在封存之前完成。
		expect((await merging).changeSet.state).toBe('merged')
		expect((await queuedMerge).changeSet.state).toBe('merged')
		expect((await archiving).project.archived).toBe(true)
		expect(await refusal(h.merges.merge(h.projectId, third.id, h.admin))).toMatchObject({ code: 'project.archived' })
		expect(mergesOf(h.remote, third.id)).toEqual([])
	}, GIT_HEAVY_MS)

	it('merges the initialization change set of an uninitialized project, which then becomes ready (29 §8, D181, P0-15)', async () => {
		const h = await harness({ prepare: async workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
		expect((await projects.projectState(h.projectId))?.phase).toBe('uninitialized')
		const opened = await h.service.open(h.projectId, { title: '建立 Workspace' }, h.admin)
		const initialized = await h.settings.configure(h.projectId, opened.id, { op: 'initialize' }, h.admin)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: initialized.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		const merged = await quietly(() => h.merges.merge(h.projectId, opened.id, h.admin))
		expect(merged.changeSet.state).toBe('merged')
		expect((await projects.projectState(h.projectId))?.phase).toBe('ready')
		expect(existsSync(join(h.workspaceRoot, 'workspace.json'))).toBe(true)
		expect(git(h.remote.path, 'show', '-s', '--format=%B', merged.commit)).toContain('Specdesk-Kind: change-set\n')
	}, GIT_HEAVY_MS)

	it('does not sync a change set whose merge result is unknown, even when the merge recovery step did not run (23 §5 item 5)', async () => {
		const crash = { after: true }
		const h = await harness({ merge: { afterPush: async () => {
			if (crash.after) throw new Error('simulated crash after the push')
		} } })
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const before = (await store.get(h.projectId, changeSet.id))!
		// 遠端追蹤分支前進了（squash commit 已經在 main 上），但 merge 的復原這一步沒有執行：同步不能把它當成衝突。
		git(h.clone, 'fetch', '-q', h.remote.path, '+refs/heads/*:refs/remotes/origin/*')
		await quietly(() => h.service.afterFetch(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', baseCommit: before.baseCommit, headCommit: before.headCommit, writeSequence: before.writeSequence, mergePending: { commit: before.mergePending!.commit } })
		expect(await store.conflicts(changeSet.id)).toEqual([])
		crash.after = false
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: before.mergePending!.commit })
	}, GIT_HEAVY_MS)

	it('records a merge only when nothing changed since the checks; a recorded commit that reached the target counts as landed even when its signature does not verify (23 §5 item 5, D183)', async () => {
		const crash = { after: true }
		const h = await harness({ merge: { afterPush: async () => {
			if (crash.after) throw new Error('simulated crash after the push')
		} } })
		const changeSet = await approvedChangeSet(h)
		const record = (await store.get(h.projectId, changeSet.id))!
		const expected = { writeSequence: record.writeSequence, targetGeneration: record.targetGeneration, headCommit: record.headCommit, baseCommit: record.baseCommit }
		// 記下之前的檢查和交易裡的比對：寫入序號、head、目標分支不符時不記（沒有 push）。
		expect(await refusal(store.setMergePending(h.projectId, changeSet.id, { commit: record.headCommit, target: 'main', expected: { ...expected, writeSequence: 0 } }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await refusal(store.setMergePending(h.projectId, changeSet.id, { commit: record.headCommit, target: 'main', expected: { ...expected, headCommit: record.baseCommit } }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await refusal(store.setMergePending(h.projectId, changeSet.id, { commit: record.headCommit, target: 'release', expected }))).toMatchObject({ code: 'change_set.merge_pending' })
		// push 落地後崩潰；服務換了金鑰重新啟動（簽章驗不過）：記下的 commit 已經在目標分支上，照樣算落地。
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const landed = remoteHead(h.remote)
		crash.after = false
		const other = SecretKeyring.fromKeys(randomBytes(32))
		h.holder.merges = h.makeMerges({ mergeSigner: () => other.changeSetMerges })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: landed, mergePending: null })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([landed])
	}, GIT_HEAVY_MS)

	it('pushes only over the commit it built on: a target rewound meanwhile is not fast-forwarded over (D183)', async () => {
		const rewind: { to?: string } = {}
		const h = await harness({ merge: { beforePush: async (_id, attempt) => {
			// 第一次 push 之前，有人把 main 強制推回比較舊的 commit（拿掉一個 commit）。
			if (attempt === 1 && rewind.to) git(remoteRef().path, 'update-ref', 'refs/heads/main', rewind.to)
		} } })
		const remoteRef = () => h.remote
		const old = remoteHead(h.remote)
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'dropped.txt'), 'dropped\n'), { message: 'to be dropped' })
		const changeSet = await approvedChangeSet(h)
		rewind.to = old
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		// 租約擋下第一次 push，重新 fetch 之後疊在被推回的 main 上，不會把拿掉的 commit 帶回來。
		expect(git(h.remote.path, 'rev-parse', `${merged.commit}^`).trim()).toBe(old)
		expect(git(h.remote.path, 'ls-tree', '--name-only', merged.commit).split('\n')).not.toContain('dropped.txt')
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merged')).toMatchObject({ details: { attempt: 2 } })
	}, GIT_HEAVY_MS)

	it('checks the merger\'s permission again when a queued merge starts (22 §1.2)', async () => {
		const gate = deferred()
		const firstWaiting = deferred()
		const secondStarted = deferred()
		const ids: { first?: string; second?: string } = {}
		const h = await harness({
			merge: { beforePush: async (id) => {
				if (id === ids.first) {
					firstWaiting.resolve()
					await gate.promise
				}
			} },
			onLockRequest: (id) => { if (id === ids.second) secondStarted.resolve() },
		})
		const releaseRole = (await projects.listRoles(h.projectId, CLI)).find(role => role.template === 'release')!.id
		const releaser = await account()
		await projects.addMember(h.projectId, { accountId: releaser.accountId, roleIds: [releaseRole] }, CLI)
		const first = await approvedChangeSet(h)
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Queued') })
		ids.first = first.id
		ids.second = second.id
		const firstMerge = h.merges.merge(h.projectId, first.id, h.admin)
		await firstWaiting.promise
		const secondMerge = refusal(h.merges.merge(h.projectId, second.id, releaser))
		// 第二個通過了一開始的檢查、排進佇列之後，才拿掉 merge 的權限。
		await secondStarted.promise
		await projects.setMemberRoles(h.projectId, releaser.accountId, [], CLI)
		gate.resolve()
		expect((await firstMerge).changeSet.state).toBe('merged')
		expect(await secondMerge).toMatchObject({ code: 'auth.scope_denied' })
		expect(mergesOf(h.remote, second.id)).toEqual([])
	}, GIT_HEAVY_MS)

	it('recognizes its own signed merge on the target even when the database is older than the remote, and never pushes it again (D216, 23 §6)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		const restore = async () => {
			// 資料庫從比較舊的備份還原、服務重新啟動：變更集回到開啟、沒有任何 merge 的紀錄（目標分支上已經有它簽章驗得過的 merge）。
			await database.db.updateTable('change_sets').set({ state: 'open', closed_at: null, closed_by: null, merged_commit: null }).where('id', '=', changeSet.id).execute()
			h.holder.merges = h.makeMerges()
		}
		await restore()
		const hook = await installHook(h.remote)
		// 有人按 merge：fetch 之後認出目標分支上的 merge，不再 push。
		const again = await quietly(() => h.holder.merges!.merge(h.projectId, changeSet.id, h.admin))
		expect(again).toMatchObject({ commit: merged.commit, recovered: true, changeSet: { state: 'merged', mergedCommit: merged.commit } })
		expect(hook.attempts()).toBe(0)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
		// 每次 fetch 之後也一樣認得出來。
		await restore()
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: merged.commit })
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merged').map(event => (event.details as { recovered: boolean }).recovered)).toEqual([false, true, true])
		// 另一把金鑰簽的（不是這個平台的服務）不算：只是自稱已 merge。
		const other = SecretKeyring.fromKeys(randomBytes(32))
		await database.db.updateTable('change_sets').set({ state: 'open', closed_at: null, closed_by: null, merged_commit: null }).where('id', '=', changeSet.id).execute()
		h.holder.merges = h.makeMerges({ mergeSigner: () => other.changeSetMerges })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergeClaimCommit: merged.commit })
	}, GIT_HEAVY_MS)

	it('accepts the signed merge with a previous secret key after rotation (D216, D210)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		await database.db.updateTable('change_sets').set({ state: 'open', closed_at: null, closed_by: null, merged_commit: null }).where('id', '=', changeSet.id).execute()
		// 金鑰輪替：新的金鑰，舊的放進 SPECDESK_SECRET_KEY_PREVIOUS。
		const rotated = SecretKeyring.fromKeys(randomBytes(32), [previousKey])
		h.holder.merges = h.makeMerges({ mergeSigner: () => rotated.changeSetMerges })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: merged.commit })
	}, GIT_HEAVY_MS)

	it('does not let any fetch clear an unknown merge while the target is still the base, not even one that read the remote before the push (23 §5 item 5)', async () => {
		// 這次 push 沒有落地（push 前崩潰），一次在那之前就開始的 fetch、之後的 fetch 都判定不了：目標分支還是 base。
		const probe = { armed: false, crash: true }
		const fetchRead = deferred()
		const release = deferred()
		let periodic: Promise<unknown> | undefined
		const holder: { h?: Harness } = {}
		const h = await harness({
			merge: { afterRecordPending: async () => {
				if (!probe.crash) return
				probe.armed = true
				periodic = holder.h!.fetcher.fetchNow(holder.h!.projectId)
				await fetchRead.promise
				throw new Error('simulated crash before the push')
			} },
			onFetchedGate: async () => {
				if (!probe.armed) return
				probe.armed = false
				fetchRead.resolve()
				await release.promise
			},
		})
		holder.h = h
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).not.toBeNull()
		release.resolve()
		await quietly(async () => { await periodic })
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending!.commit })
		probe.crash = false
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending!.commit })
		// 目標分支移到不含那個 commit 的地方（有人推了別的）：租約只在目標分支還是 base 時更新，確定不會落地，清掉。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_pending_cleared')).toMatchObject({ actor: { kind: 'system' }, details: { reason: 'not_on_target', commit: pending!.commit } })
	}, GIT_HEAVY_MS)

	it('settles a landed merge whose database write failed from its own push, even when a periodic fetch read the remote before the push; never clears it (23 §5 item 5, D216)', async () => {
		const probe = { armed: false, failAfterPush: true }
		const fetchRead = deferred()
		const release = deferred()
		let periodic: Promise<unknown> | undefined
		const holder: { h?: Harness } = {}
		const h = await harness({
			merge: {
				beforePush: async (_id, attempt) => {
					if (attempt !== 1 || periodic) return
					probe.armed = true
					periodic = holder.h!.fetcher.fetchNow(holder.h!.projectId)
					await fetchRead.promise
				},
				afterPush: async () => { if (probe.failAfterPush) throw new Error('simulated database failure after the push') },
			},
			onFetchedGate: async () => {
				if (!probe.armed) return
				probe.armed = false
				fetchRead.resolve()
				await release.promise
			},
		})
		holder.h = h
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated database failure')
		const landed = remoteHead(h.remote)
		// push 落地之後，本機的遠端追蹤分支已經跟上（不論 git 的版本會不會在 push 時更新它）。
		expect(git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()).toBe(landed)
		release.resolve()
		await quietly(async () => { await periodic })
		// 舊的 fetch 之後照本機已經知道的結果標成已 merge，沒有被當成沒有落地而清掉。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: landed, mergeClaimCommit: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_pending_cleared')).toBeUndefined()
		expect(mergesOf(h.remote, changeSet.id)).toEqual([landed])
	}, GIT_HEAVY_MS)

	it('counts a push reported as failed as landed when the remote has the commit afterwards (D183)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// receive-pack 更新 ref 之後被砍掉：push 回報失敗，遠端其實已經是這個 commit。
		const hook = join(h.remote.path, 'hooks', 'reference-transaction')
		await writeFile(hook, ['#!/bin/sh', '[ "$1" = committed ] || exit 0', 'while read old new ref; do', '  if [ "$ref" = "refs/heads/main" ]; then kill -9 $PPID; fi', 'done', 'exit 0', ''].join('\n'))
		await chmod(hook, 0o755)
		const merged = await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))
		await rm(hook, { force: true })
		expect(merged).toMatchObject({ recovered: false, changeSet: { state: 'merged' } })
		expect(remoteHead(h.remote)).toBe(merged.commit)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('settles a push that landed but reported failure, followed at once by another push, from the remote instead of dropping it (D183, D216)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const guard = join(h.remote.path, `landed-${randomBytes(3).toString('hex')}`)
		const hook = join(h.remote.path, 'hooks', 'reference-transaction')
		await writeFile(hook, [
			'#!/bin/sh',
			'[ "$1" = committed ] || exit 0',
			`[ -e "${guard}" ] && exit 0`,
			'while read old new ref; do',
			'  if [ "$ref" = "refs/heads/main" ]; then',
			`    touch "${guard}"`,
			// receive-pack 的 hook 拿不到呼叫端的 git 設定，有些環境（例如 CI 的 Linux）也推不出身分：明確給身分，並且不讓 git 自己猜。
			'    ext=$(GIT_AUTHOR_NAME=External GIT_AUTHOR_EMAIL=external@example.test GIT_COMMITTER_NAME=External GIT_COMMITTER_EMAIL=external@example.test git -c user.useConfigOnly=true commit-tree "$new^{tree}" -p "$new" -m "external push right after") || exit 1',
			'    git update-ref refs/heads/main "$ext"',
			'    kill -9 $PPID',
			'  fi',
			'done',
			'exit 0',
			'',
		].join('\n'))
		await chmod(hook, 0o755)
		const result = await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))
		await rm(hook, { force: true })
		const landed = mergesOf(h.remote, changeSet.id)
		expect(landed).toHaveLength(1)
		// 情境真的發生了：merge 之後緊接著有另一個 commit。
		expect(git(h.remote.path, 'log', '-1', '--format=%s%n%P', 'main').trim()).toBe(`external push right after\n${landed[0]}`)
		expect(result).toMatchObject({ commit: landed[0], recovered: true, changeSet: { state: 'merged' } })
	}, GIT_HEAVY_MS)

	it('answers merge.result_unknown when the push breaks off while the branch is still the base, keeps the record and pushes the same commit when merged again (D183, 23 §5 item 5)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, '#!/bin/sh\nkill -9 $PPID\nexit 1\n')
		await chmod(hook, 0o755)
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		await rm(hook, { force: true })
		expect(error).toMatchObject({ code: 'merge.result_unknown' })
		expect(remoteHead(h.remote)).toBe(before)
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).not.toBeNull()
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		const merged = await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))
		expect(merged).toMatchObject({ commit: pending!.commit, changeSet: { state: 'merged' } })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending!.commit])
	}, GIT_HEAVY_MS)

	it('answers change_set.target_missing when the target branch disappears during the push, and merge.fetch_failed when the fetch cannot run (D183, 23 §2 item 6)', async () => {
		const removeTarget = { armed: false }
		const holder: { h?: Harness } = {}
		const h = await harness({ merge: { beforePush: async () => {
			if (!removeTarget.armed) return
			removeTarget.armed = false
			// 預設分支換到另一個分支，再刪掉目標分支（bare repo 的 HEAD 不能指向刪掉的分支）。
			git(holder.h!.remote.path, 'branch', 'other', 'refs/heads/main')
			git(holder.h!.remote.path, 'symbolic-ref', 'HEAD', 'refs/heads/other')
			git(holder.h!.remote.path, 'update-ref', '-d', 'refs/heads/main')
		} } })
		holder.h = h
		const changeSet = await approvedChangeSet(h)
		// fetch 不能跑（例如這個專案的 fetch 被停住）：不 merge。
		await h.fetcher.stopFetch(h.projectId)
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'merge.fetch_failed', failure: 'stopped' })
		h.fetcher.resumeFetch(h.projectId)
		removeTarget.armed = true
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'change_set.target_missing' })
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'target_missing' } })
	}, GIT_HEAVY_MS)

	/** 專案的 fetch 健康紀錄（`project.fetch_failing`／`project.fetch_recovered`，22 §4〔推得：D202〕），由舊到新。 */
	async function fetchHealth(projectId: string) {
		return [...await listAudit(database.db, { scope: 'project', projectId, limit: 1000 })].reverse().filter(event => event.action.startsWith('project.fetch_')).map(event => [event.action, event.details])
	}

	it('stops a merge whose fetch fails for a reason other than the credentials: the change set stays open with its approvals and write sequence, nothing counts as refused, and the project keeps its credentials (D244, D205, D206, D202)', async () => {
		const h = await harness({ http: true })
		// 備份關掉：背景的備份 push 也會遇到連不上，這裡只看 merge。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const approvals = await approvalStore.list(changeSet.id)
		expect(approvals).toHaveLength(1)
		const events = (await auditOf(h.projectId, changeSet.id)).map(event => event.action)
		// 遠端暫時連不上（HTTP 503，git 回報 `unable to access`）：暫時性的網路錯誤（D202），不是認證失敗。人重試一次，還是失敗。
		h.http!.setUnavailable(true)
		const first = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		const second = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		for (const error of [first, second]) {
			expect(error).toMatchObject({ code: 'merge.fetch_failed', failure: 'network' })
			expect(error.message).toContain('nothing was merged')
			// 回應只帶分類（D205），不帶 git 的輸出。
			expect(error.message).not.toMatch(/unable to access|503|127\.0\.0\.1/u)
		}
		expect(MERGE_ERROR_HTTP_STATUS['merge.fetch_failed']).toBe(502)
		// 變更集不變：維持開啟、不是草稿、核准保留、寫入序號和目標分支的世代不變，也沒有結果不明的紀錄。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', draft: false, mergePending: null, writeSequence: changeSet.writeSequence, targetGeneration: changeSet.targetGeneration })
		expect(await approvalStore.list(changeSet.id)).toEqual(approvals)
		// 不記成「退回」（D206），變更集的操作紀錄沒有新增任何一筆。
		expect((await auditOf(h.projectId, changeSet.id)).map(event => event.action)).toEqual(events)
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(h.fetcher.status(h.projectId)).toMatchObject({ ok: false, failure: 'network' })
		// fetch 開始失敗只記一次（帶分類），重試不再記。
		expect(await fetchHealth(h.projectId)).toEqual([['project.fetch_failing', { failure: 'network' }]])
		expect(remoteHead(h.remote)).toBe(before)
		// 連線恢復之後由人重試，照常 merge。
		h.http!.setUnavailable(false)
		const merged = await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))
		expect(merged.changeSet.state).toBe('merged')
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('keeps an unknown merge and answers merge.result_unknown, not "nothing was merged", when the fetch before merging again fails (D244, 23 §5 item 5)', async () => {
		const crash = { before: true }
		const h = await harness({ http: true, merge: { afterRecordPending: async () => {
			if (crash.before) throw new Error('simulated crash before the push')
		} } })
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// 記下 commit 之後、push 之前中斷：結果不明（目標分支還是 base）。
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		crash.before = false
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		expect(pending).not.toBeNull()
		const approvals = await approvalStore.list(changeSet.id)
		h.http!.setUnavailable(true)
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.result_unknown', failure: 'network' })
		expect(error.message).not.toContain('nothing was merged')
		expect(error.message).not.toMatch(/unable to access|503|127\.0\.0\.1/u)
		// 紀錄留著，寫入照樣擋住；核准不動，不記成「退回」，專案不進入認證失效。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: { commit: pending.commit, base: pending.base } })
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await approvalStore.list(changeSet.id)).toEqual(approvals)
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merge_refused')).toEqual([])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(await fetchHealth(h.projectId)).toEqual([['project.fetch_failing', { failure: 'network' }]])
		expect(remoteHead(h.remote)).toBe(before)
		// 連線恢復：再按一次推同一個 commit。
		h.http!.setUnavailable(false)
		expect(await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ commit: pending.commit, changeSet: { state: 'merged' } })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending.commit])
	}, GIT_HEAVY_MS)

	it('answers merge.result_unknown and keeps the record when the fetch of the round after a non-fast-forward push fails (D244, D183)', async () => {
		const ref: { h?: Harness; moved?: string; armed: boolean } = { armed: false }
		const h = await harness({
			http: true,
			// 第二輪的 fetch 之前遠端連不上。
			onFetchNow: () => {
				if (ref.armed) ref.h!.http!.setUnavailable(true)
			},
			merge: { beforePush: async (_id, attempt) => {
				// 第一次 push 之前有人推了別的 commit（例如程式碼 PR）：這次 push 是 non-fast-forward，紀錄留著，從 fetch 再做一次。
				if (attempt !== 1 || ref.moved !== undefined) return
				ref.moved = pushToRemote(ref.h!.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
				ref.armed = true
			} },
		})
		ref.h = h
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		const approvals = await approvalStore.list(changeSet.id)
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		ref.armed = false
		expect(error).toMatchObject({ code: 'merge.result_unknown', failure: 'network' })
		expect(error.message).not.toContain('nothing was merged')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		expect(pending).not.toBeNull()
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await approvalStore.list(changeSet.id)).toEqual(approvals)
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merge_refused')).toEqual([])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(await fetchHealth(h.projectId)).toEqual([['project.fetch_failing', { failure: 'network' }]])
		expect(remoteHead(h.remote)).toBe(ref.moved)
		// 連線恢復、fetch：目標分支已經移到不含記下的 commit 的地方，確定沒有落地，紀錄清掉，變更集維持開啟；再 merge 照常進行。
		h.http!.setUnavailable(false)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		const merged = await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))
		expect(git(h.remote.path, 'rev-parse', `${merged.commit}^`).trim()).toBe(ref.moved)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('checks the direction against the last valid settings when the target\'s are not valid, and still validates the result (22 §3, D225)', async () => {
		const h = await harness()
		// 核准時讀到目標分支上的有效設定，記成最後一份有效設定（D225）。
		const changeSet = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Renamed') })
		pushToRemote(h.remote, (workTree) => {
			const path = join(workTree, '.specdesk', 'workspace.json')
			const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
			writeFileSync(path, `${JSON.stringify({ ...manifest, unexpected: true }, null, '\t')}\n`)
		})
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))) as MergeError
		const codes = error.diagnostics.map(item => item.code)
		// 方向和規則照最後一份有效設定判斷，不再是 `merge.target_unreadable`；同步之後的結果帶著壞掉的設定，照樣擋下。
		expect(codes).not.toContain('merge.target_unreadable')
		expect(codes).not.toContain('merge.approvals')
		expect(codes).toEqual(expect.arrayContaining(['merge.invalid_result', 'workspace.unknown_field']))
	}, GIT_HEAVY_MS)

	it('does not validate an access-presets.json an older Workspace still has on the target: it is a file of no resource, so even a broken one does not block merges (D122, 22 §3)', async () => {
		const h = await harness()
		// uiux 名冊留下的 Access presets 檔案，內容也不合法；D122 之後它不在 Workspace 格式裡。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 5 }\n'))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const unrelated = await approvedChangeSet(h)
		const merged = await quietly(() => h.merges.merge(h.projectId, unrelated.id, h.admin))
		expect(merged.changeSet.state).toBe('merged')
		// 檔案原封不動地留在目標分支上（specdesk 不寫入、也不刪除它）。
		expect(git(h.remote.path, 'show', `${merged.commit}:.specdesk/access-presets.json`)).toBe('{ "presets": 5 }\n')
		expect(git(h.remote.path, 'diff', '--name-only', `${merged.commit}^`, merged.commit).trim()).toBe('.specdesk/workspace.json')
	}, GIT_HEAVY_MS)

	it('archives a project with an unsettled merge; the merge is settled once the project is unarchived and fetched (D185, 23 §5 item 5)', async () => {
		const crash = { after: true }
		const h = await harness({ merge: { afterPush: async () => {
			if (crash.after) throw new Error('simulated crash after the push')
		} } })
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const landed = remoteHead(h.remote)
		crash.after = false
		expect((await quietly(() => h.lifecycle.archive(h.projectId, h.admin))).project.archived).toBe(true)
		// 封存中不 fetch：結果不明的紀錄留著。
		expect((await store.get(h.projectId, changeSet.id))!.mergePending?.commit).toBe(landed)
		await h.lifecycle.unarchive(h.projectId, h.admin)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: landed })
	}, GIT_HEAVY_MS)

	it('merges in the same process after the project is unarchived, and after an archive that failed (D185)', async () => {
		const fail = { armed: false }
		const h = await harness({ hooks: { stopMerges: () => {
			if (fail.armed) throw new Error('simulated failure while archiving')
		} } })
		const first = await approvedChangeSet(h)
		expect((await quietly(() => h.lifecycle.archive(h.projectId, h.admin))).project.archived).toBe(true)
		// 封存中由專案狀態擋下。
		expect(await refusal(h.merges.merge(h.projectId, first.id, h.admin))).toMatchObject({ code: 'project.archived' })
		// 解除封存之後不必重新啟動就能 merge（以前會一直回應 merge.stopped）。
		await h.lifecycle.unarchive(h.projectId, h.admin)
		const merged = await quietly(() => h.merges.merge(h.projectId, first.id, h.admin))
		expect(merged.changeSet.state).toBe('merged')
		expect(mergesOf(h.remote, first.id)).toEqual([merged.commit])
		// 封存在 commit 之前失敗：專案沒有封存，merge 照常。
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Second') })
		fail.armed = true
		await expect(quietly(() => h.lifecycle.archive(h.projectId, h.admin))).rejects.toThrow('simulated failure while archiving')
		fail.armed = false
		expect((await projects.projectState(h.projectId))?.archived).toBe(false)
		const again = await quietly(() => h.merges.merge(h.projectId, second.id, h.admin))
		expect(again.changeSet.state).toBe('merged')
		// 再封存、解除封存一次：計數不會累積。
		const third = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Third') })
		await quietly(() => h.lifecycle.archive(h.projectId, h.admin))
		await h.lifecycle.unarchive(h.projectId, h.admin)
		expect((await quietly(() => h.merges.merge(h.projectId, third.id, h.admin))).changeSet.state).toBe('merged')
	}, GIT_HEAVY_MS)

	it('after a restart while archived, unarchiving does not resume merges again, so a later archive still refuses merges while it drains (D185)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		await quietly(() => h.lifecycle.archive(h.projectId, h.admin))
		// 重新啟動：新的 merge 服務和新的封存流程，程序裡什麼都沒記。
		const merges = h.makeMerges()
		h.holder.merges = merges
		const hold = { armed: false }
		const draining = deferred()
		const release = deferred()
		const lifecycle = createProjectLifecycle({
			projects: async () => projects,
			registry: h.registry,
			dataDirectory: h.home,
			hooks: {
				stopMerges: id => merges.stopMerges(id),
				resumeMerges: id => merges.resumeMerges(id),
				drainMergeQueue: async (id) => {
					if (hold.armed) {
						draining.resolve()
						await release.promise
					}
					await merges.drainMergeQueue(id)
				},
				stopFetch: id => h.fetcher.stopFetch(id),
				resumeFetch: id => h.fetcher.resumeFetch(id),
			},
		})
		await lifecycle.unarchive(h.projectId, h.admin)
		// 再封存：停在等佇列清空的時候，新的 merge 被擋下。
		hold.armed = true
		const archiving = quietly(() => lifecycle.archive(h.projectId, h.admin))
		await draining.promise
		expect(await refusal(merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'merge.stopped' })
		release.resolve()
		expect((await archiving).project.archived).toBe(true)
		await lifecycle.unarchive(h.projectId, h.admin)
		expect((await quietly(() => merges.merge(h.projectId, changeSet.id, h.admin))).changeSet.state).toBe('merged')
	}, GIT_HEAVY_MS)

	it('keeps an unknown merge of a credentials-failed project at startup, and settles it once the credentials work again (23 §5 item 5, 29 §8)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// push 斷在半路、分支沒有動：結果不明。物件已經收到（hook 把 quarantine 裡的物件留下來），伺服器之後還可能套用。
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, '#!/bin/sh\ncp -R "$GIT_QUARANTINE_PATH"/. "$GIT_DIR/objects/"\nkill -9 $PPID\nexit 1\n')
		await chmod(hook, 0o755)
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await rm(hook, { force: true })
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).not.toBeNull()
		await projects.markCredentialsFailedIf(h.projectId, { kind: 'system' }, async () => true, 'auth')
		// 服務重新啟動：認證失效時不 fetch，紀錄留著。
		const restarted = h.makeMerges()
		h.holder.merges = restarted
		await quietly(() => restarted.recoverOnStartup())
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: { commit: pending!.commit } })
		// 認證恢復；伺服器其實晚一點才套用了那次 push（模擬：直接把目標分支移到那個 commit）。fetch 之後照遠端確定。
		await quietly(() => h.setup.verify(h.projectId, CLI))
		git(h.remote.path, 'update-ref', 'refs/heads/main', pending!.commit, remoteHead(h.remote))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: pending!.commit })
	}, GIT_HEAVY_MS)

	it('treats an explicit transient refusal (the host could not lock the ref) as not landed and retryable, not as branch protection (D183, 23 §5 item 5)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// ref 被鎖住：receive-pack 回報 `! [remote rejected] main -> main (failed to update ref)`。
		const lock = join(h.remote.path, 'refs', 'heads', 'main.lock')
		await writeFile(lock, '')
		// git 回報的內容放進失敗訊息：拒絕的原因因 git 的版本而異。
		const logged: string[] = []
		const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
		const error = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)).finally(() => warn.mockRestore())
		await rm(lock, { force: true })
		expect(error, `${execFileSync('git', ['--version'], { encoding: 'utf8' })}${logged.join('\n')}`).toMatchObject({ code: 'merge.push_failed' })
		expect(remoteHead(h.remote)).toBe(before)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'push_failed' } })
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('settles a merge the host applies after the push reported failure: changes stay refused meanwhile, and the next fetch marks it merged (23 §5 item 5)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// receive-pack 收到物件（hook 把 quarantine 裡的物件留下來）之後被砍掉：push 回報失敗、分支沒有動。
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, '#!/bin/sh\ncp -R "$GIT_QUARANTINE_PATH"/. "$GIT_DIR/objects/"\nkill -9 $PPID\nexit 1\n')
		await chmod(hook, 0o755)
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await rm(hook, { force: true })
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		expect(remoteHead(h.remote)).toBe(before)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin))).toMatchObject({ code: 'change_set.merge_pending' })
		// 伺服器稍後套用了那次 push。
		git(h.remote.path, 'update-ref', 'refs/heads/main', pending.commit, before)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: pending.commit, mergePending: null })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending.commit])
	}, GIT_HEAVY_MS)

	it('does not strand a merge whose pending record was written but whose answer was lost: merging again pushes the recorded commit (23 §5 item 5)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const original = store.setMergePending.bind(store)
		const spy = vi.spyOn(store, 'setMergePending').mockImplementationOnce(async (...args) => {
			await original(...args)
			throw new Error('simulated lost database answer')
		})
		try {
			await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated lost database answer')
		}
		finally {
			spy.mockRestore()
		}
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		expect(pending).not.toBeNull()
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged).toMatchObject({ commit: pending.commit, changeSet: { state: 'merged' } })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending.commit])
	}, GIT_HEAVY_MS)

	it('scans each target branch once per fetch, only the new part after the first time, and takes no signed merge with another target (D216, 23 §5 item 5)', async () => {
		const scans: string[] = []
		const h = await harness({ merge: { onScan: (_projectId, branch, kind) => scans.push(`${branch}:${kind}`) } })
		const changeSet = await approvedChangeSet(h)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const first = scans.length
		expect(scans.at(-1)).toBe('main:full')
		// 目標分支沒有動：不再掃。
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(scans).toHaveLength(first)
		// 平台自己的金鑰簽的 merge，但目標分支是別的分支（例如從 release 帶進來）：不是這個分支的 merge，不標成已 merge，也不算自稱。
		const parent = remoteHead(h.remote)
		const tree = git(h.remote.path, 'rev-parse', `${parent}^{tree}`).trim()
		const message = signMergeMessage({ signer: keyring.changeSetMerges, project: h.slug }, formatMergeMessage({ title: 'x', changeSetId: changeSet.id, targetBranch: 'release', authors: [], approvedBy: [], mergedBy: { displayName: 'x', accountId: 'x', via: '' } }), tree, [parent])
		const other = execFileSync('git', ['commit-tree', tree, '-p', parent, '-F', '-'], { cwd: h.remote.path, input: message, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' }, encoding: 'utf8' }).trim()
		git(h.remote.path, 'update-ref', 'refs/heads/main', other, parent)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(scans.slice(first)).toEqual(['main:incremental'])
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergeClaimCommit: null })
		// merge 本身的 fetch 帶回新的 commit：fetch 之後的復原掃一次新增的那一段，merge 的那一步用同一份結果，不再掃。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
		const beforeMerge = scans.length
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(scans.slice(beforeMerge)).toEqual(['main:incremental'])
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit, other])
		// 強制推回之前的 commit：上次的 tip 不是祖先，整段重掃。
		git(h.remote.path, 'update-ref', 'refs/heads/main', parent)
		const fresh = await approvedChangeSet(h, { write: engine => renameNote(engine, 'After rewind') })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(scans.at(-1)).toBe('main:full')
		expect(await store.get(h.projectId, fresh.id)).toMatchObject({ state: 'open' })
	}, GIT_HEAVY_MS)

	it('fetches every project with open change sets at startup and settles from the remote, even without an unknown merge (23 §5 item 5〔推得：D183、D216〕)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		// 資料庫從比較舊的備份還原（變更集開啟、沒有任何 merge 的紀錄），本機的遠端追蹤分支也是舊的。
		await database.db.updateTable('change_sets').set({ state: 'open', closed_at: null, closed_by: null, merged_commit: null }).where('id', '=', changeSet.id).execute()
		git(h.clone, 'update-ref', 'refs/remotes/origin/main', `${merged.commit}^`)
		expect(await store.projectsWithPendingMerges()).not.toContain(h.projectId)
		expect(await store.projectsWithOpenChangeSets()).toContain(h.projectId)
		const restarted = h.makeMerges()
		h.holder.merges = restarted
		await quietly(() => restarted.recoverOnStartup())
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: merged.commit })
	}, GIT_HEAVY_MS)

	it('on shutdown refuses new merges and waits for the push in flight (23 §5 item 5)', async () => {
		const reached = deferred()
		const release = deferred()
		const h = await harness({ merge: { beforePush: async () => {
			reached.resolve()
			await release.promise
		} } })
		const changeSet = await approvedChangeSet(h)
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Second') })
		const merging = h.merges.merge(h.projectId, changeSet.id, h.admin)
		await reached.promise
		let closed = false
		const closing = h.merges.close().then(() => { closed = true })
		expect(await refusal(h.merges.merge(h.projectId, second.id, h.admin))).toMatchObject({ code: 'merge.stopped' })
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(closed).toBe(false)
		release.resolve()
		const result = await merging
		await closing
		expect(closed).toBe(true)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([result.commit])
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged' })
	}, GIT_HEAVY_MS)

	/** pre-receive hook：收到的物件留下來（伺服器之後還可能套用），`extra` 是額外的 shell 指令，最後砍掉 receive-pack（push 斷在半路）。 */
	async function breakOffPush(h: Harness, extra: readonly string[] = []): Promise<() => Promise<void>> {
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, ['#!/bin/sh', 'cp -R "$GIT_QUARANTINE_PATH"/. "$GIT_DIR/objects/"', ...extra, 'kill -9 $PPID', 'exit 1', ''].join('\n'))
		await chmod(hook, 0o755)
		return () => rm(hook, { force: true })
	}

	it('keeps the record when a re-push is refused explicitly while the first push may still be in progress; the first push lands later and nothing written meanwhile is lost (23 §5 item 5〔推得：D183〕)', async () => {
		const h = await harness()
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// 第一次 push 斷在半路，伺服器上的 ref 還鎖著（之後才更新）。
		const lock = join(h.remote.path, 'refs', 'heads', 'main.lock')
		const remove = await breakOffPush(h, [`: > "${lock}"`])
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await remove()
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		// 馬上再按一次 merge：重推被明確拒絕（ref 鎖住），只代表這一次沒有成功，紀錄留著、回傳結果不明。
		const second = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(second).toMatchObject({ code: 'merge.result_unknown' })
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		// 分支保護拒絕重推也一樣。
		const protect = await installHook(h.remote, { reject: 'protected' })
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await protect.remove()
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		// 第一次的 push 落地。
		await rm(lock, { force: true })
		git(h.remote.path, 'update-ref', 'refs/heads/main', pending.commit, before)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: pending.commit, writeSequence: 1 })
	}, GIT_HEAVY_MS)

	it('settles an unknown merge whose commit is gone from a re-cloned data directory: unknown while the target is the base, cleared once it moves (23 §5 item 5〔推得：D183〕)', async () => {
		const h = await harness()
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// push 斷在半路，物件沒有留在遠端。
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, '#!/bin/sh\nkill -9 $PPID\nexit 1\n')
		await chmod(hook, 0o755)
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await rm(hook, { force: true })
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		expect(pending.base).toBe(before)
		// 資料目錄遺失（資料庫還在）：fetch 重新 clone，記下的 commit 不在新的 clone 裡。
		await rm(projectDataLayout(h.home, h.projectId).root, { recursive: true, force: true })
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true, recloned: true })
		expect(() => git(h.clone, 'cat-file', '-e', `${pending.commit}^{commit}`)).toThrow()
		// 目標分支還是 base：結果不明，紀錄留著；merge 回傳結果不明，不重建新的 commit。
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		expect(remoteHead(h.remote)).toBe(before)
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		// 目標分支移到別的地方：確定沒有落地，清掉（重建的變更集是草稿、核准作廢，D184，之後照一般的流程再 merge）。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([])
	}, GIT_HEAVY_MS)

	it('lets an unknown merge be abandoned; if it landed after all the change set becomes merged with an operation-log entry, otherwise it stays abandoned (D219)', async () => {
		const h = await harness()
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const remove = await breakOffPush(h)
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await remove()
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		// 結果不明時可以放棄；寫入、改標題、核准照樣不行。
		expect(await quietly(() => h.service.abandon(h.projectId, changeSet.id, h.admin))).toMatchObject({ state: 'abandoned' })
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		expect((await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).code).toMatch(/^change_set\.(merge_pending|closed)$/u)
		expect((await refusal(h.service.rename(h.projectId, changeSet.id, '新標題', h.admin))).code).toMatch(/^change_set\.(merge_pending|closed)$/u)
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'change_set.closed' })
		// 那次 push 其實落地了：fetch 之後改成已 merge，記進操作紀錄。
		git(h.remote.path, 'update-ref', 'refs/heads/main', pending.commit, before)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: pending.commit, mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ actor: { kind: 'system' }, details: { commit: pending.commit, recovered: true, previousState: 'abandoned' } }])
		// 另一個：放棄之後目標分支移到別的地方，確定沒有落地，紀錄清掉，維持放棄。
		const other = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Other') })
		const removeAgain = await breakOffPush(h)
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, other.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await removeAgain()
		await quietly(() => h.service.abandon(h.projectId, other.id, h.admin))
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, other.id)).toMatchObject({ state: 'abandoned', mergePending: null })
	}, GIT_HEAVY_MS)

	it('keeps the unknown merge of an abandoned change set with no time limit while the target stays at the base, does not settle it while archived, and settles it by the rule after unarchiving (〔推得：D183、D219〕, 23 §5 item 5)', async () => {
		const h = await harness()
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		// 在 merge 結果不明時放棄。
		const unknownThenAbandoned = async (changeSet: Awaited<ReturnType<typeof approvedChangeSet>>) => {
			const base = remoteHead(h.remote)
			const remove = await breakOffPush(h)
			expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
			await remove()
			const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
			expect(pending.base).toBe(base)
			expect(await quietly(() => h.service.abandon(h.projectId, changeSet.id, h.admin))).toMatchObject({ state: 'abandoned' })
			return pending
		}
		const before = remoteHead(h.remote)
		const landing = await approvedChangeSet(h)
		const pending = await unknownThenAbandoned(landing)
		// 目標分支一直停在 base：fetch 幾次都保留紀錄，維持已放棄（沒有期限）。
		for (let round = 0; round < 3; round++) {
			expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true })
			expect(await store.get(h.projectId, landing.id)).toMatchObject({ state: 'abandoned', mergePending: { commit: pending.commit, base: before } })
		}
		// 封存期間不 fetch，所以不判定：伺服器在這段期間套用了那次 push，紀錄照樣留著。
		expect((await quietly(() => h.lifecycle.archive(h.projectId, h.admin))).project.archived).toBe(true)
		git(h.remote.path, 'update-ref', 'refs/heads/main', pending.commit, before)
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: false })
		expect(await store.get(h.projectId, landing.id)).toMatchObject({ state: 'abandoned', mergePending: { commit: pending.commit } })
		// 解除封存之後的 fetch 照規則判定：目標分支含有記下的 commit → 已 merge，操作紀錄帶 `previousState: 'abandoned'`。
		await h.lifecycle.unarchive(h.projectId, h.admin)
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true })
		expect(await store.get(h.projectId, landing.id)).toMatchObject({ state: 'merged', mergedCommit: pending.commit, mergePending: null })
		expect((await auditOf(h.projectId, landing.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ actor: { kind: 'system' }, details: { commit: pending.commit, recovered: true, previousState: 'abandoned' } }])
		// 另一個（解除封存之後在同一個程序裡 merge）：放棄、封存，封存期間目標分支移到別的地方；解除封存之後的 fetch 確定沒有落地，
		// 清掉紀錄，維持已放棄。
		const other = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Other') })
		const otherPending = await unknownThenAbandoned(other)
		await quietly(() => h.lifecycle.archive(h.projectId, h.admin))
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: false })
		expect(await store.get(h.projectId, other.id)).toMatchObject({ state: 'abandoned', mergePending: { commit: otherPending.commit } })
		await h.lifecycle.unarchive(h.projectId, h.admin)
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true })
		expect(await store.get(h.projectId, other.id)).toMatchObject({ state: 'abandoned', mergePending: null })
		expect((await auditOf(h.projectId, other.id)).filter(event => event.action === 'change_set.merged')).toEqual([])
		expect(mergesOf(h.remote, other.id)).toEqual([])
		// 第三個：放棄之後目標分支被刪除（預設分支先換到別的分支，bare repo 的 HEAD 不能指向刪掉的分支）；fetch 之後確定沒有落地，
		// 清掉紀錄，維持已放棄。
		const third = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Third') })
		const thirdPending = await unknownThenAbandoned(third)
		git(h.remote.path, 'branch', 'other', 'refs/heads/main')
		git(h.remote.path, 'symbolic-ref', 'HEAD', 'refs/heads/other')
		git(h.remote.path, 'update-ref', '-d', 'refs/heads/main')
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true })
		expect(await store.get(h.projectId, third.id)).toMatchObject({ state: 'abandoned', mergePending: null })
		expect((await auditOf(h.projectId, third.id)).filter(event => event.action === 'change_set.merged')).toEqual([])
		expect(git(h.remote.path, 'branch', '--contains', thirdPending.commit).trim()).toBe('')
	}, GIT_HEAVY_MS)

	it('at startup never clears an unknown merge from local state before the fetch; the fetch decides (23 §5 item 5：先 fetch 一次再判定)', async () => {
		const crash = { before: true }
		const h = await harness({ merge: { afterRecordPending: async () => {
			if (crash.before) throw new Error('simulated crash before the push')
		} } })
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		// 本機的遠端追蹤分支和遠端對不上（例如資料目錄來自別的時間點），指到不含記下的 commit 的地方；啟動時的 fetch 又失敗
		// （遠端暫時讀不到）。
		const stray = execFileSync('git', ['commit-tree', `${pending.base}^{tree}`, '-p', pending.base, '-m', 'stray'], { cwd: h.clone, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' }, encoding: 'utf8' }).trim()
		git(h.clone, 'update-ref', 'refs/remotes/origin/main', stray)
		const moved = `${h.remote.path}.away`
		await rename(h.remote.path, moved)
		const restarted = h.makeMerges()
		h.holder.merges = restarted
		await quietly(() => restarted.recoverOnStartup())
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		// 遠端回來、fetch：目標分支還是 base，結果仍然不明。
		await rename(moved, h.remote.path)
		if ((await projects.projectState(h.projectId))?.credentialsFailed) await quietly(() => h.setup.verify(h.projectId, CLI))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
	}, GIT_HEAVY_MS)

	it('re-pushes only for someone holding changeset.merge now, and logs the approvers and merger from the commit plus who pressed (23 §5 item 5〔推得：D183、D212〕)', async () => {
		const crash = { before: true }
		const h = await harness({ merge: { afterRecordPending: async () => {
			if (crash.before) throw new Error('simulated crash before the push')
		} } })
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		crash.before = false
		const writerRole = (await projects.createRole(h.projectId, { name: '設定撰寫', permissions: ['config.write'] }, CLI)).id
		const writer = await account()
		await projects.addMember(h.projectId, { accountId: writer.accountId, roleIds: [writerRole] }, CLI)
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, writer))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		const mergerRole = (await projects.createRole(h.projectId, { name: '發布', permissions: ['changeset.merge'] }, CLI)).id
		const releaser = await account()
		await projects.addMember(h.projectId, { accountId: releaser.accountId, roleIds: [mergerRole] }, CLI)
		const merged = await quietly(() => h.merges.merge(h.projectId, changeSet.id, releaser))
		expect(merged).toMatchObject({ commit: pending.commit, recovered: true })
		expect(git(h.remote.path, 'show', '-s', '--format=%B', pending.commit)).toContain(`<account:${h.admin.accountId}>`)
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ actor: { accountId: releaser.accountId }, details: { approvers: [h.admin.accountId], mergedBy: h.admin.accountId, pressedBy: releaser.accountId, repushed: true } }])
	}, GIT_HEAVY_MS)

	it('reads each candidate commit by its own ID: separators inside a message cannot bind a valid signature to another commit (D216)', async () => {
		const h = await harness()
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		// 分支保護擋下 push：squash commit S 沒有落地，但它的訊息（含簽章）在 clone 裡。
		const protect = await installHook(h.remote, { reject: 'protected' })
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.push_rejected' })
		await protect.remove()
		const dangling = git(h.clone, 'cat-file', '--batch-all-objects', '--batch-check').split('\n').map(line => /^([0-9a-f]{40}) commit /u.exec(line)?.[1]).filter((value): value is string => value !== undefined)
		const squash = dangling.find(commit => git(h.clone, 'show', '-s', '--format=%B', commit).includes(`Specdesk-Change-Set: ${changeSet.id}`))!
		const raw = git(h.clone, 'cat-file', 'commit', squash)
		const message = raw.slice(raw.indexOf('\n\n') + 2)
		const tree = git(h.clone, 'rev-parse', `${squash}^{tree}`).trim()
		const parent = git(h.clone, 'rev-parse', `${squash}^`).trim()
		// 有 push 權限的人推一個訊息裡帶記錄分隔字元、假的 commit ID 和 S 的 tree、parent、訊息的 commit。
		const evil = `docs: typo\n\n\u001E${'f'.repeat(40)}\u001F${tree}\u001F${parent}\u001F${message}`
		const head = remoteHead(h.remote)
		const evilCommit = execFileSync('git', ['commit-tree', `${head}^{tree}`, '-p', head, '-F', '-'], { cwd: h.remote.path, input: evil, env: { ...process.env, GIT_AUTHOR_NAME: 'm', GIT_AUTHOR_EMAIL: 'm@example.test', GIT_COMMITTER_NAME: 'm', GIT_COMMITTER_EMAIL: 'm@example.test' }, encoding: 'utf8' }).trim()
		git(h.remote.path, 'update-ref', 'refs/heads/main', evilCommit, head)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		// 不標成已 merge；它的簽章不屬於它自己的 tree 和 parents，只算自稱的 merge。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergedCommit: null, mergeClaimCommit: evilCommit })
		expect(existsSync(join(projectDataLayout(h.home, h.projectId).worktrees, changeSet.id))).toBe(true)
	}, GIT_HEAVY_MS)

	it('keeps scan results only for change sets still to settle, and drops them when the project is deleted (D216)', async () => {
		const h = await harness()
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const first = await approvedChangeSet(h)
		await h.merges.merge(h.projectId, first.id, h.admin)
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Second') })
		// 自稱是第二個變更集 merge 的 commit：它要留在掃描結果裡。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'forged.txt'), 'forged\n'), { message: `x\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: ${second.id}\nSpecdesk-Target: main\n` })
		// 服務重新啟動（記憶體是空的）：第一次掃整段歷史，已經 merge 的變更集不留。
		const restarted = h.makeMerges()
		h.holder.merges = restarted
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(restarted.scannedChangeSets(h.projectId)).toEqual([second.id])
		const platformAdmin = await accounts.createAccount({ username: `pa-${randomBytes(4).toString('hex')}`, admin: true }, { kind: 'system' })
		const actor: ProjectActor = { kind: 'account', accountId: platformAdmin.account.id }
		await quietly(() => h.lifecycle.archive(h.projectId, actor))
		const name = (await projects.findProject(h.projectId))!.name
		await quietly(() => h.lifecycle.delete(h.projectId, { confirmName: name }, actor))
		expect(restarted.scannedChangeSets(h.projectId)).toEqual([])
	}, GIT_HEAVY_MS)

	it('lets the creator or a changeset.merge holder dismiss a claimed merge they looked at; the same commit no longer blocks, a new claim does (D218)', async () => {
		const h = await harness()
		// 只有 config 撰寫權限的成員開的變更集（他是建立者，沒有 changeset.merge）。
		const writerRole = (await projects.createRole(h.projectId, { name: '設定撰寫', permissions: ['config.write'] }, CLI)).id
		const writer = await account()
		await projects.addMember(h.projectId, { accountId: writer.accountId, roleIds: [writerRole] }, CLI)
		const opened = await h.service.open(h.projectId, { title: '啟用 UI 模組' }, writer)
		const written = await h.service.write(h.projectId, opened.id, writer, { categories: ['config'], run: engine => setModules(engine, ['ui']) })
		await h.service.markReady(h.projectId, opened.id, writer)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		const claim = (message: string) => pushToRemote(h.remote, workTree => writeFileSync(join(workTree, `claim-${randomBytes(2).toString('hex')}.txt`), 'x\n'), { message: `${message}\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: ${opened.id}\nSpecdesk-Target: main\n` })
		const first = claim('第一個自稱的 merge')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, opened.id)).toMatchObject({ state: 'open', mergeClaimCommit: first })
		// 權限：Agent token 不行；不是建立者、也沒有 changeset.merge 的成員不行；不是成員的人找不到專案。
		const agent = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['config.write'] }, writer)
		const viaAgent: ProjectActor = { kind: 'account', accountId: writer.accountId, via: { tokenId: agent.token.id, projectId: h.projectId, permissions: ['config.write'] } }
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: first }, viaAgent))).toMatchObject({ code: 'merge.agent_token' })
		const other = await account()
		await projects.addMember(h.projectId, { accountId: other.accountId, roleIds: [writerRole] }, CLI)
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: first }, other))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: first }, await account()))).toMatchObject({ code: 'project.not_found' })
		// CAS：帶的不是目前標記的 commit（或格式不對）就拒絕。
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: 'f'.repeat(40) }, writer))).toMatchObject({ code: 'change_set.merge_claim_changed' })
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: 'not a commit' }, writer))).toMatchObject({ code: 'change_set.merge_claim_changed' })
		expect(await store.get(h.projectId, opened.id)).toMatchObject({ mergeClaimCommit: first })
		// 建立者看過之後解除：記進操作紀錄，同一個 commit 之後的 fetch 再看到也不再擋住。
		expect(await h.merges.dismissClaim(h.projectId, opened.id, { commit: first }, writer)).toMatchObject({ id: opened.id, mergeClaimCommit: null })
		expect((await auditOf(h.projectId, opened.id)).find(event => event.action === 'change_set.merge_claim_dismissed')).toMatchObject({ actor: { accountId: writer.accountId }, details: { commit: first, target: 'main' } })
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: first }, writer))).toMatchObject({ code: 'change_set.merge_claim_changed' })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, opened.id)).toMatchObject({ mergeClaimCommit: null })
		// 新的自稱 merge 照樣擋住；有 changeset.merge 的人也能解除。一次出現兩個時先標最新的，解除它之後較舊、還沒解除的那個照樣擋住。
		const second = claim('第二個自稱的 merge')
		const third = claim('第三個自稱的 merge')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, opened.id)).toMatchObject({ mergeClaimCommit: third })
		expect((await refusal(h.merges.merge(h.projectId, opened.id, h.admin)) as MergeError).diagnostics.map(item => item.code)).toContain('merge.claimed')
		await h.merges.dismissClaim(h.projectId, opened.id, { commit: third }, h.admin)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, opened.id)).toMatchObject({ mergeClaimCommit: second })
		await h.merges.dismissClaim(h.projectId, opened.id, { commit: second }, h.admin)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const merged = await quietly(() => h.merges.merge(h.projectId, opened.id, h.admin))
		expect(merged.changeSet.state).toBe('merged')
		expect(JSON.parse(git(h.remote.path, 'show', `${merged.commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui'] })
		// 封存之後不能解除（封存中唯讀，29 §8）。
		await quietly(() => h.lifecycle.archive(h.projectId, h.admin))
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: second }, h.admin))).toMatchObject({ code: 'project.archived' })
	}, GIT_HEAVY_MS)
})
