import { readFileSync, writeFileSync } from 'node:fs'
import { chmod, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { ApprovalError, type ApprovalStore } from '../src/platform/change-sets/approvals'
import type { ChangeSetStore } from '../src/platform/change-sets/store'
import { formatWriteMessage, specdeskTrailerLines } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import type { ProjectService } from '../src/platform/projects/service'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import { projectDataLayout } from '../src/server/projects/layout'
import { TEST_DATABASE_KINDS } from './support/database'
import { git } from './support/git'
import { CLI, GIT_HEAVY_MS, mergesOf, pushToRemote, remoteHead, renameNote, setModules, useMergeSuite, WORKSPACE, type Account, type Harness } from './support/merge-suite'

// 從遠端備份重建變更集之後的寫入者和 merge，以及資料庫照 Git 補齊時的寫入者（D541、D543；23 §3 第 7 點、§5 第 5 點，22 §2）。驗收：
// - 採用的備份裡有資料庫不知道的寫入時，寫入者加進寫入紀錄，不知道寫過哪些分類；設定成「核准人必須不是作者」時，重建之後他不能
//   核准這個變更集改到的任何分類。資料庫已經認得的人也一樣。
// - 只有資料庫從比較舊的備份還原、資料目錄或 worktree 還在時也一樣；一般的中斷不會多標。
// - 內部的 commit 帶寫入者和分類（D543）：資料庫照 Git 補齊時照它記，不靠備份，分類是真正的分類；同步、改目標、解衝突、重建之後也一樣。
//   以前的版本留下的 commit 沒有寫：有備份照 D541，沒有就在操作紀錄標明。merge 進目標分支的 commit 不變。
// - 備份就是資料庫記下的那一份時，已經有的寫入紀錄不變。
// - merge 結果不明時資料目錄遺失：結果確定之前不重建，內容、寫入序號和核准都不動，也不能寫入；確定沒有 merge 才重建，已經 merge
//   就直接標成已 merge。服務重新啟動之後也一樣。

vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

/** `true` 時內部的 commit 照以前的版本寫，不帶寫入者（D543）。 */
const legacyCommits = vi.hoisted(() => ({ on: false }))
vi.mock('../src/platform/change-sets/trailers', async (importOriginal) => {
	const original = await importOriginal<typeof import('../src/platform/change-sets/trailers')>()
	return { ...original, formatWriteMessage: (...input: Parameters<typeof original.formatWriteMessage>) => legacyCommits.on ? input[0] : original.formatWriteMessage(...input) }
})

/** 目標分支的設定：每個分類一位核准，核准人必須不是作者。 */
const NO_SELF_APPROVAL = async (workTree: string) => {
	await WORKSPACE(workTree)
	const path = join(workTree, '.specdesk', 'workspace.json')
	const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
	const one = [{ kind: 'permission', count: 1 }]
	writeFileSync(path, `${JSON.stringify({ ...manifest, approvals: { allowSelfApproval: false, distinctApprovers: false, rules: { config: one, semantic: one } } }, null, '\t')}\n`)
}

describe.each(TEST_DATABASE_KINDS)('rebuilding change sets from their backups on %s', (kind) => {
	const { state, account, refusal, quietly, auditOf, harness, approvedChangeSet } = useMergeSuite(kind)
	let database: PlatformDatabase
	let projects: ProjectService
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
	afterEach(() => {
		legacyCommits.on = false
	})
	beforeAll(() => {
		({ database, projects, store, approvalStore } = state())
	})

	const refOf = (id: string) => `refs/specdesk/change-sets/${id}`

	/** 等最新的內容備份到遠端、而且記進資料庫。 */
	async function backedUp(h: Harness, id: string): Promise<string> {
		return vi.waitFor(async () => {
			const record = (await store.get(h.projectId, id))!
			expect(record).toMatchObject({ backupSequence: record.writeSequence, backupPendingCommit: null })
			expect(git(h.remote.path, 'rev-parse', refOf(id), `${refOf(id)}^1`).trim().split('\n')).toEqual([record.backupCommit, record.headCommit])
			return record.backupCommit!
		}, { timeout: 20_000, interval: 25 })
	}

	/** 不讓人核准自己寫的專案；「專案設定」職責可以寫和核准 `config`、`semantic`。 */
	async function strict() {
		const h = await harness({ prepare: NO_SELF_APPROVAL })
		const role = (await projects.listRoles(h.projectId, CLI)).find(item => item.id === h.settingsRole)!
		await projects.updateRole(h.projectId, h.settingsRole, { permissions: [...role.permissions, 'semantic.write', 'semantic.approve'] }, CLI)
		const member = async () => {
			const actor = await account()
			await projects.addMember(h.projectId, { accountId: actor.accountId, roleIds: [h.settingsRole] }, CLI)
			return actor
		}
		return { h, member }
	}

	const writeSettings = (h: Harness, id: string, actor: Account) => h.service.write(h.projectId, id, actor, { categories: ['config'], run: engine => setModules(engine, ['ui']) })
	const writeNote = (h: Harness, id: string, actor: Account) => h.service.write(h.projectId, id, actor, { categories: ['config'], run: engine => renameNote(engine, '改過') })
	const writeFeature = (h: Harness, id: string, actor: Account) => h.service.write(h.projectId, id, actor, { categories: ['semantic'], run: async (engine) => {
		await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'feature', data: { title: '訂購', summary: '訂購商品。' } }] })
	} })

	/** 記下資料庫現在的內容；回傳的函式把這個變更集的紀錄換回那時的（資料庫從比較舊的備份還原）。 */
	async function databaseBackup(id: string): Promise<() => Promise<void>> {
		const row = await database.db.selectFrom('change_sets').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
		const authors = await database.db.selectFrom('change_set_authors').selectAll().where('change_set_id', '=', id).execute()
		return async () => {
			await database.db.updateTable('change_sets').set(row).where('id', '=', id).execute()
			await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', id).execute()
			if (authors.length > 0) await database.db.insertInto('change_set_authors').values(authors).execute()
		}
	}

	/** 資料目錄遺失（資料庫還在），下一次 fetch 重新 clone。 */
	async function loseDataDirectory(h: Harness) {
		await h.registry.unload(h.projectId)
		await rm(projectDataLayout(h.home, h.projectId).root, { recursive: true, force: true })
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true, recloned: true })
	}

	async function authorsOf(h: Harness, id: string) {
		return Object.fromEntries((await h.service.get(h.projectId, id, h.admin)).authors.map(author => [author.accountId, [...author.categories].sort()]))
	}

	async function approveAs(h: Harness, id: string, actor: Account) {
		const record = (await store.get(h.projectId, id))!
		return h.approvals.approve(h.projectId, id, { writeSequence: record.writeSequence, targetGeneration: record.targetGeneration, roleIds: [h.settingsRole] }, actor)
	}

	async function expectSelfApprovalRefused(h: Harness, id: string, actor: Account) {
		const error = await approveAs(h, id, actor).then(() => undefined, (reason: unknown) => reason)
		expect(error).toBeInstanceOf(ApprovalError)
		expect(error).toMatchObject({ code: 'approval.self_approval' })
	}

	it.each([{ interrupted: false }, { interrupted: 'before recording the rebuild' }, { interrupted: 'right after creating the refs' }])('refuses the approval of a writer the database did not know (stopped: $interrupted; D541, D23, D178)', async ({ interrupted }) => {
		const { h, member } = await strict()
		const writer = await member()
		const reviewer = await member()
		const { id } = await h.service.open(h.projectId, { title: '兩個人寫的' }, h.admin)
		await writeNote(h, id, h.admin)
		await backedUp(h, id)
		const restoreDatabase = await databaseBackup(id)
		await writeSettings(h, id, writer)
		await backedUp(h, id)
		await restoreDatabase()
		expect(await authorsOf(h, id)).toEqual({ [h.admin.accountId]: ['config'] })

		if (interrupted === 'before recording the rebuild') vi.spyOn(store, 'recordRebuilt').mockRejectedValueOnce(new Error('simulated crash'))
		// ref 建好之後的下一個資料庫動作就中斷：寫入者要在建立 ref 之前就記好。
		let recorded = 0
		const recordAuthors = store.recordAuthors.bind(store)
		const recording = vi.spyOn(store, 'recordAuthors').mockImplementation(async (...args) => {
			if (interrupted === 'right after creating the refs' && git(h.clone, 'for-each-ref', refOf(id)) !== '') throw new Error('simulated crash')
			recorded++
			return recordAuthors(...args)
		})
		if (interrupted === 'right after creating the refs') vi.spyOn(store, 'recordRebuilt').mockRejectedValueOnce(new Error('simulated crash'))
		await loseDataDirectory(h)
		expect(recorded).toBeGreaterThan(0)
		recording.mockRestore()
		if (interrupted) await quietly(() => h.fetcher.fetchNow(h.projectId))
		else expect(await store.get(h.projectId, id)).toMatchObject({ state: 'open', draft: true, contentLostAt: null })
		expect((await h.service.get(h.projectId, id, h.admin)).changedPaths).toContain('workspace.json')
		if ((await store.get(h.projectId, id))!.draft) await h.service.markReady(h.projectId, id, h.admin)
		await expectSelfApprovalRefused(h, id, writer)
		expect((await authorsOf(h, id))[writer.accountId]).toEqual(['*'])
		expect((await approveAs(h, id, reviewer)).evaluation.satisfied).toBe(true)
	}, GIT_HEAVY_MS)

	it('refuses the approval of a writer the database knew, for a category it did not know they wrote (D541)', async () => {
		const { h, member } = await strict()
		const writer = await member()
		const { id } = await h.service.open(h.projectId, { title: '同一個人又寫了別的分類' }, h.admin)
		await writeSettings(h, id, writer)
		await backedUp(h, id)
		const restoreDatabase = await databaseBackup(id)
		await writeFeature(h, id, writer)
		await backedUp(h, id)
		await restoreDatabase()
		expect(await authorsOf(h, id)).toEqual({ [writer.accountId]: ['config'] })

		await loseDataDirectory(h)
		await h.service.markReady(h.projectId, id, h.admin)
		await expectSelfApprovalRefused(h, id, writer)
		expect(await authorsOf(h, id)).toEqual({ [writer.accountId]: ['*', 'config'] })
	}, GIT_HEAVY_MS)

	it('keeps the categories the database recorded when the backup is the one it recorded, and only adds writers that are missing (D541, D178)', async () => {
		const { h, member } = await strict()
		const settings = await member()
		const features = await member()
		const { id } = await h.service.open(h.projectId, { title: '各寫各的分類' }, h.admin)
		await writeSettings(h, id, settings)
		await writeFeature(h, id, features)
		await backedUp(h, id)
		await loseDataDirectory(h)
		expect(await authorsOf(h, id)).toEqual({ [settings.accountId]: ['config'], [features.accountId]: ['semantic'] })
		// 兩個人照樣可以核准對方寫的分類（D178）。
		await h.service.markReady(h.projectId, id, h.admin)
		await approveAs(h, id, settings)
		expect((await approveAs(h, id, features)).evaluation.satisfied).toBe(true)

		// 以前的版本重建時採用了備份、卻沒有補寫入者：資料庫記得那個備份，但不認得其中一個人。
		await backedUp(h, id)
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', id).where('account_id', '=', features.accountId).execute()
		await loseDataDirectory(h)
		expect(await authorsOf(h, id)).toEqual({ [settings.accountId]: ['config'], [features.accountId]: ['*'] })
	}, GIT_HEAVY_MS)

	/** clone 壞掉、變更集的 worktree 還在：下一次 fetch 重新 clone，從保留的 worktree 救回內容。 */
	async function breakClone(h: Harness) {
		await h.registry.unload(h.projectId)
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true, recloned: true })
	}

	/** 只有資料庫還原，資料目錄還在：下一次 fetch 照本機的 ref 補齊資料庫。 */
	async function catchUp(h: Harness) {
		await h.registry.unload(h.projectId)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
	}

	/** 補齊的操作紀錄有沒有標明「有寫入查不出是誰寫的」（D543）。 */
	async function unknownWritersOf(h: Harness, id: string) {
		return (await auditOf(h.projectId, id)).some(event => event.action === 'change_set.recovered' && event.details?.unknownWriters === true)
	}

	const disableBackups = (h: Harness) => h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)

	it('takes the writers and categories of writes that were never backed up from the commits (D543, D23, D178)', async () => {
		const { h, member } = await strict()
		const settings = await member()
		const features = await member()
		const base = remoteHead(h.remote)
		await disableBackups(h)
		const { id } = await h.service.open(h.projectId, { title: '沒有備份' }, h.admin)
		const restoreDatabase = await databaseBackup(id)
		await writeSettings(h, id, settings)
		await writeFeature(h, id, features)
		await restoreDatabase()
		// 有 push 權限的人推的備份 ref 不能用來記寫入者。
		const forged = git(h.remote.path, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', formatWriteMessage('x', id, [{ accountId: h.admin.accountId, via: '', category: 'config' }])).trim()
		git(h.remote.path, 'update-ref', refOf(id), forged)
		await catchUp(h)
		expect(await authorsOf(h, id)).toEqual({ [settings.accountId]: ['config'], [features.accountId]: ['semantic'] })
		expect((await store.authors(id)).map(author => author.displayName)).toEqual([expect.stringMatching(/^Person /u), expect.stringMatching(/^Person /u)])
		expect(await unknownWritersOf(h, id)).toBe(false)

		await h.service.markReady(h.projectId, id, h.admin)
		// 每個人只算自己寫的分類的作者：兩個人各自核准對方寫的，才通過。
		expect((await approveAs(h, id, settings)).evaluation.satisfied).toBe(false)
		expect((await approveAs(h, id, features)).evaluation.satisfied).toBe(true)

		// 內部的 commit 不會進目標分支，merge commit 的格式不變（22 §4.1、D86）。
		git(h.remote.path, 'update-ref', '-d', refOf(id))
		const { commit } = await quietly(() => h.merges.merge(h.projectId, id, h.admin))
		expect(git(h.remote.path, 'rev-list', `${base}..refs/heads/main`).trim().split('\n')).toEqual([commit])
		const lines = specdeskTrailerLines(git(h.remote.path, 'show', '-s', '--format=%B', commit))
		expect(lines.map(line => line.key)).toEqual(['Specdesk-Format', 'Specdesk-Kind', 'Specdesk-Change-Set', 'Specdesk-Target', 'Specdesk-Author', 'Specdesk-Author', 'Specdesk-Approved-By', 'Specdesk-Approved-By', 'Specdesk-Merged-By', 'Specdesk-Signature'])
		expect(lines[1]!.value).toBe('change-set')
		expect(lines.filter(line => line.key === 'Specdesk-Author').map(line => line.value)).toEqual([expect.stringMatching(/^Person \S+ <account:[^>]+>$/u), expect.stringMatching(/^Person \S+ <account:[^>]+>$/u)])
	}, GIT_HEAVY_MS)

	const setUpstreamModules = (workTree: string) => {
		const path = join(workTree, '.specdesk', 'workspace.json')
		writeFileSync(path, `${JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>, modules: ['api'] }, null, '\t')}\n`)
	}

	it.each(['sync', 'retarget', 'conflict', 'rebuild'] as const)('still knows every writer after the content was put into one new commit (%s; D543, D176, D178)', async (step) => {
		const { h, member } = await strict()
		const writer = await member()
		const features = await member()
		if (step !== 'rebuild') await disableBackups(h)
		const { id } = await h.service.open(h.projectId, { title: '重做成一個 commit' }, h.admin)
		await writeNote(h, id, h.admin)
		const restoreDatabase = await databaseBackup(id)
		await writeSettings(h, id, writer)
		await writeFeature(h, id, features)
		const before = (await store.get(h.projectId, id))!.headCommit
		const expected: Record<string, readonly string[]> = { [h.admin.accountId]: ['config'], [writer.accountId]: ['config'], [features.accountId]: ['semantic'] }
		if (step === 'sync') {
			pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
			await quietly(() => h.service.sync(h.projectId, id, h.admin))
		}
		else if (step === 'retarget') {
			git(h.remote.workTree, 'push', '-q', 'origin', 'main:release/2.0')
			git(h.remote.workTree, 'fetch', '-q', 'origin')
			pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'), { branch: 'release/2.0' })
			await quietly(() => h.service.retarget(h.projectId, id, { targetBranch: 'release/2.0' }, h.admin))
		}
		else if (step === 'conflict') {
			const resolver = await member()
			pushToRemote(h.remote, setUpstreamModules)
			expect((await quietly(() => h.service.sync(h.projectId, id, h.admin))).conflicts.map(conflict => conflict.path)).toEqual(['workspace.json'])
			await writeSettings(h, id, resolver)
			expected[resolver.accountId] = ['config']
		}
		else {
			await backedUp(h, id)
			await loseDataDirectory(h)
		}
		expect(git(h.clone, 'rev-list', refOf(id)).split('\n')).not.toContain(before)
		expect(await authorsOf(h, id)).toEqual(expected)
		await restoreDatabase()
		expect(await authorsOf(h, id)).toEqual({ [h.admin.accountId]: ['config'] })
		await catchUp(h)
		expect(await authorsOf(h, id)).toEqual(expected)
		expect(await unknownWritersOf(h, id)).toBe(false)
	}, GIT_HEAVY_MS)

	it('finds the writer although the sequence was used twice, after the database was restored twice without any backup (D543)', async () => {
		const { h, member } = await strict()
		const writer = await member()
		await disableBackups(h)
		const { id } = await h.service.open(h.projectId, { title: '沒有備份，還原兩次' }, h.admin)
		await writeNote(h, id, h.admin)
		const restoreFirst = await databaseBackup(id)
		for (const name of ['第二次', '第三次']) await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: engine => renameNote(engine, name) })
		const restoreSecond = await databaseBackup(id)
		const known = (await store.get(h.projectId, id))!.writeSequence
		await restoreFirst()
		await catchUp(h)
		await writeSettings(h, id, writer)
		expect((await store.get(h.projectId, id))!.writeSequence).toBe(known)
		await restoreSecond()
		expect(await authorsOf(h, id)).toEqual({ [h.admin.accountId]: ['config'] })
		await catchUp(h)
		expect(await authorsOf(h, id)).toEqual({ [h.admin.accountId]: ['config'], [writer.accountId]: ['config'] })
		await h.service.markReady(h.projectId, id, h.admin)
		await expectSelfApprovalRefused(h, id, writer)
	}, GIT_HEAVY_MS)

	it('says in the operation log that writers are unknown when commits of an earlier version do not name them (D543)', async () => {
		legacyCommits.on = true
		const { h, member } = await strict()
		const writer = await member()
		const later = await member()
		const { id } = await h.service.open(h.projectId, { title: '以前的版本寫的' }, h.admin)
		await writeNote(h, id, h.admin)
		const restoreDatabase = await databaseBackup(id)
		await writeSettings(h, id, writer)
		await backedUp(h, id)
		await disableBackups(h)
		// 最後一個備份之後的寫入：備份沒有列出，commit 也沒有寫。
		await writeFeature(h, id, later)
		await restoreDatabase()
		await quietly(() => catchUp(h))
		expect(await authorsOf(h, id)).toEqual({ [h.admin.accountId]: ['*', 'config'], [writer.accountId]: ['*'] })
		expect(await unknownWritersOf(h, id)).toBe(true)
	}, GIT_HEAVY_MS)

	it.each([{ legacy: false }, { legacy: true }])('neither marks more categories nor reports unknown writers for one ordinary interruption after an upgrade (the interrupted commit is from an earlier version: $legacy; D543, D178)', async ({ legacy }) => {
		legacyCommits.on = true
		const { h, member } = await strict()
		const writer = await member()
		const next = await member()
		const { id } = await h.service.open(h.projectId, { title: '升級之後的一般中斷' }, h.admin)
		await writeNote(h, id, h.admin)
		await writeSettings(h, id, writer)
		await backedUp(h, id)
		await disableBackups(h)
		// 寫入已經進 Git，資料庫只記到「正在寫」就中斷。
		legacyCommits.on = legacy
		const before = await database.db.selectFrom('change_sets').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
		await writeFeature(h, id, next)
		await database.db.updateTable('change_sets').set({ ...before, pending_writer: JSON.stringify({ accountId: next.accountId, via: '', displayName: '寫的人', inserted: ['semantic'] }) }).where('id', '=', id).execute()
		await catchUp(h)
		expect(await authorsOf(h, id)).toEqual({ [h.admin.accountId]: ['config'], [writer.accountId]: ['config'], [next.accountId]: ['semantic'] })
		expect(await unknownWritersOf(h, id)).toBe(false)
	}, GIT_HEAVY_MS)

	it.each([
		{ kept: 'data directory', recover: catchUp, action: 'change_set.recovered', legacy: true, repeated: false },
		{ kept: 'data directory, repeated sequence', recover: catchUp, action: 'change_set.recovered', legacy: true, repeated: true },
		{ kept: 'worktree (not the clone)', recover: breakClone, action: 'change_set.restored', legacy: false, repeated: false },
	])('refuses the approval of a writer an older database does not know (still there: $kept; D541, D178)', async ({ recover, action, legacy, repeated }) => {
		legacyCommits.on = legacy
		const { h, member } = await strict()
		const writer = await member()
		const { id } = await h.service.open(h.projectId, { title: '只有資料庫還原' }, h.admin)
		await writeNote(h, id, h.admin)
		await backedUp(h, id)
		const restoreDatabase = await databaseBackup(id)
		await writeSettings(h, id, writer)
		await backedUp(h, id)
		const { writeSequence } = (await store.get(h.projectId, id))!
		await restoreDatabase()
		// 資料庫還原過不只一次時，它記的寫入序號可能和備份一樣，寫入卻不同（D543）。
		if (repeated) await database.db.updateTable('change_sets').set({ write_sequence: writeSequence }).where('id', '=', id).execute()
		await recover(h)
		expect((await auditOf(h.projectId, id)).map(event => event.action)).toContain(action)
		expect(await unknownWritersOf(h, id)).toBe(false)
		expect((await h.service.get(h.projectId, id, h.admin)).changedPaths).toContain('workspace.json')
		await h.service.markReady(h.projectId, id, h.admin)
		await expectSelfApprovalRefused(h, id, writer)
		expect(await authorsOf(h, id)).toEqual({ [h.admin.accountId]: ['*', 'config'], [writer.accountId]: ['*'] })
		expect((await approveAs(h, id, await member())).evaluation.satisfied).toBe(true)
	}, GIT_HEAVY_MS)

	it('continues from the sequence of the local backup, so a writer is still known after the database is restored twice (D541, D210)', async () => {
		legacyCommits.on = true
		const { h, member } = await strict()
		const { id } = await h.service.open(h.projectId, { title: '資料庫還原兩次' }, h.admin)
		await writeNote(h, id, h.admin)
		await backedUp(h, id)
		const restoreFirst = await databaseBackup(id)
		for (const name of ['第二次', '第三次', '第四次']) {
			await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: engine => renameNote(engine, name) })
			await backedUp(h, id)
		}
		const newest = (await store.get(h.projectId, id))!.writeSequence
		const restoreSecond = await databaseBackup(id)
		await restoreFirst()
		await catchUp(h)
		expect((await store.get(h.projectId, id))!.writeSequence).toBe(newest + 1)

		const writer = await member()
		await writeSettings(h, id, writer)
		await backedUp(h, id)
		await restoreSecond()
		await catchUp(h)
		await h.service.markReady(h.projectId, id, h.admin)
		await expectSelfApprovalRefused(h, id, writer)
		expect((await authorsOf(h, id))[writer.accountId]).toEqual(['*'])
	}, GIT_HEAVY_MS)

	it('does not take an old backup pushed back for the newest one after the database is restored (D210, D541)', async () => {
		const { h } = await strict()
		const { id } = await h.service.open(h.projectId, { title: '舊的備份被推回去' }, h.admin)
		await writeNote(h, id, h.admin)
		await backedUp(h, id)
		const restoreDatabase = await databaseBackup(id)
		let old = ''
		for (const name of ['第二次', '第三次', '第四次']) {
			await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: engine => renameNote(engine, name) })
			old = await backedUp(h, id)
		}
		await restoreDatabase()
		await catchUp(h)
		await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: engine => renameNote(engine, '最新的') })
		expect(await backedUp(h, id)).not.toBe(old)
		git(h.remote.path, 'update-ref', refOf(id), old)
		await loseDataDirectory(h)
		// 不默默採用舊的：標出分歧和內容丟失，由人決定。
		expect(await store.get(h.projectId, id)).toMatchObject({ backupDivergedCommit: old })
		expect((await store.get(h.projectId, id))!.contentLostAt).not.toBeNull()
	}, GIT_HEAVY_MS)

	it('keeps the recorded categories when only one interrupted write is caught up (D541, D178)', async () => {
		const { h, member } = await strict()
		const writer = await member()
		const { id } = await h.service.open(h.projectId, { title: '一般的中斷' }, h.admin)
		await writeSettings(h, id, writer)
		await backedUp(h, id)
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		// 寫入已經進 Git，資料庫還沒記到就中斷，連還原也沒有做完。
		const restoreDatabase = await databaseBackup(id)
		const pending = await database.db.selectFrom('change_sets').select('head_commit').where('id', '=', id).executeTakeFirstOrThrow()
		await writeFeature(h, id, writer)
		await restoreDatabase()
		await store.recordAuthors(id, { accountId: writer.accountId, via: '', displayName: '寫的人' }, ['semantic'], true)
		await catchUp(h)
		expect((await store.get(h.projectId, id))!.headCommit).not.toBe(pending.head_commit)
		expect(await authorsOf(h, id)).toEqual({ [writer.accountId]: ['config', 'semantic'] })
	}, GIT_HEAVY_MS)

	/** 核准好、備份好、merge 的 push 斷在半路（物件留在遠端，分支沒有動）的變更集，接著資料目錄遺失。 */
	async function unknownMerge(landsFirst = false) {
		const h = await harness()
		const base = remoteHead(h.remote)
		const { id } = await approvedChangeSet(h)
		const backup = await backedUp(h, id)
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, '#!/bin/sh\ncp -R "$GIT_QUARANTINE_PATH"/. "$GIT_DIR/objects/"\nkill -9 $PPID\nexit 1\n')
		await chmod(hook, 0o755)
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await rm(hook, { force: true })
		const before = (await store.get(h.projectId, id))!
		const approvals = await approvalStore.list(id)
		expect(approvals).toHaveLength(1)
		const land = () => git(h.remote.path, 'update-ref', 'refs/heads/main', before.mergePending!.commit, base)
		if (landsFirst) land()
		await loseDataDirectory(h)
		/** 還沒確定：什麼都沒有動，也不能用。 */
		const untouched = async () => {
			expect(await store.get(h.projectId, id)).toEqual(before)
			expect(await approvalStore.list(id)).toEqual(approvals)
			expect(git(h.clone, 'for-each-ref', refOf(id))).toBe('')
			expect(await h.service.get(h.projectId, id, h.admin)).toMatchObject({ available: false, draft: false })
			expect(await refusal(writeNote(h, id, h.admin))).toMatchObject({ code: 'change_set.merge_pending' })
			expect(await refusal(approveAs(h, id, h.admin))).toMatchObject({ code: 'change_set.merge_pending' })
		}
		/** 服務重新啟動：merge 服務是新的，先 fetch 一次再判定。 */
		const restart = async () => {
			await h.registry.unload(h.projectId)
			h.holder.merges = h.makeMerges()
			await quietly(async () => {
				await h.holder.merges!.recoverOnStartup()
				// 變更集的補齊和重建在 fetch 佇列外面做（D544），啟動的復原不等它：等它做完再檢查。
				await h.fetcher.stopFetch(h.projectId)
				h.fetcher.resumeFetch(h.projectId)
			})
		}
		/** 已經 merge：直接標成已 merge，沒有重建過，核准沒有作廢過。 */
		const merged = async () => {
			expect(await store.get(h.projectId, id)).toMatchObject({ state: 'merged', mergedCommit: before.mergePending!.commit, mergePending: null, writeSequence: before.writeSequence, contentLostAt: null, restoredAt: null, closedCategories: { categories: ['config'], assets: false } })
			const actions = (await auditOf(h.projectId, id)).map(event => event.action)
			for (const action of ['change_set.restored', 'change_set.content_lost', 'change_set.approvals_invalidated']) expect(actions).not.toContain(action)
			expect(await h.service.get(h.projectId, id, h.admin)).toMatchObject({ changedPaths: ['workspace.json'], changedPathsAvailable: true })
			expect(mergesOf(h.remote, id)).toEqual([before.mergePending!.commit])
		}
		return { h, id, backup, land, untouched, restart, merged }
	}

	it.each([{ restarted: false }, { restarted: true }])('does not rebuild while a merge result is unknown, and marks the change set merged when it landed (restarted: $restarted; D541, D183)', async ({ restarted }) => {
		const { h, land, untouched, restart, merged } = await unknownMerge()
		await untouched()
		if (restarted) await restart()
		else await quietly(() => h.fetcher.fetchNow(h.projectId))
		await untouched()
		land()
		if (restarted) await restart()
		else await quietly(() => h.fetcher.fetchNow(h.projectId))
		await merged()
	}, GIT_HEAVY_MS)

	it('keeps the local content while a merge result is unknown, even when the remote has a newer backup of its own (D541, D210)', async () => {
		const h = await harness()
		const { id } = await h.service.open(h.projectId, { title: '遠端的備份比較新' }, h.admin)
		await writeNote(h, id, h.admin)
		await backedUp(h, id)
		const old = (await store.get(h.projectId, id))!
		const restoreDatabase = await databaseBackup(id)
		await writeSettings(h, id, h.admin)
		await backedUp(h, id)
		// 資料庫和資料目錄都從比較舊的備份還原。
		await h.registry.unload(h.projectId)
		await restoreDatabase()
		git(h.clone, 'update-ref', refOf(id), old.headCommit)
		await rm(join(projectDataLayout(h.home, h.projectId).worktrees, id), { recursive: true, force: true })
		git(h.clone, 'worktree', 'prune')
		for (const ref of git(h.clone, 'for-each-ref', '--format=%(refname)').split('\n').filter(name => name.includes(id) && name.includes('backup'))) git(h.clone, 'update-ref', ref, old.backupCommit!)
		// 標題也不同，所以會再推一次備份，這時看到遠端比較新；同時有一次結果不明的 merge。
		const pending = { merge_pending_commit: old.headCommit, merge_pending_target: 'main', merge_pending_base: old.baseCommit, merge_pending_sequence: old.writeSequence, merge_pending_at: 1 }
		await database.db.updateTable('change_sets').set({ title: '換過的標題', ...pending }).where('id', '=', id).execute()
		const stale = vi.spyOn(store, 'recordLocalStale')
		await quietly(async () => {
			await h.fetcher.fetchNow(h.projectId)
			await vi.waitFor(async () => expect((await store.get(h.projectId, id))!.backupPendingCommit).not.toBeNull(), { timeout: 20_000, interval: 25 })
			await new Promise(resolve => setTimeout(resolve, 1500))
		})
		expect(stale).not.toHaveBeenCalled()
		expect(git(h.clone, 'rev-parse', refOf(id)).trim()).toBe(old.headCommit)

		// 確定沒有 merge 之後照一般的方式，換成遠端比較新的內容。
		await store.clearMergePending(h.projectId, id, old.headCommit)
		await quietly(async () => {
			await h.fetcher.fetchNow(h.projectId)
			await vi.waitFor(async () => expect((await h.service.get(h.projectId, id, h.admin)).changedPaths).toContain('workspace.json'), { timeout: 20_000, interval: 50 })
		})
		expect(stale).toHaveBeenCalledTimes(1)
	}, GIT_HEAVY_MS)

	it('marks the change set merged without rebuilding it when the merge landed before the new clone (D541, D183)', async () => {
		const { merged } = await unknownMerge(true)
		await merged()
	}, GIT_HEAVY_MS)

	it('can still be abandoned while it waits, and becomes merged when that merge landed after all (D541, D219)', async () => {
		const { h, id, land, untouched, merged } = await unknownMerge()
		await untouched()
		expect(await quietly(() => h.service.abandon(h.projectId, id, h.admin))).toMatchObject({ state: 'abandoned' })
		land()
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		await merged()
	}, GIT_HEAVY_MS)

	it.each([{ restarted: false }, { restarted: true }])('rebuilds from the backup once the merge is known not to have landed (restarted: $restarted; D541, D184)', async ({ restarted }) => {
		const { h, id, backup, untouched, restart } = await unknownMerge()
		await untouched()
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
		if (restarted) await restart()
		else await quietly(() => h.fetcher.fetchNow(h.projectId))
		// 照一般的重建：內容從備份回來，回到草稿、核准作廢。
		expect(await store.get(h.projectId, id)).toMatchObject({ state: 'open', draft: true, mergePending: null, contentLostAt: null, writeSequence: 2 })
		const restored = (await auditOf(h.projectId, id)).find(event => event.action === 'change_set.restored')
		expect(restored).toMatchObject({ details: { source: 'backup' } })
		expect((await auditOf(h.projectId, id)).map(event => event.action)).toContain('change_set.approvals_invalidated')
		expect(git(h.remote.path, 'rev-parse', `${backup}:.specdesk/workspace.json`)).toBe(git(h.clone, 'rev-parse', `${refOf(id)}:.specdesk/workspace.json`))
		await h.service.markReady(h.projectId, id, h.admin)
		await approveAs(h, id, h.admin)
		const done = await quietly(() => h.holder.merges!.merge(h.projectId, id, h.admin))
		expect(mergesOf(h.remote, id)).toEqual([done.commit])
	}, GIT_HEAVY_MS)
})
