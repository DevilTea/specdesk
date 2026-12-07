import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { chmod, cp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import type { FileNativePersistence } from '../src/persistence/file-native'
import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import { parseBackupMessage } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { deleteProjectChangeSetRows } from '../src/platform/change-sets/store'
import { deleteProjectRepositoryRows } from '../src/platform/repositories/store'
import { TEST_DATABASE_KINDS } from './support/database'
import { FOREIGN_OWNER_MARKER, git, installForeignOwnerGit } from './support/git'
import { deferred } from './support/storage-project'
import { TEST_NOTE_PATH } from './support/test-resource'
import { currentManifest, partitionNamed, partitionNameOf } from './support/workspace-layout'
import { NOTE, eventually, setMarker, renameNote, pushToRemote, editJson, remoteRefs, type Harness, useChangeSetsSuite } from './support/change-sets-suite'

// 中斷的寫入和同步的修復、改名紀錄、資料目錄遺失或重新 clone 之後從備份重建，以及 worktree 的處理。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('change sets on %s', (kind) => {
	const { state, cleanups, refusal, harness, member, writeMarker, manifestAt, reopen, backedUp, quietly, auditOf } = useChangeSetsSuite(kind)
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let repositories: ProjectRepositoryStore
	let store: ChangeSetStore
	let base: string
	beforeAll(() => {
		({ database, accounts, projects, repositories, store, base } = state())
	})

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
})
