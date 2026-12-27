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
// - 取消可以透過 token，包括 Agent token（D547 (8)）；開始不行。照擁有者判斷是不是按的人或建立者，token 自己至少要有一個分類的撰寫權限
//   或 `changeset.merge`，merge 權限也要 token 自己帶著；只能讀的、別人的、已撤銷的都不能取消。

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
	const makeWaits = (h: Harness, merges: MergeService = h.merges): MergeWaits => createMergeWaits({ projects: async () => projects, tokens: async () => tokens, changeSets: async () => store, changeSetService: () => h.service, merges: () => merges, retryMs: [1, 1] })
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
			await store.recordRecovered(h.projectId, id, { expectedHead: record.headCommit, headCommit: record.headCommit, baseCommit: record.baseCommit, syncCount: record.syncCount, conflicts: [], unknownWriters: false, reason: 'test' })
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

	type AccountActor = Extract<ProjectActor, { kind: 'account' }>
	/** `owner` 在這個專案的一個 token，和用它操作時的身分。 */
	async function tokenActor(h: Harness, owner: AccountActor, type: 'agent' | 'personal', permissions: readonly string[]) {
		const created = await tokens.create(h.projectId, { name: 'T', type, expiresAt: Date.now() + 30 * DAY_MS, permissions }, owner)
		return { id: created.token.id, actor: { ...owner, via: { tokenId: created.token.id, projectId: h.projectId, permissions } } as unknown as AccountActor }
	}
	async function memberWith(h: Harness, permissions: readonly string[]) {
		const actor = await account()
		const role = await projects.createRole(h.projectId, { name: `R ${actor.accountId.slice(-6)}`, permissions }, CLI)
		await projects.addMember(h.projectId, { accountId: actor.accountId, roleIds: [role.id] }, CLI)
		return actor
	}

	it('can be cancelled with an Agent token of the person who asked, but not started with one (D547)', async () => {
		const { h, id, waits, start, view, actions } = await setup()
		const asker = await memberWith(h, ['changeset.merge', 'topic.write'])
		const agent = await tokenActor(h, asker, 'agent', ['topic.write'])
		expect(await refusal(start(agent.actor))).toMatchObject({ code: 'merge.wait_needs_session' })
		expect((await start(asker)).changeSet.mergeWait).toMatchObject({ state: 'waiting', by: { accountId: asker.accountId } })
		// Agent token 不能帶 merge 權限，擁有者也不是建立者：照「按的人」判斷。
		expect((await waits.cancel(h.projectId, id, agent.actor)).mergeWait).toBeNull()
		await finish(waits)
		expect(await view()).toMatchObject({ state: 'open', mergeWait: null })
		expect(mergesOf(h.remote, id)).toEqual([])
		expect((await actions()).filter(action => action.includes('wait')).sort()).toEqual(['change_set.merge_wait_cancelled', 'change_set.merge_wait_started'])
		expect((await auditOf(h.projectId, id)).find(entry => entry.action === 'change_set.merge_wait_cancelled')).toMatchObject({ actor: { accountId: asker.accountId, token: { id: agent.id, type: 'agent' } } })
	}, GIT_HEAVY_MS)

	it('refuses to cancel with a token that only reads, a token of someone else, or a revoked one (D547)', async () => {
		const { h, id, waits, start, view } = await setup()
		const merger = await memberWith(h, ['changeset.merge', 'topic.write'])
		const writer = await memberWith(h, ['topic.write'])
		await start()
		const cancel = (actor: ProjectActor) => refusal(waits.cancel(h.projectId, id, actor))
		// 擁有者是按的人和建立者，但 token 只能讀；帶核准權限也不算。
		expect(await cancel((await tokenActor(h, h.admin, 'agent', [])).actor)).toMatchObject({ code: 'auth.scope_denied', requiredKeys: expect.arrayContaining(['semantic.write', 'changeset.merge']) })
		expect(await cancel((await tokenActor(h, h.admin, 'personal', ['semantic.approve'])).actor)).toMatchObject({ code: 'auth.scope_denied' })
		// 別人的 Agent token；擁有者有 merge 權限、token 自己沒帶著時也不算（D545 (2)）。
		expect(await cancel((await tokenActor(h, writer, 'agent', ['topic.write'])).actor)).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		expect(await cancel((await tokenActor(h, merger, 'agent', ['topic.write'])).actor)).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		expect(await cancel((await tokenActor(h, merger, 'personal', ['topic.write'])).actor)).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['changeset.merge'] })
		const revoked = await tokenActor(h, h.admin, 'agent', ['semantic.write'])
		await tokens.revoke(h.projectId, revoked.id, h.admin)
		expect(await cancel(revoked.actor)).toMatchObject({ code: 'project.not_found' })
		expect((await view()).mergeWait).toMatchObject({ state: 'waiting' })
		// 自己帶著 merge 權限的個人 token 可以，不必是按的人。
		expect((await waits.cancel(h.projectId, id, (await tokenActor(h, merger, 'personal', ['changeset.merge'])).actor)).mergeWait).toBeNull()
	}, GIT_HEAVY_MS)

	it('refuses to cancel with a token revoked while the cancellation waited for the change set (D547)', async () => {
		const { h, id, waits, start, view } = await setup()
		await start()
		const agent = await tokenActor(h, h.admin, 'agent', ['semantic.write'])
		let cancelling: Promise<unknown> | undefined
		await h.service.withChangeSetLock(h.projectId, id, async () => {
			cancelling = refusal(waits.cancel(h.projectId, id, agent.actor))
			await new Promise(resolve => setTimeout(resolve, 200))
			await tokens.revoke(h.projectId, agent.id, h.admin)
		})
		expect(await cancelling).toMatchObject({ code: 'project.not_found' })
		expect((await view()).mergeWait).toMatchObject({ state: 'waiting' })
	}, GIT_HEAVY_MS)

	it('gives one consistent answer when it is cancelled with a token while the merge runs (D547)', async () => {
		const { h, id, seen } = await setup()
		const agent = await tokenActor(h, h.admin, 'agent', ['semantic.write'])
		// 等待裡的那次 merge 一開始就取消：merge 還沒拿到鎖時取消先成立，拿到之後取消等它做完。等 `start` 回應之後才開始這一次：回應是當下的狀態，
		// 先取消了就會是沒有在等。
		const answers: Promise<unknown>[] = []
		let responded = () => {}
		const response = new Promise<void>((resolve) => { responded = resolve })
		const merges: MergeService = { ...h.merges, merge: async (...args) => {
			if (args[3]?.waitId === undefined) return h.merges.merge(...args)
			await response
			const merging = h.merges.merge(...args)
			answers.push(waits.cancel(h.projectId, id, agent.actor).then(() => 'cancelled', (error: { code?: string }) => error.code))
			return merging
		} }
		const waits = makeWaits(h, merges)
		expect((await waits.start(h.projectId, id, seen, h.admin)).changeSet.mergeWait).toMatchObject({ state: 'waiting' })
		responded()
		await finish(waits)
		expect(answers).toHaveLength(1)
		const [answer] = await Promise.all(answers)
		const after = await h.service.get(h.projectId, id, h.admin)
		expect({ answer, state: after.state, merges: mergesOf(h.remote, id).length, wait: after.mergeWait }).toEqual(answer === 'cancelled'
			? { answer, state: 'open', merges: 0, wait: null }
			: { answer: 'change_set.closed', state: 'merged', merges: 1, wait: null })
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
