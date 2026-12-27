import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { MergeError } from '../src/platform/change-sets/merge'
import type { ChangeSetStore } from '../src/platform/change-sets/store'
import { PersistenceError } from '../src/persistence/errors'
import type { FileNativePersistence } from '../src/persistence/file-native'
import type { ProjectService, ProjectActor } from '../src/platform/projects/service'
import type { TokenService } from '../src/platform/projects/tokens'
import { applySemanticBatch, type SemanticBatchInput } from '../src/platform/semantic/batch'
import { readNodeContentById } from '../src/platform/semantic/reads'
import { createClaimTracker, type ClaimTracker } from '../src/server/projects/claim-tracker'
import type { MergeService } from '../src/server/projects/merge'
import { createMergeWaits, type MergeWaits } from '../src/server/projects/merge-waits'
import { holdClaims, type HeldClaims } from './support/claims'
import { TEST_DATABASE_KINDS } from './support/database'
import { useSlicedClaims } from './support/expressions'
import { CLI, GIT_HEAVY_MS, mergesOf, pushToRemote, remoteHead, useMergeSuite, type Harness } from './support/merge-suite'

// 「算完後 merge」（D506；23 §5）。驗收：
// - 影響到的主張還沒算完時由伺服器等，算完就 merge，不用人再按；等的時候什麼都不佔。
// - 等的時候變更集的內容或目標換了就取消，要重新按；目標分支前進照樣等、照樣 merge。
// - 算完後照那時的權限、核准和限制檢查；沒有過就停下來，留下原因，不再自己試。
// - 可以取消，取消之後不會 merge；伺服器重啟之後接著等。

vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

const formula = (plus: string, max: string) => ({ statement: '說明。', expression: { formulas: { next: { type: { type: 'integer', min: '0', max }, expression: { op: 'add', args: [{ noun: 'count' }, { literal: { type: 'integer', value: plus } }] } } } } })
const DAY_MS = 24 * 60 * 60 * 1000

describe.each(TEST_DATABASE_KINDS)('merging once the checks are done on %s', (kind) => {
	const { state, refusal, auditOf, harness, approvedChangeSet, account } = useMergeSuite(kind)
	let projects: ProjectService
	let store: ChangeSetStore
	let tokens: TokenService
	let held: HeldClaims | undefined
	beforeAll(() => { ({ projects, store, tokens } = state()) })
	afterEach(() => {
		held?.open()
		held = undefined
		useSlicedClaims()
	})

	type Batch = (engine: FileNativePersistence) => Promise<SemanticBatchInput>

	/** 一個核准好、有一條公式（數量加 1，上限 `max`）的變更集，主張停著還沒算完。數量是 0 到 9，`max` 小於 10 時有新的矛盾。 */
	async function setup(max = '10') {
		const holder: { tracker?: ClaimTracker } = {}
		const h = await harness({ merge: { checksGraceMs: 0 }, changeSets: { afterWrite: async (projectId, id) => holder.tracker!.changed(projectId, id), afterRemoved: id => holder.tracker!.closed(id) } })
		holder.tracker = createClaimTracker({ changeSets: async () => store, changeSetService: () => h.service })
		const role = (await projects.listRoles(h.projectId, CLI)).find(item => item.id === h.settingsRole)!
		await projects.updateRole(h.projectId, h.settingsRole, { permissions: [...role.permissions, 'semantic.write', 'semantic.approve'] }, CLI)
		const write = async (input: Batch) => {
			let aliases: Readonly<Record<string, string>> = {}
			const changeSet = await approvedChangeSet(h, { title: '公式', write: async (engine) => { ({ aliases } = await applySemanticBatch(engine, await input(engine))) } })
			return { id: changeSet.id, seen: { writeSequence: changeSet.writeSequence, targetGeneration: changeSet.targetGeneration }, aliases }
		}
		const seeded = await write(async () => ({ operations: [
			{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
		] }))
		await h.merges.merge(h.projectId, seeded.id, h.admin)
		held = holdClaims()
		const feature = seeded.aliases['tmp:f']!
		const changeSet = await write(async () => ({ operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: feature, ...formula('1', max) } }] }))
		const waits = makeWaits(h)
		const start = (actor: ProjectActor = h.admin) => waits.start(h.projectId, changeSet.id, changeSet.seen, actor)
		const view = async () => (await h.service.get(h.projectId, changeSet.id, h.admin))
		const edit = async (approve: boolean) => {
			const rule = changeSet.aliases['tmp:r']!
			const { changeSet: written } = await h.service.write(h.projectId, changeSet.id, h.admin, { categories: ['config'], run: async (engine) => {
				await applySemanticBatch(engine, { operations: [{ op: 'update', id: rule, data: { parent: feature, ...formula('0', max) } }], expectedRevisions: { [rule]: (await readNodeContentById(engine, rule)).view!.resource.revision } })
			} })
			if (approve) await h.approvals.approve(h.projectId, changeSet.id, { writeSequence: written.writeSequence, targetGeneration: written.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
			return written
		}
		const actions = async () => (await auditOf(h.projectId, changeSet.id)).map(entry => entry.action).filter(action => action.includes('merge'))
		return { h, id: changeSet.id, seen: changeSet.seen, waits, start, view, edit, actions }
	}
	const makeWaits = (h: Harness, merges: MergeService = h.merges): MergeWaits => createMergeWaits({ projects: async () => projects, changeSets: async () => store, changeSetService: () => h.service, merges: () => merges, retryMs: [1, 1] })
	/** 「算完後 merge」的那幾次（不算按的時候那一次）前 `times` 次先丟出 `code`。 */
	const failing = (h: Harness, code: 'merge.fetch_failed' | 'merge.push_rejected' | 'persistence.lock_busy', times: number) => {
		const tried: string[] = []
		const merges: MergeService = { ...h.merges, merge: async (...args) => {
			if (args[3]?.waitId === undefined) return h.merges.merge(...args)
			tried.push(args[3].waitId)
			if (tried.length <= times) throw code === 'persistence.lock_busy' ? new PersistenceError(code, 'not this time') : new MergeError(code, 'not this time')
			return h.merges.merge(...args)
		} }
		return { merges, tried }
	}
	const finish = async (waits: MergeWaits) => {
		held!.open()
		await waits.settled()
	}

	it('merges by itself once the checks are done, for the person who asked, also when the target branch moved meanwhile', async () => {
		const { h, id, waits, start, view, actions } = await setup()
		const before = remoteHead(h.remote)
		const started = await start()
		expect(started.merged).toBeUndefined()
		expect(started.changeSet.mergeWait).toMatchObject({ state: 'waiting', by: { accountId: h.admin.accountId }, stopped: null })
		// 再按一次不會多等一次；等的時候鎖和 git 鎖都拿得到，也還沒有 merge。
		expect((await start()).changeSet.mergeWait).toEqual(started.changeSet.mergeWait)
		await h.service.withChangeSetLock(h.projectId, id, async () => {})
		await h.gitLock.exclusive(h.projectId, async () => {})
		expect(remoteHead(h.remote)).toBe(before)
		pushToRemote(h.remote, workTree => writeFileSync(join(workTree, 'code.txt'), '別人的程式碼'))

		await finish(waits)
		expect(await view()).toMatchObject({ state: 'merged', mergeWait: null })
		expect(mergesOf(h.remote, id)).toHaveLength(1)
		expect(await actions()).toEqual(expect.arrayContaining(['change_set.merge_wait_started', 'change_set.merged']))
		expect((await actions()).filter(action => action.includes('wait'))).toEqual(['change_set.merge_wait_started'])
		expect((await auditOf(h.projectId, id)).find(entry => entry.action === 'change_set.merged')).toMatchObject({ actor: { accountId: h.admin.accountId } })
	}, GIT_HEAVY_MS)

	it('is cancelled when the content changes while it waits, even if the new content is approved', async () => {
		const { h, id, waits, start, view, edit, seen, actions } = await setup()
		await start()
		const written = await edit(true)
		expect((await view()).mergeWait).toMatchObject({ state: 'changed', stopped: null })
		await finish(waits)
		expect(await view()).toMatchObject({ state: 'open', mergeWait: { state: 'changed' } })
		expect(mergesOf(h.remote, id)).toEqual([])
		expect(await actions()).toContain('change_set.merge_wait_stopped')
		// 用舊的版本再按不行；看過新的再按就 merge。
		expect(await refusal(waits.start(h.projectId, id, seen, h.admin))).toMatchObject({ code: 'merge.changed' })
		const again = await waits.start(h.projectId, id, { writeSequence: written.writeSequence, targetGeneration: written.targetGeneration }, h.admin)
		await waits.settled()
		expect(again.merged ?? await view()).toBeTruthy()
		expect((await view()).state).toBe('merged')
	}, GIT_HEAVY_MS)

	it('can be asked for again for the new content right away, while the earlier one has not ended yet', async () => {
		const { h, id, waits, start, view, edit } = await setup()
		await start()
		const written = await edit(true)
		const again = await waits.start(h.projectId, id, { writeSequence: written.writeSequence, targetGeneration: written.targetGeneration }, h.admin)
		expect(again.changeSet.mergeWait).toMatchObject({ state: 'waiting' })
		await finish(waits)
		expect(await view()).toMatchObject({ state: 'merged', mergeWait: null })
		expect(mergesOf(h.remote, id)).toHaveLength(1)
	}, GIT_HEAVY_MS)

	it('is cancelled when the target changes, or when the sync before the merge finds content the server had not recorded', async () => {
		const { h, id, waits, start, view, seen } = await setup()
		await start()
		await store.retarget(h.projectId, id, 'release', { kind: 'system' })
		expect((await view()).mergeWait).toMatchObject({ state: 'changed' })
		await finish(waits)
		await store.retarget(h.projectId, id, 'main', { kind: 'system' })
		expect(mergesOf(h.remote, id)).toEqual([])

		// 崩潰留下、資料庫還沒記到的內容：merge 裡的同步才照 Git 改正，寫入序號那時才加一。
		const merges = h.makeMerges({ changeSetService: () => ({ ...h.service, syncHeld: async (...args) => {
			const synced = await h.service.syncHeld(...args)
			const record = (await store.get(h.projectId, id))!
			await store.recordRecovered(h.projectId, id, { expectedHead: record.headCommit, headCommit: record.headCommit, baseCommit: record.baseCommit, syncCount: record.syncCount, conflicts: [], reason: 'test' })
			return synced
		} }) })
		const current = (await store.get(h.projectId, id))!
		expect(await refusal(merges.merge(h.projectId, id, h.admin, { seen: { writeSequence: seen.writeSequence, targetGeneration: current.targetGeneration } }))).toMatchObject({ code: 'merge.changed' })
		expect(mergesOf(h.remote, id)).toEqual([])
	}, GIT_HEAVY_MS)

	it('tries again after a failure that has nothing to do with the content, and stops when it keeps failing', async () => {
		const { h, id, seen, view } = await setup()
		held!.open()
		held = holdClaims()
		const refusing = failing(h, 'merge.push_rejected', 1)
		const always = failing(h, 'merge.fetch_failed', 99)
		const twice = failing(h, 'persistence.lock_busy', 2)
		for (const [{ merges, tried }, times, code] of [[refusing, 1, 'merge.push_rejected'], [always, 3, 'merge.fetch_failed']] as const) {
			const waits = makeWaits(h, merges)
			await waits.start(h.projectId, id, seen, h.admin)
			await waits.settled()
			expect(tried).toHaveLength(times)
			expect((await view()).mergeWait).toMatchObject({ state: 'stopped', stopped: { code } })
		}
		const waits = makeWaits(h, twice.merges)
		await waits.start(h.projectId, id, seen, h.admin)
		await finish(waits)
		expect(twice.tried).toHaveLength(3)
		expect((await view()).state).toBe('merged')
	}, GIT_HEAVY_MS)

	it('goes on when it is asked for again after the reason it stopped could not be recorded', async () => {
		const { h, id, waits, start, view } = await setup('9')
		await start()
		const failure = vi.spyOn(store, 'stopMergeWait').mockRejectedValueOnce(new Error('database is locked'))
		try {
			await finish(waits)
			expect(failure).toHaveBeenCalledTimes(1)
			expect((await view()).mergeWait).toMatchObject({ state: 'waiting' })
			await start()
			await waits.settled()
			expect((await view()).mergeWait).toMatchObject({ state: 'stopped', stopped: { code: 'merge.restrictions' } })
			expect(mergesOf(h.remote, id)).toEqual([])
		}
		finally { failure.mockRestore() }
	}, GIT_HEAVY_MS)

	it('does not merge after it was cancelled, and only some people can cancel it', async () => {
		const { h, id, waits, start, view, actions } = await setup()
		await start()
		const reader = await account()
		await projects.addMember(h.projectId, { accountId: reader.accountId, roleIds: [] }, CLI)
		expect(await refusal(waits.cancel(h.projectId, id, reader))).toMatchObject({ code: 'auth.scope_denied' })
		expect(await refusal(waits.cancel(h.projectId, id, await account()))).toMatchObject({ code: 'project.not_found' })
		expect((await waits.cancel(h.projectId, id, h.admin)).mergeWait).toBeNull()
		await finish(waits)
		expect(await view()).toMatchObject({ state: 'open', mergeWait: null })
		expect(mergesOf(h.remote, id)).toEqual([])
		expect((await actions()).filter(action => action.includes('wait')).sort()).toEqual(['change_set.merge_wait_cancelled', 'change_set.merge_wait_started'])
	}, GIT_HEAVY_MS)

	it('stops with the reason when the checks find a new contradiction, and does not try again by itself', async () => {
		const { h, id, waits, start, view } = await setup('9')
		await start()
		await finish(waits)
		const stopped = (await view()).mergeWait!
		expect(stopped).toMatchObject({ state: 'stopped', stopped: { code: 'merge.restrictions' } })
		expect(stopped.stopped!.diagnostics.map(item => item.code)).toEqual(['merge.new_contradiction', 'formula.result_out_of_range'])
		expect(mergesOf(h.remote, id)).toEqual([])
		// 重啟也不再試；原因可以收起來。
		const restarted = makeWaits(h)
		await restarted.recoverOnStartup()
		await restarted.settled()
		expect((await view()).mergeWait).toEqual(stopped)
		expect((await restarted.cancel(h.projectId, id, h.admin)).mergeWait).toBeNull()
	}, GIT_HEAVY_MS)

	it('checks the approvals again when the checks are done', async () => {
		const { h, id, waits, start, view } = await setup()
		await start()
		await h.approvals.withdraw(h.projectId, id, h.admin)
		await finish(waits)
		const refused = (await view()).mergeWait!
		expect(refused).toMatchObject({ state: 'stopped', stopped: { code: 'merge.restrictions' } })
		expect(refused.stopped!.diagnostics.map(item => item.code)).toEqual(['merge.approvals', 'approval.category_unsatisfied'])
	}, GIT_HEAVY_MS)

	it('checks the permission of the person who asked again when the checks are done', async () => {
		const { h, id, waits, start, view } = await setup()
		const releaser = await account()
		const { id: mergerRole } = await projects.createRole(h.projectId, { name: '合併', permissions: ['changeset.merge'] }, CLI)
		await projects.addMember(h.projectId, { accountId: releaser.accountId, roleIds: [mergerRole] }, CLI)
		expect((await start(releaser)).changeSet.mergeWait).toMatchObject({ state: 'waiting', by: { accountId: releaser.accountId } })
		await projects.setMemberRoles(h.projectId, releaser.accountId, [], CLI)
		await finish(waits)
		expect((await view()).mergeWait).toMatchObject({ state: 'stopped', stopped: { code: 'auth.scope_denied' } })
		// 按的人沒有 merge 權限了，還是收得起自己按的。
		expect((await waits.cancel(h.projectId, id, releaser)).mergeWait).toBeNull()
		expect(mergesOf(h.remote, id)).toEqual([])
	}, GIT_HEAVY_MS)

	it('goes on waiting after the server restarts', async () => {
		const { h, id, waits, start, view } = await setup()
		await start()
		// 和 `closeServerRuntime` 同一個順序。
		waits.close()
		await h.merges.close()
		await waits.settled()
		expect((await view()).mergeWait).toMatchObject({ state: 'waiting' })
		const merges = h.makeMerges()
		h.holder.merges = merges
		const restarted = makeWaits(h, merges)
		await restarted.recoverOnStartup()
		expect((await view()).mergeWait).toMatchObject({ state: 'waiting' })
		await finish(restarted)
		expect((await view()).state).toBe('merged')
		expect(mergesOf(h.remote, id)).toHaveLength(1)
	}, GIT_HEAVY_MS)

	it('waits only when nothing else is missing, for someone signed in, and merges at once when the checks are already done', async () => {
		const { h, id, seen, waits, start, view } = await setup()
		const personal = await tokens.create(h.projectId, { name: 'CI', type: 'personal', expiresAt: Date.now() + 30 * DAY_MS, permissions: ['changeset.merge'] }, h.admin)
		const { identity } = await tokens.authenticate(personal.secret, h.projectId) as unknown as { identity: { tokenId: string } }
		expect(await refusal(start({ ...h.admin, via: { tokenId: identity.tokenId, projectId: h.projectId, type: 'personal' } } as unknown as ProjectActor))).toMatchObject({ code: 'merge.wait_needs_session' })
		await h.approvals.withdraw(h.projectId, id, h.admin)
		expect(await refusal(start())).toMatchObject({ code: 'merge.restrictions' })
		expect((await view()).mergeWait).toBeNull()
		await h.approvals.approve(h.projectId, id, { ...seen, roleIds: [h.settingsRole] }, h.admin)
		held!.open()
		await vi.waitFor(async () => {
			const done = await start()
			await waits.settled()
			expect(done.merged ?? (await view()).mergedCommit).toBeTruthy()
		}, { timeout: 20_000 })
		expect(await view()).toMatchObject({ state: 'merged', mergeWait: null })
	}, GIT_HEAVY_MS)
})
