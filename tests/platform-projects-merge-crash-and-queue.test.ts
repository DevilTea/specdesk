import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { chmod, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { MergeError } from '../src/platform/change-sets/merge'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import { ProjectService } from '../src/platform/projects/service'
import { SecretKeyring } from '../src/platform/secret-key'
import { projectDataLayout } from '../src/server/projects/layout'
import { TEST_DATABASE_KINDS } from './support/database'
import type { BareRepository } from './support/g0'
import { git } from './support/git'
import { deferred } from './support/storage-project'
import { CLI, GIT_HEAVY_MS, setModules, renameNote, pushToRemote, remoteHead, mergesOf, installHook, useMergeSuite } from './support/merge-suite'

// 崩潰在 push 前後都不會 merge 兩次、同一個目標分支的排隊、變更集的鎖、封存、初始化變更集，以及只在檢查之後沒有
// 變動時才記下 merge。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('change set merges on %s', (kind) => {
	const { state, account, refusal, quietly, auditOf, harness, approvedChangeSet } = useMergeSuite(kind)
	let projects: ProjectService
	let store: ChangeSetStore
	beforeAll(() => {
		({ projects, store } = state())
	})

	it('a crash after recording the merge but before the push never merges: the change set refuses changes while the target is still the base, and merging again pushes the same commit once (acceptance; 23 §5 item 5, D182, D183)', async () => {
		const crash = { before: true }
		const h = await harness({ merge: { afterRecordPending: async () => {
			if (crash.before) throw new Error('simulated crash before the push')
		} } })
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).toMatchObject({ target: 'main', sequence: 1 })
		expect(remoteHead(h.remote)).toBe(before)
		// 結果還沒確定：寫入、改標題、撤回核准一律拒絕（放棄可以，D219，另一個測試）。
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await refusal(h.service.rename(h.projectId, changeSet.id, '新標題', h.admin))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await refusal(h.approvals.withdraw(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'change_set.merge_pending' })
		// fetch 之後目標分支還是那次 push 的 parent：push 帶租約，伺服器可能稍後才更新，結果不明，紀錄留著（23 §5 第 5 點〔推得〕）。
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending!.commit })
		// 再按一次 merge：推同一個 commit（同一個租約），只有一個 squash commit。
		crash.before = false
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged).toMatchObject({ commit: pending!.commit, changeSet: { state: 'merged' } })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending!.commit])
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merged')).toMatchObject({ details: { repushed: true } })
	}, GIT_HEAVY_MS)

	it('a target deleted while the recorded merge is pushed again counts as definitely not landed: the record is cleared (23 §5 item 5)', async () => {
		const crash = { before: true }
		const state: { remote?: BareRepository; armed: boolean } = { armed: false }
		const h = await harness({ merge: {
			afterRecordPending: async () => { if (crash.before) throw new Error('simulated crash before the push') },
			beforePush: async () => { if (state.armed && state.remote) git(state.remote.path, 'update-ref', '-d', 'refs/heads/main') },
		} })
		state.remote = h.remote
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		crash.before = false
		state.armed = true
		// 重推時目標分支被刪除：租約只在目標分支還是 base 時更新，前一次 push 也不可能再落地。
		const refused = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(refused).toMatchObject({ code: 'change_set.target_missing' })
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
	}, GIT_HEAVY_MS)

	it('a crash after the push but before the database never merges twice: merging again settles it from the remote without pushing (acceptance; 23 §5 item 5, D183)', async () => {
		const crash = { after: true }
		const h = await harness({ merge: { afterPush: async () => {
			if (crash.after) throw new Error('simulated crash after the push')
		} } })
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pushed = remoteHead(h.remote)
		expect((await store.get(h.projectId, changeSet.id))!.mergePending?.commit).toBe(pushed)
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		// 再按一次 merge：fetch 之後發現目標分支已經有它，標成已 merge，不再 push。
		crash.after = false
		const hook = await installHook(h.remote)
		const again = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(again).toMatchObject({ commit: pushed, recovered: true, changeSet: { state: 'merged', mergedCommit: pushed } })
		expect(hook.attempts()).toBe(0)
		expect(remoteHead(h.remote)).toBe(pushed)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pushed])
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ actor: { kind: 'system' }, details: { commit: pushed, recovered: true } }])
		expect(git(h.clone, 'rev-parse', 'HEAD').trim()).toBe(pushed)
	}, GIT_HEAVY_MS)

	it('a crash after the push is settled by the next fetch, and on startup (23 §5 item 5: on startup and after each fetch)', async () => {
		const crash = { after: true }
		const h = await harness({ merge: { afterPush: async () => {
			if (crash.after) throw new Error('simulated crash after the push')
		} } })
		// 每次 fetch 之後（例如定期的 fetch）。
		const first = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, first.id, h.admin)).rejects.toThrow('simulated crash')
		const firstCommit = remoteHead(h.remote)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, first.id)).toMatchObject({ state: 'merged', mergedCommit: firstCommit, mergePending: null })
		expect(existsSync(join(projectDataLayout(h.home, h.projectId).worktrees, first.id))).toBe(false)
		// 服務重新啟動（新的 merge 服務）：還沒有定期 fetch 之前就照遠端確定。本機的遠端追蹤分支被拉回 push 之前的位置（例如資料目錄
		// 來自比較舊的備份），啟動時的 fetch 才看得到。
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'After restart') })
		await expect(h.merges.merge(h.projectId, second.id, h.admin)).rejects.toThrow('simulated crash')
		const secondCommit = remoteHead(h.remote)
		git(h.clone, 'update-ref', 'refs/remotes/origin/main', firstCommit)
		crash.after = false
		const restarted = h.makeMerges()
		h.holder.merges = restarted
		expect(await store.projectsWithPendingMerges()).toContain(h.projectId)
		await quietly(() => restarted.recoverOnStartup())
		expect(await store.get(h.projectId, second.id)).toMatchObject({ state: 'merged', mergedCommit: secondCommit })
		expect(mergesOf(h.remote, second.id)).toEqual([secondCommit])
		expect(await store.projectsWithPendingMerges()).not.toContain(h.projectId)
	}, GIT_HEAVY_MS)

	it('keeps an unconfirmed push while the remote cannot be read or still shows the base; merging again pushes the same commit (23 §5 item 5)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// push 被拒絕之後連遠端都讀不到（hook 把 repo 搬走）：不知道結果，紀錄留著。
		const moved = `${h.remote.path}.gone`
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, `#!/bin/sh\nmv "${h.remote.path}" "${moved}"\nexit 1\n`)
		await chmod(hook, 0o755)
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(['merge.result_unknown', 'project.credentials_invalid']).toContain(error.code)
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).not.toBeNull()
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_unconfirmed')).toMatchObject({ details: { commit: pending!.commit } })
		// repo 回來、認證恢復、fetch：目標分支還是 base，結果仍然不明，寫入照樣拒絕。
		await rename(moved, h.remote.path)
		await rm(hook, { force: true })
		if ((await projects.projectState(h.projectId))?.credentialsFailed) await quietly(() => h.setup.verify(h.projectId, CLI))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending!.commit })
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
		expect(merged.commit).toBe(pending!.commit)
	}, GIT_HEAVY_MS)

	it('does not mark an open change set merged because of a forged trailer on the target branch; it flags the claim and blocks the merge (23 §5 item 5, D216)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// 有 push 權限的人推了一個自稱是這個變更集 merge 的 commit（trailer 抄得一模一樣），內容卻不是變更集的。
		const forged = pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'forged.txt'), 'forged\n'), { message: `啟用 UI 模組\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: ${changeSet.id}\nSpecdesk-Target: main\n` })
		// 備份格式的 trailer（Kind 是 change-set-backup）不算自稱的 merge。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'backup.txt'), 'b\n'), { message: `x\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set-backup\nSpecdesk-Change-Set: ${changeSet.id}\nSpecdesk-Target: main\n` })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergeClaimCommit: forged })
		const claims = (await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merge_claim_unverified')
		expect(claims).toMatchObject([{ actor: { kind: 'system' }, details: { commit: forged, target: 'main' } }])
		// 變更集的內容還在，但在人處理之前不能 merge（D216）：記成退回，沒有 push。
		const before = remoteHead(h.remote)
		const blocked = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)) as MergeError
		expect(blocked).toMatchObject({ code: 'merge.restrictions' })
		expect(blocked.diagnostics.map(item => item.code)).toContain('merge.claimed')
		expect(remoteHead(h.remote)).toBe(before)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([forged])
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null, mergeClaimCommit: forged })
	}, GIT_HEAVY_MS)

	it('queues merges to the same target: the second waits and lands on top of the first; a second change to the same resource is a conflict (22 §3, 23 §6)', async () => {
		const order: string[] = []
		const gate = deferred()
		const firstWaiting = deferred()
		const secondQueued = deferred()
		const ids: { first?: string; second?: string } = {}
		// 第一個的 push 落地之前，不能有其他 merge 的 fetch（第二個排在佇列裡，連 fetch 都還沒開始）。
		const state = { blocking: false, firstLanded: false, fetchesWhileFirstPending: 0 }
		const h = await harness({
			merge: {
				beforePush: async (id, attempt) => {
					order.push(`${id === ids.first ? 'first' : 'second'}:${attempt}`)
					if (id === ids.first) {
						state.blocking = true
						firstWaiting.resolve()
						await gate.promise
					}
				},
				afterPush: async (id) => { if (id === ids.first) state.firstLanded = true },
			},
			onLockRequest: (id) => { if (id === ids.second) secondQueued.resolve() },
			onFetchNow: () => { if (state.blocking && !state.firstLanded) state.fetchesWhileFirstPending += 1 },
		})
		const first = await approvedChangeSet(h)
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Second') })
		ids.first = first.id
		ids.second = second.id
		const firstMerge = h.merges.merge(h.projectId, first.id, h.admin)
		await firstWaiting.promise
		const secondMerge = h.merges.merge(h.projectId, second.id, h.admin)
		await secondQueued.promise
		gate.resolve()
		const [a, b] = await Promise.all([firstMerge, secondMerge])
		expect(state.fetchesWhileFirstPending).toBe(0)
		// 第二個排在第一個 push 之後，所以一次就成功（沒有 non-fast-forward），parent 是第一個的 commit。
		expect(order).toEqual(['first:1', 'second:1'])
		expect(git(h.remote.path, 'rev-parse', `${b.commit}^`).trim()).toBe(a.commit)
		expect(remoteHead(h.remote)).toBe(b.commit)
		// 兩個變更集改到同一個資源：先 merge 的成功，後一個在同步時列出衝突（23 §6）。
		const third = await approvedChangeSet(h, { write: engine => setModules(engine, ['ui', 'api']) })
		const fourth = await approvedChangeSet(h, { write: engine => setModules(engine, ['ui', 'test']) })
		await h.merges.merge(h.projectId, third.id, h.admin)
		const conflict = await refusal(h.merges.merge(h.projectId, fourth.id, h.admin)) as MergeError
		expect(conflict.diagnostics.map(item => item.code)).toContain('merge.conflicts')
		expect(await store.get(h.projectId, fourth.id)).toMatchObject({ state: 'open', mergePending: null })
	}, GIT_HEAVY_MS)

	it('holds the change set lock from the checks to the push: writes, abandon, retarget and approvals wait and then see a merged change set (D182)', async () => {
		const waiting = deferred()
		const release = deferred()
		const h = await harness({ merge: { beforePush: async () => {
			waiting.resolve()
			await release.promise
		} } })
		const changeSet = await approvedChangeSet(h)
		const merging = h.merges.merge(h.projectId, changeSet.id, h.admin)
		await waiting.promise
		const write = refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))
		const abandon = refusal(h.service.abandon(h.projectId, changeSet.id, h.admin))
		const retarget = refusal(h.service.retarget(h.projectId, changeSet.id, { targetBranch: 'main' }, h.admin))
		const approve = refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin))
		release.resolve()
		const merged = await merging
		expect(merged.changeSet.state).toBe('merged')
		for (const result of await Promise.all([write, abandon, retarget, approve])) expect(result).toMatchObject({ code: 'change_set.closed' })
		expect(JSON.parse(git(h.remote.path, 'show', `${merged.commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui'] })
	}, GIT_HEAVY_MS)

	it('archiving stops new merges, waits for the merges in flight and queued, then leaves the project read-only (D185, 29 §8)', async () => {
		const waiting = deferred()
		const release = deferred()
		const stopped = deferred()
		const queued = deferred()
		const ids: { first?: string; queued?: string } = {}
		const h = await harness({
			merge: { beforePush: async (id) => {
				if (id !== ids.first) return
				waiting.resolve()
				await release.promise
			} },
			hooks: { stopMerges: () => stopped.resolve() },
			onLockRequest: (id) => { if (id === ids.queued) queued.resolve() },
		})
		const first = await approvedChangeSet(h)
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Queued') })
		const third = await approvedChangeSet(h, { write: engine => setModules(engine, ['ui', 'api']), title: '太晚的' })
		ids.first = first.id
		ids.queued = second.id
		const merging = h.merges.merge(h.projectId, first.id, h.admin)
		await waiting.promise
		// 第二個在封存之前就開始，排在第一個後面（同一個目標分支）。
		const queuedMerge = h.merges.merge(h.projectId, second.id, h.admin)
		await queued.promise
		const archiving = quietly(() => h.lifecycle.archive(h.projectId, h.admin))
		await stopped.promise
		// 封存開始之後不再接受新的 merge。
		expect(await refusal(h.merges.merge(h.projectId, third.id, h.admin))).toMatchObject({ code: 'merge.stopped' })
		release.resolve()
		// 進行中和排隊中的 merge 都在封存之前完成。
		expect((await merging).changeSet.state).toBe('merged')
		expect((await queuedMerge).changeSet.state).toBe('merged')
		expect((await archiving).project.archived).toBe(true)
		expect(await refusal(h.merges.merge(h.projectId, third.id, h.admin))).toMatchObject({ code: 'project.archived' })
		expect(mergesOf(h.remote, third.id)).toEqual([])
	}, GIT_HEAVY_MS)

	it('merges the initialization change set of an uninitialized project, which then becomes ready (29 §8, D181, P0-15)', async () => {
		const h = await harness({ prepare: async workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
		expect((await projects.projectState(h.projectId))?.phase).toBe('uninitialized')
		const opened = await h.service.open(h.projectId, { title: '建立 Workspace' }, h.admin)
		const initialized = await h.settings.configure(h.projectId, opened.id, { op: 'initialize' }, h.admin)
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: initialized.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		const merged = await quietly(() => h.merges.merge(h.projectId, opened.id, h.admin))
		expect(merged.changeSet.state).toBe('merged')
		expect((await projects.projectState(h.projectId))?.phase).toBe('ready')
		expect(existsSync(join(h.workspaceRoot, 'workspace.json'))).toBe(true)
		expect(git(h.remote.path, 'show', '-s', '--format=%B', merged.commit)).toContain('Specdesk-Kind: change-set\n')
	}, GIT_HEAVY_MS)

	it('does not sync a change set whose merge result is unknown, even when the merge recovery step did not run (23 §5 item 5)', async () => {
		const crash = { after: true }
		const h = await harness({ merge: { afterPush: async () => {
			if (crash.after) throw new Error('simulated crash after the push')
		} } })
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const before = (await store.get(h.projectId, changeSet.id))!
		// 遠端追蹤分支前進了（squash commit 已經在 main 上），但 merge 的復原這一步沒有執行：同步不能把它當成衝突。
		git(h.clone, 'fetch', '-q', h.remote.path, '+refs/heads/*:refs/remotes/origin/*')
		await quietly(() => h.service.afterFetch(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', baseCommit: before.baseCommit, headCommit: before.headCommit, writeSequence: before.writeSequence, mergePending: { commit: before.mergePending!.commit } })
		expect(await store.conflicts(changeSet.id)).toEqual([])
		crash.after = false
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: before.mergePending!.commit })
	}, GIT_HEAVY_MS)

	it('records a merge only when nothing changed since the checks; a recorded commit that reached the target counts as landed even when its signature does not verify (23 §5 item 5, D183)', async () => {
		const crash = { after: true }
		const h = await harness({ merge: { afterPush: async () => {
			if (crash.after) throw new Error('simulated crash after the push')
		} } })
		const changeSet = await approvedChangeSet(h)
		const record = (await store.get(h.projectId, changeSet.id))!
		const expected = { writeSequence: record.writeSequence, targetGeneration: record.targetGeneration, headCommit: record.headCommit, baseCommit: record.baseCommit }
		// 記下之前的檢查和交易裡的比對：寫入序號、head、目標分支不符時不記（沒有 push）。
		expect(await refusal(store.setMergePending(h.projectId, changeSet.id, { commit: record.headCommit, target: 'main', expected: { ...expected, writeSequence: 0 } }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await refusal(store.setMergePending(h.projectId, changeSet.id, { commit: record.headCommit, target: 'main', expected: { ...expected, headCommit: record.baseCommit } }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await refusal(store.setMergePending(h.projectId, changeSet.id, { commit: record.headCommit, target: 'release', expected }))).toMatchObject({ code: 'change_set.merge_pending' })
		// push 落地後崩潰；服務換了金鑰重新啟動（簽章驗不過）：記下的 commit 已經在目標分支上，照樣算落地。
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const landed = remoteHead(h.remote)
		crash.after = false
		const other = SecretKeyring.fromKeys(randomBytes(32))
		h.holder.merges = h.makeMerges({ mergeSigner: () => other.changeSetMerges })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: landed, mergePending: null })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([landed])
	}, GIT_HEAVY_MS)

	it('pushes only over the commit it built on: a target rewound meanwhile is not fast-forwarded over (D183)', async () => {
		const rewind: { to?: string } = {}
		const h = await harness({ merge: { beforePush: async (_id, attempt) => {
			// 第一次 push 之前，有人把 main 強制推回比較舊的 commit（拿掉一個 commit）。
			if (attempt === 1 && rewind.to) git(remoteRef().path, 'update-ref', 'refs/heads/main', rewind.to)
		} } })
		const remoteRef = () => h.remote
		const old = remoteHead(h.remote)
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'dropped.txt'), 'dropped\n'), { message: 'to be dropped' })
		const changeSet = await approvedChangeSet(h)
		rewind.to = old
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		// 租約擋下第一次 push，重新 fetch 之後疊在被推回的 main 上，不會把拿掉的 commit 帶回來。
		expect(git(h.remote.path, 'rev-parse', `${merged.commit}^`).trim()).toBe(old)
		expect(git(h.remote.path, 'ls-tree', '--name-only', merged.commit).split('\n')).not.toContain('dropped.txt')
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merged')).toMatchObject({ details: { attempt: 2 } })
	}, GIT_HEAVY_MS)

	it('checks the merger\'s permission again when a queued merge starts (22 §1.2)', async () => {
		const gate = deferred()
		const firstWaiting = deferred()
		const secondStarted = deferred()
		const ids: { first?: string; second?: string } = {}
		const h = await harness({
			merge: { beforePush: async (id) => {
				if (id === ids.first) {
					firstWaiting.resolve()
					await gate.promise
				}
			} },
			onLockRequest: (id) => { if (id === ids.second) secondStarted.resolve() },
		})
		const releaseRole = (await projects.listRoles(h.projectId, CLI)).find(role => role.template === 'release')!.id
		const releaser = await account()
		await projects.addMember(h.projectId, { accountId: releaser.accountId, roleIds: [releaseRole] }, CLI)
		const first = await approvedChangeSet(h)
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Queued') })
		ids.first = first.id
		ids.second = second.id
		const firstMerge = h.merges.merge(h.projectId, first.id, h.admin)
		await firstWaiting.promise
		const secondMerge = refusal(h.merges.merge(h.projectId, second.id, releaser))
		// 第二個通過了一開始的檢查、排進佇列之後，才拿掉 merge 的權限。
		await secondStarted.promise
		await projects.setMemberRoles(h.projectId, releaser.accountId, [], CLI)
		gate.resolve()
		expect((await firstMerge).changeSet.state).toBe('merged')
		expect(await secondMerge).toMatchObject({ code: 'auth.scope_denied' })
		expect(mergesOf(h.remote, second.id)).toEqual([])
	}, GIT_HEAVY_MS)
})
