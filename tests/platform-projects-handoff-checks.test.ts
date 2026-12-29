import { beforeAll, describe, expect, it, vi } from 'vitest'

import type { ChangeSetStore } from '../src/platform/change-sets/store'
import { clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { HandoffRequestError } from '../src/platform/handoff/context'
import type { ProjectService } from '../src/platform/projects/service'
import type { ProjectRepositoryStore } from '../src/platform/repositories/store'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import { claimOwners } from '../src/platform/semantic/claim-runner'
import { readNodeContentById } from '../src/platform/semantic/reads'
import { projectErrorReply } from '../src/server/project-error-body'
import { createHandoffService, type HandoffService } from '../src/server/projects/handoff'
import { holdClaims, reads, type HeldClaims } from './support/claims'
import { TEST_DATABASE_KINDS } from './support/database'
import { indexOf, useSlicedClaims } from './support/expressions'
import { git } from './support/git'
import { CLI, GIT_HEAVY_MS, pushToRemote, useMergeSuite, type Harness } from './support/merge-suite'

// 主張還沒有結果時的交接（D499，組 0a-2b）。驗收（docs/plan/phase-1.md「0a-2b」、research/logic-extension §1.5）：
// - 範圍內的主張還沒算完時等一段時間，還是沒有就回 `handoff.checks_pending` 和還剩幾個，不給半份材料；算過沒有結果是另一個代碼。
// - 只看範圍內的：範圍外的還沒算完、每次都讓 worker 死掉，都不影響。
// - 不能產生「沒有矛盾」的結論，也不快取不完整的結果；等的時候不佔鎖，關閉的變更集不留在背景。

vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

/** 名稱是 `key` 的公式：數量加 `plus`，上限 `max`；數量是 0 到 9，所以 `9 + plus > max` 時有反例。 */
const formula = (key: string, plus: string, max: string) => ({ statement: `${key} 的說明。`, expression: { formulas: { [key]: { type: { type: 'integer', min: '0', max }, expression: { op: 'add', args: [{ noun: 'count' }, { literal: { type: 'integer', value: plus } }] } } } } })

describe.each(TEST_DATABASE_KINDS)('handoffs while claims have no result on %s', (kind) => {
	const { state, harness } = useMergeSuite(kind)
	let projects: ProjectService
	let store: ChangeSetStore
	let repositories: ProjectRepositoryStore
	beforeAll(() => { ({ projects, store, repositories } = state()) })

	type Setup = Readonly<{ h: Harness; id: string; ids: Readonly<Record<string, string>>; handoff: HandoffService}>

	/** 變更集裡兩個 Feature：`tmp:f` 的 Rule 有反例（next），`tmp:g` 的沒有（far）。 */
	async function setup(checksWaitMs = 200): Promise<Setup> {
		const h = await harness()
		const role = (await projects.listRoles(h.projectId, CLI)).find(item => item.id === h.settingsRole)!
		await projects.updateRole(h.projectId, h.settingsRole, { permissions: [...role.permissions, 'semantic.write', 'semantic.approve'] }, CLI)
		const { id } = await h.service.open(h.projectId, { title: '公式' }, h.admin)
		let ids: Readonly<Record<string, string>> = {}
		await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: async (engine) => {
			ids = (await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: 'G', summary: 'S' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:next', data: { parent: 'tmp:f', ...formula('next', '1', '9') } },
			{ op: 'create', kind: 'rule', alias: 'tmp:far', data: { parent: 'tmp:g', ...formula('far', '2', '20') } },
			] })).aliases
		} })
		const handoff = createHandoffService({
			projects: async () => projects,
			changeSets: async () => store,
			repositories: async () => repositories,
			workspaceSettings: () => h.settings,
			reviews: () => ({ anchoredThreads: async () => [] }),
			dataDirectory: h.home,
			gitLock: h.gitLock,
			checksWaitMs,
		})
		return { h, id, ids, handoff }
	}

	const refused = async (promise: Promise<unknown>): Promise<HandoffRequestError> => {
		const error = await promise.then(() => undefined, (cause: unknown) => cause)
		expect(error).toBeInstanceOf(HandoffRequestError)
		return error as HandoffRequestError
	}
	async function withClaims<T>(claims: HeldClaims, run: () => Promise<T>): Promise<T> {
		try { return await run() }
		finally {
			claims.open()
			useSlicedClaims()
		}
	}

	it('hands nothing over while a claim in the scope is unfinished, holds no lock, and hands over the contradiction when it is done', async () => {
		const { h, id, ids, handoff } = await setup()
		const query = { at: { changeSetId: id }, scope: ids['tmp:f']! }
		const claims = holdClaims()
		await withClaims(claims, async () => {
			const waiting = handoff.context(h.projectId, h.admin, query)
			const pending = refused(waiting)
			await vi.waitFor(() => expect(claims.waiting()).toHaveLength(1), { timeout: 20_000 })
			await h.service.withChangeSetLock(h.projectId, id, async () => {})
			await h.gitLock.exclusive(h.projectId, async () => {})
			const error = await pending
			expect(error).toMatchObject({ code: 'handoff.checks_pending', checksPending: { remaining: 1 } })
			expect(projectErrorReply(error)).toMatchObject({ status: 409, body: { code: 'handoff.checks_pending', checksPending: { remaining: 1 } } })
			// 只要範圍內的；到了時間還在背景算，再要一次不重算。
			expect(claims.waiting().map(reads('next'))).toEqual([true])
			for (const read of [() => handoff.page(h.projectId, h.admin, query), () => handoff.context(h.projectId, h.admin, { ...query, detail: 'full' as const }), () => handoff.context(h.projectId, h.admin, { ...query, materials: ['rules'] })])
				expect(await refused(read())).toMatchObject({ code: 'handoff.checks_pending' })
			expect(claims.started).toHaveLength(1)
			claims.release()
			// 之前不完整的沒有留著：現在列得出矛盾。
			const done = await vi.waitFor(async () => handoff.context(h.projectId, h.admin, query), { timeout: 20_000 })
			expect(done.readiness!.blocking.map(item => [item.kind, item.finding.code, item.finding.node])).toEqual([['knownContradiction', 'formula.result_out_of_range', ids['tmp:next']]])
			expect(claims.started).toHaveLength(1)
			// 用 `uri` 讀一個節點：重開之後結果不見了，一樣要等。
			const uri = done.items.find(item => item.ref === ids['tmp:next'])!.uri
			const again = holdClaims()
			expect(await refused(handoff.read(h.projectId, h.admin, { uri }))).toMatchObject({ code: 'handoff.checks_pending', checksPending: { remaining: 1 } })
			again.open()
			expect((await vi.waitFor(async () => handoff.read(h.projectId, h.admin, { uri }), { timeout: 20_000 })).content.definitions![0]!.checks).toHaveLength(2)
		})
	}, GIT_HEAVY_MS)

	it('waits for the claims within one call when they finish in time', async () => {
		const { h, id, ids, handoff } = await setup(60_000)
		const claims = holdClaims()
		await withClaims(claims, async () => {
			const waiting = handoff.context(h.projectId, h.admin, { at: { changeSetId: id }, scope: ids['tmp:f']! })
			await vi.waitFor(() => expect(claims.waiting()).toHaveLength(1), { timeout: 20_000 })
			claims.release()
			expect((await waiting).readiness!.blocking).toHaveLength(1)
			expect(claimOwners()).toEqual([])
		})
	}, GIT_HEAVY_MS)

	it('says that a claim in the scope has no result with its own code, and is not held up by one outside the scope', async () => {
		const { h, id, ids, handoff } = await setup(20_000)
		const at = { changeSetId: id }
		const claims = holdClaims({ open: true, dies: reads('next') })
		await withClaims(claims, async () => {
			const error = await refused(handoff.context(h.projectId, h.admin, { at, scope: ids['tmp:f']! }))
			expect(error).toMatchObject({ code: 'handoff.checks_unavailable', diagnostics: [{ code: 'validation.check_unavailable', node: ids['tmp:next'] }] })
			expect(error.checksPending).toBeUndefined()
			expect(claims.started).toHaveLength(1)
			// 再要一次會再算一次；好幾個地方要同一個主張時只列一次。
			expect((await refused(handoff.context(h.projectId, h.admin, { at, scope: ids['tmp:f']!, detail: 'full' }))).diagnostics).toHaveLength(1)
			expect(claims.started).toHaveLength(2)
			// 別的 Feature 照常交接，完全不碰範圍外的主張。
			const other = await handoff.context(h.projectId, h.admin, { at, scope: ids['tmp:g']!, detail: 'full' })
			expect(other.readiness!.blocking).toEqual([])
			expect(claims.started.filter(reads('next'))).toHaveLength(2)
		})
	}, GIT_HEAVY_MS)

	it('is not blocked by a claim of the base that has no result: what the base cannot tell is not marked as pre-existing', async () => {
		const { h, id, ids, handoff } = await setup(20_000)
		// 目標分支上有同樣的矛盾，變更集改了那條 Rule、矛盾還在。
		await h.service.markReady(h.projectId, id, h.admin)
		const head = (await store.get(h.projectId, id))!.headCommit
		pushToRemote(h.remote, (workTree) => { git(h.clone, `--work-tree=${workTree}`, 'checkout', head, '--', '.specdesk/semantic') })
		await h.service.abandon(h.projectId, id, h.admin)
		await h.fetcher.fetchNow(h.projectId)
		const next = await h.service.open(h.projectId, { title: '還是超出' }, h.admin)
		await h.service.write(h.projectId, next.id, h.admin, { categories: ['config'], run: async (engine) => {
			const rule = ids['tmp:next']!
			await applySemanticBatch(engine, { operations: [{ op: 'update', id: rule, data: { parent: ids['tmp:f']!, ...formula('next', '3', '9') } }], expectedRevisions: { [rule]: (await readNodeContentById(engine, rule)).view!.resource.revision } })
		} })
		const query = { at: { changeSetId: next.id }, scope: ids['tmp:f']! }
		const marks = async () => (await handoff.context(h.projectId, h.admin, query)).readiness!.blocking.map(item => [item.finding.code, item.preExisting])
		const claims = holdClaims({ open: true, dies: job => !reads('"3"')(job) })
		await withClaims(claims, async () => {
			expect(await marks()).toEqual([['formula.result_out_of_range', undefined]])
			// base 上算得出來時標「原本就有」。
			clearDerivedIndexCache()
			holdClaims({ open: true })
			expect(await marks()).toEqual([['formula.result_out_of_range', true]])
		})
	}, GIT_HEAVY_MS)

	it('does not wait for whether an outcome of an operation it only depends on can be selected, and lists that check once its result is known; blocking is the same (18 §2.1, D579 (3))', async () => {
		const { h, id, ids, handoff } = await setup(20_000)
		const int = (value: string) => ({ literal: { type: 'integer', value } })
		const share = { op: 'div', args: [int('7'), { noun: 'count' }], scale: 0, rounding: 'down' }
		const odd = { op: 'all', args: [{ op: 'gte', args: [{ noun: 'count' }, int('1')] }, { op: 'eq', args: [{ op: 'mul', args: [share, share] }, int('5')] }] }
		let index: DerivedIndex | undefined
		await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: async (engine) => {
			await applySemanticBatch(engine, { operations: [
				{ op: 'create', kind: 'operation', alias: 'tmp:order', data: { key: 'placeOrder', title: '下單', outcomes: [{ key: 'placed', code: 'PLACED', title: '成立', kind: 'success' }, { key: 'refused', code: 'REFUSED', title: '拒絕', kind: 'failure' }] } },
				{ op: 'create', kind: 'rule', data: { parent: ids['tmp:f']!, statement: '條件。', anchors: [{ operationId: 'placeOrder', kind: 'condition', outcome: 'refused', predicate: 'odd' }], expression: { predicates: { odd: { predicate: odd } } } } },
			] })
			index = await indexOf(engine)
		} })
		const query = { at: { changeSetId: id }, scope: ids['tmp:f']! }
		const selections = (jobs: readonly { subject: { kind: string } }[]) => jobs.filter(job => job.subject.kind === 'outcomeSelection')
		const claims = holdClaims({ open: true })
		await withClaims(claims, async () => {
			// 沒有等它，也沒有開始算它。
			const before = await handoff.context(h.projectId, h.admin, query)
			expect(selections(claims.started)).toEqual([])
			expect(before.readiness!.advisory.filter(entry => entry.finding.code.startsWith('operation.'))).toEqual([])
			expect(before.readiness!.blocking.map(entry => entry.finding.code)).toEqual(['formula.result_out_of_range'])
			// 別的讀取（驗證）算完之後，同一份內容的交接列得出來；擋的項目相同。
			await validateDerivedIndex(index!)
			expect(selections(claims.started)).toHaveLength(1)
			const after = await handoff.context(h.projectId, h.admin, query)
			expect(after.readiness!.advisory.filter(entry => entry.finding.code.startsWith('operation.')).map(entry => [entry.kind, entry.finding.code, entry.finding.path])).toEqual([['checkIncomplete', 'operation.selection_check_incomplete', '/outcomes/0']])
			expect(after.readiness!.blocking).toEqual(before.readiness!.blocking)
			expect(after.contextId).toBe(before.contextId)
			expect(selections(claims.started)).toHaveLength(1)
		})
	}, GIT_HEAVY_MS)

	it('keeps nothing in the background for a change set that was closed while its handoff waited', async () => {
		const { h, id, ids, handoff } = await setup(10_000)
		const claims = holdClaims()
		await withClaims(claims, async () => {
			const waiting = refused(handoff.context(h.projectId, h.admin, { at: { changeSetId: id }, scope: ids['tmp:f']! }))
			await vi.waitFor(() => expect(claims.waiting()).toHaveLength(1), { timeout: 20_000 })
			await h.service.abandon(h.projectId, id, h.admin)
			expect(await waiting).toMatchObject({ code: 'handoff.source_not_found' })
			expect([claims.waiting(), claimOwners()]).toEqual([[], []])
		})
	}, GIT_HEAVY_MS)

	it('hands nothing to someone who may not read the project any more, or from a change set closed, by the time the claims are done', async () => {
		const { h, id, ids, handoff } = await setup(60_000)
		const query = { at: { changeSetId: id }, scope: ids['tmp:f']! }
		const membership = vi.spyOn(projects, 'membership')
		const claims = holdClaims()
		await withClaims(claims, async () => {
			try {
				const removed = handoff.context(h.projectId, h.admin, query).then(() => undefined, (error: unknown) => error)
				await vi.waitFor(() => expect(claims.waiting()).toHaveLength(1), { timeout: 20_000 })
				membership.mockResolvedValue(undefined)
				claims.release()
				expect(await removed).toMatchObject({ code: 'project.not_found' })
			}
			finally { membership.mockRestore() }
			clearDerivedIndexCache()
			const again = holdClaims()
			const closed = refused(handoff.context(h.projectId, h.admin, query))
			await vi.waitFor(() => expect(again.waiting()).toHaveLength(1), { timeout: 20_000 })
			// 這裡沒有接背景的追蹤，關閉不會停掉主張：算完了也不給。
			await h.service.abandon(h.projectId, id, h.admin)
			again.release()
			expect(await closed).toMatchObject({ code: 'handoff.source_not_found' })
		})
	}, GIT_HEAVY_MS)
})
