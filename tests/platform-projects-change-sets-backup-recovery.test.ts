import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { cp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { listAudit } from '../src/platform/accounts/audit'
import { ChangeSetError, ChangeSetStore } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ProjectService } from '../src/platform/projects/service'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { TEST_DATABASE_KINDS } from './support/database'
import { git } from './support/git'
import { deferred } from './support/storage-project'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { settingsMarked, settingsMarkerOf } from './support/workspace-layout'
import { NOTE, eventually, noteTitleAt, pushToRemote, editJson, remoteRefs, useChangeSetsSuite } from './support/change-sets-suite'

// review 修正的回歸測試（第一部分）：放棄時刪除備份、內容遺失的判斷、讀不到或外來的備份、分歧之後停止備份、
// 已放棄的變更集和封存中的重建。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('change sets on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	const { state, cleanups, account, refusal, harness, member, writeMarker, manifestAt, reopen, backedUp, quietly, pushCraftedBackup } = useChangeSetsSuite(kind)
	let database: PlatformDatabase
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let base: string
	beforeAll(() => {
		({ database, projects, repositories, store, base } = state())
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
		editJson(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('fr-FR')) })
		const lifecycle = createProjectLifecycle({ projects: async () => projects, registry: h.registry, dataDirectory: h.home, writeGate: h.writeGate })
		const admin = await member(h.projectId, ['project-admin'])
		await lifecycle.archive(h.projectId, admin)
		const seen = await h.service.read(h.projectId, opened.id, h.admin, async (reader) => {
			expect((reader.workspace as Record<string, unknown>).compareAndSwap).toBeUndefined()
			expect((reader as Record<string, unknown>).withLock).toBeUndefined()
			return settingsMarkerOf((await reader.workspace.read('workspace'))!.resource)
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
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('zh-TW'))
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
		expect(manifestAt(h.clone, written.changeSet.headCommit)).toMatchObject(settingsMarked('ja-JP'))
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
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('zh-TW'))
		if (after.salvagedPath) expect(JSON.parse(await readFile(join(h.layout.root, after.salvagedPath, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(settingsMarked('zh-TW'))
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
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('zh-TW'))
		expect(after.contentLostAt).not.toBeNull()
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.content_lost')
		expect(event?.details).toMatchObject({ source: 'backup', lostReason: 'stale_backup' })
	})

	it('marks content lost when a salvage-only rebuild cannot recreate the unresolved conflicts (D208, review M6)', async () => {
		const h = await harness()
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const opened = await h.service.open(h.projectId, { title: 'conflict, no backup' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('de-DE')) }))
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
		expect(manifestAt(h.layout.clone, victim.headCommit)).toMatchObject(settingsMarked('zh-TW'))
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
		expect(await quietly(() => refusal(h3.service.read(h3.projectId, opened.id, h3.admin, async reader => settingsMarkerOf((await reader.workspace.read('workspace'))!.resource))))).toMatchObject({ code: 'change_set.unavailable' })
		expect((await store.get(h.projectId, opened.id))?.headCommit).toBe(newer.changeSet.headCommit)
		await quietly(async () => { await h3.fetcher.fetchNow(h3.projectId) })
		const rebuilt = await h3.service.get(h3.projectId, opened.id, h3.admin)
		expect(rebuilt).toMatchObject({ available: true, contentLostAt: null })
		expect(manifestAt(h3.layout.clone, rebuilt.headCommit)).toMatchObject(settingsMarked('ja-JP'))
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
		expect(JSON.parse(await readFile(join(h.layout.root, keptAt, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(settingsMarked('zh-TW'))
	})

	it('does not adopt a remote backup this server never pushed: flags it, marks the content lost, and lets a person back up again (23 §3.7, review M4)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'hijack' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const hijack = pushCraftedBackup(h.remote, opened.id, opened.baseCommit, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('fr-FR')) }), ['Specdesk-Created-By: X <account:x>', 'Specdesk-Title: hijack'])
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.layout.clone, after.headCommit)).not.toMatchObject(settingsMarked('fr-FR'))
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
		expect(manifestAt(h.remote.path, pushed)).toMatchObject(settingsMarked('ja-JP'))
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
		expect(manifestAt(h.remote.path, remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]!)).toMatchObject(settingsMarked('ko-KR'))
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
		pushCraftedBackup(h.remote, id, baseCommit, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('fr-FR')) }), [`Specdesk-Created-By: Outsider <account:${outsider.accountId}>`, 'Specdesk-Title: outsider'])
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
		expect(JSON.parse(await readFile(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(settingsMarked('zh-TW'))
	})

	it('rebuilds a worktree that disappeared, and says the change set is unavailable while the whole clone is gone, instead of a Git failure that never ends (D544)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'missing worktree' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		// 引擎還快取著，worktree 的目錄不見了：第一次說無法使用、丟掉引擎，下一次照 ref 重建。
		await rm(join(h.layout.worktrees, opened.id), { recursive: true, force: true })
		expect(await quietly(() => refusal(writeMarker(h, opened.id, 'ja-JP')))).toMatchObject({ code: 'change_set.unavailable' })
		await quietly(() => writeMarker(h, opened.id, 'ja-JP'))
		expect(JSON.parse(await readFile(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(settingsMarked('ja-JP'))
		await backedUp(h, opened.id)
		// 整個 clone 不見了：一樣說無法使用，下一次 fetch 重新 clone、照備份重建。
		await rm(h.clone, { recursive: true, force: true })
		await rm(h.layout.worktrees, { recursive: true, force: true })
		expect(await quietly(() => refusal(writeMarker(h, opened.id, 'zh-TW')))).toMatchObject({ code: 'change_set.unavailable' })
		await quietly(async () => expect(await h.fetcher.fetchNow(h.projectId)).toEqual({ fetched: true, recloned: true }))
		await quietly(() => writeMarker(h, opened.id, 'zh-TW'))
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ available: true, contentLostAt: null })
	})

	// ---- 第三輪 review（D209、23 §3 第 7 點「備份的來源」、§5 第 5 點的推得規則）----
})
