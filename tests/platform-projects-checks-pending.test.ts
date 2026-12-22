import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import type { ChangeSetStore } from '../src/platform/change-sets/store'
import { MergeError } from '../src/platform/change-sets/merge'
import type { ProjectService } from '../src/platform/projects/service'
import type { FileNativePersistence } from '../src/persistence/file-native'
import { applySemanticBatch, type SemanticBatchInput } from '../src/platform/semantic/batch'
import { readNodeContentById } from '../src/platform/semantic/reads'
import { projectErrorReply } from '../src/server/project-error-body'
import { createClaimTracker, type ClaimTracker } from '../src/server/projects/claim-tracker'
import type { MergeServiceOptions } from '../src/server/projects/merge'
import { createWorkspaceValidationService } from '../src/server/projects/workspace-validation'
import { holdClaims, reads, type HeldClaims } from './support/claims'
import { TEST_DATABASE_KINDS } from './support/database'
import { useSlicedClaims } from './support/expressions'
import { git } from './support/git'
import { CLI, GIT_HEAVY_MS, pushToRemote, remoteHead, useMergeSuite, type Harness } from './support/merge-suite'

// 還沒算完的主張（D499，組 0a-2）。驗收（docs/plan/phase-1.md「0a-2」、research/logic-extension §1.5、§1.6）：
// - merge 影響到的主張沒有結果時不執行，回 `checksPending` 和還剩幾個，不佔著鎖、佇列和寫入閘門；算完再 merge 時照當時的內容重新檢查。
// - worker 沒有結果是另一個代碼；目標分支上每次都讓 worker 死掉的主張不擋不相干的 merge，也不擋修掉它的 merge，但新造成的已知矛盾照樣擋。
// - validate 馬上回目前有的，講明哪些還沒有結果；`wait` 等到算完或到時間。
// - 變更集又寫入、放棄時，沒有人在等的舊內容不再算；重開之後重新排隊。

vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

/** 一條 Rule：名稱是 `key` 的公式是數量加 `plus`，宣告的上限是 `max`。數量是 0 到 9，所以 `9 + plus > max` 時有反例。 */
const formula = (key: string, plus: string, max: string) => ({ statement: `${key} 的說明。`, expression: { formulas: { [key]: { type: { type: 'integer', min: '0', max }, expression: { op: 'add', args: [{ noun: 'count' }, { literal: { type: 'integer', value: plus } }] } } } } })
const OUT_OF_RANGE = 'formula.result_out_of_range'

describe.each(TEST_DATABASE_KINDS)('claims without a result on %s', (kind) => {
	const { state, refusal, auditOf, harness, approvedChangeSet } = useMergeSuite(kind)
	let projects: ProjectService
	let store: ChangeSetStore
	beforeAll(() => { ({ projects, store } = state()) })

	/** 在一個變更集裡寫的一批；改寫時照那時讀到的 revision。 */
	type Batch = (engine: FileNativePersistence) => Promise<SemanticBatchInput>
	type Setup = Readonly<{ h: Harness; feature: string; batch: (input: Batch) => Promise<Readonly<{ id: string; aliases: Readonly<Record<string, string>> }>>; edit: (id: string, input: Batch) => Promise<void>; tracker: () => ClaimTracker }>

	/** 目標分支上有名詞和 Feature 的專案；`batch` 開一個核准好的變更集寫一批，`edit` 在開著的變更集再寫一批並重新核准。 */
	async function setup(options: Readonly<{ merge?: Partial<MergeServiceOptions>; track?: boolean }> = {}): Promise<Setup> {
		const holder: { tracker?: ClaimTracker } = {}
		const h = await harness({
			merge: { checksGraceMs: 0, ...options.merge },
			...(options.track ? { changeSets: { afterWrite: async (projectId, id) => holder.tracker!.changed(projectId, id), afterRemoved: id => holder.tracker!.closed(id) } } : {}),
		})
		holder.tracker = createClaimTracker({ changeSets: async () => store, changeSetService: () => h.service })
		const role = (await projects.listRoles(h.projectId, CLI)).find(item => item.id === h.settingsRole)!
		await projects.updateRole(h.projectId, h.settingsRole, { permissions: [...role.permissions, 'semantic.write', 'semantic.approve'] }, CLI)
		const batch = async (input: Batch) => {
			let aliases: Readonly<Record<string, string>> = {}
			const changeSet = await approvedChangeSet(h, { title: '公式', write: async (engine) => { ({ aliases } = await applySemanticBatch(engine, await input(engine))) } })
			return { id: changeSet.id, aliases }
		}
		const edit = async (id: string, input: Batch) => {
			const { changeSet } = await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: async (engine) => { await applySemanticBatch(engine, await input(engine)) } })
			await h.approvals.approve(h.projectId, id, { writeSequence: changeSet.writeSequence, targetGeneration: changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		}
		const seeded = await batch(async () => ({ operations: [
			{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
		] }))
		await h.merges.merge(h.projectId, seeded.id, h.admin)
		return { h, feature: seeded.aliases['tmp:f']!, batch, edit, tracker: () => holder.tracker! }
	}

	const rewritten = (feature: string, rule: string, key: string, plus: string, max: string): Batch => async engine => ({
		operations: [{ op: 'update', id: rule, data: { parent: feature, ...formula(key, plus, max) } }],
		expectedRevisions: { [rule]: (await readNodeContentById(engine, rule)).view!.resource.revision },
	})
	const added = (feature: string, key: string, plus: string, max: string): Batch => async () => ({ operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: feature, ...formula(key, plus, max) } }] })
	const merge = (h: Harness, id: string) => h.merges.merge(h.projectId, id, h.admin)
	const pendingOf = async (h: Harness, id: string) => await refusal(merge(h, id)) as MergeError

	/** 主張在背景算完要一點時間：再按一次 merge，直到得到預期的結果。 */
	const mergeWhenChecked = (h: Harness, id: string) => vi.waitFor(async () => expect((await merge(h, id)).changeSet.state).toBe('merged'), { timeout: 20_000 })
	const refusedWith = (h: Harness, id: string, code: string) => vi.waitFor(async () => {
		const refused = await pendingOf(h, id)
		expect(refused.code).toBe(code)
		return refused
	}, { timeout: 20_000 })

	async function withClaims<T>(claims: HeldClaims, run: () => Promise<T>): Promise<T> {
		try { return await run() }
		finally {
			claims.open()
			useSlicedClaims()
		}
	}

	it('refuses with checksPending while an affected claim is unfinished, holds nothing meanwhile, and merges when it is done', async () => {
		const { h, feature, batch } = await setup()
		const changeSet = await batch(added(feature, 'next', '1', '10'))
		const other = await approvedChangeSet(h)
		const before = remoteHead(h.remote)
		const claims = holdClaims()
		await withClaims(claims, async () => {
			const refused = await pendingOf(h, changeSet.id)
			expect(refused).toBeInstanceOf(MergeError)
			expect(refused).toMatchObject({ code: 'merge.checks_pending', checksPending: { remaining: 1 } })
			expect(projectErrorReply(refused)).toMatchObject({ status: 409, body: { code: 'merge.checks_pending', checksPending: { remaining: 1 } } })
			expect(remoteHead(h.remote)).toBe(before)
			expect(claims.waiting()).toHaveLength(1)
			// 內容沒有問題，不算退回。
			expect((await auditOf(h.projectId, changeSet.id)).map(entry => entry.action).filter(action => action.includes('refused'))).toEqual([])
			// 還在算的時候：再按一次還是同一個答案、不重算；同一個目標分支上別的變更集照常 merge，git 鎖拿得到獨占。
			expect(await pendingOf(h, changeSet.id)).toMatchObject({ code: 'merge.checks_pending' })
			await h.gitLock.exclusive(h.projectId, async () => {})
			expect((await merge(h, other.id)).changeSet.state).toBe('merged')
			expect(claims.started).toHaveLength(1)
			claims.release()
			await mergeWhenChecked(h, changeSet.id)
			expect(claims.started).toHaveLength(1)
		})
	}, GIT_HEAVY_MS)

	it('checks the content again when it is merged later: a contradiction found meanwhile blocks, and so does nothing once it is fixed', async () => {
		const { h, feature, batch, edit } = await setup()
		const changeSet = await batch(added(feature, 'next', '1', '9'))
		const rule = changeSet.aliases['tmp:r']!
		const claims = holdClaims()
		await withClaims(claims, async () => {
			expect(await pendingOf(h, changeSet.id)).toMatchObject({ code: 'merge.checks_pending' })
			claims.open()
			await refusedWith(h, changeSet.id, 'merge.restrictions')
			expect((await pendingOf(h, changeSet.id)).diagnostics.map(item => item.code)).toEqual(['merge.new_contradiction', OUT_OF_RANGE])
			await edit(changeSet.id, rewritten(feature, rule, 'next', '1', '10'))
			await mergeWhenChecked(h, changeSet.id)
		})
	}, GIT_HEAVY_MS)

	it('waits a moment outside the locks and merges in one call when the claims finish in time', async () => {
		const { h, feature, batch } = await setup({ merge: { checksGraceMs: 30_000 } })
		const changeSet = await batch(added(feature, 'next', '1', '10'))
		const claims = holdClaims()
		await withClaims(claims, async () => {
			const merging = merge(h, changeSet.id)
			await vi.waitFor(() => expect(claims.waiting()).toHaveLength(1), { timeout: 20_000 })
			// 等的時候沒有佔著變更集的鎖、寫入閘門和 git 鎖。
			await h.service.withChangeSetLock(h.projectId, changeSet.id, async () => {})
			await h.gitLock.exclusive(h.projectId, async () => {})
			// 目標分支這時前進：推的是同步到新的目標分支之後、重新檢查過的內容。
			const moved = pushToRemote(h.remote, () => {})
			claims.release()
			expect(git(h.remote.path, 'rev-parse', `${(await merging).commit}^@`).trim()).toBe(moved)
		})
	}, GIT_HEAVY_MS)

	it('says that a claim has no result with its own code, tries it again, and merges once it has one', async () => {
		const { h, feature, batch } = await setup()
		const changeSet = await batch(added(feature, 'next', '1', '10'))
		const before = remoteHead(h.remote)
		let dead = true
		const claims = holdClaims({ open: true, dies: () => dead })
		await withClaims(claims, async () => {
			const refused = await refusedWith(h, changeSet.id, 'merge.checks_unavailable')
			expect(refused.checksPending).toBeUndefined()
			expect(refused.diagnostics.map(item => [item.code, item.path])).toEqual([['merge.checks_unavailable', '/'], ['validation.check_unavailable', expect.stringMatching(/^\/expression\/formulas\//u)]])
			expect(remoteHead(h.remote)).toBe(before)
			dead = false
			await mergeWhenChecked(h, changeSet.id)
		})
	}, GIT_HEAVY_MS)

	it('does not let a claim on the target branch that always kills the worker stop other merges, nor the one that repairs it, but still stops a new contradiction', async () => {
		const { h, feature, batch, edit } = await setup()
		const deadly = await batch(added(feature, 'deadly', '1', '10'))
		await mergeWhenChecked(h, deadly.id)
		const rule = deadly.aliases['tmp:r']!
		const other = await batch(added(feature, 'fine', '1', '10'))
		const repair = await batch(rewritten(feature, rule, 'deadly', '3', '12'))
		const claims = holdClaims({ open: true, dies: job => reads('deadly')(job) && (reads('"1"')(job) || reads('"3"')(job)) })
		await withClaims(claims, async () => {
			// 不相干的：目標分支上的那個主張照樣沒有結果，不擋。
			await mergeWhenChecked(h, other.id)
			// 改過之後還是讓 worker 死掉：不知道有沒有矛盾，不能 merge。
			await refusedWith(h, repair.id, 'merge.checks_unavailable')
			// 改到算得出來、但有矛盾：目標分支上那個主張沒有結果，當成新造成的，擋。
			await edit(repair.id, rewritten(feature, rule, 'deadly', '2', '10'))
			await refusedWith(h, repair.id, 'merge.restrictions')
			expect((await pendingOf(h, repair.id)).diagnostics.map(item => item.code)).toEqual(['merge.new_contradiction', OUT_OF_RANGE])
			// 改好了：能 merge。
			await edit(repair.id, rewritten(feature, rule, 'deadly', '2', '11'))
			await mergeWhenChecked(h, repair.id)
		})
	}, GIT_HEAVY_MS)

	it('does not call a contradiction new before the target branch has been checked', async () => {
		const { h, feature, batch } = await setup()
		// 目標分支上本來就有的矛盾（別的專案流程帶進來的）：豁免的規則不在這裡測，直接讓驗證沒有檢查。
		const contradicting = await batch(added(feature, 'next', '1', '8'))
		const claims = holdClaims({ open: true })
		const rule = contradicting.aliases['tmp:r']!
		await withClaims(claims, async () => {
			await refusedWith(h, contradicting.id, 'merge.restrictions')
		})
		await pushRule(h, contradicting.id, rule)
		const changed = await batch(rewritten(feature, rule, 'next', '2', '8'))
		const both = holdClaims()
		await withClaims(both, async () => {
			expect(await pendingOf(h, changed.id)).toMatchObject({ checksPending: { remaining: 1 } })
			// 變更集那一邊先算完：有矛盾，但目標分支上同一個位置的還不知道。
			both.release()
			await vi.waitFor(() => expect(both.started).toHaveLength(1))
			await vi.waitFor(async () => {
				expect(await pendingOf(h, changed.id)).toMatchObject({ code: 'merge.checks_pending', checksPending: { remaining: 1 } })
				expect(both.started).toHaveLength(2)
			}, { timeout: 20_000 })
			both.release()
			await mergeWhenChecked(h, changed.id)
		})
	}, GIT_HEAVY_MS)

	/** 把變更集裡的 Rule 檔直接 push 到目標分支（繞過 specdesk），目標分支上就有同樣的矛盾。 */
	async function pushRule(h: Harness, changeSetId: string, rule: string): Promise<void> {
		const head = (await store.get(h.projectId, changeSetId))!.headCommit
		const file = `.specdesk/semantic/rules/${rule}.json`
		const content = git(h.clone, 'show', `${head}:${file}`)
		pushToRemote(h.remote, (workTree) => {
			mkdirSync(join(workTree, '.specdesk/semantic/rules'), { recursive: true })
			writeFileSync(join(workTree, file), content)
		})
		await h.service.abandon(h.projectId, changeSetId, h.admin)
		await h.fetcher.fetchNow(h.projectId)
	}

	it('validates at once with what is known, names every claim without a result, and waits when it is asked to', async () => {
		const { h, feature, batch, edit } = await setup()
		const changeSet = await batch(added(feature, 'next', '1', '9'))
		const rule = changeSet.aliases['tmp:r']!
		const service = createWorkspaceValidationService({ changeSets: () => h.service, waitMs: 20_000 })
		const validate = (wait?: boolean, using = service) => using.validate(h.projectId, changeSet.id, h.admin, wait === undefined ? {} : { wait })
		const claims = holdClaims()
		await withClaims(claims, async () => {
			const first = await validate()
			expect(first.diagnostics.filter(item => item.code === OUT_OF_RANGE)).toEqual([])
			expect(first.checks).toMatchObject({ complete: false, total: 1, done: 0, queued: 1, unavailable: 0, skipped: 0, open: [{ node: rule, claim: 'definition', state: 'queued', path: expect.stringMatching(/^\/expression\/formulas\//u), resource: { kind: 'rule', id: rule, title: 'next 的說明。' } }] })
			expect((await validate()).checks).toMatchObject({ complete: false, running: 1, queued: 0 })
			// 等到這次呼叫的上限：還是照實說沒算完。
			expect((await validate(true, createWorkspaceValidationService({ changeSets: () => h.service, waitMs: 20 }))).checks).toMatchObject({ complete: false, running: 1 })
			const waiting = validate(true)
			claims.release()
			const done = await waiting
			expect(done.checks).toEqual({ complete: true, total: 1, done: 1, running: 0, queued: 0, unavailable: 0, skipped: 0, open: [] })
			expect(done.diagnostics.map(item => item.code)).toContain(OUT_OF_RANGE)
			// 等的時候又寫入：回的是現在的內容，舊的不再算。
			await edit(changeSet.id, rewritten(feature, rule, 'second', '2', '9'))
			const later = validate(true)
			await vi.waitFor(() => expect(claims.waiting()).toHaveLength(1))
			await edit(changeSet.id, rewritten(feature, rule, 'third', '1', '10'))
			claims.open()
			const last = await later
			expect(last.checks.complete).toBe(true)
			expect(last.diagnostics.filter(item => item.code === OUT_OF_RANGE)).toEqual([])
		})
	}, GIT_HEAVY_MS)

	it('says in validate that a claim has no result, and tries it again only when it waits', async () => {
		const { h, feature, batch } = await setup()
		const changeSet = await batch(added(feature, 'next', '1', '9'))
		const service = createWorkspaceValidationService({ changeSets: () => h.service, waitMs: 20_000 })
		let dead = true
		const claims = holdClaims({ open: true, dies: () => dead })
		await withClaims(claims, async () => {
			const given = await service.validate(h.projectId, changeSet.id, h.admin, { wait: true })
			expect(given.checks).toMatchObject({ complete: false, unavailable: 1, open: [{ state: 'unavailable' }] })
			expect(claims.started).toHaveLength(1)
			dead = false
			expect((await service.validate(h.projectId, changeSet.id, h.admin)).checks).toMatchObject({ complete: false, unavailable: 1 })
			expect(claims.started).toHaveLength(1)
			const again = await service.validate(h.projectId, changeSet.id, h.admin, { wait: true })
			expect(again.checks.complete).toBe(true)
			expect(again.diagnostics.map(item => item.code)).toContain(OUT_OF_RANGE)
		})
	}, GIT_HEAVY_MS)

	it('checks a change set in the background after a write, stops what a later write or closing it makes useless, and queues it again after a restart', async () => {
		const { h, feature, batch, edit, tracker } = await setup({ track: true })
		const claims = holdClaims()
		await withClaims(claims, async () => {
			const changeSet = await batch(added(feature, 'first', '1', '10'))
			const rule = changeSet.aliases['tmp:r']!
			await vi.waitFor(() => expect(claims.waiting().map(reads('first'))).toEqual([true]))
			await edit(changeSet.id, rewritten(feature, rule, 'second', '1', '10'))
			await vi.waitFor(() => expect(claims.waiting().map(reads('second'))).toEqual([true]))
			expect(claims.aborted.map(reads('first'))).toEqual([true])
			// 重開：結果和排隊都沒有了，開啟中的變更集重新排隊。
			const restarted = holdClaims()
			await tracker().recoverOnStartup()
			expect(restarted.waiting().map(reads('second'))).toEqual([true])
			tracker().forgetProject('another project')
			expect(restarted.waiting()).toHaveLength(1)
			tracker().forgetProject(h.projectId)
			expect(restarted.waiting()).toEqual([])
			tracker().changed(h.projectId, changeSet.id)
			await tracker().settled()
			expect(restarted.waiting()).toHaveLength(1)
			await h.service.abandon(h.projectId, changeSet.id, h.admin)
			expect(restarted.waiting()).toEqual([])
			expect(restarted.aborted).toHaveLength(2)
		})
	}, GIT_HEAVY_MS)
})
