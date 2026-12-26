import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import type { ChangeSetStore } from '../src/platform/change-sets/store'
import { MergeError } from '../src/platform/change-sets/merge'
import type { ProjectService } from '../src/platform/projects/service'
import { claimDiagnostics } from '../src/platform/derived-index/validate'
import { claimGate } from '../src/platform/semantic/claim-plan'
import { claimOwners, requestClaims } from '../src/platform/semantic/claim-runner'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { sourceOwner } from '../src/server/projects/claim-owners'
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

	// 封存和關機說「沒有 merge 在進行」之後，不能再 push（D185）。
	it.each(['archive', 'close'] as const)('stops a merge that waits for its claims when the project is archived or the server closes (%s), and pushes nothing afterwards', async (how) => {
		const { h, feature, batch } = await setup({ merge: { checksGraceMs: 60_000 } })
		const changeSet = await batch(added(feature, 'next', '1', '10'))
		const before = remoteHead(h.remote)
		const claims = holdClaims()
		await withClaims(claims, async () => {
			const refused = pendingOf(h, changeSet.id)
			await vi.waitFor(() => expect(claims.waiting()).toHaveLength(1), { timeout: 20_000 })
			if (how === 'archive') {
				h.merges.stopMerges(h.projectId)
				await h.merges.drainMergeQueue(h.projectId)
			}
			else await h.merges.close()
			// 不等主張算完就停。
			expect(await refused).toMatchObject({ code: 'merge.stopped' })
			expect(claims.waiting()).toHaveLength(1)
			claims.open()
			expect(remoteHead(h.remote)).toBe(before)
			if (how === 'close') return
			// 封存沒有完成、又開始接受 merge：照常。
			h.merges.resumeMerges(h.projectId)
			await mergeWhenChecked(h, changeSet.id)
		})
	}, GIT_HEAVY_MS)

	it('does not even start to wait when the merges were stopped during the round', async () => {
		let during: (() => void) | undefined
		const { h, feature, batch } = await setup({ merge: { checksGraceMs: 60_000, reviewBlockers: async () => {
			during?.()
			return []
		} } })
		const changeSet = await batch(added(feature, 'next', '1', '10'))
		const before = remoteHead(h.remote)
		const claims = holdClaims()
		await withClaims(claims, async () => {
			// 第一輪還在做時停止：封存等這一輪做完，之後就當成沒有 merge 在進行。
			let drained: Promise<void> | undefined
			during = () => {
				h.merges.stopMerges(h.projectId)
				drained = h.merges.drainMergeQueue(h.projectId)
			}
			expect(await pendingOf(h, changeSet.id)).toMatchObject({ code: 'merge.stopped' })
			await drained
			expect(claims.waiting()).toHaveLength(1)
			expect(remoteHead(h.remote)).toBe(before)
		})
	}, GIT_HEAVY_MS)

	it('counts the wait from when the locks are let go, not the time the first round took', async () => {
		let slow = true
		const { h, feature, batch } = await setup({ merge: { checksGraceMs: 2000, reviewBlockers: async () => {
			// 第一輪本身就比等的上限久。
			if (slow) await new Promise(resolve => setTimeout(resolve, 2500))
			slow = false
			return []
		} } })
		slow = false
		const changeSet = await batch(added(feature, 'next', '1', '10'))
		slow = true
		const claims = holdClaims()
		await withClaims(claims, async () => {
			const merging = merge(h, changeSet.id)
			await vi.waitFor(() => expect(slow).toBe(false), { timeout: 20_000 })
			await vi.waitFor(() => expect(claims.waiting()).toHaveLength(1), { timeout: 20_000 })
			claims.open()
			expect((await merging).changeSet.state).toBe('merged')
		})
	}, GIT_HEAVY_MS)

	it('lists the unfinished claims next to the other restrictions, so they are not a surprise on the next attempt', async () => {
		const { h, feature } = await setup()
		const changeSet = await approvedChangeSet(h, { approve: false, write: async (engine) => { await applySemanticBatch(engine, await added(feature, 'next', '1', '10')(engine)) } })
		const claims = holdClaims()
		await withClaims(claims, async () => {
			const refused = await pendingOf(h, changeSet.id)
			expect(refused.code).toBe('merge.restrictions')
			expect(refused.diagnostics.map(item => item.code)).toEqual(['merge.approvals', 'approval.category_unsatisfied', 'merge.checks_pending'])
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
			// 先把反例（數量 7）拿到目標分支重放（D505）：那裡是 8，沒有超出，所以再等目標分支自己的結果；它在同一個位置有別的反例，就不是新的。
			expect(both.started[1]!.subject.kind).toBe('replay')
			both.release()
			await vi.waitFor(async () => {
				expect(await pendingOf(h, changed.id)).toMatchObject({ code: 'merge.checks_pending', checksPending: { remaining: 1 } })
				expect(both.started.map(job => job.subject.kind)).toEqual(['definition', 'replay', 'definition'])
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

	it('says in validate how many claims of the base are unfinished, because preExisting may be missing until then', async () => {
		const { h, feature, batch } = await setup()
		const first = await batch(added(feature, 'next', '1', '10'))
		await mergeWhenChecked(h, first.id)
		const changeSet = await batch(rewritten(feature, first.aliases['tmp:r']!, 'next', '2', '11'))
		const service = createWorkspaceValidationService({ changeSets: () => h.service })
		const claims = holdClaims()
		await withClaims(claims, async () => {
			expect((await service.validate(h.projectId, changeSet.id, h.admin)).checks).toMatchObject({ complete: false, total: 1, baseOpen: 1 })
			claims.release(reads('"11"'))
			await vi.waitFor(async () => expect((await service.validate(h.projectId, changeSet.id, h.admin)).checks).toMatchObject({ complete: true, baseOpen: 1 }), { timeout: 20_000 })
			claims.open()
			await vi.waitFor(async () => expect((await service.validate(h.projectId, changeSet.id, h.admin)).checks).not.toHaveProperty('baseOpen'), { timeout: 20_000 })
			expect(claimOwners()).toEqual([])
		})
	}, GIT_HEAVY_MS)

	// `mergeBlocked` 和 `blocksMerge`（22 §3、D472）：說的要和 merge 真的會因為內容拒絕的一樣，還不知道時是 null，不是 false。
	const blockingOf = (report: Readonly<{ diagnostics: readonly Readonly<{ code: string; node?: string; path: string; blocksMerge?: true }>[] }>) => report.diagnostics.filter(item => item.blocksMerge).map(item => [item.code, item.node, item.path])
	const validator = (h: Harness, waitMs = 20_000) => createWorkspaceValidationService({ changeSets: () => h.service, waitMs, merges: () => h.merges })

	/** merge 因為內容拒絕時列出的那幾筆，寫法和 {@link blockingOf} 相同。 */
	const refusedFor = async (h: Harness, id: string) => (await refusedWith(h, id, 'merge.restrictions')).diagnostics.filter(item => !item.code.startsWith('merge.')).map(item => [item.code, (item as { node?: string }).node, item.path])

	// merge 拒絕的是同一筆：`platform-projects-merge-content-restrictions.test.ts` 對照過；`mergeBlocked` 是 false 之後真的 merge 得了：下面幾個測試。
	it('says blocked by a new contradiction, and not once it is fixed (22 §3, D472)', async () => {
		const { h, feature, batch, edit } = await setup()
		const validate = (id: string) => validator(h).validate(h.projectId, id, h.admin, { wait: true })
		const changeSet = await batch(added(feature, 'next', '1', '9'))
		const rule = changeSet.aliases['tmp:r']!
		const contradicting = await validate(changeSet.id)
		expect(contradicting).toMatchObject({ mergeBlocked: true, summary: { errors: 0 }, checks: { complete: true } })
		expect(contradicting.checks).not.toHaveProperty('mergeOpen')
		expect(blockingOf(contradicting)).toEqual([[OUT_OF_RANGE, rule, expect.stringMatching(/^\/expression\/formulas\//u)]])
		expect(contradicting.diagnostics.find(item => item.blocksMerge)).toMatchObject({ level: 'advisory', kind: 'knownContradiction' })
		await edit(changeSet.id, rewritten(feature, rule, 'next', '1', '10'))
		expect(await validate(changeSet.id)).toMatchObject({ mergeBlocked: false })
	}, GIT_HEAVY_MS)

	it('says the same about a value the system can never pick: not known while it is checked, then blocked (D524)', async () => {
		const { h, feature, batch } = await setup()
		const changeSet = await batch(async () => ({ operations: [
			{ op: 'create', kind: 'noun', data: { key: 'picked', title: '挑的', definition: '挑的。', type: { type: 'integer', min: '0', max: '9' } } },
			{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'pick', title: '挑', outcomes: [{ key: 'done', code: 'DONE', title: '好了', kind: 'success', choices: ['picked'] }] } },
			{ op: 'create', kind: 'rule', data: { parent: feature, statement: '比數量大。', anchors: [{ operationId: 'pick', kind: 'choice', outcome: 'done', predicate: 'above' }], expression: { predicates: { above: { predicate: { op: 'gt', args: [{ noun: 'picked' }, { noun: 'count' }] } } } } } },
		] }))
		const validate = (wait: boolean) => validator(h).validate(h.projectId, changeSet.id, h.admin, { wait })
		const claims = holdClaims()
		await withClaims(claims, async () => {
			// Rule 的 Predicate 和挑不挑得到。
			expect(await validate(false)).toMatchObject({ mergeBlocked: null, checks: { complete: false, mergeOpen: 2 } })
			expect(await pendingOf(h, changeSet.id)).toMatchObject({ code: 'merge.checks_pending' })
			// 只剩挑不挑得到還沒算完時，還是不知道。
			claims.release(job => job.subject.kind !== 'choice')
			await vi.waitFor(async () => expect(await validate(false)).toMatchObject({ mergeBlocked: null, checks: { complete: false, mergeOpen: 1 } }), { timeout: 20_000 })
			claims.open()
			const found = await validate(true)
			expect(found).toMatchObject({ mergeBlocked: true, summary: { errors: 0 }, checks: { complete: true } })
			expect(found.checks).not.toHaveProperty('mergeOpen')
			expect(blockingOf(found)).toEqual([['operation.choice_impossible', changeSet.aliases['tmp:op'], '/outcomes/0/choices']])
			expect(await refusedFor(h, changeSet.id)).toEqual(blockingOf(found))
		})
	}, GIT_HEAVY_MS)

	it('says blocked by an error with the same diagnostics the merge refuses with (22 §3, D110)', async () => {
		const { h, batch } = await setup()
		const missing = '01890a5d-ac96-774b-bcce-b302099a8057'
		const broken = await batch(async () => ({ operations: [{ op: 'create', kind: 'scenario', data: { title: '示範', when: ['做'], then: ['看到'], demonstrates: [missing] } }] }))
		const error = await validator(h).validate(h.projectId, broken.id, h.admin, { wait: true })
		expect(error).toMatchObject({ mergeBlocked: true, summary: { errors: 1 } })
		expect(blockingOf(error).map(([code]) => code)).toEqual(['validation.target_missing'])
		expect(await refusedFor(h, broken.id)).toEqual(blockingOf(error))
	}, GIT_HEAVY_MS)

	it('does not say blocked for a contradiction the target branch has, and the merge goes through (D472, D505)', async () => {
		const { h, feature, batch } = await setup()
		const contradicting = await batch(added(feature, 'next', '1', '8'))
		await pushRule(h, contradicting.id, contradicting.aliases['tmp:r']!)
		const other = await batch(added(feature, 'fine', '1', '10'))
		const report = await validator(h).validate(h.projectId, other.id, h.admin, { wait: true })
		expect(report).toMatchObject({ mergeBlocked: false, preExisting: { advisories: 1 } })
		expect(report.diagnostics.filter(item => item.code === OUT_OF_RANGE)).toEqual([expect.objectContaining({ preExisting: true })])
		expect(blockingOf(report)).toEqual([])
		await mergeWhenChecked(h, other.id)
	}, GIT_HEAVY_MS)

	it('does not say it can be merged while the merge would still wait, for the change set or for a replay on the target branch (D499, D505)', async () => {
		const { h, feature, batch } = await setup()
		const contradicting = await batch(added(feature, 'next', '1', '8'))
		const rule = contradicting.aliases['tmp:r']!
		await pushRule(h, contradicting.id, rule)
		const changed = await batch(rewritten(feature, rule, 'next', '2', '8'))
		const validate = (wait = false) => validator(h).validate(h.projectId, changed.id, h.admin, { wait })
		const claims = holdClaims()
		await withClaims(claims, async () => {
			expect(await validate()).toMatchObject({ mergeBlocked: null, checks: { complete: false, mergeOpen: 1 } })
			expect(await pendingOf(h, changed.id)).toMatchObject({ code: 'merge.checks_pending' })
			// 變更集自己的算完了，矛盾也列了，但是不是新造成的還不知道。
			claims.release(reads('"2"'))
			await vi.waitFor(async () => {
				const report = await validate()
				expect(report).toMatchObject({ mergeBlocked: null, checks: { complete: true, mergeOpen: 1 } })
				expect(report.diagnostics.map(item => item.code)).toContain(OUT_OF_RANGE)
				expect(blockingOf(report)).toEqual([])
			}, { timeout: 20_000 })
			expect(await pendingOf(h, changed.id)).toMatchObject({ code: 'merge.checks_pending' })
			claims.open()
			const settled = await validate(true)
			expect(settled).toMatchObject({ mergeBlocked: false, checks: { complete: true } })
			expect(settled.checks).not.toHaveProperty('mergeOpen')
			await mergeWhenChecked(h, changed.id)
		})
	}, GIT_HEAVY_MS)

	it('does not say it can be merged when a claim it affects has no result: the merge does not run either (D499)', async () => {
		const { h, feature, batch } = await setup()
		const dying = await batch(added(feature, 'deadly', '1', '10'))
		await withClaims(holdClaims({ open: true, dies: reads('deadly') }), async () => {
			expect(await validator(h).validate(h.projectId, dying.id, h.admin, { wait: true })).toMatchObject({ mergeBlocked: null, checks: { complete: false, unavailable: 1, mergeOpen: 1 } })
			await refusedWith(h, dying.id, 'merge.checks_unavailable')
		})
	}, GIT_HEAVY_MS)

	it('says it can be merged when only claims the change set does not affect are unfinished, because the merge does not wait for them (D499)', async () => {
		const { h, feature, batch } = await setup()
		const first = await batch(added(feature, 'next', '1', '10'))
		expect(await validator(h).validate(h.projectId, first.id, h.admin, { wait: true })).toMatchObject({ mergeBlocked: false })
		await merge(h, first.id)
		const unrelated = await batch(async () => ({ operations: [{ op: 'create', kind: 'feature', data: { title: 'G', summary: 'S' } }] }))
		await withClaims(holdClaims(), async () => {
			const report = await validator(h).validate(h.projectId, unrelated.id, h.admin)
			expect(report).toMatchObject({ mergeBlocked: false, checks: { complete: false } })
			expect(report.checks).not.toHaveProperty('mergeOpen')
			expect((await merge(h, unrelated.id)).changeSet.state).toBe('merged')
		})
	}, GIT_HEAVY_MS)

	it('keeps nothing in the background for a change set that was closed while it was validated', async () => {
		const { h, feature, batch, tracker } = await setup({ track: true })
		const changeSet = await batch(added(feature, 'next', '1', '10'))
		await tracker().settled()
		const claims = holdClaims()
		await withClaims(claims, async () => {
			// 內容讀好之後、主張還沒要之前放棄。
			let abandoned = false
			const changeSets = { ...h.service, compareIndexes: async (...given: Parameters<typeof h.service.compareIndexes>) => {
				const found = await h.service.compareIndexes(...given)
				if (!abandoned) await h.service.abandon(h.projectId, changeSet.id, h.admin)
				abandoned = true
				return found
			} }
			await createWorkspaceValidationService({ changeSets: () => changeSets }).validate(h.projectId, changeSet.id, h.admin)
			expect(claimOwners()).toEqual([])
			expect(claims.waiting()).toEqual([])
		})
	}, GIT_HEAVY_MS)

	it('ends a waiting validation at once when the change set is closed, and leaves no timer behind', async () => {
		const { h, feature, batch } = await setup({ track: true })
		const changeSet = await batch(added(feature, 'next', '1', '10'))
		const claims = holdClaims()
		await withClaims(claims, async () => {
			const timeouts = vi.spyOn(globalThis, 'setTimeout')
			const cleared = vi.spyOn(globalThis, 'clearTimeout')
			try {
				const waiting = createWorkspaceValidationService({ changeSets: () => h.service, waitMs: 59_123 }).validate(h.projectId, changeSet.id, h.admin, { wait: true })
				const ended = waiting.then(() => 'answered', (error: Error) => error)
				await vi.waitFor(() => expect(timeouts.mock.calls.some(call => call[1] === 59_123)).toBe(true), { timeout: 20_000 })
				await h.service.abandon(h.projectId, changeSet.id, h.admin)
				expect(await ended).toBeInstanceOf(Error)
				const timer = timeouts.mock.results[timeouts.mock.calls.findIndex(call => call[1] === 59_123)]!.value
				expect(cleared.mock.calls.some(call => call[0] === timer)).toBe(true)
				expect(claimOwners()).toEqual([])
			}
			finally {
				timeouts.mockRestore()
				cleared.mockRestore()
			}
		})
	}, GIT_HEAVY_MS)

	it('drops the claims earlier merge attempts and reads asked for when the content changes or the change set is closed', async () => {
		const { h, feature, batch, edit, tracker } = await setup({ track: true })
		const changeSet = await batch(added(feature, 'first', '1', '10'))
		await tracker().settled()
		const claims = holdClaims()
		await withClaims(claims, async () => {
			expect(await pendingOf(h, changeSet.id)).toMatchObject({ code: 'merge.checks_pending' })
			// 讀取和交接要的也一樣：變更集的舊版本，和長期分支、豁免的。
			const { index } = (await h.service.compareIndexesHeld(h.projectId, changeSet.id, PRODUCT_WORKSPACE_INDEX)).head
			const gate = claimGate('now')
			await claimDiagnostics(index, gate)
			const others = [`${sourceOwner(h.projectId, { branch: 'main' }, 'c')}node`, `${sourceOwner(h.projectId, { branch: 'main' }, 'c')}waiver:t`]
			for (const owner of [`${sourceOwner(h.projectId, { changeSetId: changeSet.id }, 'c')}node`, ...others]) await requestClaims(owner, gate.open)
			expect(claimOwners()).toHaveLength(4)
			await edit(changeSet.id, rewritten(feature, changeSet.aliases['tmp:r']!, 'second', '1', '10'))
			await tracker().settled()
			expect(claimOwners().toSorted()).toEqual([...others, `change-set:${changeSet.id}`].toSorted())
			tracker().forgetProject(h.projectId)
			expect(claimOwners()).toEqual([])
			tracker().changed(h.projectId, changeSet.id)
			await tracker().settled()
			expect(claims.waiting().map(reads('second'))).toEqual([true])
			// 關閉時，這個變更集的讀取和交接要的也放掉。
			await requestClaims(`${sourceOwner(h.projectId, { changeSetId: changeSet.id }, 'c')}node`, gate.open)
			expect(claimOwners()).toHaveLength(2)
			await h.service.abandon(h.projectId, changeSet.id, h.admin)
			expect([claimOwners(), claims.waiting()]).toEqual([[], []])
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
