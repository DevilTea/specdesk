import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { FileNativePersistence } from '../src/persistence'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import { clearSnapshotDigestCache, engineSnapshot } from '../src/platform/derived-index/snapshot'
import { pinDigestOf } from '../src/platform/impact/semantic-diff'
import type { Anchor } from '../src/platform/semantic/anchors'
import { applySemanticBatch, SemanticBatchError, type SemanticOperation } from '../src/platform/semantic/batch'
import { anchorCell, clearCoverageCaches, computeCoverage, LIFECYCLE_ANALYSIS_ASSUMPTIONS, lifecycleFacts, lifecycleView, necessaryAssertionFailures, type CoverageDecision, type CoverageReport, type CoverageRow, type LifecycleView } from '../src/platform/semantic/coverage'
import type { DecisionTable } from '../src/platform/semantic/decision-table'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { lifecycleDigest } from '../src/platform/semantic/lifecycle'
import { createSemanticNode, readSemanticNode, updateSemanticNode } from '../src/platform/semantic/nodes'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { makeStorageProject } from './support/storage-project'

// 驗收依據（P1-15，docs/plan/phase-1.md）：
// 1. 錨定在事件或狀態上的 invariant Rule，錨定處出現在衍生路徑上、Lifecycle 檢查通過時算進覆蓋，顯示成「衍生路徑的證據」。
// 2. permission Rule 只有事件可達時不算覆蓋，顯示「事件可達」。
// 3. 通過檢查器的決策表算進覆蓋。
// 4. condition、data Rule 沒有其他依據時是覆蓋缺口。
// 5. 每一列回報依據的種類。
// 6. 預設設定下覆蓋不足不擋 G2。
// 7. 檢查標示不改變覆蓋算不算通過。
// 其他行為照 RFC：
// - 11 §6 的表（D264）：Scenario `demonstrates`、通過檢查器的決策表、invariant 錨點、人在 review 接受的其他依據；「檢查通過」的三個
//   條件（D279）：錨定處在衍生路徑上、Lifecycle 的檢查有完成、沒有未豁免的必要 assertion FAIL（只有標成必要的才算，D277）。
// - D278：「接受為驗證依據」和豁免都是綁定 digest 的 Decision，內容改變就失效；Lifecycle 的豁免綁 `model` 的 digest，只改外殼不失效。
// - D267、D280：`definition: true` 只在 Rule 上、只存 true，覆蓋排除它。
// - 11 §6：檢查標示的三種來源（重放成功、錨定的事件在衍生路徑上而且沒有 assertion FAIL、決策表通過檢查器），標示寫出實際檢查了什麼
//   （D265）。追溯矩陣的欄位：Scenario 欄、Lifecycle 欄；決策表和其他依據標在列上。
// - D252：已軟刪除的 Rule、Scenario 不算。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
	clearDerivedPathsCache()
	clearCoverageCaches()
})

async function setup() {
	const project = await makeStorageProject(cleanup)
	return project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
}

function indexOf(engine: FileNativePersistence): Promise<DerivedIndex> {
	return engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
}

type Model = Record<string, unknown>

/**
 * 門：closed —open→ opened —close→ closed；opened —lock→ locked —unlock→ opened。`broken` 宣告了、但沒有轉換進去（不在衍生路徑上）。
 * `assertions` 給 merifold 的 assertion（沒有標成必要，都是探索性的，D277）。
 */
function doorModel(assertions?: Record<string, unknown>): Model {
	return {
		kind: 'fsm',
		id: 'door',
		initial: 'closed',
		states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed', lock: 'locked' } }, locked: { on: { unlock: 'opened' } }, broken: { on: { open: 'opened' } } },
		...(assertions ? { assertions } : {}),
	}
}
/** 會 FAIL 的 assertion：門永遠不會鎖上。 */
const NEVER_LOCKED = { neverLocked: { kind: 'invariant', assert: { kind: 'not', of: { kind: 'state', is: 'locked' } } } }

/** 超過 `define()` 預算的合成（和 event-paths.test.ts 的 ring 相同）。 */
function ringModel(size: number): Model {
	const members: Record<string, string> = {}
	const events: Record<string, unknown> = {}
	for (let index = 0; index < size; index++) members[`m${index}`] = 'toggle'
	for (let index = 0; index < size; index++) events[`e${index}`] = [{ member: `m${index}`, event: 'flip' }, { member: `m${(index + 1) % size}`, event: 'flip' }]
	return { kind: 'composition', id: 'ring', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members, events }
}

const lifecycle = (model: Model = doorModel(), title = '門', events?: Record<string, unknown>) => ({ subject: { title, summary: '開、關、鎖' }, model, ...(events ? { events } : {}) })
const anchor = (lifecycleId: string, kind: Anchor['kind'], target: Readonly<{ event: string } | { state: string }>): Anchor => ({ lifecycleId, kind, ...target }) as Anchor

const ROLE_TABLE = (rules: DecisionTable['rules']): DecisionTable => ({
	conditions: [{ name: 'role', domain: ['admin', 'guest'] }],
	outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
	hitPolicy: 'unique',
	rules,
})
const PASSING = ROLE_TABLE([{ id: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { id: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }])
const WITH_GAP = ROLE_TABLE([{ id: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }])
const CONTRADICTORY = ROLE_TABLE([{ id: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { id: 'adminNo', when: { role: 'admin' }, then: { allowed: 'no' } }, { id: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }])
/** 什麼都沒說的表：每個組合都宣告成不可能，沒有規則（0 個可能的組合，沒有缺口也沒有矛盾）。 */
const EMPTY = { ...ROLE_TABLE([]), infeasible: [{ when: {}, why: '還沒決定' }] } as DecisionTable

const steps = [{ keyword: 'when' as const, text: '開門' }, { keyword: 'then' as const, text: '門是開的' }]

/** 一份涵蓋每一種依據和缺口的規格（tmp 代號 → ID）。 */
async function fixture(engine: FileNativePersistence, model: Model = doorModel()): Promise<Record<string, string>> {
	const L = 'tmp:door'
	const rule = (alias: string, extra: Record<string, unknown> = {}) => ({ statement: alias.slice(4), alias, ...extra })
	const operations: SemanticOperation[] = [
		{ op: 'create', kind: 'lifecycle', alias: L, data: lifecycle(model, '門', { unlock: { condition: true } }) },
		{
			op: 'create',
			kind: 'feature',
			alias: 'tmp:f',
			data: {
				title: '門禁',
				summary: '門的行為',
				rules: [
					rule('tmp:invariantState', { anchors: [anchor(L, 'invariant', { state: 'locked' })] }),
					rule('tmp:invariantEvent', { anchors: [anchor(L, 'invariant', { event: 'lock' })] }),
					rule('tmp:invariantUnreachable', { anchors: [anchor(L, 'invariant', { state: 'broken' })] }),
					rule('tmp:permission', { anchors: [anchor(L, 'permission', { event: 'lock' })] }),
					rule('tmp:data', { anchors: [anchor(L, 'data', { event: 'open' })] }),
					rule('tmp:condition', { anchors: [anchor(L, 'condition', { event: 'unlock' })] }),
					rule('tmp:tableEmpty', { decisionTable: EMPTY }),
					rule('tmp:scenario'),
					rule('tmp:blockedScenario'),
					rule('tmp:tablePasses', { decisionTable: PASSING }),
					rule('tmp:tableGap', { decisionTable: WITH_GAP }),
					rule('tmp:tableContradiction', { decisionTable: CONTRADICTORY }),
					rule('tmp:tableOnLifecycle', { decisionTable: { conditions: [{ name: 'door', lifecycleId: L }], outputs: [{ name: 'allowed', domain: ['yes', 'no'] }], hitPolicy: 'unique', rules: [{ id: 'any', when: {}, then: { allowed: 'yes' } }] } }),
					rule('tmp:definition', { definition: true }),
					rule('tmp:several', { anchors: [anchor(L, 'invariant', { state: 'opened' }), anchor(L, 'permission', { event: 'close' })], decisionTable: PASSING }),
					rule('tmp:nothing'),
				],
			},
		},
		{ op: 'create', kind: 'contract', alias: 'tmp:c', data: { title: '門的契約', summary: '關門', constrains: ['tmp:f'], clauses: [{ statement: 'clause', alias: 'tmp:clause', anchors: [anchor(L, 'invariant', { event: 'close' })] }] } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:walks', data: { title: '開門再鎖上', steps, demonstrates: ['tmp:scenario', 'tmp:several', 'tmp:f'], eventPath: { lifecycleId: L, events: ['open', 'lock'] } } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:blocked', data: { title: '直接鎖上', steps, demonstrates: ['tmp:blockedScenario'], eventPath: { lifecycleId: L, events: ['lock'] } } },
	]
	return (await applySemanticBatch(engine, { operations })).aliases
}

const rowOf = (report: CoverageReport, id: string): CoverageRow => {
	const row = report.rows.find(item => item.nodeId === id)
	if (!row) throw new Error(`no row ${id}`)
	return row
}
const kinds = (row: CoverageRow) => row.evidence.map(item => item.kind)

describe('test-basis coverage (P1-15; 11 §6, D264)', () => {
	it('counts each kind of accepted evidence, reports the kinds per row, and leaves gaps where there is none (acceptance 1–5)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const report = await computeCoverage(await indexOf(engine))
		const status = (alias: string) => rowOf(report, ids[alias]!).status

		// 1. invariant 錨點：錨定的狀態、事件在衍生路徑上，Lifecycle 檢查通過 → 依據，Lifecycle 欄標「衍生路徑的證據」。
		for (const alias of ['tmp:invariantState', 'tmp:invariantEvent', 'tmp:clause']) {
			const row = rowOf(report, ids[alias]!)
			expect(row.status).toBe('covered')
			expect(kinds(row)).toEqual(['invariant_anchor'])
			expect(row.lifecycle.map(cell => cell.status)).toEqual(['derived_path_evidence'])
			expect(row.evidence[0]!.assumptions).toEqual(LIFECYCLE_ANALYSIS_ASSUMPTIONS)
		}
		expect(rowOf(report, ids['tmp:clause']!).nodeKind).toBe('clause')
		// 錨定的狀態不在衍生路徑上 → 不算。
		expect(status('tmp:invariantUnreachable')).toBe('gap')
		expect(rowOf(report, ids['tmp:invariantUnreachable']!).lifecycle.map(cell => cell.status)).toEqual(['not_on_derived_path'])

		// 2. permission 錨點：事件可達只顯示「事件可達」，不算覆蓋。
		const permission = rowOf(report, ids['tmp:permission']!)
		expect(permission.status).toBe('gap')
		expect(permission.evidence).toEqual([])
		expect(permission.lifecycle).toEqual([expect.objectContaining({ kind: 'permission', event: 'lock', status: 'event_reachable' })])

		// 3. 通過檢查器的決策表算進覆蓋；有缺口、有矛盾的不算。引用 Lifecycle 的表照樣檢查。
		expect(kinds(rowOf(report, ids['tmp:tablePasses']!))).toEqual(['decision_table'])
		expect(kinds(rowOf(report, ids['tmp:tableOnLifecycle']!))).toEqual(['decision_table'])
		expect(status('tmp:tableGap')).toBe('gap')
		expect(status('tmp:tableContradiction')).toBe('gap')

		// 4. data（和 condition 一樣只能錨定事件）錨點沒有其他依據 → 缺口；沒有任何依據的 Rule 也是缺口。
		expect(status('tmp:data')).toBe('gap')
		expect(rowOf(report, ids['tmp:data']!).lifecycle.map(cell => cell.status)).toEqual(['listed'])
		expect(status('tmp:nothing')).toBe('gap')

		// Scenario `demonstrates` 是依據；`demonstrates` Feature 不展開到 Rule。
		expect(kinds(rowOf(report, ids['tmp:scenario']!))).toEqual(['scenario'])
		expect(rowOf(report, ids['tmp:scenario']!).evidence[0]).toMatchObject({ kind: 'scenario', scenarioId: ids['tmp:walks'] })

		// 5. 每一列列出全部的依據和種類。
		const several = rowOf(report, ids['tmp:several']!)
		expect(kinds(several)).toEqual(['scenario', 'decision_table', 'invariant_anchor'])
		expect(several.lifecycle.map(cell => [cell.kind, cell.status])).toEqual([['invariant', 'derived_path_evidence'], ['permission', 'event_reachable']])
		for (const evidence of several.evidence) expect(evidence.claim.length).toBeGreaterThan(0)

		expect(report.columns).toEqual(['scenario', 'lifecycle'])
		expect(report.summary).toEqual({ counted: 16, covered: 8, gaps: 8, excluded: 1 })
	})

	it('reports a condition Rule without other evidence as a coverage gap, even when its event is on a derived path (acceptance 4)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const row = rowOf(await computeCoverage(await indexOf(engine)), ids['tmp:condition']!)
		expect(row).toMatchObject({ status: 'gap', evidence: [] })
		expect(row.lifecycle).toEqual([expect.objectContaining({ kind: 'condition', event: 'unlock', status: 'listed', mark: expect.objectContaining({ source: 'anchored_event_on_derived_path' }) })])
	})

	it('does not count a decision table with no feasible combination as evidence and gives it no checker mark (derived from D264)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const row = rowOf(await computeCoverage(await indexOf(engine)), ids['tmp:tableEmpty']!)
		expect(row).toMatchObject({ status: 'gap', evidence: [], marks: [] })
	})

	it('reports coverage gaps that do not block G2 under the default setting, and block only when the setting says so (acceptance 6; D90, D265)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const index = await indexOf(engine)
		const report = await computeCoverage(index)
		const gapIds = report.rows.filter(row => row.status === 'gap').map(row => row.nodeId)
		expect(report.gaps.map(gap => gap.nodeId)).toEqual(gapIds)
		expect(gapIds).toContain(ids['tmp:permission'])
		expect(report.gaps.every(gap => gap.category === 'coverage_gap' && gap.blocking === false)).toBe(true)
		// 追溯矩陣和 G2 共用同一份計算：設定改成阻擋時，同樣的列變成阻擋。
		const blocking = await computeCoverage(index, { gapsBlock: true })
		expect(blocking.gaps.map(gap => [gap.nodeId, gap.blocking])).toEqual(gapIds.map(id => [id, true]))
		expect(blocking.rows).toEqual(report.rows)
	})

	it('adds check marks that say what was checked, without changing whether a row is covered (acceptance 7; D250, D265)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const report = await computeCoverage(await indexOf(engine))

		// 重放成功的 Scenario 格有標示；走不通的 Scenario 照樣是依據，只是沒有標示。
		const replayed = rowOf(report, ids['tmp:scenario']!).scenarios
		expect(replayed).toEqual([{ scenarioId: ids['tmp:walks'], mark: { source: 'event_path_replay', claim: expect.stringMatching(/eventPath replayed on the Lifecycle model/u) } }])
		const blocked = rowOf(report, ids['tmp:blockedScenario']!)
		expect(blocked.status).toBe('covered')
		expect(blocked.scenarios).toEqual([{ scenarioId: ids['tmp:blocked'] }])

		// 錨定的事件在衍生路徑上、沒有 assertion FAIL：Lifecycle 格有標示；data 錨點有標示仍然是缺口。
		const data = rowOf(report, ids['tmp:data']!)
		expect(data.lifecycle[0]!.mark).toEqual({ source: 'anchored_event_on_derived_path', claim: expect.stringMatching(/on a path derived from the Lifecycle model.*no failing assertion/u) })
		expect(data.status).toBe('gap')
		// 狀態錨點沒有這個標示（11 §6 只寫「錨定的事件」）。
		expect(rowOf(report, ids['tmp:invariantState']!).lifecycle[0]!.mark).toBeUndefined()

		// 決策表通過檢查器：標在列上，寫出檢查了幾個組合。
		expect(rowOf(report, ids['tmp:tablePasses']!).marks).toEqual([{ source: 'decision_table_checker', claim: expect.stringMatching(/examined all 2 feasible combination\(s\).*unique hit policy.*none is contradictory/u) }])
		expect(rowOf(report, ids['tmp:tableGap']!).marks).toEqual([])
		// 標示裡沒有籠統的「checked」。
		const claims = report.rows.flatMap(row => [...row.marks, ...row.scenarios.flatMap(cell => cell.mark ?? []), ...row.lifecycle.flatMap(cell => cell.mark ?? [])].map(mark => mark.claim))
		expect(claims.length).toBeGreaterThan(0)
		for (const claim of claims) expect(claim).not.toMatch(/\bchecked\b/iu)
	})

	it('keeps invariant evidence under a failing exploratory assertion, but drops the anchored-event mark (D277, D279; 11 §6)', async () => {
		const engine = await setup()
		const ids = await fixture(engine, doorModel(NEVER_LOCKED))
		const report = await computeCoverage(await indexOf(engine))
		expect(kinds(rowOf(report, ids['tmp:invariantEvent']!))).toEqual(['invariant_anchor'])
		expect(rowOf(report, ids['tmp:invariantEvent']!).lifecycle[0]!.mark).toBeUndefined()
		expect(rowOf(report, ids['tmp:data']!).lifecycle[0]!.mark).toBeUndefined()
	})

	it('does not count an invariant anchor whose Lifecycle check did not finish (D279)', async () => {
		const engine = await setup()
		const created = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:ring', data: lifecycle(ringModel(12), '環') },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '環', summary: '切換', rules: [{ statement: '切換之後', alias: 'tmp:r', anchors: [anchor('tmp:ring', 'invariant', { event: 'e0' }), anchor('tmp:ring', 'permission', { event: 'e1' })] }] } },
		] })
		const row = rowOf(await computeCoverage(await indexOf(engine)), created.aliases['tmp:r']!)
		expect(row.status).toBe('gap')
		expect(row.lifecycle.map(cell => cell.status)).toEqual(['check_incomplete', 'check_incomplete'])
	})

	it('does not count anchors and decision tables on a deleted Lifecycle (D110, D252; derived from 11 §7.5)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const stored = (await engine.collection('lifecycle').read(ids['tmp:door']!))!
		expect((await engine.collection('lifecycle').delete({ id: ids['tmp:door']!, expectedRevision: stored.revision })).ok).toBe(true)
		const report = await computeCoverage(await indexOf(engine))
		expect(rowOf(report, ids['tmp:invariantState']!).status).toBe('gap')
		expect(rowOf(report, ids['tmp:invariantState']!).lifecycle.map(cell => [cell.status, cell.mark])).toEqual([['lifecycle_deleted', undefined]])
		expect(rowOf(report, ids['tmp:permission']!).lifecycle.map(cell => cell.status)).toEqual(['lifecycle_deleted'])
		// 錨定的事件照樣在衍生路徑上，但 Lifecycle 已軟刪除，不標檢查標示。
		expect(rowOf(report, ids['tmp:data']!).lifecycle.map(cell => [cell.status, cell.mark])).toEqual([['lifecycle_deleted', undefined]])
		expect(rowOf(report, ids['tmp:tableOnLifecycle']!).status).toBe('gap')
		// 重放成功但 Lifecycle 已軟刪除：Scenario 照樣是依據，沒有標示。
		expect(rowOf(report, ids['tmp:scenario']!).scenarios).toEqual([{ scenarioId: ids['tmp:walks'] }])
	})

	it('leaves deleted Rules out and stops counting a deleted Scenario (D252)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const scenario = (await engine.collection('scenario').read(ids['tmp:walks']!))!
		expect((await engine.collection('scenario').delete({ id: ids['tmp:walks']!, expectedRevision: scenario.revision })).ok).toBe(true)
		const feature = (await readSemanticNode(engine, 'feature', ids['tmp:f']!))!
		const rules = feature.data.rules.map(rule => rule.id === ids['tmp:nothing'] ? { id: rule.id, deleted: true as const } : rule)
		expect((await updateSemanticNode(engine, 'feature', { id: feature.id, expectedRevision: feature.revision, data: { ...feature.data, rules } })).ok).toBe(true)
		const report = await computeCoverage(await indexOf(engine))
		expect(report.rows.some(row => row.nodeId === ids['tmp:nothing'])).toBe(false)
		expect(rowOf(report, ids['tmp:scenario']!).status).toBe('gap')
		expect(kinds(rowOf(report, ids['tmp:several']!))).toEqual(['decision_table', 'invariant_anchor'])
	})
})

describe('domain definition Rules (D267, D280)', () => {
	it('leaves a Rule marked definition: true out of coverage instead of reporting a gap', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const report = await computeCoverage(await indexOf(engine))
		const row = rowOf(report, ids['tmp:definition']!)
		expect(row).toMatchObject({ definition: true, status: 'excluded', evidence: [] })
		expect(report.gaps.some(gap => gap.nodeId === row.nodeId)).toBe(false)
		expect(rowOf(report, ids['tmp:nothing']!).definition).toBe(false)
	})

	it('stores definition only as true on a Rule, treats false as absent and refuses it on a Clause', async () => {
		const engine = await setup()
		const refusal = async (promise: Promise<unknown>) => {
			try {
				await promise
			}
			catch (error) {
				if (error instanceof SemanticValidationError) return error.diagnostics.map(item => [item.code, item.path])
				throw error
			}
			throw new Error('expected a refusal')
		}
		expect(await refusal(createSemanticNode(engine, 'feature', { title: 'D', summary: 'd', rules: [{ statement: 'A', definition: 'yes' as never }] }))).toEqual([['semantic.invalid_value', '/rules/0/definition']])
		const created = await createSemanticNode(engine, 'feature', { title: 'D', summary: 'd', rules: [{ statement: 'A', definition: true }, { statement: 'B', definition: false }] })
		expect(created.data.rules.map(rule => rule.definition)).toEqual([true, undefined])
		expect(await refusal(createSemanticNode(engine, 'contract', { title: 'C', summary: 'c', constrains: [created.id], clauses: [{ statement: 'X', definition: true } as never] }))).toEqual([['semantic.unknown_field', '/clauses/0/definition']])
		expect(await refusal(createSemanticNode(engine, 'contract', { title: 'C', summary: 'c', constrains: [created.id], clauses: [{ statement: 'X', definition: false } as never] }))).toEqual([['semantic.unknown_field', '/clauses/0/definition']])
	})

	it('refuses to move a definition Rule into a Contract until the flag is cleared (a Clause has no definition field)', async () => {
		const engine = await setup()
		const feature = await createSemanticNode(engine, 'feature', { title: 'D', summary: 'd', rules: [{ statement: '詞彙', definition: true }] })
		const contract = await createSemanticNode(engine, 'contract', { title: 'C', summary: 'c', constrains: [feature.id], clauses: [] })
		const ruleId = feature.data.rules[0]!.id
		try {
			await applySemanticBatch(engine, { operations: [{ op: 'move', id: ruleId, to: contract.id }], expectedRevisions: { [feature.id]: feature.revision, [contract.id]: contract.revision } })
			throw new Error('expected a refusal')
		}
		catch (error) {
			if (!(error instanceof SemanticBatchError)) throw error
			expect(error.diagnostics.map(item => item.code)).toEqual(['semantic.conversion_drops_field'])
		}
	})
})

describe('human-accepted evidence and waivers bound to a digest (D278)', () => {
	it('counts a Decision that accepts other evidence while the node keeps the digest it was bound to', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const index = await indexOf(engine)
		const target = ids['tmp:nothing']!
		const digest = pinDigestOf(index, PRODUCT_IMPACT_POLICY, target)!
		const decisions = (decision: CoverageDecision) => (id: string) => id === target ? [decision] : []
		const nodeDigest = (id: string) => pinDigestOf(index, PRODUCT_IMPACT_POLICY, id)

		// 預設的來源沒有 Decision（P1-16 之前）。
		expect(rowOf(await computeCoverage(index), target).status).toBe('gap')
		const accepted = rowOf(await computeCoverage(index, { decisions: decisions({ id: 'd1', kind: 'accept_as_evidence', digest }), nodeDigest }), target)
		expect(accepted.status).toBe('covered')
		expect(accepted.evidence).toEqual([{ kind: 'accepted', decisionId: 'd1', claim: expect.stringContaining('Decision d1'), assumptions: [] }])
		// 豁免不是驗證依據；digest 不同（內容改了）不算；沒有目前的 digest 可以比對時不算。
		expect(rowOf(await computeCoverage(index, { decisions: decisions({ id: 'd2', kind: 'waive', digest }), nodeDigest }), target).status).toBe('gap')
		expect(rowOf(await computeCoverage(index, { decisions: decisions({ id: 'd3', kind: 'accept_as_evidence', digest: 'sha256:other' }), nodeDigest }), target).status).toBe('gap')
		expect(rowOf(await computeCoverage(index, { decisions: decisions({ id: 'd4', kind: 'accept_as_evidence', digest }) }), target).status).toBe('gap')

		// 改了 Rule 的內容之後，同一筆 Decision 失效。
		const feature = (await readSemanticNode(engine, 'feature', ids['tmp:f']!))!
		const rules = feature.data.rules.map(rule => rule.id === target ? { ...rule, statement: '改過的內容' } : rule)
		expect((await updateSemanticNode(engine, 'feature', { id: feature.id, expectedRevision: feature.revision, data: { ...feature.data, rules } })).ok).toBe(true)
		clearDerivedIndexCache()
		const changed = await indexOf(engine)
		expect(rowOf(await computeCoverage(changed, { decisions: decisions({ id: 'd1', kind: 'accept_as_evidence', digest }), nodeDigest: id => pinDigestOf(changed, PRODUCT_IMPACT_POLICY, id) }), target).status).toBe('gap')
	})

	it('reads necessary assertions from the envelope: only a failing assertion marked necessary counts (D277)', () => {
		const data = lifecycle(doorModel({ ...NEVER_LOCKED, alsoNeverLocked: NEVER_LOCKED.neverLocked }))
		const facts = lifecycleFacts(data)
		expect(facts.status).toBe('complete')
		expect(necessaryAssertionFailures(data, facts)).toEqual([])
		expect(necessaryAssertionFailures({ ...data, assertions: { neverLocked: { necessary: true }, alsoNeverLocked: {} } }, facts)).toEqual(['neverLocked'])
		expect(necessaryAssertionFailures({ ...data, assertions: { neverLocked: { necessary: false } } }, facts)).toEqual([])
	})

	it('drops invariant evidence under an unwaived necessary assertion failure and restores it with a waiver that the claim names (D265, D278, D279)', () => {
		const base: LifecycleView = { deleted: false, facts: lifecycleFacts(lifecycle(doorModel(NEVER_LOCKED))), necessaryFailures: [] }
		const onLocked = anchor('019a0000-0000-7000-8000-0000000000aa', 'invariant', { state: 'locked' })
		expect(anchorCell(onLocked, base).cell.status).toBe('derived_path_evidence')
		expect(anchorCell(onLocked, base).evidence!.claim).not.toMatch(/waived by Decision/u)
		expect(anchorCell(onLocked, { ...base, necessaryFailures: ['neverLocked'] })).toEqual({ cell: expect.objectContaining({ status: 'necessary_assertion_failed' }) })
		const waived = anchorCell(onLocked, { ...base, necessaryFailures: ['neverLocked'], waiver: 'decision-w1' }).evidence
		expect(waived).toMatchObject({ kind: 'invariant_anchor', state: 'locked' })
		expect(waived!.claim).toMatch(/neverLocked are waived by Decision decision-w1 \(D278\)/u)
	})

	it('treats anchors that a truncated derivation did not reach as check incomplete, and still counts the ones on the listed paths (D276)', () => {
		const data = lifecycle(doorModel())
		const truncated = lifecycleFacts(data, { maxCases: 1 })
		expect(truncated.derived).toBe('truncated')
		expect(truncated.status).toBe('complete')
		const view: LifecycleView = { deleted: false, facts: truncated, necessaryFailures: [] }
		const id = '019a0000-0000-7000-8000-0000000000aa'
		const listed = [...truncated.events][0]!
		const unlisted = ['open', 'close', 'lock', 'unlock'].find(event => !truncated.events.has(event))!
		expect(anchorCell(anchor(id, 'invariant', { event: listed }), view).cell.status).toBe('derived_path_evidence')
		expect(anchorCell(anchor(id, 'invariant', { event: unlisted }), view)).toEqual({ cell: expect.objectContaining({ status: 'check_incomplete' }) })
		expect(anchorCell(anchor(id, 'permission', { event: unlisted }), view).cell.status).toBe('check_incomplete')
		// 完整的衍生路徑上沒有的狀態才是 `not_on_derived_path`。
		expect(anchorCell(anchor(id, 'invariant', { state: 'broken' }), { ...view, facts: lifecycleFacts(data) }).cell.status).toBe('not_on_derived_path')
	})

	it('binds a Lifecycle waiver to the model digest: editing only the envelope keeps it, editing the model ends it (D278)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const lifecycleId = ids['tmp:door']!
		const resourceOf = async () => {
			clearDerivedIndexCache()
			return (await indexOf(engine)).resources.find(item => item.id === lifecycleId)!
		}
		const waiver = (digest: string) => (id: string): readonly CoverageDecision[] => id === lifecycleId ? [{ id: 'w', kind: 'waive', digest }] : []
		const digest = lifecycleDigest(doorModel())
		expect(lifecycleView(await resourceOf(), waiver(digest)).waiver).toBe('w')
		expect(lifecycleView(await resourceOf()).waiver).toBeUndefined()

		const update = async (data: ReturnType<typeof lifecycle>) => {
			const stored = (await engine.collection('lifecycle').read(lifecycleId))!
			await applySemanticBatch(engine, { operations: [{ op: 'update', id: lifecycleId, data }], expectedRevisions: { [lifecycleId]: stored.revision } })
		}
		await update(lifecycle(doorModel(), '大門'))
		expect(lifecycleView(await resourceOf(), waiver(digest)).waiver).toBe('w')
		await update(lifecycle(doorModel(NEVER_LOCKED), '大門'))
		expect(lifecycleView(await resourceOf(), waiver(digest)).waiver).toBeUndefined()
	})
})
