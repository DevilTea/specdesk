import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { diagnostics } from '../src/logging/diagnostics'
import { listAudit } from '../src/platform/accounts/audit'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import { parseBackupMessage } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ProjectService } from '../src/platform/projects/service'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { createProjectSetup } from '../src/server/projects/setup'
import { createProjectWriteGate } from '../src/server/projects/write-gate'
import { deleteProjectChangeSetRows } from '../src/platform/change-sets/store'
import { deleteProjectRepositoryRows } from '../src/platform/repositories/store'
import { TEST_DATABASE_KINDS } from './support/database'
import { createBareRepository } from './support/g0'
import { git } from './support/git'
import { startGitHttpServer } from './support/git-http-server'
import { deferred } from './support/storage-project'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { currentManifest, partitionNamed } from './support/workspace-layout'
import { WORKSPACE, NOTE, CLI, eventually, renameNote, noteTitleAt, pushToRemote, editJson, remoteRefs, useChangeSetsSuite } from './support/change-sets-suite'

// 變更集的基本流程：開啟、寫入、標成可以審查、改標題、遠端備份、放棄、同步和衝突、改目標、還原備份、
// 認證失效、封存和初始化變更集。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('change sets on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	const { state, cleanups, account, refusal, harness, member, writeMarker, manifestAt, backedUp, pushCraftedBackup } = useChangeSetsSuite(kind)
	let database: PlatformDatabase
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let base: string
	beforeAll(() => {
		({ database, projects, repositories, store, base } = state())
	})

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
		// 放棄之後 head 的 commit 還讀得到：檔案清單照樣是 base 到 head（23 §3、27 §7）。
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ state: 'abandoned', changedPaths: ['workspace.json'], changedPathsAvailable: true })
		// head 的 commit 被清掉之後讀不到：標成讀不到，不回報成沒有改到檔案。
		git(h.clone, 'reflog', 'expire', '--expire=now', '--all')
		git(h.clone, 'gc', '--quiet', '--prune=now')
		expect(() => git(h.clone, 'cat-file', '-e', `${abandoned.headCommit}^{commit}`)).toThrow()
		const warn = vi.spyOn(diagnostics, 'warn').mockImplementation(() => {})
		try {
			expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ state: 'abandoned', changedPaths: [], changedPathsAvailable: false })
			// 營運的人看得到原因。
			expect(warn.mock.calls.map(call => String(call[0])).filter(message => message.includes(opened.id))).toEqual([expect.stringContaining(abandoned.headCommit)])
		}
		finally { warn.mockRestore() }
		// 建立者自己也能放棄。沒有寫入就放棄：讀得到，真的沒有改到檔案。
		const mine = await h.service.open(h.projectId, { title: 'mine' }, writer)
		expect((await h.service.abandon(h.projectId, mine.id, writer)).state).toBe('abandoned')
		expect(await h.service.get(h.projectId, mine.id, h.admin)).toMatchObject({ state: 'abandoned', changedPaths: [], changedPathsAvailable: true })
		expect((await h.service.list(h.projectId, h.admin, { states: ['abandoned'] })).map(item => item.id).sort()).toEqual([opened.id, mine.id].sort())
	})

	it('says the list of changed files cannot be read when the diff of an open change set fails, logs why and still answers the detail (23 §3)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '讀不到清單' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		// base 不在 clone 裡：git diff 失敗。變更集本身還在，照樣可以用。
		const missing = 'f'.repeat(40)
		await database.db.updateTable('change_sets').set({ base_commit: missing }).where('id', '=', opened.id).execute()
		const warn = vi.spyOn(diagnostics, 'warn').mockImplementation(() => {})
		try {
			expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ state: 'open', baseCommit: missing, available: true, changedPaths: [], changedPathsAvailable: false })
			expect(warn.mock.calls.map(call => String(call[0])).filter(message => message.includes(opened.id))).toEqual([expect.stringContaining(missing)])
		}
		finally { warn.mockRestore() }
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
})
