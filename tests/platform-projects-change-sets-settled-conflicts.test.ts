import { execFileSync } from 'node:child_process'
import { chmodSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import type { ChangeSetStore } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ASSET_FILES, ASSET_ID, ASSET_PNG, ASSET_PNG2, NOTE, editJson, pushToRemote, renameNote, useChangeSetsSuite, WORKSPACE, writeAssetFiles, type Harness } from './support/change-sets-suite'
import { TEST_DATABASE_KINDS } from './support/database'
import { git } from './support/git'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { settingsMarked } from './support/workspace-layout'

// 驗收依據（D547 (6)、23 §4）：衝突中的內容後來變成兩邊一樣時，同步時自動解除；不算寫入（寫入序號、作者不變），核准保留。
// 兩邊還有任何一點不同時衝突照舊（D176：以資源為單位），不丟掉任何一邊的內容；資料庫比 Git 舊、從備份重建、同步中斷後補齊時也一樣。

// 第二個不衝突的資源（tests/support/test-resource.ts）。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

const MANIFEST = '.specdesk/workspace.json'

describe.each(TEST_DATABASE_KINDS)('conflicts that settle themselves on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS * 3 }, (kind) => {
	const { state, harness, writeMarker, manifestAt, reopen, backedUp, quietly, auditOf } = useChangeSetsSuite(kind)
	let database: PlatformDatabase
	let store: ChangeSetStore
	beforeAll(() => {
		({ database, store } = state())
	})

	const markUpstream = (h: Harness, marker: string) => pushToRemote(h.remote, workTree => editJson(join(workTree, MANIFEST), (value) => { Object.assign(value, settingsMarked(marker)) }))
	/** 目標分支換成我方的版本（和 `commit` 裡的檔案一模一樣；沒有那個檔案時刪掉）。 */
	function takeOurs(h: Harness, commit: string, paths: readonly string[] = [MANIFEST]): string {
		const contents = paths.map(path => execFileSync('git', ['show', `${commit}:${path}`], { cwd: h.clone }))
		return pushToRemote(h.remote, (workTree) => {
			for (const [index, path] of paths.entries()) execFileSync('tee', [join(workTree, path)], { input: contents[index]!, stdio: ['pipe', 'ignore', 'inherit'] })
		})
	}

	/** 一個改了設定和 note、設定有衝突的變更集。 */
	async function conflicted(h: Harness, title = 'settles') {
		const opened = await h.service.open(h.projectId, { title }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => renameNote(engine, 'Mine') })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		markUpstream(h, 'de-DE')
		await h.fetcher.fetchNow(h.projectId)
		const synced = await h.service.get(h.projectId, opened.id, h.admin)
		expect(synced.conflicts.map(conflict => conflict.path)).toEqual(['workspace.json'])
		return { id: opened.id, ours: written.changeSet.headCommit, synced }
	}

	const approvalsOf = (id: string) => database.db.selectFrom('change_set_approvals').selectAll().where('change_set_id', '=', id).execute()
	/** 直接記一份對目前內容有效的核准（核准規則本身在 platform-projects-approvals.test.ts）。 */
	async function approve(h: Harness, id: string) {
		const record = (await store.get(h.projectId, id))!
		await database.db.insertInto('change_set_approvals').values({ id: generateUuidV7(), change_set_id: id, project_id: h.projectId, account_id: h.admin.accountId, via: '', display_name: 'admin', write_sequence: record.writeSequence, target_generation: record.targetGeneration, created_at: 1 }).execute()
		return approvalsOf(id)
	}

	it('drops the conflict when the target comes to hold our version, without counting a write or voiding approvals', async () => {
		const h = await harness()
		const { id, ours, synced } = await conflicted(h)
		const before = (await store.get(h.projectId, id))!
		const authors = await store.authors(id)
		const approvals = await approve(h, id)
		const target = takeOurs(h, ours)
		await h.fetcher.fetchNow(h.projectId)
		const settled = await h.service.get(h.projectId, id, h.admin)
		expect(settled).toMatchObject({ conflicts: [], baseCommit: target, writeSequence: synced.writeSequence, draft: false })
		// 設定和目標分支相同；沒有衝突的 note 仍然是變更集的修改。
		expect(manifestAt(h.clone, settled.headCommit)).toMatchObject(settingsMarked('zh-TW'))
		expect(settled.changedPaths).toEqual([NOTE.slice(1).join('/')])
		expect(await store.authors(id)).toEqual(authors)
		expect((await store.get(h.projectId, id))!.targetGeneration).toBe(before.targetGeneration)
		expect(await approvalsOf(id)).toEqual(approvals)
		expect((await auditOf(h.projectId, 'change_set.synced')).map(event => event.details).find(details => details?.baseCommit === target)).toMatchObject({ conflicts: [], resolvedConflicts: ['workspace.json'] })
		expect(await auditOf(h.projectId, 'change_set.approvals_invalidated')).toEqual([])
		// 之後的備份也不再帶著這個衝突。
		await backedUp(h, id)
	})

	it('keeps the conflict while the two sides still differ', async () => {
		const h = await harness()
		const { id, ours } = await conflicted(h)
		markUpstream(h, 'fr-FR')
		await h.fetcher.fetchNow(h.projectId)
		const still = await h.service.get(h.projectId, id, h.admin)
		expect(still.conflicts.map(conflict => conflict.path)).toEqual(['workspace.json'])
		const [versions] = await h.service.conflicts(h.projectId, id, h.admin)
		expect(JSON.parse(versions!.ours.content!)).toMatchObject(settingsMarked('zh-TW'))
		expect(JSON.parse(versions!.theirs.content!)).toMatchObject(settingsMarked('fr-FR'))
		expect(git(h.clone, 'rev-parse', `refs/specdesk/conflicts/${id}/1/ours`).trim()).toBe(ours)
	})

	it('keeps the conflict while only the file mode differs', async () => {
		const h = await harness()
		const { id, ours } = await conflicted(h)
		const contents = execFileSync('git', ['show', `${ours}:${MANIFEST}`], { cwd: h.clone })
		const target = pushToRemote(h.remote, (workTree) => {
			writeFileSync(join(workTree, MANIFEST), contents)
			chmodSync(join(workTree, MANIFEST), 0o755)
		})
		expect(git(h.remote.path, 'ls-tree', target, '--', MANIFEST)).toMatch(/^100755 /u)
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, id, h.admin)).conflicts.map(conflict => conflict.path)).toEqual(['workspace.json'])
	})

	it('settles a deletion both sides agree on', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'both delete' }, h.admin)
		await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => renameNote(engine, 'Mine') })
		// 引擎的測試資源不提供硬刪除：直接在衝突紀錄指到的我方版本拿掉檔案。
		pushToRemote(h.remote, workTree => editJson(join(workTree, ...NOTE), (value) => { value.title = 'Theirs' }))
		await h.fetcher.fetchNow(h.projectId)
		const [conflict] = await store.conflicts(opened.id)
		const index = join(h.home, 'index-without-note')
		const run = (...args: string[]) => execFileSync('git', args, { cwd: h.clone, env: { ...process.env, GIT_INDEX_FILE: index }, encoding: 'utf8' }).trim()
		run('read-tree', conflict!.oursCommit)
		run('update-index', '--force-remove', NOTE.join('/'))
		const without = git(h.clone, 'commit-tree', run('write-tree'), '-p', conflict!.oursCommit, '-m', 'ours deleted it').trim()
		await database.db.updateTable('change_set_conflicts').set({ ours_commit: without }).where('change_set_id', '=', opened.id).execute()
		pushToRemote(h.remote, workTree => execFileSync('rm', [join(workTree, ...NOTE)]))
		await h.fetcher.fetchNow(h.projectId)
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ conflicts: [], writeSequence: 1, changedPaths: [] })
	})

	it('settles an Asset only when both of its files are the same (D176)', async () => {
		const h = await harness({ prepare: async (workTree) => {
			await WORKSPACE(workTree)
			writeAssetFiles(join(workTree, '.specdesk'), 'seed.png')
		} })
		const opened = await h.service.open(h.projectId, { title: 'asset' }, h.admin)
		await h.service.write(h.projectId, opened.id, h.admin, { categories: ['asset'], run: async (engine) => {
			const current = (await engine.assets.read(ASSET_ID))!
			if (!(await engine.assets.replace({ id: ASSET_ID, expectedRevision: current.revision, mediaType: 'image/png', content: ASSET_PNG2 })).ok) throw new Error('revision conflict')
		} })
		const ours = (await store.get(h.projectId, opened.id))!.headCommit
		pushToRemote(h.remote, workTree => writeAssetFiles(join(workTree, '.specdesk'), 'renamed.png', ASSET_PNG))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts.map(conflict => conflict.path).sort()).toEqual(ASSET_FILES)
		// 內容和我方相同，名稱不同：整個 Asset 都還是衝突，我方的名稱不會不見。
		pushToRemote(h.remote, workTree => writeAssetFiles(join(workTree, '.specdesk'), 'renamed.png', ASSET_PNG2))
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts.map(conflict => conflict.path).sort()).toEqual(ASSET_FILES)
		takeOurs(h, ours, ASSET_FILES.map(file => `.specdesk/${file}`))
		await h.fetcher.fetchNow(h.projectId)
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ conflicts: [], writeSequence: 1 })
	})

	it('settles a conflict with one stored row for an Asset only when the file without a row matches too (D176)', async () => {
		const h = await harness({ prepare: async (workTree) => {
			await WORKSPACE(workTree)
			writeAssetFiles(join(workTree, '.specdesk'), 'seed.png')
		} })
		const opened = await h.service.open(h.projectId, { title: 'asset name' }, h.admin)
		await h.service.write(h.projectId, opened.id, h.admin, { categories: ['asset'], run: async (engine) => {
			const current = (await engine.assets.read(ASSET_ID))!
			if (!(await engine.assets.rename({ id: ASSET_ID, expectedRevision: current.revision, name: 'mine.png' })).ok) throw new Error('revision conflict')
		} })
		pushToRemote(h.remote, workTree => writeAssetFiles(join(workTree, '.specdesk'), 'theirs.png'))
		await h.fetcher.fetchNow(h.projectId)
		expect((await store.conflicts(opened.id)).map(row => row.path)).toEqual([ASSET_FILES[0]])
		// `asset.json` 和我方一樣，但是目標分支的內容檔被換成別的：不能只看有紀錄的那個檔案。
		pushToRemote(h.remote, (workTree) => {
			writeAssetFiles(join(workTree, '.specdesk'), 'mine.png')
			execFileSync('tee', [join(workTree, '.specdesk', ASSET_FILES[1]!)], { input: ASSET_PNG2, stdio: ['pipe', 'ignore', 'inherit'] })
		})
		await h.fetcher.fetchNow(h.projectId)
		expect((await store.conflicts(opened.id)).map(row => row.path)).toEqual([ASSET_FILES[0]])
	})

	it('settles a conflict recorded at a base that already holds our version, without the target moving', async () => {
		const h = await harness()
		const { id, ours } = await conflicted(h)
		const rows = await database.db.selectFrom('change_set_conflicts').selectAll().where('change_set_id', '=', id).execute()
		takeOurs(h, ours)
		await h.fetcher.fetchNow(h.projectId)
		const settled = (await store.get(h.projectId, id))!
		// 例如升級前留下的，或資料庫還原後補回來的紀錄。
		await database.db.insertInto('change_set_conflicts').values(rows).execute()
		expect((await h.service.get(h.projectId, id, h.admin)).conflicts).toHaveLength(1)
		await h.fetcher.fetchNow(h.projectId)
		expect(await store.get(h.projectId, id)).toMatchObject({ headCommit: settled.headCommit, baseCommit: settled.baseCommit, writeSequence: settled.writeSequence })
		expect(await store.conflicts(id)).toEqual([])
		// 沒有東西可以解除時什麼都不記。
		const events = (await auditOf(h.projectId, 'change_set.synced')).length
		await h.service.sync(h.projectId, id, h.admin)
		expect(await auditOf(h.projectId, 'change_set.synced')).toHaveLength(events)
	})

	it('settles after a sync interrupted between its refs and the database (D176)', async () => {
		const crash = { on: false }
		const h = await harness({ service: { afterSyncRefs: async () => { if (crash.on) throw new Error('simulated crash') } } })
		const { id, ours, synced } = await conflicted(h)
		const target = takeOurs(h, ours)
		crash.on = true
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		crash.on = false
		expect((await store.get(h.projectId, id))?.baseCommit).toBe(synced.baseCommit)
		await h.registry.unload(h.projectId)
		await h.service.read(h.projectId, id, h.admin, async () => undefined)
		const recovered = await h.service.get(h.projectId, id, h.admin)
		expect(recovered).toMatchObject({ baseCommit: target, conflicts: [] })
		expect(manifestAt(h.clone, recovered.headCommit)).toMatchObject(settingsMarked('zh-TW'))
	})

	it('does not report identical changes as a conflict when an interrupted sync is redone (D221)', async () => {
		const crash = { on: false }
		const h = await harness({ service: { afterSyncRefs: async () => { if (crash.on) throw new Error('simulated crash') } } })
		const opened = await h.service.open(h.projectId, { title: 'same and different' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const written = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => renameNote(engine, 'Mine') })
		const manifest = git(h.clone, 'show', `${written.changeSet.headCommit}:${MANIFEST}`)
		// 設定兩邊改成一樣、note 改成不一樣：只有 note 是衝突。
		pushToRemote(h.remote, (workTree) => {
			execFileSync('tee', [join(workTree, MANIFEST)], { input: manifest, stdio: ['pipe', 'ignore', 'inherit'] })
			editJson(join(workTree, ...NOTE), (value) => { value.title = 'Theirs' })
		})
		crash.on = true
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		crash.on = false
		await h.registry.unload(h.projectId)
		await h.service.read(h.projectId, opened.id, h.admin, async () => undefined)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts.map(conflict => conflict.path)).toEqual([NOTE.slice(1).join('/')])
	})

	it('settles again when the database is older than Git', async () => {
		const h = await harness()
		const { id, ours } = await conflicted(h)
		const row = await database.db.selectFrom('change_sets').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
		const rows = await database.db.selectFrom('change_set_conflicts').selectAll().where('change_set_id', '=', id).execute()
		const target = takeOurs(h, ours)
		await h.fetcher.fetchNow(h.projectId)
		await backedUp(h, id)
		await h.close()
		// 資料庫還原成衝突解除之前的樣子。
		await database.db.updateTable('change_sets').set({ base_commit: row.base_commit, head_commit: row.head_commit, sync_count: row.sync_count }).where('id', '=', id).execute()
		await database.db.insertInto('change_set_conflicts').values(rows).execute()
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h.projectId) })
		const recovered = await h2.service.get(h.projectId, id, h.admin)
		expect(recovered).toMatchObject({ conflicts: [], baseCommit: target, contentLostAt: null })
		expect(manifestAt(h.clone, recovered.headCommit)).toMatchObject(settingsMarked('zh-TW'))
		expect(recovered.changedPaths).toEqual([NOTE.slice(1).join('/')])
	})

	it.each(['conflicted', 'settled'] as const)('settles after a rebuild from a backup of the %s change set', async (backup) => {
		const h = await harness()
		const { id, ours } = await conflicted(h)
		await backedUp(h, id)
		const rows = await database.db.selectFrom('change_set_conflicts').selectAll().where('change_set_id', '=', id).execute()
		const target = takeOurs(h, ours)
		if (backup === 'settled') {
			await h.fetcher.fetchNow(h.projectId)
			await backedUp(h, id)
			// 資料庫又比備份舊：還記著衝突。
			await database.db.insertInto('change_set_conflicts').values(rows).execute()
		}
		await h.close()
		await rm(h.clone, { recursive: true, force: true })
		await rm(h.layout.worktrees, { recursive: true, force: true })
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h.projectId) })
		const rebuilt = await h2.service.get(h.projectId, id, h.admin)
		expect(rebuilt).toMatchObject({ conflicts: [], baseCommit: target, contentLostAt: null, draft: true })
		expect(manifestAt(h2.layout.clone, rebuilt.headCommit)).toMatchObject(settingsMarked('zh-TW'))
		expect(rebuilt.changedPaths).toEqual([NOTE.slice(1).join('/')])
	})

	it('keeps the conflict when our version cannot be read any more', async () => {
		const h = await harness()
		const { id } = await conflicted(h)
		await database.db.updateTable('change_set_conflicts').set({ ours_commit: '0'.repeat(39) + '1' }).where('change_set_id', '=', id).execute()
		const target = markUpstream(h, 'fr-FR')
		await h.fetcher.fetchNow(h.projectId)
		expect((await store.get(h.projectId, id))!.baseCommit).toBe(target)
		expect(await store.conflicts(id)).toHaveLength(1)
	})
})

