import { rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { PersistenceError } from '../src/persistence/errors'
import { deleteProjectChangeSetRows, type ChangeSetStore } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import type { ProjectService } from '../src/platform/projects/service'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { projectDataLayout } from '../src/server/projects/layout'
import { TEST_DATABASE_KINDS } from './support/database'
import { FOREIGN_OWNER_MARKER, git, installForeignOwnerGit } from './support/git'
import { CLI, GIT_HEAVY_MS, pushToRemote, renameNote, setModules, useMergeSuite, type Account, type Harness } from './support/merge-suite'
import { stopGitWhen } from './support/stopped-git'
import { deferred } from './support/storage-project'

// 結果說實話，以及資料庫從備份還原之後的核准（DevilTea/specdesk#347；D182、D541、D543、D544、D579 (9)）。驗收：
// - 同步、寫入做到一半失敗，內容可能已經改了時，不說沒有改，請人重新讀取；確定退回去的照舊說沒有改。
// - 改目標之後同步失敗或等不到鎖時，說目標已經改了；一開始就等不到鎖的，什麼都沒改。
// - 資料庫還原之後，寫入序號重複也不能把核准算到沒看過的內容上；沒有還原時，沒有衝突的同步不影響核准（D133）。
// - 備份或內部的 commit 裡的寫入者對不到帳號時，在操作紀錄標明，不擋核准。

vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

const UNCHANGED = /not changed|nothing was (?:changed|moved)/iu
const READ_AGAIN = /read the change set again/iu

describe.each(TEST_DATABASE_KINDS)('uncertain results on %s', (kind) => {
	const { state, account, refusal, quietly, auditOf, harness } = useMergeSuite(kind)
	let database: PlatformDatabase
	let projects: ProjectService
	let store: ChangeSetStore
	beforeAll(() => {
		({ database, projects, store } = state())
	})

	const recordOf = async (h: Harness, id: string) => (await store.get(h.projectId, id))!
	const write = (h: Harness, id: string, name: string, actor: Account = h.admin) => h.service.write(h.projectId, id, actor, { categories: ['config'], run: engine => renameNote(engine, name) })
	const open = (h: Harness) => h.service.open(h.projectId, { title: '結果說實話' }, h.admin)
	const advanceMain = (h: Harness, name = 'code.txt') => pushToRemote(h.remote, workTree => writeFileSync(join(workTree, name), 'code\n'))

	const worktreeOf = (h: Harness, id: string) => join(projectDataLayout(h.home, h.projectId).worktrees, id)

	/** 變更集的 worktree 的 `index.lock`：在的時候，改 worktree 的 git 都失敗。 */
	function lockWorktree(h: Harness, id: string): () => void {
		const lock = git(worktreeOf(h, id), 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock').trim()
		writeFileSync(lock, '')
		return () => rmSync(lock, { force: true })
	}

	/** 變更集的 worktree 屬於別的使用者，git 不肯用（D215，`change_set.local_configuration`）。 */
	async function disownWorktree(h: Harness, id: string): Promise<() => void> {
		const restorePath = await installForeignOwnerGit(join(h.home, 'foreign-owner-git'))
		const unmark = markForeign(h, id)
		return () => {
			unmark()
			restorePath()
		}
	}

	/** {@link disownWorktree} 的標記；git 的 session 開始之後才換擁有者時，包裝要先裝好。 */
	function markForeign(h: Harness, id: string): () => void {
		const marker = join(h.clone, '.git', 'worktrees', id, FOREIGN_OWNER_MARKER)
		writeFileSync(marker, '')
		return () => rmSync(marker)
	}

	/** 變更集的 ref 不見（例如資料目錄遺失了一部分）；worktree 有沒有 commit 的檔案，所以下一步一定會先照 Git 補齊。 */
	function loseRef(h: Harness, id: string): () => void {
		const head = git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${id}`).trim()
		const stray = join(worktreeOf(h, id), '.specdesk', 'stray.txt')
		git(h.clone, 'update-ref', '-d', `refs/specdesk/change-sets/${id}`)
		writeFileSync(stray, 'stray\n')
		return () => {
			rmSync(stray, { force: true })
			git(h.clone, 'update-ref', `refs/specdesk/change-sets/${id}`, head)
		}
	}

	describe('a sync, retarget or write that failed half way', () => {
		it.each(['git', 'busy', 'owner'] as const)('does not say a sync changed nothing when the refs already moved (%s)', async (failure) => {
			const hook: { run?: (id: string) => void | Promise<void> } = {}
			const h = await harness({ changeSets: { afterSyncRefs: async id => hook.run?.(id) } })
			const { id } = await open(h)
			await write(h, id, '改過')
			const before = await recordOf(h, id)
			const target = advanceMain(h)
			let unlock = () => {}
			const restorePath = await installForeignOwnerGit(join(h.home, 'foreign-owner-git'))
			hook.run = (changeSetId) => {
				if (failure === 'busy') throw new PersistenceError('persistence.lock_busy', 'busy')
				unlock = failure === 'git' ? lockWorktree(h, changeSetId) : markForeign(h, changeSetId)
			}
			const error = await quietly(() => refusal(h.service.sync(h.projectId, id, h.admin))).finally(restorePath)
			expect(error).toMatchObject({ code: 'change_set.git_failed' })
			expect(error.message).not.toMatch(UNCHANGED)
			expect(error.message).toMatch(READ_AGAIN)
			unlock()
			delete hook.run
			// 真的改了：重新讀取時照 Git 補齊。
			await quietly(() => h.service.read(h.projectId, id, h.admin, async () => undefined))
			expect(before.baseCommit).not.toBe(target)
			expect((await recordOf(h, id)).baseCommit).toBe(target)
		}, GIT_HEAVY_MS)

		it('still says a sync changed nothing when it failed before moving anything', async () => {
			const h = await harness()
			const { id } = await open(h)
			await write(h, id, '改過')
			const before = await recordOf(h, id)
			advanceMain(h)
			await quietly(() => h.fetcher.fetchNow(h.projectId))
			await store.recordSync(h.projectId, id, { baseCommit: before.baseCommit, headCommit: before.headCommit, conflicts: [], consumedSync: false }, { kind: 'system' })
			git(h.clone, 'update-ref', `refs/specdesk/change-sets/${id}`, before.headCommit)
			await h.registry.unload(h.projectId)
			const stopped = await stopGitWhen('refs/remotes/origin/main^{commit}')
			try {
				expect((await quietly(() => refusal(h.service.sync(h.projectId, id, h.admin)))).message).toMatch(UNCHANGED)
			}
			finally { await stopped.restore() }
		}, GIT_HEAVY_MS)

		it.each(['git', 'owner'] as const)('does not say a failed write changed nothing when it could not be rolled back and is committed later (%s)', async (failure) => {
			const hook: { run?: (id: string) => void | Promise<void> } = {}
			const h = await harness({ changeSets: { beforeWriteCommit: async id => hook.run?.(id) } })
			const { id } = await open(h)
			let unlock = () => {}
			hook.run = async (changeSetId) => { unlock = failure === 'git' ? lockWorktree(h, changeSetId) : await disownWorktree(h, changeSetId) }
			const error = await quietly(() => refusal(write(h, id, '之後才進去')))
			unlock()
			delete hook.run
			expect(error).toMatchObject({ code: 'change_set.git_failed' })
			expect(error.message).not.toMatch(UNCHANGED)
			expect(error.message).toMatch(READ_AGAIN)
			await quietly(() => h.service.read(h.projectId, id, h.admin, async () => undefined))
			expect((await recordOf(h, id)).writeSequence).toBe(1)
			expect((await h.service.get(h.projectId, id, h.admin)).changedPaths).toHaveLength(1)
		}, GIT_HEAVY_MS)

		it('does not say catching up with Git changed nothing when it failed while adopting a commit the database did not know', async () => {
			const h = await harness()
			const { id } = await open(h)
			await write(h, id, '改過')
			await h.registry.unload(h.projectId)
			// 寫入 commit 之後、移動 ref 之前中斷；補齊時 ref 又被鎖住。
			git(worktreeOf(h, id), '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'interrupted')
			const committed = git(worktreeOf(h, id), 'rev-parse', 'HEAD').trim()
			const lock = join(h.clone, '.git', 'refs', 'specdesk', 'change-sets', `${id}.lock`)
			writeFileSync(lock, '')
			const read = () => quietly(() => h.service.read(h.projectId, id, h.admin, async () => undefined))
			const error = await refusal(read())
			rmSync(lock)
			expect(error).toMatchObject({ code: 'change_set.git_failed' })
			expect(error.message).not.toMatch(UNCHANGED)
			expect(error.message).toMatch(READ_AGAIN)
			await read()
			expect((await recordOf(h, id)).headCommit).toBe(committed)
		}, GIT_HEAVY_MS)

		it('still says a failed write changed nothing once it was rolled back', async () => {
			const hook: { run?: (id: string) => void | Promise<void> } = {}
			const h = await harness({ changeSets: { afterWriteCommit: async () => hook.run?.('') } })
			const { id } = await open(h)
			const before = await recordOf(h, id)
			hook.run = () => { throw new PersistenceError('persistence.lock_busy', 'busy') }
			await expect(quietly(() => write(h, id, '退回去'))).rejects.toMatchObject({ code: 'persistence.lock_busy' })
			delete hook.run
			await h.service.read(h.projectId, id, h.admin, async () => undefined)
			expect(await recordOf(h, id)).toMatchObject({ headCommit: before.headCommit, writeSequence: 0 })
		}, GIT_HEAVY_MS)

		/** 有另一個目標分支（內容和 main 不同）的專案；變更集服務等 git 鎖最多 200 毫秒。 */
		async function retargetable() {
			const gitLock = createProjectGitLock({ waitMs: 200 })
			const hook: { run?: (id: string) => void | Promise<void> } = {}
			const h = await harness({ changeSets: { gitLock, afterSyncRefs: async id => hook.run?.(id) } })
			git(h.remote.workTree, 'push', '-q', 'origin', 'main:release/2.0')
			git(h.remote.workTree, 'fetch', '-q', 'origin')
			pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'), { branch: 'release/2.0' })
			const { id } = await open(h)
			await write(h, id, '改過')
			await quietly(() => h.fetcher.fetchNow(h.projectId))
			return { h, id, gitLock, hook, retarget: () => quietly(() => h.service.retarget(h.projectId, id, { targetBranch: 'release/2.0' }, h.admin)) }
		}

		it('changes nothing when a retarget cannot get the git lock (D544 (3))', async () => {
			const { h, id, gitLock, retarget } = await retargetable()
			const release = deferred()
			const held = gitLock.exclusive(h.projectId, () => release.promise)
			await expect(retarget()).rejects.toMatchObject({ code: 'persistence.lock_busy' })
			release.resolve()
			await held
			expect(await recordOf(h, id)).toMatchObject({ targetBranch: 'main', targetGeneration: 0 })
			expect(await retarget()).toMatchObject({ targetBranch: 'release/2.0', targetGeneration: 1 })
		}, GIT_HEAVY_MS)

		it('says the target already changed when the git lock is taken right after the target was recorded', async () => {
			const { h, id, gitLock, retarget } = await retargetable()
			const release = deferred()
			let held: Promise<void> | undefined
			const original = store.retarget.bind(store)
			const spy = vi.spyOn(store, 'retarget').mockImplementation(async (...input) => {
				const record = await original(...input)
				held = gitLock.exclusive(h.projectId, () => release.promise)
				return record
			})
			let error
			try { error = await refusal(retarget()) }
			finally {
				spy.mockRestore()
				release.resolve()
				await held
			}
			expect(error).toMatchObject({ code: 'change_set.git_failed' })
			expect(error.message).not.toMatch(UNCHANGED)
			expect(error.message).toContain('now targets release/2.0')
			expect(error.message).toMatch(READ_AGAIN)
			expect(await recordOf(h, id)).toMatchObject({ targetBranch: 'release/2.0', targetGeneration: 1 })
			// 照訊息說的，再同步一次就好。
			const synced = await quietly(() => h.service.sync(h.projectId, id, h.admin))
			expect(synced.baseCommit).toBe(git(h.remote.path, 'rev-parse', 'refs/heads/release/2.0').trim())
		}, GIT_HEAVY_MS)

		const broken = [
			['its Git data is missing', 'change_set.unavailable', /Git data is missing/u, loseRef],
			['its worktree belongs to someone else', 'change_set.local_configuration', /wrong owner or permissions/u, disownWorktree],
		] as const

		it.each(broken.flatMap(([why, code, , breakIt]) => [[why, 'open', code, breakIt], [why, 'closed', code, breakIt]] as const))('changes nothing when %s before the target is recorded (engine %s)', async (_why, engine, code, breakIt) => {
			const { h, id, retarget } = await retargetable()
			if (engine === 'closed') await h.registry.unload(h.projectId)
			const repair = await breakIt(h, id)
			let error
			try { error = await refusal(retarget()) }
			finally { repair() }
			expect(error).toMatchObject({ code })
			expect(await recordOf(h, id)).toMatchObject({ targetBranch: 'main', targetGeneration: 0 })
			expect(await retarget()).toMatchObject({ targetBranch: 'release/2.0', targetGeneration: 1 })
		}, GIT_HEAVY_MS)

		it.each(broken)('says the target already changed, and why, when %s right after the target was recorded', async (_why, _code, reason, breakIt) => {
			const { h, id, retarget } = await retargetable()
			let repair = () => {}
			const original = store.retarget.bind(store)
			const spy = vi.spyOn(store, 'retarget').mockImplementation(async (...input) => {
				const record = await original(...input)
				repair = await breakIt(h, id)
				return record
			})
			let error
			try { error = await refusal(retarget()) }
			finally {
				spy.mockRestore()
				repair()
			}
			expect(error).toMatchObject({ code: 'change_set.git_failed' })
			expect(error.message).not.toMatch(UNCHANGED)
			expect(error.message).toContain('now targets release/2.0')
			expect(error.message).toMatch(reason)
			expect(error.message).toMatch(READ_AGAIN)
			expect(await recordOf(h, id)).toMatchObject({ targetBranch: 'release/2.0', targetGeneration: 1 })
			const synced = await quietly(() => h.service.sync(h.projectId, id, h.admin))
			expect(synced.baseCommit).toBe(git(h.remote.path, 'rev-parse', 'refs/heads/release/2.0').trim())
		}, GIT_HEAVY_MS)

		it('says the target already changed when the sync of a retarget fails', async () => {
			const { h, id, hook, retarget } = await retargetable()
			let unlock = () => {}
			hook.run = (changeSetId) => { unlock = lockWorktree(h, changeSetId) }
			const error = await refusal(retarget())
			unlock()
			delete hook.run
			expect(error).toMatchObject({ code: 'change_set.git_failed' })
			expect(error.message).not.toMatch(UNCHANGED)
			expect(error.message).toContain('now targets release/2.0')
			expect((await recordOf(h, id)).targetBranch).toBe('release/2.0')
		}, GIT_HEAVY_MS)
	})

	/** 記下資料庫現在的內容；回傳的函式把這個變更集的紀錄（包括操作紀錄）換回那時的。 */
	async function databaseBackup(id: string): Promise<() => Promise<void>> {
		const row = await database.db.selectFrom('change_sets').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
		const authors = await database.db.selectFrom('change_set_authors').selectAll().where('change_set_id', '=', id).execute()
		const events = (await database.db.selectFrom('audit_log').select('id').where('target_id', '=', id).execute()).map(event => event.id)
		return async () => {
			await database.db.updateTable('change_sets').set(row).where('id', '=', id).execute()
			await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', id).execute()
			if (authors.length > 0) await database.db.insertInto('change_set_authors').values(authors).execute()
			await database.db.deleteFrom('audit_log').where('target_id', '=', id).where('id', 'not in', events).execute()
		}
	}

	async function catchUp(h: Harness) {
		await h.registry.unload(h.projectId)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
	}

	/** 頁面上看到的版本。 */
	type Seen = Readonly<{ writeSequence: number; targetGeneration: number; headCommit: string }>
	const see = async (h: Harness, id: string): Promise<Seen> => {
		const { writeSequence, targetGeneration, headCommit } = await h.service.get(h.projectId, id, h.admin)
		return { writeSequence, targetGeneration, headCommit }
	}
	const approve = (h: Harness, id: string, seen: Omit<Seen, 'headCommit'> & Readonly<{ headCommit?: unknown }>, actor: Account = h.admin) => h.approvals.approve(h.projectId, id, { ...seen, roleIds: [h.settingsRole] }, actor)
	const withoutBackups = (h: Harness) => h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)

	describe('approving after the database was restored from a backup', () => {
		it('refuses content the approver did not see although the write sequence is the same: later writes were recovered from Git (D182)', async () => {
			const h = await harness()
			await withoutBackups(h)
			const { id } = await open(h)
			await write(h, id, '第一次')
			await h.service.markReady(h.projectId, id, h.admin)
			const restoreDatabase = await databaseBackup(id)
			await write(h, id, '頁面上看到的')
			const seen = await see(h, id)
			await write(h, id, '沒有看過的')
			await restoreDatabase()
			await catchUp(h)
			const now = await see(h, id)
			expect(now).toMatchObject({ writeSequence: seen.writeSequence, targetGeneration: seen.targetGeneration })
			await expect(approve(h, id, seen)).rejects.toMatchObject({ code: 'approval.stale' })
			expect((await h.approvals.status(h.projectId, id, h.admin)).approvals).toEqual([])
			expect((await approve(h, id, now)).evaluation.satisfied).toBe(true)
		}, GIT_HEAVY_MS)

		it('refuses it as well when the data directory was restored with the database and someone wrote again', async () => {
			const h = await harness()
			await withoutBackups(h)
			const { id } = await open(h)
			await write(h, id, '第一次')
			await h.service.markReady(h.projectId, id, h.admin)
			const old = await recordOf(h, id)
			const restoreDatabase = await databaseBackup(id)
			await write(h, id, '頁面上看到的')
			const seen = await see(h, id)
			await restoreDatabase()
			await h.registry.unload(h.projectId)
			git(worktreeOf(h, id), 'reset', '-q', '--hard', old.headCommit)
			git(h.clone, 'update-ref', `refs/specdesk/change-sets/${id}`, old.headCommit)
			await write(h, id, '還原之後寫的')
			const now = await see(h, id)
			expect(now).toMatchObject({ writeSequence: seen.writeSequence, targetGeneration: seen.targetGeneration })
			await expect(approve(h, id, seen)).rejects.toMatchObject({ code: 'approval.stale' })
			expect((await approve(h, id, now)).evaluation.satisfied).toBe(true)
		}, GIT_HEAVY_MS)

		it('still takes an approval of what was shown before clean syncs, and one that names no commit (D133, D182)', async () => {
			const h = await harness()
			const { id } = await open(h)
			await write(h, id, '改過')
			await h.service.markReady(h.projectId, id, h.admin)
			const written = await see(h, id)
			advanceMain(h, 'one.txt')
			await quietly(() => h.service.sync(h.projectId, id, h.admin))
			const first = await see(h, id)
			advanceMain(h, 'two.txt')
			await quietly(() => h.service.sync(h.projectId, id, h.admin))
			const second = await see(h, id)
			expect(new Set([written, first, second].map(seen => seen.headCommit)).size).toBe(3)
			for (const seen of [written, first, second, { writeSequence: 1, targetGeneration: 0 }]) expect((await approve(h, id, seen)).evaluation.satisfied).toBe(true)
			await expect(approve(h, id, { ...second, headCommit: '0'.repeat(40) })).rejects.toMatchObject({ code: 'approval.stale' })
			await expect(approve(h, id, { ...second, headCommit: 'main' })).rejects.toMatchObject({ code: 'approval.invalid_input' })
		}, GIT_HEAVY_MS)

		it('still takes an approval of what was shown before a sync after uncommitted changes were discarded (D133)', async () => {
			const h = await harness()
			const { id } = await open(h)
			await write(h, id, '改過')
			await h.service.markReady(h.projectId, id, h.admin)
			const seen = await see(h, id)
			advanceMain(h)
			await quietly(() => h.service.sync(h.projectId, id, h.admin))
			await h.registry.unload(h.projectId)
			writeFileSync(join(worktreeOf(h, id), '.specdesk', 'stray.txt'), 'stray\n')
			await quietly(() => h.service.read(h.projectId, id, h.admin, async () => undefined))
			expect((await auditOf(h.projectId, id)).filter(event => event.details?.discarded === true)).toHaveLength(1)
			const now = await see(h, id)
			expect(now).toMatchObject({ writeSequence: seen.writeSequence, targetGeneration: seen.targetGeneration })
			expect(now.headCommit).not.toBe(seen.headCommit)
			expect((await approve(h, id, seen)).evaluation.satisfied).toBe(true)
		}, GIT_HEAVY_MS)

		it('takes an approval of a change set whose head moved with the target it was retargeted to', async () => {
			const h = await harness()
			git(h.remote.workTree, 'push', '-q', 'origin', 'main:release/2.0')
			const { id } = await open(h)
			await write(h, id, '改過')
			await h.service.markReady(h.projectId, id, h.admin)
			await quietly(() => h.service.retarget(h.projectId, id, { targetBranch: 'release/2.0' }, h.admin))
			const seen = await see(h, id)
			git(h.remote.workTree, 'fetch', '-q', 'origin')
			pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'), { branch: 'release/2.0' })
			await quietly(() => h.service.sync(h.projectId, id, h.admin))
			expect((await see(h, id)).headCommit).not.toBe(seen.headCommit)
			expect((await approve(h, id, seen)).evaluation.satisfied).toBe(true)
		}, GIT_HEAVY_MS)
	})

	describe('writers whose account the database does not have (D579 (9))', () => {
		/** 備份資料庫之後才建立帳號、加入專案、寫入的人；`forget` 是資料庫還原之後沒有這個帳號。 */
		async function laterWriter(h: Harness) {
			const writer = await account()
			await projects.addMember(h.projectId, { accountId: writer.accountId, roleIds: [h.settingsRole] }, CLI)
			return { writer, forget: async () => {
				await projects.removeMember(h.projectId, writer.accountId, CLI)
				for (const table of ['account_passwords', 'account_setup_links', 'account_sessions'] as const) await database.db.deleteFrom(table).where('account_id', '=', writer.accountId).execute()
				await database.db.deleteFrom('accounts').where('id', '=', writer.accountId).execute()
			} }
		}

		async function backedUp(h: Harness, id: string) {
			await vi.waitFor(async () => {
				const record = await recordOf(h, id)
				expect(record).toMatchObject({ backupSequence: record.writeSequence, backupPendingCommit: null })
			}, { timeout: 20_000, interval: 25 })
		}

		const marked = async (h: Harness, id: string, action: string) => (await auditOf(h.projectId, id)).filter(event => event.action === action && event.details?.unknownWriters === true).length

		it('says so in the operation log when the database is caught up from the commits, and does not block approvals', async () => {
			const h = await harness()
			await withoutBackups(h)
			const { id } = await open(h)
			await write(h, id, '第一次')
			const restoreDatabase = await databaseBackup(id)
			const { writer, forget } = await laterWriter(h)
			await h.service.write(h.projectId, id, writer, { categories: ['config'], run: engine => setModules(engine, ['ui']) })
			await restoreDatabase()
			await forget()
			await catchUp(h)
			expect((await store.authors(id)).map(author => author.accountId)).toContain(writer.accountId)
			expect(await marked(h, id, 'change_set.recovered')).toBe(1)
			await h.service.markReady(h.projectId, id, h.admin)
			expect((await approve(h, id, await see(h, id))).evaluation.satisfied).toBe(true)
		}, GIT_HEAVY_MS)

		it('says so when the change set is rebuilt from its backup, and when a backup is restored on another platform', async () => {
			const h = await harness()
			const { id } = await open(h)
			await write(h, id, '第一次')
			await backedUp(h, id)
			const restoreDatabase = await databaseBackup(id)
			const { writer, forget } = await laterWriter(h)
			await h.service.write(h.projectId, id, writer, { categories: ['config'], run: engine => setModules(engine, ['ui']) })
			await backedUp(h, id)
			await restoreDatabase()
			await forget()
			await h.registry.unload(h.projectId)
			await rm(projectDataLayout(h.home, h.projectId).root, { recursive: true, force: true })
			await quietly(() => h.fetcher.fetchNow(h.projectId))
			expect(await marked(h, id, 'change_set.restored')).toBe(1)
			await h.service.markReady(h.projectId, id, h.admin)
			expect((await approve(h, id, await see(h, id))).evaluation.satisfied).toBe(true)

			// 資料庫裡沒有這個變更集：從備份還原。
			await backedUp(h, id)
			await database.db.transaction().execute(trx => deleteProjectChangeSetRows(trx, h.projectId))
			await quietly(() => h.service.restoreBackup(h.projectId, id, h.admin))
			expect(await marked(h, id, 'change_set.restored')).toBe(2)
		}, GIT_HEAVY_MS)

		it('does not mark a rebuild whose writers all have an account', async () => {
			const h = await harness()
			const { id } = await open(h)
			await write(h, id, '第一次')
			await backedUp(h, id)
			await h.registry.unload(h.projectId)
			await rm(projectDataLayout(h.home, h.projectId).root, { recursive: true, force: true })
			await quietly(() => h.fetcher.fetchNow(h.projectId))
			const restored = (await auditOf(h.projectId, id)).filter(event => event.action === 'change_set.restored')
			expect(restored).toHaveLength(1)
			expect(restored[0]!.details).not.toHaveProperty('unknownWriters')
		}, GIT_HEAVY_MS)
	})
})
