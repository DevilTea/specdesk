import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { buildHandoffContext, coverageWithoutDecisions, handoffContentReader } from '../src/platform/handoff/context'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { claimGate, type OpenClaim } from '../src/platform/semantic/claim-plan'
import { claimOwners, claimsSettled, requestClaims } from '../src/platform/semantic/claim-runner'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { featurePage } from '../src/platform/semantic/feature-page'
import { indexSemanticSource } from '../src/platform/semantic/index-contributors'
import { traceabilityView } from '../src/platform/semantic/traceability-view'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { whenChecked } from '../src/server/projects/claim-wait'
import { limited } from '../src/server/projects/workspace-validation'
import { holdClaims, reads } from './support/claims'
import { expressionWorkspace, indexOf, useSlicedClaims, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 主張還沒有結果時的覆蓋、追溯、Feature 頁和交接的組裝（D499，組 0a-2b）：馬上回、標出還不知道的，不能看起來像缺口也不能像通過；不完整的不快取；交接只看範圍內的，算出來和全部算完
// 的一樣。

const cleanup: string[] = []
afterEach(async () => {
	useSlicedClaims()
	clearDerivedIndexCache()
	clearCoverageCaches()
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const int = (value: string) => ({ literal: { type: 'integer', value } })
const LAMP = keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)

/**
 * `lit`：錨在 Lifecycle 上的 invariant 有一列例子，Predicate 讀另一條 Rule 的公式（`shared`，在別的 Feature）；`bare`：什麼依據都沒有；`far`：別的 Feature、和 `lit` 無關、有反例的
 * 公式。
 */
const OPERATIONS: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
	{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: 'G', summary: 'S' } },
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
	{ op: 'create', kind: 'rule', alias: 'tmp:shared', data: { parent: 'tmp:g', statement: '兩倍。', expression: { formulas: { doubled: { type: { type: 'integer', min: '0', max: '18' }, expression: { op: 'add', args: [{ noun: 'count' }, { noun: 'count' }] } } } } } },
	{ op: 'create', kind: 'rule', alias: 'tmp:lit', data: { parent: 'tmp:f', statement: '燈開著時不超過。', anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'within' }], expression: { predicates: { within: { predicate: { op: 'lte', args: [{ formula: 'doubled' }, int('18')] } } } } } },
	{ op: 'create', kind: 'rule', alias: 'tmp:bare', data: { parent: 'tmp:f', statement: '沒有依據。' } },
	{ op: 'create', kind: 'rule', alias: 'tmp:far', data: { parent: 'tmp:g', statement: '超出。', expression: { formulas: { over: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'add', args: [{ noun: 'count' }, int('1')] } } } } } },
	{ op: 'create', kind: 'scenario', alias: 'tmp:on', data: { title: '燈開著', when: ['看燈'], then: ['看到數量'], demonstrates: ['tmp:g'], examples: { inputs: ['count', { lifecycleId: 'tmp:lamp' }], expects: ['doubled'], rows: [{ title: '三', source: 'requirement', values: { count: '3', lamp: 'on' }, expect: { doubled: '6' } }] } } },
]

async function workspace() {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, OPERATIONS)
	return { index: await indexOf(engine), ids: aliases }
}
const never = new Promise<void>(() => {})
const settle = async (claims: readonly OpenClaim[]) => claimsSettled(await requestClaims('t', claims), never)

describe('coverage while claims have no result (D499)', () => {
	it('calls a Rule undecided, not a gap, until the claims behind its anchor are done, and never keeps an incomplete report', async () => {
		const { index, ids } = await workspace()
		const complete = await computeCoverage(index)
		const row = (report: Awaited<ReturnType<typeof computeCoverage>>, alias: string) => report.rows.find(item => item.nodeId === ids[alias])!
		expect([row(complete, 'tmp:lit').status, row(complete, 'tmp:bare').status]).toEqual(['covered', 'gap'])
		clearDerivedIndexCache()
		const claims = holdClaims()
		const gate = claimGate('now')
		const partial = await coverageWithoutDecisions(index, gate)
		expect(row(partial, 'tmp:lit')).toMatchObject({ status: 'undecided', evidence: [], checksPending: true, lifecycle: [{ status: 'checks_pending' }] })
		expect(row(partial, 'tmp:lit')).not.toHaveProperty('strongestLevel')
		expect(row(partial, 'tmp:bare')).toEqual(row(complete, 'tmp:bare'))
		expect(partial.summary).toMatchObject({ counted: 4, covered: complete.summary.covered - 1, gaps: complete.summary.gaps, undecided: 1 })
		expect(partial.gaps.map(gap => gap.nodeId)).toEqual(complete.gaps.map(gap => gap.nodeId))
		// 追溯矩陣和 Feature 頁照樣帶出來，Feature 頁不說有沒有依據。
		expect((await traceabilityView(index, partial, { feature: ids['tmp:f']! })).rows.find(item => item.rule.id === ids['tmp:lit'])).toMatchObject({ status: 'undecided', checksPending: true })
		// 不在這一頁的列還在檢查時也說，畫面才知道要再讀；別的 Feature 的不算。
		const paged = await Promise.all([0, 1].map(offset => traceabilityView(index, partial, { feature: ids['tmp:f']!, offset, limit: 1 })))
		expect(paged.map(view => [view.rows.length, view.checksPending])).toEqual([[1, true], [1, true]])
		expect(paged.filter(view => view.rows[0]!.checksPending)).toHaveLength(1)
		expect(await traceabilityView(index, complete)).not.toHaveProperty('checksPending')
		const page = await featurePage(index, indexSemanticSource(index), ids['tmp:f']!, partial.rows)
		const lit = page.rules.find(rule => rule.id === ids['tmp:lit'])!
		expect(lit).toMatchObject({ checksPending: true })
		expect(lit).not.toHaveProperty('covered')
		expect(page.summary).toMatchObject({ covered: 0, counted: 1, undecided: 1 })
		// 建議的例子列也不等，標在那一筆上。
		expect(partial.findings.filter(finding => finding.code === 'example.boundary_uncovered').every(finding => finding.suggestionsPending === true && finding.suggestions === undefined)).toBe(true)
		claims.open()
		await settle(gate.open)
		const after = claimGate('now')
		expect(await coverageWithoutDecisions(index, after)).toEqual(complete)
		expect(after.open).toEqual([])
		// 完整的留著，之後不再算。
		holdClaims()
		const again = claimGate('now')
		expect(await coverageWithoutDecisions(index, again)).toEqual(complete)
		expect(again.open).toEqual([])
	})

	it('calls an anchor no row reaches a gap at once: its claims cannot turn it into evidence', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const lit = OPERATIONS.find(item => (item as { alias?: string }).alias === 'tmp:lit') as Extract<SemanticOperation, { op: 'create' }>
		const { aliases } = await write(engine, [...OPERATIONS, { ...lit, alias: 'tmp:off', data: { ...lit.data, anchors: [{ lifecycleId: 'tmp:lamp', state: 'off', kind: 'invariant', predicate: 'dark' }], expression: { predicates: { dark: (lit.data as { expression: { predicates: { within: object } } }).expression.predicates.within } } } } as SemanticOperation])
		const index = await indexOf(engine)
		holdClaims()
		const report = await coverageWithoutDecisions(index, claimGate('now'))
		expect(report.rows.find(row => row.nodeId === aliases['tmp:off'])).toMatchObject({ status: 'gap', lifecycle: [{ status: 'examples_empty' }] })
		expect(report.rows.find(row => row.nodeId === aliases['tmp:lit'])).toMatchObject({ status: 'undecided' })
	})

	it('says an anchor whose assume never holds is no evidence at once: the claims still being checked cannot change it (D579 (4))', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases } = await write(engine, OPERATIONS.map(item => (item as { alias?: string }).alias === 'tmp:lit'
			? { ...item, data: { ...(item as { data: object }).data, anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'within', assume: { op: 'lt', args: [{ noun: 'count' }, int('0')] } }] } } as SemanticOperation
			: item))
		const index = await indexOf(engine)
		const lit = (report: Awaited<ReturnType<typeof computeCoverage>>) => report.rows.find(row => row.nodeId === aliases['tmp:lit'])!
		holdClaims({ open: true })
		const gate = claimGate('now')
		expect(lit(await coverageWithoutDecisions(index, gate))).toMatchObject({ status: 'undecided', lifecycle: [{ status: 'checks_pending' }] })
		// 只算錨點自己的主張，Predicate 讀的公式還沒有結果。
		const anchor = gate.open.filter(claim => claim.subject.kind === 'anchor')
		expect(anchor).toHaveLength(1)
		await settle(anchor)
		const after = claimGate('now')
		const row = lit(await coverageWithoutDecisions(index, after))
		expect(after.open.some(claim => claim.subject.kind === 'definition')).toBe(true)
		expect(row).toMatchObject({ status: 'gap', evidence: [], lifecycle: [{ status: 'assume_vacuous' }] })
		expect(row).not.toHaveProperty('checksPending')
	})

	it('tells a claim without a result from one that is still being checked', async () => {
		const { index, ids } = await workspace()
		holdClaims({ open: true, dies: () => true })
		const first = claimGate('now')
		await coverageWithoutDecisions(index, first)
		await settle(first.open)
		const report = await coverageWithoutDecisions(index, claimGate('now'))
		expect(report.rows.find(row => row.nodeId === ids['tmp:lit'])).toMatchObject({ status: 'undecided', checksUnavailable: true, lifecycle: [{ status: 'checks_unavailable' }] })
		expect(report.rows.find(row => row.nodeId === ids['tmp:lit'])).not.toHaveProperty('checksPending')
		expect(report.findings.filter(finding => finding.code === 'example.boundary_uncovered').every(finding => finding.suggestionsUnavailable === true)).toBe(true)
	})

	it('does not queue more suggestions than one coverage would look for', async () => {
		const { index } = await workspace()
		const count = async (suggestionBudget: number) => {
			holdClaims()
			const gate = claimGate('now')
			const report = await computeCoverage(index, { gate, suggestionBudget })
			return [gate.open.filter(claim => claim.subject.kind === 'boundary').length, report.findings.filter(finding => finding.suggestionsSkipped).length]
		}
		const [all] = await count(200_000)
		expect(all).toBeGreaterThan(1)
		// 還沒算完的先照一次抽樣（200 個樣本）的成本扣。
		expect(await count(200)).toEqual([1, all! - 1])
	})
})

describe('a handoff looks at the claims in its scope only (D499)', () => {
	const handoff = async (index: Awaited<ReturnType<typeof indexOf>>, scope: string, gate = claimGate('wait')) => {
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope, gitCommit: 'c', threads: async () => [], gate })
		const read = handoffContentReader(index, undefined, gate)
		return { context, contents: await Promise.all([...context.items, ...context.definitions].map(async item => [item.ref, await read(item.ref)])) }
	}

	it('needs the claims of its Rules, of the definitions they depend on and nothing else, and gives what it gives when everything is checked', async () => {
		const { index, ids } = await workspace()
		const everything = await handoff(index, ids['tmp:f']!)
		clearDerivedIndexCache()
		// 範圍外的主張一被要就死掉：交接照樣完整，而且一次都沒有要。
		const claims = holdClaims({ open: true, dies: job => reads('"over"')(job) })
		const gate = claimGate('now')
		await handoff(index, ids['tmp:f']!, gate)
		expect(new Set(gate.open.map(claim => claim.node))).toEqual(new Set([ids['tmp:lit'], ids['tmp:shared']]))
		await settle(gate.open)
		const scoped = claimGate('now')
		expect(await handoff(index, ids['tmp:f']!, scoped)).toEqual(everything)
		expect(scoped.open).toEqual([])
		expect(claims.started.some(reads('"over"'))).toBe(false)
		// 範圍是有反例的那一條時就要它。
		const other = claimGate('now')
		await handoff(index, ids['tmp:g']!, other)
		expect(other.open.map(claim => claim.node)).toEqual(expect.arrayContaining([ids['tmp:far']]))
	})
})

describe('waiting for every claim (D499)', () => {
	it('lists at most 100 diagnostics, and points to validate only where it can be used', () => {
		const list = Array.from({ length: 101 }, (_, at) => ({ level: 'advisory' as const, code: 'validation.check_unavailable', path: `/${at}`, message: 'm' }))
		expect(limited(list.slice(1), 'advisory')).toHaveLength(100)
		expect(limited(list, 'advisory', 'claims without a result').slice(99)).toEqual([list[99], expect.objectContaining({ code: 'validation.more_diagnostics', message: '1 more claims without a result are not listed (101 in all); read them with validate.' })])
		expect(limited(list, 'advisory', 'claims without a result', '').at(-1)!.message).toBe('1 more claims without a result are not listed (101 in all).')
	})

	it('gives no value while one is missing, waits at most the given time, tries one without a result once more, and clears its timer', async () => {
		const { index, ids } = await workspace()
		const compute = async (gate: ReturnType<typeof claimGate>) => (await computeCoverage(index, { gate, rules: new Set([ids['tmp:lit']!]) })).rows[0]!.status
		const timeouts = vi.spyOn(globalThis, 'clearTimeout')
		try {
			const claims = holdClaims()
			expect(await whenChecked('w', compute, 50)).toEqual({ state: 'pending', remaining: 2 })
			expect(claimOwners()).toEqual(['w'])
			claims.open()
			expect(await whenChecked('w', compute, 60_000)).toEqual({ state: 'complete', value: 'covered', waited: expect.any(Boolean) })
			expect(claims.started).toHaveLength(2)
			expect(claimOwners()).toEqual([])
			clearDerivedIndexCache()
			const dead = holdClaims({ open: true, dies: reads('"doubled"') })
			expect(await whenChecked('w', compute, 60_000)).toMatchObject({ state: 'unavailable', claims: [{ status: { state: 'unavailable' } }, { status: { state: 'unavailable' } }] })
			const tried = dead.started.length
			expect(await whenChecked('w', compute, 60_000)).toMatchObject({ state: 'unavailable' })
			expect(dead.started.length).toBe(tried * 2)
			expect(timeouts.mock.calls.length).toBeGreaterThanOrEqual(4)
		}
		finally { timeouts.mockRestore() }
	})
})
