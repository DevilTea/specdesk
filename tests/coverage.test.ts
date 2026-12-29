import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import { clearSnapshotDigestCache, engineSnapshot } from '../src/platform/derived-index/snapshot'
import { pinDigestOf } from '../src/platform/impact/semantic-diff'
import type { LifecycleAnchor as Anchor } from '../src/platform/semantic/anchors'
import { applySemanticBatch, SemanticBatchError, type SemanticOperation } from '../src/platform/semantic/batch'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { anchorCell, clearCoverageCaches, computeCoverage, EVIDENCE_LEVELS, LIFECYCLE_ANALYSIS_ASSUMPTIONS, lifecycleFacts, lifecycleView, necessaryAssertionPointers, necessaryAssertionFailures, strongestEvidenceLevel, type CoverageDecision, type CoverageReport, type CoverageRow, type LifecycleView } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { lifecycleCompiledName, lifecycleElementIdOfName, lifecycleElementsDigest, type LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { lifecycleModelOf } from '../src/platform/semantic/lifecycle-model'
import { createSemanticNode } from '../src/platform/semantic/nodes'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, ORDER_NOUNS, ORDER_RULES, revisionOf, write } from './support/expressions'
import { elementsOf, keyViewOf, lifecycleIds } from './support/lifecycle-elements'
import { softDelete, updateRule } from './support/semantic'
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
// - D278：「接受為驗證依據」和豁免都是綁定 digest 的 Decision，內容改變就失效；Lifecycle 的豁免綁行為投影的 digest，只改說明和 key
//   不失效（D323、D339）。必要標示寫在 assertion 元素上（D323）。
// - D321（F-02 驗收 4）：名詞不是需求，不在覆蓋的單位裡；Rule 沒有 `definition` 欄位（D267、D280 的定義類 Rule 拿掉）。
// - 11 §6：檢查標示的三種來源（重放成功、錨定的事件在衍生路徑上而且沒有 assertion FAIL、決策表通過檢查器），標示寫出實際檢查了什麼
//   （D265）。追溯矩陣的欄位：Scenario 欄、Lifecycle 欄；決策表和其他依據標在列上。
// - D58：已軟刪除的 Rule、Scenario 不算；所屬的 Feature 已軟刪除的 Rule 實際上也算已刪除（11 §2〔推得：D58、D321〕），不算。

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

/** 角色（名詞 role：admin、guest）× 允許的表（W-03e 的 key 檢視）；每張表的名稱不同（名稱空間，D324）。 */
let roleTables = 0
const ROLE_TABLE = (rules: Record<string, unknown>[]): Record<string, unknown> => ({
	key: `roleTable${roleTables += 1}`,
	inputs: ['role'],
	outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }],
	hitPolicy: 'unique',
	rules,
})
const PASSING = () => ROLE_TABLE([{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }])
const WITH_GAP = () => ROLE_TABLE([{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }])
const CONTRADICTORY = () => ROLE_TABLE([{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'adminNo', when: { role: 'admin' }, then: { allowed: 'no' } }, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }])
/** 什麼都沒說的表：每個組合都宣告成不可能，沒有規則（0 個可能的組合，沒有缺口也沒有矛盾）。 */
const EMPTY = () => ({ ...ROLE_TABLE([]), infeasible: [{ when: {}, why: '還沒決定' }] })
const ROLE_NOUN = { op: 'create' as const, kind: 'noun' as const, data: { key: 'role', title: '角色', definition: [{ text: '使用者的角色。' }], type: { type: 'enum', values: ['admin', 'guest'] } } }

const steps = { when: [{ text: [{ text: '開門' }] }], then: [{ text: [{ text: '門是開的' }] }] }

/** 一份涵蓋每一種依據和缺口的規格（tmp 代號 → ID）。 */
async function fixture(engine: FileNativePersistence, model: Model = doorModel()): Promise<Record<string, string>> {
	const L = 'tmp:door'
	const rule = (alias: string, extra: Record<string, unknown> = {}, parent = 'tmp:f'): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent, statement: alias.slice(4), ...extra } })
	const operations: SemanticOperation[] = [
		{ op: 'create', kind: 'lifecycle', alias: L, data: keyViewOf(lifecycle(model, '門', { unlock: { condition: true } })) },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '門的行為' } },
		ROLE_NOUN,
		rule('tmp:invariantState', { anchors: [anchor(L, 'invariant', { state: 'locked' })] }),
		rule('tmp:invariantEvent', { anchors: [anchor(L, 'invariant', { event: 'lock' })] }),
		rule('tmp:invariantUnreachable', { anchors: [anchor(L, 'invariant', { state: 'broken' })] }),
		rule('tmp:permission', { anchors: [anchor(L, 'permission', { event: 'lock' })] }),
		rule('tmp:data', { anchors: [anchor(L, 'data', { event: 'open' })] }),
		rule('tmp:condition', { anchors: [anchor(L, 'condition', { event: 'unlock' })] }),
		rule('tmp:tableEmpty', { decisionTable: EMPTY() }),
		rule('tmp:scenario'),
		rule('tmp:blockedScenario'),
		rule('tmp:tablePasses', { decisionTable: PASSING() }),
		rule('tmp:tableGap', { decisionTable: WITH_GAP() }),
		rule('tmp:tableContradiction', { decisionTable: CONTRADICTORY() }),
		rule('tmp:tableOnLifecycle', { decisionTable: { key: 'doorTable', inputs: [{ lifecycleId: L }], outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }], hitPolicy: 'unique', rules: [{ key: 'any', when: {}, then: { allowed: 'yes' } }] } }),
		// 領域定義寫成名詞（D321），不是 Rule：不在覆蓋裡，也不需要排除的標示。
		{ op: 'create', kind: 'noun', alias: 'tmp:definition', data: { key: 'door', title: '門', definition: [{ text: '可以開關、上鎖的出入口。' }] } },
		rule('tmp:several', { anchors: [anchor(L, 'invariant', { state: 'opened' }), anchor(L, 'permission', { event: 'close' })], decisionTable: PASSING() }),
		rule('tmp:nothing'),
		// 共用政策 Feature 的 Rule（D336：原本的 Clause 改寫成 Rule），用 constrains 連到門禁。
		{ op: 'create', kind: 'feature', alias: 'tmp:c', data: { title: '門的政策', summary: '關門' } },
		rule('tmp:clause', { anchors: [anchor(L, 'invariant', { event: 'close' })], constrains: ['tmp:f'] }, 'tmp:c'),
		{ op: 'create', kind: 'scenario', alias: 'tmp:walks', data: { title: '開門再鎖上', ...steps, demonstrates: ['tmp:scenario', 'tmp:several', 'tmp:f'], eventPath: { lifecycleId: L, events: ['open', 'lock'] } } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:blocked', data: { title: '直接鎖上', ...steps, demonstrates: ['tmp:blockedScenario'], eventPath: { lifecycleId: L, events: ['lock'] } } },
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
		expect(rowOf(report, ids['tmp:clause']!)).toMatchObject({ nodeKind: 'rule', parent: ids['tmp:c'], file: `semantic/rules/${ids['tmp:clause']}.json` })
		// 錨定的狀態不在衍生路徑上 → 不算。
		expect(status('tmp:invariantUnreachable')).toBe('gap')
		expect(rowOf(report, ids['tmp:invariantUnreachable']!).lifecycle.map(cell => cell.status)).toEqual(['not_on_derived_path'])

		// 2. permission 錨點：事件可達只顯示「事件可達」，不算覆蓋。
		const permission = rowOf(report, ids['tmp:permission']!)
		expect(permission.status).toBe('gap')
		expect(permission.evidence).toEqual([])
		expect(permission.lifecycle).toEqual([expect.objectContaining({ kind: 'permission', event: expect.any(String), status: 'event_reachable' })])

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
		expect(report.summary).toEqual({ counted: 16, covered: 8, gaps: 8, byLevel: { structure: 5, examples: 0, sampled: 0, bounded: 0, proved: 3 }, normalization: { counted: 16, structured: 13, notNeeded: 0, hints: 0 }, exampleTargets: { counts: { not_hit: 9, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 0 }, textOnly: 11 }, operationOutcomes: { operations: 0, counts: { not_hit: 0, unchecked: 0, unreachable: 0, no_expected: 0, not_evaluable: 0, inconclusive: 0, mismatch: 0, passed: 0 }, gaps: 0 } })
	})

	it('marks each covered Rule with its strongest evidence level and counts the covered Rules by it, without changing what counts as covered (D451 (6); D264, D306)', async () => {
		const engine = await setup()
		await fixture(engine)
		const report = await computeCoverage(await indexOf(engine))
		for (const row of report.rows) {
			if (row.status === 'gap') {
				expect(row).not.toHaveProperty('strongestLevel')
				continue
			}
			const levels = row.evidence.map(evidence => EVIDENCE_LEVELS.indexOf(evidence.level))
			expect(row.strongestLevel).toBe(EVIDENCE_LEVELS[Math.max(...levels)])
		}
		const byLevel = report.summary.byLevel
		expect(EVIDENCE_LEVELS.reduce((sum, level) => sum + byLevel[level], 0)).toBe(report.summary.covered)
		for (const level of EVIDENCE_LEVELS) expect(byLevel[level]).toBe(report.rows.filter(row => row.strongestLevel === level).length)
	})

	it('picks the strongest of the evidence levels, from structure up to proved, and none for no evidence (D451 (6); D306)', () => {
		expect(strongestEvidenceLevel([])).toBeUndefined()
		expect(strongestEvidenceLevel([{ level: 'structure' }])).toBe('structure')
		expect(strongestEvidenceLevel([{ level: 'sampled' }, { level: 'structure' }, { level: 'examples' }])).toBe('sampled')
		expect(strongestEvidenceLevel([{ level: 'examples' }, { level: 'proved' }, { level: 'sampled' }])).toBe('proved')
		expect(strongestEvidenceLevel([{ level: 'bounded' }, { level: 'sampled' }])).toBe('bounded')
		expect(strongestEvidenceLevel([{ level: 'bounded' }, { level: 'proved' }])).toBe('proved')
	})

	// D451 第 (6) 點：例子列求值到 Rule 的定義時最強是例子求值一致；錨點寫了 `assume`、抽樣通過時是抽樣通過；只被 `demonstrates`、
	// 列沒有求值到它的定義時照舊算有依據（D264），但最強只到結構（D451 的例子 (6)）。期望值照 11 §6 的層級寫死，不從實作的順序推。
	it('labels a Rule examples, sampled or structure by the evidence it really has, and counts each in byLevel (D451 (6); D306, D312, D368)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const payment = { subject: { title: '付款', summary: '訂單的付款狀態。' }, model: { kind: 'fsm', id: 'payment', initial: 'draft', states: { draft: { on: { submit: 'awaitingPayment' } }, awaitingPayment: { on: { paymentAccepted: 'paid' } }, paid: {} } }, events: { paymentAccepted: { condition: true } } }
		const goods = (unitPrice: string) => [{ unitPrice, quantity: '1' }]
		const { aliases: ids } = await write(engine, [
			...ORDER_NOUNS,
			...ORDER_RULES,
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:payment', data: keyViewOf(payment) },
			{ op: 'create', kind: 'rule', alias: 'tmp:invariant', data: { parent: 'tmp:order', statement: '等待付款時，折價券不超過小計。',
				expression: { predicates: { couponWithinSubtotal: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } } } },
				anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'couponWithinSubtotal' }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:text', data: { parent: 'tmp:order', statement: '只有文字。' } },
			// 落在錨定處的一列：錨點的 Predicate 在它上面成立。它也 `demonstrates` 運費（Scenario 要 `demonstrates` 一條 Rule），但沒有預期欄，列沒有求值到運費的定義：運費的第一筆依據是結構。
			{ op: 'create', kind: 'scenario', alias: 'tmp:waiting', data: { title: '等待付款', when: ['顧客結帳'], then: ['看到結果'], demonstrates: ['tmp:shipping'],
				examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:payment' }], expects: [], rows: [{ source: 'requirement', values: { items: goods('500'), coupon: '0', payment: 'awaitingPayment' }, expect: {} }] } } },
			// 運費的列求值到運費的公式（例子求值一致）；同一個 Scenario 也 `demonstrates` 只有文字的 Rule，列沒有求值到它的定義（結構）。
			{ op: 'create', kind: 'scenario', alias: 'tmp:fee', data: { title: '運費', when: ['顧客結帳'], then: ['看到運費'], demonstrates: ['tmp:shipping', 'tmp:text'],
				examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [{ source: 'requirement', values: { items: goods('999'), coupon: '0' }, expect: { shipping: '80' } }] } } },
		])
		// 錨點寫上 `assume`（折價券是 0）：滿足它的樣本上 Predicate 都成立，是抽樣通過（D368）。
		const invariant = (await readSemanticNodeById(engine, ids['tmp:invariant']!)).view!.node.data
		const anchors = (invariant.anchors as JsonObject[]).map(item => ({ ...item, assume: { op: 'eq', args: [{ noun: ids['tmp:coupon']! }, { literal: { type: 'money', currency: 'TWD', value: '0' } }] } }))
		await write(engine, [{ op: 'update', id: ids['tmp:invariant']!, data: { ...invariant, anchors } }], { [ids['tmp:invariant']!]: await revisionOf(engine, 'rule', ids['tmp:invariant']!) })

		const report = await computeCoverage(await indexOf(engine))
		const rowOf = (alias: string) => report.rows.find(row => row.nodeId === ids[alias])!
		expect(rowOf('tmp:shipping')).toMatchObject({ status: 'covered', strongestLevel: 'examples' })
		// 最強的不是第一筆：運費的依據依 Scenario 的順序是結構、例子求值一致。
		expect(rowOf('tmp:shipping').evidence.map(item => [item.kind, item.level])).toEqual([['scenario', 'structure'], ['scenario', 'examples']])
		expect(rowOf('tmp:invariant')).toMatchObject({ status: 'covered', strongestLevel: 'sampled' })
		// D451 的例子 (6)：只被 `demonstrates`，照舊算有依據，最強是結構。
		expect(rowOf('tmp:text')).toMatchObject({ status: 'covered', strongestLevel: 'structure' })
		expect(rowOf('tmp:text').evidence.map(item => [item.kind, item.level])).toEqual([['scenario', 'structure']])
		expect(rowOf('tmp:subtotal').status).toBe('gap')
		expect(rowOf('tmp:subtotal')).not.toHaveProperty('strongestLevel')
		expect(report.summary).toMatchObject({ counted: 4, covered: 3, gaps: 1, byLevel: { structure: 1, examples: 1, sampled: 1, bounded: 0, proved: 0 } })
	})

	it('reports a condition Rule without other evidence as a coverage gap, even when its event is on a derived path (acceptance 4)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const row = rowOf(await computeCoverage(await indexOf(engine)), ids['tmp:condition']!)
		expect(row).toMatchObject({ status: 'gap', evidence: [] })
		expect(row.lifecycle).toEqual([expect.objectContaining({ kind: 'condition', event: expect.any(String), status: 'listed', mark: expect.objectContaining({ source: 'anchored_event_on_derived_path' }) })])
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
		expect(rowOf(report, ids['tmp:tablePasses']!).marks).toEqual([{ source: 'decision_table_checker', claim: expect.stringMatching(/found no gap and no contradiction under the unique hit policy: every possible input is answered/u) }])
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
		// 這個環是照舊的 1,000,000 工作量上限做的「超過上限」的模型（D421 之後預設是 4,000,000）；檔案最後的 afterEach 改回預設。
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 1_000_000 })
		const engine = await setup()
		const created = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:ring', data: keyViewOf(lifecycle(ringModel(12), '環')) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '環', summary: '切換' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '切換之後', anchors: [anchor('tmp:ring', 'invariant', { event: 'e0' }), anchor('tmp:ring', 'permission', { event: 'e1' })] } },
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

	it('leaves deleted Rules and the Rules of a deleted Feature out, and stops counting a deleted Scenario (D58; 11 §2〔推得：D58、D321〕)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const scenario = (await engine.collection('scenario').read(ids['tmp:walks']!))!
		expect((await engine.collection('scenario').delete({ id: ids['tmp:walks']!, expectedRevision: scenario.revision })).ok).toBe(true)
		await softDelete(engine, 'rule', ids['tmp:nothing']!)
		const report = await computeCoverage(await indexOf(engine))
		expect(report.rows.some(row => row.nodeId === ids['tmp:nothing'])).toBe(false)
		expect(rowOf(report, ids['tmp:scenario']!).status).toBe('gap')
		expect(kinds(rowOf(report, ids['tmp:several']!))).toEqual(['decision_table', 'invariant_anchor'])
		// 共用政策 Feature 軟刪除：它的 Rule 實際上算已刪除，不在覆蓋裡。
		expect(report.rows.some(row => row.nodeId === ids['tmp:clause'])).toBe(true)
		await softDelete(engine, 'feature', ids['tmp:c']!)
		clearCoverageCaches()
		expect((await computeCoverage(await indexOf(engine))).rows.some(row => row.nodeId === ids['tmp:clause'])).toBe(false)
	})
})

describe('nouns are not requirements (D321; F-02 acceptance 4)', () => {
	it('leaves nouns out of coverage: no row, no gap and nothing to exclude', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const report = await computeCoverage(await indexOf(engine))
		const noun = ids['tmp:definition']!
		expect(report.rows.some(row => row.nodeId === noun)).toBe(false)
		expect(report.gaps.some(gap => gap.nodeId === noun)).toBe(false)
		// 每一列都是 Rule；沒有「排除」的狀態，counted 就是列數。
		expect(new Set(report.rows.map(row => row.nodeKind))).toEqual(new Set(['rule']))
		expect(new Set(report.rows.map(row => row.status))).toEqual(new Set(['covered', 'gap']))
		expect(report.summary.counted).toBe(report.rows.length)
		expect(Object.keys(rowOf(report, ids['tmp:nothing']!))).not.toContain('definition')
	})

	it('refuses definition on a Rule: the field is gone, true or false alike', async () => {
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
		const feature = await createSemanticNode(engine, 'feature', { title: 'D', summary: 'd' })
		for (const definition of [true, false, 'yes'])
			expect(await refusal(createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: 'A' }], definition } as never)), String(definition)).toEqual([['semantic.unknown_field', '/definition']])
		const batch = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', data: { parent: feature.id, statement: 'A', definition: true } }] }).catch((error: unknown) => {
			throw error instanceof SemanticBatchError ? new SemanticValidationError(error.message, error.diagnostics) : error
		}))
		expect(batch).toEqual([['semantic.unknown_field', '/operations/0/data/definition']])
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
		expect(accepted.evidence).toEqual([{ kind: 'accepted', level: 'structure', decisionId: 'd1', claim: expect.stringContaining('Decision d1'), assumptions: [] }])
		// 豁免不是驗證依據；digest 不同（內容改了）不算；沒有目前的 digest 可以比對時不算。
		expect(rowOf(await computeCoverage(index, { decisions: decisions({ id: 'd2', kind: 'waive', digest, covers: [] }), nodeDigest }), target).status).toBe('gap')
		expect(rowOf(await computeCoverage(index, { decisions: decisions({ id: 'd3', kind: 'accept_as_evidence', digest: 'sha256:other' }), nodeDigest }), target).status).toBe('gap')
		expect(rowOf(await computeCoverage(index, { decisions: decisions({ id: 'd4', kind: 'accept_as_evidence', digest }) }), target).status).toBe('gap')

		// 改了 Rule 的內容之後，同一筆 Decision 失效。
		await updateRule(engine, target, data => ({ ...data, statement: [{ text: '改過的內容' }] }))
		clearDerivedIndexCache()
		const changed = await indexOf(engine)
		expect(rowOf(await computeCoverage(changed, { decisions: decisions({ id: 'd1', kind: 'accept_as_evidence', digest }), nodeDigest: id => pinDigestOf(changed, PRODUCT_IMPACT_POLICY, id) }), target).status).toBe('gap')
	})

	it('reads necessary assertions from the assertion elements: only a failing assertion marked necessary counts (D323)', () => {
		const data = elementsOf(lifecycle(doorModel({ ...NEVER_LOCKED, alsoNeverLocked: NEVER_LOCKED.neverLocked })))
		const facts = lifecycleFacts(data)
		expect(facts.status).toBe('complete')
		expect(necessaryAssertionFailures(data, facts)).toEqual([])
		const marked = structuredClone(data) as unknown as { machines: Record<string, { assertions: Record<string, { necessary: boolean }> }> }
		marked.machines[data.root]!.assertions[lifecycleIds(data).assertion('neverLocked')]!.necessary = true
		// 只改必要標示：行為投影變了（D339），快取的事實照樣適用（同一份 Config）。
		expect(necessaryAssertionFailures(marked, lifecycleFacts(marked))).toEqual(['neverLocked'])
	})

	it('drops invariant evidence under an unwaived necessary assertion failure and restores it with a waiver that the claim names (D265, D278, D279)', () => {
		const doc = elementsOf(lifecycle(doorModel(NEVER_LOCKED)))
		const base: LifecycleView = { deleted: false, facts: lifecycleFacts(doc), model: lifecycleModelOf(doc)!, necessaryFailures: [] }
		const onLocked = anchor('019a0000-0000-7000-8000-0000000000aa', 'invariant', { state: lifecycleIds(doc).state('locked').state })
		expect(anchorCell(onLocked, base).cell.status).toBe('derived_path_evidence')
		expect(anchorCell(onLocked, base).evidence!.claim).not.toMatch(/waived by Decision/u)
		expect(anchorCell(onLocked, { ...base, necessaryFailures: ['neverLocked'] })).toEqual({ cell: expect.objectContaining({ status: 'necessary_assertion_failed' }) })
		const waived = anchorCell(onLocked, { ...base, necessaryFailures: ['neverLocked'], waiver: 'decision-w1' }).evidence
		expect(waived).toMatchObject({ kind: 'invariant_anchor', state: onLocked.state })
		expect(waived!.claim).toContain('state locked')
		expect(waived!.claim).toMatch(/neverLocked are waived by Decision decision-w1 \(D278\)/u)
		// 豁免只涵蓋不成立的：沒有查完的必要 assertion 有沒有豁免都是沒有查完（D278、D568）。
		for (const waiver of [{}, { waiver: 'decision-w1' }]) expect(anchorCell(onLocked, { ...base, necessaryUndecided: ['neverLocked'], ...waiver })).toEqual({ cell: expect.objectContaining({ status: 'check_incomplete' }) })
		expect(anchorCell(onLocked, { ...base, necessaryFailures: ['neverLocked'], necessaryUndecided: ['other'], waiver: 'decision-w1' }).cell.status).toBe('check_incomplete')
	})

	it('treats anchors that a truncated derivation did not reach as check incomplete, and still counts the ones on the listed paths (D276)', () => {
		const data: LifecycleElements = elementsOf(lifecycle(doorModel()))
		const truncated = lifecycleFacts(data, { maxCases: 1 })
		expect(truncated.derived).toBe('truncated')
		expect(truncated.status).toBe('complete')
		const view: LifecycleView = { deleted: false, facts: truncated, model: lifecycleModelOf(data)!, necessaryFailures: [] }
		const id = '019a0000-0000-7000-8000-0000000000aa'
		// 衍生路徑在 ID 名稱模式的 Config 上算（D337）：事實裡是編譯名稱，錨點是元素 ID。
		const listed = lifecycleElementIdOfName([...truncated.events][0]!)!
		const unlisted = ['open', 'close', 'lock', 'unlock'].map(key => lifecycleIds(data).event(key)).find(event => !truncated.events.has(lifecycleCompiledName(event)))!
		expect(anchorCell(anchor(id, 'invariant', { event: listed }), view).cell.status).toBe('derived_path_evidence')
		expect(anchorCell(anchor(id, 'invariant', { event: unlisted }), view)).toEqual({ cell: expect.objectContaining({ status: 'check_incomplete' }) })
		expect(anchorCell(anchor(id, 'permission', { event: unlisted }), view).cell.status).toBe('check_incomplete')
		// 完整的衍生路徑上沒有的狀態才是 `not_on_derived_path`。
		expect(anchorCell(anchor(id, 'invariant', { state: lifecycleIds(data).state('broken').state }), { ...view, facts: lifecycleFacts(data) }).cell.status).toBe('not_on_derived_path')
	})

	it('binds a Lifecycle waiver to the behavior digest: editing only wording keeps it, editing the model ends it (D278, D323, D339)', async () => {
		const engine = await setup()
		const ids = await fixture(engine)
		const lifecycleId = ids['tmp:door']!
		const resourceOf = async () => {
			clearDerivedIndexCache()
			return (await indexOf(engine)).resources.find(item => item.id === lifecycleId)!
		}
		/** 門永遠不會鎖上：必要，而且不成立。 */
		const required = (model: Model, title = '大門') => {
			const view = keyViewOf(lifecycle(model, title, { unlock: { condition: true } })) as unknown as { machines: { door: { assertions: { neverLocked: { necessary: boolean } } } } }
			view.machines.door.assertions.neverLocked.necessary = true
			return view
		}
		const waiver = (digest: string, data: unknown) => (id: string): readonly CoverageDecision[] => id === lifecycleId ? [{ id: 'w', kind: 'waive', digest, covers: necessaryAssertionPointers(data) }] : []
		const update = async (data: unknown) => {
			const stored = (await engine.collection('lifecycle').read(lifecycleId))!
			await applySemanticBatch(engine, { operations: [{ op: 'update', id: lifecycleId, data: data as never }], expectedRevisions: { [lifecycleId]: stored.revision } })
			return (await engine.collection('lifecycle').read(lifecycleId))!.data
		}
		const first = await update(required(doorModel(NEVER_LOCKED)))
		const waived = waiver(lifecycleElementsDigest(first), first)
		expect(lifecycleView(await resourceOf(), waived).waiver).toBe('w')
		expect(lifecycleView(await resourceOf()).waiver).toBeUndefined()

		// 只改文字：digest 不變，豁免照算。改了模型：不算，照新的 digest 重新豁免才算。
		await update(required(doorModel(NEVER_LOCKED), '前門'))
		expect(lifecycleView(await resourceOf(), waived).waiver).toBe('w')
		const longer = doorModel({ ...NEVER_LOCKED, neverClosed: { kind: 'invariant', assert: { kind: 'not', of: { kind: 'state', is: 'closed' } } } })
		const changed = await update(required(longer))
		expect(lifecycleView(await resourceOf(), waived).waiver).toBeUndefined()
		expect(lifecycleView(await resourceOf(), waiver(lifecycleElementsDigest(changed), changed)).waiver).toBe('w')
	})
})

afterEach(() => { setCheckLimits(undefined) })
