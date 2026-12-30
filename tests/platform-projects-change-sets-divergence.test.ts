import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { cp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { resolveStorageStatePlacement } from '../src/persistence/state-directory'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import { parseBackupMessage } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ProjectService } from '../src/platform/projects/service'
import { LIST_BACKUPS_MAX } from '../src/server/projects/change-sets'
import { TEST_DATABASE_KINDS } from './support/database'
import { git } from './support/git'
import { deferred } from './support/storage-project'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { settingsMarked } from './support/workspace-layout'
import { NOTE, eventually, noteTitleAt, pushToRemote, editJson, remoteRefs, type Harness, useChangeSetsSuite } from './support/change-sets-suite'

// review 修正的回歸測試（第二部分）：備份分歧的判斷、hook 印出的誤導訊息、外來備份、保留的 worktree、採用自己較新的
// 備份、封存期間的重建和備份清單。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('change sets on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	const { state, refusal, harness, member, writeMarker, manifestAt, reopen, backedUp, quietly, pushCraftedBackup, remoteCommitTree, isAncestorIn, auditOf } = useChangeSetsSuite(kind)
	let database: PlatformDatabase
	let projects: ProjectService
	let store: ChangeSetStore
	let base: string
	beforeAll(() => {
		({ database, projects, store, base } = state())
	})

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
		const foreign = pushCraftedBackup(h.remote, opened.id, opened.baseCommit, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('fr-FR')) }), ['Specdesk-Created-By: X <account:x>', 'Specdesk-Title: foreign'])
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
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('zh-TW'))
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
		// 資料庫來自比較舊、還沒有這個變更集的備份。
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', opened.id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', opened.id).execute()
		await h.close()
		// 關掉之後才打開備份：寫入排的備份是延遲的，先打開的話，機器慢時會把比較新的內容推上去。
		await database.db.updateTable('project_repositories').set({ change_set_backups: 1 }).where('project_id', '=', h.projectId).execute()
		const h2 = await reopen(h)
		const restored = await h2.service.restoreBackup(h2.projectId, opened.id, h2.admin)
		const containing = git(h.clone, 'for-each-ref', '--contains', newer.changeSet.headCommit, '--format=%(refname)').trim().split('\n')
		expect(containing.some(ref => ref.startsWith(`refs/specdesk/orphans/${opened.id}/`))).toBe(true)
		const kept = (await auditOf(h.projectId, 'change_set.worktree_kept'))[0]
		expect(kept?.details).toMatchObject({ head: newer.changeSet.headCommit })
		expect(restored.salvagedPath).toMatch(/^salvage\/orphan-/u)
		expect(JSON.parse(readFileSync(join(h.layout.root, restored.salvagedPath!, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(settingsMarked('ja-JP'))
		expect(manifestAt(h.layout.clone, restored.headCommit)).toMatchObject(settingsMarked('zh-TW'))
	})

	it('does not adopt uncommitted changes of an unknown writer from a broken clone\'s kept worktree; keeps and records them (23 §5.5)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'salvage unknown writer' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.registry.unload(h.projectId)
		editJson(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('fr-FR')) })
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('zh-TW'))
		expect(after.salvagedPath).toMatch(/^salvage\//u)
		expect(JSON.parse(readFileSync(join(h.layout.root, after.salvagedPath!, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(settingsMarked('fr-FR'))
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
		editJson(join(worktree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('fr-FR')) })
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('zh-TW'))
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
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('ja-JP'))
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
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('ja-JP'))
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
})
