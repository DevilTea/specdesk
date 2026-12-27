// 變更集服務的測試共用的 setup 和 helper：tests/platform-projects-change-sets-*.test.ts 各自呼叫 `useChangeSetsSuite`，
// 每個測試檔有自己的資料庫、暫時目錄和清理清單，不共用可變的狀態。
//
// 驗收依據（P0-11，docs/plan/phase-0.md）：「衝突時雙方版本都在 Git ref 裡；還原的變更集是草稿、沒有核准」。其他行為照
// RFC 推導：
// - 23 §3 第 1 點、D132、D145：開啟 → 已 merge／已放棄，加上草稿旗標；有任何分類撰寫權限才能開，開的時候要給標題
//   （D128）；建立者或有 `changeset.merge` 的人才能放棄，放棄後刪除遠端備份、記進操作紀錄。
// - 23 §3 第 2–4 點：每個變更集在服務的 clone 裡有自己的 worktree；變更集只包含 Workspace 資料夾的變更。
// - 23 §3 第 8 點、D182：寫入序號在內容寫入和解衝突時加一，沒有衝突的同步不加。改目標讓核准全部作廢、權限和開變更集相同。
// - 23 §3 第 7 點、D87、D184：寫入後延遲推遠端備份，trailer 帶 ID、目標、建立者、標題、寫入者和 base；還原的一律是草稿、
//   沒有核准；ref 的種類照 G0 定下的 `backupRefKind`。
// - 23 §4、D133、D176：同步把變更集相對原本 base 的差異 replay 到新的 base；雙方改到同一個資源就是衝突，衝突的資源以目標
//   分支的版本為基礎重新撰寫；同步前的 head 保留成 Git ref；其他資源照常可寫。
// - 23 §6：資料目錄遺失時重新 clone，再從遠端備份還原還沒 merge 的變更集。
// - 23 §7、D119、D202：push 因為認證失敗時專案進入認證失效（和 fetch 一樣的條件寫入）。
// - 29 §8、D181、D197：未初始化只開放初始化變更集需要的工具；封存和認證失效時暫停寫入。
// SQLite 和 PostgreSQL 跑同一份。

import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, vi } from 'vitest'

import type { WorkspaceManifest } from '../../src/domain/workspace/schema'
import { assetDigest } from '../../src/domain/assets'
import { resourceJsonBytes, type FileNativePersistence } from '../../src/persistence/file-native'
import { listAudit } from '../../src/platform/accounts/audit'
import { AccountService } from '../../src/platform/accounts/service'
import { ChangeSetError, ChangeSetStore } from '../../src/platform/change-sets/store'
import type { PlatformDatabase, DatabaseKind } from '../../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../../src/platform/database/migrations'
import { migrateToLatest } from '../../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../../src/platform/projects/service'
import { ProjectStateError } from '../../src/platform/projects/state'
import { TokenService } from '../../src/platform/projects/tokens'
import { ProjectRepositoryStore } from '../../src/platform/repositories/store'
import { SecretKeyring } from '../../src/platform/secret-key'
import { createChangeSetService, type ChangeSetService, type ChangeSetServiceOptions } from '../../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../../src/server/projects/database-lookup'
import { createProjectFetcher } from '../../src/server/projects/fetcher'
import { createProjectGitLock } from '../../src/server/projects/git-lock'
import { projectDataLayout } from '../../src/server/projects/layout'
import { createProjectRuntimeRegistry } from '../../src/server/projects/registry'
import { createProjectWriteGate } from '../../src/server/projects/write-gate'
import { createTestDatabase, type TestDatabaseTarget } from './database'
import { createBareRepository, createG0Project, type BareRepository } from './g0'
import { git, makeDirectoryOutsideGit } from './git'
import { renameTestNote, TEST_NOTE_PATH, TEST_NOTES, testNoteTitle, writeTestNote } from './test-resource'
import { settingsMarked, writeCurrentWorkspace } from './workspace-layout'

// `settingsMarked` 的記號是這份測試辨認 manifest 版本的方式（見 `setMarker`）；設定一直是合法的。
export const WORKSPACE = async (workTree: string) => {
	await writeCurrentWorkspace(join(workTree, '.specdesk'), settingsMarked('en-US'))
	await writeTestNote(join(workTree, '.specdesk'))
}
/** 測試用 note 在 repo 裡的路徑（相對於 repo 根目錄的片段）。 */
export const NOTE = ['.specdesk', ...TEST_NOTE_PATH.split('/')] as const
export const CLI: ProjectActor = { kind: 'cli', label: 'test' }

export async function eventually(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (await check()) return
		await new Promise(resolve => setTimeout(resolve, 25))
	}
	throw new Error(`timed out waiting for ${what}`)
}

/** 把 manifest 的記號（`settingsMarked`）改成 `marker`：合法的 Workspace 設定變更。 */
export async function setMarker(engine: FileNativePersistence, marker: string): Promise<void> {
	const current = (await engine.workspace.read('workspace'))!
	const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, ...settingsMarked(marker) } as WorkspaceManifest })
	if (!result.ok) throw new Error('revision conflict')
}

/** 另一個資源（測試用 note，也算 `config`）：改它的標題，不碰 workspace.json。 */
export async function renameNote(engine: FileNativePersistence, title: string): Promise<void> {
	await renameTestNote(engine, title)
}

/** 某個 commit 上 note 的標題。 */
export function noteTitleAt(cwd: string, rev: string): unknown {
	return testNoteTitle(git(cwd, 'show', `${rev}:${NOTE.join('/')}`))
}

/** 在遠端的工作目錄改檔案、commit、push 到 `branch`（目標分支前進，例如程式碼 PR 或另一個變更集 merge 進來）。 */
export function pushToRemote(remote: BareRepository, mutate: (workTree: string) => void, branch = 'main', message = 'upstream change'): string {
	git(remote.workTree, 'checkout', '-q', branch)
	mutate(remote.workTree)
	git(remote.workTree, 'add', '-A')
	git(remote.workTree, 'commit', '-q', '-m', message)
	git(remote.workTree, 'push', '-q', 'origin', branch)
	return git(remote.workTree, 'rev-parse', 'HEAD').trim()
}

/** Asset（P1-07）：遠端一開始就有、或在 worktree 裡直接改的一個 Asset。 */
export const ASSET_ID = '01936b3e-7d2a-7c4e-8f00-0000000000c1'
export const ASSET_PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3])
export const ASSET_PNG2 = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 7, 7])
export const ASSET_FILES = [`assets/${ASSET_ID}/asset.json`, `assets/${ASSET_ID}/content`]

/** 在 Workspace 根目錄放一個 Asset（引擎寫出的格式）。 */
export function writeAssetFiles(workspaceRoot: string, name: string, content: Buffer = ASSET_PNG): void {
	const directory = join(workspaceRoot, 'assets', ASSET_ID)
	execFileSync('mkdir', ['-p', directory])
	writeFileSync(join(directory, 'content'), content)
	writeFileSync(join(directory, 'asset.json'), resourceJsonBytes({ id: ASSET_ID, name, mediaType: 'image/png', size: content.length, digest: assetDigest(content) }))
}

export function editJson(path: string, edit: (value: Record<string, unknown>) => void): void {
	const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
	edit(value)
	writeFileSync(path, `${JSON.stringify(value, null, '\t')}\n`)
}

export function remoteRefs(remote: BareRepository): Record<string, string> {
	const out = git(remote.path, 'for-each-ref', '--format=%(refname) %(objectname)')
	return Object.fromEntries(out.split('\n').filter(line => line !== '').map(line => line.split(' ') as [string, string]))
}

/**
 * 在目前的 describe 裡登記 beforeAll／afterEach／afterAll：建立資料庫、跑 migration、建立服務和暫時目錄，每個測試之後
 * 依相反順序執行 `cleanups`。回傳的 helper 都綁在這組狀態上。
 */
export function useChangeSetsSuite(kind: DatabaseKind) {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let tokens: TokenService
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
		tokens = new TokenService({ db: database.db, projects, policy: () => ({ tokenMaxLifetimeDays: 365, personalTokenElevatedPermissions: 'allow' }) })
		base = await makeDirectoryOutsideGit('specdesk-change-sets-')
	})

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
	})

	afterAll(async () => {
		await target.dispose()
		await rm(base, { recursive: true, force: true })
	})

	async function account(name = `u-${randomBytes(4).toString('hex')}`): Promise<Extract<ProjectActor, { kind: 'account' }>> {
		const created = await accounts.createAccount({ username: name, displayName: `Person ${name}` }, { kind: 'system' })
		return { kind: 'account', accountId: created.account.id }
	}

	async function refusal(promise: Promise<unknown>): Promise<ChangeSetError | ProjectError | ProjectStateError> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof ChangeSetError || error instanceof ProjectError || error instanceof ProjectStateError) return error
			throw error
		}
		throw new Error('expected a refusal')
	}

	type Harness = Awaited<ReturnType<typeof harness>>

	/** 一個走完 G0 的專案，加上和伺服器 runtime 一樣接起來的變更集服務、runtime 登記表和定期 fetch。 */
	async function harness(options: Readonly<{ remote?: BareRepository; prepare?: (workTree: string) => Promise<unknown>; service?: Partial<ChangeSetServiceOptions>; home?: string; projectId?: string; admin?: Extract<ProjectActor, { kind: 'account' }>; git?: { allowInsecureHttp?: boolean } }> = {}) {
		const home = options.home ?? join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		let admin: Extract<ProjectActor, { kind: 'account' }>
		let g0: Readonly<{ projectId: string; slug: string; clone: string; remote: BareRepository }>
		if (options.projectId) {
			admin = options.admin ?? { kind: 'account', accountId: '' }
			g0 = { projectId: options.projectId, slug: options.projectId, clone: projectDataLayout(home, options.projectId).clone, remote: options.remote! }
		}
		else {
			admin = await account()
			const remote = options.remote ?? await createBareRepository({ prepare: options.prepare ?? WORKSPACE })
			if (!options.remote) cleanups.push(remote.dispose)
			g0 = await createG0Project({ projects, repositories }, { dataDirectory: home, adminAccountId: admin.accountId, remote })
		}
		const writeGate = createProjectWriteGate()
		const gitLock = createProjectGitLock()
		const holder: { service?: ChangeSetService } = {}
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
			gitLock,
			...(options.git ? { git: options.git } : {}),
			afterFetched: id => holder.service!.afterFetch(id),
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
			backupSigner: () => keyring.changeSetBackups,
			backupRetryMs: 50,
			fetchNow: id => fetcher.fetchFirst(id),
			...(options.git ? { git: options.git } : {}),
			...options.service,
		})
		holder.service = service
		const close = async () => {
			await fetcher.close()
			await holder.service!.close()
			await registry.close()
		}
		cleanups.push(close)
		return { ...g0, home, admin, service, registry, fetcher, writeGate, gitLock, close, layout: projectDataLayout(home, g0.projectId) }
	}

	/** 專案裡加一位成員，給他範本建立的職責（22 §1.1）。 */
	async function member(projectId: string, templates: readonly string[]): Promise<Extract<ProjectActor, { kind: 'account' }>> {
		const actor = await account()
		const roles = await projects.listRoles(projectId, CLI)
		await projects.addMember(projectId, { accountId: actor.accountId, roleIds: roles.filter(role => role.template !== null && templates.includes(role.template)).map(role => role.id) }, CLI)
		return actor
	}

	async function writeMarker(h: Harness, id: string, locale: string, actor: ProjectActor = h.admin) {
		return h.service.write(h.projectId, id, actor, { categories: ['config'], run: engine => setMarker(engine, locale) })
	}

	function manifestAt(cwd: string, rev: string): Record<string, unknown> {
		return JSON.parse(git(cwd, 'show', `${rev}:.specdesk/workspace.json`)) as Record<string, unknown>
	}

	/** 同一個資料目錄和資料庫再開一次服務（模擬伺服器重新啟動）。 */
	function reopen(h: Harness, service: Partial<ChangeSetServiceOptions> = {}) {
		return harness({ home: h.home, projectId: h.projectId, remote: h.remote, admin: h.admin, service })
	}

	/**
	 * 等最新的備份推上遠端，而且服務已經把它記進資料庫（推完才記，`setBackup`）。只看遠端時，測試接著改資料庫可能被晚到的
	 * 紀錄蓋掉（CI 上比較慢時發生過）。
	 */
	async function backedUp(h: Harness, id: string): Promise<string> {
		const ref = `refs/specdesk/change-sets/${id}`
		const head = git(h.clone, 'rev-parse', ref).trim()
		await eventually(() => remoteRefs(h.remote)[ref] !== undefined && git(h.remote.path, 'rev-parse', `${remoteRefs(h.remote)[ref]}^1`).trim() === head, 'the latest backup')
		const pushed = remoteRefs(h.remote)[ref]!
		await eventually(async () => (await store.get(h.projectId, id))?.backupCommit === pushed, 'the latest backup to be recorded')
		return pushed
	}

	function quietly<T>(work: () => Promise<T>): Promise<T> {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		return work().finally(() => warn.mockRestore())
	}

	/** 在遠端放一個自己做的「備份」：從 `base` 開始改 `mutate`，帶上 `trailers`，推到這個 ID 的備份 ref（有 push 權限的人都做得到）。 */
	function pushCraftedBackup(remote: BareRepository, id: string, base: string, mutate: (workTree: string) => void, trailers: readonly string[]): string {
		const work = remote.workTree
		git(work, 'checkout', '-q', '--detach', base)
		mutate(work)
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', ['crafted', '', 'Specdesk-Format: 1', 'Specdesk-Kind: change-set-backup', `Specdesk-Change-Set: ${id}`, 'Specdesk-Target: main', `Specdesk-Base: ${base}`, ...trailers, ''].join('\n'))
		git(work, 'push', '-q', '-f', 'origin', `HEAD:refs/specdesk/change-sets/${id}`)
		const commit = git(work, 'rev-parse', 'HEAD').trim()
		git(work, 'checkout', '-q', 'main')
		return commit
	}

	function remoteCommitTree(h: Harness, message: string, parent?: string): string {
		return git(h.remote.path, 'commit-tree', `${git(h.remote.path, 'rev-parse', 'main').trim()}^{tree}`, ...(parent ? ['-p', parent] : []), '-m', message).trim()
	}

	function isAncestorIn(cwd: string, commit: string, descendant: string): boolean {
		try {
			git(cwd, 'merge-base', '--is-ancestor', commit, descendant)
			return true
		}
		catch { return false }
	}

	async function auditOf(projectId: string, action: string) {
		return (await listAudit(database.db, { scope: 'project', projectId })).filter(item => item.action === action)
	}

	/** beforeAll 之後才有值的共用狀態：各測試檔在自己的 beforeAll 取出。 */
	const state = () => ({ target, database, accounts, projects, repositories, store, tokens, base, keyring })

	return { state, cleanups, account, refusal, harness, member, writeMarker, manifestAt, reopen, backedUp, quietly, pushCraftedBackup, remoteCommitTree, isAncestorIn, auditOf }
}

/** `harness()` 回傳的專案和接好的服務。 */
export type Harness = Awaited<ReturnType<ReturnType<typeof useChangeSetsSuite>['harness']>>
