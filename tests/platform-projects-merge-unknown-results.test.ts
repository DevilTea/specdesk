import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { chmod, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { listAudit } from '../src/platform/accounts/audit'
import { ApprovalStore } from '../src/platform/change-sets/approvals'
import { MERGE_ERROR_HTTP_STATUS, MergeError } from '../src/platform/change-sets/merge'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ProjectService } from '../src/platform/projects/service'
import { SecretKeyring } from '../src/platform/secret-key'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { createProjectLifecycle } from '../src/server/projects/lifecycle'
import { TEST_DATABASE_KINDS } from './support/database'
import { git } from './support/git'
import { stopGitWhen } from './support/stopped-git'
import { deferred } from './support/storage-project'
import { CLI, GIT_HEAVY_MS, setModules, renameNote, pushToRemote, remoteHead, mergesOf, installHook, type Harness, useMergeSuite } from './support/merge-suite'

// 認得自己簽章的 merge、結果不明的 merge 怎麼確認、fetch 失敗、最後有效的設定，以及封存和重新啟動時的 merge。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('change set merges on %s', (kind) => {
	const { state, refusal, quietly, auditOf, harness, approvedChangeSet } = useMergeSuite(kind)
	let database: PlatformDatabase
	let projects: ProjectService
	let store: ChangeSetStore
	let approvalStore: ApprovalStore
	let previousKey: Buffer
	beforeAll(() => {
		({ database, projects, store, approvalStore, previousKey } = state())
	})

	it('recognizes its own signed merge on the target even when the database is older than the remote, and never pushes it again (D216, 23 §6)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		const restore = async () => {
			// 資料庫從比較舊的備份還原、服務重新啟動：變更集回到開啟、沒有任何 merge 的紀錄（目標分支上已經有它簽章驗得過的 merge）。
			await database.db.updateTable('change_sets').set({ state: 'open', closed_at: null, closed_by: null, merged_commit: null }).where('id', '=', changeSet.id).execute()
			h.holder.merges = h.makeMerges()
		}
		await restore()
		const hook = await installHook(h.remote)
		// 有人按 merge：fetch 之後認出目標分支上的 merge，不再 push。
		const again = await quietly(() => h.holder.merges!.merge(h.projectId, changeSet.id, h.admin))
		expect(again).toMatchObject({ commit: merged.commit, recovered: true, changeSet: { state: 'merged', mergedCommit: merged.commit } })
		expect(hook.attempts()).toBe(0)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
		// 每次 fetch 之後也一樣認得出來。
		await restore()
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: merged.commit })
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merged').map(event => (event.details as { recovered: boolean }).recovered)).toEqual([false, true, true])
		// 另一把金鑰簽的（不是這個平台的服務）不算：只是自稱已 merge。
		const other = SecretKeyring.fromKeys(randomBytes(32))
		await database.db.updateTable('change_sets').set({ state: 'open', closed_at: null, closed_by: null, merged_commit: null }).where('id', '=', changeSet.id).execute()
		h.holder.merges = h.makeMerges({ mergeSigner: () => other.changeSetMerges })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergeClaimCommit: merged.commit })
	}, GIT_HEAVY_MS)

	it('accepts the signed merge with a previous secret key after rotation (D216, D210)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		await database.db.updateTable('change_sets').set({ state: 'open', closed_at: null, closed_by: null, merged_commit: null }).where('id', '=', changeSet.id).execute()
		// 金鑰輪替：新的金鑰，舊的放進 SPECDESK_SECRET_KEY_PREVIOUS。
		const rotated = SecretKeyring.fromKeys(randomBytes(32), [previousKey])
		h.holder.merges = h.makeMerges({ mergeSigner: () => rotated.changeSetMerges })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: merged.commit })
	}, GIT_HEAVY_MS)

	it('does not let any fetch clear an unknown merge while the target is still the base, not even one that read the remote before the push (23 §5 item 5)', async () => {
		// 這次 push 沒有落地（push 前崩潰），一次在那之前就開始的 fetch、之後的 fetch 都判定不了：目標分支還是 base。
		const probe = { armed: false, crash: true }
		const fetchRead = deferred()
		const release = deferred()
		let periodic: Promise<unknown> | undefined
		const holder: { h?: Harness } = {}
		const h = await harness({
			merge: { afterRecordPending: async () => {
				if (!probe.crash) return
				probe.armed = true
				periodic = holder.h!.fetcher.fetchNow(holder.h!.projectId)
				await fetchRead.promise
				throw new Error('simulated crash before the push')
			} },
			onFetchedGate: async () => {
				if (!probe.armed) return
				probe.armed = false
				fetchRead.resolve()
				await release.promise
			},
		})
		holder.h = h
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).not.toBeNull()
		release.resolve()
		await quietly(async () => { await periodic })
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending!.commit })
		probe.crash = false
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending!.commit })
		// 目標分支移到不含那個 commit 的地方（有人推了別的）：租約只在目標分支還是 base 時更新，確定不會落地，清掉。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_pending_cleared')).toMatchObject({ actor: { kind: 'system' }, details: { reason: 'not_on_target', commit: pending!.commit } })
	}, GIT_HEAVY_MS)

	it('settles a landed merge whose database write failed from its own push, even when a periodic fetch read the remote before the push; never clears it (23 §5 item 5, D216)', async () => {
		const probe = { armed: false, failAfterPush: true }
		const fetchRead = deferred()
		const release = deferred()
		let periodic: Promise<unknown> | undefined
		const holder: { h?: Harness } = {}
		const h = await harness({
			merge: {
				beforePush: async (_id, attempt) => {
					if (attempt !== 1 || periodic) return
					probe.armed = true
					periodic = holder.h!.fetcher.fetchNow(holder.h!.projectId)
					await fetchRead.promise
				},
				afterPush: async () => { if (probe.failAfterPush) throw new Error('simulated database failure after the push') },
			},
			onFetchedGate: async () => {
				if (!probe.armed) return
				probe.armed = false
				fetchRead.resolve()
				await release.promise
			},
		})
		holder.h = h
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated database failure')
		const landed = remoteHead(h.remote)
		// push 落地之後，本機的遠端追蹤分支已經跟上（不論 git 的版本會不會在 push 時更新它）。
		expect(git(h.clone, 'rev-parse', 'refs/remotes/origin/main').trim()).toBe(landed)
		release.resolve()
		await quietly(async () => { await periodic })
		// 舊的 fetch 之後照本機已經知道的結果標成已 merge，沒有被當成沒有落地而清掉。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: landed, mergeClaimCommit: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_pending_cleared')).toBeUndefined()
		expect(mergesOf(h.remote, changeSet.id)).toEqual([landed])
	}, GIT_HEAVY_MS)

	it('counts a push reported as failed as landed when the remote has the commit afterwards (D183)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// receive-pack 更新 ref 之後被砍掉：push 回報失敗，遠端其實已經是這個 commit。
		const hook = join(h.remote.path, 'hooks', 'reference-transaction')
		await writeFile(hook, ['#!/bin/sh', '[ "$1" = committed ] || exit 0', 'while read old new ref; do', '  if [ "$ref" = "refs/heads/main" ]; then kill -9 $PPID; fi', 'done', 'exit 0', ''].join('\n'))
		await chmod(hook, 0o755)
		const merged = await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))
		await rm(hook, { force: true })
		expect(merged).toMatchObject({ recovered: false, changeSet: { state: 'merged' } })
		expect(remoteHead(h.remote)).toBe(merged.commit)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('settles a push that landed but reported failure, followed at once by another push, from the remote instead of dropping it (D183, D216)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const guard = join(h.remote.path, `landed-${randomBytes(3).toString('hex')}`)
		const hook = join(h.remote.path, 'hooks', 'reference-transaction')
		await writeFile(hook, [
			'#!/bin/sh',
			'[ "$1" = committed ] || exit 0',
			`[ -e "${guard}" ] && exit 0`,
			'while read old new ref; do',
			'  if [ "$ref" = "refs/heads/main" ]; then',
			`    touch "${guard}"`,
			// receive-pack 的 hook 拿不到呼叫端的 git 設定，有些環境（例如 CI 的 Linux）也推不出身分：明確給身分，並且不讓 git 自己猜。
			'    ext=$(GIT_AUTHOR_NAME=External GIT_AUTHOR_EMAIL=external@example.test GIT_COMMITTER_NAME=External GIT_COMMITTER_EMAIL=external@example.test git -c user.useConfigOnly=true commit-tree "$new^{tree}" -p "$new" -m "external push right after") || exit 1',
			'    git update-ref refs/heads/main "$ext"',
			'    kill -9 $PPID',
			'  fi',
			'done',
			'exit 0',
			'',
		].join('\n'))
		await chmod(hook, 0o755)
		const result = await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))
		await rm(hook, { force: true })
		const landed = mergesOf(h.remote, changeSet.id)
		expect(landed).toHaveLength(1)
		// 情境真的發生了：merge 之後緊接著有另一個 commit。
		expect(git(h.remote.path, 'log', '-1', '--format=%s%n%P', 'main').trim()).toBe(`external push right after\n${landed[0]}`)
		expect(result).toMatchObject({ commit: landed[0], recovered: true, changeSet: { state: 'merged' } })
	}, GIT_HEAVY_MS)

	it('answers merge.result_unknown when the push breaks off while the branch is still the base, keeps the record and pushes the same commit when merged again (D183, 23 §5 item 5)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, '#!/bin/sh\nkill -9 $PPID\nexit 1\n')
		await chmod(hook, 0o755)
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		await rm(hook, { force: true })
		expect(error).toMatchObject({ code: 'merge.result_unknown' })
		expect(remoteHead(h.remote)).toBe(before)
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).not.toBeNull()
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		const merged = await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))
		expect(merged).toMatchObject({ commit: pending!.commit, changeSet: { state: 'merged' } })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending!.commit])
	}, GIT_HEAVY_MS)

	it('answers change_set.target_missing when the target branch disappears during the push, and merge.fetch_failed when the fetch cannot run (D183, 23 §2 item 6)', async () => {
		const removeTarget = { armed: false }
		const holder: { h?: Harness } = {}
		const h = await harness({ merge: { beforePush: async () => {
			if (!removeTarget.armed) return
			removeTarget.armed = false
			// 預設分支換到另一個分支，再刪掉目標分支（bare repo 的 HEAD 不能指向刪掉的分支）。
			git(holder.h!.remote.path, 'branch', 'other', 'refs/heads/main')
			git(holder.h!.remote.path, 'symbolic-ref', 'HEAD', 'refs/heads/other')
			git(holder.h!.remote.path, 'update-ref', '-d', 'refs/heads/main')
		} } })
		holder.h = h
		const changeSet = await approvedChangeSet(h)
		// fetch 不能跑（例如這個專案的 fetch 被停住）：不 merge。
		await h.fetcher.stopFetch(h.projectId)
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'merge.fetch_failed', failure: 'stopped' })
		h.fetcher.resumeFetch(h.projectId)
		removeTarget.armed = true
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'change_set.target_missing' })
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'target_missing' } })
	}, GIT_HEAVY_MS)

	/** 專案的 fetch 健康紀錄（`project.fetch_failing`／`project.fetch_recovered`，22 §4〔推得：D202〕），由舊到新。 */
	async function fetchHealth(projectId: string) {
		return [...await listAudit(database.db, { scope: 'project', projectId, limit: 1000 })].reverse().filter(event => event.action.startsWith('project.fetch_')).map(event => [event.action, event.details])
	}

	it('stops a merge whose fetch fails for a reason other than the credentials: the change set stays open with its approvals and write sequence, nothing counts as refused, and the project keeps its credentials (D244, D205, D206, D202)', async () => {
		const h = await harness({ http: true })
		// 備份關掉：背景的備份 push 也會遇到連不上，這裡只看 merge。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const approvals = await approvalStore.list(changeSet.id)
		expect(approvals).toHaveLength(1)
		const events = (await auditOf(h.projectId, changeSet.id)).map(event => event.action)
		// 遠端暫時連不上（HTTP 503，git 回報 `unable to access`）：暫時性的網路錯誤（D202），不是認證失敗。人重試一次，還是失敗。
		h.http!.setUnavailable(true)
		const first = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		const second = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		for (const error of [first, second]) {
			expect(error).toMatchObject({ code: 'merge.fetch_failed', failure: 'network' })
			expect(error.message).toContain('nothing was merged')
			// 回應只帶分類（D205），不帶 git 的輸出。
			expect(error.message).not.toMatch(/unable to access|503|127\.0\.0\.1/u)
		}
		expect(MERGE_ERROR_HTTP_STATUS['merge.fetch_failed']).toBe(502)
		// 變更集不變：維持開啟、不是草稿、核准保留、寫入序號和目標分支的世代不變，也沒有結果不明的紀錄。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', draft: false, mergePending: null, writeSequence: changeSet.writeSequence, targetGeneration: changeSet.targetGeneration })
		expect(await approvalStore.list(changeSet.id)).toEqual(approvals)
		// 不記成「退回」（D206），變更集的操作紀錄沒有新增任何一筆。
		expect((await auditOf(h.projectId, changeSet.id)).map(event => event.action)).toEqual(events)
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(h.fetcher.status(h.projectId)).toMatchObject({ ok: false, failure: 'network' })
		// fetch 開始失敗只記一次（帶分類），重試不再記。
		expect(await fetchHealth(h.projectId)).toEqual([['project.fetch_failing', { failure: 'network' }]])
		expect(remoteHead(h.remote)).toBe(before)
		// 連線恢復之後由人重試，照常 merge。
		h.http!.setUnavailable(false)
		const merged = await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))
		expect(merged.changeSet.state).toBe('merged')
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('keeps an unknown merge and answers merge.result_unknown, not "nothing was merged", when the fetch before merging again fails (D244, 23 §5 item 5)', async () => {
		const crash = { before: true }
		const h = await harness({ http: true, merge: { afterRecordPending: async () => {
			if (crash.before) throw new Error('simulated crash before the push')
		} } })
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// 記下 commit 之後、push 之前中斷：結果不明（目標分支還是 base）。
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		crash.before = false
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		expect(pending).not.toBeNull()
		const approvals = await approvalStore.list(changeSet.id)
		h.http!.setUnavailable(true)
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(error).toMatchObject({ code: 'merge.result_unknown', failure: 'network' })
		expect(error.message).not.toContain('nothing was merged')
		expect(error.message).not.toMatch(/unable to access|503|127\.0\.0\.1/u)
		// 紀錄留著，寫入照樣擋住；核准不動，不記成「退回」，專案不進入認證失效。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: { commit: pending.commit, base: pending.base } })
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await approvalStore.list(changeSet.id)).toEqual(approvals)
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merge_refused')).toEqual([])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(await fetchHealth(h.projectId)).toEqual([['project.fetch_failing', { failure: 'network' }]])
		expect(remoteHead(h.remote)).toBe(before)
		// 連線恢復：再按一次推同一個 commit。
		h.http!.setUnavailable(false)
		expect(await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ commit: pending.commit, changeSet: { state: 'merged' } })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending.commit])
	}, GIT_HEAVY_MS)

	/** 記下 commit 之後、push 之前中斷：結果不明（目標分支還是 base）。 */
	async function unknownMerge() {
		const crash = { before: true }
		const h = await harness({ merge: { afterRecordPending: async () => {
			if (crash.before) throw new Error('simulated crash before the push')
		} } })
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const { id } = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, id, h.admin)).rejects.toThrow('simulated crash')
		crash.before = false
		const pending = (await store.get(h.projectId, id))!.mergePending!
		return { h, id, pending }
	}

	it('keeps an unknown merge when git is stopped while it is being settled, whatever it was asked (D183, D244)', async () => {
		const { h, id, pending } = await unknownMerge()
		// 目標分支還是 base；讀它的 git 被砍掉，不能當成「分支不見了」而清掉紀錄。
		const tip = await stopGitWhen('refs/remotes/origin/main^{commit}')
		try {
			await quietly(() => h.merges.afterFetch(h.projectId))
			expect(tip.hits()).toBeGreaterThan(0)
			expect((await store.get(h.projectId, id))!.mergePending).toMatchObject({ commit: pending.commit })
			// 再按一次也一樣：說結果不明，不說沒有 merge。
			expect(await quietly(() => refusal(h.merges.merge(h.projectId, id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		}
		finally { await tip.restore() }
		// 已經落地；比對祖先的 git 被砍掉，不能當成「不在目標分支上」。
		git(h.clone, 'push', '-q', h.remote.path, `${pending.commit}:refs/heads/main`)
		const ancestor = await stopGitWhen(`--is-ancestor ${pending.commit}`)
		try {
			await quietly(() => h.fetcher.fetchNow(h.projectId))
			expect(ancestor.hits()).toBeGreaterThan(0)
			expect(await store.get(h.projectId, id)).toMatchObject({ state: 'open', mergePending: { commit: pending.commit } })
		}
		finally { await ancestor.restore() }
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, id)).toMatchObject({ state: 'merged', mergedCommit: pending.commit })
	}, GIT_HEAVY_MS)

	it('answers merge.result_unknown, not that nothing was done, when a lock is held too long or the server is closing while a merge is unknown (D244)', async () => {
		const { h, id, pending } = await unknownMerge()
		const gitLock = createProjectGitLock({ waitMs: 200 })
		const release = deferred()
		const held = gitLock.exclusive(h.projectId, () => release.promise)
		const busy = await quietly(() => refusal(h.makeMerges({ gitLock }).merge(h.projectId, id, h.admin)))
		release.resolve()
		await held
		expect(busy).toMatchObject({ code: 'merge.result_unknown' })
		// 等 fetch 的時候開始關閉。
		const closing: { merges?: ReturnType<Harness['makeMerges']> } = {}
		closing.merges = h.makeMerges({ fetchNow: async () => {
			closing.merges!.beginClose()
			return { fetched: false, reason: 'closed' }
		} })
		expect(await refusal(closing.merges.merge(h.projectId, id, h.admin))).toMatchObject({ code: 'merge.result_unknown' })
		// 已經停下來之後才按（服務關閉中、封存中）。
		expect(await refusal(closing.merges.merge(h.projectId, id, h.admin))).toMatchObject({ code: 'merge.result_unknown' })
		const archiving = h.makeMerges()
		archiving.stopMerges(h.projectId)
		expect(await refusal(archiving.merge(h.projectId, id, h.admin))).toMatchObject({ code: 'merge.result_unknown' })
		expect((await store.get(h.projectId, id))!.mergePending).toMatchObject({ commit: pending.commit })
		expect(await quietly(() => h.merges.merge(h.projectId, id, h.admin))).toMatchObject({ commit: pending.commit, recovered: true })
		expect(mergesOf(h.remote, id)).toEqual([pending.commit])
	}, GIT_HEAVY_MS)

	it('answers change_set.closed, not that merging again pushes the same commit, for an abandoned change set that still has an unknown merge while merges are stopped (D219, D580)', async () => {
		const { h, id } = await unknownMerge()
		expect(await quietly(() => h.service.abandon(h.projectId, id, h.admin))).toMatchObject({ state: 'abandoned' })
		expect((await store.get(h.projectId, id))!.mergePending).not.toBeNull()
		const closing = h.makeMerges()
		closing.beginClose()
		const archiving = h.makeMerges()
		archiving.stopMerges(h.projectId)
		for (const merges of [closing, archiving, h.merges]) expect(await quietly(() => refusal(merges.merge(h.projectId, id, h.admin)))).toMatchObject({ code: 'change_set.closed' })
	}, GIT_HEAVY_MS)

	it('answers merge.result_unknown when the git lock is held too long after the commit was recorded, and pushes that commit later (D244)', async () => {
		const h = await harness()
		const { id } = await approvedChangeSet(h)
		const gitLock = createProjectGitLock({ waitMs: 200 })
		const release = deferred()
		let held: Promise<void> | undefined
		const hook = await installHook(h.remote)
		const error = await quietly(() => refusal(h.makeMerges({ gitLock, beforePush: async () => { held = gitLock.exclusive(h.projectId, () => release.promise) } }).merge(h.projectId, id, h.admin)))
		release.resolve()
		await held
		expect(error).toMatchObject({ code: 'merge.result_unknown' })
		expect(hook.attempts()).toBe(0)
		const pending = (await store.get(h.projectId, id))!.mergePending!
		expect(await quietly(() => h.merges.merge(h.projectId, id, h.admin))).toMatchObject({ commit: pending.commit, recovered: true })
		expect(mergesOf(h.remote, id)).toEqual([pending.commit])
	}, GIT_HEAVY_MS)

	it('stops a merge that has not recorded its commit when the server begins to close, without recording a refusal', async () => {
		const h = await harness()
		const { id } = await approvedChangeSet(h)
		const hook = await installHook(h.remote)
		const stopped = async (extra: (close: () => void) => Parameters<Harness['makeMerges']>[0]) => {
			const holder: { merges?: ReturnType<Harness['makeMerges']> } = {}
			holder.merges = h.makeMerges(extra(() => holder.merges!.beginClose()))
			return quietly(() => refusal(holder.merges!.merge(h.projectId, id, h.admin)))
		}
		// 檢查到一半：檢查出來的限制可能是因為 worker 已經停了，不記成「退回」。
		expect(await stopped(close => ({ impactBlockers: async () => {
			close()
			return [{ code: 'merge.impact_threads', path: '/', message: 'not reliable any more' }]
		} }))).toMatchObject({ code: 'merge.stopped' })
		// 檢查都過了，正要記下 commit（第二次拿簽章；第一次是掃描目標分支）。
		const { changeSetMerges } = SecretKeyring.fromKeys(randomBytes(32))
		let signers = 0
		expect(await stopped(close => ({ mergeSigner: () => {
			if (++signers === 2) close()
			return changeSetMerges
		} }))).toMatchObject({ code: 'merge.stopped' })
		expect(signers).toBe(2)
		expect(await store.get(h.projectId, id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, id)).filter(event => event.action === 'change_set.merge_refused')).toEqual([])
		expect(hook.attempts()).toBe(0)
	}, GIT_HEAVY_MS)

	it('answers merge.result_unknown and keeps the record when the fetch of the round after a non-fast-forward push fails (D244, D183)', async () => {
		const ref: { h?: Harness; moved?: string; armed: boolean } = { armed: false }
		const h = await harness({
			http: true,
			// 第二輪的 fetch 之前遠端連不上。
			onFetchNow: () => {
				if (ref.armed) ref.h!.http!.setUnavailable(true)
			},
			merge: { beforePush: async (_id, attempt) => {
				// 第一次 push 之前有人推了別的 commit（例如程式碼 PR）：這次 push 是 non-fast-forward，紀錄留著，從 fetch 再做一次。
				if (attempt !== 1 || ref.moved !== undefined) return
				ref.moved = pushToRemote(ref.h!.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
				ref.armed = true
			} },
		})
		ref.h = h
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		const approvals = await approvalStore.list(changeSet.id)
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		ref.armed = false
		expect(error).toMatchObject({ code: 'merge.result_unknown', failure: 'network' })
		expect(error.message).not.toContain('nothing was merged')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		expect(pending).not.toBeNull()
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await approvalStore.list(changeSet.id)).toEqual(approvals)
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merge_refused')).toEqual([])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(await fetchHealth(h.projectId)).toEqual([['project.fetch_failing', { failure: 'network' }]])
		expect(remoteHead(h.remote)).toBe(ref.moved)
		// 連線恢復、fetch：目標分支已經移到不含記下的 commit 的地方，確定沒有落地，紀錄清掉，變更集維持開啟；再 merge 照常進行。
		h.http!.setUnavailable(false)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		const merged = await quietly(() => h.merges.merge(h.projectId, changeSet.id, h.admin))
		expect(git(h.remote.path, 'rev-parse', `${merged.commit}^`).trim()).toBe(ref.moved)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('checks the direction against the last valid settings when the target\'s are not valid, and still validates the result (22 §3, D225)', async () => {
		const h = await harness()
		// 核准時讀到目標分支上的有效設定，記成最後一份有效設定（D225）。
		const changeSet = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Renamed') })
		pushToRemote(h.remote, (workTree) => {
			const path = join(workTree, '.specdesk', 'workspace.json')
			const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
			writeFileSync(path, `${JSON.stringify({ ...manifest, unexpected: true }, null, '\t')}\n`)
		})
		const error = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))) as MergeError
		const codes = error.diagnostics.map(item => item.code)
		// 方向和規則照最後一份有效設定判斷，不再是 `merge.target_unreadable`；同步之後的結果帶著壞掉的設定，照樣擋下。
		expect(codes).not.toContain('merge.target_unreadable')
		expect(codes).not.toContain('merge.approvals')
		expect(codes).toEqual(expect.arrayContaining(['merge.invalid_result', 'workspace.unknown_field']))
	}, GIT_HEAVY_MS)

	it('does not validate an access-presets.json an older Workspace still has on the target: it is a file of no resource, so even a broken one does not block merges (D122, 22 §3)', async () => {
		const h = await harness()
		// uiux 名冊留下的 Access presets 檔案，內容也不合法；D122 之後它不在 Workspace 格式裡。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, '.specdesk', 'access-presets.json'), '{ "presets": 5 }\n'))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const unrelated = await approvedChangeSet(h)
		const merged = await quietly(() => h.merges.merge(h.projectId, unrelated.id, h.admin))
		expect(merged.changeSet.state).toBe('merged')
		// 檔案原封不動地留在目標分支上（specdesk 不寫入、也不刪除它）。
		expect(git(h.remote.path, 'show', `${merged.commit}:.specdesk/access-presets.json`)).toBe('{ "presets": 5 }\n')
		expect(git(h.remote.path, 'diff', '--name-only', `${merged.commit}^`, merged.commit).trim()).toBe('.specdesk/workspace.json')
	}, GIT_HEAVY_MS)

	it('archives a project with an unsettled merge; the merge is settled once the project is unarchived and fetched (D185, 23 §5 item 5)', async () => {
		const crash = { after: true }
		const h = await harness({ merge: { afterPush: async () => {
			if (crash.after) throw new Error('simulated crash after the push')
		} } })
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const landed = remoteHead(h.remote)
		crash.after = false
		expect((await quietly(() => h.lifecycle.archive(h.projectId, h.admin))).project.archived).toBe(true)
		// 封存中不 fetch：結果不明的紀錄留著。
		expect((await store.get(h.projectId, changeSet.id))!.mergePending?.commit).toBe(landed)
		await h.lifecycle.unarchive(h.projectId, h.admin)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: landed })
	}, GIT_HEAVY_MS)

	it('merges in the same process after the project is unarchived, and after an archive that failed (D185)', async () => {
		const fail = { armed: false }
		const h = await harness({ hooks: { stopMerges: () => {
			if (fail.armed) throw new Error('simulated failure while archiving')
		} } })
		const first = await approvedChangeSet(h)
		expect((await quietly(() => h.lifecycle.archive(h.projectId, h.admin))).project.archived).toBe(true)
		// 封存中由專案狀態擋下。
		expect(await refusal(h.merges.merge(h.projectId, first.id, h.admin))).toMatchObject({ code: 'project.archived' })
		// 解除封存之後不必重新啟動就能 merge（以前會一直回應 merge.stopped）。
		await h.lifecycle.unarchive(h.projectId, h.admin)
		const merged = await quietly(() => h.merges.merge(h.projectId, first.id, h.admin))
		expect(merged.changeSet.state).toBe('merged')
		expect(mergesOf(h.remote, first.id)).toEqual([merged.commit])
		// 封存在 commit 之前失敗：專案沒有封存，merge 照常。
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Second') })
		fail.armed = true
		await expect(quietly(() => h.lifecycle.archive(h.projectId, h.admin))).rejects.toThrow('simulated failure while archiving')
		fail.armed = false
		expect((await projects.projectState(h.projectId))?.archived).toBe(false)
		const again = await quietly(() => h.merges.merge(h.projectId, second.id, h.admin))
		expect(again.changeSet.state).toBe('merged')
		// 再封存、解除封存一次：計數不會累積。
		const third = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Third') })
		await quietly(() => h.lifecycle.archive(h.projectId, h.admin))
		await h.lifecycle.unarchive(h.projectId, h.admin)
		expect((await quietly(() => h.merges.merge(h.projectId, third.id, h.admin))).changeSet.state).toBe('merged')
	}, GIT_HEAVY_MS)

	it('after a restart while archived, unarchiving does not resume merges again, so a later archive still refuses merges while it drains (D185)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		await quietly(() => h.lifecycle.archive(h.projectId, h.admin))
		// 重新啟動：新的 merge 服務和新的封存流程，程序裡什麼都沒記。
		const merges = h.makeMerges()
		h.holder.merges = merges
		const hold = { armed: false }
		const draining = deferred()
		const release = deferred()
		const lifecycle = createProjectLifecycle({
			projects: async () => projects,
			registry: h.registry,
			dataDirectory: h.home,
			hooks: {
				stopMerges: id => merges.stopMerges(id),
				resumeMerges: id => merges.resumeMerges(id),
				drainMergeQueue: async (id) => {
					if (hold.armed) {
						draining.resolve()
						await release.promise
					}
					await merges.drainMergeQueue(id)
				},
				stopFetch: id => h.fetcher.stopFetch(id),
				resumeFetch: id => h.fetcher.resumeFetch(id),
			},
		})
		await lifecycle.unarchive(h.projectId, h.admin)
		// 再封存：停在等佇列清空的時候，新的 merge 被擋下。
		hold.armed = true
		const archiving = quietly(() => lifecycle.archive(h.projectId, h.admin))
		await draining.promise
		expect(await refusal(merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'merge.stopped' })
		release.resolve()
		expect((await archiving).project.archived).toBe(true)
		await lifecycle.unarchive(h.projectId, h.admin)
		expect((await quietly(() => merges.merge(h.projectId, changeSet.id, h.admin))).changeSet.state).toBe('merged')
	}, GIT_HEAVY_MS)

	it('keeps an unknown merge of a credentials-failed project at startup, and settles it once the credentials work again (23 §5 item 5, 29 §8)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		// push 斷在半路、分支沒有動：結果不明。物件已經收到（hook 把 quarantine 裡的物件留下來），伺服器之後還可能套用。
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, '#!/bin/sh\ncp -R "$GIT_QUARANTINE_PATH"/. "$GIT_DIR/objects/"\nkill -9 $PPID\nexit 1\n')
		await chmod(hook, 0o755)
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await rm(hook, { force: true })
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending
		expect(pending).not.toBeNull()
		await projects.markCredentialsFailedIf(h.projectId, { kind: 'system' }, async () => true, 'auth')
		// 服務重新啟動：認證失效時不 fetch，紀錄留著。
		const restarted = h.makeMerges()
		h.holder.merges = restarted
		await quietly(() => restarted.recoverOnStartup())
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: { commit: pending!.commit } })
		// 認證恢復；伺服器其實晚一點才套用了那次 push（模擬：直接把目標分支移到那個 commit）。fetch 之後照遠端確定。
		await quietly(() => h.setup.verify(h.projectId, CLI))
		git(h.remote.path, 'update-ref', 'refs/heads/main', pending!.commit, remoteHead(h.remote))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: pending!.commit })
	}, GIT_HEAVY_MS)
})
