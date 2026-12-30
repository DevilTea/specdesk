import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { chmod, cp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { listAudit } from '../src/platform/accounts/audit'
import { AccountService } from '../src/platform/accounts/service'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import { parseBackupMessage, parseWriteAuthors } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ChangeSetGitError, forgetWorktree, isUnfinishedWorktree } from '../src/platform/git/change-sets'
import type { RebuildStep } from '../src/server/projects/change-sets'
import { haltGit, resumeGit } from '../src/platform/git/isolated-git'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { createProjectFetcher } from '../src/server/projects/fetcher'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { deleteProjectChangeSetRows } from '../src/platform/change-sets/store'
import { deleteProjectRepositoryRows } from '../src/platform/repositories/store'
import { TEST_DATABASE_KINDS } from './support/database'
import { FOREIGN_OWNER_MARKER, git, installForeignOwnerGit } from './support/git'
import { deferred } from './support/storage-project'
import { TEST_NOTE_ID, TEST_NOTE_PATH } from './support/test-resource'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { currentManifest, settingsMarked, settingsMarkerOf } from './support/workspace-layout'
import { NOTE, eventually, setMarker, renameNote, pushToRemote, editJson, remoteRefs, useChangeSetsSuite } from './support/change-sets-suite'

// 中斷的寫入和同步的修復、資料目錄遺失或重新 clone 之後從備份重建，以及 worktree 的處理。

/** 變更集的 head 這個內部 commit 寫的寫入者（D543）。 */
const writersIn = (clone: string, id: string) => parseWriteAuthors(git(clone, 'show', '-s', '--format=%B', `refs/specdesk/change-sets/${id}`), id)

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

/** 讓一次 git 操作失敗：`before` 在每次呼叫之前執行，`after` 在做完之後，丟出錯誤就是那次失敗。 */
type GitFault = (step: string, args: readonly unknown[]) => Promise<void> | void
const gitFault = vi.hoisted(() => ({ before: undefined as GitFault | undefined, after: undefined as GitFault | undefined }))
vi.mock('../src/platform/git/change-sets', async (importOriginal) => {
	const original = await importOriginal<typeof import('../src/platform/git/change-sets')>()
	const faulty = <Args extends unknown[], Result>(step: string, run: (...args: Args) => Promise<Result>) => async (...args: Args): Promise<Result> => {
		await gitFault.before?.(step, args)
		const result = await run(...args)
		await gitFault.after?.(step, args)
		return result
	}
	return { ...original, addWorktree: faulty('addWorktree', original.addWorktree), forgetWorktree: faulty('forgetWorktree', original.forgetWorktree), matchesHistory: faulty('matchesHistory', original.matchesHistory), changedPaths: faulty('changedPaths', original.changedPaths), commitDirectoryOnto: faulty('commitDirectoryOnto', original.commitDirectoryOnto), updateRefs: faulty('updateRefs', original.updateRefs) }
})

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
		const conflicts = await database.db.selectFrom('change_set_conflicts').selectAll().where('change_set_id', '=', id).execute()
		const events = (await database.db.selectFrom('audit_log').select('id').where('target_id', '=', id).execute()).map(event => event.id)
		return async () => {
			await database.db.updateTable('change_sets').set(row).where('id', '=', id).execute()
			await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', id).execute()
			if (authors.length > 0) await database.db.insertInto('change_set_authors').values(authors).execute()
			await database.db.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).execute()
			if (conflicts.length > 0) await database.db.insertInto('change_set_conflicts').values(conflicts).execute()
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

	/** 目標分支改掉 manifest 的記號（變更集沒改過時同步會帶進來，改過時是衝突）。 */
	const moveTarget = (h: Awaited<ReturnType<typeof harness>>, marker: string) => pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked(marker)) }))
	/** 變更集的 ref 和 worktree 不見了，clone 還在；再 fetch。 */
	async function loseRef(h: Awaited<ReturnType<typeof harness>>, id: string) {
		await h.registry.unload(h.projectId)
		await rm(join(h.layout.worktrees, id), { recursive: true, force: true })
		git(h.clone, 'worktree', 'prune')
		git(h.clone, 'update-ref', '-d', `refs/specdesk/change-sets/${id}`)
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
	}

	/** note 的標題（目標分支改掉它）。 */
	const moveNote = (h: Awaited<ReturnType<typeof harness>>, title: string) => pushToRemote(h.remote, workTree => editJson(join(workTree, ...NOTE), (value) => { value.title = title }))
	const writeNote = (h: Awaited<ReturnType<typeof harness>>, id: string, title: string) => h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: engine => renameNote(engine, title) })
	const reasonsOf = async (h: Awaited<ReturnType<typeof harness>>) => (await auditOf(h.projectId, 'change_set.content_lost')).map(event => event.details?.lostReason)

	/** 這次 `updateRefs` 會建立變更集的 ref。 */
	const createsChangeSet = (args: readonly unknown[], id: string) => (args[2] as readonly { ref: string }[]).some(update => update.ref === `refs/specdesk/change-sets/${id}`)

	/** 第一次符合的 git 操作失敗（`once`），或伺服器在那時開始關閉（`halt`：之後的 git 都不執行）。回傳有沒有發生。 */
	function failGit(step: string, how: 'once' | 'halt', when: (args: readonly unknown[]) => boolean = () => true): () => boolean {
		let failed = false
		gitFault.before = async (name, args) => {
			if (failed || name !== step || !when(args)) return
			failed = true
			if (how === 'halt') await haltGit()
			else throw new ChangeSetGitError('answer', { ok: false, failure: 'other', detail: 'simulated failure' })
		}
		cleanups.push(async () => {
			gitFault.before = undefined
			resumeGit()
		})
		return () => failed
	}

	it('keeps what it took from a kept worktree and marks it when the target history cannot be read (D208)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '讀不到歷史' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const failed = failGit('matchesHistory', 'once')
		await lose(h, 'clone')
		expect(failed()).toBe(true)
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ available: true, changedPaths: ['workspace.json'], contentLostAt: expect.any(String), contentResetAt: null })
		expect(await reasonsOf(h)).toEqual(['unknown_conflict'])
	})

	it('marks the content lost when what the kept refs hold cannot be compared (D208)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '比不出來' }, h.admin)
		await backedUp(h, opened.id)
		const restore = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'zh-TW')
		const chain = await backedUp(h, opened.id)
		await h.close()
		await restore()
		git(h.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		const h2 = await reopen(h)
		const failed = failGit('changedPaths', 'once', args => args[3] === chain)
		await loseRef(h2, opened.id)
		expect(failed()).toBe(true)
		expect(await lostAt(h2, opened.id)).not.toBeNull()
		expect(await reasonsOf(h2)).toEqual(['unknown_ref'])
	})

	it('starts a rebuild over after it was interrupted, by a failed git command, a failed database write or the server shutting down, with the same result (D208, 23 §6)', async () => {
		for (const [step, how] of [['commitDirectoryOnto', 'once'], ['matchesHistory', 'halt'], ['updateRefs', 'once'], ['updateRefs', 'halt'], ['the database', 'once']] as const) {
			const h = await harness()
			await withoutBackups(h)
			const opened = await h.service.open(h.projectId, { title: step }, h.admin)
			await writeMarker(h, opened.id, 'zh-TW')
			// 只算建立變更集的 ref 的那一次。
			const failed = failGit(step, how, args => step !== 'updateRefs' || createsChangeSet(args, opened.id))
			const record = step === 'the database' ? vi.spyOn(store, 'recordRebuilt').mockRejectedValueOnce(new Error('simulated database failure')) : undefined
			await lose(h, 'clone')
			expect(record ? record.mock.calls.length > 0 : failed(), `${step} ${how}`).toBe(true)
			record?.mockRestore()
			// 失敗一次的在同一次 fetch 裡就重來了；關閉之後的 git 都不執行，要等下次啟動。
			resumeGit()
			if (how === 'halt') expect((await h.service.get(h.projectId, opened.id, h.admin)).available, step).toBe(false)
			await h.fetcher.fetchNow(h.projectId)
			const after = await h.service.get(h.projectId, opened.id, h.admin)
			expect(after, step).toMatchObject({ available: true, changedPaths: ['workspace.json'], contentLostAt: null })
			expect(manifestAt(h.clone, after.headCommit), step).toMatchObject(settingsMarked('zh-TW'))
			expect(await writeMarker(h, opened.id, 'ja-JP'), step).toBeDefined()
		}
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 3)

	/**
	 * 重建時程序在 `at` 死掉（`adding` 是死在 `git worktree add` 途中，`forgetting` 是清掉中斷的 worktree 清到一半：目錄已經不在原位，clone 裡的紀錄還在），從那一刻的資料目錄和資料庫重新啟動。`before` 是先弄丟什麼，`after` 是每次死掉之後、重新啟動之前又發生什麼。
	 */
	type Death = RebuildStep | 'adding' | 'forgetting'
	async function dieWhileRebuilding(h: Awaited<ReturnType<typeof harness>>, id: string, at: readonly Death[], before: () => Promise<unknown>, after: (step: Death) => Promise<unknown> = async () => {}) {
		await h.close()
		await before()
		let current = h
		for (const step of at) {
			const image = `${h.layout.root}-image`
			let restore: (() => Promise<void>) | undefined
			const die = async () => {
				await cp(h.layout.root, image, { recursive: true, verbatimSymlinks: true })
				restore = await snapshot(id)
				throw new Error(`simulated crash: ${step}`)
			}
			current = await reopen(h, { onRebuildStep: async (_id, done) => { if (done === step && restore === undefined) await die() } })
			gitFault.before = async (name, args) => {
				if (step === 'forgetting' && name === 'forgetWorktree' && restore === undefined) await die()
				if (step !== 'adding' || name !== 'addWorktree' || restore !== undefined) return
				await killedWhileAdding(h.clone, args[2] as string, args[3] as string)
				await die()
			}
			try { await quietly(async () => { await current.fetcher.fetchNow(h.projectId) }) }
			finally { gitFault.before = undefined }
			expect(restore, step).toBeDefined()
			await current.close()
			await rm(h.layout.root, { recursive: true, force: true })
			await rename(image, h.layout.root)
			await restore!()
			await after(step)
		}
		current = await reopen(h)
		await quietly(async () => { await current.fetcher.fetchNow(h.projectId) })
		return current
	}

	/** 開始執行 `git worktree add`（自己一組程序），寫出一部分檔案時回傳。 */
	async function startAdding(clone: string, path: string, commit: string) {
		const child = spawn('git', ['worktree', 'add', '--quiet', '--detach', '--force', '--', path, commit], { cwd: clone, detached: true, stdio: 'ignore' })
		const exited = new Promise(resolve => child.once('exit', resolve))
		while (child.exitCode === null && (await readdir(join(path, ...NOTE.slice(0, -1))).catch(() => [])).length < 100) await new Promise(resolve => setImmediate(resolve))
		return { child, exited }
	}

	/** 真的執行 `git worktree add`，寫出一部分檔案時砍掉整組程序（只砍這裡開的那一組）。 */
	async function killedWhileAdding(clone: string, path: string, commit: string): Promise<void> {
		for (let attempt = 0; attempt < 20; attempt++) {
			const { child, exited } = await startAdding(clone, path, commit)
			try { process.kill(-child.pid!, 'SIGKILL') }
			catch { /* 已經結束 */ }
			await exited
			if (await isUnfinishedWorktree(clone, path)) return
			// 已經做完，或 git 發現子程序死掉、自己清到一半才被砍掉：清乾淨再試。
			await rm(path, { recursive: true, force: true })
			await forgetWorktree(clone, path)
		}
		throw new Error('git worktree add always finished before it was killed')
	}

	/** 目標分支多出很多檔案，建 worktree 才砍得到一半。 */
	const MANY = 1500
	const addManyNotes = (h: Awaited<ReturnType<typeof harness>>) => pushToRemote(h.remote, (workTree) => {
		const text = readFileSync(join(workTree, ...NOTE), 'utf8')
		for (let n = 0; n < MANY; n++) {
			const id = `01936b3e-7d2a-7c4e-8f00-${String(n + 1).padStart(12, 'b')}`
			writeFileSync(join(workTree, ...NOTE.slice(0, -1), `${id}.json`), text.replaceAll(TEST_NOTE_ID, id))
		}
	})

	/** 寫 A 和 M 之後，每一種遺失各自的準備；`lost` 是內容真的少了，`kept` 是磁碟上還有舊的 worktree。 */
	const losses = {
		'no backup, the clone is gone': { lost: false, kept: true, prepare: async (h: Awaited<ReturnType<typeof harness>>, id: string) => {
			await withoutBackups(h)
			await writeMarker(h, id, 'zh-TW')
			await writeNote(h, id, 'A')
			return () => rm(h.clone, { recursive: true, force: true })
		} },
		'an older backup, everything is gone': { lost: true, kept: false, prepare: async (h: Awaited<ReturnType<typeof harness>>, id: string) => {
			await writeMarker(h, id, 'zh-TW')
			await backedUp(h, id)
			await withoutBackups(h)
			await writeNote(h, id, 'A')
			return () => rm(h.layout.root, { recursive: true, force: true })
		} },
		'a forgotten write, the ref is gone': { lost: true, kept: true, prepare: async (h: Awaited<ReturnType<typeof harness>>, id: string) => {
			await writeMarker(h, id, 'zh-TW')
			await backedUp(h, id)
			await withoutBackups(h)
			const restore = await snapshot(id)
			await writeNote(h, id, 'A')
			return async () => {
				await restore()
				git(h.clone, 'update-ref', '-d', `refs/specdesk/change-sets/${id}`)
			}
		} },
	} as const

	/** 變更集可以用、沒有多刪檔案，而且內容完整或標了丟失；可以接著寫，進行中的紀錄也清掉了。 */
	async function expectSafe(h: Awaited<ReturnType<typeof harness>>, id: string, label: string, marked: boolean) {
		const after = await h.service.get(h.projectId, id, h.admin)
		expect(after.available, label).toBe(true)
		expect(git(h.clone, 'diff', '--name-only', '--diff-filter=D', after.baseCommit, after.headCommit), label).toBe('')
		expect(manifestAt(h.clone, after.headCommit), label).toMatchObject(settingsMarked('zh-TW'))
		if (!marked) expect(after.changedPaths, label).toEqual([TEST_NOTE_PATH, 'workspace.json'])
		expect(after.contentLostAt !== null, label).toBe(marked)
		expect(await readdir(join(h.layout.root, 'rebuilding')).catch(() => []), label).toEqual([])
		await writeMarker(h, id, 'ja-JP')
		expect(git(h.clone, 'worktree', 'list', '--porcelain'), label).not.toContain('locked')
	}

	/** 保留的 worktree 裡還找得到 A：搬開的內容不會被刪掉。 */
	async function expectKept(h: Awaited<ReturnType<typeof harness>>, label: string) {
		const kept = await readdir(join(h.layout.root, 'salvage')).catch(() => [])
		const titles = kept.map(entry => join(h.layout.root, 'salvage', entry, ...NOTE)).filter(path => existsSync(path)).map(path => (JSON.parse(readFileSync(path, 'utf8')) as { title: string }).title)
		expect(titles, label).toContain('A')
	}

	const everyLoss = Object.keys(losses) as (keyof typeof losses)[]
	const deaths: readonly (readonly Death[])[] = [['marked'], ['moved'], ['built'], ['recorded'], ['installed'], ['built', 'discarded'], ['built', 'forgetting', 'marked'], ['moved', 'discarded', 'recorded']]
	it.each(everyLoss.flatMap(name => deaths.map(at => [name, at] as const)))('finishes or starts over a rebuild that died between any two steps: %s, %j (D208, 23 §6)', async (name, at) => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: name }, h.admin)
		await backedUp(h, opened.id)
		const lose = await losses[name].prepare(h, opened.id)
		const h2 = await dieWhileRebuilding(h, opened.id, at, lose)
		await expectSafe(h2, opened.id, at.join(', '), losses[name].lost)
		if (losses[name].kept) await expectKept(h2, at.join(', '))
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	const killed: readonly (readonly [at: readonly Death[], cloneGone: boolean])[] = [[['adding'], false], [['adding'], true], [['adding', 'discarded'], false], [['adding', 'forgetting', 'marked'], false], [['adding', 'forgetting', 'adding', 'marked'], false]]
	it.each(everyLoss.flatMap(name => killed.map(([at, cloneGone]) => [name, at, cloneGone] as const)))('does not take a worktree git was killed while building for content that was kept: %s, %j, the clone is lost afterwards: %s (D208, 23 §6)', async (name, at, cloneGone) => {
		const h = await harness()
		addManyNotes(h)
		await h.fetcher.fetchNow(h.projectId)
		const opened = await h.service.open(h.projectId, { title: name }, h.admin)
		await backedUp(h, opened.id)
		const lose = await losses[name].prepare(h, opened.id)
		const h2 = await dieWhileRebuilding(h, opened.id, at, lose, async () => { if (cloneGone) await rm(h.clone, { recursive: true, force: true }) })
		// clone 也不見時，分不出原位的 worktree 是不是重建自己建的：搬開，內容完整也標。
		await expectSafe(h2, opened.id, `${at.join(', ')}, ${cloneGone}`, losses[name].lost || cloneGone)
		if (losses[name].kept) await expectKept(h2, at.join(', '))
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 3)

	it.each(['marked', 'built', 'installed'] as const)('keeps the content when only the server died and git still runs: it fails after %s (D208, 23 §6)', async (resumeAt) => {
		const h = await harness()
		addManyNotes(h)
		await h.fetcher.fetchNow(h.projectId)
		const opened = await h.service.open(h.projectId, { title: 'git 還活著' }, h.admin)
		await backedUp(h, opened.id)
		const lose = await losses['no backup, the clone is gone'].prepare(h, opened.id)
		await h.close()
		await lose()
		let left: { child: ReturnType<typeof spawn>; exited: Promise<unknown> } | undefined
		const dead = await reopen(h)
		gitFault.before = async (name, args) => {
			if (name !== 'addWorktree') return
			// 同一次 fetch 可能再試一次：死掉的伺服器什麼都不做。
			if (left === undefined) {
				left = await startAdding(h.clone, args[2] as string, args[3] as string)
				process.kill(-left.child.pid!, 'SIGSTOP')
			}
			throw new Error('simulated crash')
		}
		try { await quietly(async () => { await dead.fetcher.fetchNow(h.projectId) }) }
		finally { gitFault.before = undefined }
		await dead.close()
		// 新的伺服器接手到一半，舊的 git 才繼續：它找不到自己的紀錄就失敗，用絕對路徑刪掉原位的目錄。
		let resumed = false
		const h2 = await reopen(h, { onRebuildStep: async (_id, step) => {
			if (step !== resumeAt || resumed) return
			resumed = true
			process.kill(-left!.child.pid!, 'SIGCONT')
			await left!.exited
		} })
		try {
			await quietly(async () => { for (let n = 0; n < 2; n++) await h2.fetcher.fetchNow(h.projectId) })
			expect(resumed).toBe(true)
		}
		finally {
			if (left?.child.exitCode === null && left.child.signalCode === null) process.kill(-left.child.pid!, 'SIGKILL')
		}
		await expectSafe(h2, opened.id, resumeAt, false)
		await expectKept(h2, resumeAt)
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 3)

	it.each([
		{ at: ['built'], earlier: false },
		{ at: ['built', 'discarded', 'marked'], earlier: false },
		{ at: ['built'], earlier: true },
	] as const)('marks the content lost when what a rebuild moved to salvage/ is gone before it starts over, and keeps what it had built: $at, the journal is from 0.2.3: $earlier (D208, 23 §6)', async ({ at, earlier }) => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '搬開的不見了' }, h.admin)
		await backedUp(h, opened.id)
		const lose = await losses['no backup, the clone is gone'].prepare(h, opened.id)
		const h2 = await dieWhileRebuilding(h, opened.id, at, lose, async (step) => {
			// 之後再中斷幾次，也不會忘記。
			if (step !== 'built') return
			await rm(join(h.layout.root, 'salvage'), { recursive: true })
			if (!earlier) return
			const path = join(h.layout.root, 'rebuilding', `${opened.id}.json`)
			writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')) as object, moved: undefined }))
		})
		// 原位的是重建自己建的，不是搬開的那一個：看不出舊的裡面還有什麼。它可能是唯一一份，照樣採用。
		await expectSafe(h2, opened.id, at.join(', '), true)
		expect(await reasonsOf(h2)).toEqual(['interrupted_rebuild'])
		await expectKept(h2, at.join(', '))
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	it.each([false, true])('does not take the content for missing when the server died after moving it and before noting that: salvage/ is gone as well: %s (D208, 23 §6)', async (gone) => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '搬開了還沒記' }, h.admin)
		await backedUp(h, opened.id)
		const lose = await losses['no backup, the clone is gone'].prepare(h, opened.id)
		const path = join(h.layout.root, 'rebuilding', `${opened.id}.json`)
		const h2 = await dieWhileRebuilding(h, opened.id, ['moved'], lose, async () => {
			const journal = JSON.parse(readFileSync(path, 'utf8')) as { moved?: boolean }
			expect(journal.moved).toBe(true)
			writeFileSync(path, JSON.stringify({ ...journal, moved: false }))
			if (gone) await rm(join(h.layout.root, 'salvage'), { recursive: true })
		})
		await expectRecovered(h2, opened.id, gone)
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	it.skipIf(process.getuid?.() === 0).each([false, true])('builds nothing when it cannot note that the content was moved, and starts over later: salvage/ is gone by then: %s (D208, 23 §6)', async (gone) => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '記不下已搬開' }, h.admin)
		await backedUp(h, opened.id)
		const lose = await losses['no backup, the clone is gone'].prepare(h, opened.id)
		await h.close()
		await lose()
		const journals = join(h.layout.root, 'rebuilding')
		let refused = 0
		const stuck = await reopen(h, { onRebuildStep: async (_id, step) => {
			if (step !== 'marked') return
			refused++
			await chmod(journals, 0o555)
		} })
		try { await quietly(async () => { await stuck.fetcher.fetchNow(h.projectId) }) }
		finally { await chmod(journals, 0o755) }
		expect(refused).toBeGreaterThan(0)
		expect(JSON.parse(readFileSync(join(journals, `${opened.id}.json`), 'utf8'))).toMatchObject({ moved: false })
		expect(existsSync(join(h.layout.worktrees, opened.id))).toBe(false)
		expect((await stuck.service.get(h.projectId, opened.id, h.admin)).available).toBe(false)
		await stuck.close()
		if (gone) await rm(join(h.layout.root, 'salvage'), { recursive: true })
		const h2 = await reopen(h)
		await quietly(async () => { for (let n = 0; n < 2; n++) await h2.fetcher.fetchNow(h.projectId) })
		await expectRecovered(h2, opened.id, gone)
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	/** 搬開的還在就完整接回；不見了就標丟失，變更集照樣能用。 */
	async function expectRecovered(h: Awaited<ReturnType<typeof harness>>, id: string, gone: boolean) {
		if (!gone) {
			await expectSafe(h, id, 'salvage/ is still there', false)
			await expectKept(h, 'salvage/ is still there')
			return
		}
		const found = await h.service.get(h.projectId, id, h.admin)
		expect(found.available).toBe(true)
		expect(found.contentLostAt).not.toBeNull()
		expect(await reasonsOf(h)).toHaveLength(1)
	}

	it('finishes a rebuild whose refs were only partly created, without rebuilding it again (D208)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '只建了一部分' }, h.admin)
		await backedUp(h, opened.id)
		const lose = await losses['no backup, the clone is gone'].prepare(h, opened.id)
		const h2 = await dieWhileRebuilding(h, opened.id, ['recorded'], lose, async () => {
			const journal = JSON.parse(readFileSync(join(h.layout.root, 'rebuilding', `${opened.id}.json`), 'utf8')) as { updates: { ref: string; commit: string }[] }
			const partly = journal.updates.filter(update => update.ref !== `refs/specdesk/change-sets/${opened.id}`)
			expect(partly.length).toBeGreaterThan(0)
			for (const { ref, commit } of partly) git(h.clone, 'update-ref', ref, commit)
		})
		expect(await database.db.selectFrom('audit_log').select('id').where('target_id', '=', opened.id).where('action', 'in', ['change_set.restored', 'change_set.content_lost']).execute()).toHaveLength(1)
		await expectSafe(h2, opened.id, 'partly', false)
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	it.each(['a changed worktree', 'an unreadable journal', 'a journal that names salvage itself', 'a journal that names a parent', 'a worktree git was killed while cleaning up'] as const)('keeps a worktree it cannot tell apart from its own, and marks the content lost: %s (D208)', async (what) => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: what }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const worktree = join(h.layout.worktrees, opened.id)
		const h2 = await dieWhileRebuilding(h, opened.id, ['built', 'discarded', 'marked'], () => rm(h.clone, { recursive: true, force: true }), async (step) => {
			// 之後再中斷幾次，也不會忘記分不出來。
			if (step !== 'built') return
			if (what === 'an unreadable journal') writeFileSync(join(h.layout.root, 'rebuilding', `${opened.id}.json`), '{')
			else if (what === 'a journal that names salvage itself' || what === 'a journal that names a parent') {
				const path = join(h.layout.root, 'rebuilding', `${opened.id}.json`)
				writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')) as object, salvage: what === 'a journal that names a parent' ? 'salvage/..' : 'salvage/.' }))
			}
			else if (what === 'a changed worktree') editJson(join(worktree, ...NOTE), (value) => { value.title = '有人改過' })
			else {
				// `git worktree add` 自己失敗時先刪 clone 裡的紀錄，再刪檔案。
				await forgetWorktree(h.clone, worktree)
				await rm(join(worktree, ...NOTE))
			}
		})
		const after = await h2.service.get(h.projectId, opened.id, h.admin)
		expect(after.contentLostAt, what).not.toBeNull()
		// 紀錄讀不懂時不知道舊的搬去哪裡：內容留在 `salvage/`，標了丟失。
		expect(after.changedPaths, what).toEqual(what.includes('journal') ? [] : ['workspace.json'])
		const kept = (await readdir(join(h.layout.root, 'salvage'))).filter(entry => entry.startsWith('rebuild-'))
		expect(kept, what).toHaveLength(1)
		if (what === 'a changed worktree') expect(await readFile(join(h.layout.root, 'salvage', kept[0]!, ...NOTE), 'utf8')).toContain('有人改過')
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	it('never deletes files someone put next to the Workspace of a rebuilt worktree, and does not call them lost content (23 §6)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: 'Workspace 外面' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const h2 = await dieWhileRebuilding(h, opened.id, ['built'], () => rm(h.clone, { recursive: true, force: true }), async () => writeFileSync(join(h.layout.worktrees, opened.id, 'mine.txt'), '只有這一份'))
		expect(await h2.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ available: true, contentLostAt: null, changedPaths: ['workspace.json'] })
		const kept = (await readdir(join(h.layout.root, 'salvage'))).filter(entry => entry.startsWith('rebuild-'))
		expect(kept).toHaveLength(1)
		expect(await readFile(join(h.layout.root, 'salvage', kept[0]!, 'mine.txt'), 'utf8')).toBe('只有這一份')
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	it('cleans up what an interrupted rebuild left of a change set that is closed, not in the database, or set aside (23 §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '已經放棄' }, h.admin)
		// 建到一半中斷，目錄搬開了，clone 裡只剩鎖著的紀錄。
		const worktree = join(h.layout.worktrees, opened.id)
		await h.registry.unload(h.projectId)
		git(h.clone, 'worktree', 'lock', worktree)
		await rm(worktree, { recursive: true })
		await h.service.abandon(h.projectId, opened.id, h.admin)
		expect(git(h.clone, 'worktree', 'list', '--porcelain')).not.toContain('locked')
		for (const id of [opened.id, TEST_NOTE_ID]) {
			mkdirSync(join(h.layout.root, 'rebuilding', `${id}.discard-1`), { recursive: true })
			writeFileSync(join(h.layout.root, 'rebuilding', `${id}.json`), '{')
		}
		await h.fetcher.fetchNow(h.projectId)
		expect(await readdir(join(h.layout.root, 'rebuilding'))).toEqual([])
		// 本機的資料比資料庫舊，搬到旁邊：留著紀錄的話，下次會把搬開的 ref 補回來。
		const stale = await h.service.open(h.projectId, { title: '本機比較舊' }, h.admin)
		await h.registry.unload(h.projectId)
		await database.db.updateTable('change_sets').set({ head_commit: '1'.repeat(40), write_sequence: 5 }).where('id', '=', stale.id).execute()
		writeFileSync(join(h.layout.root, 'rebuilding', `${stale.id}.json`), '{')
		await quietly(async () => expect(await refusal(writeMarker(h, stale.id, 'zh-TW'))).toMatchObject({ code: 'change_set.unavailable' }))
		expect(await readdir(join(h.layout.root, 'rebuilding'))).toEqual([])
	})

	it('builds a worktree again that git was killed while building, when the change set still has its ref (23 §6)', async () => {
		const h = await harness()
		addManyNotes(h)
		await h.fetcher.fetchNow(h.projectId)
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: 'ref 還在' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await writeNote(h, opened.id, 'A')
		const { headCommit } = await h.service.get(h.projectId, opened.id, h.admin)
		const worktree = join(h.layout.worktrees, opened.id)
		let head = headCommit
		// 目錄還在，或只剩 clone 裡鎖著的紀錄（丟掉半成品時又中斷）。
		for (const gone of [false, true]) {
			await h.registry.unload(h.projectId)
			git(h.clone, 'worktree', 'remove', '--force', worktree)
			await killedWhileAdding(h.clone, worktree, head)
			if (gone) await rm(worktree, { recursive: true })
			else await expectSafe(h, opened.id, 'the ref is there', false)
			await writeMarker(h, opened.id, 'zh-TW')
			expect(git(worktree, 'status', '--porcelain')).toBe('')
			head = (await h.service.get(h.projectId, opened.id, h.admin)).headCommit
		}
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	it('finishes a rebuild whose refs were created although git reported a failure (D208)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '成功卻回報失敗' }, h.admin)
		await backedUp(h, opened.id)
		const lose = await losses['a forgotten write, the ref is gone'].prepare(h, opened.id)
		await h.registry.unload(h.projectId)
		await lose()
		let failed = false
		gitFault.after = (name, args) => {
			if (failed || name !== 'updateRefs' || !createsChangeSet(args, opened.id)) return
			failed = true
			throw new ChangeSetGitError('update refs', { ok: false, failure: 'other', detail: 'simulated failure' })
		}
		try { await quietly(async () => { await h.fetcher.fetchNow(h.projectId) }) }
		finally { gitFault.after = undefined }
		expect(failed).toBe(true)
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		await expectSafe(h, opened.id, 'after the next fetch', true)
	})

	it('still marks a forgotten write after a rebuild that was interrupted although the head was there: in a kept ref, or in the worktree (D208)', async () => {
		for (const held of ['a kept ref', 'the worktree'] as const) {
			const h = await harness()
			const opened = await h.service.open(h.projectId, { title: held }, h.admin)
			await backedUp(h, opened.id)
			const restore = await snapshot(opened.id)
			if (held === 'the worktree') await withoutBackups(h)
			await writeMarker(h, opened.id, 'zh-TW')
			if (held === 'a kept ref') await backedUp(h, opened.id)
			await h.registry.unload(h.projectId)
			await restore()
			git(h.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
			if (held === 'a kept ref') await rm(join(h.layout.worktrees, opened.id), { recursive: true, force: true })
			git(h.clone, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
			// worktree 已經搬開、還沒記進資料庫時關閉。
			const failed = failGit('updateRefs', 'halt', args => createsChangeSet(args, opened.id))
			await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
			expect(failed(), held).toBe(true)
			resumeGit()
			await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
			expect(await lostAt(h, opened.id), held).not.toBeNull()
			expect(await reasonsOf(h), held).toEqual([held === 'a kept ref' ? 'unknown_ref' : 'unknown_writer'])
		}
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	it('marks the content lost when the kept worktree put something back that the older backup still changes (D208)', async () => {
		for (const how of ['the database forgot both', 'the database knows'] as const) {
			const h = await harness()
			const opened = await h.service.open(h.projectId, { title: how }, h.admin)
			await backedUp(h, opened.id)
			const restore = await snapshot(opened.id)
			await writeMarker(h, opened.id, 'zh-TW')
			await backedUp(h, opened.id)
			await withoutBackups(h)
			await writeMarker(h, opened.id, 'en-US')
			if (how === 'the database knows') await writeNote(h, opened.id, '寫過的')
			await h.registry.unload(h.projectId)
			if (how === 'the database forgot both') await restore()
			await lose(h, 'clone')
			const after = await h.service.get(h.projectId, opened.id, h.admin)
			// 資料庫知道之後還有寫入：和另一個寫入一起採用 worktree 的。忘了時不知道是誰改回去的，留著備份的。兩種都標。
			expect(after, how).toMatchObject({ available: true, changedPaths: [how === 'the database knows' ? TEST_NOTE_PATH : 'workspace.json'], contentLostAt: expect.any(String), contentResetAt: null })
			expect(await reasonsOf(h), how).toEqual(['unknown_revert'])
		}
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	it('marks what was set aside as older than the database when the backup it is rebuilt from does not hold it (D208)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '搬開的比較新' }, h.admin)
		await backedUp(h, opened.id)
		const before = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'zh-TW')
		const backup = await backedUp(h, opened.id)
		const later = await snapshot(opened.id)
		// 資料庫回到寫入之前，資料目錄和遠端備份都不見；再寫別的。備份的物件留在遠端，clone 看不到。
		git(h.remote.path, 'update-ref', 'refs/keep/backup', backup)
		git(h.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		await h.registry.unload(h.projectId)
		await before()
		await withoutBackups(h)
		await lose(h, 'everything')
		await writeNote(h, opened.id, '另一次寫的')
		await h.registry.unload(h.projectId)
		// 資料庫又回到第一次寫入之後，備份也回來。
		await later()
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, backup)
		git(h.remote.path, 'update-ref', '-d', 'refs/keep/backup')
		await quietly(async () => {
			await h.fetcher.fetchNow(h.projectId)
			await h.service.read(h.projectId, opened.id, h.admin, async () => {}).catch(() => {})
			await h.fetcher.fetchNow(h.projectId)
		})
		expect((await auditOf(h.projectId, 'change_set.local_stale')).length).toBeGreaterThan(0)
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ available: true, changedPaths: ['workspace.json'], contentLostAt: expect.any(String) })
		expect(await reasonsOf(h)).toEqual(['unknown_ref'])
	})

	it('does not mark a data directory that is only older than its latest backup, whether or not the database is as old (D208, 23 §6)', async () => {
		for (const older of ['the data directory', 'the database too'] as const) {
			const h = await harness()
			const opened = await h.service.open(h.projectId, { title: older }, h.admin)
			await writeMarker(h, opened.id, 'zh-TW')
			await backedUp(h, opened.id)
			await h.registry.unload(h.projectId)
			const copy = `${h.layout.root}-copy`
			await cp(h.layout.root, copy, { recursive: true })
			const restore = await snapshot(opened.id)
			moveNote(h, '目標改的')
			await h.fetcher.fetchNow(h.projectId)
			await writeMarker(h, opened.id, 'ja-JP')
			await backedUp(h, opened.id)
			await h.registry.unload(h.projectId)
			await rm(h.layout.root, { recursive: true, force: true })
			await rename(copy, h.layout.root)
			if (older === 'the database too') await restore()
			await quietly(async () => {
				await h.fetcher.fetchNow(h.projectId)
				if (older === 'the data directory') await h.service.read(h.projectId, opened.id, h.admin, async () => {}).catch(() => {})
				await h.fetcher.fetchNow(h.projectId)
				await eventually(async () => (await auditOf(h.projectId, 'change_set.restored')).length + (await reasonsOf(h)).length > 0, 'the rebuild')
			})
			expect(await auditOf(h.projectId, 'change_set.local_stale'), older).toHaveLength(1)
			const after = await h.service.get(h.projectId, opened.id, h.admin)
			expect(after, older).toMatchObject({ available: true, changedPaths: ['workspace.json'], contentLostAt: null })
			expect(manifestAt(h.clone, after.headCommit), older).toMatchObject(settingsMarked('ja-JP'))
			// 重建和同步之後的新備份要先推完：還沒推完就弄丟 ref 時，備份比較舊，照規則標丟失（`stale_backup`）。
			await backedUp(h, opened.id)
			await loseRef(h, opened.id)
			expect(await lostAt(h, opened.id), older).toBeNull()
		}
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	it('does not take what only a later target changed for something put back in the kept worktree (D208)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '備份比同步舊' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await withoutBackups(h)
		moveNote(h, '目標改的')
		await h.fetcher.fetchNow(h.projectId)
		await database.db.updateTable('project_repositories').set({ change_set_backups: 1 }).where('project_id', '=', h.projectId).execute()
		await lose(h, 'clone')
		expect(await auditOf(h.projectId, 'change_set.restored')).toHaveLength(1)
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ available: true, changedPaths: ['workspace.json'], conflicts: [], contentLostAt: null })
	})

	it('counts a file the target added and deleted again as a possible conflict: our version of it was only in the clone (D208, D176)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '加了又刪' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const restore = await snapshot(opened.id)
		// 目標分支上同一個檔案的版本。
		let added = ''
		await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: async (engine) => { added = (await engine.collection('note').create({ title: '我方新增的' })).id } })
		const file = ['.specdesk', 'notes', `${added}.json`]
		pushToRemote(h.remote, (workTree) => {
			mkdirSync(join(workTree, ...file.slice(0, -1)), { recursive: true })
			writeFileSync(join(workTree, ...file), `${JSON.stringify({ id: added, title: '目標新增的' }, null, '\t')}\n`)
		})
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts).toHaveLength(1)
		pushToRemote(h.remote, workTree => rmSync(join(workTree, ...file)))
		await h.fetcher.fetchNow(h.projectId)
		// 衝突還沒解決，worktree 裡卻沒有這個檔案。
		expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts).toHaveLength(1)
		expect(existsSync(join(h.layout.worktrees, opened.id, ...file))).toBe(false)
		await h.registry.unload(h.projectId)
		await restore()
		await lose(h, 'clone')
		expect(await reasonsOf(h)).toEqual(['unknown_conflict'])
	})

	it('does not mark a forgotten backup made before anyone wrote (D208, D548)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '還沒寫的備份' }, h.admin)
		await backedUp(h, opened.id)
		await withoutBackups(h)
		await writeMarker(h, opened.id, 'zh-TW')
		// 資料庫不認得那個備份；裡面和自己的 base 一樣，寫入序號是 0。
		await database.db.updateTable('change_sets').set({ backup_commit: null, backup_sequence: null, backup_digest: null }).where('id', '=', opened.id).execute()
		git(h.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		await loseRef(h, opened.id)
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ changedPaths: ['workspace.json'], contentLostAt: null })
	})

	it('marks the content lost when the clone breaks a second time, whatever the first rebuild kept: nothing proves that nobody wrote (D208, D548)', async () => {
		// 兩種情況的寫入都已經哪裡都沒有痕跡，第一次看不出來；第一次重建之後同步過，資料庫記的 head 也不見了。
		for (const kept of ['an older copy of the worktree', 'the synced worktree'] as const) {
			const h = await harness()
			await withoutBackups(h)
			const opened = await h.service.open(h.projectId, { title: kept }, h.admin)
			const older = await readFile(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'))
			const restore = await snapshot(opened.id)
			await writeMarker(h, opened.id, 'zh-TW')
			await h.registry.unload(h.projectId)
			await restore()
			if (kept === 'an older copy of the worktree') await writeFile(join(h.layout.worktrees, opened.id, '.specdesk', 'workspace.json'), older)
			else await rm(join(h.layout.worktrees, opened.id), { recursive: true, force: true })
			await lose(h, 'clone')
			expect(await lostAt(h, opened.id), kept).toBeNull()
			moveTarget(h, 'de-DE')
			await h.fetcher.fetchNow(h.projectId)
			if (kept === 'an older copy of the worktree') await rm(join(h.layout.worktrees, opened.id), { recursive: true, force: true })
			else await restore()
			await lose(h, 'clone')
			expect(await lostAt(h, opened.id), kept).not.toBeNull()
		}
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	it('does not take a kept worktree with an unresolved conflict for the whole content when the database does not know the conflict (D208, D176)', async () => {
		for (const how of ['the write itself', 'another write', 'a target that went back'] as const) {
			const h = await harness()
			await withoutBackups(h)
			const opened = await h.service.open(h.projectId, { title: how }, h.admin)
			if (how === 'the write itself') await writeMarker(h, opened.id, 'zh-TW')
			else await writeNote(h, opened.id, '寫過的')
			const restore = await snapshot(opened.id)
			if (how !== 'the write itself') await writeMarker(h, opened.id, 'zh-TW')
			for (const marker of how === 'a target that went back' ? ['de-DE', 'en-US'] : ['de-DE']) {
				moveTarget(h, marker)
				await h.fetcher.fetchNow(h.projectId)
			}
			expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts, how).toHaveLength(1)
			await h.registry.unload(h.projectId)
			await restore()
			// worktree 裡衝突的資源是目標分支的版本，我方版本跟著 clone 不見了。
			await lose(h, 'clone')
			expect(await h.service.get(h.projectId, opened.id, h.admin), how).toMatchObject({ available: true, conflicts: [], contentLostAt: expect.any(String), contentResetAt: null })
			expect(await reasonsOf(h), how).toEqual(['unknown_conflict'])
		}
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 3)

	it('still takes a kept worktree for the whole content when the target never had what it holds (D208)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '救得回來' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		moveNote(h, '目標改的')
		await h.fetcher.fetchNow(h.projectId)
		// 同步過、資料庫也知道；clone 壞掉時目標分支又前進，連同一個資源也改了。
		moveNote(h, '目標又改的')
		moveTarget(h, 'de-DE')
		await lose(h, 'clone')
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after).toMatchObject({ contentLostAt: null, conflicts: [{ path: 'workspace.json' }] })
		expect(manifestAt(h.clone, (await store.conflicts(opened.id))[0]!.oursCommit)).toMatchObject(settingsMarked('zh-TW'))
	})

	it('marks a forgotten write that only a conflict ref still holds, once, and keeps it from being overwritten by the next conflict (D208, D176)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '只剩衝突的 ref' }, h.admin)
		const restore = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'zh-TW')
		moveTarget(h, 'de-DE')
		await h.fetcher.fetchNow(h.projectId)
		await h.registry.unload(h.projectId)
		await restore()
		await loseRef(h, opened.id)
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ changedPaths: [], conflicts: [], contentLostAt: expect.any(String) })
		const [event] = await auditOf(h.projectId, 'change_set.content_lost')
		expect(event?.details).toMatchObject({ lostReason: 'unknown_ref' })
		const kept = (event!.details!.keptRefs as string[]).find(ref => ref.endsWith('/conflicts/1/ours'))!
		// 之後的寫入再衝突，用同一個編號，不蓋掉保留的。
		await writeMarker(h, opened.id, 'ja-JP')
		moveTarget(h, 'fr-FR')
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts).toHaveLength(1)
		expect(manifestAt(h.clone, kept)).toMatchObject(settingsMarked('zh-TW'))
		// 操作紀錄寫著的不再標：處理過這次的衝突之後 ref 又不見，沒有東西丟失。
		await h.service.acceptTarget(h.projectId, opened.id, { path: 'workspace.json' }, h.admin)
		await loseRef(h, opened.id)
		await loseRef(h, opened.id)
		expect(await reasonsOf(h)).toEqual(['unknown_ref'])
	})

	it('does not mark conflicts the database knows were resolved, or that a later backup has seen, although their refs stay (D208, D176)', async () => {
		for (const how of ['the database knows', 'the adopted backup is newer', 'the local backup is newer'] as const) {
			const h = await harness()
			const opened = await h.service.open(h.projectId, { title: how }, h.admin)
			await backedUp(h, opened.id)
			const restore = await snapshot(opened.id)
			await writeMarker(h, opened.id, 'zh-TW')
			await backedUp(h, opened.id)
			moveTarget(h, 'de-DE')
			await h.fetcher.fetchNow(h.projectId)
			await backedUp(h, opened.id)
			await h.service.acceptTarget(h.projectId, opened.id, { path: 'workspace.json' }, h.admin)
			// head 沒有變，等記進資料庫的備份裡已經沒有衝突。
			await eventually(async () => {
				const record = await store.get(h.projectId, opened.id)
				return record?.backupPendingCommit === null && parseBackupMessage(git(h.clone, 'show', '-s', '--format=%B', record.backupCommit!))?.conflicts.length === 0
			}, 'the backup without the conflict')
			let running = h
			if (how !== 'the database knows') {
				await h.close()
				await restore()
				if (how === 'the local backup is newer') git(h.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
				running = await reopen(h)
			}
			expect(git(h.clone, 'for-each-ref', '--format=%(refname)', `refs/specdesk/conflicts/${opened.id}/`), how).toContain('/1/ours')
			await loseRef(running, opened.id)
			expect(await running.service.get(running.projectId, opened.id, running.admin), how).toMatchObject({ available: true, changedPaths: [], conflicts: [], contentLostAt: null })
			// 只有資料庫不認得的衝突搬開，知道的留在原來的 ref。
			expect(git(h.clone, 'for-each-ref', '--format=%(refname)', `refs/specdesk/conflicts/${opened.id}/`).includes('/1/ours'), how).toBe(how === 'the database knows')
		}
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 3)

	it('does not mark a local backup that is older than the adopted one, although the database knows neither (D208, D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '本機比較舊' }, h.admin)
		await backedUp(h, opened.id)
		const restore = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'zh-TW')
		const older = await backedUp(h, opened.id)
		await writeMarker(h, opened.id, 'ja-JP')
		await backedUp(h, opened.id)
		await h.close()
		await restore()
		git(h.clone, 'update-ref', `refs/specdesk/backups/${opened.id}`, older)
		const h2 = await reopen(h)
		await loseRef(h2, opened.id)
		const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
		expect(after).toMatchObject({ changedPaths: ['workspace.json'], contentLostAt: null })
		expect(manifestAt(h.clone, after.headCommit)).toMatchObject(settingsMarked('ja-JP'))
	})

	it('marks again what an earlier rebuild already lost, although the adopted backup was made after it (D208, D176)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '重建時就少了' }, h.admin)
		await backedUp(h, opened.id)
		const restore = await snapshot(opened.id)
		await writeNote(h, opened.id, '寫過的')
		await writeMarker(h, opened.id, 'zh-TW')
		moveTarget(h, 'de-DE')
		await h.fetcher.fetchNow(h.projectId)
		await backedUp(h, opened.id)
		git(h.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		// 衝突的我方版本沒有重建回來，標了；之後的備份接在這次重建後面，裡面已經沒有衝突。
		await loseRef(h, opened.id)
		expect(await reasonsOf(h)).toEqual(['conflicts'])
		await backedUp(h, opened.id)
		await h.close()
		await restore()
		const h2 = await reopen(h)
		await loseRef(h2, opened.id)
		expect(await h2.service.get(h2.projectId, opened.id, h2.admin)).toMatchObject({ changedPaths: [TEST_NOTE_PATH], conflicts: [], contentLostAt: expect.any(String), contentResetAt: null })
		expect(await reasonsOf(h2)).toEqual(['unknown_ref'])
	})

	it('does not mark refs set aside earlier that only hold what the database knows, although it forgot that they were set aside (D208)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '搬開過' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		moveTarget(h, 'de-DE')
		await h.fetcher.fetchNow(h.projectId)
		await h.service.acceptTarget(h.projectId, opened.id, { path: 'workspace.json' }, h.admin)
		await writeNote(h, opened.id, '寫過的')
		const restore = await snapshot(opened.id)
		// 本機的 ref 比資料庫舊：連同解決過的衝突整個搬開，再重建。
		await h.registry.unload(h.projectId)
		git(h.clone, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, `refs/specdesk/change-sets/${opened.id}^`)
		await quietly(async () => {
			await h.service.read(h.projectId, opened.id, h.admin, async () => {}).catch(() => {})
			await h.fetcher.fetchNow(h.projectId)
		})
		expect(git(h.clone, 'for-each-ref', '--format=%(refname)', `refs/specdesk/stale/${opened.id}/`)).toMatch(/\/conflicts\/1\/ours\n/u)
		await h.registry.unload(h.projectId)
		await restore()
		await loseRef(h, opened.id)
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ available: true, conflicts: [], contentLostAt: null })
	})

	it('cannot tell when the target was rewritten after the base, so it marks what it took from a kept worktree (D208)', async () => {
		const h = await harness()
		await withoutBackups(h)
		// 改寫的是沒有碰 Workspace 的 commit：從目標分支的歷史看不出 worktree 同步過沒有。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'README.md'), 'moved on\n'))
		await h.fetcher.fetchNow(h.projectId)
		const opened = await h.service.open(h.projectId, { title: '目標改寫過' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		// base 還在另一條分支上，重新 clone 之後找得到。
		git(h.remote.path, 'branch', 'before', 'main')
		rewriteTarget(h)
		await lose(h, 'clone')
		expect(await lostAt(h, opened.id)).not.toBeNull()
		expect(await reasonsOf(h)).toEqual(['unknown_conflict'])
	})

	it('marks again when the database forgot the mark too and only a kept ref still holds the write, but not on every rebuild (D208)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '標過又忘了' }, h.admin)
		await backedUp(h, opened.id)
		const restore = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.close()
		await restore()
		git(h.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		const h2 = await reopen(h)
		await withoutBackups(h2)
		await loseRef(h2, opened.id)
		expect(await reasonsOf(h2)).toEqual(['unknown_ref'])
		await h2.registry.unload(h2.projectId)
		await restore()
		expect(await reasonsOf(h2)).toEqual([])
		await loseRef(h2, opened.id)
		await loseRef(h2, opened.id)
		expect(await reasonsOf(h2)).toEqual(['unknown_ref'])
		expect(await lostAt(h2, opened.id)).not.toBeNull()
	})

	it('still marks a forgotten write that a sync had turned into a conflict, although the kept worktree only holds the target version (D208, D176)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '藏在衝突裡' }, h.admin)
		const restore = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'zh-TW')
		moveTarget(h, 'de-DE')
		await h.fetcher.fetchNow(h.projectId)
		expect((await h.service.get(h.projectId, opened.id, h.admin)).conflicts).toHaveLength(1)
		await restore()
		// 我方版本只在 clone 裡，worktree 看起來和沒有人寫過、只是同步過一樣。
		await lose(h, 'clone')
		const lost = await h.service.get(h.projectId, opened.id, h.admin)
		expect(lost).toMatchObject({ changedPaths: [], conflicts: [], contentLostAt: expect.any(String) })
		expect(JSON.parse(await readFile(join(h.layout.root, lost.salvagedPath!, '.specdesk', 'workspace.json'), 'utf8'))).toMatchObject(settingsMarked('de-DE'))
	})

	it('still marks a forgotten write that put a resource back to the target version, although the target has that content (D208)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '改回去' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const restore = await snapshot(opened.id)
		await withoutBackups(h)
		await writeMarker(h, opened.id, 'en-US')
		await restore()
		await lose(h, 'clone')
		// 重建之後又是他已經不要的內容，不會變成衝突，沒有標就看不出來。
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ changedPaths: ['workspace.json'], conflicts: [], contentLostAt: expect.any(String), contentResetAt: null })
	})

	it('marks the content lost when only the local backup chain still holds a write the restored database forgot, and keeps the chain (D208)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '只剩本機的備份' }, h.admin)
		await backedUp(h, opened.id)
		const restore = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'zh-TW')
		const chain = await backedUp(h, opened.id)
		await h.close()
		await restore()
		git(h.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		const h2 = await reopen(h)
		await loseRef(h2, opened.id)
		expect(await h2.service.get(h2.projectId, opened.id, h2.admin)).toMatchObject({ available: true, changedPaths: [], contentLostAt: expect.any(String), contentResetAt: expect.any(String) })
		const [event] = await auditOf(h.projectId, 'change_set.content_lost')
		expect(event?.details).toMatchObject({ lostReason: 'unknown_ref', source: 'none' })
		// 內容留在搬開的 ref 裡，沒有動。
		const kept = (event!.details!.keptRefs as string[]).find(ref => ref.endsWith('/backup'))!
		expect(git(h.clone, 'rev-parse', kept).trim()).toBe(chain)
		expect(manifestAt(h.clone, kept)).toMatchObject(settingsMarked('zh-TW'))
	})

	it('marks a write only the local chain holds also when an older backup is adopted, and one that put the content back (D208)', async () => {
		for (const [title, forgotten] of [['比較新的', 'ja-JP'], ['改回去的', 'en-US']] as const) {
			const h = await harness()
			const opened = await h.service.open(h.projectId, { title }, h.admin)
			await writeMarker(h, opened.id, 'zh-TW')
			const known = await backedUp(h, opened.id)
			const restore = await snapshot(opened.id)
			await writeMarker(h, opened.id, forgotten)
			await backedUp(h, opened.id)
			await h.close()
			await restore()
			git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, known)
			const h2 = await reopen(h)
			await loseRef(h2, opened.id)
			expect(await h2.service.get(h2.projectId, opened.id, h2.admin), title).toMatchObject({ changedPaths: ['workspace.json'], contentLostAt: expect.any(String), contentResetAt: null })
			expect((await auditOf(h.projectId, 'change_set.content_lost'))[0]?.details, title).toMatchObject({ lostReason: 'unknown_ref', source: 'backup' })
		}
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)

	it('marks a forgotten write that the local chain only holds as our side of a conflict (D208, D176)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '只在備份的衝突裡' }, h.admin)
		await backedUp(h, opened.id)
		const restore = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'zh-TW')
		moveTarget(h, 'de-DE')
		await h.fetcher.fetchNow(h.projectId)
		// 備份的內容在衝突的資源上是目標分支的版本，和沒有人寫過一樣。
		await backedUp(h, opened.id)
		await h.close()
		await restore()
		git(h.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		const h2 = await reopen(h)
		await loseRef(h2, opened.id)
		expect(await lostAt(h2, opened.id)).not.toBeNull()
		expect((await auditOf(h.projectId, 'change_set.content_lost'))[0]?.details).toMatchObject({ lostReason: 'unknown_ref' })
	})

	it('does not mark a local backup the database forgot when it holds no more than the target or a conflict with the same write (D208, D548)', async () => {
		for (const written of ['nothing', 'what the target changes', 'something else'] as const) {
			const move = written === 'something else' ? moveNote : moveTarget
			const h = await harness()
			const opened = await h.service.open(h.projectId, { title: '備份沒有多的' }, h.admin)
			if (written !== 'nothing') await writeMarker(h, opened.id, 'zh-TW')
			await backedUp(h, opened.id)
			const restore = await snapshot(opened.id)
			move(h, 'de-DE')
			await h.fetcher.fetchNow(h.projectId)
			const chain = await backedUp(h, opened.id)
			await h.close()
			await restore()
			git(h.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
			// 目標分支之後又前進：備份裡是比較舊的目標分支的版本。
			move(h, 'fr-FR')
			const h2 = await reopen(h)
			await loseRef(h2, opened.id)
			expect((await store.get(h.projectId, opened.id))?.backupCommit).not.toBe(chain)
			const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
			expect(after.contentLostAt, written).toBeNull()
			expect(after.conflicts.map(item => item.path)).toEqual(written === 'what the target changes' ? ['workspace.json'] : [])
		}
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 3)

	it('compares the local chain only when the database does not know it, and marks one it cannot read (D208)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '備份比較舊' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await withoutBackups(h)
		await writeMarker(h, opened.id, 'ja-JP')
		git(h.remote.path, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		// 備份鏈是資料庫記的那一個，只是比之後的寫入舊：資料庫記的 head 還在，沒有東西丟失。
		await loseRef(h, opened.id)
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ changedPaths: ['workspace.json'], contentLostAt: null })
		const unreadable = git(h.clone, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit-tree', `refs/specdesk/change-sets/${opened.id}^{tree}`, '-m', 'no trailers').trim()
		git(h.clone, 'update-ref', `refs/specdesk/backups/${opened.id}`, unreadable)
		await loseRef(h, opened.id)
		expect(await lostAt(h, opened.id)).not.toBeNull()
	})

	it('marks the content lost when its own backup reads as malformed, even when the database knows of no write (D208, D548)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: '備份壞掉' }, h.admin)
		await backedUp(h, opened.id)
		await withoutBackups(h)
		const malformed = git(h.remote.path, 'commit-tree', `${git(h.remote.path, 'rev-parse', 'main').trim()}^{tree}`, '-m', 'no trailers').trim()
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, malformed)
		await database.db.updateTable('change_sets').set({ backup_commit: malformed }).where('id', '=', opened.id).execute()
		rewriteTarget(h)
		await lose(h, 'everything')
		expect(await lostAt(h, opened.id)).not.toBeNull()
		expect((await auditOf(h.projectId, 'change_set.content_lost'))[0]?.details).toMatchObject({ lostReason: 'malformed_backup' })
	})

	it('does not say the content is back at the target version when the write the database knows is still there (D208)', async () => {
		const h = await harness()
		await withoutBackups(h)
		const opened = await h.service.open(h.projectId, { title: '還有前一次寫入' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const restore = await snapshot(opened.id)
		await writeMarker(h, opened.id, 'ja-JP')
		await h.registry.unload(h.projectId)
		await restore()
		git(h.clone, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		expect(await h.service.get(h.projectId, opened.id, h.admin)).toMatchObject({ changedPaths: ['workspace.json'], contentLostAt: expect.any(String), contentResetAt: null })
		expect((await auditOf(h.projectId, 'change_set.content_lost'))[0]?.details).toMatchObject({ lostReason: 'unknown_writer', source: 'salvage' })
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
