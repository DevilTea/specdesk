import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { chmod, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { AccountService } from '../src/platform/accounts/service'
import { MergeError } from '../src/platform/change-sets/merge'
import { signMergeMessage } from '../src/platform/change-sets/signature'
import { ChangeSetStore } from '../src/platform/change-sets/store'
import { formatMergeMessage } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { DAY_MS, TokenService } from '../src/platform/projects/tokens'
import { SecretKeyring } from '../src/platform/secret-key'
import { projectDataLayout } from '../src/server/projects/layout'
import { TEST_DATABASE_KINDS } from './support/database'
import { git } from './support/git'
import { deferred } from './support/storage-project'
import { CLI, GIT_HEAVY_MS, setModules, renameNote, pushToRemote, remoteHead, mergesOf, installHook, type Harness, useMergeSuite } from './support/merge-suite'

// 主機在回報失敗後才套用的 merge、每次 fetch 的掃描、服務啟動和關閉、放棄和駁回結果不明的 merge。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('change set merges on %s', (kind) => {
	const { state, account, refusal, quietly, auditOf, harness, approvedChangeSet } = useMergeSuite(kind)
	let database: PlatformDatabase
	let accounts: AccountService
	let projects: ProjectService
	let store: ChangeSetStore
	let tokens: TokenService
	let keyring: SecretKeyring
	beforeAll(() => {
		({ database, accounts, projects, store, tokens, keyring } = state())
	})

	it('treats an explicit transient refusal (the host could not lock the ref) as not landed and retryable, not as branch protection (D183, 23 §5 item 5)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// ref 被鎖住：receive-pack 回報 `! [remote rejected] main -> main (failed to update ref)`。
		const lock = join(h.remote.path, 'refs', 'heads', 'main.lock')
		await writeFile(lock, '')
		// git 回報的內容放進失敗訊息：拒絕的原因因 git 的版本而異。
		const logged: string[] = []
		const warn = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')) })
		const error = await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)).finally(() => warn.mockRestore())
		await rm(lock, { force: true })
		expect(error, `${execFileSync('git', ['--version'], { encoding: 'utf8' })}${logged.join('\n')}`).toMatchObject({ code: 'merge.push_failed' })
		expect(remoteHead(h.remote)).toBe(before)
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).find(event => event.action === 'change_set.merge_refused')).toMatchObject({ details: { reason: 'push_failed' } })
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit])
	}, GIT_HEAVY_MS)

	it('settles a merge the host applies after the push reported failure: changes stay refused meanwhile, and the next fetch marks it merged (23 §5 item 5)', async () => {
		const h = await harness()
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// receive-pack 收到物件（hook 把 quarantine 裡的物件留下來）之後被砍掉：push 回報失敗、分支沒有動。
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, '#!/bin/sh\ncp -R "$GIT_QUARANTINE_PATH"/. "$GIT_DIR/objects/"\nkill -9 $PPID\nexit 1\n')
		await chmod(hook, 0o755)
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await rm(hook, { force: true })
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		expect(remoteHead(h.remote)).toBe(before)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		expect(await refusal(h.approvals.approve(h.projectId, changeSet.id, { writeSequence: 1, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin))).toMatchObject({ code: 'change_set.merge_pending' })
		// 伺服器稍後套用了那次 push。
		git(h.remote.path, 'update-ref', 'refs/heads/main', pending.commit, before)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: pending.commit, mergePending: null })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending.commit])
	}, GIT_HEAVY_MS)

	it('does not strand a merge whose pending record was written but whose answer was lost: merging again pushes the recorded commit (23 §5 item 5)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const original = store.setMergePending.bind(store)
		const spy = vi.spyOn(store, 'setMergePending').mockImplementationOnce(async (...args) => {
			await original(...args)
			throw new Error('simulated lost database answer')
		})
		try {
			await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated lost database answer')
		}
		finally {
			spy.mockRestore()
		}
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		expect(pending).not.toBeNull()
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(merged).toMatchObject({ commit: pending.commit, changeSet: { state: 'merged' } })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([pending.commit])
	}, GIT_HEAVY_MS)

	it('scans each target branch once per fetch, only the new part after the first time, and takes no signed merge with another target (D216, 23 §5 item 5)', async () => {
		const scans: string[] = []
		const h = await harness({ merge: { onScan: (_projectId, branch, kind) => scans.push(`${branch}:${kind}`) } })
		const changeSet = await approvedChangeSet(h)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const first = scans.length
		expect(scans.at(-1)).toBe('main:full')
		// 目標分支沒有動：不再掃。
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(scans).toHaveLength(first)
		// 平台自己的金鑰簽的 merge，但目標分支是別的分支（例如從 release 帶進來）：不是這個分支的 merge，不標成已 merge，也不算自稱。
		const parent = remoteHead(h.remote)
		const tree = git(h.remote.path, 'rev-parse', `${parent}^{tree}`).trim()
		const message = signMergeMessage({ signer: keyring.changeSetMerges, project: h.slug }, formatMergeMessage({ title: 'x', changeSetId: changeSet.id, targetBranch: 'release', authors: [], approvedBy: [], mergedBy: { displayName: 'x', accountId: 'x', via: '' } }), tree, [parent])
		const other = execFileSync('git', ['commit-tree', tree, '-p', parent, '-F', '-'], { cwd: h.remote.path, input: message, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' }, encoding: 'utf8' }).trim()
		git(h.remote.path, 'update-ref', 'refs/heads/main', other, parent)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(scans.slice(first)).toEqual(['main:incremental'])
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergeClaimCommit: null })
		// merge 本身的 fetch 帶回新的 commit：fetch 之後的復原掃一次新增的那一段，merge 的那一步用同一份結果，不再掃。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
		const beforeMerge = scans.length
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		expect(scans.slice(beforeMerge)).toEqual(['main:incremental'])
		expect(mergesOf(h.remote, changeSet.id)).toEqual([merged.commit, other])
		// 強制推回之前的 commit：上次的 tip 不是祖先，整段重掃。
		git(h.remote.path, 'update-ref', 'refs/heads/main', parent)
		const fresh = await approvedChangeSet(h, { write: engine => renameNote(engine, 'After rewind') })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(scans.at(-1)).toBe('main:full')
		expect(await store.get(h.projectId, fresh.id)).toMatchObject({ state: 'open' })
	}, GIT_HEAVY_MS)

	it('fetches every project with open change sets at startup and settles from the remote, even without an unknown merge (23 §5 item 5〔推得：D183、D216〕)', async () => {
		const h = await harness()
		const changeSet = await approvedChangeSet(h)
		const merged = await h.merges.merge(h.projectId, changeSet.id, h.admin)
		// 資料庫從比較舊的備份還原（變更集開啟、沒有任何 merge 的紀錄），本機的遠端追蹤分支也是舊的。
		await database.db.updateTable('change_sets').set({ state: 'open', closed_at: null, closed_by: null, merged_commit: null }).where('id', '=', changeSet.id).execute()
		git(h.clone, 'update-ref', 'refs/remotes/origin/main', `${merged.commit}^`)
		expect(await store.projectsWithPendingMerges()).not.toContain(h.projectId)
		expect(await store.projectsWithOpenChangeSets()).toContain(h.projectId)
		const restarted = h.makeMerges()
		h.holder.merges = restarted
		await quietly(() => restarted.recoverOnStartup())
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: merged.commit })
	}, GIT_HEAVY_MS)

	it('on shutdown refuses new merges and waits for the push in flight (23 §5 item 5)', async () => {
		const reached = deferred()
		const release = deferred()
		const h = await harness({ merge: { beforePush: async () => {
			reached.resolve()
			await release.promise
		} } })
		const changeSet = await approvedChangeSet(h)
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Second') })
		const merging = h.merges.merge(h.projectId, changeSet.id, h.admin)
		await reached.promise
		let closed = false
		const closing = h.merges.close().then(() => { closed = true })
		expect(await refusal(h.merges.merge(h.projectId, second.id, h.admin))).toMatchObject({ code: 'merge.stopped' })
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(closed).toBe(false)
		release.resolve()
		const result = await merging
		await closing
		expect(closed).toBe(true)
		expect(mergesOf(h.remote, changeSet.id)).toEqual([result.commit])
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged' })
	}, GIT_HEAVY_MS)

	/** pre-receive hook：收到的物件留下來（伺服器之後還可能套用），`extra` 是額外的 shell 指令，最後砍掉 receive-pack（push 斷在半路）。 */
	async function breakOffPush(h: Harness, extra: readonly string[] = []): Promise<() => Promise<void>> {
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, ['#!/bin/sh', 'cp -R "$GIT_QUARANTINE_PATH"/. "$GIT_DIR/objects/"', ...extra, 'kill -9 $PPID', 'exit 1', ''].join('\n'))
		await chmod(hook, 0o755)
		return () => rm(hook, { force: true })
	}

	it('keeps the record when a re-push is refused explicitly while the first push may still be in progress; the first push lands later and nothing written meanwhile is lost (23 §5 item 5〔推得：D183〕)', async () => {
		const h = await harness()
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// 第一次 push 斷在半路，伺服器上的 ref 還鎖著（之後才更新）。
		const lock = join(h.remote.path, 'refs', 'heads', 'main.lock')
		const remove = await breakOffPush(h, [`: > "${lock}"`])
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await remove()
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		// 馬上再按一次 merge：重推被明確拒絕（ref 鎖住），只代表這一次沒有成功，紀錄留著、回傳結果不明。
		const second = await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))
		expect(second).toMatchObject({ code: 'merge.result_unknown' })
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		expect(await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).toMatchObject({ code: 'change_set.merge_pending' })
		// 分支保護拒絕重推也一樣。
		const protect = await installHook(h.remote, { reject: 'protected' })
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await protect.remove()
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		// 第一次的 push 落地。
		await rm(lock, { force: true })
		git(h.remote.path, 'update-ref', 'refs/heads/main', pending.commit, before)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: pending.commit, writeSequence: 1 })
	}, GIT_HEAVY_MS)

	it('settles an unknown merge whose commit is gone from a re-cloned data directory: unknown while the target is the base, cleared once it moves (23 §5 item 5〔推得：D183〕)', async () => {
		const h = await harness()
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		// push 斷在半路，物件沒有留在遠端。
		const hook = join(h.remote.path, 'hooks', 'pre-receive')
		await writeFile(hook, '#!/bin/sh\nkill -9 $PPID\nexit 1\n')
		await chmod(hook, 0o755)
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await rm(hook, { force: true })
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		expect(pending.base).toBe(before)
		// 資料目錄遺失（資料庫還在）：fetch 重新 clone，記下的 commit 不在新的 clone 裡。
		await rm(projectDataLayout(h.home, h.projectId).root, { recursive: true, force: true })
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true, recloned: true })
		expect(() => git(h.clone, 'cat-file', '-e', `${pending.commit}^{commit}`)).toThrow()
		// 目標分支還是 base：結果不明，紀錄留著；merge 回傳結果不明，不重建新的 commit。
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		expect(remoteHead(h.remote)).toBe(before)
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		// 目標分支移到別的地方：確定沒有落地，清掉（重建的變更集是草稿、核准作廢，D184，之後照一般的流程再 merge）。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergePending: null })
		expect(mergesOf(h.remote, changeSet.id)).toEqual([])
	}, GIT_HEAVY_MS)

	it('lets an unknown merge be abandoned; if it landed after all the change set becomes merged with an operation-log entry, otherwise it stays abandoned (D219)', async () => {
		const h = await harness()
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const before = remoteHead(h.remote)
		const changeSet = await approvedChangeSet(h)
		const remove = await breakOffPush(h)
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await remove()
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		// 結果不明時可以放棄；寫入、改標題、核准照樣不行。
		expect(await quietly(() => h.service.abandon(h.projectId, changeSet.id, h.admin))).toMatchObject({ state: 'abandoned' })
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		expect((await refusal(h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['api']) }))).code).toMatch(/^change_set\.(merge_pending|closed)$/u)
		expect((await refusal(h.service.rename(h.projectId, changeSet.id, '新標題', h.admin))).code).toMatch(/^change_set\.(merge_pending|closed)$/u)
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, h.admin))).toMatchObject({ code: 'change_set.closed' })
		// 那次 push 其實落地了：fetch 之後改成已 merge，記進操作紀錄。
		git(h.remote.path, 'update-ref', 'refs/heads/main', pending.commit, before)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'merged', mergedCommit: pending.commit, mergePending: null })
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ actor: { kind: 'system' }, details: { commit: pending.commit, recovered: true, previousState: 'abandoned' } }])
		// 另一個：放棄之後目標分支移到別的地方，確定沒有落地，紀錄清掉，維持放棄。
		const other = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Other') })
		const removeAgain = await breakOffPush(h)
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, other.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
		await removeAgain()
		await quietly(() => h.service.abandon(h.projectId, other.id, h.admin))
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, other.id)).toMatchObject({ state: 'abandoned', mergePending: null })
	}, GIT_HEAVY_MS)

	it('keeps the unknown merge of an abandoned change set with no time limit while the target stays at the base, does not settle it while archived, and settles it by the rule after unarchiving (〔推得：D183、D219〕, 23 §5 item 5)', async () => {
		const h = await harness()
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		// 在 merge 結果不明時放棄。
		const unknownThenAbandoned = async (changeSet: Awaited<ReturnType<typeof approvedChangeSet>>) => {
			const base = remoteHead(h.remote)
			const remove = await breakOffPush(h)
			expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.result_unknown' })
			await remove()
			const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
			expect(pending.base).toBe(base)
			expect(await quietly(() => h.service.abandon(h.projectId, changeSet.id, h.admin))).toMatchObject({ state: 'abandoned' })
			return pending
		}
		const before = remoteHead(h.remote)
		const landing = await approvedChangeSet(h)
		const pending = await unknownThenAbandoned(landing)
		// 目標分支一直停在 base：fetch 幾次都保留紀錄，維持已放棄（沒有期限）。
		for (let round = 0; round < 3; round++) {
			expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true })
			expect(await store.get(h.projectId, landing.id)).toMatchObject({ state: 'abandoned', mergePending: { commit: pending.commit, base: before } })
		}
		// 封存期間不 fetch，所以不判定：伺服器在這段期間套用了那次 push，紀錄照樣留著。
		expect((await quietly(() => h.lifecycle.archive(h.projectId, h.admin))).project.archived).toBe(true)
		git(h.remote.path, 'update-ref', 'refs/heads/main', pending.commit, before)
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: false })
		expect(await store.get(h.projectId, landing.id)).toMatchObject({ state: 'abandoned', mergePending: { commit: pending.commit } })
		// 解除封存之後的 fetch 照規則判定：目標分支含有記下的 commit → 已 merge，操作紀錄帶 `previousState: 'abandoned'`。
		await h.lifecycle.unarchive(h.projectId, h.admin)
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true })
		expect(await store.get(h.projectId, landing.id)).toMatchObject({ state: 'merged', mergedCommit: pending.commit, mergePending: null })
		expect((await auditOf(h.projectId, landing.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ actor: { kind: 'system' }, details: { commit: pending.commit, recovered: true, previousState: 'abandoned' } }])
		// 另一個（解除封存之後在同一個程序裡 merge）：放棄、封存，封存期間目標分支移到別的地方；解除封存之後的 fetch 確定沒有落地，
		// 清掉紀錄，維持已放棄。
		const other = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Other') })
		const otherPending = await unknownThenAbandoned(other)
		await quietly(() => h.lifecycle.archive(h.projectId, h.admin))
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), 'code\n'))
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: false })
		expect(await store.get(h.projectId, other.id)).toMatchObject({ state: 'abandoned', mergePending: { commit: otherPending.commit } })
		await h.lifecycle.unarchive(h.projectId, h.admin)
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true })
		expect(await store.get(h.projectId, other.id)).toMatchObject({ state: 'abandoned', mergePending: null })
		expect((await auditOf(h.projectId, other.id)).filter(event => event.action === 'change_set.merged')).toEqual([])
		expect(mergesOf(h.remote, other.id)).toEqual([])
		// 第三個：放棄之後目標分支被刪除（預設分支先換到別的分支，bare repo 的 HEAD 不能指向刪掉的分支）；fetch 之後確定沒有落地，
		// 清掉紀錄，維持已放棄。
		const third = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Third') })
		const thirdPending = await unknownThenAbandoned(third)
		git(h.remote.path, 'branch', 'other', 'refs/heads/main')
		git(h.remote.path, 'symbolic-ref', 'HEAD', 'refs/heads/other')
		git(h.remote.path, 'update-ref', '-d', 'refs/heads/main')
		expect(await quietly(() => h.fetcher.fetchNow(h.projectId))).toMatchObject({ fetched: true })
		expect(await store.get(h.projectId, third.id)).toMatchObject({ state: 'abandoned', mergePending: null })
		expect((await auditOf(h.projectId, third.id)).filter(event => event.action === 'change_set.merged')).toEqual([])
		expect(git(h.remote.path, 'branch', '--contains', thirdPending.commit).trim()).toBe('')
	}, GIT_HEAVY_MS)

	it('at startup never clears an unknown merge from local state before the fetch; the fetch decides (23 §5 item 5：先 fetch 一次再判定)', async () => {
		const crash = { before: true }
		const h = await harness({ merge: { afterRecordPending: async () => {
			if (crash.before) throw new Error('simulated crash before the push')
		} } })
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		// 本機的遠端追蹤分支和遠端對不上（例如資料目錄來自別的時間點），指到不含記下的 commit 的地方；啟動時的 fetch 又失敗
		// （遠端暫時讀不到）。
		const stray = execFileSync('git', ['commit-tree', `${pending.base}^{tree}`, '-p', pending.base, '-m', 'stray'], { cwd: h.clone, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' }, encoding: 'utf8' }).trim()
		git(h.clone, 'update-ref', 'refs/remotes/origin/main', stray)
		const moved = `${h.remote.path}.away`
		await rename(h.remote.path, moved)
		const restarted = h.makeMerges()
		h.holder.merges = restarted
		await quietly(() => restarted.recoverOnStartup())
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		// 遠端回來、fetch：目標分支還是 base，結果仍然不明。
		await rename(moved, h.remote.path)
		if ((await projects.projectState(h.projectId))?.credentialsFailed) await quietly(() => h.setup.verify(h.projectId, CLI))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
	}, GIT_HEAVY_MS)

	it('re-pushes only for someone holding changeset.merge now, and logs the approvers and merger from the commit plus who pressed (23 §5 item 5〔推得：D183、D212〕)', async () => {
		const crash = { before: true }
		const h = await harness({ merge: { afterRecordPending: async () => {
			if (crash.before) throw new Error('simulated crash before the push')
		} } })
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		await expect(h.merges.merge(h.projectId, changeSet.id, h.admin)).rejects.toThrow('simulated crash')
		const pending = (await store.get(h.projectId, changeSet.id))!.mergePending!
		crash.before = false
		const writerRole = (await projects.createRole(h.projectId, { name: '設定撰寫', permissions: ['config.write'] }, CLI)).id
		const writer = await account()
		await projects.addMember(h.projectId, { accountId: writer.accountId, roleIds: [writerRole] }, CLI)
		expect(await refusal(h.merges.merge(h.projectId, changeSet.id, writer))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		expect((await store.get(h.projectId, changeSet.id))!.mergePending).toMatchObject({ commit: pending.commit })
		const mergerRole = (await projects.createRole(h.projectId, { name: '發布', permissions: ['changeset.merge'] }, CLI)).id
		const releaser = await account()
		await projects.addMember(h.projectId, { accountId: releaser.accountId, roleIds: [mergerRole] }, CLI)
		const merged = await quietly(() => h.merges.merge(h.projectId, changeSet.id, releaser))
		expect(merged).toMatchObject({ commit: pending.commit, recovered: true })
		expect(git(h.remote.path, 'show', '-s', '--format=%B', pending.commit)).toContain(`<account:${h.admin.accountId}>`)
		expect((await auditOf(h.projectId, changeSet.id)).filter(event => event.action === 'change_set.merged')).toMatchObject([{ actor: { accountId: releaser.accountId }, details: { approvers: [h.admin.accountId], mergedBy: h.admin.accountId, pressedBy: releaser.accountId, repushed: true } }])
	}, GIT_HEAVY_MS)

	it('reads each candidate commit by its own ID: separators inside a message cannot bind a valid signature to another commit (D216)', async () => {
		const h = await harness()
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const changeSet = await approvedChangeSet(h)
		// 分支保護擋下 push：squash commit S 沒有落地，但它的訊息（含簽章）在 clone 裡。
		const protect = await installHook(h.remote, { reject: 'protected' })
		expect(await quietly(() => refusal(h.merges.merge(h.projectId, changeSet.id, h.admin)))).toMatchObject({ code: 'merge.push_rejected' })
		await protect.remove()
		const dangling = git(h.clone, 'cat-file', '--batch-all-objects', '--batch-check').split('\n').map(line => /^([0-9a-f]{40}) commit /u.exec(line)?.[1]).filter((value): value is string => value !== undefined)
		const squash = dangling.find(commit => git(h.clone, 'show', '-s', '--format=%B', commit).includes(`Specdesk-Kind: change-set\nSpecdesk-Change-Set: ${changeSet.id}\n`))!
		const raw = git(h.clone, 'cat-file', 'commit', squash)
		const message = raw.slice(raw.indexOf('\n\n') + 2)
		const tree = git(h.clone, 'rev-parse', `${squash}^{tree}`).trim()
		const parent = git(h.clone, 'rev-parse', `${squash}^`).trim()
		// 有 push 權限的人推一個訊息裡帶記錄分隔字元、假的 commit ID 和 S 的 tree、parent、訊息的 commit。
		const evil = `docs: typo\n\n\u001E${'f'.repeat(40)}\u001F${tree}\u001F${parent}\u001F${message}`
		const head = remoteHead(h.remote)
		const evilCommit = execFileSync('git', ['commit-tree', `${head}^{tree}`, '-p', head, '-F', '-'], { cwd: h.remote.path, input: evil, env: { ...process.env, GIT_AUTHOR_NAME: 'm', GIT_AUTHOR_EMAIL: 'm@example.test', GIT_COMMITTER_NAME: 'm', GIT_COMMITTER_EMAIL: 'm@example.test' }, encoding: 'utf8' }).trim()
		git(h.remote.path, 'update-ref', 'refs/heads/main', evilCommit, head)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		// 不標成已 merge；它的簽章不屬於它自己的 tree 和 parents，只算自稱的 merge。
		expect(await store.get(h.projectId, changeSet.id)).toMatchObject({ state: 'open', mergedCommit: null, mergeClaimCommit: evilCommit })
		expect(existsSync(join(projectDataLayout(h.home, h.projectId).worktrees, changeSet.id))).toBe(true)
	}, GIT_HEAVY_MS)

	it('keeps scan results only for change sets still to settle, and drops them when the project is deleted (D216)', async () => {
		const h = await harness()
		// 備份關掉：背景的備份占著變更集的鎖時，fetch 之後的復原會跳過這個變更集（下一次 fetch 再確定），這裡要每次 fetch 都確定。
		await h.setup.configure(h.projectId, { changeSetBackups: false }, CLI)
		const first = await approvedChangeSet(h)
		await h.merges.merge(h.projectId, first.id, h.admin)
		const second = await approvedChangeSet(h, { write: engine => renameNote(engine, 'Second') })
		// 自稱是第二個變更集 merge 的 commit：它要留在掃描結果裡。
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'forged.txt'), 'forged\n'), { message: `x\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: ${second.id}\nSpecdesk-Target: main\n` })
		// 服務重新啟動（記憶體是空的）：第一次掃整段歷史，已經 merge 的變更集不留。
		const restarted = h.makeMerges()
		h.holder.merges = restarted
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(restarted.scannedChangeSets(h.projectId)).toEqual([second.id])
		const platformAdmin = await accounts.createAccount({ username: `pa-${randomBytes(4).toString('hex')}`, admin: true }, { kind: 'system' })
		const actor: ProjectActor = { kind: 'account', accountId: platformAdmin.account.id }
		await quietly(() => h.lifecycle.archive(h.projectId, actor))
		const name = (await projects.findProject(h.projectId))!.name
		await quietly(() => h.lifecycle.delete(h.projectId, { confirmName: name }, actor))
		expect(restarted.scannedChangeSets(h.projectId)).toEqual([])
	}, GIT_HEAVY_MS)

	it('lets the creator or a changeset.merge holder dismiss a claimed merge they looked at; the same commit no longer blocks, a new claim does (D218)', async () => {
		const h = await harness()
		// 只有 config 撰寫權限的成員開的變更集（他是建立者，沒有 changeset.merge）。
		const writerRole = (await projects.createRole(h.projectId, { name: '設定撰寫', permissions: ['config.write'] }, CLI)).id
		const writer = await account()
		await projects.addMember(h.projectId, { accountId: writer.accountId, roleIds: [writerRole] }, CLI)
		const opened = await h.service.open(h.projectId, { title: '啟用 UI 模組' }, writer)
		const written = await h.service.write(h.projectId, opened.id, writer, { categories: ['config'], run: engine => setModules(engine, ['ui']) })
		await h.service.markReady(h.projectId, opened.id, writer)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: written.changeSet.writeSequence, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		const claim = (message: string) => pushToRemote(h.remote, workTree => writeFileSync(join(workTree, `claim-${randomBytes(2).toString('hex')}.txt`), 'x\n'), { message: `${message}\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: ${opened.id}\nSpecdesk-Target: main\n` })
		const first = claim('第一個自稱的 merge')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, opened.id)).toMatchObject({ state: 'open', mergeClaimCommit: first })
		// 權限：Agent token 不行；不是建立者、也沒有 changeset.merge 的成員不行；不是成員的人找不到專案。
		const agent = await tokens.create(h.projectId, { name: 'Agent', type: 'agent', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['config.write'] }, writer)
		const viaAgent: ProjectActor = { kind: 'account', accountId: writer.accountId, via: { tokenId: agent.token.id, projectId: h.projectId, permissions: ['config.write'] } }
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: first }, viaAgent))).toMatchObject({ code: 'merge.agent_token' })
		const other = await account()
		await projects.addMember(h.projectId, { accountId: other.accountId, roleIds: [writerRole] }, CLI)
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: first }, other))).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: first }, await account()))).toMatchObject({ code: 'project.not_found' })
		// CAS：帶的不是目前標記的 commit（或格式不對）就拒絕。
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: 'f'.repeat(40) }, writer))).toMatchObject({ code: 'change_set.merge_claim_changed' })
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: 'not a commit' }, writer))).toMatchObject({ code: 'change_set.merge_claim_changed' })
		expect(await store.get(h.projectId, opened.id)).toMatchObject({ mergeClaimCommit: first })
		// 建立者看過之後解除：記進操作紀錄，同一個 commit 之後的 fetch 再看到也不再擋住。
		expect(await h.merges.dismissClaim(h.projectId, opened.id, { commit: first }, writer)).toMatchObject({ id: opened.id, mergeClaimCommit: null })
		expect((await auditOf(h.projectId, opened.id)).find(event => event.action === 'change_set.merge_claim_dismissed')).toMatchObject({ actor: { accountId: writer.accountId }, details: { commit: first, target: 'main' } })
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: first }, writer))).toMatchObject({ code: 'change_set.merge_claim_changed' })
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, opened.id)).toMatchObject({ mergeClaimCommit: null })
		// 新的自稱 merge 照樣擋住；有 changeset.merge 的人也能解除。一次出現兩個時先標最新的，解除它之後較舊、還沒解除的那個照樣擋住。
		const second = claim('第二個自稱的 merge')
		const third = claim('第三個自稱的 merge')
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, opened.id)).toMatchObject({ mergeClaimCommit: third })
		expect((await refusal(h.merges.merge(h.projectId, opened.id, h.admin)) as MergeError).diagnostics.map(item => item.code)).toContain('merge.claimed')
		await h.merges.dismissClaim(h.projectId, opened.id, { commit: third }, h.admin)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		expect(await store.get(h.projectId, opened.id)).toMatchObject({ mergeClaimCommit: second })
		await h.merges.dismissClaim(h.projectId, opened.id, { commit: second }, h.admin)
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const merged = await quietly(() => h.merges.merge(h.projectId, opened.id, h.admin))
		expect(merged.changeSet.state).toBe('merged')
		expect(JSON.parse(git(h.remote.path, 'show', `${merged.commit}:.specdesk/workspace.json`))).toMatchObject({ modules: ['ui'] })
		// 封存之後不能解除（封存中唯讀，29 §8）。
		await quietly(() => h.lifecycle.archive(h.projectId, h.admin))
		expect(await refusal(h.merges.dismissClaim(h.projectId, opened.id, { commit: second }, h.admin))).toMatchObject({ code: 'project.archived' })
	}, GIT_HEAVY_MS)
})
