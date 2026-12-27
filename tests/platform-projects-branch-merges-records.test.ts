import { rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import { AccountService } from '../src/platform/accounts/service'
import { BranchMergeError, BranchMergeStore, deleteProjectBranchMergeRows } from '../src/platform/change-sets/branch-merges'
import { MergeError } from '../src/platform/change-sets/merge'
import { ChangeSetStore, deleteProjectChangeSetRows } from '../src/platform/change-sets/store'
import { formatBackupMessage } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ProjectService } from '../src/platform/projects/service'
import { deleteProjectRepositoryRows } from '../src/platform/repositories/store'
import { projectDataLayout } from '../src/server/projects/layout'
import { TEST_DATABASE_KINDS } from './support/database'
import type { BareRepository } from './support/g0'
import { git } from './support/git'
import { CLI, GIT_HEAVY_MS, RELEASE, GIT_FLOW, setModules, pushTo, editJson, remoteHead, type Opened, type Harness, useBranchMergesSuite } from './support/branch-merges-suite'

// 預設分支設定、分支和備份的清單、重新 push、分支名稱衝突、symlink 的來源，以及刪除專案時的紀錄。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('branch merges on %s', (kind) => {
	const { state, account, refusal, quietly, harness, changeOn, noteRenamed, auditOf } = useBranchMergesSuite(kind)
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let store: ChangeSetStore
	let branchStore: BranchMergeStore
	beforeAll(() => {
		({ database, accounts, projects, store, branchStore } = state())
	})

	it('keeps the default branch settings valid when defaultTarget or archive is inconsistent: other long-lived branches keep working, the view warns (P0-14)', async () => {
		const h = await harness()
		pushTo(h.remote, 'main', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, branches: { ...GIT_FLOW, defaultTarget: 'main', archive: 'notes' } })))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.settings.projectSettings(h.projectId)).state).toBe('valid')
		expect(await h.settings.longLivedBranches(h.projectId)).toEqual(GIT_FLOW.longLived)
		expect((await h.service.open(h.projectId, { title: 'on develop', targetBranch: 'develop' }, h.admin)).targetBranch).toBe('develop')
		expect((await h.settings.view(h.projectId, h.admin)).warnings.map(item => item.code)).toEqual(['workspace.default_target_not_allowed', 'workspace.archive_not_long_lived'])
	}, GIT_HEAVY_MS)

	it('marks a merge change set as lost when nobody wrote to it: it holds the source\'s changes from the start (D548, D208, 23 §5.1)', async () => {
		const h = await harness()
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		pushTo(h.remote, RELEASE, noteRenamed('Pushed'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		const id = opened.changeSet.id
		expect(await store.authors(id)).toEqual([])
		expect((await store.get(h.projectId, id))!.writeSequence).toBe(0)
		await h.registry.unload(h.projectId)
		rmSync(projectDataLayout(h.home, h.projectId).root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const view = await h.service.get(h.projectId, id, h.admin)
		expect(view).toMatchObject({ available: true, changedPaths: [] })
		expect(view.contentLostAt).not.toBeNull()
		expect(view.contentResetAt).not.toBeNull()
	}, GIT_HEAVY_MS)

	it('blocks merging a merge change set whose content went back to the target version, and merges one rebuilt from an older backup after approval (D208, 23 §5.1)', async () => {
		for (const source of ['none', 'backup'] as const) {
			const h = await harness()
			pushTo(h.remote, RELEASE, noteRenamed('Pushed'))
			const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
			const record = (await store.get(h.projectId, opened.changeSet.id))!
			// 重建的紀錄（資料目錄遺失之後，23 §6）：`none` 是沒有任何備份、內容回到目的分支的版本；`backup` 是從比較舊的備份還原，
			// 只少了最後幾次寫入（兩種都標成內容遺失，D208）。這裡只看 merge 的限制，內容沿用原本的 head。
			const rebuilt = await store.recordRebuilt(h.projectId, record.id, { baseCommit: record.baseCommit, headCommit: record.headCommit, source, contentLost: true, contentReset: source === 'none', lostReason: source === 'none' ? 'no_backup' : 'stale_backup', conflicts: [], syncCount: record.syncCount, ignoredPaths: [], droppedConflicts: [], salvagedPath: null, salvaged: false, backupCommit: null, backupSequence: null, foreignBackup: null })
			expect(rebuilt.contentLostAt).not.toBeNull()
			if (source === 'none') {
				// 合併變更集的來源（P0-18：Workbench 看得到 merge 會不會捨棄來源的修改，D127、D180）：讀它固定的來源 commit。
				const detail = await h.service.get(h.projectId, record.id, h.admin)
				expect(await h.settings.readAtChangeSetPoint(h.projectId, record.id, 'source', h.admin)).toMatchObject({ state: 'valid', commit: detail.source!.commit })
				expect(await h.settings.readAtChangeSetPoint(h.projectId, record.id, 'base', h.admin)).toMatchObject({ commit: detail.baseCommit })
				await expect(h.settings.readAtChangeSetPoint(h.projectId, record.id, detail.source!.commit, h.admin)).rejects.toMatchObject({ code: 'workspace.invalid_at' })
			}
			// Workbench 照 `contentResetAt` 分辨兩種（P0-18）：只有內容整個回到目的分支的合併變更集被擋。
			const view = await h.service.get(h.projectId, record.id, h.admin)
			expect(view.contentLostAt).not.toBeNull()
			if (source === 'none') expect(view.contentResetAt).not.toBeNull()
			else expect(view.contentResetAt).toBeNull()
			await h.service.markReady(h.projectId, record.id, h.admin)
			await h.approvals.approve(h.projectId, record.id, { writeSequence: rebuilt.writeSequence, targetGeneration: rebuilt.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
			const before = remoteHead(h.remote, 'main')
			if (source === 'none') {
				const refused = await refusal(h.merges.merge(h.projectId, record.id, h.admin)) as MergeError
				expect(refused.diagnostics.map(item => item.code)).toContain('merge.content_lost')
				expect(remoteHead(h.remote, 'main')).toBe(before)
				expect((await h.service.abandon(h.projectId, record.id, h.admin)).state).toBe('abandoned')
			}
			else {
				const merged = await h.merges.merge(h.projectId, record.id, h.admin)
				expect(merged.changeSet.state).toBe('merged')
			}
		}
	}, GIT_HEAVY_MS * 2)

	// P0-18：Workbench 的分支頁（遠端的分支、長期分支、結果還不明的分支合併；只讀，成員就能看）。
	it('shows members the remote branches, which are long-lived, and the branch merges whose outcome is unknown', async () => {
		const crash = { before: true }
		const during: { h?: Harness; seen?: unknown } = {}
		const h = await harness({ branchMerges: { afterRecordPending: async () => {
			if (!crash.before) return
			// push 進行中（紀錄已經寫下）：這個程序自己正在 push 的不算結果不明。
			during.seen = (await during.h!.branches.overview(during.h!.projectId, during.h!.admin)).pendingMerges
			throw new Error('crash before the push')
		} } })
		during.h = h
		const first = await h.branches.overview(h.projectId, h.admin)
		expect(first.longLived).toEqual(GIT_FLOW.longLived)
		// 新變更集的預設目標分支（D83）：語意規格畫面沒指定來源時先看它。
		expect(first.defaultTarget).toBe(GIT_FLOW.defaultTarget)
		expect(first.branches.map(branch => [branch.name, branch.longLived])).toEqual([['develop', true], ['main', true], [RELEASE, true]])
		expect(first.branches.find(branch => branch.name === 'main')!.commit).toBe(remoteHead(h.remote, 'main'))
		expect(first.pendingMerges).toEqual([])
		// 長期分支樣式以外的分支也列出來（標成不是長期分支）；變更集備份用的 specdesk/<id> 不列。
		git(h.remote.workTree, 'push', '-q', 'origin', 'main:refs/heads/feature/x', `main:refs/heads/specdesk/${'0'.repeat(8)}-0000-7000-8000-000000000000`)
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.branches.overview(h.projectId, h.admin)).branches.map(branch => [branch.name, branch.longLived])).toEqual([['develop', true], ['feature/x', false], ['main', true], [RELEASE, true]])
		// 結果不明的分支合併（push 之前崩潰，紀錄留著）。
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash before the push')
		expect(during.seen).toEqual([])
		const pending = (await h.branches.overview(h.projectId, h.admin)).pendingMerges
		expect(pending).toEqual([expect.objectContaining({ source: RELEASE, target: 'main', sourceCommit: remoteHead(h.remote, RELEASE) })])
		// 不是成員的人：找不到專案（不分辨專案存不存在）。
		const outsider = await account()
		await expect(h.branches.overview(h.projectId, outsider)).rejects.toMatchObject({ code: 'project.not_found' })
		crash.before = false
	}, GIT_HEAVY_MS)

	it('labels a merge change set backup with its source, which restoring it needs branch.merge for (23 §5.1)', async () => {
		const h = await harness()
		pushTo(h.remote, RELEASE, noteRenamed('Pushed'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		await expect.poll(async () => (await h.service.listBackups(h.projectId, h.admin)).find(backup => backup.id === opened.changeSet.id)?.source ?? null, { timeout: 4_000 }).toEqual({ branch: RELEASE, commit: opened.changeSet.source!.commit })
	}, GIT_HEAVY_MS)

	it('lists only merge change set backups to someone with branch.merge and no write permission; writers see all of them (23 §5.1〔推得：D83〕)', async () => {
		const h = await harness()
		pushTo(h.remote, RELEASE, noteRenamed('Pushed'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		await expect.poll(async () => (await h.service.listBackups(h.projectId, h.admin)).some(backup => backup.id === opened.changeSet.id), { timeout: 4_000 }).toBe(true)
		// 一般變更集的備份，和讀不出種類的 ref（只看 trailer，不需要真的變更集）。
		const mainTip = remoteHead(h.remote, 'main')
		const name = (await accounts.getAccount(h.admin.accountId)).displayName
		const plain = generateUuidV7()
		const message = formatBackupMessage({ changeSetId: plain, targetBranch: 'main', baseCommit: mainTip, createdBy: { accountId: h.admin.accountId, displayName: name, via: '' }, title: 'plain', authors: [], conflicts: [], sequence: 0 })
		const wt = h.remote.workTree
		git(wt, 'fetch', '-q', 'origin')
		const tree = git(wt, 'rev-parse', `${mainTip}^{tree}`).trim()
		git(wt, 'push', '-q', 'origin', `${git(wt, 'commit-tree', tree, '-p', mainTip, '-m', message).trim()}:refs/specdesk/change-sets/${plain}`)
		const broken = generateUuidV7()
		git(wt, 'push', '-q', 'origin', `${git(wt, 'commit-tree', tree, '-p', mainTip, '-m', 'not a backup').trim()}:refs/specdesk/change-sets/${broken}`)
		const role = async (name: string, permissions: string[]) => {
			const roleId = (await projects.createRole(h.projectId, { name, permissions }, CLI)).id
			const member = await account()
			await projects.addMember(h.projectId, { accountId: member.accountId, roleIds: [roleId] }, CLI)
			return member
		}
		const ids = (backups: readonly { id: string }[]) => backups.map(backup => backup.id).sort()
		const merger = await role('merger', ['branch.merge'])
		const writer = await role('writer', ['config.write'])
		const both = await role('both', ['config.write', 'branch.merge'])
		const reader = await role('reader', [])
		const all = [opened.changeSet.id, plain, broken].sort()
		expect(ids(await h.service.listBackups(h.projectId, h.admin))).toEqual(all)
		expect(ids(await h.service.listBackups(h.projectId, writer))).toEqual(all)
		expect(ids(await h.service.listBackups(h.projectId, both))).toEqual(all)
		const mergerView = await h.service.listBackups(h.projectId, merger)
		expect(ids(mergerView)).toEqual([opened.changeSet.id])
		expect(mergerView[0]).toMatchObject({ status: 'open', source: { branch: RELEASE } })
		expect(await refusal(h.service.listBackups(h.projectId, reader))).toMatchObject({ code: 'auth.scope_denied' })
	}, GIT_HEAVY_MS)

	it('does not re-push a recorded merge of another source than the caller saw; answers result-unknown with the recorded source (23 §5.1〔推得：D183〕)', async () => {
		const crash = { before: true }
		const h = await harness({ branchMerges: { afterRecordPending: async () => { if (crash.before) throw new Error('crash before the push') } } })
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const recorded = remoteHead(h.remote, RELEASE)
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash before the push')
		crash.before = false
		const newer = pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'later.txt'), 'l\n'))
		const before = remoteHead(h.remote, 'main')
		expect(await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main', expectedSourceCommit: newer }, h.admin))).toMatchObject({ code: 'branch_merge.result_unknown', recordedSourceCommit: recorded })
		expect(remoteHead(h.remote, 'main')).toBe(before)
		const landed = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main', expectedSourceCommit: recorded }, h.admin)
		expect(landed).toMatchObject({ kind: 'merged', sourceCommit: recorded, recovered: true })
	}, GIT_HEAVY_MS)

	it('counts a target deleted during a re-push as definitely not landed (23 §5 item 5)', async () => {
		const crash = { before: true }
		const ref: { remote?: BareRepository; armed: boolean } = { armed: false }
		const h = await harness({ branchMerges: {
			afterRecordPending: async () => { if (crash.before) throw new Error('crash before the push') },
			beforePush: async () => { if (ref.armed && ref.remote) git(ref.remote.path, 'update-ref', '-d', 'refs/heads/develop') },
		} })
		ref.remote = h.remote
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'develop' }, h.admin)).rejects.toThrow('crash before the push')
		const [pending] = await branchStore.pending(h.projectId)
		crash.before = false
		ref.armed = true
		const refused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'develop' }, h.admin))) as BranchMergeError
		expect(refused.diagnostics.map(item => item.code)).toEqual(['branch_merge.target_missing'])
		expect(await branchStore.get(h.projectId, pending!.id)).toMatchObject({ state: 'refused' })
	}, GIT_HEAVY_MS)

	it('maps a branch name that clashes with existing branches (a and a/b) to its own error, and ignores backup branches when checking tags (23 §5.1, D87)', async () => {
		const h = await harness({ branches: { ...GIT_FLOW, longLived: [...GIT_FLOW.longLived, 'release', 'specdesk/**'] } })
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'release', from: { branch: 'main' } }, h.admin))).toMatchObject({ code: 'branch.name_conflict' })
		// 一個 commit 只在 `specdesk/<id>` 備份分支上：tag 指到它時不算在長期分支的歷史裡。
		const backupBranch = `specdesk/${generateUuidV7()}`
		git(h.remote.workTree, 'push', '-q', 'origin', `main:refs/heads/${backupBranch}`)
		const onlyBackup = pushTo(h.remote, backupBranch, workTree => writeFileSync(join(workTree, 'b.txt'), 'b\n'))
		git(h.remote.workTree, 'tag', 'from-backup', onlyBackup)
		git(h.remote.workTree, 'push', '-q', 'origin', 'refs/tags/from-backup')
		await h.fetcher.fetchNow(h.projectId)
		expect(await refusal(h.branches.createBranch(h.projectId, { name: 'hotfix/9', from: { tag: 'from-backup' } }, h.admin))).toMatchObject({ code: 'branch.tag_unreachable' })
	}, GIT_HEAVY_MS)

	it('rejects a source whose nested Workspace folder became a symlink, and opens nothing (D220)', async () => {
		const h = await harness({ workspacePath: 'spec/.specdesk' })
		pushTo(h.remote, RELEASE, (workTree) => {
			rmSync(join(workTree, 'spec'), { recursive: true, force: true })
			symlinkSync('elsewhere', join(workTree, 'spec'))
		})
		const before = remoteHead(h.remote, 'main')
		const refused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))) as BranchMergeError
		expect(refused.code).toBe('branch_merge.restrictions')
		expect(remoteHead(h.remote, 'main')).toBe(before)
		expect((await store.list(h.projectId, ['open'])).filter(record => record.kind === 'merge-change-set')).toEqual([])
	}, GIT_HEAVY_MS)

	it('deletes the branch merge records with the project (29 §7)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		await database.db.transaction().execute(async (trx) => {
			await deleteProjectChangeSetRows(trx, h.projectId)
			await deleteProjectBranchMergeRows(trx, h.projectId)
			await deleteProjectRepositoryRows(trx, h.projectId)
		})
		expect(await database.db.selectFrom('branch_merges').select('id').where('project_id', '=', h.projectId).execute()).toEqual([])
	}, GIT_HEAVY_MS)

	it('takes the writers of a merge change set from its commits when the database is older, after a write and after a sync (D543, D178)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		pushTo(h.remote, 'main', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['i18n'] })))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		const { id } = (opened as Extract<typeof opened, { kind: 'change_set' }>).changeSet
		const row = await database.db.selectFrom('change_sets').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
		expect(await database.db.selectFrom('change_set_authors').selectAll().where('change_set_id', '=', id).execute()).toEqual([])
		await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['ui', 'i18n']) })
		for (const step of ['write', 'sync']) {
			if (step === 'sync') {
				pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'code.txt'), 'x'))
				await quietly(() => h.service.sync(h.projectId, id, h.admin))
			}
			// 資料庫還原到寫入之前。
			await database.db.updateTable('change_sets').set(row).where('id', '=', id).execute()
			await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', id).execute()
			await h.registry.unload(h.projectId)
			await quietly(() => h.fetcher.fetchNow(h.projectId))
			expect((await h.service.get(h.projectId, id, h.admin)).authors, step).toMatchObject([{ accountId: h.admin.accountId, categories: ['config'] }])
		}
		const recovered = (await auditOf(h.projectId)).filter(event => event.action === 'change_set.recovered')
		expect(recovered).toHaveLength(2)
		for (const event of recovered) expect(event.details).toHaveProperty('unknownWriters', false)
	}, GIT_HEAVY_MS)
})
