import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { chmod, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import { parseBackupMessage, parseWriteAuthors } from '../src/platform/change-sets/trailers'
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
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { currentManifest, settingsMarked, settingsMarkerOf } from './support/workspace-layout'
import { NOTE, eventually, setMarker, renameNote, pushToRemote, editJson, remoteRefs, useChangeSetsSuite } from './support/change-sets-suite'

// 中斷的寫入和同步的修復、資料目錄遺失或重新 clone 之後從備份重建，以及 worktree 的處理。

/** 變更集的 head 這個內部 commit 寫的寫入者（D543）。 */
const writersIn = (clone: string, id: string) => parseWriteAuthors(git(clone, 'show', '-s', '--format=%B', `refs/specdesk/change-sets/${id}`), id)

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('change sets on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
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

	it('does not sign or push a backup whose message is over the size limit, and says so (D208, P1-23 review)', async () => {
		const h = await harness({ service: { backupMessageMaxBytes: 1500 } })
		const opened = await h.service.open(h.projectId, { title: '太大的備份' }, h.admin)
		const first = await backedUp(h, opened.id)
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try {
			// 標題在訊息裡出現兩次（標題行和 Specdesk-Title）：200 個全形字讓訊息超過上限，備份必須擋下，不能推出讀不回來的備份。
			await h.service.rename(h.projectId, opened.id, '長'.repeat(200), h.admin)
			await eventually(() => warn.mock.calls.some(call => String(call[0]).includes('is not backed up')), 'the refused backup')
		}
		finally {
			warn.mockRestore()
		}
		// 遠端的備份還是改標題之前的那一份（讀得回來），沒有換成讀不回來的。
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(first)
		expect((await store.get(h.projectId, opened.id))?.backupCommit).toBe(first)
	})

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
		expect(manifestAt(h.remote.path, next)).toMatchObject(settingsMarked('zh-TW'))
	})

	it('discards uncommitted worktree changes nobody can be found to have written, and records it (23 §5.5, review L1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'leftover' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await h.registry.unload(h.projectId)
		editJson(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('fr-FR')) })
		const seen = await h.service.read(h.projectId, opened.id, h.admin, async reader => settingsMarkerOf((await reader.workspace.read('workspace'))!.resource))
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
		const read = (id: string) => h2.service.read(h2.projectId, id, h2.admin, async reader => settingsMarkerOf((await reader.workspace.read('workspace'))!.resource))
		expect(await read(denied.id)).toBe('en-US')
		const deniedDetail = await h2.service.get(h2.projectId, denied.id, h2.admin)
		expect(deniedDetail).toMatchObject({ writeSequence: 0, authors: [] })
		expect(await read(allowed.id)).toBe('ja-JP')
		const allowedDetail = await h2.service.get(h2.projectId, allowed.id, h2.admin)
		expect(allowedDetail.writeSequence).toBe(1)
		expect(allowedDetail.authors).toEqual([expect.objectContaining({ accountId: h.admin.accountId, categories: ['config'] })])
		expect(manifestAt(h2.layout.clone, allowedDetail.headCommit)).toMatchObject(settingsMarked('ja-JP'))
		expect(writersIn(h2.layout.clone, allowed.id)).toEqual([{ accountId: h.admin.accountId, via: '', category: 'config' }])
		const discarded = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.recovered' && item.target?.id === denied.id)
		expect(discarded?.details).toMatchObject({ discarded: true, reason: 'permission' })
	})

	it('repairs a sync interrupted after its refs moved: resets the worktree and recovers the conflicts from the kept refs (D176)', async () => {
		const crash = { on: false }
		const h = await harness({ service: { afterSyncRefs: async () => { if (crash.on) throw new Error('simulated crash') } } })
		const opened = await h.service.open(h.projectId, { title: 'sync crash' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const before = await store.get(h.projectId, opened.id)
		const upstream = pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('de-DE')) }))
		crash.on = true
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
		try { await h.fetcher.fetchNow(h.projectId) }
		finally { warn.mockRestore() }
		crash.on = false
		expect((await store.get(h.projectId, opened.id))?.baseCommit).toBe(before!.baseCommit)
		await h.registry.unload(h.projectId)
		const recovered = await h.service.read(h.projectId, opened.id, h.admin, async engine => settingsMarkerOf((await engine.workspace.read('workspace'))!.resource))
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
		await writeMarker(h, opened.id, 'zh-TW')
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
		// 變更集的 ref 不見：暫時無法使用，檔案清單也讀不到（不是改到 0 個檔案）。
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/change-sets/${opened.id}`).trim()).toBe('')
		expect(waiting).toMatchObject({ available: false, contentLostAt: null, changedPaths: [], changedPathsAvailable: false })
		expect(await refusal(writeMarker(h, opened.id, 'ja-JP'))).toMatchObject({ code: 'change_set.unavailable' })
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(good)
		// 下一次 fetch 讀得到備份：照備份重建。
		await quietly(async () => expect(await h.fetcher.fetchNow(h.projectId)).toEqual({ fetched: true }))
		const rebuilt = await h.service.get(h.projectId, opened.id, h.admin)
		expect(rebuilt).toMatchObject({ available: true, draft: true, contentLostAt: null, changedPaths: ['workspace.json'], changedPathsAvailable: true })
		expect(manifestAt(h.layout.clone, rebuilt.headCommit)).toMatchObject(settingsMarked('zh-TW'))
		// 之後的備份是好備份的後代（fast-forward），不是覆蓋。
		const next = await backedUp(h, opened.id)
		expect(next).not.toBe(good)
		git(h.remote.path, 'merge-base', '--is-ancestor', good, next)
		expect(manifestAt(h.remote.path, next)).toMatchObject(settingsMarked('zh-TW'))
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
		pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('de-DE')) }))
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
		expect(JSON.parse(versions[0]!.ours.content!)).toMatchObject(settingsMarked('zh-TW'))
		expect(JSON.parse(versions[0]!.theirs.content!)).toMatchObject(settingsMarked('de-DE'))
		expect(git(h.layout.clone, 'rev-parse', versions[0]!.ours.ref).trim()).toBe(ours)
	})

	it('numbers rebuilt conflict refs after the ones still in the clone, without overwriting them (23 §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'conflict refs left' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const ours = git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()
		pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('de-DE')) }))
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
		expect(await h.service.read(h.projectId, opened.id, h.admin, async reader => settingsMarkerOf((await reader.workspace.read('workspace'))!.resource))).toBe('en-US')
		const next = await h.service.write(h.projectId, opened.id, other, { categories: ['config'], run: engine => renameNote(engine, 'Other') })
		expect(manifestAt(h.clone, next.changeSet.headCommit)).toMatchObject(settingsMarked('en-US'))
		expect((await h.service.get(h.projectId, opened.id, h.admin)).authors.map(author => author.accountId)).toEqual([other.accountId])
	})

	it('commits an interrupted write found in the worktree before a sync resets it, instead of discarding it (review M1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'dirty sync' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		// 引擎已經開著，worktree 卻出現進行中的寫入留下、沒有 commit 的變更（例如 commit 之前程序被殺掉、之後同一個程序繼續用快取的引擎）。
		const displayName = (await store.accountDisplayName(h.admin.accountId))!
		await store.recordAuthors(opened.id, { accountId: h.admin.accountId, via: '', displayName }, ['config'], true)
		editJson(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('fr-FR')) })
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'upstream\n'))
		await h.fetcher.fetchNow(h.projectId)
		const synced = await h.service.get(h.projectId, opened.id, h.admin)
		expect(manifestAt(h.clone, synced.headCommit)).toMatchObject(settingsMarked('fr-FR'))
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
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('zh-TW'))
		expect(after.salvagedPath).toMatch(/^salvage\//u)
		expect(JSON.parse(await readFile(join(h.layout.root, after.salvagedPath!, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(settingsMarked('zh-TW'))
		expect(writersIn(h.layout.clone, opened.id)).toEqual([{ accountId: h.admin.accountId, via: '', category: 'config' }])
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

	/** 目標分支換成一段接不上的歷史：重新 clone 之後找不到舊的 base。 */
	function rewriteTarget(h: Awaited<ReturnType<typeof harness>>) {
		git(h.remote.workTree, 'checkout', '-q', 'main')
		git(h.remote.workTree, 'commit', '-q', '--amend', '--allow-empty', '-m', `rewritten ${randomBytes(4).toString('hex')}`)
		git(h.remote.workTree, 'push', '-q', '-f', 'origin', 'main')
	}
	/** 弄丟 clone（worktree 還在）或整個資料目錄，再 fetch。 */
	async function lose(h: Awaited<ReturnType<typeof harness>>, what: 'clone' | 'everything') {
		await h.registry.unload(h.projectId)
		await rm(what === 'clone' ? h.clone : h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
	}
	async function loseEverything(h: Awaited<ReturnType<typeof harness>>) {
		await h.fetcher.fetchNow(h.projectId)
		rewriteTarget(h)
		await lose(h, 'everything')
	}
	/** 記下資料庫裡這個變更集的樣子；回傳的函式把它還原回去（操作紀錄也是）。 */
	async function snapshot(id: string) {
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
	const lostAt = async (h: Awaited<ReturnType<typeof harness>>, id: string) => (await h.service.get(h.projectId, id, h.admin)).contentLostAt
	const withoutBackups = async (h: Awaited<ReturnType<typeof harness>>) => {
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
	}

	it('does not mark a change set nobody ever wrote to as lost, however often the data directory is lost (D548, D208)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '還沒寫' }, h.admin)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		// 同步過（head 是同步產生的 commit），內容還是和目標分支相同。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'moved on\n'))
		for (const lost of [1, 2]) {
			await loseEverything(h)
			const after = await h.service.get(h.projectId, opened.id, h.admin)
			// 照舊回到草稿、寫入序號加一（核准作廢，D184），只是不說內容丟失。
			expect(after).toMatchObject({ available: true, draft: true, writeSequence: lost, changedPaths: [], contentLostAt: null, contentResetAt: null })
			expect(git(h.layout.clone, 'rev-parse', 'refs/remotes/origin/main').trim()).toBe(after.baseCommit)
		}
		expect(await auditOf(h.projectId, 'change_set.content_lost')).toEqual([])
		expect(await auditOf(h.projectId, 'change_set.restored')).toHaveLength(2)
		// 之後寫了又遺失就照舊標。
		await writeMarker(h, opened.id, 'zh-TW')
		await loseEverything(h)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).contentLostAt).not.toBeNull()
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 3)

	it('marks the content lost when the remote holds a foreign backup, even when the database knows of no write (D208, D209, D548)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '外來的備份' }, h.admin)
		const foreign = git(h.remote.path, 'commit-tree', `${git(h.remote.path, 'rev-parse', 'main').trim()}^{tree}`, '-m', 'no trailers').trim()
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, foreign)
		await loseEverything(h)
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ available: true, contentLostAt: expect.any(String), backup: { divergedCommit: foreign } })
	})

	it('does not mark a change set nobody wrote to as lost when only the clone broke and its worktree holds nothing new (D548)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '只有 clone 壞掉' }, h.admin)
		// 同步過：資料庫記的 head 是只在 clone 裡的 commit。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'moved on\n'))
		await h.fetcher.fetchNow(h.projectId)
		await lose(h, 'clone')
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ available: true, contentLostAt: null, salvagedPath: expect.stringMatching(/^salvage\//u) })
	})

	// 資料庫還原到寫入之前：資料庫不知道有人寫過，不等於沒有人寫過（D548 (8)）。
	it('marks the content lost when a restored database forgot the write and the kept worktree could not be adopted (D548, D208)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '還原到寫入前' }, h.admin)
		const restore = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'zh-TW')
		await restore()
		rewriteTarget(h)
		await lose(h, 'clone')
		const lost = await h.service.get(h.projectId, opened.id, h.admin)
		expect(lost.contentLostAt).not.toBeNull()
		expect(JSON.parse(await readFile(join(h.layout.root, lost.salvagedPath!, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(settingsMarked('zh-TW'))
		// 資料庫又還原一次，紀錄跟著不見，worktree 也沒了：看得到的只剩搬開保留的內容。
		await restore()
		rewriteTarget(h)
		await h.registry.unload(h.projectId)
		await rm(h.layout.worktrees, { recursive: true, force: true })
		await lose(h, 'clone')
		expect(await lostAt(h, opened.id)).not.toBeNull()
	})

	it('marks the content lost when it held writes salvaged without a known writer (D548, D543)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '救回來過' }, h.admin)
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'moved on\n'))
		await h.fetcher.fetchNow(h.projectId)
		const restore = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'zh-TW')
		await restore()
		await lose(h, 'clone')
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ changedPaths: ['workspace.json'], authors: [], contentLostAt: null })
		expect((await auditOf(h.projectId, 'change_set.restored'))[0]?.details).toMatchObject({ salvaged: true, unchanged: false })
		rewriteTarget(h)
		await lose(h, 'everything')
		expect(await lostAt(h, opened.id)).not.toBeNull()
	})

	it('marks the content lost when kept changes nobody is known to have written are not adopted, although the head is still there (D208)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: 'base 還在' }, h.admin)
		const restore = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'zh-TW')
		await restore()
		await lose(h, 'clone')
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ changedPaths: [], contentLostAt: expect.any(String), contentResetAt: expect.any(String), salvagedPath: expect.stringMatching(/^salvage\//u) })
		expect((await auditOf(h.projectId, 'change_set.content_lost'))[0]?.details).toMatchObject({ lostReason: 'unknown_writer', salvageDiscardedReason: 'unknown_writer', salvageDiscardedPaths: ['workspace.json'] })
	})

	it('only trusts events that say nothing was written, not older ones that do not say (D548, D543)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '舊的紀錄' }, h.admin)
		const never = async (events: readonly (readonly [string, Record<string, unknown>])[]) => {
			await database.db.deleteFrom('audit_log').where('target_id', '=', opened.id).execute()
			// 直接插入，和以前的版本留下的一樣，不經過現在的函式。
			for (const [action, details] of events)
				await database.db.insertInto('audit_log').values({ id: generateUuidV7(), occurred_at: Date.now(), actor_kind: 'system', action, scope: 'project', project_id: h.projectId, target_kind: 'change_set', target_id: opened.id, details: JSON.stringify(details) } as never).execute()
			return store.neverWritten(h.projectId, opened.id)
		}
		const open = ['change_set.opened', { title: 'x' }] as const
		const recovered = { sequence: 1, headCommit: opened.headCommit, baseCommit: opened.baseCommit, conflicts: [], reason: 'git and the database disagreed after an interruption' }
		expect(await never([open])).toBe(true)
		expect(await never([open, ['change_set.recovered', { ...recovered, unknownWriters: false, unchanged: true }], ['change_set.restored', { source: 'none', salvaged: false, unchanged: true }]])).toBe(true)
		expect(await never([open, ['change_set.recovered', { discarded: true, reason: 'unknown_writer', paths: ['workspace.json'] }]])).toBe(true)
		// 看不到它在這裡開的（例如從備份還原的）。
		expect(await never([])).toBe(false)
		expect(await never([['change_set.restored', { unchanged: true }]])).toBe(false)
		// 0.2.1 以前的補齊沒有寫明有沒有查不出寫入者的寫入；以前的重建也沒有寫明內容有沒有修改。
		expect(await never([open, ['change_set.recovered', recovered]])).toBe(false)
		expect(await never([open, ['change_set.recovered', { ...recovered, unknownWriters: false }]])).toBe(false)
		expect(await never([open, ['change_set.recovered', { ...recovered, unknownWriters: true, unchanged: true }]])).toBe(false)
		expect(await never([open, ['change_set.restored', { source: 'salvage', salvaged: true }]])).toBe(false)
		for (const action of ['change_set.written', 'change_set.content_lost', 'change_set.local_stale', 'change_set.worktree_kept']) expect(await never([open, [action, {}]]), action).toBe(false)
	})

	it('marks the content lost after an upgrade when an older version recorded a recovery without saying who wrote (D548, D543)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '升級前補齊過' }, h.admin)
		await database.db.updateTable('change_sets').set({ write_sequence: 1 }).where('id', '=', opened.id).execute()
		await database.db.insertInto('audit_log').values({ id: generateUuidV7(), occurred_at: Date.now(), actor_kind: 'system', action: 'change_set.recovered', scope: 'project', project_id: h.projectId, target_kind: 'change_set', target_id: opened.id, details: JSON.stringify({ sequence: 1, headCommit: opened.headCommit, baseCommit: opened.baseCommit, conflicts: [], reason: 'git and the database disagreed after an interruption' }) } as never).execute()
		await loseEverything(h)
		expect(await lostAt(h, opened.id)).not.toBeNull()
	})

	it('still marks the content lost when a write may have been lost: one nobody is recorded for, or one that was interrupted (D548, D543)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const unknown = await h.service.open(h.projectId, { title: '不知道誰寫的' }, h.admin)
		const interrupted = await h.service.open(h.projectId, { title: '寫到一半' }, h.admin)
		// 補上了一次查不出寫入者的寫入（D543）：寫入紀錄是空的，但是寫入過。
		const record = (await store.get(h.projectId, unknown.id))!
		await store.recordRecovered(h.projectId, unknown.id, { expectedHead: record.headCommit, headCommit: record.headCommit, baseCommit: record.baseCommit, syncCount: 0, conflicts: [], unknownWriters: true, reason: 'test' })
		expect(await store.authors(unknown.id)).toEqual([])
		await store.recordAuthors(interrupted.id, { accountId: h.admin.accountId, via: '', displayName: 'admin' }, ['config'], true)
		await loseEverything(h)
		for (const { id } of [unknown, interrupted]) expect((await h.service.get(h.projectId, id, h.admin)).contentLostAt, id).not.toBeNull()
	})

	it('restores only the Workspace changes of a backup and makes the restorer the creator when the backup\'s creator maps to no account (23 §3.7, review M3)', async () => {
		const h = await harness()
		const baseCommit = git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()
		const id = '019a0000-0000-7000-8000-00000000abcd'
		const work = h.remote.workTree
		git(work, 'checkout', '-q', '--detach', baseCommit)
		writeFileSync(join(work, 'evil.yml'), 'on: push\n')
		editJson(join(work, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('fr-FR')) })
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-m', ['innocent title', '', 'Specdesk-Format: 1', 'Specdesk-Kind: change-set-backup', `Specdesk-Change-Set: ${id}`, 'Specdesk-Target: main', `Specdesk-Base: ${baseCommit}`, 'Specdesk-Created-By: Someone <account:nobody-here> via agent-token:t1', 'Specdesk-Title: innocent title', 'Specdesk-Author: Someone <account:nobody-here> via agent-token:t1', ''].join('\n'))
		git(work, 'push', '-q', 'origin', `HEAD:refs/specdesk/change-sets/${id}`)
		git(work, 'checkout', '-q', 'main')
		const restored = await h.service.restoreBackup(h.projectId, id, h.admin)
		expect(git(h.clone, 'diff', '--name-only', restored.baseCommit, restored.headCommit)).toBe('.specdesk/workspace.json\n')
		expect(manifestAt(h.clone, restored.headCommit)).toMatchObject(settingsMarked('fr-FR'))
		expect(restored.createdBy).toMatchObject({ accountId: h.admin.accountId })
		// 還原的人能把它標成可以審查（否則沒有人能標）。
		expect((await h.service.markReady(h.projectId, id, h.admin)).draft).toBe(false)
		const detail = await h.service.get(h.projectId, id, h.admin)
		expect(detail.authors).toEqual([expect.objectContaining({ accountId: 'nobody-here', categories: ['*'] })])
		expect(writersIn(h.clone, id)).toEqual([{ accountId: 'nobody-here', via: 'agent-token:t1', category: '*' }])
		const event = (await listAudit(database.db, { scope: 'project', projectId: h.projectId })).find(item => item.action === 'change_set.restored')
		expect(event?.details).toMatchObject({ ignoredPaths: ['evil.yml'], creatorFallback: true })
	})

	it('accepts the target version of a conflicted resource, including a target-side deletion, as one write (23 §4.2)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'accept' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => renameNote(engine, 'Mine') })
		pushToRemote(h.remote, (workTree) => {
			editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('de-DE')) })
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
		expect(manifestAt(h.clone, first.headCommit)).toMatchObject(settingsMarked('de-DE'))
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
		const recreated = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => engine.workspace.create(currentManifest(settingsMarked('Mine')) as WorkspaceManifest) })
		expect(recreated.changeSet.conflicts).toEqual([])
		expect(manifestAt(h.clone, recreated.changeSet.headCommit)).toMatchObject(settingsMarked('Mine'))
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
		expect(await h.service.read(h.projectId, opened.id, h.admin, async reader => settingsMarkerOf((await reader.workspace.read('workspace'))!.resource))).toBe('en-US')
		expect((await h.service.get(h.projectId, opened.id, h.admin)).authors).toEqual([])
		const next = await writeMarker(h, opened.id, 'ja-JP')
		expect(next.changeSet.writeSequence).toBe(1)
		expect(git(h.clone, 'log', '--format=%H', next.changeSet.headCommit).trim().split('\n')).toHaveLength(2)
		expect(next.changeSet.headCommit).toBe(git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim())
	})
})
