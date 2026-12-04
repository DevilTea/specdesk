import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { assetDigest } from '../src/domain/assets'
import { resourceJsonBytes, type FileNativePersistence } from '../src/persistence/file-native'
import { resolveStorageStatePlacement } from '../src/persistence/state-directory'
import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import { ChangeSetError, ChangeSetStore } from '../src/platform/change-sets/store'
import { signBackupMessage } from '../src/platform/change-sets/signature'
import { parseBackupMessage } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { ProjectError, ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectStateError } from '../src/platform/projects/state'
import { TokenService } from '../src/platform/projects/tokens'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { SecretKeyring, type BackupSigner } from '../src/platform/secret-key'
import { createChangeSetService, LIST_BACKUPS_MAX, type ChangeSetService, type ChangeSetServiceOptions } from '../src/server/projects/change-sets'
import { createDatabaseProjectLookup } from '../src/server/projects/database-lookup'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { createProjectRuntimeRegistry } from '../src/server/projects/registry'
import { createProjectSetup } from '../src/server/projects/setup'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { deleteProjectChangeSetRows } from '../src/platform/change-sets/store'
import { deleteProjectRepositoryRows } from '../src/platform/repositories/store'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, createG0Project, type BareRepository } from './support/g0'
import { FOREIGN_OWNER_MARKER, git, installForeignOwnerGit, makeDirectoryOutsideGit } from './support/git'
import { startGitHttpServer } from './support/git-http-server'
import { deferred } from './support/storage-project'
import { renameTestNote, TEST_NOTE_PATH, TEST_NOTES, testNoteTitle, writeTestNote } from './support/test-resource'
import { currentManifest, partitionNamed, partitionNameOf, writeCurrentWorkspace } from './support/workspace-layout'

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

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

// 預設 Partition 的名稱是這份測試辨認 manifest 版本的記號（見 `setMarker`）；設定一直是合法的。
const WORKSPACE = async (workTree: string) => {
	await writeCurrentWorkspace(join(workTree, '.specdesk'), partitionNamed('en-US'))
	await writeTestNote(join(workTree, '.specdesk'))
}
/** 測試用 note 在 repo 裡的路徑（相對於 repo 根目錄的片段）。 */
const NOTE = ['.specdesk', ...TEST_NOTE_PATH.split('/')] as const
const CLI: ProjectActor = { kind: 'cli', label: 'test' }

async function eventually(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (await check()) return
		await new Promise(resolve => setTimeout(resolve, 25))
	}
	throw new Error(`timed out waiting for ${what}`)
}

/** 把 manifest 的記號（預設 Partition 的名稱）改成 `marker`：合法的 Workspace 設定變更。 */
async function setMarker(engine: FileNativePersistence, marker: string): Promise<void> {
	const current = (await engine.workspace.read('workspace'))!
	const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...current.resource, ...partitionNamed(marker) } as WorkspaceManifest })
	if (!result.ok) throw new Error('revision conflict')
}

/** 另一個資源（測試用 note，也算 `config`）：改它的標題，不碰 workspace.json。 */
async function renameNote(engine: FileNativePersistence, title: string): Promise<void> {
	await renameTestNote(engine, title)
}

/** 某個 commit 上 note 的標題。 */
function noteTitleAt(cwd: string, rev: string): unknown {
	return testNoteTitle(git(cwd, 'show', `${rev}:${NOTE.join('/')}`))
}

/** 在遠端的工作目錄改檔案、commit、push 到 `branch`（目標分支前進，例如程式碼 PR 或另一個變更集 merge 進來）。 */
function pushToRemote(remote: BareRepository, mutate: (workTree: string) => void, branch = 'main', message = 'upstream change'): string {
	git(remote.workTree, 'checkout', '-q', branch)
	mutate(remote.workTree)
	git(remote.workTree, 'add', '-A')
	git(remote.workTree, 'commit', '-q', '-m', message)
	git(remote.workTree, 'push', '-q', 'origin', branch)
	return git(remote.workTree, 'rev-parse', 'HEAD').trim()
}

/** Asset（P1-07）：遠端一開始就有、或在 worktree 裡直接改的一個 Asset。 */
const ASSET_ID = '01936b3e-7d2a-7c4e-8f00-0000000000c1'
const ASSET_PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3])
const ASSET_PNG2 = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 7, 7])
const ASSET_FILES = [`assets/${ASSET_ID}/asset.json`, `assets/${ASSET_ID}/content`]

/** 在 Workspace 根目錄放一個 Asset（引擎寫出的格式）。 */
function writeAssetFiles(workspaceRoot: string, name: string, content: Buffer = ASSET_PNG): void {
	const directory = join(workspaceRoot, 'assets', ASSET_ID)
	execFileSync('mkdir', ['-p', directory])
	writeFileSync(join(directory, 'content'), content)
	writeFileSync(join(directory, 'asset.json'), resourceJsonBytes({ id: ASSET_ID, name, mediaType: 'image/png', size: content.length, digest: assetDigest(content) }))
}

function editJson(path: string, edit: (value: Record<string, unknown>) => void): void {
	const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
	edit(value)
	writeFileSync(path, `${JSON.stringify(value, null, '\t')}\n`)
}

function remoteRefs(remote: BareRepository): Record<string, string> {
	const out = git(remote.path, 'for-each-ref', '--format=%(refname) %(objectname)')
	return Object.fromEntries(out.split('\n').filter(line => line !== '').map(line => line.split(' ') as [string, string]))
}

describe.each(TEST_DATABASE_KINDS)('change sets on %s', (kind) => {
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
			backupSigner: () => keyring.changeSetBackups,
			backupRetryMs: 50,
			fetchNow: id => fetcher.fetchNow(id),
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

	it('opens a change set as a draft with a title, its own ref and worktree on the default target (23 §3, D132, D128)', async () => {
		const h = await harness()
		expect(await refusal(h.service.open(h.projectId, { title: '  ' }, h.admin))).toMatchObject({ code: 'change_set.invalid_title' })
		expect(await refusal(h.service.open(h.projectId, { title: 'two\nlines' }, h.admin))).toMatchObject({ code: 'change_set.invalid_title' })
		const opened = await h.service.open(h.projectId, { title: '新增訂單退款流程' }, h.admin)
		const mainHead = git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()
		expect(opened).toMatchObject({ title: '新增訂單退款流程', targetBranch: 'main', state: 'open', draft: true, writeSequence: 0, targetGeneration: 0, baseCommit: mainHead, headCommit: mainHead, conflicts: [] })
		expect(opened.createdBy).toMatchObject({ accountId: h.admin.accountId, via: '' })
		// 變更集的 ref 和服務管理的 worktree（23 §3 第 2 點）。
		expect(git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()).toBe(mainHead)
		const worktree = join(h.layout.worktrees, opened.id)
		expect(existsSync(join(worktree, '.specdesk', 'workspace.json'))).toBe(true)
		expect(git(worktree, 'rev-parse', 'HEAD').trim()).toBe(mainHead)
		// 開變更集不動目標分支，也不在 refs/heads 底下建分支。
		expect(git(h.clone, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/main\n')
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId })).map(event => event.action)).toContain('change_set.opened')
		expect(await refusal(h.service.open(h.projectId, { title: 'x', targetBranch: 'nope' }, h.admin))).toMatchObject({ code: 'change_set.target_missing' })
		expect(await refusal(h.service.open(h.projectId, { title: 'x', targetBranch: '../bad' }, h.admin))).toMatchObject({ code: 'change_set.invalid_target' })
	})

	it('lets only people (and tokens) with a write permission open change sets; non-members cannot see the project (22 §1.1, 23 §3)', async () => {
		const h = await harness()
		const pm = await member(h.projectId, ['pm'])
		const release = await member(h.projectId, ['release'])
		const outsider = await account()
		expect((await h.service.open(h.projectId, { title: 'PM 的變更' }, pm)).draft).toBe(true)
		expect(await refusal(h.service.open(h.projectId, { title: 'no write' }, release))).toMatchObject({ code: 'auth.scope_denied' })
		expect(await refusal(h.service.open(h.projectId, { title: 'outsider' }, outsider))).toMatchObject({ code: 'project.not_found' })
		expect(await refusal(h.service.list(h.projectId, outsider))).toMatchObject({ code: 'project.not_found' })
		// 所有成員都能讀（D122）。
		expect((await h.service.list(h.projectId, release)).map(item => item.title)).toEqual(['PM 的變更'])
	})

	it('commits each write to the change set only, raises the write sequence and records the writer per category (D182, D178)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '改語系' }, h.admin)
		const mainBefore = git(h.remote.path, 'rev-parse', 'main').trim()
		const first = await writeMarker(h, opened.id, 'zh-TW')
		expect(first).toMatchObject({ written: true, changeSet: { writeSequence: 1, draft: true } })
		const head = git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()
		expect(first.changeSet.headCommit).toBe(head)
		expect(manifestAt(h.clone, head)).toMatchObject(partitionNamed('zh-TW'))
		// 目標分支和遠端的 main 都沒動。
		expect(git(h.remote.path, 'rev-parse', 'main').trim()).toBe(mainBefore)
		expect(manifestAt(h.clone, 'refs/remotes/origin/main')).toMatchObject(partitionNamed('en-US'))
		// 只有 Workspace 資料夾的變更（23 §3 第 4 點）。
		expect(git(h.clone, 'diff', '--name-only', opened.baseCommit, head)).toBe('.specdesk/workspace.json\n')
		const detail = await h.service.get(h.projectId, opened.id, h.admin)
		expect(detail.authors).toEqual([{ accountId: h.admin.accountId, displayName: expect.any(String), via: '', categories: ['config'] }])
		expect(detail.changedPaths).toEqual(['workspace.json'])
		// CAS 失敗的寫入不產生 commit、不加寫入序號、不記作者。
		const pm = await member(h.projectId, ['project-settings'])
		const stale = await h.service.write(h.projectId, opened.id, pm, { categories: ['config'], run: async engine => engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: 'stale' as never, resource: (await engine.workspace.read('workspace'))!.resource }) })
		expect(stale).toMatchObject({ written: false, result: { ok: false }, changeSet: { writeSequence: 1 } })
		expect((await h.service.get(h.projectId, opened.id, h.admin)).authors.map(author => author.accountId)).toEqual([h.admin.accountId])
		// 丟出錯誤的寫入也一樣。
		await expect(h.service.write(h.projectId, opened.id, pm, { categories: ['config'], run: async () => { throw new Error('boom') } })).rejects.toThrow('boom')
		expect((await h.service.get(h.projectId, opened.id, h.admin)).authors).toHaveLength(1)
		const second = await writeMarker(h, opened.id, 'ja-JP', pm)
		expect(second.changeSet.writeSequence).toBe(2)
		const events = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).filter(event => event.action === 'change_set.written')
		expect(events.map(event => event.details?.sequence)).toEqual([2, 1])
	})

	it('checks the write permission of every category written, again inside the write gate (22 §1.1, 22 §1.2)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'x' }, h.admin)
		const pm = await member(h.projectId, ['pm'])
		expect(await refusal(writeMarker(h, opened.id, 'zh-TW', pm))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['config.write'] })
		expect(await refusal(h.service.write(h.projectId, opened.id, h.admin, { categories: ['config', 'semantic'], run: async () => {} }))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['semantic.write'] })
		expect(await refusal(h.service.write(h.projectId, opened.id, h.admin, { categories: [], run: async () => {} }))).toMatchObject({ code: 'change_set.invalid_categories' })
		expect(await refusal(h.service.write(h.projectId, opened.id, h.admin, { categories: ['made-up'], run: async () => {} }))).toMatchObject({ code: 'change_set.invalid_categories' })
		// 權限在閘門裡用當下的權限重新判斷：寫入開始之後被拿掉職責，寫入不落地。
		const writer = await member(h.projectId, ['project-settings'])
		const hold = deferred()
		const blocker = h.writeGate.exclusive(h.projectId, () => hold.promise)
		const pending = writeMarker(h, opened.id, 'zh-TW', writer)
		await projects.setMemberRoles(h.projectId, writer.accountId, [], CLI)
		hold.resolve()
		await blocker
		expect(await refusal(pending)).toMatchObject({ code: 'auth.scope_denied' })
		expect((await h.service.get(h.projectId, opened.id, h.admin)).writeSequence).toBe(0)
	})

	it('marks ready only for its author; later writes keep it ready but raise the sequence (D132, D145, D182)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'x' }, h.admin)
		const other = await member(h.projectId, ['project-settings'])
		expect(await refusal(h.service.markReady(h.projectId, opened.id, other))).toMatchObject({ code: 'auth.scope_denied' })
		const ready = await h.service.markReady(h.projectId, opened.id, h.admin)
		expect(ready).toMatchObject({ draft: false, writeSequence: 0 })
		expect(ready.readyAt).not.toBeNull()
		expect(await refusal(h.service.markReady(h.projectId, opened.id, h.admin))).toMatchObject({ code: 'change_set.already_ready' })
		// 另一個人寫入之後也算作者，可以標（但已經不是草稿）。之後的寫入不回到草稿，寫入序號加一。
		const written = await writeMarker(h, opened.id, 'zh-TW', other)
		expect(written.changeSet).toMatchObject({ draft: false, writeSequence: 1 })
		// 寫過的人也能標可以審查（D132「作者」）。
		const second = await h.service.open(h.projectId, { title: 'y' }, h.admin)
		await writeMarker(h, second.id, 'fr-FR', other)
		expect((await h.service.markReady(h.projectId, second.id, other)).draft).toBe(false)
	})

	it('changes the title before merge: the creator, a writer or someone with changeset.merge (D128)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '舊標題' }, h.admin)
		const pm = await member(h.projectId, ['pm'])
		const release = await member(h.projectId, ['release'])
		expect(await refusal(h.service.rename(h.projectId, opened.id, '別人改', pm))).toMatchObject({ code: 'auth.scope_denied' })
		expect((await h.service.rename(h.projectId, opened.id, 'Release 改', release)).title).toBe('Release 改')
		expect((await h.service.rename(h.projectId, opened.id, '新標題', h.admin)).title).toBe('新標題')
		expect(await refusal(h.service.rename(h.projectId, opened.id, '', h.admin))).toMatchObject({ code: 'change_set.invalid_title' })
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId })).filter(event => event.action === 'change_set.title_changed').map(event => event.details?.title)).toEqual(['新標題', 'Release 改'])
	})

	it('pushes a delayed remote backup with the trailers a restore needs, to the ref kind G0 chose (D87, D184, 22 §4.1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '備份測試' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const ref = `refs/specdesk/change-sets/${opened.id}`
		const head = git(h.clone, 'rev-parse', ref).trim()
		// 開的時候推過一次（空的變更集也有標題和建立者），寫入之後再推一次。
		await eventually(() => remoteRefs(h.remote)[ref] !== undefined && git(h.remote.path, 'rev-parse', `${remoteRefs(h.remote)[ref]}^`).trim() === head, 'the backup of the write')
		const backup = remoteRefs(h.remote)[ref]!
		const message = git(h.remote.path, 'show', '-s', '--format=%B', backup)
		const metadata = parseBackupMessage(message)
		expect(message).toMatch(/^Specdesk-Format: 1$/mu)
		expect(message).toMatch(/^Specdesk-Kind: change-set-backup$/mu)
		expect(metadata).toMatchObject({ changeSetId: opened.id, targetBranch: 'main', baseCommit: opened.baseCommit, title: '備份測試', createdBy: { accountId: h.admin.accountId, via: '' }, authors: [{ accountId: h.admin.accountId, via: '' }] })
		// 備份 commit 的樹就是變更集的內容，parent 是 head。
		expect(git(h.remote.path, 'rev-parse', `${backup}^{tree}`).trim()).toBe(git(h.clone, 'rev-parse', `${head}^{tree}`).trim())
		expect(git(h.remote.path, 'rev-parse', `${backup}^`).trim()).toBe(head)
		// 沒有改變就不再推；改標題（trailer 改變）就再推一次。
		const pushes = backup
		await h.service.rename(h.projectId, opened.id, '改過的標題', h.admin)
		await eventually(() => remoteRefs(h.remote)[ref] !== pushes, 'the new backup')
		expect(parseBackupMessage(git(h.remote.path, 'show', '-s', '--format=%B', remoteRefs(h.remote)[ref]!))?.title).toBe('改過的標題')
	})

	it('backs up to a specdesk/<id> branch when G0 chose branches, and not at all when backups are off (D87, D117)', async () => {
		const h = await harness()
		await database.db.updateTable('project_repositories').set({ backup_ref_kind: 'branch' }).where('project_id', '=', h.projectId).execute()
		const opened = await h.service.open(h.projectId, { title: 'branch backup' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await eventually(() => remoteRefs(h.remote)[`refs/heads/specdesk/${opened.id}`] !== undefined, 'the backup branch')
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBeUndefined()

		const setup = createProjectSetup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: h.home, writeGate: h.writeGate, allowLocalRemotes: true })
		const admin = await member(h.projectId, ['project-admin'])
		expect((await setup.configure(h.projectId, { changeSetBackups: false }, admin)).changeSetBackups).toBe(false)
		const quiet = await h.service.open(h.projectId, { title: 'no backup' }, h.admin)
		await writeMarker(h, quiet.id, 'ja-JP')
		await new Promise(resolve => setTimeout(resolve, 300))
		expect(Object.keys(remoteRefs(h.remote)).filter(ref => ref.includes(quiet.id))).toEqual([])
	})

	it('abandons: the creator or changeset.merge only; removes the worktree, refs and remote backup and logs it (23 §3, D132, D87)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '要放棄的' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await eventually(() => remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`] !== undefined, 'the backup')
		const writer = await member(h.projectId, ['ux'])
		expect(await refusal(h.service.abandon(h.projectId, opened.id, writer))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		const release = await member(h.projectId, ['release'])
		const abandoned = await h.service.abandon(h.projectId, opened.id, release)
		expect(abandoned).toMatchObject({ state: 'abandoned' })
		expect(existsSync(join(h.layout.worktrees, opened.id))).toBe(false)
		expect(git(h.clone, 'for-each-ref', '--format=%(refname)', 'refs/specdesk')).not.toContain(opened.id)
		expect(Object.keys(remoteRefs(h.remote)).filter(ref => ref.includes(opened.id))).toEqual([])
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.abandoned')
		expect(event).toMatchObject({ actor: { accountId: release.accountId }, target: { kind: 'change_set', id: opened.id } })
		expect(await refusal(writeMarker(h, opened.id, 'ja-JP'))).toMatchObject({ code: 'change_set.closed' })
		expect(await refusal(h.service.abandon(h.projectId, opened.id, h.admin))).toMatchObject({ code: 'change_set.closed' })
		// 建立者自己也能放棄。
		const mine = await h.service.open(h.projectId, { title: 'mine' }, writer)
		expect((await h.service.abandon(h.projectId, mine.id, writer)).state).toBe('abandoned')
		expect((await h.service.list(h.projectId, h.admin, { states: ['abandoned'] })).map(item => item.id).sort()).toEqual([opened.id, mine.id].sort())
	})

	it('syncs onto an advanced target without conflicts: replays the change set, keeps the write sequence (D133, D176, D182)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'sync' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const upstream = pushToRemote(h.remote, workTree => editJson(join(workTree, ...NOTE), (value) => {
			value.title = 'Upstream'
		}))
		expect(await h.fetcher.fetchNow(h.projectId)).toEqual({ fetched: true })
		const synced = await h.service.get(h.projectId, opened.id, h.admin)
		expect(synced).toMatchObject({ baseCommit: upstream, writeSequence: 1, conflicts: [] })
		const head = synced.headCommit
		// replay：新的 head 只有一個 parent，就是新的 base（沒有把目標分支 merge 進來）。
		expect(git(h.clone, 'rev-list', '--parents', '-n', '1', head).trim().split(' ')).toEqual([head, upstream])
		expect(manifestAt(h.clone, head)).toMatchObject(partitionNamed('zh-TW'))
		expect(noteTitleAt(h.clone, head)).toBe('Upstream')
		expect(git(join(h.layout.worktrees, opened.id), 'rev-parse', 'HEAD').trim()).toBe(head)
		expect(git(h.clone, 'rev-parse', `refs/specdesk/bases/${opened.id}`).trim()).toBe(upstream)
		expect(synced.changedPaths).toEqual(['workspace.json'])
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.synced')
		expect(event?.details).toMatchObject({ baseCommit: upstream, conflicts: [] })
		// 引擎看得到同步後的內容，照常可以寫。
		const after = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => renameNote(engine, 'Mine') })
		expect(after.changeSet.writeSequence).toBe(2)
	})

	it('on conflict keeps both sides in Git refs, blocks only the conflicted resource, and a rewrite on the target version resolves it (acceptance; D133, D176)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'conflict' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const before = await h.service.get(h.projectId, opened.id, h.admin)
		const upstream = pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => {
			Object.assign(value, partitionNamed('de-DE'))
		}))
		await h.fetcher.fetchNow(h.projectId)
		const synced = await h.service.get(h.projectId, opened.id, h.admin)
		expect(synced.conflicts).toEqual([{ path: 'workspace.json', kind: 'workspace', key: 'workspace' }])
		// 有衝突的同步不加寫入序號（解衝突才加，D182）。
		expect(synced.writeSequence).toBe(before.writeSequence)
		// 雙方的版本都在 Git ref 裡：同步前的 head 保留在 conflicts/<id>/1/ours，對方的版本是新的 base。
		const ours = git(h.clone, 'rev-parse', `refs/specdesk/conflicts/${opened.id}/1/ours`).trim()
		expect(ours).toBe(before.headCommit)
		expect(manifestAt(h.clone, ours)).toMatchObject(partitionNamed('zh-TW'))
		expect(git(h.clone, 'rev-parse', `refs/specdesk/bases/${opened.id}`).trim()).toBe(upstream)
		expect(manifestAt(h.clone, `refs/specdesk/bases/${opened.id}`)).toMatchObject(partitionNamed('de-DE'))
		// 檔案裡沒有衝突標記，worktree 是目標分支的版本（重新撰寫要以它為基礎）。
		const worktreeManifest = await readFile(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), 'utf8')
		expect(worktreeManifest).not.toContain('<<<<<<<')
		expect(JSON.parse(worktreeManifest)).toMatchObject(partitionNamed('de-DE'))
		const versions = await h.service.conflicts(h.projectId, opened.id, h.admin)
		expect(versions).toHaveLength(1)
		expect(JSON.parse(versions[0]!.ours.content!)).toMatchObject(partitionNamed('zh-TW'))
		expect(JSON.parse(versions[0]!.theirs.content!)).toMatchObject(partitionNamed('de-DE'))
		expect(versions[0]!.ours.ref).toBe(`refs/specdesk/conflicts/${opened.id}/1/ours`)
		// 其他資源照常可以寫，衝突還在。
		const other = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => renameNote(engine, 'Still writable') })
		expect(other.changeSet).toMatchObject({ writeSequence: before.writeSequence + 1, conflicts: [{ path: 'workspace.json' }] })
		// 以目標分支的版本為基礎重新撰寫（expectedRevision 是它的 revision）就解決，算一次寫入。
		const resolved = await writeMarker(h, opened.id, 'zh-Hant-TW')
		expect(resolved.changeSet).toMatchObject({ writeSequence: before.writeSequence + 2, conflicts: [] })
		expect(manifestAt(h.clone, resolved.changeSet.headCommit)).toMatchObject(partitionNamed('zh-Hant-TW'))
		// 解決之後 ours 的 ref 照樣留著（Git 物件）。
		expect(git(h.clone, 'rev-parse', `refs/specdesk/conflicts/${opened.id}/1/ours`).trim()).toBe(ours)
		const written = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.written')
		expect(written?.details).toMatchObject({ resolvedConflicts: ['workspace.json'] })
	})

	it('does not treat the same resource changed to identical contents on both sides as a conflict; different contents still are (D221, D176)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'same change' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const theirs = git(h.clone, 'show', `refs/specdesk/change-sets/${opened.id}:.specdesk/workspace.json`)
		const target = pushToRemote(h.remote, workTree => writeFileSync(join(workTree, '.specdesk', 'workspace.json'), theirs))
		await h.fetcher.fetchNow(h.projectId)
		const synced = await h.service.get(h.projectId, opened.id, h.admin)
		// 雙方改成相同的內容：不是衝突，同步之後變更集相對新的 base 沒有差異（D221）。
		expect(synced).toMatchObject({ conflicts: [], baseCommit: target, changedPaths: [] })
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/conflicts/${opened.id}/`).trim()).toBe('')
		// 內容不同時照樣是衝突（D176）。
		await writeMarker(h, opened.id, 'ja-JP')
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, '.specdesk', 'workspace.json'), theirs.replace('zh-TW', 'ko-KR')))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts.map(item => item.path)).toEqual(['workspace.json'])
	})

	it('retargets: the same permission as opening, approvals invalidated by target_generation, replayed onto the new target (23 §3.6, D83, D182)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'retarget' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		git(h.remote.workTree, 'checkout', '-q', '-b', 'release/2.1')
		const release = pushToRemote(h.remote, workTree => editJson(join(workTree, ...NOTE), (value) => {
			value.title = 'Release only'
		}), 'release/2.1')
		git(h.remote.workTree, 'checkout', '-q', 'main')
		const before = await h.service.get(h.projectId, opened.id, h.admin)
		const releaseRole = await member(h.projectId, ['release'])
		expect(await refusal(h.service.retarget(h.projectId, opened.id, { targetBranch: 'release/2.1' }, releaseRole))).toMatchObject({ code: 'auth.scope_denied' })
		const pm = await member(h.projectId, ['pm'])
		// 權限和開變更集相同（D182）：PM 不是建立者，但有撰寫權限。改目標之前先 fetch，看得到新的分支。
		const moved = await h.service.retarget(h.projectId, opened.id, { targetBranch: 'release/2.1' }, pm)
		expect(moved).toMatchObject({ targetBranch: 'release/2.1', targetGeneration: before.targetGeneration + 1, writeSequence: before.writeSequence, baseCommit: release, conflicts: [] })
		expect(manifestAt(h.clone, moved.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		expect(git(h.clone, 'rev-list', '--parents', '-n', '1', moved.headCommit).trim().split(' ')[1]).toBe(release)
		expect(await refusal(h.service.retarget(h.projectId, opened.id, { targetBranch: 'release/2.1' }, h.admin))).toMatchObject({ code: 'change_set.same_target' })
		expect(await refusal(h.service.retarget(h.projectId, opened.id, { targetBranch: 'missing' }, h.admin))).toMatchObject({ code: 'change_set.target_missing' })
		const actions = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).map(item => item.action)
		expect(actions).toEqual(expect.arrayContaining(['change_set.retargeted', 'change_set.synced']))
		// 權限在寫入閘門裡用當下的權限再判斷一次：開始之後被拿掉職責就拒絕。
		const hold = deferred()
		const blocker = h.writeGate.exclusive(h.projectId, () => hold.promise)
		const pending = h.service.retarget(h.projectId, opened.id, { targetBranch: 'main' }, pm)
		await new Promise(resolve => setTimeout(resolve, 200))
		await projects.setMemberRoles(h.projectId, pm.accountId, [], CLI)
		hold.resolve()
		await blocker
		expect(await refusal(pending)).toMatchObject({ code: 'auth.scope_denied' })
		expect((await h.service.get(h.projectId, opened.id, h.admin)).targetBranch).toBe('release/2.1')
	})

	it('restores a remote backup in a new project as a draft with no approvals, keeping the writers by account ID (acceptance; D87, D184)', async () => {
		const h = await harness()
		const pm = await member(h.projectId, ['project-settings'])
		const opened = await h.service.open(h.projectId, { title: '要還原的' }, pm)
		await writeMarker(h, opened.id, 'zh-TW', pm)
		await writeMarker(h, opened.id, 'ja-JP', h.admin)
		await h.service.markReady(h.projectId, opened.id, pm)
		const ref = `refs/specdesk/change-sets/${opened.id}`
		const head = git(h.clone, 'rev-parse', ref).trim()
		await eventually(() => remoteRefs(h.remote)[ref] !== undefined && git(h.remote.path, 'rev-parse', `${remoteRefs(h.remote)[ref]}^`).trim() === head, 'the latest backup')
		await h.close()

		// 資料庫也遺失：這個專案的資料不見了，在同一個 repo 建立新的專案（D184 的情境）。
		await database.db.transaction().execute(async (trx) => {
			await deleteProjectChangeSetRows(trx, h.projectId)
			await deleteProjectRepositoryRows(trx, h.projectId)
		})
		const fresh = await harness({ remote: h.remote })
		// 備份裡的建立者也是新專案的成員：照樣是建立者（不是成員時由還原的人當建立者，另一個測試）。
		await projects.addMember(fresh.projectId, { accountId: pm.accountId, roleIds: [] }, CLI)
		const backups = await fresh.service.listBackups(fresh.projectId, fresh.admin)
		expect(backups).toEqual([expect.objectContaining({ id: opened.id, status: 'restorable', title: '要還原的', targetBranch: 'main', createdBy: expect.objectContaining({ accountId: pm.accountId }) })])
		const restored = await fresh.service.restoreBackup(fresh.projectId, opened.id, fresh.admin)
		// 寫入序號從備份簽進的序號（兩次寫入：2）接下去（23 §3 第 7 點〔推得：D182、D210〕）；核准一律沒有（D184）。
		expect(restored.writeSequence).toBe(3)
		expect((await store.get(fresh.projectId, opened.id))?.backupSequence).toBe(2)
		expect(restored).toMatchObject({ id: opened.id, state: 'open', draft: true, targetGeneration: 0, title: '要還原的', targetBranch: 'main', baseCommit: opened.baseCommit, createdBy: { accountId: pm.accountId } })
		expect(restored.restoredAt).not.toBeNull()
		expect(manifestAt(fresh.clone, restored.headCommit)).toMatchObject(partitionNamed('ja-JP'))
		// 寫入者照帳號 ID 記下（不知道分類，D184）；對應不到帳號時用 trailer 的顯示名稱。
		const detail = await fresh.service.get(fresh.projectId, opened.id, fresh.admin)
		expect(detail.authors.map(author => [author.accountId, author.categories]).sort()).toEqual([[h.admin.accountId, ['*']], [pm.accountId, ['*']]].sort())
		expect((await listAudit(database.db, { scope: 'project', projectId: fresh.projectId })).find(item => item.action === 'change_set.restored')).toMatchObject({ target: { id: opened.id } })
		expect(await refusal(fresh.service.restoreBackup(fresh.projectId, opened.id, fresh.admin))).toMatchObject({ code: 'change_set.exists' })
		expect((await fresh.service.listBackups(fresh.projectId, fresh.admin))[0]).toMatchObject({ status: 'open' })
		expect(await refusal(fresh.service.restoreBackup(fresh.projectId, '0193a1b2-0000-7000-8000-000000000000', fresh.admin))).toMatchObject({ code: 'change_set.backup_not_found' })
		// 還原的變更集照常可以寫。
		expect((await writeMarker(fresh, opened.id, 'ko-KR')).changeSet.writeSequence).toBe(4)
	}, 30_000)

	it('rebuilds open change sets from their remote backups after the data directory is lost, as drafts with approvals invalidated (23 §6, D184)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'data dir lost' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await h.service.markReady(h.projectId, opened.id, h.admin)
		const ref = `refs/specdesk/change-sets/${opened.id}`
		await backedUp(h, opened.id)
		expect(remoteRefs(h.remote)[ref]).toBeDefined()
		const before = await h.service.get(h.projectId, opened.id, h.admin)
		const unbacked = await h.service.open(h.projectId, { title: 'never backed up' }, h.admin)
		await database.db.updateTable('change_sets').set({ backup_digest: null }).where('id', '=', unbacked.id).execute()
		await rm(h.layout.root, { recursive: true, force: true })
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			expect(await h.fetcher.fetchNow(h.projectId)).toEqual({ fetched: true, recloned: true })
		}
		finally {
			warn.mockRestore()
		}
		const rebuilt = await h.service.get(h.projectId, opened.id, h.admin)
		expect(rebuilt).toMatchObject({ state: 'open', draft: true, writeSequence: before.writeSequence + 1, readyAt: null })
		expect(rebuilt.restoredAt).not.toBeNull()
		expect(manifestAt(h.layout.clone, rebuilt.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		expect(JSON.parse(await readFile(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(partitionNamed('zh-TW'))
		expect((await writeMarker(h, opened.id, 'ja-JP')).changeSet.writeSequence).toBe(before.writeSequence + 2)
		expect((await h.service.get(h.projectId, unbacked.id, h.admin)).draft).toBe(true)
	})

	it('marks the credentials failed when a backup push fails authentication, with the connection-stamp condition (D119, D202)', async () => {
		const own = await createBareRepository({ prepare: WORKSPACE })
		cleanups.push(own.dispose)
		const token = `ghp_${randomBytes(12).toString('hex')}`
		const server = await startGitHttpServer(own.path, { token })
		cleanups.push(() => server.close())
		const admin = await account()
		const slug = `cs-${randomBytes(4).toString('hex')}`
		const created = await projects.createProject({ name: slug, slug, assignments: [{ accountId: admin.accountId, templates: ['project-admin', 'project-settings'] }] }, CLI)
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const setup = createProjectSetup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home, writeGate: createProjectWriteGate(), git: { allowInsecureHttp: true } })
		await setup.configure(created.project.id, { remoteUrl: server.url }, admin)
		await setup.setCredential(created.project.id, { kind: 'https_token', token }, admin)
		await setup.verify(created.project.id, admin)
		await setup.complete(created.project.id, admin)
		const h = await harness({ home, projectId: created.project.id, remote: own, git: { allowInsecureHttp: true } })
		const opened = await h.service.open(h.projectId, { title: 'https' }, admin)
		await writeMarker(h, opened.id, 'zh-TW', admin)
		// 換 token 之前，等最後一次寫入的備份推上去並記進資料庫，之後就沒有進行中的備份 push。只等 ref 出現不夠：開變更集時
		// 排的備份可能在寫入之前讀到變更集，它推上去時 ref 就出現了；寫入排的備份這時還沒推，換 token 之後才用舊 token 推、
		// 認證失敗，在下面的寫入之前就把專案標成認證失效（issue #46）。
		await backedUp(h, opened.id)

		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			// token 被撤銷：備份的 push 認證失敗，專案進入認證失效，暫停寫入。
			server.setToken(`ghp_${randomBytes(12).toString('hex')}`)
			await writeMarker(h, opened.id, 'ja-JP', admin)
			await eventually(async () => (await projects.projectState(h.projectId))?.credentialsFailed === true, 'credentials failed')
			expect(await refusal(writeMarker(h, opened.id, 'ko-KR', admin))).toMatchObject({ code: 'project.credentials_invalid' })
			// 讀取照常（29 §8）。
			expect((await h.service.list(h.projectId, admin)).map(item => item.id)).toEqual([opened.id])
		}
		finally {
			warn.mockRestore()
		}
	})

	it('does not mark the credentials failed when a backup push is refused for lack of write permission (HTTP 403); it logs the refusal and retries (D227)', async () => {
		const own = await createBareRepository({ prepare: WORKSPACE })
		cleanups.push(own.dispose)
		const token = `ghp_${randomBytes(12).toString('hex')}`
		const server = await startGitHttpServer(own.path, { token })
		cleanups.push(() => server.close())
		const admin = await account()
		const slug = `cs-${randomBytes(4).toString('hex')}`
		const created = await projects.createProject({ name: slug, slug, assignments: [{ accountId: admin.accountId, templates: ['project-admin', 'project-settings'] }] }, CLI)
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const setup = createProjectSetup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home, writeGate: createProjectWriteGate(), git: { allowInsecureHttp: true } })
		await setup.configure(created.project.id, { remoteUrl: server.url }, admin)
		await setup.setCredential(created.project.id, { kind: 'https_token', token }, admin)
		await setup.verify(created.project.id, admin)
		await setup.complete(created.project.id, admin)
		const h = await harness({ home, projectId: created.project.id, remote: own, git: { allowInsecureHttp: true } })
		const opened = await h.service.open(h.projectId, { title: 'https' }, admin)
		await writeMarker(h, opened.id, 'zh-TW', admin)
		const ref = `refs/specdesk/change-sets/${opened.id}`
		await eventually(() => remoteRefs(own)[ref] !== undefined, 'the backup over HTTPS')
		const first = remoteRefs(own)[ref]

		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		// `diagnostics.info` 寫到 `console.log`。
		const info = vi.spyOn(console, 'log').mockImplementation(() => {})
		const logged = (spy: typeof warn | typeof info, text: string) => spy.mock.calls.filter(call => String(call[0]).includes(text) && String(call[0]).includes(h.projectId))
		try {
			// token 只能讀（GitHub 回 403）：備份推不上去，稍後重試；認證沒有失效，寫入照常。
			server.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
			const start = server.receivePackRequests()
			await writeMarker(h, opened.id, 'ja-JP', admin)
			// 重試的間隔加倍（harness 的 backupRetryMs 是 50 ms：50、100、200、400…），不是每 50 ms 推一次。
			await eventually(() => server.receivePackRequests() - start >= 5, 'five backup attempts', 20_000)
			const times = server.receivePackTimes().slice(start)
			expect(times[4]! - times[3]!).toBeGreaterThanOrEqual(400)
			// log 只在進入這個狀態時記一次，不是每次重試都記。
			expect(logged(warn, 'because the credentials cannot push')).toHaveLength(1)
			expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
			expect(remoteRefs(own)[ref]).toBe(first)
			await writeMarker(h, opened.id, 'ko-KR', admin)
			expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
			// 連線設定或認證換過（`resetBackupBackoff`，setup 的 onRepositoryChanged）：退避和 log 狀態重來、馬上重試，所以還是被拒時
			// 再記一次。
			const beforeReset = server.receivePackRequests()
			await h.service.resetBackupBackoff(h.projectId)
			await eventually(() => logged(warn, 'because the credentials cannot push').length === 2, 'the refusal logged again after the reset')
			expect(server.receivePackRequests()).toBeGreaterThan(beforeReset)
			// 補上寫入權限之後，下一次寫入或重試就推得上去；恢復時記一次。
			server.setPushDenied(undefined)
			await writeMarker(h, opened.id, 'fr-FR', admin)
			await eventually(async () => remoteRefs(own)[ref] !== first && (await store.get(h.projectId, opened.id))?.backupCommit === remoteRefs(own)[ref], 'the backup after write access returns')
			expect(logged(info, 'works again')).toHaveLength(1)
			expect(logged(warn, 'because the credentials cannot push')).toHaveLength(2)

			// 由人決定覆蓋分歧的備份（`overwriteRemoteRef`）時沒有寫入權限：給設定指引，不是「稍後再試」，認證沒有失效。
			pushCraftedBackup(own, opened.id, opened.baseCommit, workTree => writeFileSync(join(workTree, '.specdesk', 'notes.txt'), 'foreign\n'), ['Specdesk-Title: foreign'])
			await writeMarker(h, opened.id, 'de-DE', admin)
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupDivergedAt !== null, 'the backup diverged')
			server.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
			const overwrite = await refusal(h.service.rebackup(h.projectId, opened.id, admin))
			expect(overwrite).toMatchObject({ code: 'change_set.git_failed' })
			expect(overwrite.message).toContain('D227')
			expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
			// 放棄之後刪遠端的備份（`deleteRemoteRef`）被拒：認證沒有失效，之後每次 fetch 再試；整個專案只記一次 log，不是每個變更集、
			// 每次 fetch 都記。
			server.setPushDenied(undefined)
			const others = [await h.service.open(h.projectId, { title: 'other' }, admin), await h.service.open(h.projectId, { title: 'another' }, admin)]
			for (const other of others) await writeMarker(h, other.id, 'zh-TW', admin)
			const otherRefs = others.map(other => `refs/specdesk/change-sets/${other.id}`)
			await eventually(() => otherRefs.every(item => remoteRefs(own)[item] !== undefined), 'the other backups')
			server.setPushDenied('Permission to team/spec.git denied to specdesk-bot.')
			for (const other of others) await h.service.abandon(h.projectId, other.id, admin)
			// 這個狀態的 log 是整個專案一次（不論先被拒的是推備份還是刪備份）。
			await eventually(() => logged(warn, 'because the credentials cannot push').length === 3, 'the refused backup deletion')
			const beforeFetches = server.receivePackRequests()
			await h.fetcher.fetchNow(h.projectId)
			await h.fetcher.fetchNow(h.projectId)
			// 每次 fetch 之後兩個變更集的刪除都再試了一次，log 沒有再多。
			await eventually(() => server.receivePackRequests() - beforeFetches >= 4, 'the deletions retried after the fetches')
			expect(logged(warn, 'because the credentials cannot push')).toHaveLength(3)
			expect(logged(warn, 'deleting the backup of change set')).toHaveLength(0)
			expect(otherRefs.every(item => remoteRefs(own)[item] !== undefined)).toBe(true)
			expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		}
		finally {
			warn.mockRestore()
			info.mockRestore()
		}
	}, 60_000)

	it('does not mark the credentials failed when they were replaced while the backup push was running (D119, conditional write)', async () => {
		const own = await createBareRepository({ prepare: WORKSPACE })
		cleanups.push(own.dispose)
		const token = `ghp_${randomBytes(12).toString('hex')}`
		const server = await startGitHttpServer(own.path, { token })
		cleanups.push(() => server.close())
		const admin = await account()
		const slug = `cs-${randomBytes(4).toString('hex')}`
		const created = await projects.createProject({ name: slug, slug, assignments: [{ accountId: admin.accountId, templates: ['project-admin', 'project-settings'] }] }, CLI)
		const home = join(base, `home-${randomBytes(4).toString('hex')}`)
		await mkdir(home, { recursive: true })
		const setup = createProjectSetup({ projects: async () => projects, repositories: async () => repositories, dataDirectory: home, writeGate: createProjectWriteGate(), git: { allowInsecureHttp: true } })
		await setup.configure(created.project.id, { remoteUrl: server.url }, admin)
		await setup.setCredential(created.project.id, { kind: 'https_token', token }, admin)
		await setup.verify(created.project.id, admin)
		await setup.complete(created.project.id, admin)
		const h = await harness({ home, projectId: created.project.id, remote: own, git: { allowInsecureHttp: true } })
		const opened = await h.service.open(h.projectId, { title: 'stamp' }, admin)
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			const replacement = `ghp_${randomBytes(12).toString('hex')}`
			server.setToken(replacement)
			const release = server.holdNext()
			const before = server.requests.length
			await writeMarker(h, opened.id, 'zh-TW', admin)
			// 用舊 token 的 push 停在半路時，專案管理者換上新的 token（連線設定的版本改變）。
			// git 先送沒有認證的請求（401），再帶著舊 token 重送，那一個被停住。只看這之後的請求：G0 的設定和驗證已經送過
			// 沒有認證的請求，不篩掉的話這個條件一開始就成立，不會真的等到備份的 push 開始。
			await eventually(() => server.requests.slice(before).some(request => request.password === undefined && request.path.includes('info/refs')), 'the push to start')
			await new Promise(resolve => setTimeout(resolve, 300))
			await setup.setCredential(created.project.id, { kind: 'https_token', token: replacement }, admin)
			release()
			// 舊設定的失敗不標認證失效；之後的重試用新的 token 推上去。
			await eventually(() => remoteRefs(own)[`refs/specdesk/change-sets/${opened.id}`] !== undefined, 'the backup with the new token')
			// 帶著舊 token 的 push 確實被拒絕過，測到的是條件寫入。
			expect(server.requests.slice(before).some(request => request.password === token)).toBe(true)
			expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		}
		finally {
			warn.mockRestore()
		}
	})

	it('refuses change set changes while archived or before G0 and reads them while archived (29 §7–§8, D197)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'frozen' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry: h.registry, dataDirectory: h.home, writeGate: h.writeGate })
		const admin = await member(h.projectId, ['project-admin'])
		await lifecycle.archive(h.projectId, admin)
		expect(await refusal(writeMarker(h, opened.id, 'ja-JP'))).toMatchObject({ code: 'project.archived' })
		expect(await refusal(h.service.open(h.projectId, { title: 'no' }, h.admin))).toMatchObject({ code: 'project.archived' })
		expect(await refusal(h.service.abandon(h.projectId, opened.id, h.admin))).toMatchObject({ code: 'project.archived' })
		expect(await refusal(h.service.markReady(h.projectId, opened.id, h.admin))).toMatchObject({ code: 'project.archived' })
		// 凍結：保留在服務端，可以讀（29 §7）。
		expect((await h.service.get(h.projectId, opened.id, h.admin)).writeSequence).toBe(1)
		expect(existsSync(join(h.layout.worktrees, opened.id))).toBe(true)
		await lifecycle.unarchive(h.projectId, admin)
		expect((await writeMarker(h, opened.id, 'ja-JP')).changeSet.writeSequence).toBe(2)
	})

	it('opens the initialization change set of an uninitialized project only on the default branch, for Workspace configuration writes (29 §8, D181)', async () => {
		const h = await harness({ prepare: async workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
		expect((await projects.projectState(h.projectId))?.phase).toBe('uninitialized')
		git(h.remote.workTree, 'checkout', '-q', '-b', 'other')
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'other.txt'), 'x'), 'other')
		git(h.remote.workTree, 'checkout', '-q', 'main')
		await h.fetcher.fetchNow(h.projectId)
		expect(await refusal(h.service.open(h.projectId, { title: 'not default', targetBranch: 'other' }, h.admin))).toMatchObject({ code: 'change_set.invalid_target' })
		const opened = await h.service.open(h.projectId, { title: '初始化 Workspace' }, h.admin)
		const created = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => engine.workspace.create(currentManifest() as WorkspaceManifest) })
		expect(created.changeSet.writeSequence).toBe(1)
		expect(git(h.clone, 'show', '--name-only', '--format=', created.changeSet.headCommit)).toBe('.specdesk/workspace.json\n')
		// 內容（不是 Workspace 配置）的寫入在未初始化時不開放。
		const ux = await member(h.projectId, ['ux'])
		expect(await refusal(h.service.write(h.projectId, opened.id, ux, { categories: ['ui'], run: async () => {} }))).toMatchObject({ code: 'project.uninitialized' })
	})

	/** 同一個資料目錄和資料庫再開一次服務（模擬伺服器重新啟動）。 */
	function reopen(h: Harness, service: Partial<ChangeSetServiceOptions> = {}) {
		return harness({ home: h.home, projectId: h.projectId, remote: h.remote, admin: h.admin, service })
	}

	it('repairs a write that crashed after its commit: the ref moves and the write sequence goes up (23 §5.5, D182)', async () => {
		const crash = { on: false }
		const h = await harness({ service: { afterWriteCommit: async () => { if (crash.on) await new Promise(() => {}) } } })
		const opened = await h.service.open(h.projectId, { title: 'crash' }, h.admin)
		crash.on = true
		void writeMarker(h, opened.id, 'zh-TW').catch(() => {})
		await eventually(() => git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim() !== opened.headCommit, 'the commit')
		// 程序在這裡死掉（資料庫還沒記到這次寫入）。
		await h.close()
		expect((await store.get(h.projectId, opened.id))?.writeSequence).toBe(0)
		const h2 = await reopen(h)
		const next = await writeMarker(h2, opened.id, 'ja-JP')
		expect(next.changeSet.writeSequence).toBe(2)
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId })).map(item => item.action)).toContain('change_set.recovered')
	})

	// P1-23 review M1（D287）：Lifecycle 改名的寫入在崩潰之後復原時，連同改名紀錄補進來；紀錄還不知道的中斷寫入丟掉，不補進一個沒有
	// 紀錄的改名。服務只是照 `lifecycleRenames` 處理，所以這裡用 Workspace 設定的寫入代表改名的內容。
	const RENAME_RECORD = { lifecycleId: '019a0000-0000-7000-8000-0000000000dd', renames: [{ kind: 'state', from: 'closed', to: 'shut' }], digestBefore: 'sha256:before', digestAfter: 'sha256:after' }

	function renameWrite(h: Harness, id: string, locale: string, run: (engine: FileNativePersistence) => Promise<void> = engine => setMarker(engine, locale)) {
		return h.service.write(h.projectId, id, h.admin, { categories: ['config'], run, lifecycleRenames: () => [RENAME_RECORD] })
	}

	it('recovers a rename write that crashed after its commit together with its rename record (D287, review M1)', async () => {
		const crash = { on: false }
		const h = await harness({ service: { afterWriteCommit: async () => { if (crash.on) await new Promise(() => {}) } } })
		const opened = await h.service.open(h.projectId, { title: 'rename crash after commit' }, h.admin)
		crash.on = true
		void renameWrite(h, opened.id, 'zh-TW').catch(() => {})
		await eventually(() => git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim() !== opened.headCommit, 'the commit')
		await h.close()
		expect(await store.lifecycleRenames(opened.id)).toEqual([])
		const h2 = await reopen(h)
		expect((await writeMarker(h2, opened.id, 'ja-JP')).changeSet.writeSequence).toBe(2)
		expect(await store.lifecycleRenames(opened.id)).toEqual([{ ...RENAME_RECORD, position: 0, writeSequence: 1, recordedAt: expect.any(Number) }])
	})

	it('recovers an uncommitted rename write found in the worktree together with its rename record (D287, review M1)', async () => {
		const crash = { on: false }
		const h = await harness({ service: { beforeWriteCommit: async () => { if (crash.on) await new Promise(() => {}) } } })
		const opened = await h.service.open(h.projectId, { title: 'rename crash before commit' }, h.admin)
		crash.on = true
		void renameWrite(h, opened.id, 'zh-TW').catch(() => {})
		await eventually(async () => Array.isArray((await store.get(h.projectId, opened.id))?.pendingWriter?.lifecycleRenames), 'the pending rename record')
		await h.close()
		const h2 = await reopen(h)
		const read = await h2.service.read(h2.projectId, opened.id, h2.admin, async reader => partitionNameOf((await reader.workspace.read('workspace'))!.resource))
		expect(read).toBe('zh-TW')
		expect((await store.get(h.projectId, opened.id))?.writeSequence).toBe(1)
		expect(await store.lifecycleRenames(opened.id)).toEqual([{ ...RENAME_RECORD, position: 0, writeSequence: 1, recordedAt: expect.any(Number) }])
	})

	it('discards an interrupted rename write whose rename record is not known yet, rather than folding it in without one (D287, review M1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'rename crash in run' }, h.admin)
		const started: string[] = []
		void renameWrite(h, opened.id, 'zh-TW', async (engine) => {
			await setMarker(engine, 'zh-TW')
			started.push('written')
			await new Promise(() => {})
		}).catch(() => {})
		await eventually(() => started.length === 1, 'the engine write')
		expect((await store.get(h.projectId, opened.id))?.pendingWriter?.lifecycleRenames).toBe('awaiting')
		await h.close()
		const h2 = await reopen(h)
		const read = await h2.service.read(h2.projectId, opened.id, h2.admin, async reader => partitionNameOf((await reader.workspace.read('workspace'))!.resource))
		expect(read).toBe('en-US')
		expect(await h2.service.get(h2.projectId, opened.id, h2.admin)).toMatchObject({ writeSequence: 0, authors: [] })
		expect(await store.lifecycleRenames(opened.id)).toEqual([])
		const discarded = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.recovered' && item.target?.id === opened.id)
		expect(discarded?.details).toMatchObject({ discarded: true, reason: 'lifecycle_rename_unrecorded', paths: ['workspace.json'] })
	})

	it('carries the rename records in the signed backup and restores them with the change set; deleting the project rows removes them (D287, D184, review M1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '帶改名紀錄的備份' }, h.admin)
		await renameWrite(h, opened.id, 'zh-TW')
		const ref = `refs/specdesk/change-sets/${opened.id}`
		const head = git(h.clone, 'rev-parse', ref).trim()
		await eventually(() => remoteRefs(h.remote)[ref] !== undefined && git(h.remote.path, 'rev-parse', `${remoteRefs(h.remote)[ref]}^`).trim() === head, 'the latest backup')
		const message = git(h.remote.path, 'show', '-s', '--format=%B', remoteRefs(h.remote)[ref]!)
		expect(parseBackupMessage(message)?.lifecycleRenames).toEqual([{ ...RENAME_RECORD, writeSequence: 1 }])
		await h.close()
		// 資料庫也遺失：刪掉這個專案的變更集資料列（連同改名紀錄）。
		await database.db.transaction().execute(async (trx) => {
			await deleteProjectChangeSetRows(trx, h.projectId)
			await deleteProjectRepositoryRows(trx, h.projectId)
		})
		expect(await store.lifecycleRenames(opened.id)).toEqual([])
		const fresh = await harness({ remote: h.remote })
		await fresh.service.restoreBackup(fresh.projectId, opened.id, fresh.admin)
		expect(await store.lifecycleRenames(opened.id)).toEqual([{ ...RENAME_RECORD, position: 0, writeSequence: 1, recordedAt: expect.any(Number) }])
	}, 60_000)

	it('does not sign or push a backup whose message is over the size limit, and says so (D287, D208, P1-23 review)', async () => {
		const h = await harness({ service: { backupMessageMaxBytes: 2000 } })
		const opened = await h.service.open(h.projectId, { title: '太大的備份' }, h.admin)
		const first = await backedUp(h, opened.id)
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			// 服務本身不檢查改名紀錄的大小（那在改名的工具裡）：這裡直接記一筆很大的紀錄，備份必須擋下，不能推出讀不回來的備份。
			const big = { ...RENAME_RECORD, renames: Array.from({ length: 40 }, (_, index) => ({ kind: 'state', from: `state${index}`, to: `renamed${index}` })) }
			await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => setMarker(engine, 'zh-TW'), lifecycleRenames: () => [big] })
			await eventually(() => warn.mock.calls.some(call => String(call[0]).includes('is not backed up')), 'the refused backup')
		}
		finally {
			warn.mockRestore()
		}
		// 遠端的備份還是寫入之前的那一份（讀得回來），沒有換成讀不回來的。
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(first)
		expect((await store.get(h.projectId, opened.id))?.backupCommit).toBe(first)
	})

	it('drops the rename records of writes newer than the backup a rebuild adopts after the data directory is lost (D287, D208, P1-23 review)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '比較舊的備份' }, h.admin)
		await renameWrite(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => setMarker(engine, 'ja-JP'), lifecycleRenames: () => [{ ...RENAME_RECORD, digestBefore: 'sha256:after', digestAfter: 'sha256:later' }] })
		expect((await store.lifecycleRenames(opened.id)).map(item => item.writeSequence)).toEqual([1, 2])
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		expect(after.contentLostAt).not.toBeNull()
		// 第 2 次寫入的內容沒有回來，它的改名紀錄也不留。
		expect(await store.lifecycleRenames(opened.id)).toEqual([{ ...RENAME_RECORD, position: 0, writeSequence: 1, recordedAt: expect.any(Number) }])
	})

	it('imports the rename records of a newer own backup a rebuild adopts over an older snapshot of the database (D287, D210, P1-23 review)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '比較新的備份' }, h.admin)
		await renameWrite(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.close()
		const snapshot = join(base, `snap-${randomBytes(4).toString('hex')}`)
		await cp(h.home, snapshot, { recursive: true, verbatimSymlinks: true })
		const old = (await database.db.selectFrom('change_sets').selectAll().where('id', '=', opened.id).executeTakeFirst())!
		const h2 = await reopen(h)
		const second = { ...RENAME_RECORD, digestBefore: 'sha256:after', digestAfter: 'sha256:later' }
		await h2.service.write(h2.projectId, opened.id, h2.admin, { categories: ['config'], run: engine => setMarker(engine, 'ja-JP'), lifecycleRenames: () => [second] })
		const newer = await backedUp(h2, opened.id)
		expect(parseBackupMessage(git(h.remote.path, 'show', '-s', '--format=%B', newer))?.lifecycleRenames?.map(item => item.writeSequence)).toEqual([1, 2])
		await h2.close()
		// 資料目錄和資料庫（包括改名紀錄）都回到比較舊的時間點。
		await rm(h.home, { recursive: true, force: true })
		await cp(snapshot, h.home, { recursive: true, verbatimSymlinks: true })
		await database.db.updateTable('change_sets').set({ head_commit: old.head_commit, base_commit: old.base_commit, write_sequence: old.write_sequence, backup_commit: old.backup_commit, backup_sequence: old.backup_sequence, backup_pending_commit: old.backup_pending_commit, backup_pending_sequence: old.backup_pending_sequence, backup_digest: old.backup_digest, backed_up_at: old.backed_up_at }).where('id', '=', opened.id).execute()
		await database.db.deleteFrom('change_set_lifecycle_renames').where('change_set_id', '=', opened.id).where('write_sequence', '>', old.write_sequence).execute()
		expect((await store.lifecycleRenames(opened.id)).map(item => item.writeSequence)).toEqual([1])
		const h3 = await reopen(h)
		await quietly(() => writeMarker(h3, opened.id, 'ko-KR'))
		await quietly(() => eventually(async () => (await auditOf(h.projectId, 'change_set.local_stale')).length > 0 && (await auditOf(h.projectId, 'change_set.content_lost')).length > 0, 'the rebuild from the newer backup', 15_000))
		expect(manifestAt(h.layout.clone, (await h3.service.get(h3.projectId, opened.id, h3.admin)).headCommit)).toMatchObject(partitionNamed('ja-JP'))
		// 採用的備份是第 2 次寫入之後的：資料庫沒有的那一筆從備份補回來。
		expect(await store.lifecycleRenames(opened.id)).toEqual([
			{ ...RENAME_RECORD, position: 0, writeSequence: 1, recordedAt: expect.any(Number) },
			{ ...second, position: 1, writeSequence: 2, recordedAt: expect.any(Number) },
		])
	}, 60_000)

	it('aligns the rename records to the kept worktree\'s content when a rebuild restores committed writes the backup lacks (D287, D208, P1-23 review)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '保留的 worktree' }, h.admin)
		await renameWrite(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		// 第 2 次寫入沒有推上去（備份停了），之後 clone 壞掉、重建：備份是第 1 次之後的，保留的 worktree 有第 2 次寫入。
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const second = { ...RENAME_RECORD, digestBefore: 'sha256:after', digestAfter: 'sha256:later' }
		await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => setMarker(engine, 'ja-JP'), lifecycleRenames: () => [second] })
		// 資料庫缺了第 1 筆紀錄（例如比較舊的資料庫）：採用的內容（第 2 次寫入之後）需要它，從備份補回來。
		await database.db.deleteFrom('change_set_lifecycle_renames').where('change_set_id', '=', opened.id).where('write_sequence', '=', 1).execute()
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => expect(await h.fetcher.fetchNow(h.projectId)).toMatchObject({ recloned: true }))
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('ja-JP'))
		expect(after.contentLostAt).toBeNull()
		expect(await store.lifecycleRenames(opened.id)).toEqual([
			{ ...RENAME_RECORD, position: 0, writeSequence: 1, recordedAt: expect.any(Number) },
			{ ...second, position: 1, writeSequence: 2, recordedAt: expect.any(Number) },
		])
	}, 60_000)

	it('reconciles a change set whose ref is ahead of the database at the next fetch, so its backup catches up (review L2)', async () => {
		const crash = { on: false }
		const h = await harness({ service: { afterWriteCommit: async () => { if (crash.on) await new Promise(() => {}) } } })
		const opened = await h.service.open(h.projectId, { title: 'stall' }, h.admin)
		const first = await backedUp(h, opened.id)
		crash.on = true
		void writeMarker(h, opened.id, 'zh-TW').catch(() => {})
		await eventually(() => git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim() !== opened.headCommit, 'the commit')
		await h.close()
		const h2 = await reopen(h)
		// 沒有人碰這個變更集、目標分支也沒前進：定期 fetch 照樣照 Git 補齊，備份跟上。
		expect(await h2.fetcher.fetchNow(h2.projectId)).toEqual({ fetched: true })
		expect((await store.get(h.projectId, opened.id))?.writeSequence).toBe(1)
		const next = await backedUp(h2, opened.id)
		expect(next).not.toBe(first)
		expect(manifestAt(h.remote.path, next)).toMatchObject(partitionNamed('zh-TW'))
	})

	it('discards uncommitted worktree changes nobody can be found to have written, and records it (23 §5.5, review L1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'leftover' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await h.registry.unload(h.projectId)
		editJson(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('fr-FR')) })
		const seen = await h.service.read(h.projectId, opened.id, h.admin, async reader => partitionNameOf((await reader.workspace.read('workspace'))!.resource))
		expect(seen).toBe('zh-TW')
		expect((await store.get(h.projectId, opened.id))?.writeSequence).toBe(1)
		expect(git(join(h.layout.worktrees, opened.id), 'status', '--porcelain')).toBe('')
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.recovered')
		expect(event?.details).toMatchObject({ discarded: true, reason: 'unknown_writer', paths: ['workspace.json'] })
	})

	it('recovers an interrupted write only when its writer may write what it changed: commits it with the derived categories, otherwise rolls it back (review L1)', async () => {
		const h = await harness()
		const ux = await member(h.projectId, ['ux'])
		const denied = await h.service.open(h.projectId, { title: 'ux crash' }, ux)
		const allowed = await h.service.open(h.projectId, { title: 'admin crash' }, h.admin)
		const started: string[] = []
		// UX 沒有 config.write，宣告 ui、卻寫了 manifest（config），程序在 run() 回來之前死掉。
		void h.service.write(h.projectId, denied.id, ux, { categories: ['ui'], run: async (engine) => {
			await setMarker(engine, 'zh-TW')
			started.push('denied')
			await new Promise(() => {})
		} }).catch(() => {})
		void h.service.write(h.projectId, allowed.id, h.admin, { categories: ['semantic', 'config'].filter(category => category === 'config'), run: async (engine) => {
			await setMarker(engine, 'ja-JP')
			started.push('allowed')
			await new Promise(() => {})
		} }).catch(() => {})
		await eventually(() => started.length === 2, 'both engine writes')
		await h.close()
		const h2 = await reopen(h)
		const read = (id: string) => h2.service.read(h2.projectId, id, h2.admin, async reader => partitionNameOf((await reader.workspace.read('workspace'))!.resource))
		expect(await read(denied.id)).toBe('en-US')
		const deniedDetail = await h2.service.get(h2.projectId, denied.id, h2.admin)
		expect(deniedDetail).toMatchObject({ writeSequence: 0, authors: [] })
		expect(await read(allowed.id)).toBe('ja-JP')
		const allowedDetail = await h2.service.get(h2.projectId, allowed.id, h2.admin)
		expect(allowedDetail.writeSequence).toBe(1)
		expect(allowedDetail.authors).toEqual([expect.objectContaining({ accountId: h.admin.accountId, categories: ['config'] })])
		expect(manifestAt(h2.layout.clone, allowedDetail.headCommit)).toMatchObject(partitionNamed('ja-JP'))
		const discarded = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.recovered' && item.target?.id === denied.id)
		expect(discarded?.details).toMatchObject({ discarded: true, reason: 'permission' })
	})

	it('repairs a sync interrupted after its refs moved: resets the worktree and recovers the conflicts from the kept refs (D176)', async () => {
		const crash = { on: false }
		const h = await harness({ service: { afterSyncRefs: async () => { if (crash.on) throw new Error('simulated crash') } } })
		const opened = await h.service.open(h.projectId, { title: 'sync crash' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const before = await store.get(h.projectId, opened.id)
		const upstream = pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('de-DE')) }))
		crash.on = true
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try { await h.fetcher.fetchNow(h.projectId) }
		finally { warn.mockRestore() }
		crash.on = false
		expect((await store.get(h.projectId, opened.id))?.baseCommit).toBe(before!.baseCommit)
		await h.registry.unload(h.projectId)
		const recovered = await h.service.read(h.projectId, opened.id, h.admin, async engine => partitionNameOf((await engine.workspace.read('workspace'))!.resource))
		expect(recovered).toBe('de-DE')
		const record = await h.service.get(h.projectId, opened.id, h.admin)
		expect(record).toMatchObject({ baseCommit: upstream, conflicts: [{ path: 'workspace.json' }] })
		expect(record.writeSequence).toBe(before!.writeSequence + 1)
		expect(git(join(h.layout.worktrees, opened.id), 'rev-parse', 'HEAD').trim()).toBe(record.headCommit)
	})

	it('lets a re-clone wait for change set git work in progress (project git lock)', async () => {
		const reclones: string[] = []
		const h = await harness()
		const fetcher = createProjectFetcher({ projects: async () => projects, repositories: async () => repositories, dataDirectory: h.home, allowLocalRemotes: true, gitLock: h.gitLock, beforeReclone: async (id) => { reclones.push(id) } })
		cleanups.push(() => fetcher.close())
		const hold = deferred()
		const working = h.gitLock.shared(h.projectId, () => hold.promise)
		await rm(join(h.clone, '.git'), { recursive: true, force: true })
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			const fetching = fetcher.fetchNow(h.projectId)
			await new Promise(resolve => setTimeout(resolve, 300))
			expect(reclones).toEqual([])
			hold.resolve()
			await working
			expect(await fetching).toMatchObject({ fetched: true, recloned: true })
			expect(reclones).toEqual([h.projectId])
		}
		finally {
			warn.mockRestore()
		}
	})

	it('deletes the remote backups and the change set rows when the project is deleted (29 §7, D87)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'deleted with project' }, h.admin)
		// 帶一筆 Lifecycle 改名紀錄（D287）：刪除專案時跟著變更集的資料列一起刪。
		await renameWrite(h, opened.id, 'zh-TW')
		expect(await store.lifecycleRenames(opened.id)).toHaveLength(1)
		await eventually(() => remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`] !== undefined, 'the backup')
		const platformAdmin = await accounts.createAccount({ username: `pa-${randomBytes(4).toString('hex')}`, admin: true }, { kind: 'system' })
		const actor: ProjectActor = { kind: 'account', accountId: platformAdmin.account.id }
		const lifecycle = createProjectLifecycle({
			projects: async () => projects,
			registry: h.registry,
			dataDirectory: h.home,
			writeGate: h.writeGate,
			hooks: { deleteRemoteBackups: id => h.service.deleteRemoteBackups(id), deleteTables: [deleteProjectChangeSetRows, deleteProjectRepositoryRows], stopFetch: id => h.fetcher.stopFetch(id) },
		})
		await lifecycle.archive(h.projectId, actor)
		const name = (await projects.findProject(h.projectId))!.name
		const outcome = await lifecycle.delete(h.projectId, { confirmName: name }, actor)
		expect(outcome.remainingBackupRefs).toEqual([])
		expect(Object.keys(remoteRefs(h.remote)).filter(ref => ref.includes(opened.id))).toEqual([])
		expect(await store.exists(opened.id)).toBeUndefined()
		expect(await database.db.selectFrom('change_set_lifecycle_renames').select('position').where('change_set_id', '=', opened.id).execute()).toEqual([])
	})

	// ---- 第二輪：獨立審查找到的問題和 owner 補定的規則（23 §3 第 1、7 點，§4 第 2 點，D208） ----

	/** 讀遠端備份時前幾次失敗（非認證類的暫時錯誤），之後恢復。 */
	function flakyRepositories(failures: { remaining: number }): () => Promise<ProjectRepositoryStore> {
		const proxy = new Proxy(repositories, {
			get(target, key, receiver) {
				if (key === 'credentialMaterial') {
					return async (...args: Parameters<ProjectRepositoryStore['credentialMaterial']>) => {
						if (failures.remaining > 0) {
							failures.remaining -= 1
							throw new Error('simulated transient failure')
						}
						return target.credentialMaterial(...args)
					}
				}
				const value = Reflect.get(target, key, receiver) as unknown
				return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
			},
		})
		return async () => proxy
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

	it('keeps change sets unavailable while their backups cannot be read after a re-clone, retries on later fetches, and never overwrites the good backup (23 §3.7, review H1, M6)', async () => {
		const failures = { remaining: 0 }
		const h = await harness({ service: { repositories: flakyRepositories(failures) } })
		const opened = await h.service.open(h.projectId, { title: 'precious' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const good = await backedUp(h, opened.id)
		await rm(h.layout.root, { recursive: true, force: true })
		// 重新 clone 之後讀備份失敗兩次：重新 clone 之後和緊接著的 fetch 後各一次。
		failures.remaining = 2
		await quietly(async () => expect(await h.fetcher.fetchNow(h.projectId)).toEqual({ fetched: true, recloned: true }))
		const waiting = await h.service.get(h.projectId, opened.id, h.admin)
		expect(waiting).toMatchObject({ available: false, contentLostAt: null })
		expect(await refusal(writeMarker(h, opened.id, 'ja-JP'))).toMatchObject({ code: 'change_set.unavailable' })
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(good)
		// 下一次 fetch 讀得到備份：照備份重建。
		await quietly(async () => expect(await h.fetcher.fetchNow(h.projectId)).toEqual({ fetched: true }))
		const rebuilt = await h.service.get(h.projectId, opened.id, h.admin)
		expect(rebuilt).toMatchObject({ available: true, draft: true, contentLostAt: null })
		expect(manifestAt(h.layout.clone, rebuilt.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		// 之後的備份是好備份的後代（fast-forward），不是覆蓋。
		const next = await backedUp(h, opened.id)
		expect(next).not.toBe(good)
		git(h.remote.path, 'merge-base', '--is-ancestor', good, next)
		expect(manifestAt(h.remote.path, next)).toMatchObject(partitionNamed('zh-TW'))
	})

	it('does not overwrite a remote backup that is not an ancestor of the new one, and logs it (23 §3.7)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'diverged' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		// 別的地方推了一個不相干的 commit 到這個備份 ref。
		const foreign = git(h.remote.path, 'commit-tree', `${git(h.remote.path, 'rev-parse', 'main').trim()}^{tree}`, '-m', 'foreign').trim()
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, foreign)
		await quietly(async () => {
			await writeMarker(h, opened.id, 'ja-JP')
			await eventually(async () => (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).some(event => event.action === 'change_set.backup_diverged'), 'the divergence to be logged')
		})
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(foreign)
	})

	it('backs up unresolved conflicts (ours as another parent, Specdesk-Conflict trailers) and rebuilds them after the data directory is lost (23 §3.7, review H2)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'conflict then loss' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const ours = git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()
		pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('de-DE')) }))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts.map(item => item.path)).toEqual(['workspace.json'])
		const backup = await backedUp(h, opened.id)
		expect(git(h.remote.path, 'show', '-s', '--format=%P', backup).trim().split(' ')).toContain(ours)
		expect(parseBackupMessage(git(h.remote.path, 'show', '-s', '--format=%B', backup))?.conflicts).toEqual([{ path: 'workspace.json', oursCommit: ours }])

		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const rebuilt = await h.service.get(h.projectId, opened.id, h.admin)
		expect(rebuilt).toMatchObject({ available: true, draft: true, conflicts: [{ path: 'workspace.json', kind: 'workspace', key: 'workspace' }] })
		const versions = await h.service.conflicts(h.projectId, opened.id, h.admin)
		expect(JSON.parse(versions[0]!.ours.content!)).toMatchObject(partitionNamed('zh-TW'))
		expect(JSON.parse(versions[0]!.theirs.content!)).toMatchObject(partitionNamed('de-DE'))
		expect(git(h.layout.clone, 'rev-parse', versions[0]!.ours.ref).trim()).toBe(ours)
	})

	it('numbers rebuilt conflict refs after the ones still in the clone, without overwriting them (23 §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'conflict refs left' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const ours = git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()
		pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('de-DE')) }))
		await h.fetcher.fetchNow(h.projectId)
		await backedUp(h, opened.id)
		// 變更集的 ref 和 worktree 不見了，衝突的 ref 還留著（其中一個指到別的 commit）。
		await h.registry.unload(h.projectId)
		git(h.clone, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		git(h.clone, 'update-ref', `refs/specdesk/conflicts/${opened.id}/1/ours`, opened.baseCommit)
		await rm(join(h.layout.worktrees, opened.id), { recursive: true, force: true })
		// 留下來的備份鏈指到別的 commit：重建不蓋掉它，先搬到旁邊。
		git(h.clone, 'update-ref', `refs/specdesk/backups/${opened.id}`, ours)
		const baseBefore = git(h.clone, 'rev-parse', `refs/specdesk/bases/${opened.id}`).trim()
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const restoredEvent = (await auditOf(h.projectId, 'change_set.restored'))[0]
		const keptRefs = (restoredEvent?.details?.keptRefs ?? []) as string[]
		expect(keptRefs).toEqual([expect.stringMatching(/\/base$/u), expect.stringMatching(/\/backup$/u)])
		expect(git(h.clone, 'rev-parse', keptRefs[0]!).trim()).toBe(baseBefore)
		expect(git(h.clone, 'rev-parse', keptRefs[1]!).trim()).toBe(ours)
		const versions = await h.service.conflicts(h.projectId, opened.id, h.admin)
		expect(versions.map(item => item.ours.ref)).toEqual([`refs/specdesk/conflicts/${opened.id}/2/ours`])
		expect(git(h.clone, 'rev-parse', versions[0]!.ours.ref).trim()).toBe(ours)
		expect(git(h.clone, 'rev-parse', `refs/specdesk/conflicts/${opened.id}/1/ours`).trim()).toBe(opened.baseCommit)
	})

	// worktree 的擁有者或權限不對是本機設定錯誤（25 §2〔推得：D215〕）：只記錄並標出（`change_set.local_configuration`），
	// 不搬開到 salvage/、不重建，也不說成「Git 資料遺失、會從備份還原」（`change_set.unavailable`）。
	it('never moves aside or rebuilds a worktree that git refuses for its owner (D215)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'foreign worktree' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const worktree = join(h.layout.worktrees, opened.id)
		const head = git(worktree, 'rev-parse', 'HEAD').trim()
		// 丟掉開著的引擎，下一次寫入要重新檢查 worktree（ensureWorktree）。
		await h.registry.unload(h.projectId)
		const restorePath = await installForeignOwnerGit(join(base, `foreign-owner-${randomBytes(4).toString('hex')}`))
		const marker = join(h.clone, '.git', 'worktrees', opened.id, FOREIGN_OWNER_MARKER)
		await writeFile(marker, '')
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			const refused = await refusal(writeMarker(h, opened.id, 'ja-JP'))
			expect(refused).toMatchObject({ code: 'change_set.local_configuration' })
			expect(warn.mock.calls.flat().join('\n')).toMatch(/D215/u)
		}
		finally {
			warn.mockRestore()
			restorePath()
		}
		expect(existsSync(join(h.layout.root, 'salvage'))).toBe(false)
		expect(git(worktree, 'rev-parse', 'HEAD').trim()).toBe(head)
		expect(await auditOf(h.projectId, 'change_set.worktree_kept')).toEqual([])
		// 擁有者修正之後（拿掉標記）照常寫入同一個 worktree。
		await rm(marker)
		await writeMarker(h, opened.id, 'ja-JP')
		expect(existsSync(join(h.layout.root, 'salvage'))).toBe(false)
	})

	it.skipIf(process.getuid?.() === 0)('never moves aside or rebuilds a worktree it cannot read (D215)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'unreadable worktree' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const worktree = join(h.layout.worktrees, opened.id)
		const head = git(worktree, 'rev-parse', 'HEAD').trim()
		await h.registry.unload(h.projectId)
		await chmod(worktree, 0o000)
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			expect(await refusal(writeMarker(h, opened.id, 'ja-JP'))).toMatchObject({ code: 'change_set.local_configuration' })
		}
		finally {
			warn.mockRestore()
			await chmod(worktree, 0o755)
		}
		expect(existsSync(join(h.layout.root, 'salvage'))).toBe(false)
		expect(git(worktree, 'rev-parse', 'HEAD').trim()).toBe(head)
		await writeMarker(h, opened.id, 'ja-JP')
	})

	it('rolls back a write whose run() throws after the engine wrote: nothing is left for a sync to drop or a later writer to take (review M1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'partial' }, h.admin)
		const other = await member(h.projectId, ['project-settings'])
		await expect(h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: async (engine) => {
			await setMarker(engine, 'zh-TW')
			throw new Error('second step failed')
		} })).rejects.toThrow('second step failed')
		expect(git(join(h.layout.worktrees, opened.id), 'status', '--porcelain')).toBe('')
		expect(await h.service.read(h.projectId, opened.id, h.admin, async reader => partitionNameOf((await reader.workspace.read('workspace'))!.resource))).toBe('en-US')
		const next = await h.service.write(h.projectId, opened.id, other, { categories: ['config'], run: engine => renameNote(engine, 'Other') })
		expect(manifestAt(h.clone, next.changeSet.headCommit)).toMatchObject(partitionNamed('en-US'))
		expect((await h.service.get(h.projectId, opened.id, h.admin)).authors.map(author => author.accountId)).toEqual([other.accountId])
	})

	it('commits an interrupted write found in the worktree before a sync resets it, instead of discarding it (review M1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'dirty sync' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		// 引擎已經開著，worktree 卻出現進行中的寫入留下、沒有 commit 的變更（例如 commit 之前程序被殺掉、之後同一個程序繼續用快取的引擎）。
		const displayName = (await store.accountDisplayName(h.admin.accountId))!
		await store.recordAuthors(opened.id, { accountId: h.admin.accountId, via: '', displayName }, ['config'], true)
		editJson(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('fr-FR')) })
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'upstream\n'))
		await h.fetcher.fetchNow(h.projectId)
		const synced = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.clone, synced.headCommit)).toMatchObject(partitionNamed('fr-FR'))
		expect(synced.writeSequence).toBe(2)
		expect(git(h.clone, 'rev-parse', `${synced.headCommit}^`).trim()).toBe(synced.baseCommit)
	})

	it('derives the write categories from the resources written, checks them and records them (22 §1.1, D178, review M2)', async () => {
		const h = await harness()
		const ux = await member(h.projectId, ['ux'])
		const opened = await h.service.open(h.projectId, { title: 'ux writes config' }, ux)
		expect(await refusal(h.service.write(h.projectId, opened.id, ux, { categories: ['ui'], run: engine => setMarker(engine, 'zh-TW') }))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['config.write'] })
		expect(git(join(h.layout.worktrees, opened.id), 'status', '--porcelain')).toBe('')
		expect((await h.service.get(h.projectId, opened.id, h.admin))).toMatchObject({ writeSequence: 0, authors: [] })
		// 宣告的分類只用來提早拒絕；作者記成實際寫到的分類。
		const both = await member(h.projectId, ['project-settings', 'pm'])
		await h.service.write(h.projectId, opened.id, both, { categories: ['semantic'], run: engine => setMarker(engine, 'zh-TW') })
		expect((await h.service.get(h.projectId, opened.id, h.admin)).authors).toEqual([expect.objectContaining({ accountId: both.accountId, categories: ['config'] })])
	})

	it('moves the worktrees of a broken clone aside and salvages their newer content into the rebuilt change set (review M4)', async () => {
		const h = await harness()
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const opened = await h.service.open(h.projectId, { title: 'no backups' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => expect(await h.fetcher.fetchNow(h.projectId)).toMatchObject({ recloned: true }))
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after).toMatchObject({ changedPaths: ['workspace.json'], draft: true, contentLostAt: null })
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		expect(after.salvagedPath).toMatch(/^salvage\//u)
		expect(JSON.parse(await readFile(join(h.layout.root, after.salvagedPath!, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(partitionNamed('zh-TW'))
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.restored')
		expect(event?.details).toMatchObject({ source: 'salvage', salvaged: true })
		expect((await store.get(h.projectId, opened.id))?.contentResetAt).toBeNull()
	})

	it('keeps a change set without any backup open with its title and creator, resets it to the target version and marks the content lost (D208)', async () => {
		const h = await harness()
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const opened = await h.service.open(h.projectId, { title: '沒有備份' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await h.service.markReady(h.projectId, opened.id, h.admin)
		const before = await h.service.get(h.projectId, opened.id, h.admin)
		const upstream = pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'moved on\n'))
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const lost = await h.service.get(h.projectId, opened.id, h.admin)
		expect(lost).toMatchObject({ state: 'open', title: '沒有備份', targetBranch: 'main', createdBy: { accountId: h.admin.accountId }, draft: true, writeSequence: before.writeSequence + 1, baseCommit: upstream, headCommit: upstream, changedPaths: [], available: true })
		expect(lost.contentLostAt).not.toBeNull()
		expect((await store.get(h.projectId, opened.id))?.contentResetAt).not.toBeNull()
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.content_lost')
		expect(event).toMatchObject({ target: { id: opened.id }, details: { source: 'none' } })
	})

	it('restores only the Workspace changes of a backup and makes the restorer the creator when the backup\'s creator maps to no account (23 §3.7, review M3)', async () => {
		const h = await harness()
		const baseCommit = git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()
		const id = '019a0000-0000-7000-8000-00000000abcd'
		const work = h.remote.workTree
		git(work, 'checkout', '-q', '--detach', baseCommit)
		writeFileSync(join(work, 'evil.yml'), 'on: push\n')
		editJson(join(work, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('fr-FR')) })
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', ['innocent title', '', 'Specdesk-Format: 1', 'Specdesk-Kind: change-set-backup', `Specdesk-Change-Set: ${id}`, 'Specdesk-Target: main', `Specdesk-Base: ${baseCommit}`, 'Specdesk-Created-By: Someone <account:nobody-here> via agent-token:t1', 'Specdesk-Title: innocent title', 'Specdesk-Author: Someone <account:nobody-here> via agent-token:t1', ''].join('\n'))
		git(work, 'push', '-q', 'origin', `HEAD:refs/specdesk/change-sets/${id}`)
		git(work, 'checkout', '-q', 'main')
		const restored = await h.service.restoreBackup(h.projectId, id, h.admin)
		expect(git(h.clone, 'diff', '--name-only', restored.baseCommit, restored.headCommit)).toBe('.specdesk/workspace.json\n')
		expect(manifestAt(h.clone, restored.headCommit)).toMatchObject(partitionNamed('fr-FR'))
		expect(restored.createdBy).toMatchObject({ accountId: h.admin.accountId })
		// 還原的人能把它標成可以審查（否則沒有人能標）。
		expect((await h.service.markReady(h.projectId, id, h.admin)).draft).toBe(false)
		const detail = await h.service.get(h.projectId, id, h.admin)
		expect(detail.authors).toEqual([expect.objectContaining({ accountId: 'nobody-here', categories: ['*'] })])
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.restored')
		expect(event?.details).toMatchObject({ ignoredPaths: ['evil.yml'], creatorFallback: true })
	})

	it('accepts the target version of a conflicted resource, including a target-side deletion, as one write (23 §4.2)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'accept' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => renameNote(engine, 'Mine') })
		pushToRemote(h.remote, (workTree) => {
			editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('de-DE')) })
			git(workTree, 'rm', '-q', NOTE.join('/'))
		})
		await h.fetcher.fetchNow(h.projectId)
		const conflicted = await h.service.get(h.projectId, opened.id, h.admin)
		expect(conflicted.conflicts.map(item => item.path).sort()).toEqual([TEST_NOTE_PATH, 'workspace.json'])
		const ux = await member(h.projectId, ['ux'])
		expect(await refusal(h.service.acceptTarget(h.projectId, opened.id, { path: 'workspace.json' }, ux))).toMatchObject({ code: 'auth.scope_denied' })
		expect(await refusal(h.service.acceptTarget(h.projectId, opened.id, { path: 'nope.json' }, h.admin))).toMatchObject({ code: 'change_set.no_conflict' })
		const first = await h.service.acceptTarget(h.projectId, opened.id, { path: 'workspace.json' }, h.admin)
		expect(first).toMatchObject({ writeSequence: conflicted.writeSequence + 1, conflicts: [{ path: TEST_NOTE_PATH }] })
		expect(manifestAt(h.clone, first.headCommit)).toMatchObject(partitionNamed('de-DE'))
		const second = await h.service.acceptTarget(h.projectId, opened.id, { path: TEST_NOTE_PATH }, h.admin)
		expect(second).toMatchObject({ writeSequence: conflicted.writeSequence + 2, conflicts: [] })
		expect(git(h.clone, 'ls-tree', '-r', '--name-only', second.headCommit, '.specdesk/')).not.toContain(NOTE.join('/'))
		const written = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).filter(item => item.action === 'change_set.written' && item.details?.acceptedTarget === true)
		expect(written).toHaveLength(2)
	})

	it('keeps a resource the target deleted by creating it again, which resolves the conflict (23 §4.2)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'recreate' }, h.admin)
		// 單檔資源（manifest）：集合的資源重新建立會拿到新的 ID，不會回到同一個檔案。
		await writeMarker(h, opened.id, 'Mine')
		pushToRemote(h.remote, workTree => git(workTree, 'rm', '-q', '.specdesk/workspace.json'))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts.map(item => item.path)).toEqual(['workspace.json'])
		const recreated = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => engine.workspace.create(currentManifest(partitionNamed('Mine')) as WorkspaceManifest) })
		expect(recreated.changeSet.conflicts).toEqual([])
		expect(manifestAt(h.clone, recreated.changeSet.headCommit)).toMatchObject(partitionNamed('Mine'))
	})

	it('rolls a write back when recording it fails, so a write reported as failed never becomes content (review M2, M5)', async () => {
		const failNext = { on: false }
		const flaky = new Proxy(store, {
			get(target, key, receiver) {
				if (key === 'recordWrite') {
					return async (...args: Parameters<ChangeSetStore['recordWrite']>) => {
						if (failNext.on) {
							failNext.on = false
							throw new Error('database went away')
						}
						return target.recordWrite(...args)
					}
				}
				const value = Reflect.get(target, key, receiver) as unknown
				return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
			},
		})
		const h = await harness({ service: { changeSets: async () => flaky } })
		const opened = await h.service.open(h.projectId, { title: 'db failure' }, h.admin)
		failNext.on = true
		await expect(writeMarker(h, opened.id, 'zh-TW')).rejects.toThrow('database went away')
		expect(git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()).toBe(opened.headCommit)
		expect(await h.service.read(h.projectId, opened.id, h.admin, async reader => partitionNameOf((await reader.workspace.read('workspace'))!.resource))).toBe('en-US')
		expect((await h.service.get(h.projectId, opened.id, h.admin)).authors).toEqual([])
		const next = await writeMarker(h, opened.id, 'ja-JP')
		expect(next.changeSet.writeSequence).toBe(1)
		expect(git(h.clone, 'log', '--format=%H', next.changeSet.headCommit).trim().split('\n')).toHaveLength(2)
		expect(next.changeSet.headCommit).toBe(git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim())
	})

	it('checks membership before validating input, so a non-member cannot probe with bad input (review L1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'x' }, h.admin)
		const outsider = await account()
		expect(await refusal(h.service.rename(h.projectId, opened.id, '', outsider))).toMatchObject({ code: 'project.not_found' })
		expect(await refusal(h.service.write(h.projectId, opened.id, outsider, { categories: [], run: async () => {} }))).toMatchObject({ code: 'project.not_found' })
		expect(await refusal(h.service.acceptTarget(h.projectId, opened.id, { path: 'x' }, outsider))).toMatchObject({ code: 'project.not_found' })
	})

	it('reads through a read-only view and does not commit leftovers while archived (review L3)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'archived read' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await h.registry.unload(h.projectId)
		editJson(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('fr-FR')) })
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry: h.registry, dataDirectory: h.home, writeGate: h.writeGate })
		const admin = await member(h.projectId, ['project-admin'])
		await lifecycle.archive(h.projectId, admin)
		const seen = await h.service.read(h.projectId, opened.id, h.admin, async (reader) => {
			expect((reader.workspace as Record<string, unknown>).compareAndSwap).toBeUndefined()
			expect((reader as Record<string, unknown>).withLock).toBeUndefined()
			return partitionNameOf((await reader.workspace.read('workspace'))!.resource)
		})
		expect(seen).toBe('fr-FR')
		expect(git(join(h.layout.worktrees, opened.id), 'status', '--porcelain')).not.toBe('')
		expect((await store.get(h.projectId, opened.id))?.writeSequence).toBe(1)
	})

	it('does not open the change set engines when the target has not advanced (review L4)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'idle' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await h.registry.unload(h.projectId)
		expect(await h.fetcher.fetchNow(h.projectId)).toEqual({ fetched: true })
		expect(h.registry.peek(h.projectId)).toBeUndefined()
	})

	it('deletes a pushed backup on abandon even when pushing was never recorded, and sweeps refs left by an interrupted open (review L6)', async () => {
		// 數服務記下幾次備份（push 之後才記）：開的時候一次、寫入之後一次。
		const recorded: string[] = []
		const counting = new Proxy(store, {
			get(target, key, receiver) {
				if (key === 'setBackup') {
					return async (...args: Parameters<ChangeSetStore['setBackup']>) => {
						await target.setBackup(...args)
						if (args[1] !== null) recorded.push(args[0])
					}
				}
				const value = Reflect.get(target, key, receiver) as unknown
				return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
			},
		})
		const h = await harness({ service: { changeSets: async () => counting } })
		const opened = await h.service.open(h.projectId, { title: 'unrecorded' }, h.admin)
		await eventually(() => recorded.length === 1, 'the backup of the opened change set to be recorded')
		await writeMarker(h, opened.id, 'zh-TW')
		await eventually(() => recorded.length === 2, 'the backup of the write to be recorded')
		await backedUp(h, opened.id)
		// 崩潰在 push 之後、記下之前：資料庫沒有這次備份的紀錄。
		await database.db.updateTable('change_sets').set({ backup_digest: null }).where('id', '=', opened.id).execute()
		await h.service.abandon(h.projectId, opened.id, h.admin)
		expect(Object.keys(remoteRefs(h.remote)).filter(ref => ref.includes(opened.id))).toEqual([])
		// 建 ref 之後、建 worktree 和寫資料庫之前崩潰。
		const orphan = '019a0000-0000-7000-8000-0000000000ef'
		git(h.clone, 'update-ref', `refs/specdesk/change-sets/${orphan}`, 'refs/remotes/origin/main')
		await h.fetcher.fetchNow(h.projectId)
		expect(git(h.clone, 'for-each-ref', '--format=%(refname)', 'refs/specdesk/change-sets/')).not.toContain(orphan)
	})

	it('does not delete a remote backup that someone else replaced (lease on the backup this server pushed)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'foreign on abandon' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const foreign = git(h.remote.path, 'commit-tree', `${git(h.remote.path, 'rev-parse', 'main').trim()}^{tree}`, '-m', 'foreign').trim()
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, foreign)
		await quietly(() => h.service.abandon(h.projectId, opened.id, h.admin))
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(foreign)
	})

	it('deletes remote backups inside the project git lock (review L2)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'locked delete' }, h.admin)
		await backedUp(h, opened.id)
		const hold = deferred()
		const blocker = h.gitLock.exclusive(h.projectId, () => hold.promise)
		const deleting = h.service.deleteRemoteBackups(h.projectId)
		await new Promise(resolve => setTimeout(resolve, 300))
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBeDefined()
		hold.resolve()
		await blocker
		expect((await deleting).remaining).toEqual([])
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBeUndefined()
	})

	it('records change set events only while the project lives, locking the project row first (P0-16 lock order and orphan rule)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'deleting' }, h.admin)
		await database.db.updateTable('projects').set({ deleting_at: Date.now() }).where('id', '=', h.projectId).execute()
		try {
			const before = (await database.db.selectFrom('audit_log').select('id').where('project_id', '=', h.projectId).execute()).length
			expect(await refusal(store.setTitle(h.projectId, opened.id, 'late', { kind: 'system' }))).toMatchObject({ code: 'project.not_found' })
			expect(await refusal(store.note(h.projectId, opened.id, 'change_set.worktree_kept', { reason: 'x' }))).toMatchObject({ code: 'project.not_found' })
			expect((await database.db.selectFrom('audit_log').select('id').where('project_id', '=', h.projectId).execute()).length).toBe(before)
			expect((await store.get(h.projectId, opened.id))?.title).toBe('deleting')
		}
		finally {
			await database.db.updateTable('projects').set({ deleting_at: null }).where('id', '=', h.projectId).execute()
		}
	})

	it('refuses HEAD and other non-branch names as targets (review L7)', async () => {
		const h = await harness()
		expect(await refusal(h.service.open(h.projectId, { title: 'x', targetBranch: 'HEAD' }, h.admin))).toMatchObject({ code: 'change_set.invalid_target' })
		expect(await refusal(h.service.open(h.projectId, { title: 'x', targetBranch: 'refs/remotes/origin/main' }, h.admin))).toMatchObject({ code: 'change_set.invalid_target' })
	})

	// ---- 第三輪：第二次獨立審查（23 §3 第 7、8 點、§6 的新〔推得〕，review-p011 的 probes） ----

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

	it('replays a kept worktree against its own base, not onto a stale backup base (23 §6, review M1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'salvage base' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		// 目標分支改了變更集沒碰的檔案，變更集同步過去（這次沒有備份）；之後目標分支又 revert 了。
		pushToRemote(h.remote, workTree => editJson(join(workTree, ...NOTE), (value) => { value.title = 'Upstream B2' }))
		await h.fetcher.fetchNow(h.projectId)
		git(h.remote.workTree, 'revert', '--no-edit', 'HEAD')
		git(h.remote.workTree, 'push', '-q', 'origin', 'main')
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after.changedPaths).toEqual(['workspace.json'])
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		expect(noteTitleAt(h.layout.clone, after.headCommit)).not.toBe('Upstream B2')
	})

	it('keeps writes working after recording a sync fails, and a failed write never shows up (review M2)', async () => {
		const failNext = { on: false }
		const flaky = new Proxy(store, {
			get(target, key, receiver) {
				if (key === 'recordSync') {
					return async (...args: Parameters<ChangeSetStore['recordSync']>) => {
						if (failNext.on) {
							failNext.on = false
							throw new Error('database went away')
						}
						return target.recordSync(...args)
					}
				}
				const value = Reflect.get(target, key, receiver) as unknown
				return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
			},
		})
		const h = await harness({ service: { changeSets: async () => flaky } })
		const opened = await h.service.open(h.projectId, { title: 'sync db failure' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const upstream = pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'moved\n'))
		failNext.on = true
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const written = await writeMarker(h, opened.id, 'ja-JP')
		expect(written.written).toBe(true)
		expect(written.changeSet.baseCommit).toBe(upstream)
		expect(written.changeSet.headCommit).toBe(git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim())
		expect(manifestAt(h.clone, written.changeSet.headCommit)).toMatchObject(partitionNamed('ja-JP'))
	})

	it('fails a write queued across a re-clone cleanly, leaving nothing in the kept worktree (review M2)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'queued' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		let queued: Promise<string> | undefined
		const fetcher = createProjectFetcher({
			projects: async () => projects,
			repositories: async () => repositories,
			dataDirectory: h.home,
			allowLocalRemotes: true,
			gitLock: h.gitLock,
			beforeReclone: async () => {
				queued = writeMarker(h, opened.id, 'ja-JP').then(() => 'written', (error: unknown) => error instanceof ChangeSetError ? error.code : String(error))
				await new Promise(resolve => setTimeout(resolve, 200))
			},
			onRecloned: async (id) => {
				await h.registry.unload(id)
				await h.service.afterReclone(id)
			},
		})
		cleanups.push(() => fetcher.close())
		await rm(join(h.clone, '.git'), { recursive: true, force: true })
		await quietly(async () => { await fetcher.fetchNow(h.projectId) })
		expect(await queued).toBe('change_set.unavailable')
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		if (after.salvagedPath) expect(JSON.parse(await readFile(join(h.layout.root, after.salvagedPath, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(partitionNamed('zh-TW'))
	})

	it('marks the newer content lost when the backup is older than the database\'s head (D208 partial loss, review M6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'stale backup' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		await writeMarker(h, opened.id, 'ja-JP')
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		expect(after.contentLostAt).not.toBeNull()
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.content_lost')
		expect(event?.details).toMatchObject({ source: 'backup', lostReason: 'stale_backup' })
	})

	it('marks content lost when a salvage-only rebuild cannot recreate the unresolved conflicts (D208, review M6)', async () => {
		const h = await harness()
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const opened = await h.service.open(h.projectId, { title: 'conflict, no backup' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('de-DE')) }))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts).toHaveLength(1)
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after.conflicts).toEqual([])
		expect(after.contentLostAt).not.toBeNull()
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.content_lost')
		expect(event?.details).toMatchObject({ source: 'salvage', lostConflicts: ['workspace.json'] })
		// 變更集唯一的內容是衝突的資源，我方的版本找不到，保留的 worktree 也沒有別的差異可以採用：內容整個回到目標分支的版本（D208）。
		const record = (await store.get(h.projectId, opened.id))!
		expect(record.headCommit).toBe(record.baseCommit)
		expect(record.contentResetAt).not.toBeNull()
	})

	it('records the content as reset to the target version when nothing is backed up and the kept worktree adopts nothing (D208, 23 §5.1)', async () => {
		const h = await harness()
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const opened = await h.service.open(h.projectId, { title: 'nothing to salvage' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		// 進行中的寫入者沒有 config.write：clone 壞掉之後，保留的 worktree 的差異照他的權限重新檢查，什麼都採用不了（23 §5 第 5 點）。
		const pm = await member(h.projectId, ['pm'])
		await database.db.updateTable('change_sets').set({ pending_writer: JSON.stringify({ accountId: pm.accountId, via: '', displayName: 'pm', inserted: [] }) }).where('id', '=', opened.id).execute()
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const record = (await store.get(h.projectId, opened.id))!
		expect(record.headCommit).toBe(record.baseCommit)
		expect(record.contentLostAt).not.toBeNull()
		expect(record.contentResetAt).not.toBeNull()
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.content_lost')
		expect(event?.details).toMatchObject({ source: 'salvage', salvaged: false })
	}, 60_000)

	it('treats one unreadable backup ref as invalid without blocking the others (review M5)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'victim' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		// 有 push 權限的人推一個訊息超大（超過 git 輸出的上限）的「備份」。
		const messageFile = join(h.remote.workTree, '..', `huge-${randomBytes(4).toString('hex')}.txt`)
		writeFileSync(messageFile, `${'x'.repeat(65 * 1024 * 1024)}\n`)
		const junk = git(h.remote.path, 'commit-tree', git(h.remote.path, 'rev-parse', 'main^{tree}').trim(), '-F', messageFile).trim()
		await rm(messageFile, { force: true })
		const junkId = '019a0000-0000-7000-8000-0000000000ff'
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${junkId}`, junk)
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const victim = await h.service.get(h.projectId, opened.id, h.admin)
		expect(victim).toMatchObject({ available: true })
		expect(manifestAt(h.layout.clone, victim.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		const backups = await quietly(() => h.service.listBackups(h.projectId, h.admin))
		expect(backups.find(item => item.id === junkId)).toMatchObject({ status: 'invalid' })
		expect(backups.find(item => item.id === opened.id)).toMatchObject({ status: 'open' })
		// 列完之後暫時 fetch 下來的 ref 刪掉。
		expect(git(h.layout.clone, 'for-each-ref', 'refs/specdesk/remote-backups/')).toBe('')
	}, 120_000)

	it('does not roll the database back when the data directory comes from an older snapshot; rebuilds from the backup instead (23 §6, review M3)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'snapshot' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.close()
		const snapshot = join(base, `snap-${randomBytes(4).toString('hex')}`)
		await cp(h.home, snapshot, { recursive: true, verbatimSymlinks: true })
		const h2 = await reopen(h)
		const newer = await writeMarker(h2, opened.id, 'ja-JP')
		const newerBackup = await backedUp(h2, opened.id)
		await h2.close()
		await rm(h.home, { recursive: true, force: true })
		await cp(snapshot, h.home, { recursive: true, verbatimSymlinks: true })
		const h3 = await reopen(h)
		expect(await quietly(() => refusal(h3.service.read(h3.projectId, opened.id, h3.admin, async reader => partitionNameOf((await reader.workspace.read('workspace'))!.resource))))).toMatchObject({ code: 'change_set.unavailable' })
		expect((await store.get(h.projectId, opened.id))?.headCommit).toBe(newer.changeSet.headCommit)
		await quietly(async () => { await h3.fetcher.fetchNow(h3.projectId) })
		const rebuilt = await h3.service.get(h3.projectId, opened.id, h3.admin)
		expect(rebuilt).toMatchObject({ available: true, contentLostAt: null })
		expect(manifestAt(h3.layout.clone, rebuilt.headCommit)).toMatchObject(partitionNamed('ja-JP'))
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId })).map(item => item.action)).toContain('change_set.local_stale')
		// 之後的備份是新備份的後代，沒有分歧。
		await writeMarker(h3, opened.id, 'ko-KR')
		const next = await backedUp(h3, opened.id)
		git(h.remote.path, 'merge-base', '--is-ancestor', newerBackup, next)
		expect(rebuilt.backup.divergedAt).toBeNull()
	}, 60_000)

	it('lets a fetch inside the change set lock finish, skipping the locked change set until later (P0-13, review M7)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'merge lock' }, h.admin)
		const upstream = pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'moved\n'))
		const outcome = await Promise.race([
			h.service.withChangeSetLock(h.projectId, opened.id, async () => {
				await h.fetcher.fetchNow(h.projectId)
				// 鎖裡同步用 syncHeld。
				return (await h.service.syncHeld(h.projectId, opened.id, { kind: 'system' })).baseCommit
			}),
			new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 5000)),
		])
		expect(outcome).toBe(upstream)
		// 鎖外的 fetch 也照常同步被跳過的變更集。
		const second = pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'moved again\n'))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).baseCommit).toBe(second)
	})

	it('keeps the Git data of change sets missing from the database aside instead of deleting it (23 §6, review L3)', async () => {
		const h = await harness()
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const opened = await h.service.open(h.projectId, { title: 'newer than the db' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const head = git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', opened.id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', opened.id).execute()
		await h.fetcher.fetchNow(h.projectId)
		expect(existsSync(join(h.layout.worktrees, opened.id))).toBe(false)
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.worktree_kept')
		expect(event?.details).toMatchObject({ reason: 'not in the database', head })
		expect(String(event!.details!.keptRef)).toMatch(new RegExp(`^refs/specdesk/orphans/${opened.id}/\\d+-[0-9a-f]{6}/head$`, 'u'))
		expect(git(h.clone, 'rev-parse', String(event!.details!.keptRef)).trim()).toBe(head)
		const keptAt = event!.details!.keptAt as string
		expect(keptAt).toMatch(/^salvage\/orphan-/u)
		expect(JSON.parse(await readFile(join(h.layout.root, keptAt, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(partitionNamed('zh-TW'))
	})

	it('does not adopt a remote backup this server never pushed: flags it, marks the content lost, and lets a person back up again (23 §3.7, review M4)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'hijack' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const hijack = pushCraftedBackup(h.remote, opened.id, opened.baseCommit, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('fr-FR')) }), ['Specdesk-Created-By: X <account:x>', 'Specdesk-Title: hijack'])
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.layout.clone, after.headCommit)).not.toMatchObject(partitionNamed('fr-FR'))
		expect(after.contentLostAt).not.toBeNull()
		expect(after.backup.divergedAt).not.toBeNull()
		const actions = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).filter(item => item.action === 'change_set.backup_diverged')
		expect(actions[0]?.details).toMatchObject({ reason: 'foreign', remoteCommit: hijack })
		// 備份停住：寫入之後不推。
		await writeMarker(h, opened.id, 'ja-JP')
		await new Promise(resolve => setTimeout(resolve, 300))
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(hijack)
		// 由建立者決定用本機的內容重新備份（明確覆蓋）。
		const rebacked = await h.service.rebackup(h.projectId, opened.id, h.admin)
		expect(rebacked.backup.divergedAt).toBeNull()
		const pushed = remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]!
		expect(pushed).not.toBe(hijack)
		expect(manifestAt(h.remote.path, pushed)).toMatchObject(partitionNamed('ja-JP'))
	})

	it('stops backing up after a divergence until the creator or changeset.merge decides to back up again (23 §3.7)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'diverged' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const foreign = git(h.remote.path, 'commit-tree', `${git(h.remote.path, 'rev-parse', 'main').trim()}^{tree}`, '-m', 'foreign').trim()
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, foreign)
		await quietly(async () => {
			await writeMarker(h, opened.id, 'ja-JP')
			await eventually(async () => (await h.service.get(h.projectId, opened.id, h.admin)).backup.divergedAt !== null, 'the divergence to be flagged')
		})
		// 分歧之後不再嘗試推（不只是推了被拒絕）：正要推的備份不變。
		const pendingAtDivergence = (await store.get(h.projectId, opened.id))?.backupPendingCommit
		await writeMarker(h, opened.id, 'ko-KR')
		await new Promise(resolve => setTimeout(resolve, 300))
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(foreign)
		expect((await store.get(h.projectId, opened.id))?.backupPendingCommit).toBe(pendingAtDivergence)
		const ux = await member(h.projectId, ['ux'])
		expect(await refusal(h.service.rebackup(h.projectId, opened.id, ux))).toMatchObject({ code: 'auth.scope_denied' })
		const release = await member(h.projectId, ['release'])
		expect((await h.service.rebackup(h.projectId, opened.id, release)).backup.divergedAt).toBeNull()
		expect(manifestAt(h.remote.path, remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]!)).toMatchObject(partitionNamed('ko-KR'))
		expect(await refusal(h.service.rebackup(h.projectId, opened.id, h.admin))).toMatchObject({ code: 'change_set.backup_not_diverged' })
		// 之後照常備份。
		await writeMarker(h, opened.id, 'fr-FR')
		await backedUp(h, opened.id)
	})

	it('restores only conflicts whose ours commit is a parent of the backup, records the dropped ones, and lets file conflicts accept the target (23 §3.7, §4.2)', async () => {
		const h = await harness()
		const id = '019a0000-0000-7000-8000-0000000000c1'
		const baseCommit = git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()
		// 衝突的我方版本指向不是這個備份 parent 的 commit，而且備份帶一個引擎不認得的檔案。
		const unrelated = git(h.remote.path, 'commit-tree', `${baseCommit}^{tree}`, '-m', 'unrelated').trim()
		pushCraftedBackup(h.remote, id, baseCommit, workTree => writeFileSync(join(workTree, '.specdesk', 'notes.txt'), 'mine\n'), [`Specdesk-Created-By: Person <account:${h.admin.accountId}>`, 'Specdesk-Title: crafted', `Specdesk-Conflict: ${unrelated} workspace.json`])
		const restored = await h.service.restoreBackup(h.projectId, id, h.admin)
		expect(restored.conflicts).toEqual([])
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.restored' && item.target?.id === id)
		expect(event?.details).toMatchObject({ droppedConflicts: ['workspace.json'] })
		// 目標分支也改了那個檔案：衝突的資源是 `file`，照樣能採用目標的版本。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, '.specdesk', 'notes.txt'), 'theirs\n'))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, id, h.admin)).conflicts).toEqual([{ path: 'notes.txt', kind: 'file', key: 'notes.txt' }])
		const accepted = await h.service.acceptTarget(h.projectId, id, { path: 'notes.txt' }, h.admin)
		expect(accepted.conflicts).toEqual([])
		expect(git(h.clone, 'show', `${accepted.headCommit}:.specdesk/notes.txt`)).toBe('theirs\n')
	})

	it('makes the restorer the creator when the backup\'s creator has an account but is not a member of this project (23 §3.7)', async () => {
		const h = await harness()
		const outsider = await account()
		const id = '019a0000-0000-7000-8000-0000000000c2'
		const baseCommit = git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()
		pushCraftedBackup(h.remote, id, baseCommit, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('fr-FR')) }), [`Specdesk-Created-By: Outsider <account:${outsider.accountId}>`, 'Specdesk-Title: outsider'])
		const restored = await h.service.restoreBackup(h.projectId, id, h.admin)
		expect(restored.createdBy).toMatchObject({ accountId: h.admin.accountId })
	})

	it('lists the backup of an abandoned change set as closed and never restores it (D87)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'abandoned' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const backup = await backedUp(h, opened.id)
		await h.service.abandon(h.projectId, opened.id, h.admin)
		// 遠端的備份又出現（例如刪除失敗之後有人推回去）。
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, backup)
		const listed = await h.service.listBackups(h.projectId, h.admin)
		expect(listed.find(item => item.id === opened.id)).toMatchObject({ status: 'closed' })
		expect(await refusal(h.service.restoreBackup(h.projectId, opened.id, h.admin))).toMatchObject({ code: 'change_set.exists' })
	})

	it('never resurrects an abandoned change set from a rebuild, and keeps an invalid worktree aside with a record (review lows)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'race' }, h.admin)
		await h.service.abandon(h.projectId, opened.id, h.admin)
		expect(await refusal(store.recordRebuilt(h.projectId, opened.id, { baseCommit: opened.baseCommit, headCommit: opened.headCommit, source: 'none', contentLost: true, lostReason: 'no_backup', conflicts: [], syncCount: 0, ignoredPaths: [], droppedConflicts: [], salvagedPath: null, salvaged: false, backupCommit: null, backupSequence: null, foreignBackup: null }))).toMatchObject({ code: 'change_set.closed' })
		expect((await store.get(h.projectId, opened.id))?.state).toBe('abandoned')

		const live = await h.service.open(h.projectId, { title: 'invalid worktree' }, h.admin)
		await writeMarker(h, live.id, 'zh-TW')
		await h.registry.unload(h.projectId)
		// worktree 目錄還在，但已經不是有效的 worktree（`.git` 指向的地方不見了）。
		await writeFile(join(h.layout.worktrees, live.id, '.git'), 'gitdir: /nonexistent\n')
		await writeMarker(h, live.id, 'ja-JP')
		const detail = await h.service.get(h.projectId, live.id, h.admin)
		expect(detail.salvagedPath).toMatch(/^salvage\//u)
		expect((await listAudit(database.db, { scope: 'project', projectId: h.projectId })).map(item => item.action)).toContain('change_set.worktree_kept')
	})

	it('does not rebuild change sets after a re-clone while the project is archived (29 §8, review lows)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'archived reclone' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry: h.registry, dataDirectory: h.home, writeGate: h.writeGate })
		await lifecycle.archive(h.projectId, await member(h.projectId, ['project-admin']))
		// 變更集在 clone 裡的 Git 資料不見了（例如資料目錄遺失後重新 clone），但專案封存中。
		git(h.clone, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		await rm(h.layout.worktrees, { recursive: true, force: true })
		await h.service.afterReclone(h.projectId)
		expect(existsSync(join(h.layout.worktrees, opened.id))).toBe(false)
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/change-sets/${opened.id}`)).toBe('')
	})

	it('refuses a write whose cached worktree was replaced underneath, without leaving content in it (review M2)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'replaced worktree' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		// 引擎還快取著，worktree 在 clone 裡的紀錄卻不見了（例如 clone 在排隊時被換掉）。
		await rm(join(h.clone, '.git', 'worktrees', opened.id), { recursive: true, force: true })
		expect(await quietly(() => refusal(writeMarker(h, opened.id, 'ja-JP')))).toMatchObject({ code: 'change_set.unavailable' })
		expect(JSON.parse(await readFile(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(partitionNamed('zh-TW'))
	})

	// ---- 第三輪 review（D209、23 §3 第 7 點「備份的來源」、§5 第 5 點的推得規則）----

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

	it('backs up again only over the commit seen when the divergence was flagged, and flags it again when the remote moved since (D209)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'lease' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const ref = `refs/specdesk/change-sets/${opened.id}`
		const first = remoteCommitTree(h, 'foreign one')
		git(h.remote.path, 'update-ref', ref, first)
		await quietly(async () => {
			await writeMarker(h, opened.id, 'ja-JP')
			await eventually(async () => (await h.service.get(h.projectId, opened.id, h.admin)).backup.divergedAt !== null, 'the divergence')
		})
		expect((await h.service.get(h.projectId, opened.id, h.admin)).backup.divergedCommit).toBe(first)
		// 標出分歧之後，有人在遠端推了更新的內容。
		const second = remoteCommitTree(h, 'foreign two', first)
		git(h.remote.path, 'update-ref', ref, second)
		expect(await quietly(() => refusal(h.service.rebackup(h.projectId, opened.id, h.admin)))).toMatchObject({ code: 'change_set.backup_changed' })
		expect(remoteRefs(h.remote)[ref]).toBe(second)
		const flagged = await h.service.get(h.projectId, opened.id, h.admin)
		expect(flagged.backup).toMatchObject({ divergedCommit: second })
		expect(flagged.backup.divergedAt).not.toBeNull()
		expect((await auditOf(h.projectId, 'change_set.backup_diverged')).map(item => item.details?.remoteCommit)).toContain(second)
		// 看過新的 commit 之後再決定一次：這次覆蓋的是它。
		await h.service.rebackup(h.projectId, opened.id, h.admin)
		expect(remoteRefs(h.remote)[ref]).not.toBe(second)
		expect(parseBackupMessage(git(h.remote.path, 'show', '-s', '--format=%B', remoteRefs(h.remote)[ref]!))?.changeSetId).toBe(opened.id)
		expect((await auditOf(h.projectId, 'change_set.backup_overwritten'))[0]?.details?.replaced).toBe(second)
	})

	// ---- #60：hook 的輸出不影響分歧和刪除成功的判斷 ----

	/**
	 * 在遠端裝 pre-receive hook：印出 `lines`（經過 sideband，git 加上 `remote: `）之後拒絕。回傳 hook 跑過的次數和拿掉 hook 的函式。
	 */
	async function misleadingHook(h: Harness, lines: readonly string[]): Promise<Readonly<{ runs: () => number; remove: () => Promise<void> }>> {
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		const counter = join(h.remote.path, `hook-runs-${randomBytes(4).toString('hex')}`)
		const quoted = lines.map(line => `printf '%s\\n' '${line.replaceAll('\'', '\'\\\'\'')}' >&2`)
		await writeFile(hook, ['#!/bin/sh', `echo run >> '${counter}'`, ...quoted, 'exit 1', ''].join('\n'), { mode: 0o755 })
		return {
			runs: () => existsSync(counter) ? readFileSync(counter, 'utf8').split('\n').filter(line => line !== '').length : 0,
			remove: () => rm(hook),
		}
	}

	it('does not flag a backup as diverged when a pre-receive hook prints git\'s divergence wording and refuses the push (#60, 23 §3.7)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'hook says diverged' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const first = await backedUp(h, opened.id)
		const ref = `refs/specdesk/change-sets/${opened.id}`
		const hook = await misleadingHook(h, [` ! [rejected]        ${ref} -> ${ref} (non-fast-forward)`, 'hint: Updates were rejected because the remote contains work that you do not have locally (fetch first) (stale info)'])
		await quietly(async () => {
			await writeMarker(h, opened.id, 'ja-JP')
			// 被拒之後照樣重試（不是分歧，不停止備份）；判斷錯成分歧時不會重試，這裡改看分歧的標記，不用等到逾時。
			await eventually(async () => hook.runs() >= 2 || (await h.service.get(h.projectId, opened.id, h.admin)).backup.divergedAt !== null, 'the refused backup to be retried')
		})
		expect((await h.service.get(h.projectId, opened.id, h.admin)).backup.divergedAt).toBeNull()
		expect(await auditOf(h.projectId, 'change_set.backup_diverged')).toEqual([])
		expect(remoteRefs(h.remote)[ref]).toBe(first)
		// hook 拿掉之後，重試把最新的備份推上去。
		await hook.remove()
		expect(await backedUp(h, opened.id)).not.toBe(first)
	})

	it('does not report the remote backup as changed again when a hook prints git\'s divergence wording and refuses the overwrite (#60, D209)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'hook says changed' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const ref = `refs/specdesk/change-sets/${opened.id}`
		const foreign = remoteCommitTree(h, 'foreign')
		git(h.remote.path, 'update-ref', ref, foreign)
		await quietly(async () => {
			await writeMarker(h, opened.id, 'ja-JP')
			await eventually(async () => (await h.service.get(h.projectId, opened.id, h.admin)).backup.divergedAt !== null, 'the divergence')
		})
		const flagged = (await auditOf(h.projectId, 'change_set.backup_diverged')).length
		const hook = await misleadingHook(h, [` ! [rejected]        ${foreign} -> ${ref} (stale info)`, 'non-fast-forward (fetch first)'])
		expect(await quietly(() => refusal(h.service.rebackup(h.projectId, opened.id, h.admin)))).toMatchObject({ code: 'change_set.git_failed' })
		expect(hook.runs()).toBe(1)
		expect(remoteRefs(h.remote)[ref]).toBe(foreign)
		expect(await auditOf(h.projectId, 'change_set.backup_diverged')).toHaveLength(flagged)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).backup.divergedCommit).toBe(foreign)
		// hook 拿掉之後，同一個決定照樣覆蓋得了。
		await hook.remove()
		await h.service.rebackup(h.projectId, opened.id, h.admin)
		expect(remoteRefs(h.remote)[ref]).not.toBe(foreign)
		expect((await auditOf(h.projectId, 'change_set.backup_overwritten'))[0]?.details?.replaced).toBe(foreign)
	})

	it('keeps retrying to delete an abandoned backup when a hook prints "remote ref does not exist" and refuses the delete (#60, 23 §3.7, D87)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'hook says deleted' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const pushed = await backedUp(h, opened.id)
		const ref = `refs/specdesk/change-sets/${opened.id}`
		const hook = await misleadingHook(h, [`error: unable to delete '${ref}': remote ref does not exist`, 'remote ref does not exist'])
		await quietly(() => h.service.abandon(h.projectId, opened.id, h.admin))
		expect(hook.runs()).toBe(1)
		// 刪除沒有成功：遠端的備份還在，資料庫也還記得，之後才會再刪。
		expect(remoteRefs(h.remote)[ref]).toBe(pushed)
		expect((await store.get(h.projectId, opened.id))?.backupCommit).toBe(pushed)
		await hook.remove()
		await quietly(async () => {
			await h.fetcher.fetchNow(h.projectId)
			await eventually(() => remoteRefs(h.remote)[ref] === undefined, 'the backup deleted at a later fetch')
		})
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === null, 'the backup record cleared')
	})

	it('never deletes a foreign backup when abandoning, even after the data directory was lost (D209)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'foreign abandon' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const foreign = pushCraftedBackup(h.remote, opened.id, opened.baseCommit, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('fr-FR')) }), ['Specdesk-Created-By: X <account:x>', 'Specdesk-Title: foreign'])
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		expect((await h.service.get(h.projectId, opened.id, h.admin)).backup.divergedCommit).toBe(foreign)
		await quietly(() => h.service.abandon(h.projectId, opened.id, h.admin))
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(foreign)
		// 不再重試：之後的 fetch 也不刪。
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(foreign)
	})

	it('flags malformed and oversized foreign backups as foreign by their commit, instead of leaving the change set unavailable (23 §3.7)', async () => {
		const h = await harness()
		const malformed = await h.service.open(h.projectId, { title: 'malformed' }, h.admin)
		const oversized = await h.service.open(h.projectId, { title: 'oversized' }, h.admin)
		await writeMarker(h, malformed.id, 'zh-TW')
		await writeMarker(h, oversized.id, 'zh-TW')
		await backedUp(h, malformed.id)
		await backedUp(h, oversized.id)
		const garbage = remoteCommitTree(h, 'no trailers')
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${malformed.id}`, garbage)
		const big = join(base, `big-${randomBytes(4).toString('hex')}.txt`)
		await writeFile(big, `${'x'.repeat(1024 * 1024 + 16)}\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set-backup\nSpecdesk-Change-Set: ${oversized.id}\n`)
		const huge = git(h.remote.path, 'commit-tree', `${git(h.remote.path, 'rev-parse', 'main').trim()}^{tree}`, '-F', big).trim()
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${oversized.id}`, huge)
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		for (const [opened, commit] of [[malformed, garbage], [oversized, huge]] as const) {
			const after = await h.service.get(h.projectId, opened.id, h.admin)
			expect(after.available).toBe(true)
			expect(after.contentLostAt).not.toBeNull()
			expect(after.backup.divergedCommit).toBe(commit)
		}
		expect((await auditOf(h.projectId, 'change_set.content_lost')).map(item => item.details?.lostReason)).toEqual(['foreign_backup', 'foreign_backup'])
		await writeMarker(h, malformed.id, 'ja-JP')
		await h.service.rebackup(h.projectId, malformed.id, h.admin)
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${malformed.id}`]).not.toBe(garbage)
	}, 30_000)

	it('does not mark a change set whose head only moved by a conflict-free sync after its backup as content lost (D208, D182)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'sync only' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		// 同步之後的備份沒推上去（備份關閉，或在延遲內崩潰）。
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'upstream moved\n'))
		await h.fetcher.fetchNow(h.projectId)
		const synced = await h.service.get(h.projectId, opened.id, h.admin)
		expect(synced.baseCommit).not.toBe(opened.baseCommit)
		await database.db.updateTable('project_repositories').set({ change_set_backups: 1 }).where('project_id', '=', h.projectId).execute()
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after.contentLostAt).toBeNull()
		expect(await auditOf(h.projectId, 'change_set.content_lost')).toEqual([])
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('zh-TW'))
	})

	it('moves a stale worktree aside with its uncommitted files before forgetting it, and records where (23 §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'stale aside' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.close()
		const snapshot = join(base, `snap-${randomBytes(4).toString('hex')}`)
		await cp(h.home, snapshot, { recursive: true, verbatimSymlinks: true })
		const h2 = await reopen(h)
		await writeMarker(h2, opened.id, 'ja-JP')
		await backedUp(h2, opened.id)
		await h2.close()
		await rm(h.home, { recursive: true, force: true })
		await cp(snapshot, h.home, { recursive: true, verbatimSymlinks: true })
		await writeFile(join(h.layout.worktrees, opened.id, '.specdesk', 'note-uncommitted.txt'), 'only here\n')
		const h3 = await reopen(h)
		expect(await quietly(() => refusal(h3.service.read(h3.projectId, opened.id, h3.admin, async () => 1)))).toMatchObject({ code: 'change_set.unavailable' })
		const event = (await auditOf(h.projectId, 'change_set.local_stale'))[0]
		expect(event?.details?.keptAt).toMatch(/^salvage\/stale-/u)
		expect(readFileSync(join(h.layout.root, String(event!.details?.keptAt), '.specdesk', 'note-uncommitted.txt'), 'utf8')).toBe('only here\n')
		expect((await h3.service.get(h3.projectId, opened.id, h3.admin)).salvagedPath).toBe(event!.details?.keptAt)
	}, 60_000)

	it('keeps a newer local ref and worktree of the same ID aside when restoring a backup, instead of overwriting them (23 §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'restore over local' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const newer = await writeMarker(h, opened.id, 'ja-JP')
		await database.db.updateTable('project_repositories').set({ change_set_backups: 1 }).where('project_id', '=', h.projectId).execute()
		// 資料庫來自比較舊、還沒有這個變更集的備份。
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', opened.id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', opened.id).execute()
		await h.close()
		const h2 = await reopen(h)
		const restored = await h2.service.restoreBackup(h2.projectId, opened.id, h2.admin)
		const containing = git(h.clone, 'for-each-ref', '--contains', newer.changeSet.headCommit, '--format=%(refname)').trim().split('\n')
		expect(containing.some(ref => ref.startsWith(`refs/specdesk/orphans/${opened.id}/`))).toBe(true)
		const kept = (await auditOf(h.projectId, 'change_set.worktree_kept'))[0]
		expect(kept?.details).toMatchObject({ head: newer.changeSet.headCommit })
		expect(restored.salvagedPath).toMatch(/^salvage\/orphan-/u)
		expect(JSON.parse(readFileSync(join(h.layout.root, restored.salvagedPath!, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(partitionNamed('ja-JP'))
		expect(manifestAt(h.layout.clone, restored.headCommit)).toMatchObject(partitionNamed('zh-TW'))
	})

	it('does not adopt uncommitted changes of an unknown writer from a broken clone\'s kept worktree; keeps and records them (23 §5.5)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'salvage unknown writer' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.registry.unload(h.projectId)
		editJson(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('fr-FR')) })
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		expect(after.salvagedPath).toMatch(/^salvage\//u)
		expect(JSON.parse(readFileSync(join(h.layout.root, after.salvagedPath!, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(partitionNamed('fr-FR'))
		const discarded = (await auditOf(h.projectId, 'change_set.recovered')).find(item => item.details?.discarded === true)
		expect(discarded?.details).toMatchObject({ reason: 'unknown_writer', paths: ['workspace.json'] })
	})

	it('adopts a kept worktree\'s uncommitted changes when the interrupted writer may still write them, after recovering its journal first (23 §5.5)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'salvage writer' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.registry.unload(h.projectId)
		const worktree = join(h.layout.worktrees, opened.id)
		const pending = JSON.stringify({ accountId: h.admin.accountId, via: '', displayName: 'admin', inserted: [] })
		await database.db.updateTable('change_sets').set({ pending_writer: pending }).where('id', '=', opened.id).execute()
		// 引擎寫完沒 commit 的變更：測試用 note 改了標題（寫入者有 config.write）。
		editJson(join(worktree, ...NOTE), (value) => { value.title = 'renamed while crashing' })
		// 對不到任何分類的檔案一律不採用（fail closed）。
		await writeFile(join(worktree, '.specdesk', 'stray.txt'), 'no category\n')
		// 另一筆交易寫到一半（有 APPLYING、沒有 COMMITTED）：復原會把 workspace.json 還原，不能被當成沒有 commit 的變更採用。
		const original = readFileSync(join(worktree, '.specdesk', 'workspace.json'))
		const state = resolveStorageStatePlacement({ worktreeRoot: worktree, workspacePath: '.specdesk', dataDirectory: h.layout.root }).stateDirectory
		const transaction = join(state, 'transactions', '0190a000-0000-4000-8000-000000000001')
		await mkdir(join(transaction, 'backup'), { recursive: true })
		await writeFile(join(transaction, 'backup', 'workspace.json'), original)
		await writeFile(join(transaction, 'journal.json'), JSON.stringify({ format: 'specdesk-storage-journal/1', layout: 'v1', workspacePath: '.specdesk', entries: [{ path: 'workspace.json', existed: true }] }))
		await writeFile(join(transaction, 'APPLYING'), '')
		editJson(join(worktree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('fr-FR')) })
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		expect(noteTitleAt(h.layout.clone, after.headCommit)).toBe('renamed while crashing')
		expect(after.authors.find(author => author.accountId === h.admin.accountId)?.categories).toContain('config')
		expect(git(h.layout.clone, 'ls-tree', '--name-only', after.headCommit, '.specdesk/')).not.toContain('stray.txt')
		expect((await auditOf(h.projectId, 'change_set.recovered')).filter(item => item.details?.discarded === true).map(item => item.details)).toEqual([expect.objectContaining({ reason: 'unknown_resource', paths: ['stray.txt'] })])
	})

	it('does not deadlock a write that repairs drift inside the git lock with a queued re-clone, and repairs drift of cached engines after a fetch (review D6)', async () => {
		const gate = { armed: false, calls: 0, hit: deferred(), release: deferred() }
		class SlowStore extends ChangeSetStore {
			override async get(projectId: string, id: string) {
				if (gate.armed) {
					gate.calls += 1
					// write()：requireChangeSet（1）→ 快取的引擎 → git 鎖 → assertWritable 的 requireChangeSet（2）
					if (gate.calls === 2) {
						gate.hit.resolve()
						await gate.release.promise
					}
				}
				return super.get(projectId, id)
			}
		}
		const slow = new SlowStore({ db: database.db })
		const h = await harness({ service: { changeSets: async () => slow } })
		const opened = await h.service.open(h.projectId, { title: 'nested lock' }, h.admin)
		const first = await writeMarker(h, opened.id, 'zh-TW')
		// 引擎還快取著，資料庫的 head 落後 ref（例如資料庫的 commit 回報失敗）。
		await database.db.updateTable('change_sets').set({ head_commit: opened.headCommit }).where('id', '=', opened.id).execute()
		gate.armed = true
		const writing = writeMarker(h, opened.id, 'ja-JP')
		await gate.hit.promise
		const recloned = h.gitLock.exclusive(h.projectId, async () => 'recloned')
		gate.release.resolve()
		const outcome = await Promise.race([Promise.all([writing, recloned]), new Promise<'deadlock'>(resolve => setTimeout(() => resolve('deadlock'), 10_000))])
		expect(outcome).not.toBe('deadlock')
		gate.armed = false
		const [written] = outcome as [Awaited<typeof writing>, string]
		expect(written.changeSet.writeSequence).toBe(first.changeSet.writeSequence + 2)
		// 快取的引擎：fetch 之後的修補照樣補齊資料庫。
		const ref = git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()
		await database.db.updateTable('change_sets').set({ head_commit: first.changeSet.headCommit }).where('id', '=', opened.id).execute()
		await h.fetcher.fetchNow(h.projectId)
		expect((await store.get(h.projectId, opened.id))?.headCommit).toBe(ref)
		// P0-13 的 merge（syncHeld）也一樣。
		await database.db.updateTable('change_sets').set({ head_commit: first.changeSet.headCommit }).where('id', '=', opened.id).execute()
		const held = await h.service.withChangeSetLock(h.projectId, opened.id, () => h.writeGate.shared(h.projectId, () => h.service.syncHeld(h.projectId, opened.id, { kind: 'system' })))
		expect(held.headCommit).toBe(ref)
	}, 30_000)

	it('adopts its own newer backup when the database is older than the remote and the data directory is lost (23 §3.7, §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'older database' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const old = (await database.db.selectFrom('change_sets').selectAll().where('id', '=', opened.id).executeTakeFirst())!
		await writeMarker(h, opened.id, 'ja-JP')
		const newer = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === newer, 'the newer backup to be recorded')
		await h.close()
		await database.db.updateTable('change_sets').set({ head_commit: old.head_commit, base_commit: old.base_commit, write_sequence: old.write_sequence, backup_commit: old.backup_commit, backup_sequence: old.backup_sequence, backup_pending_commit: old.backup_pending_commit, backup_pending_sequence: old.backup_pending_sequence, backup_digest: old.backup_digest }).where('id', '=', opened.id).execute()
		await rm(h.layout.root, { recursive: true, force: true })
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
		expect(after.contentLostAt).toBeNull()
		expect(after.backup.divergedAt).toBeNull()
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('ja-JP'))
	})

	it('adopts its own newer backup over a consistent older snapshot of the database and data directory, keeping the stale local write aside (23 §3.7, §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'older snapshot' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.close()
		const snapshot = join(base, `snap-${randomBytes(4).toString('hex')}`)
		await cp(h.home, snapshot, { recursive: true, verbatimSymlinks: true })
		const old = (await database.db.selectFrom('change_sets').selectAll().where('id', '=', opened.id).executeTakeFirst())!
		const h2 = await reopen(h)
		await writeMarker(h2, opened.id, 'ja-JP')
		const newer = await backedUp(h2, opened.id)
		await h2.close()
		// 資料目錄和資料庫都回到同一個比較舊的時間點。
		await rm(h.home, { recursive: true, force: true })
		await cp(snapshot, h.home, { recursive: true, verbatimSymlinks: true })
		await database.db.updateTable('change_sets').set({ head_commit: old.head_commit, base_commit: old.base_commit, write_sequence: old.write_sequence, backup_commit: old.backup_commit, backup_sequence: old.backup_sequence, backup_pending_commit: old.backup_pending_commit, backup_pending_sequence: old.backup_pending_sequence, backup_digest: old.backup_digest, backed_up_at: old.backed_up_at }).where('id', '=', opened.id).execute()
		const h3 = await reopen(h)
		const stale = await quietly(() => writeMarker(h3, opened.id, 'ko-KR'))
		await quietly(() => eventually(async () => (await auditOf(h.projectId, 'change_set.local_stale')).length > 0 && (await auditOf(h.projectId, 'change_set.content_lost')).length > 0, 'the rebuild from the newer backup', 15_000))
		const after = await h3.service.get(h3.projectId, opened.id, h3.admin)
		expect(after.backup.divergedAt).toBeNull()
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('ja-JP'))
		// 過時的資料上寫的那一次沒有默默蓋掉，也沒有丟掉：留在旁邊，標成內容丟失。
		expect(after.contentLostAt).not.toBeNull()
		const event = (await auditOf(h.projectId, 'change_set.local_stale'))[0]!
		expect(event.details).toMatchObject({ reason: 'newer_own_backup', remoteCommit: newer, localHead: stale.changeSet.headCommit })
		expect(git(h.clone, 'rev-parse', String(event.details?.keptRef)).trim()).toBe(stale.changeSet.headCommit)
		await eventually(() => remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`] !== newer, 'the next backup')
		expect(isAncestorIn(h.remote.path, newer, remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]!)).toBe(true)
	}, 60_000)

	it('keeps rebuilds and backups out of an archive in progress (29 §8, review D9)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'archive race' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const backup = await backedUp(h, opened.id)
		git(h.clone, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		await rm(h.layout.worktrees, { recursive: true, force: true })
		const admin = await member(h.projectId, ['project-admin'])
		// 另一個變更集的延遲備份也排在封存後面：封存之後不推。
		const other = await h.service.open(h.projectId, { title: 'archive race backup' }, h.admin)
		await writeMarker(h, other.id, 'zh-TW')
		const otherBackup = await backedUp(h, other.id)
		await writeMarker(h, other.id, 'ja-JP')
		// 重建在封存的獨占區段（`lifecycle.ts`：寫入閘門的 exclusive 裡寫進資料庫）進行時開始。
		const holding = deferred()
		const entered = deferred()
		const archiving = h.writeGate.exclusive(h.projectId, async () => {
			entered.resolve()
			await holding.promise
			await projects.archive(h.projectId, admin, { unarchivedThreads: [], archiveMergeError: null })
		})
		await entered.promise
		const rebuilding = h.service.afterReclone(h.projectId)
		await new Promise(resolve => setTimeout(resolve, 300))
		holding.resolve()
		await archiving
		await rebuilding
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/change-sets/${opened.id}`)).toBe('')
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(backup)
		await new Promise(resolve => setTimeout(resolve, 200))
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${other.id}`]).toBe(otherBackup)
	})

	it('does not lose track of a pending backup that landed when a later push fails (review D10)', async () => {
		let failSetBackup = true
		const flaky = new Proxy(store, {
			get(target, key, receiver) {
				if (key === 'setBackup') {
					return async (...args: Parameters<ChangeSetStore['setBackup']>) => {
						if (failSetBackup && args[1] !== null) {
							failSetBackup = false
							throw new Error('database hiccup after the push')
						}
						await target.setBackup(...args)
					}
				}
				const value = Reflect.get(target, key, receiver) as unknown
				return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
			},
		})
		const h = await harness({ service: { changeSets: async () => flaky } })
		// 開的時候的第一個備份推上去了，但沒記下（只剩 pending）。
		const opened = await quietly(() => h.service.open(h.projectId, { title: 'pending landed' }, h.admin))
		const ref = `refs/specdesk/change-sets/${opened.id}`
		await eventually(() => remoteRefs(h.remote)[ref] !== undefined && !failSetBackup, 'the first backup')
		const landed = remoteRefs(h.remote)[ref]!
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupPendingCommit === landed, 'the pending backup')
		expect((await store.get(h.projectId, opened.id))?.backupCommit).toBeNull()
		// 之後的 push 都被遠端拒絕（不是分歧）。
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
		await quietly(async () => {
			await writeMarker(h, opened.id, 'zh-TW')
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === landed, 'the landed backup to be recognized')
		})
		expect((await store.get(h.projectId, opened.id))?.backupPendingCommit).not.toBe(landed)
		await rm(hook)
		await h.close()
		await rm(h.layout.root, { recursive: true, force: true })
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
		expect(after.backup.divergedAt).toBeNull()
		expect(await auditOf(h.projectId, 'change_set.backup_diverged')).toEqual([])
	})

	it('lists at most the newest backups in one shallow batch outside the clone and reports the rest as skipped (review D11)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'listed' }, h.admin)
		const commit = await backedUp(h, opened.id)
		const ids = Array.from({ length: LIST_BACKUPS_MAX + 4 }, (_, index) => `019a0000-0000-7000-8000-${index.toString(16).padStart(12, '0')}`)
		const input = ids.map(id => `create refs/specdesk/change-sets/${id} ${commit}`).join('\n')
		execFileSync('git', ['update-ref', '--stdin'], { cwd: h.remote.path, input: `${input}\n` })
		const listed = await h.service.listBackups(h.projectId, h.admin)
		expect(listed).toHaveLength(ids.length + 1)
		const skipped = listed.filter(item => item.status === 'skipped').map(item => item.id)
		expect(skipped).toEqual(ids.slice(0, 5).reverse())
		expect(listed.find(item => item.id === opened.id)?.status).toBe('open')
		expect(listed.find(item => item.id === ids.at(-1))?.status).toBe('invalid')
		// 只有 branch.merge 的人（Release 負責人）：沒讀的備份種類不明，也列出來（只有 ID），否則超過上限的合併變更集備份找不到
		// （23 §5.1〔推得：D83〕）；讀過的一般備份和 trailer 壞掉的不列。
		const release = await member(h.projectId, ['release'])
		const mergeOnly = await h.service.listBackups(h.projectId, release)
		expect(mergeOnly.map(item => item.id)).toEqual(skipped)
		expect(mergeOnly.every(item => item.status === 'skipped' && item.title === null && item.source === null)).toBe(true)
		expect(git(h.clone, 'rev-parse', '--is-shallow-repository').trim()).toBe('false')
		expect(git(h.clone, 'for-each-ref', 'refs/specdesk/remote-backups/')).toBe('')
	}, 30_000)

	// ---- 第四輪 review（D210：備份的簽章；保留本機資料時不丟掉衝突的 ref）----

	/** 有 push 權限的人在遠端接一個改過內容、抄了 trailer（包括舊的簽章）的 commit，fast-forward 推上去。 */
	function forgeDescendant(h: Harness, id: string, of: string, locale: string, rewrite: (message: string) => string = message => message): string {
		const work = h.remote.workTree
		const file = join(base, `msg-${randomBytes(4).toString('hex')}`)
		// 寫入序號比資料庫記的大，擋下它的只能是簽章（D210）。
		const bumped = git(h.remote.path, 'show', '-s', '--format=%B', of).replace(/^Specdesk-Sequence: (\d+)$/mu, (_, n: string) => `Specdesk-Sequence: ${Number(n) + 5}`)
		writeFileSync(file, rewrite(bumped))
		git(work, 'fetch', '-q', 'origin', `refs/specdesk/change-sets/${id}`)
		git(work, 'checkout', '-q', '--detach', of)
		editJson(join(work, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed(locale)) })
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-F', file)
		const forged = git(work, 'rev-parse', 'HEAD').trim()
		git(work, 'push', '-q', 'origin', `HEAD:refs/specdesk/change-sets/${id}`)
		git(work, 'checkout', '-q', 'main')
		return forged
	}

	/**
	 * 用服務的金鑰在遠端簽一個備份（服務推過、但本機和資料庫都不知道）：預設是 `of` 的後代、寫入序號加一；`detached`
	 * 時 parent 只有 `of` 的 head（不接在備份鏈上），強制換掉遠端的 ref。
	 */
	function pushSignedDescendant(h: Harness, id: string, of: string, signer: BackupSigner = keyring.changeSetBackups, options: Readonly<{ sequenceDelta?: number; detached?: boolean; project?: string }> = {}): string {
		const delta = options.sequenceDelta ?? 1
		const message = git(h.remote.path, 'show', '-s', '--format=%B', of).split('\n').filter(line => !line.startsWith('Specdesk-Signature:')).map(line => line.replace(/^Specdesk-Sequence: (\d+)$/u, (_, n: string) => `Specdesk-Sequence: ${Number(n) + delta}`)).join('\n').replace(/\n+$/u, '\n')
		const tree = git(h.remote.path, 'rev-parse', `${of}^{tree}`).trim()
		const parents = options.detached ? [git(h.remote.path, 'rev-parse', `${of}^1`).trim()] : [git(h.remote.path, 'rev-parse', `${of}^1`).trim(), of]
		const commit = git(h.remote.path, 'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', signBackupMessage({ signer, project: options.project ?? h.slug }, message, tree, parents)).trim()
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${id}`, commit)
		return commit
	}

	it('treats a replayed older or same-sequence own signed backup as foreign when backing up, without rewinding (23 §3.7, D182, D210)', async () => {
		const h = await harness()
		const replayed = await h.service.open(h.projectId, { title: 'replay older' }, h.admin)
		const same = await h.service.open(h.projectId, { title: 'replay same sequence' }, h.admin)
		await writeMarker(h, replayed.id, 'zh-TW')
		const older = await backedUp(h, replayed.id)
		expect(parseBackupMessage(git(h.remote.path, 'show', '-s', '--format=%B', older))?.sequence).toBe(1)
		await writeMarker(h, replayed.id, 'ja-JP')
		const current = await backedUp(h, replayed.id)
		await eventually(async () => (await store.get(h.projectId, replayed.id))?.backupCommit === current, 'the newer backup to be recorded')
		await writeMarker(h, same.id, 'ko-KR')
		const sameOurs = await backedUp(h, same.id)
		await eventually(async () => (await store.get(h.projectId, same.id))?.backupCommit === sameOurs, 'the backup to be recorded')
		// 自己簽過的舊備份（寫入序號 1 < 2），不接在目前的備份鏈上；另一個是同樣寫入序號、不同的 commit。
		const replay = pushSignedDescendant(h, replayed.id, older, keyring.changeSetBackups, { sequenceDelta: 0, detached: true })
		const twin = pushSignedDescendant(h, same.id, sameOurs, keyring.changeSetBackups, { sequenceDelta: 0, detached: true })
		await quietly(async () => {
			await h.service.rename(h.projectId, replayed.id, 'replay older renamed', h.admin)
			await h.service.rename(h.projectId, same.id, 'replay same sequence renamed', h.admin)
			await eventually(async () => (await store.get(h.projectId, replayed.id))?.backupDivergedAt !== null && (await store.get(h.projectId, same.id))?.backupDivergedAt !== null, 'the divergences')
		})
		expect((await store.get(h.projectId, replayed.id))?.backupDivergedCommit).toBe(replay)
		expect((await store.get(h.projectId, same.id))?.backupDivergedCommit).toBe(twin)
		expect(manifestAt(h.layout.clone, (await h.service.get(h.projectId, replayed.id, h.admin)).headCommit)).toMatchObject(partitionNamed('ja-JP'))
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
	}, 60_000)

	it('treats a replayed older own signed backup as foreign after the data directory is lost, without rewinding to it (23 §3.7, D182, D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'replay rebuild' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const older = await backedUp(h, opened.id)
		await writeMarker(h, opened.id, 'ja-JP')
		const current = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === current, 'the newer backup to be recorded')
		await h.close()
		// 有 push 權限的人把服務自己推過的舊備份強制推回去。
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, older)
		await rm(h.layout.root, { recursive: true, force: true })
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
		expect(after.backup.divergedCommit).toBe(older)
		expect(after.contentLostAt).not.toBeNull()
		expect(manifestAt(h.layout.clone, after.headCommit)).not.toMatchObject(partitionNamed('zh-TW'))
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(older)
	}, 60_000)

	it('treats a forged fast-forward descendant with copied trailers as foreign when backing up, instead of adopting it (D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'forged live' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const ours = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === ours, 'the backup to be recorded')
		expect(git(h.remote.path, 'show', '-s', '--format=%B', ours).trim().split('\n').at(-1)).toMatch(/^Specdesk-Signature: v1\.[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/u)
		const forged = forgeDescendant(h, opened.id, ours, 'fr-FR')
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'forged live renamed', h.admin)
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupDivergedAt !== null, 'the divergence')
		})
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after.backup.divergedCommit).toBe(forged)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(forged)
	}, 60_000)

	it('treats a forged descendant as foreign when rebuilding after the data directory is lost (D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'forged rebuild' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const ours = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === ours, 'the backup to be recorded')
		const forged = forgeDescendant(h, opened.id, ours, 'fr-FR')
		await h.close()
		await rm(h.layout.root, { recursive: true, force: true })
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
		expect(after.available).toBe(true)
		expect(after.backup.divergedCommit).toBe(forged)
		expect(manifestAt(h.layout.clone, after.headCommit)).not.toMatchObject(partitionNamed('fr-FR'))
	}, 60_000)

	it('treats a descendant with broken trailers or another change set\'s ID as foreign (D209, D210)', async () => {
		const h = await harness()
		const broken = await h.service.open(h.projectId, { title: 'no trailers' }, h.admin)
		const other = await h.service.open(h.projectId, { title: 'other id' }, h.admin)
		const third = await h.service.open(h.projectId, { title: 'signed for another id' }, h.admin)
		await writeMarker(h, third.id, 'ko-KR')
		const thirdOurs = await backedUp(h, third.id)
		await writeMarker(h, broken.id, 'zh-TW')
		await writeMarker(h, other.id, 'zh-TW')
		const brokenOurs = await backedUp(h, broken.id)
		const otherOurs = await backedUp(h, other.id)
		await eventually(async () => (await store.get(h.projectId, broken.id))?.backupCommit === brokenOurs && (await store.get(h.projectId, other.id))?.backupCommit === otherOurs, 'the backups to be recorded')
		const bad = git(h.remote.path, 'commit-tree', `${brokenOurs}^{tree}`, '-p', brokenOurs, '-m', 'no trailers').trim()
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${broken.id}`, bad)
		const renamed = forgeDescendant(h, other.id, otherOurs, 'zh-TW', message => message.replaceAll(other.id, broken.id))
		// 服務自己簽過、但是另一個變更集的備份：簽章驗得過，ID 不同，也是外來的。
		// 寫入序號也比 third 記的大，擋下它的只能是 ID 的檢查。
		const otherSigned = pushSignedDescendant(h, third.id, otherOurs, keyring.changeSetBackups, { sequenceDelta: 5, detached: true })
		await quietly(async () => {
			await h.service.rename(h.projectId, broken.id, 'no trailers renamed', h.admin)
			await h.service.rename(h.projectId, other.id, 'other id renamed', h.admin)
			await h.service.rename(h.projectId, third.id, 'signed for another id renamed', h.admin)
			await eventually(async () => (await store.get(h.projectId, broken.id))?.backupDivergedAt !== null && (await store.get(h.projectId, other.id))?.backupDivergedAt !== null && (await store.get(h.projectId, third.id))?.backupDivergedAt !== null, 'the divergences')
		})
		expect((await store.get(h.projectId, broken.id))?.backupDivergedCommit).toBe(bad)
		expect((await store.get(h.projectId, other.id))?.backupDivergedCommit).toBe(renamed)
		expect((await store.get(h.projectId, third.id))?.backupDivergedCommit).toBe(otherSigned)
		expect(thirdOurs).not.toBe(otherSigned)
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
	}, 60_000)

	it('does not adopt a newer backup the service signed for another project slug (D224)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'signed for another project' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const ours = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === ours, 'the backup to be recorded')
		// 同一把平台金鑰、同一個變更集 ID、寫入序號也比較新，只有 slug 不同：擋下它的只能是簽章綁定的專案（D224）。
		const foreign = pushSignedDescendant(h, opened.id, ours, keyring.changeSetBackups, { sequenceDelta: 5, detached: true, project: `${h.slug}-other` })
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'signed for another project renamed', h.admin)
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupDivergedAt !== null, 'the divergence')
		})
		expect((await store.get(h.projectId, opened.id))?.backupDivergedCommit).toBe(foreign)
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
	}, 60_000)

	it('adopts a newer own backup signed by a previous key, and not one signed by an unknown key (D210, D187)', async () => {
		for (const rotation of ['previous', 'unknown'] as const) {
			const first = randomBytes(32)
			const signedBy = SecretKeyring.fromKeys(first)
			const h = await harness({ service: { backupSigner: () => signedBy.changeSetBackups } })
			const opened = await h.service.open(h.projectId, { title: `rotation ${rotation}` }, h.admin)
			await writeMarker(h, opened.id, 'zh-TW')
			await backedUp(h, opened.id)
			const old = (await database.db.selectFrom('change_sets').selectAll().where('id', '=', opened.id).executeTakeFirst())!
			await writeMarker(h, opened.id, 'ja-JP')
			const newer = await backedUp(h, opened.id)
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === newer, 'the newer backup to be recorded')
			await h.close()
			await database.db.updateTable('change_sets').set({ head_commit: old.head_commit, base_commit: old.base_commit, write_sequence: old.write_sequence, backup_commit: old.backup_commit, backup_sequence: old.backup_sequence, backup_pending_commit: old.backup_pending_commit, backup_pending_sequence: old.backup_pending_sequence, backup_digest: old.backup_digest }).where('id', '=', opened.id).execute()
			await rm(h.layout.root, { recursive: true, force: true })
			const verifier = rotation === 'previous' ? SecretKeyring.fromKeys(randomBytes(32), [first]) : SecretKeyring.fromKeys(randomBytes(32))
			const h2 = await reopen(h, { backupSigner: () => verifier.changeSetBackups })
			await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
			const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
			if (rotation === 'previous') {
				expect(after.backup.divergedAt).toBeNull()
				expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('ja-JP'))
			}
			else {
				expect(after.backup.divergedCommit).toBe(newer)
				expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('zh-TW'))
			}
		}
	}, 90_000)

	it('still lets a person restore a backup that the new platform key cannot verify (D184, D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'other platform' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.close()
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', opened.id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', opened.id).execute()
		await rm(h.layout.root, { recursive: true, force: true })
		const stranger = SecretKeyring.fromKeys(randomBytes(32))
		const h2 = await reopen(h, { backupSigner: () => stranger.changeSetBackups })
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const restored = await h2.service.restoreBackup(h2.projectId, opened.id, h2.admin)
		expect(manifestAt(h.layout.clone, restored.headCommit)).toMatchObject(partitionNamed('zh-TW'))
	}, 60_000)

	it('keeps an orphan\'s unresolved conflict refs reachable when moving its Git data aside, and records them (23 §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'orphan conflict' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		await writeMarker(h, opened.id, 'ja-JP')
		pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('de-DE')) }))
		await h.fetcher.fetchNow(h.projectId)
		const ours = git(h.clone, 'rev-parse', `refs/specdesk/conflicts/${opened.id}/1/ours`).trim()
		await database.db.deleteFrom('change_set_conflicts').where('change_set_id', '=', opened.id).execute()
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', opened.id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', opened.id).execute()
		await h.close()
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const containing = git(h.clone, 'for-each-ref', '--contains', ours, '--format=%(refname)').trim().split('\n')
		const keptOurs = containing.find(ref => /^refs\/specdesk\/orphans\/[^/]+\/\d+-[0-9a-f]{6}\/conflicts\/1\/ours$/u.test(ref))
		expect(keptOurs).toBeDefined()
		expect(manifestAt(h.clone, keptOurs!)).toMatchObject(partitionNamed('ja-JP'))
		const kept = (await auditOf(h.projectId, 'change_set.worktree_kept'))[0]
		expect(kept?.details?.keptRefs).toEqual(expect.arrayContaining([keptOurs, expect.stringMatching(/\/head$/u), expect.stringMatching(/\/base$/u), expect.stringMatching(/\/backup$/u)]))
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/conflicts/${opened.id}/`)).toBe('')
	}, 60_000)

	it('keeps the local unresolved conflict refs when adopting a newer own backup, instead of overwriting them by number (23 §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'conflict collide' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const signed = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === signed, 'the backup to be recorded')
		// 本機在同步時有了衝突（我方的版本在 conflicts/<id>/1/ours），但還沒備份。
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const local = await writeMarker(h, opened.id, 'ko-KR')
		pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, partitionNamed('de-DE')) }))
		await h.fetcher.fetchNow(h.projectId)
		const oursLocal = git(h.clone, 'rev-parse', `refs/specdesk/conflicts/${opened.id}/1/ours`).trim()
		expect(oursLocal).toBe(local.changeSet.headCommit)
		// 遠端有服務自己簽過、比較新的備份：本機的資料搬到旁邊，照那個備份重建。
		const newer = pushSignedDescendant(h, opened.id, signed)
		await database.db.updateTable('project_repositories').set({ change_set_backups: 1 }).where('project_id', '=', h.projectId).execute()
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'conflict collide renamed', h.admin)
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === newer || (await auditOf(h.projectId, 'change_set.content_lost')).length > 0, 'the adoption', 15_000)
		})
		const containing = git(h.clone, 'for-each-ref', '--contains', oursLocal, '--format=%(refname)').trim().split('\n')
		expect(containing.some(ref => /^refs\/specdesk\/stale\/[^/]+\/\d+-[0-9a-f]{6}\/conflicts\/1\/ours$/u.test(ref))).toBe(true)
		const stale = (await auditOf(h.projectId, 'change_set.local_stale'))[0]
		expect(stale?.details?.keptRefs).toEqual(expect.arrayContaining([expect.stringMatching(/\/conflicts\/1\/ours$/u)]))
	}, 60_000)

	it('does not adopt a kept worktree\'s uncommitted change when the known writer may no longer write it (23 §5.5)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'salvage permission' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const pm = await member(h.projectId, ['pm'])
		await h.registry.unload(h.projectId)
		const worktree = join(h.layout.worktrees, opened.id)
		await database.db.updateTable('change_sets').set({ pending_writer: JSON.stringify({ accountId: pm.accountId, via: '', displayName: 'pm', inserted: [] }) }).where('id', '=', opened.id).execute()
		editJson(join(worktree, ...NOTE), (value) => { value.title = 'pm cannot write this' })
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(noteTitleAt(h.layout.clone, after.headCommit)).not.toBe('pm cannot write this')
		expect(testNoteTitle(readFileSync(join(h.layout.root, after.salvagedPath!, ...NOTE), 'utf8'))).toBe('pm cannot write this')
		expect((await auditOf(h.projectId, 'change_set.recovered')).filter(item => item.details?.discarded === true).map(item => item.details)).toEqual([expect.objectContaining({ reason: 'permission', paths: [TEST_NOTE_PATH] })])
	}, 60_000)

	it('does not set local data aside for a newer own backup once an archive took the write gate (29 §8, D210)', async () => {
		let archiving: Promise<unknown> | undefined
		let armed = false
		const admin = { current: undefined as Extract<ProjectActor, { kind: 'account' }> | undefined }
		const holder: { projectId?: string } = {}
		const hooked: BackupSigner = {
			sign: message => keyring.changeSetBackups.sign(message),
			verify: (message, signature) => {
				// 推備份發現遠端有比較新的、自己的備份時（還在寫入閘門裡）：封存排進獨占區段，搶在搬開本機資料之前。
				if (armed && !archiving) archiving = h.writeGate.exclusive(holder.projectId!, () => projects.archive(holder.projectId!, admin.current!, { unarchivedThreads: [], archiveMergeError: null }))
				return keyring.changeSetBackups.verify(message, signature)
			},
		}
		const h = await harness({ service: { backupSigner: () => hooked } })
		holder.projectId = h.projectId
		admin.current = await member(h.projectId, ['project-admin'])
		const opened = await h.service.open(h.projectId, { title: 'archive adopt' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const signed = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === signed, 'the backup to be recorded')
		pushSignedDescendant(h, opened.id, signed)
		armed = true
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'archive adopt renamed', h.admin)
			await eventually(() => archiving !== undefined, 'the archive to start')
			await archiving
			await new Promise(resolve => setTimeout(resolve, 300))
		})
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
		expect(git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()).toBe((await store.get(h.projectId, opened.id))?.headCommit)
	}, 60_000)

	it('refuses to back up again when backups are turned off (review N1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'backups off' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, remoteCommitTree(h, 'foreign'))
		await quietly(async () => {
			await writeMarker(h, opened.id, 'ja-JP')
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupDivergedAt !== null, 'the divergence')
		})
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		expect(await refusal(h.service.rebackup(h.projectId, opened.id, h.admin))).toMatchObject({ code: 'change_set.backups_disabled' })
		await database.db.updateTable('project_repositories').set({ change_set_backups: 1, backup_ref_kind: null }).where('project_id', '=', h.projectId).execute()
		// rebackup 自己的檢查（不是之後 `backupRefOf` 的錯誤）。
		const unknownKind = await refusal(h.service.rebackup(h.projectId, opened.id, h.admin))
		expect(unknownKind).toMatchObject({ code: 'change_set.backups_disabled' })
		expect(unknownKind.message).toMatch(/G0 has not chosen/u)
	})

	// ---- 最後一輪 review（寫入序號的連續性、行分隔字元、備份鏈不見、留下的 ref、搬開失敗的紀錄）----

	async function forgetChangeSet(id: string): Promise<void> {
		await database.db.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).execute()
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', id).execute()
	}

	it('continues the write sequence from a restored backup, so an older own backup pushed back later is foreign after the data directory is lost (23 §3.7, D182, D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'sequence after restore' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const older = await backedUp(h, opened.id)
		await writeMarker(h, opened.id, 'ja-JP')
		await backedUp(h, opened.id)
		await h.close()
		await forgetChangeSet(opened.id)
		await rm(h.layout.root, { recursive: true, force: true })
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const restored = await h2.service.restoreBackup(h2.projectId, opened.id, h2.admin)
		expect(restored.writeSequence).toBe(3)
		expect((await store.get(h.projectId, opened.id))?.backupSequence).toBe(2)
		await backedUp(h2, opened.id)
		await h2.close()
		// 早先自己簽過的備份（寫入序號 1）被強制推回去，資料目錄又遺失。
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, older)
		await rm(h.layout.root, { recursive: true, force: true })
		const h3 = await reopen(h)
		await quietly(async () => { await h3.fetcher.fetchNow(h3.projectId) })
		const after = await h3.service.get(h3.projectId, opened.id, h3.admin)
		expect(after.backup.divergedCommit).toBe(older)
		expect(after.contentLostAt).not.toBeNull()
		expect(manifestAt(h.layout.clone, after.headCommit)).not.toMatchObject(partitionNamed('zh-TW'))
	}, 90_000)

	it('continues the write sequence from a restored backup, so a later own backup of an abandoned history is foreign when backing up (23 §3.7, D182, D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'sequence online' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const first = await backedUp(h, opened.id)
		await writeMarker(h, opened.id, 'ko-KR')
		const second = await backedUp(h, opened.id)
		await h.close()
		// 遠端回到第一個備份，資料庫和資料目錄都不見了，人從它還原。
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, first)
		await forgetChangeSet(opened.id)
		await rm(h.layout.root, { recursive: true, force: true })
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		await h2.service.restoreBackup(h2.projectId, opened.id, h2.admin)
		const written = await writeMarker(h2, opened.id, 'fr-FR')
		expect(written.changeSet.writeSequence).toBe(3)
		const latest = await backedUp(h2, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === latest, 'the backup to be recorded')
		// 另一段歷史裡、寫入序號 2 的自己的備份被推回去：比資料庫記的 3 舊，不採用。
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, second)
		await quietly(async () => {
			await h2.service.rename(h2.projectId, opened.id, 'sequence online renamed', h2.admin)
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupDivergedAt !== null, 'the divergence')
		})
		const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
		expect(after.backup.divergedCommit).toBe(second)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('fr-FR'))
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
	}, 90_000)

	it('marks content lost when adopting a newer own backup displaces local writes made after the last pushed backup, and continues its sequence (D208, D210)', async () => {
		// 重建當下記下的序號（之後服務會馬上推重建後的內容，記成新的序號，不能等事後再讀）。
		const rebuilds: Parameters<ChangeSetStore['recordRebuilt']>[2][] = []
		const recording = new Proxy(store, {
			get(target, key, receiver) {
				if (key === 'recordRebuilt') {
					return async (...args: Parameters<ChangeSetStore['recordRebuilt']>) => {
						rebuilds.push(args[2])
						return target.recordRebuilt(...args)
					}
				}
				const value = Reflect.get(target, key, receiver) as unknown
				return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
			},
		})
		const h = await harness({ service: { changeSets: async () => recording } })
		const opened = await h.service.open(h.projectId, { title: 'displaced writes' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const pushed = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === pushed, 'the backup to be recorded')
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		await writeMarker(h, opened.id, 'ja-JP')
		// 遠端有服務自己簽過、寫入序號 6 的備份，但不是記下的那個備份的後代。
		const newer = pushSignedDescendant(h, opened.id, pushed, keyring.changeSetBackups, { sequenceDelta: 5, detached: true })
		await database.db.updateTable('project_repositories').set({ change_set_backups: 1 }).where('project_id', '=', h.projectId).execute()
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'displaced writes renamed', h.admin)
			await eventually(async () => (await auditOf(h.projectId, 'change_set.content_lost')).length > 0, 'the adoption', 15_000)
		})
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after.contentLostAt).not.toBeNull()
		expect(after.writeSequence).toBe(7)
		// 重建時從採用的備份的序號 6 接下去：寫入序號 7，資料庫記下 6。
		expect(rebuilds).toEqual([expect.objectContaining({ sequenceFloor: 6, backupSequence: 6, backupCommit: newer, contentLost: true })])
		// 接著推出去的備份簽進 7，資料庫記下 7。
		const next = await backedUp(h, opened.id)
		expect(parseBackupMessage(git(h.remote.path, 'show', '-s', '--format=%B', next))?.sequence).toBe(7)
		expect((await store.get(h.projectId, opened.id))?.backupSequence).toBe(7)
		expect(isAncestorIn(h.remote.path, newer, next)).toBe(true)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(partitionNamed('zh-TW'))
		expect((await auditOf(h.projectId, 'change_set.local_stale'))[0]?.details).toMatchObject({ reason: 'newer_own_backup', remoteCommit: newer })
	}, 60_000)

	it('refuses titles with Unicode line or paragraph separators, and backs up old titles with them in a form that reads back (D128, D210)', async () => {
		const h = await harness()
		for (const title of ['line separator', 'paragraph separator'])
			expect(await refusal(h.service.open(h.projectId, { title }, h.admin))).toMatchObject({ code: 'change_set.invalid_title' })
		const opened = await h.service.open(h.projectId, { title: 'fine' }, h.admin)
		expect(await refusal(h.service.rename(h.projectId, opened.id, 'bad title', h.admin))).toMatchObject({ code: 'change_set.invalid_title' })
		// 修正之前存進資料庫的標題：備份時換成空白，讀得回來。
		await database.db.updateTable('change_sets').set({ title: 'old title' }).where('id', '=', opened.id).execute()
		await writeMarker(h, opened.id, 'zh-TW')
		const backup = await backedUp(h, opened.id)
		expect(parseBackupMessage(git(h.remote.path, 'show', '-s', '--format=%B', backup))?.title).toBe('old title')
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after).toMatchObject({ available: true, contentLostAt: null })
		expect(after.backup.divergedAt).toBeNull()
	}, 60_000)

	it('handles its own recorded backup with unreadable trailers as no backup (D208) instead of retrying forever', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'own but malformed' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const garbage = remoteCommitTree(h, 'no trailers')
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, garbage)
		await database.db.updateTable('change_sets').set({ backup_commit: garbage }).where('id', '=', opened.id).execute()
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after.available).toBe(true)
		expect(after.contentLostAt).not.toBeNull()
		expect(after.backup.divergedAt).toBeNull()
		expect((await auditOf(h.projectId, 'change_set.content_lost'))[0]?.details).toMatchObject({ lostReason: 'malformed_backup' })
	}, 60_000)

	it('backs up on top of the recorded backup when the local backup chain ref is gone, without a false divergence (23 §3.7)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'chain gone' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const recorded = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === recorded, 'the backup to be recorded')
		git(h.clone, 'update-ref', '-d', `refs/specdesk/backups/${opened.id}`)
		await writeMarker(h, opened.id, 'ja-JP')
		const next = await backedUp(h, opened.id)
		expect(isAncestorIn(h.remote.path, recorded, next)).toBe(true)
		expect((await store.get(h.projectId, opened.id))?.backupDivergedAt).toBeNull()
	}, 60_000)

	it('records where a worktree was kept when moving its refs aside fails afterwards (23 §6)', async () => {
		const h = await harness()
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const opened = await h.service.open(h.projectId, { title: 'refs cannot move' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await forgetChangeSet(opened.id)
		// 擋住 \`refs/specdesk/orphans/<id>/…\`：同名的 ref 已經存在，搬 ref 會失敗。
		git(h.clone, 'update-ref', `refs/specdesk/orphans/${opened.id}`, opened.baseCommit)
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const kept = (await auditOf(h.projectId, 'change_set.worktree_kept'))[0]
		expect(kept?.details?.reason).toMatch(/moving its refs failed/u)
		expect(String(kept?.details?.keptAt)).toMatch(/^salvage\/orphan-/u)
		expect(existsSync(join(h.layout.root, String(kept?.details?.keptAt), '.specdesk', 'workspace.json'))).toBe(true)
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/change-sets/${opened.id}`)).not.toBe('')
	}, 60_000)

	it('does not sign or push backup records that would not read back the same (D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'unreadable records' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const pushed = await backedUp(h, opened.id)
		const head = git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()
		// 一個解析不回來的衝突路徑（不是安全的 Workspace 路徑）。
		await database.db.insertInto('change_set_conflicts').values({ change_set_id: opened.id, path: '../escape', resource_kind: 'file', resource_key: '../escape', ours_ref: `refs/specdesk/conflicts/${opened.id}/1/ours`, ours_commit: head, theirs_commit: opened.baseCommit, detected_at: Date.now() }).execute()
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'unreadable records renamed', h.admin)
			await new Promise(resolve => setTimeout(resolve, 500))
		})
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(pushed)
	})

	it('keeps a leftover backup chain of the same ID aside when restoring, instead of overwriting it (23 §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'chain left' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const chain = git(h.clone, 'rev-parse', `refs/specdesk/backups/${opened.id}`).trim()
		await h.close()
		await forgetChangeSet(opened.id)
		// 只剩備份鏈：變更集的 ref、base 和 worktree 都不見了。
		git(h.clone, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		git(h.clone, 'update-ref', '-d', `refs/specdesk/bases/${opened.id}`)
		await rm(join(h.layout.worktrees, opened.id), { recursive: true, force: true })
		git(h.clone, 'worktree', 'prune')
		const h2 = await reopen(h)
		await h2.service.restoreBackup(h2.projectId, opened.id, h2.admin)
		const kept = (await auditOf(h.projectId, 'change_set.worktree_kept'))[0]
		const keptRefs = (kept?.details?.keptRefs ?? []) as string[]
		expect(keptRefs).toEqual([expect.stringMatching(/\/backup$/u)])
		expect(git(h.clone, 'rev-parse', keptRefs[0]!).trim()).toBe(chain)
	}, 60_000)

	// ---- Asset（P1-07）：寫入範圍、崩潰後重算衝突、補救流程 ----

	/** 專案裡加一位成員，給他一個只有這些權限的職責。 */
	async function memberWithPermissions(projectId: string, permissions: readonly string[]): Promise<Extract<ProjectActor, { kind: 'account' }>> {
		const role = await projects.createRole(projectId, { name: `r-${randomBytes(3).toString('hex')}`, permissions }, CLI)
		const actor = await account()
		await projects.addMember(projectId, { accountId: actor.accountId, roleIds: [role.id] }, CLI)
		return actor
	}

	const ASSET_WORKSPACE = async (workTree: string) => {
		await WORKSPACE(workTree)
		writeAssetFiles(join(workTree, '.specdesk'), 'seed.png')
	}

	async function replaceAsset(h: Harness, id: string, content: Buffer, actor: ProjectActor = h.admin) {
		return h.service.write(h.projectId, id, actor, { categories: ['asset'], run: async (engine) => {
			const current = (await engine.assets.read(ASSET_ID))!
			const result = await engine.assets.replace({ id: ASSET_ID, expectedRevision: current.revision, mediaType: 'image/png', content })
			if (!result.ok) throw new Error('revision conflict')
		} })
	}

	it('recovers both files of an Asset as conflicts when a sync was interrupted after its refs moved (D176)', async () => {
		const crash = { on: false }
		const h = await harness({ prepare: ASSET_WORKSPACE, service: { afterSyncRefs: async () => { if (crash.on) throw new Error('simulated crash') } } })
		const opened = await h.service.open(h.projectId, { title: 'asset sync crash' }, h.admin)
		await replaceAsset(h, opened.id, ASSET_PNG2)
		// 目標分支只改了名稱（只有 asset.json）。
		pushToRemote(h.remote, workTree => writeAssetFiles(join(workTree, '.specdesk'), 'renamed.png'))
		crash.on = true
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		crash.on = false
		await h.registry.unload(h.projectId)
		// 重算衝突（reconcile）：兩個檔案都是衝突，worktree 裡是目標分支的一整個 Asset。
		const content = await h.service.read(h.projectId, opened.id, h.admin, async reader => (await reader.assets.readContent(ASSET_ID))!)
		expect(content).toMatchObject({ content: ASSET_PNG, asset: { metadata: { name: 'renamed.png' } } })
		const record = await h.service.get(h.projectId, opened.id, h.admin)
		expect(record.conflicts.map(conflict => conflict.path).sort()).toEqual(ASSET_FILES)
	}, 60_000)

	it('recovers an interrupted Asset write for a writer with any write permission, and rolls it back for one without (D154, review L1)', async () => {
		const h = await harness({ prepare: ASSET_WORKSPACE })
		const writer = await memberWithPermissions(h.projectId, ['topic.write'])
		const reader = await memberWithPermissions(h.projectId, ['topic.approve'])
		const kept = await h.service.open(h.projectId, { title: 'asset crash kept' }, h.admin)
		const dropped = await h.service.open(h.projectId, { title: 'asset crash dropped' }, h.admin)
		await h.registry.unload(h.projectId)
		// 引擎寫完、還沒 commit 就中斷：worktree 裡的 Asset 改了名稱，進行中的寫入者記在資料庫。
		for (const [record, who] of [[kept, writer], [dropped, reader]] as const) {
			writeAssetFiles(join(h.layout.worktrees, record.id, '.specdesk'), 'renamed while crashing.png')
			await database.db.updateTable('change_sets').set({ pending_writer: JSON.stringify({ accountId: who.accountId, via: '', displayName: 'w', inserted: [] }) }).where('id', '=', record.id).execute()
		}
		const nameIn = (id: string) => h.service.read(h.projectId, id, h.admin, async view => (await view.assets.read(ASSET_ID))!.metadata.name)
		expect(await nameIn(kept.id)).toBe('renamed while crashing.png')
		const keptDetail = await h.service.get(h.projectId, kept.id, h.admin)
		expect(keptDetail.writeSequence).toBe(1)
		expect(keptDetail.authors).toEqual([expect.objectContaining({ accountId: writer.accountId, categories: ['asset'] })])
		expect(await nameIn(dropped.id)).toBe('seed.png')
		expect(await h.service.get(h.projectId, dropped.id, h.admin)).toMatchObject({ writeSequence: 0, authors: [] })
		expect((await auditOf(h.projectId, 'change_set.recovered')).find(item => item.target?.id === dropped.id)?.details).toMatchObject({ discarded: true, reason: 'permission' })
	}, 60_000)

	it('adopts a kept worktree\'s uncommitted Asset change when the interrupted writer has any write permission (23 §5.5, D154)', async () => {
		const h = await harness({ prepare: ASSET_WORKSPACE })
		const writer = await memberWithPermissions(h.projectId, ['topic.write'])
		const opened = await h.service.open(h.projectId, { title: 'asset salvage' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.registry.unload(h.projectId)
		const worktree = join(h.layout.worktrees, opened.id)
		await database.db.updateTable('change_sets').set({ pending_writer: JSON.stringify({ accountId: writer.accountId, via: '', displayName: 'w', inserted: [] }) }).where('id', '=', opened.id).execute()
		writeAssetFiles(join(worktree, '.specdesk'), 'salvaged.png', ASSET_PNG2)
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		const read = await h.service.read(h.projectId, opened.id, h.admin, async view => (await view.assets.readContent(ASSET_ID))!)
		expect(read).toMatchObject({ content: ASSET_PNG2, asset: { metadata: { name: 'salvaged.png' } } })
		expect(after.authors.find(author => author.accountId === writer.accountId)?.categories).toEqual(['asset'])
	}, 60_000)
})
