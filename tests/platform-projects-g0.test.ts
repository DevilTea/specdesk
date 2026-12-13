import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectStateError } from '../src/platform/projects/state'
import { deleteProjectRepositoryRows, ProjectRepositoryStore, RepositoryError } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { projectDataLayout } from '../src/server/projects/layout'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectSetup, IMPORTED_KEY_WARNING, type ProjectSetupOptions } from '../src/server/projects/setup'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, type BareRepository } from './support/g0'
import { FOREIGN_OWNER_MARKER, git, installForeignOwnerGit, makeDirectoryOutsideGit } from './support/git'
import { startGitHttpServer, startRedirectServer, type GitHttpServer } from './support/git-http-server'
import { deferred } from './support/storage-project'
import { startSshServer, type SshServer } from './support/ssh-server'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據（P0-09）：
// - 23 §2：G0 的步驟（遠端和認證、綁定檢查、ls-remote 讀取驗證、暫時 ref 的寫入驗證、偵測預設分支並允許覆寫、空 repo
//   拒絕並提示先建立第一個 commit（D175）、clone 到資料目錄、檢查 Workspace）；G0 在 clone 成功時完成，沒有 Workspace
//   時進入「未初始化」（D181）。
// - 23 §7、D27、D119、D171：SSH 金鑰由服務產生（只顯示公鑰）或匯入（明確警告）、HTTPS token；加密存在資料庫；不使用
//   主機的 Git 憑證；認證不寫進 log。
// - 29 §7、D136：同一個 repo 不能同時被兩個未刪除的專案綁定，封存中的仍然算；刪除後可以重新綁定；刪除專案時刪掉它的
//   資料目錄和認證。
// - 29 §8：fetch 或 push 因為認證失敗時進入「認證失效」，專案管理者更新認證後回到原本的狀態；封存和認證失效時不做
//   定期 fetch〔推得：D119、D181〕。
// SQLite 和 PostgreSQL 跑同一份。

const WORKSPACE = async (workTree: string) => writeCurrentWorkspace(join(workTree, '.specdesk'))

describe.each(TEST_DATABASE_KINDS)('project G0 on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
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
		base = await makeDirectoryOutsideGit('specdesk-g0-')
	})

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
	})

	afterAll(async () => {
		await target.dispose()
		await rm(base, { recursive: true, force: true })
	})

	async function account(admin = false): Promise<Extract<ProjectActor, { kind: 'account' }>> {
		const created = await accounts.createAccount({ username: `u-${randomBytes(4).toString('hex')}`, admin }, { kind: 'system' })
		return { kind: 'account', accountId: created.account.id }
	}

	async function remote(options: Parameters<typeof createBareRepository>[0] = {}): Promise<BareRepository> {
		const repository = await createBareRepository(options)
		cleanups.push(repository.dispose)
		return repository
	}

	/** 一個「設定中」的專案和它的專案管理，加上 G0 流程。 */
	async function project(options: Partial<Pick<ProjectSetupOptions, 'git' | 'onCredentialsRecovered' | 'onRepositoryChanged' | 'allowLocalRemotes' | 'beforeClone'>> = {}) {
		const admin = await account()
		const slug = `g0-${randomBytes(4).toString('hex')}`
		const created = await projects.createProject({ name: slug, slug, assignments: [{ accountId: admin.accountId, templates: ['project-admin', 'project-settings'] }] }, { kind: 'cli', label: 'test' })
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const writeGate = createProjectWriteGate()
		const setup = createProjectSetup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home, writeGate, allowLocalRemotes: true, ...options })
		return { id: created.project.id, slug, admin, home, setup, writeGate, layout: projectDataLayout(home, created.project.id) }
	}

	async function refusal(promise: Promise<unknown>): Promise<RepositoryError | ProjectError | ProjectStateError> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof RepositoryError || error instanceof ProjectError || error instanceof ProjectStateError) return error
			throw error
		}
		throw new Error('expected a refusal')
	}

	it('connects a local repository with a Workspace: verify detects the default branch, clone completes G0 as ready (D181)', async () => {
		const origin = await remote({ prepare: WORKSPACE, branch: 'trunk' })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		expect(await refusal(p.setup.verify(p.id, p.admin))).toMatchObject({ code: 'repository.no_credential' })
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		expect(await refusal(p.setup.complete(p.id, p.admin))).toMatchObject({ code: 'repository.not_verified' })
		const verified = await p.setup.verify(p.id, p.admin)
		expect(verified).toMatchObject({ defaultBranch: 'trunk', effectiveDefaultBranch: 'trunk', backupRefKind: 'ref', workspaceFound: true, warnings: [] })
		// 寫入測試的暫時 ref 已經刪掉。
		expect(git(origin.path, 'for-each-ref', '--format=%(refname)')).not.toContain('setup-check')
		const completed = await p.setup.complete(p.id, p.admin)
		expect(completed.project).toMatchObject({ phase: 'ready', states: ['ready'] })
		expect(completed.repository).toMatchObject({ remoteUrl: origin.url, workspacePath: '.specdesk', effectiveDefaultBranch: 'trunk' })
		expect(existsSync(join(p.layout.clone, '.specdesk', 'workspace.json'))).toBe(true)
		expect(git(p.layout.clone, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('trunk')
		// runtime 從資料庫找到主要 worktree（clone 和 Workspace 路徑）。
		const lookup = createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home })
		expect(await lookup.find(p.id)).toEqual({ id: p.id, mainWorktree: { root: p.layout.clone, workspacePath: '.specdesk' } })
		expect(await refusal(p.setup.complete(p.id, p.admin))).toMatchObject({ code: 'repository.locked' })
		// 遠端和 Workspace 路徑 clone 之後不能改。
		expect(await refusal(p.setup.configure(p.id, { remoteUrl: (await remote({ prepare: WORKSPACE })).url }, p.admin))).toMatchObject({ code: 'repository.locked' })
		const events = (await listAudit(database.db, { scope: 'project', projectId: p.id })).map(event => event.action)
		expect(events).toEqual(expect.arrayContaining(['project.repository_configured', 'project.credential_set', 'project.repository_verified', 'project.state_changed']))
	})

	it('completes G0 as uninitialized when the default branch has no Workspace, and opens the clone in the runtime', async () => {
		const origin = await remote({ prepare: async workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.path, workspacePath: 'docs/spec' }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		expect((await p.setup.verify(p.id, p.admin)).workspaceFound).toBe(false)
		const completed = await p.setup.complete(p.id, p.admin)
		expect(completed.project).toMatchObject({ phase: 'uninitialized', states: ['uninitialized'] })
		const registry = createProjectRuntimeRegistry({ dataDirectory: p.home, lookup: createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home }) })
		cleanups.push(() => registry.close())
		const context = await registry.open(p.id)
		expect(context.persistence.root).toBe(join(p.layout.clone, 'docs', 'spec'))
	})

	it('does not complete G0 for a Workspace this specdesk cannot open, and leaves no clone behind', async () => {
		const origin = await remote({ prepare: async (workTree) => {
			await mkdir(join(workTree, '.specdesk'))
			await writeFile(join(workTree, '.specdesk', 'workspace.json'), '{ "schemaVersion": 99 }\n')
		} })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		await p.setup.verify(p.id, p.admin)
		const error = await refusal(p.setup.complete(p.id, p.admin))
		expect(error).toMatchObject({ code: 'repository.workspace_unsupported' })
		expect(error.message).toContain('workspace.schema_unsupported')
		expect((await projects.projectState(p.id))?.phase).toBe('setup')
		expect(existsSync(p.layout.clone)).toBe(false)
	})

	it('refuses an empty repository with guidance to create the first commit (D175)', async () => {
		const origin = await remote({ empty: true })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		const error = await refusal(p.setup.verify(p.id, p.admin))
		expect(error).toMatchObject({ code: 'repository.empty' })
		expect(error.message).toContain('first commit')
		expect(error.message).toContain('README')
		expect((await projects.projectState(p.id))?.phase).toBe('setup')
	})

	it('uses the default branch override and refuses one that does not exist', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		git(origin.workTree, 'switch', '-q', '-c', 'develop')
		await writeFile(join(origin.workTree, 'x.txt'), 'x\n')
		git(origin.workTree, 'add', '-A')
		git(origin.workTree, 'commit', '-q', '-m', 'develop')
		git(origin.workTree, 'push', '-q', 'origin', 'develop')
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url, defaultBranchOverride: 'nope' }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		expect(await refusal(p.setup.verify(p.id, p.admin))).toMatchObject({ code: 'repository.invalid_branch' })
		await p.setup.configure(p.id, { defaultBranchOverride: 'develop' }, p.admin)
		expect(await p.setup.verify(p.id, p.admin)).toMatchObject({ defaultBranch: 'main', effectiveDefaultBranch: 'develop' })
		await p.setup.complete(p.id, p.admin)
		expect(git(p.layout.clone, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('develop')
	})

	it('binds a repository only once verify proves read and write access, refuses it to others while bound (archived included), and frees it after deletion (D136)', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		const first = await project()
		const second = await project()
		// 只填 URL 不佔住 repo：兩個設定中的專案都可以填同一個 repo（23 §2〔推得：D136〕）。
		await first.setup.configure(first.id, { remoteUrl: `file://${origin.path}/` }, first.admin)
		await second.setup.configure(second.id, { remoteUrl: origin.path }, second.admin)
		for (const p of [first, second]) await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		expect((await repositories.repository(first.id))?.bound).toBe(false)
		// 先驗證通過的佔住；同一個 repo 的另一種寫法也算。
		await first.setup.verify(first.id, first.admin)
		expect((await repositories.repository(first.id))?.bound).toBe(true)
		expect(await refusal(second.setup.verify(second.id, second.admin))).toMatchObject({ code: 'repository.bound' })
		expect(await refusal(second.setup.complete(second.id, second.admin))).toMatchObject({ code: 'repository.not_verified' })
		// 佔住之後，填同一個 repo 一開始就被拒絕。
		const third = await project()
		expect(await refusal(third.setup.configure(third.id, { remoteUrl: origin.url }, third.admin))).toMatchObject({ code: 'repository.bound' })

		const platformAdmin = await account(true)
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry: createProjectRuntimeRegistry({ dataDirectory: first.home, lookup: { find: async () => undefined } }), dataDirectory: first.home, writeGate: first.writeGate, hooks: { deleteTables: [deleteProjectRepositoryRows] } })
		await lifecycle.archive(first.id, platformAdmin)
		expect(await refusal(third.setup.configure(third.id, { remoteUrl: origin.url }, third.admin))).toMatchObject({ code: 'repository.bound' })
		// 封存中的專案不能改 G0 設定（D197）。
		expect(await refusal(first.setup.configure(first.id, { workspacePath: 'x' }, first.admin))).toMatchObject({ code: 'project.archived' })
		await lifecycle.delete(first.id, { confirmName: first.slug }, platformAdmin)
		await second.setup.verify(second.id, second.admin)
		expect((await repositories.repository(second.id))?.bound).toBe(true)
	})

	it('binds a long normalized URL through its hash index the same way on both databases (L2)', async () => {
		const first = await project()
		const second = await project()
		const normalized = `git.example.com/${'a'.repeat(3000)}`
		const remote = { url: 'git@git.example.com:long.git', gitUrl: 'git@git.example.com:long.git', transport: 'ssh' as const, local: false, normalized }
		for (const p of [first, second]) await repositories.saveRepository(p.id, { remote }, { kind: 'system' })
		const version = async (id: string) => (await repositories.repository(id))!.connectionVersion
		await repositories.markVerified(first.id, { defaultBranch: 'main', backupRefKind: 'ref', normalizedUrl: normalized, connectionVersion: await version(first.id) }, { kind: 'system' })
		expect(await refusal(repositories.markVerified(second.id, { defaultBranch: 'main', backupRefKind: 'ref', normalizedUrl: normalized, connectionVersion: await version(second.id) }, { kind: 'system' }))).toMatchObject({ code: 'repository.bound' })
		// 唯一索引本身也擋（不經過前面的檢查，兩個請求同時通過檢查的情況）。
		const bindingKey = (await database.db.selectFrom('project_repositories').select('bound_key').where('project_id', '=', first.id).executeTakeFirstOrThrow()).bound_key
		expect(bindingKey).toMatch(/^[0-9a-f]{64}$/u)
		await expect(database.db.updateTable('project_repositories').set({ bound_key: bindingKey }).where('project_id', '=', second.id).execute()).rejects.toThrow()
	})

	it('lets exactly one of two setup projects that verify the same repository at once bind it; the other gets repository.bound (D136)', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		const pair = [await project(), await project()]
		for (const p of pair) {
			await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
			await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		}
		// 兩邊都在檢查之前看到「沒有人綁定」：讓兩個寫入同時到達唯一索引。
		const records = await Promise.all(pair.map(async p => (await repositories.repository(p.id))!))
		const results = await Promise.allSettled(pair.map((p, index) => repositories.markVerified(p.id, { defaultBranch: 'main', backupRefKind: 'ref', normalizedUrl: records[index]!.normalizedUrl, connectionVersion: records[index]!.connectionVersion }, { kind: 'system' })))
		expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
		const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult
		expect(rejected.reason).toMatchObject({ code: 'repository.bound' })
		// 走完整個驗證流程也一樣：只有一個綁定。
		const third = [await project(), await project()]
		const other = await remote({ prepare: WORKSPACE })
		for (const p of third) {
			await p.setup.configure(p.id, { remoteUrl: other.url }, p.admin)
			await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		}
		const verified = await Promise.allSettled(third.map(p => p.setup.verify(p.id, p.admin)))
		expect(verified.filter(result => result.status === 'fulfilled')).toHaveLength(1)
		expect((verified.find(result => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'repository.bound' })
		expect((await Promise.all(third.map(async p => (await repositories.repository(p.id))?.bound))).filter(Boolean)).toHaveLength(1)
	})

	it('clears the stored credential when the remote URL changes during setup, and locks the remote after the clone with "create a new project" (D171, D203)', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: 'https://git.example.com/group/first.git' }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'https_token', token: 'tok-first-123456' }, p.admin)
		await p.setup.configure(p.id, { remoteUrl: 'https://other.example.com/group/first.git' }, p.admin)
		expect((await p.setup.view(p.id, p.admin)).repository?.credential).toBeNull()
		expect(await refusal(p.setup.verify(p.id, p.admin))).toMatchObject({ code: 'repository.no_credential' })
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		await p.setup.verify(p.id, p.admin)
		await p.setup.complete(p.id, p.admin)
		const locked = await refusal(p.setup.configure(p.id, { remoteUrl: (await remote({ prepare: WORKSPACE })).url }, p.admin))
		expect(locked).toMatchObject({ code: 'repository.locked' })
		expect(locked.message).toContain('create a new project')
	})

	it('accepts local remotes only when the platform allows them, never inside the data directory, and never reveals host paths (D26)', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		const off = await project({ allowLocalRemotes: false })
		for (const url of [origin.path, origin.url]) {
			const error = await refusal(off.setup.configure(off.id, { remoteUrl: url }, off.admin))
			expect(error).toMatchObject({ code: 'repository.invalid_remote' })
			expect(error.message).toContain('SPECDESK_ALLOW_LOCAL_REMOTES')
			expect(error.message).not.toContain(origin.path)
		}
		const on = await project()
		await mkdir(join(on.home, 'projects', 'someone', 'clone'), { recursive: true })
		const inside = await refusal(on.setup.configure(on.id, { remoteUrl: join(on.home, 'projects', 'someone', 'clone') }, on.admin))
		expect(inside).toMatchObject({ code: 'repository.invalid_remote' })
		expect(inside.message).not.toContain(on.home)
		// 不存在的路徑：失敗的訊息不帶 git 的輸出（裡面有主機上的路徑），也看不出路徑存不存在。
		const missing = join(base, `missing-${randomBytes(4).toString('hex')}.git`)
		await on.setup.configure(on.id, { remoteUrl: missing }, on.admin)
		await on.setup.setCredential(on.id, { kind: 'none' }, on.admin)
		const failed = await refusal(on.setup.verify(on.id, on.admin))
		expect(failed).toMatchObject({ code: 'repository.read_failed' })
		expect(JSON.stringify({ message: failed.message, detail: (failed as RepositoryError).detail })).not.toContain(missing)
		expect((failed as RepositoryError).detail).toBeUndefined()
	})

	it('falls back to a temporary branch with a random suffix when the host refuses refs/specdesk, without touching an existing branch (D87)', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		// 遠端拒絕 refs/heads 以外的 ref（像某些平台的設定），已經有一個舊名稱的分支。
		await writeFile(join(origin.path, 'hooks', 'pre-receive'), '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/*) ;; *) echo "refusing $ref" >&2; exit 1 ;; esac; done\n', { mode: 0o755 })
		const before = git(origin.workTree, 'rev-parse', 'HEAD').trim()
		git(origin.workTree, 'push', '-q', 'origin', `${before}:refs/heads/specdesk/setup-check`)
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		expect(await p.setup.verify(p.id, p.admin)).toMatchObject({ backupRefKind: 'branch', warnings: [] })
		const refs = git(origin.path, 'for-each-ref', '--format=%(refname) %(objectname)').trim().split('\n')
		// 只剩 main 和原本就有的分支（內容沒變）；暫時分支已經刪掉。
		expect(refs.sort()).toEqual([`refs/heads/main ${before}`, `refs/heads/specdesk/setup-check ${before}`].sort())
	})

	describe('reading a Workspace from the repository (H1)', () => {
		const cases: readonly [string, (workTree: string) => Promise<void>][] = [
			['a symbolic link to /dev/zero as workspace.json', async (workTree) => {
				await mkdir(join(workTree, '.specdesk'))
				await symlink('/dev/zero', join(workTree, '.specdesk', 'workspace.json'))
			}],
			['a symbolic link whose target text looks like a manifest', async (workTree) => {
				await mkdir(join(workTree, '.specdesk'))
				await symlink('{"schemaVersion":1}', join(workTree, '.specdesk', 'workspace.json'))
			}],
			['a symbolic link as the Workspace folder', async (workTree) => {
				await mkdir(join(workTree, 'elsewhere'))
				await writeCurrentWorkspace(join(workTree, 'elsewhere'))
				await symlink('elsewhere', join(workTree, '.specdesk'))
			}],
			['a workspace.json larger than the limit', async (workTree) => {
				await mkdir(join(workTree, '.specdesk'))
				await writeFile(join(workTree, '.specdesk', 'workspace.json'), `{ "schemaVersion": 1, "pad": "${'x'.repeat(2 * 1024 * 1024)}" }`)
			}],
		]
		it.each(cases)('refuses %s without reading outside the clone, and leaves no clone', async (_name, prepare) => {
			const origin = await remote({ prepare })
			const p = await project()
			await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
			await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
			expect((await p.setup.verify(p.id, p.admin)).workspaceFound).toBe(false)
			const error = await refusal(p.setup.complete(p.id, p.admin))
			expect(error).toMatchObject({ code: 'repository.workspace_unsupported' })
			expect((await projects.projectState(p.id))?.phase).toBe('setup')
			expect(existsSync(p.layout.clone)).toBe(false)
		}, 15_000)
	})

	it('waits for an in-progress clone before deleting the project, and leaves nothing behind (L8)', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		let releaseClone!: () => void
		const cloneStarted = deferred()
		const p = await project({ beforeClone: async () => { cloneStarted.resolve(); await new Promise<void>((resolve) => { releaseClone = resolve }) } })
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		await p.setup.verify(p.id, p.admin)
		const platformAdmin = await account(true)
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry: createProjectRuntimeRegistry({ dataDirectory: p.home, lookup: { find: async () => undefined } }), dataDirectory: p.home, writeGate: p.writeGate, hooks: { deleteTables: [deleteProjectRepositoryRows], holdSetup: (id, run) => p.setup.lock(id, run) } })
		const order: string[] = []
		const completing = p.setup.complete(p.id, p.admin).then(() => order.push('complete'), () => order.push('complete refused'))
		await cloneStarted.promise
		await lifecycle.archive(p.id, platformAdmin)
		const deleting = lifecycle.delete(p.id, { confirmName: p.slug }, platformAdmin).then(() => order.push('deleted'))
		await new Promise(resolve => setTimeout(resolve, 100))
		expect(order).toEqual([])
		releaseClone()
		await Promise.all([completing, deleting])
		expect(order).toEqual(['complete refused', 'deleted'])
		expect(existsSync(p.layout.root)).toBe(false)
		expect(await projects.projectState(p.id)).toBeUndefined()
		expect(await database.db.selectFrom('project_repositories').selectAll().where('project_id', '=', p.id).execute()).toEqual([])
	})

	it('lets only project administrators set up G0; other members and non-members are refused', async () => {
		const p = await project()
		const outsider = await account()
		expect(await refusal(p.setup.configure(p.id, { remoteUrl: '/tmp/x.git' }, outsider))).toMatchObject({ code: 'project.not_found' })
		const member = await account()
		await projects.addMember(p.id, { accountId: member.accountId, roleIds: [] }, p.admin)
		expect(await refusal(p.setup.configure(p.id, { remoteUrl: '/tmp/x.git' }, member))).toMatchObject({ code: 'auth.scope_denied' })
		// 成員可以看設定（沒有機密）。
		expect((await p.setup.view(p.id, member)).repository).toBeNull()
	})

	it('generates an SSH key: the response and the database expose only the public key and fingerprint, the private key is sealed', async () => {
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: 'git@github.com:example/spec.git' }, p.admin)
		const { credential } = await p.setup.setCredential(p.id, { kind: 'ssh_generate' }, p.admin)
		expect(credential).toMatchObject({ kind: 'ssh_generated', publicKey: expect.stringMatching(/^ssh-ed25519 \S+ specdesk-g0-/u), fingerprint: expect.stringMatching(/^SHA256:/u) })
		const serialized = JSON.stringify([credential, await p.setup.view(p.id, p.admin)])
		expect(serialized).not.toContain('PRIVATE KEY')
		const row = await database.db.selectFrom('project_git_credentials').selectAll().where('project_id', '=', p.id).executeTakeFirstOrThrow()
		expect(row.sealed_secret).toMatch(/^v1\./u)
		expect(JSON.stringify(row)).not.toContain('PRIVATE KEY')
		const material = await repositories.credentialMaterial(p.id, (await repositories.repository(p.id))!)
		expect(material).toMatchObject({ kind: 'ssh', privateKey: expect.stringContaining('-----BEGIN OPENSSH PRIVATE KEY-----') })
		// 密文綁定專案 ID 和種類：搬到別的專案就解不開。
		const other = await project()
		await other.setup.configure(other.id, { remoteUrl: 'git@github.com:example/other.git' }, other.admin)
		await database.db.insertInto('project_git_credentials').values({ ...row, project_id: other.id }).execute()
		expect(await refusal(repositories.credentialMaterial(other.id, (await repositories.repository(other.id))!))).toMatchObject({ code: 'repository.credential_unreadable' })
		// SSH 遠端不接受 token，HTTPS 遠端不接受 SSH 金鑰。
		expect(await refusal(p.setup.setCredential(p.id, { kind: 'https_token', token: 'tok-1234567890' }, p.admin))).toMatchObject({ code: 'repository.credential_mismatch' })
	})

	it('imports a private key without a passphrase, with the D27 warning', async () => {
		const directory = join(base, `keys-${randomBytes(4).toString('hex')}`)
		await mkdir(directory)
		execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'imported', '-f', join(directory, 'id')])
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: 'ssh://git@gitlab.example.com/group/imported.git' }, p.admin)
		const result = await p.setup.setCredential(p.id, { kind: 'ssh_import', privateKey: await readFile(join(directory, 'id'), 'utf8') }, p.admin)
		expect(result.warning).toBe(IMPORTED_KEY_WARNING)
		expect(result.credential.publicKey?.split(' ').slice(0, 2)).toEqual((await readFile(join(directory, 'id.pub'), 'utf8')).trim().split(' ').slice(0, 2))
		expect(JSON.stringify(result)).not.toContain('PRIVATE KEY')
		expect(await refusal(p.setup.setCredential(p.id, { kind: 'ssh_import', privateKey: 'not a key' }, p.admin))).toMatchObject({ code: 'repository.invalid_credential' })
	})

	it('stores an HTTPS token encrypted at rest, never returns it, and keeps it out of the audit log', async () => {
		const token = `glpat-${randomBytes(16).toString('hex')}`
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: 'https://gitlab.example.com/group/token.git' }, p.admin)
		const { credential } = await p.setup.setCredential(p.id, { kind: 'https_token', token, expiresAt: '2099-01-31' }, p.admin)
		expect(credential).toMatchObject({ kind: 'https_token', username: 'oauth2', expiresAt: '2099-01-31T00:00:00.000Z', publicKey: null })
		// 指紋是用平台金鑰導出的子金鑰做的 HMAC，不是 token 的 SHA-256，拿不到金鑰就不能離線猜 token（L7）。
		expect(credential.fingerprint).toMatch(/^HMAC-SHA256:/u)
		expect(credential.fingerprint).not.toContain(createHash('sha256').update(token).digest('base64').replace(/=+$/u, ''))
		expect(SecretKeyring.fromKeys(randomBytes(32)).gitCredentials.fingerprint(token, `project-git-credential:${p.id}:https_token`)).not.toBe(credential.fingerprint)
		const row = await database.db.selectFrom('project_git_credentials').selectAll().where('project_id', '=', p.id).executeTakeFirstOrThrow()
		expect(JSON.stringify(row)).not.toContain(token)
		expect(JSON.stringify(await p.setup.view(p.id, p.admin))).not.toContain(token)
		expect(JSON.stringify(await listAudit(database.db, { scope: 'project', projectId: p.id }))).not.toContain(token)
		expect(await repositories.credentialMaterial(p.id, (await repositories.repository(p.id))!)).toEqual({ kind: 'https', username: 'oauth2', token, origin: 'https://gitlab.example.com' })
		expect(await refusal(p.setup.setCredential(p.id, { kind: 'https_token', token, expiresAt: '2001-01-01' }, p.admin))).toMatchObject({ code: 'repository.invalid_credential' })
	})

	it('re-encrypts a credential sealed with a rotated-out key, and asks for a new one when the key is gone (29 §4, D187)', async () => {
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: 'https://gitlab.example.com/group/rotate.git' }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'https_token', token: 'tok-rotate-123456' }, p.admin)
		const before = (await database.db.selectFrom('project_git_credentials').select('sealed_secret').where('project_id', '=', p.id).executeTakeFirstOrThrow()).sealed_secret
		const oldMaster = randomBytes(32)
		const rotated = SecretKeyring.fromKeys(randomBytes(32), [oldMaster])
		// 用「舊」金鑰重新加密一次，模擬輪替之前存的認證。
		const plain = keyring.gitCredentials.decrypt(before!, `project-git-credential:${p.id}:https_token`).plaintext.toString('utf8')
		await database.db.updateTable('project_git_credentials').set({ sealed_secret: SecretKeyring.fromKeys(oldMaster).gitCredentials.encrypt(plain, `project-git-credential:${p.id}:https_token`) }).where('project_id', '=', p.id).execute()
		const afterRotation = new ProjectRepositoryStore({ db: database.db, cipher: rotated.gitCredentials })
		expect(await afterRotation.credentialMaterial(p.id, (await afterRotation.repository(p.id))!)).toMatchObject({ token: 'tok-rotate-123456' })
		const resealed = (await database.db.selectFrom('project_git_credentials').select('sealed_secret').where('project_id', '=', p.id).executeTakeFirstOrThrow()).sealed_secret!
		expect(resealed.split('.')[1]).toBe(rotated.currentKeyId)
		const lost = new ProjectRepositoryStore({ db: database.db, cipher: SecretKeyring.fromKeys(randomBytes(32)).gitCredentials })
		const error = await refusal(lost.credentialMaterial(p.id, (await lost.repository(p.id))!))
		expect(error).toMatchObject({ code: 'repository.credential_unreadable' })
		expect(error.message).toContain('SPECDESK_SECRET_KEY_PREVIOUS')
	})

	describe('over HTTPS with a token (local git http-backend)', () => {
		let server: GitHttpServer
		let origin: BareRepository
		const token = `ghp_${randomBytes(12).toString('hex')}`

		beforeAll(async () => {
			origin = await createBareRepository({ prepare: WORKSPACE })
			server = await startGitHttpServer(origin.path, { token })
		})

		afterAll(async () => {
			await server.close()
			await origin.dispose()
		})

		it('connects with the token only, never with the host\'s Git configuration or credential helpers (D171)', async () => {
			// 主機的 Git 設定：credential helper 會留下記號、insteadOf 會把遠端改到不存在的地方、環境變數注入設定。
			const host = join(base, `host-${randomBytes(4).toString('hex')}`)
			await mkdir(host, { recursive: true })
			const marker = join(host, 'helper-was-called')
			await writeFile(join(host, '.gitconfig'), `[credential]\n\thelper = "!f() { touch ${marker}; echo username=host; echo password=host-secret; }; f"\n[url "http://127.0.0.1:1/"]\n\tinsteadOf = http://127.0.0.1:\n[core]\n\tsshCommand = touch ${marker}\n`)
			const saved = { ...process.env }
			Object.assign(process.env, { HOME: host, GIT_CONFIG_GLOBAL: join(host, '.gitconfig'), XDG_CONFIG_HOME: host, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: 'X-Host-Injected: yes', GIT_ASKPASS: join(host, 'askpass'), SSH_AUTH_SOCK: join(host, 'agent.sock') })
			try {
				const p = await project({ git: { allowInsecureHttp: true } })
				await p.setup.configure(p.id, { remoteUrl: server.url }, p.admin)
				await p.setup.setCredential(p.id, { kind: 'https_token', token, username: 'x-access-token' }, p.admin)
				const requestsBefore = server.requests.length
				await p.setup.verify(p.id, p.admin)
				await p.setup.complete(p.id, p.admin)
				const used = server.requests.slice(requestsBefore).filter(request => request.password !== undefined)
				expect(used.length).toBeGreaterThan(0)
				expect(used.every(request => request.password === token && request.username === 'x-access-token')).toBe(true)
				expect(existsSync(marker)).toBe(false)
				// 寫進 clone 的設定沒有 token。
				expect(await readFile(join(p.layout.clone, '.git', 'config'), 'utf8')).not.toContain(token)
			}
			finally {
				for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
				Object.assign(process.env, saved)
			}
		})

		it('tells a token that can read but not push (HTTP 403) apart from a token the host refuses at the write check (D227, 23 §2 item 3)', async () => {
			const own = await remote({ prepare: WORKSPACE })
			const repoServer = await startGitHttpServer(own.path, { token })
			cleanups.push(() => repoServer.close())
			const changed: string[] = []
			const p = await project({ git: { allowInsecureHttp: true }, onRepositoryChanged: (id) => { changed.push(id) } })
			await p.setup.configure(p.id, { remoteUrl: repoServer.url }, p.admin)
			// 連線設定存檔之後通知（備份被拒的退避重來，D227）。
			expect(changed).toEqual([p.id])
			await p.setup.setCredential(p.id, { kind: 'https_token', token }, p.admin)
			// 唯讀的 token：讀取通過，寫入測試的 push 回 403。
			repoServer.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
			const denied = await refusal(p.setup.verify(p.id, p.admin))
			expect(denied).toMatchObject({ code: 'repository.write_failed', failure: 'push_denied' })
			expect(denied.message).toContain('can read this repository but not push to it')
			// push 時 token 不被接受（401）：認證本身的問題。
			repoServer.setPushDenied('Invalid username or token.', { status: 401 })
			const refused = await refusal(p.setup.verify(p.id, p.admin))
			expect(refused).toMatchObject({ code: 'repository.write_failed', failure: 'auth' })
			expect(refused.message).toContain('refused the credential')
			repoServer.setPushDenied(undefined)
			// 驗證失敗不通知；驗證通過（例如換了 token 之後）才通知。
			expect(changed).toEqual([p.id])
			expect(await p.setup.verify(p.id, p.admin)).toMatchObject({ backupRefKind: 'ref' })
			expect(changed).toEqual([p.id, p.id])
		})

		it('marks the credentials failed when a fetch fails authentication, stops fetching, and recovers after the administrator updates the credential (29 §8)', async () => {
			const recovered: string[] = []
			const p = await project({ git: { allowInsecureHttp: true }, onCredentialsRecovered: (id) => { recovered.push(id) } })
			const repoServer = await startGitHttpServer((await (async () => {
				const own = await remote({ prepare: WORKSPACE })
				return own.path
			})()), { token })
			cleanups.push(() => repoServer.close())
			await p.setup.configure(p.id, { remoteUrl: repoServer.url }, p.admin)
			await p.setup.setCredential(p.id, { kind: 'https_token', token }, p.admin)
			await p.setup.verify(p.id, p.admin)
			await p.setup.complete(p.id, p.admin)
			const fetched: string[] = []
			const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, git: { allowInsecureHttp: true }, onFetched: (id) => { fetched.push(id) } })
			cleanups.push(() => fetcher.close())
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })

			// token 被撤銷（伺服器換了 token）。
			const logged: string[] = []
			const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
			const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
			const info = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
			const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
			try {
				const newToken = `ghp_${randomBytes(12).toString('hex')}`
				repoServer.setToken(newToken)
				expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'credentials_failed' })
				expect(await projects.projectState(p.id)).toMatchObject({ phase: 'ready', credentialsFailed: true })
				expect(fetcher.status(p.id)).toMatchObject({ ok: false, failure: 'auth' })
				// 認證失效時不做定期 fetch，也不會再送出請求。
				const requests = repoServer.requests.length
				await fetcher.runOnce()
				expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'not_fetchable' })
				expect(repoServer.requests.length).toBe(requests)
				expect(await repositories.fetchableProjectIds()).not.toContain(p.id)

				// 錯的 token 驗證不過，狀態不變；token 不出現在錯誤裡。
				await p.setup.setCredential(p.id, { kind: 'https_token', token: 'wrong-token-123456' }, p.admin)
				const failed = await refusal(p.setup.verify(p.id, p.admin))
				expect(failed).toMatchObject({ code: 'repository.read_failed', failure: 'auth' })
				expect(JSON.stringify({ message: failed.message, detail: (failed as RepositoryError).detail })).not.toMatch(/wrong-token-123456|ghp_/u)
				expect((await projects.projectState(p.id))?.credentialsFailed).toBe(true)

				// 專案管理者換上新的 token 並驗證：解除認證失效、恢復 fetch。
				await p.setup.setCredential(p.id, { kind: 'https_token', token: newToken }, p.admin)
				const outcome = await p.setup.verify(p.id, p.admin)
				expect(outcome.credentialsRecovered).toBe(true)
				expect(outcome.project).toMatchObject({ phase: 'ready', credentialsFailed: false, states: ['ready'] })
				expect(recovered).toEqual([p.id])
				expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })
				// 同一個資料庫裡其他測試的專案也會被這一輪 fetch 到（它們的 clone 在別的資料目錄），只看這個專案。
				expect(fetched.filter(id => id === p.id)).toEqual([p.id, p.id])
				const states = (await listAudit(database.db, { scope: 'project', projectId: p.id })).filter(event => event.action === 'project.state_changed').map(event => event.details)
				expect(states).toEqual(expect.arrayContaining([{ failure: 'auth', from: ['ready'], to: ['credentials_failed'] }, { from: ['credentials_failed'], to: ['ready'] }]))
				// 沒有任何 log 帶 token。
				expect(logged.join('\n')).not.toMatch(new RegExp(`${token}|${newToken}|wrong-token-123456`, 'u'))
			}
			finally {
				warn.mockRestore()
				error.mockRestore()
				info.mockRestore()
				log.mockRestore()
			}
		})

		it('does not re-mark credentials failed for a fetch that began with the old credentials and failed after the administrator fixed them (L3)', async () => {
			const own = await remote({ prepare: WORKSPACE })
			const server = await startGitHttpServer(own.path, { token })
			cleanups.push(() => server.close())
			const p = await project({ git: { allowInsecureHttp: true } })
			await p.setup.configure(p.id, { remoteUrl: server.url }, p.admin)
			await p.setup.setCredential(p.id, { kind: 'https_token', token }, p.admin)
			await p.setup.verify(p.id, p.admin)
			await p.setup.complete(p.id, p.admin)
			const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, git: { allowInsecureHttp: true } })
			cleanups.push(() => fetcher.close())
			const newToken = `ghp_${randomBytes(12).toString('hex')}`
			server.setToken(newToken)
			// fetch 帶著舊 token 出發，停在伺服器那一端。
			const release = server.holdNext()
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
			const info = vi.spyOn(console, 'log').mockImplementation(() => {})
			try {
				const fetching = fetcher.fetchNow(p.id)
				await new Promise(resolve => setTimeout(resolve, 300))
				// 這段時間裡，專案管理者換了 token 並驗證通過（還沒進入認證失效，也就不必解除）。
				await p.setup.setCredential(p.id, { kind: 'https_token', token: newToken }, p.admin)
				await p.setup.verify(p.id, p.admin)
				release()
				expect(await fetching).toEqual({ fetched: false, reason: 'failed', failure: 'auth' })
			}
			finally {
				warn.mockRestore()
				info.mockRestore()
			}
			expect((await projects.projectState(p.id))?.credentialsFailed).toBe(false)
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })
		})

		it('only records and retries a transient network failure, without marking the credentials failed (D202)', async () => {
			const own = await remote({ prepare: WORKSPACE })
			const server = await startGitHttpServer(own.path, { token })
			const p = await project({ git: { allowInsecureHttp: true } })
			await p.setup.configure(p.id, { remoteUrl: server.url }, p.admin)
			await p.setup.setCredential(p.id, { kind: 'https_token', token }, p.admin)
			await p.setup.verify(p.id, p.admin)
			await p.setup.complete(p.id, p.admin)
			const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, git: { allowInsecureHttp: true } })
			cleanups.push(() => fetcher.close())
			await server.close()
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
			try {
				expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'network' })
				expect(fetcher.status(p.id)).toMatchObject({ ok: false, failure: 'network' })
				// 給成員看的狀態只有分類（D205）；git 的輸出只寫進伺服器的 log。
				expect(Object.keys(fetcher.status(p.id)!).sort()).toEqual(['at', 'failure', 'ok'])
				expect(warn.mock.calls.flat().join('\n')).toContain('unable to access')
				// 操作紀錄只記開始失敗（帶分類），重試不再記（22 §4〔推得：D202〕）。
				expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'network' })
				const health = (await listAudit(database.db, { scope: 'project', projectId: p.id })).filter(event => event.action.startsWith('project.fetch_'))
				expect(health.map(event => [event.action, event.details])).toEqual([['project.fetch_failing', { failure: 'network' }]])
				expect(JSON.stringify(health)).not.toContain('unable to access')
			}
			finally {
				warn.mockRestore()
			}
			expect((await projects.projectState(p.id))?.credentialsFailed).toBe(false)
			expect(await repositories.fetchableProjectIds()).toContain(p.id)
		})

		it('follows a same-host redirect of a renamed repository with the token, through verify, clone and fetch (23 §2, derived from D171 and D203)', async () => {
			const own = await remote({ prepare: WORKSPACE })
			const renamed = await startGitHttpServer(own.path, { token, renamedFrom: 'old-name.git' })
			cleanups.push(() => renamed.close())
			const p = await project({ git: { allowInsecureHttp: true } })
			await p.setup.configure(p.id, { remoteUrl: renamed.renamedUrl! }, p.admin)
			await p.setup.setCredential(p.id, { kind: 'https_token', token }, p.admin)
			expect(await p.setup.verify(p.id, p.admin)).toMatchObject({ workspaceFound: true })
			expect((await p.setup.complete(p.id, p.admin)).project.phase).toBe('ready')
			const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, git: { allowInsecureHttp: true } })
			cleanups.push(() => fetcher.close())
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })
			// 舊的路徑被轉址過，token 只送到同一台主機的新路徑。
			expect(renamed.requests.some(request => request.path.startsWith('/old-name.git'))).toBe(true)
			expect(renamed.requests.filter(request => request.password === token).every(request => !request.path.startsWith('/old-name.git'))).toBe(true)
		})

		it('never sends the token to another host a redirect points to (L1, derived from D171)', async () => {
			const own = await remote({ prepare: WORKSPACE })
			const target = await startGitHttpServer(own.path, { token })
			const redirect = await startRedirectServer(target.url)
			cleanups.push(() => target.close(), () => redirect.close())
			const p = await project({ git: { allowInsecureHttp: true } })
			await p.setup.configure(p.id, { remoteUrl: redirect.url }, p.admin)
			await p.setup.setCredential(p.id, { kind: 'https_token', token }, p.admin)
			const refused = await refusal(p.setup.verify(p.id, p.admin))
			expect(refused).toMatchObject({ code: 'repository.read_failed', failure: 'auth' })
			expect(redirect.requests.length).toBeGreaterThan(0)
			expect(redirect.requests.every(request => !request.authorization)).toBe(true)
			// 轉址的目標（另一個 origin）收到請求，但沒有拿到 token，也沒有任何帳號密碼。
			expect(target.requests.length).toBeGreaterThan(0)
			expect(target.requests.every(request => request.password === undefined)).toBe(true)
		})
	})

	/** 一個完成 G0 的本機專案和它的 fetcher。 */
	async function connected(prepare: (workTree: string) => Promise<unknown> = WORKSPACE) {
		const origin = await remote({ prepare })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		await p.setup.verify(p.id, p.admin)
		await p.setup.complete(p.id, p.admin)
		const recloned: string[] = []
		const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, allowLocalRemotes: true, onRecloned: (id) => { recloned.push(id) } })
		cleanups.push(() => fetcher.close())
		return { origin, p, fetcher, recloned }
	}

	/** 這個專案資料目錄的 fetcher（接受本機路徑）。 */
	function fetcher(p: Readonly<{ home: string }>) {
		const created = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, allowLocalRemotes: true })
		cleanups.push(() => created.close())
		return created
	}

	it('marks the credentials failed when the repository is gone after the clone (D202)', async () => {
		const { origin, p, fetcher } = await connected()
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			// 遠端的 repo 不見了（GitHub 對撤銷的 token 也常回 404）：認證失效。
			await rename(origin.path, `${origin.path}.moved`)
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'credentials_failed' })
			expect(fetcher.status(p.id)).toMatchObject({ ok: false, failure: 'not_found' })
		}
		finally {
			warn.mockRestore()
			await rename(`${origin.path}.moved`, origin.path)
		}
		expect((await projects.projectState(p.id))?.credentialsFailed).toBe(true)
	})

	it('marks the credentials failed when the stored credential cannot be decrypted (derived from D119, D187)', async () => {
		const { p, fetcher } = await connected()
		await database.db.updateTable('project_git_credentials').set({ kind: 'https_token', sealed_secret: 'v1.0000000000000000.AAAAAAAAAAAAAAAA.AA.AAAAAAAAAAAAAAAAAAAAAA' }).where('project_id', '=', p.id).execute()
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'credentials_failed' })
		}
		finally {
			warn.mockRestore()
		}
		expect(fetcher.status(p.id)).toMatchObject({ failure: 'credential' })
		expect((await projects.projectState(p.id))?.credentialsFailed).toBe(true)
	})

	it('refreshes the detected default branch from the remote HEAD on each fetch (D166)', async () => {
		const { origin, p, fetcher } = await connected()
		git(origin.workTree, 'push', '-q', 'origin', 'HEAD:refs/heads/develop')
		git(origin.path, 'symbolic-ref', 'HEAD', 'refs/heads/develop')
		expect((await repositories.repository(p.id))?.defaultBranch).toBe('main')
		expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })
		expect((await repositories.repository(p.id))?.defaultBranch).toBe('develop')
		// 專案共用的設定以預設分支上的版本為準（D166），所以改變記進操作紀錄（P0-16）；沒有改變的 fetch 不記。
		expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })
		const changes = (await listAudit(database.db, { scope: 'project', projectId: p.id })).filter(event => event.action === 'project.default_branch_changed')
		expect(changes).toEqual([expect.objectContaining({ actor: expect.objectContaining({ kind: 'system' }), details: { from: 'main', to: 'develop' } })])
	})

	it('records when fetching starts failing and when it recovers, once each, across a restart of the fetcher (22 §4, derived from D202)', async () => {
		const { p } = await connected()
		const refusing = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, allowLocalRemotes: false })
		cleanups.push(() => refusing.close())
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			expect(await refusing.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'configuration' })
			expect(await refusing.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'configuration' })
			// 重新啟動（新的 fetcher，程序裡沒有狀態）：資料庫已經記了開始失敗，不再記。
			const restarted = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, allowLocalRemotes: false })
			cleanups.push(() => restarted.close())
			expect(await restarted.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'configuration' })
		}
		finally {
			warn.mockRestore()
		}
		const healthy = fetcher(p)
		expect(await healthy.fetchNow(p.id)).toEqual({ fetched: true })
		expect(await healthy.fetchNow(p.id)).toEqual({ fetched: true })
		const events = (await listAudit(database.db, { scope: 'project', projectId: p.id })).filter(event => event.action.startsWith('project.fetch_')).reverse()
		expect(events.map(event => [event.action, event.details, event.actor.kind])).toEqual([
			['project.fetch_failing', { failure: 'configuration' }, 'system'],
			['project.fetch_recovered', null, 'system'],
		])
	})

	it('clones a ready project again when its clone directory is missing (23 §6)', async () => {
		const { p, fetcher, recloned } = await connected()
		await rm(p.layout.clone, { recursive: true, force: true })
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true, recloned: true })
		}
		finally {
			warn.mockRestore()
		}
		expect(existsSync(join(p.layout.clone, '.specdesk', 'workspace.json'))).toBe(true)
		expect(fetcher.status(p.id)).toMatchObject({ ok: true, recloned: true })
		expect(recloned).toEqual([p.id])
		expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })
		// 重新 clone 記進操作紀錄（P0-16），只記一次。
		expect((await listAudit(database.db, { scope: 'project', projectId: p.id })).filter(event => event.action === 'project.recloned').map(event => event.actor.kind)).toEqual(['system'])
	})

	it('does not fetch archived projects, waits for an in-flight fetch when archiving, and resumes after unarchiving', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		await p.setup.verify(p.id, p.admin)
		await p.setup.complete(p.id, p.admin)
		const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, allowLocalRemotes: true })
		cleanups.push(() => fetcher.close())
		const registry = createProjectRuntimeRegistry({ dataDirectory: p.home, lookup: { find: async () => undefined } })
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry, dataDirectory: p.home, writeGate: p.writeGate, hooks: { stopFetch: id => fetcher.stopFetch(id), resumeFetch: id => fetcher.resumeFetch(id) } })

		// 遠端前進，fetch 之後 clone 的遠端追蹤分支跟上。
		await writeFile(join(origin.workTree, 'more.txt'), 'more\n')
		git(origin.workTree, 'add', '-A')
		git(origin.workTree, 'commit', '-q', '-m', 'more')
		git(origin.workTree, 'push', '-q', 'origin', 'main')
		await fetcher.fetchNow(p.id)
		expect(git(p.layout.clone, 'rev-parse', 'origin/main').trim()).toBe(git(origin.workTree, 'rev-parse', 'HEAD').trim())

		await lifecycle.archive(p.id, p.admin)
		expect(await repositories.fetchableProjectIds()).not.toContain(p.id)
		expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'stopped' })
		await lifecycle.unarchive(p.id, p.admin)
		expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })
	})

	it('deleting a project removes its credentials, its repository binding and its clone (29 §7)', async () => {
		const origin = await remote({ prepare: WORKSPACE })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
		await p.setup.verify(p.id, p.admin)
		await p.setup.complete(p.id, p.admin)
		expect(existsSync(p.layout.clone)).toBe(true)
		const platformAdmin = await account(true)
		const registry = createProjectRuntimeRegistry({ dataDirectory: p.home, lookup: createDatabaseProjectLookup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home }) })
		await registry.open(p.id)
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry, dataDirectory: p.home, writeGate: p.writeGate, hooks: { deleteTables: [deleteProjectRepositoryRows] } })
		await lifecycle.archive(p.id, platformAdmin)
		await lifecycle.delete(p.id, { confirmName: p.slug }, platformAdmin)
		expect(existsSync(p.layout.root)).toBe(false)
		expect(await database.db.selectFrom('project_git_credentials').selectAll().where('project_id', '=', p.id).execute()).toEqual([])
		expect(await database.db.selectFrom('project_repositories').selectAll().where('project_id', '=', p.id).execute()).toEqual([])
		await registry.close()
	})

	it('stores a per-project fetch interval (default 5 minutes, 1 minute to 24 hours) and fetches each project on its own interval (D204)', async () => {
		const fast = await connected()
		const slow = await connected()
		expect((await fast.p.setup.view(fast.p.id, fast.p.admin)).repository).toMatchObject({ fetchIntervalSeconds: 300, fetchIntervalOverride: null })
		for (const bad of [59, 86_401, 90.5, '120', -1])
			expect(await refusal(fast.p.setup.configure(fast.p.id, { fetchIntervalSeconds: bad }, fast.p.admin))).toMatchObject({ code: 'repository.invalid_fetch_interval' })
		// clone 之後也可以改，不影響驗證結果。
		const verifiedAt = (await repositories.repository(fast.p.id))!.verifiedAt
		expect(await fast.p.setup.configure(fast.p.id, { fetchIntervalSeconds: 60 }, fast.p.admin)).toMatchObject({ fetchIntervalSeconds: 60, fetchIntervalOverride: 60 })
		expect((await repositories.repository(fast.p.id))!.verifiedAt).toBe(verifiedAt)
		let clock = 1_000_000
		const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: fast.p.home, allowLocalRemotes: true, now: () => clock })
		cleanups.push(() => fetcher.close())
		clock += 61_000
		await fetcher.runOnce()
		expect(fetcher.status(fast.p.id)).toMatchObject({ ok: true })
		expect(fetcher.status(slow.p.id)).toBeUndefined()
		expect((await repositories.fetchSchedule()).find(item => item.projectId === slow.p.id)).toEqual({ projectId: slow.p.id, intervalSeconds: 300 })
		// slow 改成 2 分鐘：從排程開始算 122 秒時到期（其他專案用預設的 5 分鐘，還沒到期）。它的 clone 在另一個資料目錄，
		// 這裡只看有沒有嘗試。
		await slow.p.setup.configure(slow.p.id, { fetchIntervalSeconds: 120 }, slow.p.admin)
		clock += 61_000
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try { await fetcher.runOnce() }
		finally { warn.mockRestore() }
		expect(fetcher.status(slow.p.id)).toBeDefined()
		// 改回預設值。
		expect(await fast.p.setup.configure(fast.p.id, { fetchIntervalSeconds: null }, fast.p.admin)).toMatchObject({ fetchIntervalSeconds: 300, fetchIntervalOverride: null })
	})

	it('keeps the backup ref kind chosen at the clone when the project is verified again (23 §2, derived from D87)', async () => {
		const { origin, p } = await connected()
		expect((await repositories.repository(p.id))!.backupRefKind).toBe('ref')
		// 之後平台不再接受 refs/heads 以外的 ref：重新驗證改用暫時分支測寫入，但備份的種類不變。
		await writeFile(join(origin.path, 'hooks', 'pre-receive'), '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/*) ;; *) exit 1 ;; esac; done\n', { mode: 0o755 })
		expect(await p.setup.verify(p.id, p.admin)).toMatchObject({ backupRefKind: 'ref' })
		expect((await repositories.repository(p.id))!.backupRefKind).toBe('ref')
	})

	it('does not record a verification when the credential or known hosts change while it runs, even through another process (version check)', async () => {
		for (const change of ['credential', 'known_hosts', 'workspace_path', 'default_branch_override'] as const) {
			const origin = await remote({ prepare: WORKSPACE })
			const signal = join(base, `signal-${randomBytes(4).toString('hex')}`)
			const started = `${signal}.started`
			// 寫入測試的 push 停在 pre-receive，直到測試改完設定。
			await writeFile(join(origin.path, 'hooks', 'pre-receive'), `#!/bin/sh\ncat >/dev/null\ntouch "${started}"\nwhile [ ! -f "${signal}" ]; do sleep 0.05; done\nexit 0\n`, { mode: 0o755 })
			const p = await project()
			await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
			await p.setup.setCredential(p.id, { kind: 'none' }, p.admin)
			const verifying = refusal(p.setup.verify(p.id, p.admin))
			while (!existsSync(started)) await new Promise(resolve => setTimeout(resolve, 20))
			// 另一個程序（不共用這個程序的鎖）改了設定。
			const other = createProjectSetup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, writeGate: createProjectWriteGate(), allowLocalRemotes: true })
			if (change === 'credential') await other.setCredential(p.id, { kind: 'none' }, p.admin)
			else if (change === 'known_hosts') await other.configure(p.id, { knownHosts: 'git.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' }, p.admin)
			else if (change === 'workspace_path') await other.configure(p.id, { workspacePath: 'docs/spec' }, p.admin)
			else await other.configure(p.id, { defaultBranchOverride: 'release' }, p.admin)
			await writeFile(signal, '')
			expect(await verifying, change).toMatchObject({ code: 'repository.not_verified' })
			const record = (await repositories.repository(p.id))!
			expect(record.verifiedAt, change).toBeNull()
			expect(record.bound, change).toBe(false)
		}
	}, 30_000)

	it('saves concurrent settings changes as separate versions: the version is incremented in SQL, not read and written back (F3)', async () => {
		// 只在 PostgreSQL 上做得到可重現的交錯：另一個交易先改了版本、還沒 commit，saveRepository 讀到的是舊的值。
		if (kind !== 'postgres') return
		const origin = await remote({ prepare: WORKSPACE })
		const p = await project()
		await p.setup.configure(p.id, { remoteUrl: origin.url }, p.admin)
		const before = (await repositories.repository(p.id))!.connectionVersion
		let saving: Promise<unknown> | undefined
		await database.db.transaction().execute(async (trx) => {
			await trx.updateTable('project_repositories').set(eb => ({ connection_version: eb('connection_version', '+', 1) })).where('project_id', '=', p.id).execute()
			saving = repositories.saveRepository(p.id, { knownHosts: 'git.example.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n' }, { kind: 'system' })
			await new Promise(resolve => setTimeout(resolve, 300))
		})
		await saving
		expect((await repositories.repository(p.id))!.connectionVersion).toBe(before + 2)
	})

	it('marks the credentials failed only if the settings are still the ones the fetch started with, in the same write (F4)', async () => {
		const { origin, p } = await connected()
		await rename(origin.path, `${origin.path}.moved`)
		const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			// fetch 失敗之後、寫入之前，專案管理者換了認證。
			const racing = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, allowLocalRemotes: true, beforeMarkCredentialsFailed: async (id) => { await repositories.saveCredential(id, { kind: 'none' }, { kind: 'system' }) } })
			cleanups.push(() => racing.close())
			expect(await racing.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'not_found' })
			expect((await projects.projectState(p.id))?.credentialsFailed).toBe(false)
			// 設定沒有變：照樣標。
			expect(await fetcher(p).fetchNow(p.id)).toEqual({ fetched: false, reason: 'credentials_failed' })
		}
		finally {
			quiet.mockRestore()
			await rename(`${origin.path}.moved`, origin.path)
		}
		expect((await projects.projectState(p.id))?.credentialsFailed).toBe(true)
	})

	it('clones again when the clone has no usable Git configuration, instead of failing as not_found (F5)', async () => {
		const { p } = await connected()
		await rm(join(p.layout.clone, '.git', 'config'))
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			expect(await fetcher(p).fetchNow(p.id)).toEqual({ fetched: true, recloned: true })
		}
		finally {
			warn.mockRestore()
		}
		expect((await projects.projectState(p.id))?.credentialsFailed).toBe(false)
		expect(git(p.layout.clone, 'config', '--get', 'remote.origin.url').trim()).not.toBe('')
	})

	it('never deletes and clones again a clone that git refuses for its owner: records a local failure instead (D215)', async () => {
		const { p, recloned } = await connected()
		// 擁有者不符的模擬見 installForeignOwnerGit；重新 clone 會刪掉標記。
		const restorePath = await installForeignOwnerGit(join(base, `foreign-owner-${randomBytes(4).toString('hex')}`))
		const marker = join(p.layout.clone, '.git', FOREIGN_OWNER_MARKER)
		await writeFile(marker, '')
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			const watching = fetcher(p)
			expect(await watching.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'local' })
			expect(watching.status(p.id)).toMatchObject({ ok: false, failure: 'local' })
			expect(warn.mock.calls.flat().join('\n')).toMatch(/dubious ownership[\s\S]*D215/u)
			// 再試一次也一樣：不重新 clone，clone 和標記都還在。
			expect(await watching.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'local' })
			expect(existsSync(marker)).toBe(true)
			expect(recloned).toEqual([])
		}
		finally {
			warn.mockRestore()
			restorePath()
		}
		expect((await projects.projectState(p.id))?.credentialsFailed).toBe(false)
		const events = (await listAudit(database.db, { scope: 'project', projectId: p.id })).filter(event => event.action === 'project.fetch_failing' || event.action === 'project.recloned')
		expect(events.map(event => [event.action, event.details])).toEqual([['project.fetch_failing', { failure: 'local' }]])
		// 擁有者修正之後（拿掉標記）照常 fetch，也不重新 clone。
		await rm(marker)
		expect(await fetcher(p).fetchNow(p.id)).toEqual({ fetched: true })
	})

	// 本機檔案權限的錯誤也是本機設定錯誤（25 §2〔推得：D215〕）：讀不到的 `.git`（fetcher 的 inaccessible 分支）、讀不到的
	// `.git/config`（git 回應 unknown error ... configuration）。root 讀得到所有檔案，模擬不了，略過。
	for (const [what, relativePath] of [['.git directory', '.git'], ['.git/config', join('.git', 'config')]] as const) {
		it.skipIf(process.getuid?.() === 0)(`never deletes and clones again a clone whose ${what} cannot be read: records a local failure instead (D215)`, async () => {
			const { p, recloned } = await connected()
			const locked = join(p.layout.clone, relativePath)
			const head = git(p.layout.clone, 'rev-parse', 'HEAD').trim()
			await chmod(locked, 0o000)
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
			try {
				const watching = fetcher(p)
				expect(await watching.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'local' })
				expect(watching.status(p.id)).toMatchObject({ ok: false, failure: 'local' })
				expect(warn.mock.calls.flat().join('\n')).toMatch(/D215/u)
			}
			finally {
				warn.mockRestore()
				await chmod(locked, relativePath === '.git' ? 0o755 : 0o644)
			}
			expect(recloned).toEqual([])
			expect(git(p.layout.clone, 'rev-parse', 'HEAD').trim()).toBe(head)
			expect((await projects.projectState(p.id))?.credentialsFailed).toBe(false)
			expect(await fetcher(p).fetchNow(p.id)).toEqual({ fetched: true })
		})
	}

	it('keeps fetching the other projects on their intervals while one fetch is slow (bounded concurrency, one at a time per project)', async () => {
		const slow = await connected()
		const quick = await connected()
		for (const item of [slow, quick]) await item.p.setup.configure(item.p.id, { fetchIntervalSeconds: 60 }, item.p.admin)
		let clock = 5_000_000
		let slowCalls = 0
		const release = deferred()
		const scheduler = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: quick.p.home, allowLocalRemotes: true, tickMs: 5, now: () => clock, beforeFetch: async (id) => { if (id === slow.p.id) { slowCalls += 1; await release.promise } } })
		cleanups.push(async () => { release.resolve(); await scheduler.close() })
		// slow 的 clone 在 quick 的資料目錄裡沒有，會走重新 clone：先在這個資料目錄 clone 一份，讓兩邊都走 fetch。
		await createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: quick.p.home, allowLocalRemotes: true }).fetchNow(slow.p.id)
		scheduler.start()
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			for (let round = 1; round <= 4; round++) {
				clock += 61_000
				const expected = new Date(clock).toISOString()
				const deadline = Date.now() + 10_000
				while (scheduler.status(quick.p.id)?.at !== expected) {
					if (Date.now() > deadline) throw new Error(`round ${round}: the quick project was not fetched while the slow one was running`)
					await new Promise(resolve => setTimeout(resolve, 10))
				}
			}
		}
		finally {
			warn.mockRestore()
		}
		// slow 的 fetch 還在跑：沒有再排進去第二次。
		expect(slowCalls).toBe(1)
		release.resolve()
	}, 30_000)

	it('stops fetching and waits for an in-flight re-clone before deleting the project, whatever archived it (stopFetch on delete)', async () => {
		const { p } = await connected()
		await rm(p.layout.clone, { recursive: true, force: true })
		const entered = deferred()
		const release = deferred()
		const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, allowLocalRemotes: true, beforeReclone: async () => { entered.resolve(); await release.promise } })
		cleanups.push(() => fetcher.close())
		const fetching = fetcher.fetchNow(p.id)
		await entered.promise
		// 封存不是經過這個 lifecycle（例如另一個程序，或重新啟動之前）：fetcher 不知道。
		const platformAdmin = await account(true)
		await projects.archive(p.id, platformAdmin)
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry: createProjectRuntimeRegistry({ dataDirectory: p.home, lookup: { find: async () => undefined } }), dataDirectory: p.home, writeGate: p.writeGate, hooks: { stopFetch: id => fetcher.stopFetch(id), deleteTables: [deleteProjectRepositoryRows] } })
		let deleted = false
		const deleting = lifecycle.delete(p.id, { confirmName: p.slug }, platformAdmin).then(() => { deleted = true })
		await new Promise(resolve => setTimeout(resolve, 200))
		expect(deleted).toBe(false)
		release.resolve()
		await fetching
		await deleting
		// 重新 clone 完成之後才刪：沒有留下刪除之後才建立的 clone。
		expect(existsSync(p.layout.root)).toBe(false)
		expect(await fetcher.fetchNow(p.id)).toMatchObject({ fetched: false })
	})

	it('does not clone again and again when the re-cloned Workspace of a project that is not ready yet cannot be opened: retries only after the remote commit changes or the administrator verifies again (23 §6)', async () => {
		// 還沒有 Workspace 的專案（未初始化）：「正常」專案的重新 clone 不看 Workspace 能不能開（下一個測試）。
		const { origin, p } = await connected(async workTree => writeFile(join(workTree, 'README.md'), '# spec\n'))
		expect((await projects.projectState(p.id))?.phase).toBe('uninitialized')
		// 能 push 的人放上一個是符號連結的 manifest。
		await mkdir(join(origin.workTree, '.specdesk'), { recursive: true })
		await symlink('/etc/hosts', join(origin.workTree, '.specdesk', 'workspace.json'))
		git(origin.workTree, 'add', '-A')
		git(origin.workTree, 'commit', '-q', '-m', 'symlink')
		git(origin.workTree, 'push', '-q', 'origin', 'main')
		await rm(p.layout.clone, { recursive: true, force: true })
		let clones = 0
		const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, allowLocalRemotes: true, beforeReclone: async () => { clones += 1 } })
		cleanups.push(() => fetcher.close())
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'workspace' })
			expect(fetcher.status(p.id)).toMatchObject({ ok: false, failure: 'workspace' })
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'workspace' })
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'workspace' })
			expect(clones).toBe(1)
			// 專案管理者重新驗證：再試一次。
			await p.setup.verify(p.id, p.admin)
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'workspace' })
			expect(clones).toBe(2)
			// 遠端修好了（commit 改變）：重新 clone 成功。
			await rm(join(origin.workTree, '.specdesk', 'workspace.json'))
			await writeCurrentWorkspace(join(origin.workTree, '.specdesk'))
			git(origin.workTree, 'add', '-A')
			git(origin.workTree, 'commit', '-q', '-m', 'fixed')
			git(origin.workTree, 'push', '-q', 'origin', 'main')
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true, recloned: true })
			expect(clones).toBe(3)
		}
		finally {
			warn.mockRestore()
		}
		expect((await projects.projectState(p.id))?.credentialsFailed).toBe(false)
	})

	it('re-clones a ready project whatever its default branch Workspace holds, so the settings count as invalid instead of the project becoming unusable (23 §2, 23 §6, D166, D181, D225)', async () => {
		const { origin, p, recloned } = await connected()
		expect((await projects.projectState(p.id))?.phase).toBe('ready')
		await rm(join(origin.workTree, '.specdesk', 'workspace.json'))
		await symlink('/etc/hosts', join(origin.workTree, '.specdesk', 'workspace.json'))
		git(origin.workTree, 'add', '-A')
		git(origin.workTree, 'commit', '-q', '-m', 'symlink')
		git(origin.workTree, 'push', '-q', 'origin', 'main')
		await rm(p.layout.clone, { recursive: true, force: true })
		const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, allowLocalRemotes: true, onRecloned: (id) => { recloned.push(id) } })
		cleanups.push(() => fetcher.close())
		expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true, recloned: true })
		expect(fetcher.status(p.id)).toMatchObject({ ok: true })
		expect(existsSync(join(p.layout.clone, '.git'))).toBe(true)
		expect(recloned).toEqual([p.id])
	})

	it('treats a clone directory without a usable .git as a missing clone and clones it again, without marking the credentials failed (23 §6)', async () => {
		const { p } = await connected()
		// 部分還原的資料目錄：clone 的資料夾還在，.git 不見了。
		await rm(join(p.layout.clone, '.git'), { recursive: true, force: true })
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			expect(await fetcher(p).fetchNow(p.id)).toEqual({ fetched: true, recloned: true })
		}
		finally {
			warn.mockRestore()
		}
		expect(existsSync(join(p.layout.clone, '.git', 'HEAD'))).toBe(true)
		expect((await projects.projectState(p.id))?.credentialsFailed).toBe(false)
	})

	it('does not fetch a local remote the platform no longer allows, or one inside the data directory, and counts it as a configuration problem (D26)', async () => {
		const { p } = await connected()
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			const off = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home, allowLocalRemotes: false })
			cleanups.push(() => off.close())
			expect(await off.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'configuration' })
			expect(off.status(p.id)).toMatchObject({ ok: false, failure: 'configuration' })
			// 遠端改指到資料目錄底下（例如資料庫被直接改過）：一樣不 fetch。
			const inside = join(p.home, 'projects', 'other', 'clone')
			await mkdir(inside, { recursive: true })
			git(inside, 'init', '-q', '--bare')
			await database.db.updateTable('project_repositories').set({ remote_url: inside }).where('project_id', '=', p.id).execute()
			const on = fetcher(p)
			expect(await on.fetchNow(p.id)).toEqual({ fetched: false, reason: 'failed', failure: 'configuration' })
			expect(on.status(p.id)).toMatchObject({ ok: false, failure: 'configuration' })
		}
		finally {
			warn.mockRestore()
		}
		expect((await projects.projectState(p.id))?.credentialsFailed).toBe(false)
	})

	describe('over SSH with a generated key (local sshd)', async () => {
		const ssh: SshServer | undefined = await startSshServer()
		afterAll(async () => { await ssh?.close() })

		it.skipIf(ssh === undefined)('confirms the host key from a scan, authenticates with the generated key through the isolated ssh, and stops on a host key change (D201, D202)', async () => {
			const origin = await remote({ prepare: WORKSPACE })
			const p = await project()
			await p.setup.configure(p.id, { remoteUrl: ssh!.urlFor(origin.path) }, p.admin)
			const { credential } = await p.setup.setCredential(p.id, { kind: 'ssh_generate' }, p.admin)
			await ssh!.authorize(credential.publicKey!)
			// 沒有確認過的主機金鑰：不連線就拒絕（不自動信任第一次連線）。
			expect(await refusal(p.setup.verify(p.id, p.admin))).toMatchObject({ code: 'repository.read_failed', failure: 'host_key' })
			// 掃描：回傳指紋，不儲存。
			const scanned = await p.setup.scanHostKeys(p.id, p.admin)
			expect(scanned.host).toBe(`[127.0.0.1]:${ssh!.port}`)
			expect(scanned.keys.map(key => key.fingerprint)).toContain(ssh!.hostFingerprint)
			expect((await repositories.repository(p.id))?.knownHosts).toBeNull()
			// 確認的指紋不是伺服器現在提供的：拒絕，不儲存。
			expect(await refusal(p.setup.confirmHostKeys(p.id, { fingerprints: ['SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'] }, p.admin))).toMatchObject({ code: 'repository.host_key_mismatch' })
			expect((await repositories.repository(p.id))?.knownHosts).toBeNull()
			// 確認正確的指紋：只存那一把。
			const confirmed = await p.setup.confirmHostKeys(p.id, { fingerprints: [ssh!.hostFingerprint] }, p.admin)
			expect(confirmed.knownHosts?.trim().split('\n')).toHaveLength(1)
			expect(confirmed.knownHosts).toContain(`[127.0.0.1]:${ssh!.port} `)
			expect(await p.setup.verify(p.id, p.admin)).toMatchObject({ backupRefKind: 'ref', workspaceFound: true })
			expect((await p.setup.complete(p.id, p.admin)).project.phase).toBe('ready')

			const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: p.home })
			cleanups.push(() => fetcher.close())
			expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: true })
			// 主機金鑰改變（這裡用不相干的金鑰模擬）：停止連線，專案進入認證失效（D202）。
			await database.db.updateTable('project_repositories').set({ known_hosts: ssh!.wrongKnownHosts }).where('project_id', '=', p.id).execute()
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
			try {
				expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'credentials_failed' })
				expect(fetcher.status(p.id)).toMatchObject({ failure: 'host_key' })
			}
			finally {
				warn.mockRestore()
			}
			expect((await projects.projectState(p.id))?.credentialsFailed).toBe(true)
			// 重新確認主機金鑰並驗證通過：解除認證失效。
			await p.setup.confirmHostKeys(p.id, { fingerprints: [ssh!.hostFingerprint] }, p.admin)
			expect((await p.setup.verify(p.id, p.admin)).credentialsRecovered).toBe(true)
			// 金鑰從平台上拿掉之後，fetch 認證失敗 → 認證失效。
			await ssh!.authorize('')
			const quiet = vi.spyOn(console, 'warn').mockImplementation(() => {})
			try {
				expect(await fetcher.fetchNow(p.id)).toEqual({ fetched: false, reason: 'credentials_failed' })
			}
			finally {
				quiet.mockRestore()
			}
			expect((await projects.projectState(p.id))?.credentialsFailed).toBe(true)
		})

		it.skipIf(ssh === undefined)('accepts pasted known_hosts lines instead of a scan, and refuses to connect with a known_hosts that does not match the host (D201)', async () => {
			const origin = await remote({ prepare: WORKSPACE })
			const p = await project()
			// 貼上不相干的 known_hosts：主機金鑰對不上，不連線。
			await p.setup.configure(p.id, { remoteUrl: ssh!.urlFor(origin.path), knownHosts: ssh!.wrongKnownHosts }, p.admin)
			const { credential } = await p.setup.setCredential(p.id, { kind: 'ssh_generate' }, p.admin)
			await ssh!.authorize(credential.publicKey!)
			expect(await refusal(p.setup.verify(p.id, p.admin))).toMatchObject({ code: 'repository.read_failed', failure: 'host_key' })
			// 貼上平台公布的 known_hosts（這裡是測試伺服器的主機金鑰）：不必掃描就能驗證。
			await p.setup.configure(p.id, { knownHosts: `# published by the Git host\n${ssh!.knownHosts}` }, p.admin)
			expect((await repositories.repository(p.id))?.knownHosts).toBe(`${ssh!.knownHosts.trim()}\n`)
			expect(await p.setup.verify(p.id, p.admin)).toMatchObject({ backupRefKind: 'ref', workspaceFound: true })
			await ssh!.authorize('')
		})
	})
})
