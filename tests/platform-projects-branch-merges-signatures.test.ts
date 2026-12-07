import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import { AccountService } from '../src/platform/accounts/service'
import { deleteProjectBranchMergeRows } from '../src/platform/change-sets/branch-merges'
import { MergeError } from '../src/platform/change-sets/merge'
import { signMergeMessage } from '../src/platform/change-sets/signature'
import { ChangeSetStore, deleteProjectChangeSetRows } from '../src/platform/change-sets/store'
import { formatBackupMessage, formatMergeMessage } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ProjectService } from '../src/platform/projects/service'
import { deleteProjectRepositoryRows } from '../src/platform/repositories/store'
import { SecretKeyring } from '../src/platform/secret-key'
import { deleteProjectLastValidSettingsRows } from '../src/platform/workspace/last-valid-settings'
import { TEST_DATABASE_KINDS } from './support/database'
import { git } from './support/git'
import { TEST_NOTE_PATH, testNoteTitle } from './support/test-resource'
import { CLI, type Account, GIT_HEAVY_MS, RELEASE, setModules, renameNote, pushTo, editJson, remoteHead, type Opened, useBranchMergesSuite } from './support/branch-merges-suite'

// 簽章（同一個平台的另一個專案、還原備份）和合併變更集的核准範圍。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('branch merges on %s', (kind) => {
	const { state, account, refusal, quietly, harness, changeOn, mirrorOf, noteRenamed } = useBranchMergesSuite(kind)
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let store: ChangeSetStore
	let keyring: SecretKeyring
	beforeAll(() => {
		({ database, accounts, projects, store, keyring } = state())
	})

	it('does not flag again the external commits a signed merge change set already approved downstream: main → staging → production (23 §5.1〔推得：D180、D216〕)', async () => {
		const h = await harness({
			branches: { longLived: ['main', 'staging', 'production'], changeSetTargets: ['main'], branchMerges: [{ from: 'main', to: 'staging' }, { from: 'staging', to: 'production' }], defaultTarget: 'main', archive: 'main' },
			branchNames: ['staging', 'production'],
		})
		const external = pushTo(h.remote, 'main', noteRenamed('Pushed on main'))
		const opened = await h.branches.merge(h.projectId, { source: 'main', target: 'staging' }, h.admin) as Opened
		expect(opened.externalCommits.map(item => item.commit)).toEqual([external])
		await h.approvals.approve(h.projectId, opened.changeSet.id, { writeSequence: 0, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		await h.merges.merge(h.projectId, opened.changeSet.id, h.admin)
		// staging → production：外部 commit 已經在 main → staging 的合併變更集核准過，不再找出來，直接合併。
		const downstream = await h.branches.merge(h.projectId, { source: 'staging', target: 'production' }, h.admin)
		expect(downstream.kind).toBe('merged')
	}, GIT_HEAVY_MS)

	it('treats a commit signed in another project of the same platform as external (review PROBE B, D224)', async () => {
		const hB = await harness()
		const mirror = await mirrorOf(hB.remote)
		const hA = await harness({ remote: mirror })
		// 專案 A 的管理者在 A 裡寫入、核准、merge；簽章用同一個平台金鑰。
		const signedInA = await changeOn(hA, 'develop', engine => renameNote(engine, 'Injected from project A'))
		git(hB.remote.workTree, 'fetch', '-q', mirror.path, 'develop')
		git(hB.remote.workTree, 'push', '-q', 'origin', `${signedInA}:refs/heads/${RELEASE}`)
		const before = remoteHead(hB.remote, 'main')
		const result = await hB.branches.merge(hB.projectId, { source: RELEASE, target: 'main' }, hB.admin)
		expect(result).toMatchObject({ kind: 'change_set', externalCommits: [{ commit: signedInA, paths: [`.specdesk/${TEST_NOTE_PATH}`] }] })
		expect(remoteHead(hB.remote, 'main')).toBe(before)
	}, GIT_HEAVY_MS)

	it('settles a change set as merged only from a merge commit signed for this project; one signed for another slug is a claim (D216, D224)', async () => {
		const h = await harness()
		const results: Record<string, unknown> = {}
		for (const slug of [`${h.slug}-other`, h.slug]) {
			const opened = await h.service.open(h.projectId, { title: `signed for ${slug}`, targetBranch: 'develop' }, h.admin)
			await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => renameNote(engine, `P ${slug}`) })
			const parent = remoteHead(h.remote, 'develop')
			const tree = git(h.remote.path, 'rev-parse', `${parent}^{tree}`).trim()
			const message = signMergeMessage({ signer: keyring.changeSetMerges, project: slug }, formatMergeMessage({ title: 'x', changeSetId: opened.id, targetBranch: 'develop', authors: [], approvedBy: [], mergedBy: { displayName: 'x', accountId: 'x', via: '' } }), tree, [parent])
			const commit = git(h.remote.path, 'commit-tree', tree, '-p', parent, '-m', message).trim()
			git(h.remote.path, 'update-ref', 'refs/heads/develop', commit, parent)
			await quietly(() => h.fetcher.fetchNow(h.projectId))
			const record = await store.get(h.projectId, opened.id)
			results[slug === h.slug ? 'own' : 'other'] = { state: record?.state, claim: record?.mergeClaimCommit === commit }
		}
		expect(results).toEqual({ other: { state: 'open', claim: true }, own: { state: 'merged', claim: false } })
	}, GIT_HEAVY_MS)

	it('restores a merge change set backup only with this project\'s signature: another project cannot, a project rebuilt with the same slug can (D224, 23 §5.1)', async () => {
		const h1 = await harness()
		pushTo(h1.remote, RELEASE, noteRenamed('Pushed'))
		const opened = await h1.branches.merge(h1.projectId, { source: RELEASE, target: 'main' }, h1.admin) as Opened
		const id = opened.changeSet.id
		await vi.waitFor(async () => expect(git(h1.remote.path, 'for-each-ref', `refs/specdesk/change-sets/${id}`).trim()).not.toBe(''), { timeout: 20_000, interval: 50 })
		const mirror = await mirrorOf(h1.remote)
		// 資料庫遺失：刪掉專案（遠端的備份留著）。
		await h1.service.close()
		await projects.archive(h1.projectId, h1.admin)
		const platformAdmin: Account = { kind: 'account', accountId: (await accounts.createAccount({ username: `admin-${randomBytes(4).toString('hex')}`, admin: true }, { kind: 'system' })).account.id }
		const target = await projects.beginDelete(h1.projectId, { confirmName: h1.slug }, platformAdmin)
		await projects.finishDelete(target.id, platformAdmin, {}, [deleteProjectChangeSetRows, deleteProjectBranchMergeRows, deleteProjectLastValidSettingsRows, deleteProjectRepositoryRows])
		// 同一個平台上另一個專案（slug 不同）綁定這個 repo 的複本：簽章驗不過，不能還原成合併變更集。
		const other = await harness({ remote: mirror })
		expect(await refusal(other.service.restoreBackup(other.projectId, id, other.admin))).toMatchObject({ code: 'change_set.backup_unverified' })
		expect(await store.get(other.projectId, id)).toBeUndefined()
		// 用同一個 slug 重建專案：舊的簽章仍然有效（D224）。
		const rebuilt = await harness({ remote: h1.remote, slug: h1.slug })
		const restored = await quietly(() => rebuilt.service.restoreBackup(rebuilt.projectId, id, rebuilt.admin))
		expect(restored).toMatchObject({ id, kind: 'merge-change-set', source: { branch: RELEASE } })
	}, GIT_HEAVY_MS)

	it('refuses a hand-made merge change set backup, and needs branch.merge to restore one (review PROBE E, 23 §5.1)', async () => {
		const h = await harness()
		const wt = h.remote.workTree
		git(wt, 'fetch', '-q', 'origin')
		const mainTip = remoteHead(h.remote, 'main')
		git(wt, 'checkout', '-q', '-B', 'evil-x', mainTip)
		await mkdir(join(wt, '.github', 'workflows'), { recursive: true })
		writeFileSync(join(wt, '.github', 'workflows', 'evil.yml'), 'on: push\n')
		git(wt, 'add', '-A')
		git(wt, 'commit', '-q', '-m', 'never on any branch')
		const x = git(wt, 'rev-parse', 'HEAD').trim()
		const id = generateUuidV7()
		const name = (await accounts.getAccount(h.admin.accountId)).displayName
		const message = formatBackupMessage({ changeSetId: id, targetBranch: 'main', baseCommit: mainTip, createdBy: { accountId: h.admin.accountId, displayName: name, via: '' }, title: `Merge branch '${RELEASE}' into main`, authors: [], conflicts: [], sequence: 0, source: { branch: RELEASE, commit: x } })
		const backup = git(wt, 'commit-tree', git(wt, 'rev-parse', `${x}^{tree}`).trim(), '-p', x, '-m', message).trim()
		git(wt, 'push', '-q', 'origin', `${backup}:refs/specdesk/change-sets/${id}`)
		const writerRole = (await projects.createRole(h.projectId, { name: 'writer', permissions: ['config.write'] }, CLI)).id
		const writer = await account()
		await projects.addMember(h.projectId, { accountId: writer.accountId, roleIds: [writerRole] }, CLI)
		expect(await refusal(h.service.restoreBackup(h.projectId, id, writer))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['branch.merge'] })
		// 沒有撰寫權限、也沒有 branch.merge 的人：在讀遠端的備份之前就拒絕，不洩漏備份存不存在（不存在的 ID 也一樣）。
		const readerRole = (await projects.createRole(h.projectId, { name: 'reader', permissions: [] }, CLI)).id
		const reader = await account()
		await projects.addMember(h.projectId, { accountId: reader.accountId, roleIds: [readerRole] }, CLI)
		expect(await refusal(h.service.restoreBackup(h.projectId, id, reader))).toMatchObject({ code: 'auth.scope_denied' })
		expect(await refusal(h.service.restoreBackup(h.projectId, generateUuidV7(), reader))).toMatchObject({ code: 'auth.scope_denied' })
		expect(await refusal(h.service.restoreBackup(h.projectId, id, h.admin))).toMatchObject({ code: 'change_set.backup_unverified' })
		expect(await store.get(h.projectId, id)).toBeUndefined()
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/change-sets/${id}`).trim()).toBe('')
	}, GIT_HEAVY_MS)

	it('needs approval for a write that takes a source change back to the target version (review PROBE C, 23 §5.1)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await changeOn(h, RELEASE, engine => renameNote(engine, 'From release'))
		pushTo(h.remote, 'main', noteRenamed('From main'))
		const mainModules = (JSON.parse(git(h.remote.path, 'show', 'refs/heads/main:.specdesk/workspace.json')) as { modules: string[] }).modules
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.conflicts).toEqual([`.specdesk/${TEST_NOTE_PATH}`])
		// 衝突採用目的分支的版本：唯一不需要核准的情況。
		await h.service.acceptTarget(h.projectId, opened.changeSet.id, { path: TEST_NOTE_PATH }, h.admin)
		expect((await h.approvals.status(h.projectId, opened.changeSet.id, h.admin)).changedCategories).toEqual([])
		expect((await h.service.get(h.projectId, opened.changeSet.id, h.admin)).reviewPaths).toEqual([])
		// 把來源的 workspace.json 修改改回目的分支的版本：head 和 base 相同，但和以資源為單位合併的結果不同，算寫入、要核准。
		await h.service.write(h.projectId, opened.changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, mainModules) })
		expect((await h.approvals.status(h.projectId, opened.changeSet.id, h.admin)).changedCategories).toEqual(['config'])
		// 詳細頁列出核准範圍：改回目的分支版本的資源也在裡面（`changedPaths` 看不到它，因為 head 和 base 相同）。
		const detail = await h.service.get(h.projectId, opened.changeSet.id, h.admin)
		expect(detail.changedPaths).not.toContain('workspace.json')
		expect(detail.reviewPaths).toEqual([{ path: 'workspace.json', category: 'config' }])
		await h.service.markReady(h.projectId, opened.changeSet.id, h.admin)
		const refused = await refusal(h.merges.merge(h.projectId, opened.changeSet.id, h.admin)) as MergeError
		expect(refused.diagnostics.map(item => item.code)).toContain('merge.approvals')
		// 核准範圍讀不到（例如 git 失敗：這裡讓來源 commit 不存在）時，詳細頁照樣回應，這一欄是空的，和 `changedPaths` 一樣。
		await database.db.updateTable('change_sets').set({ source_commit: 'f'.repeat(40) }).where('id', '=', opened.changeSet.id).execute()
		expect(await quietly(() => h.service.get(h.projectId, opened.changeSet.id, h.admin))).toMatchObject({ id: opened.changeSet.id, reviewPaths: [] })
	}, GIT_HEAVY_MS)

	it('recomputes the approval scope after the target advances and the merge change set syncs (23 §5.1)', async () => {
		const h = await harness()
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await changeOn(h, RELEASE, engine => renameNote(engine, 'From release'))
		pushTo(h.remote, 'main', workTree => editJson(workTree, 'workspace.json', value => ({ ...value, modules: ['i18n'] })))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		const id = opened.changeSet.id
		expect((await h.approvals.status(h.projectId, id, h.admin)).changedCategories).toEqual([])
		// 目的分支前進（Workspace 以外的檔案），同步之後 base 換了：只有來源改到的資源照樣不需要核准。
		const advanced = pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'code.txt'), 'c\n'), 'code PR')
		await h.fetcher.fetchNow(h.projectId)
		expect((await store.get(h.projectId, id))?.baseCommit).toBe(advanced)
		expect((await h.approvals.status(h.projectId, id, h.admin)).changedCategories).toEqual([])
		// 把來源的 note 修改改回目的分支的版本，再前進一次、同步：寫入照樣算進核准範圍。
		await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: engine => renameNote(engine, 'Owner') })
		const original = testNoteTitle(git(h.remote.path, 'show', `refs/heads/main:.specdesk/${TEST_NOTE_PATH}`)) as string
		await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: engine => renameNote(engine, original) })
		const again = pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'code2.txt'), 'c\n'), 'code PR 2')
		await h.fetcher.fetchNow(h.projectId)
		expect((await store.get(h.projectId, id))?.baseCommit).toBe(again)
		expect((await h.approvals.status(h.projectId, id, h.admin)).changedCategories).toEqual(['config'])
	}, GIT_HEAVY_MS)
})
