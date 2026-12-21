import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, DerivedIndex, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { computeImpact } from '../src/platform/impact/impact'
import { blocksMerge } from '../src/platform/derived-index/validate'
import { anchorPredicateKeyView, resolveAnchorPredicateName } from '../src/platform/semantic/anchor-predicate-key-view'
import { validateAnchorsField } from '../src/platform/semantic/anchors'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { anchorCell, clearCoverageCaches, computeCoverage, INVARIANT_EXAMPLES_ASSUMPTIONS, LIFECYCLE_ANALYSIS_ASSUMPTIONS, type CoverageReport, type CoverageRow, type InvariantExamples, type LifecycleView } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { analyzeExamples } from '../src/platform/semantic/examples-check'
import { ExpressionWorld } from '../src/platform/semantic/expression-world'
import { indexExamplesContext } from '../src/platform/semantic/index-contributors'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, refusal, refusalOf, revisionOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { restore, softDelete } from './support/semantic'

// 驗收依據（W-03g1，docs/plan/phase-1.md 的 W-03g1 列；11 §6「測試依據覆蓋」「invariant 錨點連到 Predicate 時」「邊界覆蓋」「檢查標示」、§7.3、§7.4）：
// (1) invariant 錨點的 `predicate`：只有 invariant 能寫，ID 格式不對寫入拒絕；不存在或種類不對擋 merge（D312 第 4 點、D110）；MCP 寫名稱、存 ID（11 §7.3〔推得〕）。
// (2) 「例子表都成立」照 D355：列經過的每個快照都算；依位置進來、求不出 Predicate 的列排除並列成資訊，依 `demonstrates` 進來的算未完成；只看 Predicate 和它的依賴上的
//     已知矛盾；D279 的第 1、3 個條件照舊（D312 第 4 點）；列落在錨定處、Predicate 不成立是已知矛盾（D327）。
// (3) 邊界覆蓋照 11 §6，只列成資訊（D328；定義照設計第三版 §3.5）。
// (4) 證據帶 kind、level、claim、assumptions（D265、D312）；invariant 錨點連到 Predicate 時層級是例子一致（D368 之前沒有 `assume`，不抽樣）。
// (5) 檢查標示新增例子表一致的來源（11 §6）。
// (6) 範圍是空的時依據不成立、算未完成（11 §6 的推得，D327）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
	clearDerivedPathsCache()
	clearEventPathReplayCache()
})

/** 付款：draft → awaitingPayment → paid／rejected。`archived` 宣告了、但沒有轉換進去（不在衍生路徑上）。 */
const PAYMENT: LegacyLifecycleInput = {
	subject: { title: '付款', summary: '訂單的付款狀態。' },
	model: { kind: 'fsm', id: 'payment', initial: 'draft', states: { draft: { on: { submit: 'awaitingPayment' } }, awaitingPayment: { on: { paymentAccepted: 'paid', paymentRejected: 'rejected' } }, paid: {}, rejected: {}, archived: {} } },
	events: { paymentAccepted: { condition: true }, paymentRejected: { condition: true } },
}

/** 等待付款時折價券不超過小計：invariant 錨點連到 Predicate（設計第三版 §2.6 的例子）。 */
const couponRule = (anchors: readonly JsonObject[] = [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'couponWithinSubtotal' }]): SemanticOperation => ({
	op: 'create',
	kind: 'rule',
	alias: 'tmp:invariant',
	data: {
		parent: 'tmp:order',
		statement: '等待付款時，折價券不超過小計。',
		expression: { predicates: { couponWithinSubtotal: { title: '折價券不超過小計', predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } } } },
		anchors: anchors as JsonObject[],
	},
})

const BASE: readonly SemanticOperation[] = [
	...ORDER_NOUNS,
	{ op: 'create', kind: 'noun', alias: 'tmp:paymentAmount', data: { key: 'paymentAmount', title: '付款金額', definition: '顧客付款的金額。', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
	...ORDER_RULES,
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:payment', data: keyViewOf(PAYMENT) },
]

type Ids = Readonly<Record<string, string>>

async function workspace(extra: readonly SemanticOperation[]): Promise<Readonly<{ engine: FileNativePersistence; ids: Ids }>> {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...BASE, ...extra])
	return { engine, ids: result.aliases }
}

const item = (unitPrice: string, quantity = '1') => ({ unitPrice, quantity })
const row = (values: JsonObject, expect: JsonObject = {}, source = 'requirement'): JsonObject => ({ source, values, expect })

/** 一個 Scenario（預設 `demonstrates` 運費的 Rule，不是錨點所在的 Rule）。 */
const scenario = (alias: string, data: JsonObject): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: { title: alias.slice(4), when: ['顧客結帳'], then: ['看到結果'], demonstrates: ['tmp:shipping'], ...data } })

/** 走到 awaitingPayment（`submit`）再付款成功：經過 draft、awaitingPayment，停在 paid。 */
const PAID_PATH = { lifecycleId: 'tmp:payment', events: ['submit', 'paymentAccepted'] }

/** 付款決策表：貨到付款 20000 元以下接受（`lte 20000`、`gt 20000`）。 */
const DECISION: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:decision', data: { parent: 'tmp:order', statement: '貨到付款 20000 元以下接受。',
	decisionTable: { key: 'paymentDecision', inputs: ['paymentMethod', 'paymentAmount'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'first',
		rules: [
			{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true } },
			{ key: 'codSmall', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { lte: '20000' } }, then: { allowed: true } },
			{ key: 'codLarge', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { gt: '20000' } }, then: { allowed: false } },
		] } } }

async function coverageOf(engine: FileNativePersistence): Promise<CoverageReport> {
	return computeCoverage(await indexOf(engine))
}

const rowOf = (report: CoverageReport, id: string): CoverageRow => report.rows.find(item => item.nodeId === id)!

/** 只留 invariant 錨點相關的診斷，精簡成 `[level, kind, code, path]`。 */
function brief(list: readonly ValidationDiagnostic[]): readonly (readonly [string, string, string, string])[] {
	return list.filter(item => item.code.startsWith('example.invariant') || (item.code === 'example.not_evaluable' && (item.example as { via?: string } | undefined)?.via !== undefined) || item.code.startsWith('anchor.predicate')).map(item => [item.level, item.kind ?? '', item.code, item.path] as const)
}

async function predicateIdOf(engine: FileNativePersistence, rule: string, key: string): Promise<string> {
	const predicates = ((await stored(engine, 'rule', rule)).expression as { predicates: Record<string, { key: string }> }).predicates
	return Object.entries(predicates).find(([, definition]) => definition.key === key)![0]
}

describe('the predicate of an invariant anchor (W-03g1 acceptance 1; 11 §7.3, D110, D312)', () => {
	it('stores the Predicate written by name as its ID and reads it back by name, so writing what was read changes nothing', async () => {
		const { engine, ids } = await workspace([couponRule()])
		const predicate = await predicateIdOf(engine, ids['tmp:invariant']!, 'couponWithinSubtotal')
		const data = await stored(engine, 'rule', ids['tmp:invariant']!)
		expect((data.anchors as JsonObject[])[0]).toMatchObject({ kind: 'invariant', predicate })
		const read = (await readSemanticNodeById(engine, ids['tmp:invariant']!)).view!
		expect((read.node.data.anchors as JsonObject[])[0]).toMatchObject({ predicate: 'couponWithinSubtotal' })
		const before = await revisionOf(engine, 'rule', ids['tmp:invariant']!)
		// 讀到的 key 檢視（錨點的 Predicate 寫名稱，公式和 Predicate 也是 key 檢視）原樣寫回。
		const { anchors, expression } = read.node.data as { anchors: JsonObject[]; expression: JsonObject }
		await write(engine, [{ op: 'update', id: ids['tmp:invariant']!, data: { ...data, expression, anchors } as JsonObject }], { [ids['tmp:invariant']!]: before })
		expect(await stored(engine, 'rule', ids['tmp:invariant']!)).toEqual(data)
		expect(blocksMerge(await validate(engine))).toEqual([])
	})

	it('refuses predicate on an anchor that is not invariant, a predicate that is not an ID, and a name that is not a live Predicate', async () => {
		const at = (code: string) => [code, `/operations/${BASE.length}/data/anchors/0/predicate`] as const
		const anchored = (anchor: JsonObject): SemanticOperation[] => [...BASE, { op: 'create', kind: 'rule', alias: 'tmp:bad', data: { parent: 'tmp:order', statement: '錨點', expression: { predicates: { p: { predicate: { op: 'gte', args: [{ noun: 'coupon' }, { literal: { type: 'money', currency: 'TWD', value: '0' } }] } } } }, anchors: [anchor] } }]
		const fresh = async (anchor: JsonObject) => {
			const { engine: other } = await expressionWorkspace(cleanup)
			return refusal(write(other, anchored(anchor)))
		}
		expect(await fresh({ lifecycleId: 'tmp:payment', event: 'submit', kind: 'data', predicate: 'p' })).toEqual([at('semantic.anchor_predicate_kind')])
		expect(await fresh({ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'noSuchPredicate' })).toEqual([at('semantic.anchor_predicate_unresolved')])
		// 公式的名稱不是 Predicate。
		expect(await fresh({ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'subtotal' })).toEqual([at('semantic.anchor_predicate_unresolved')])
		expect(await fresh({ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 42 })).toEqual([at('semantic.invalid_id')])
		// 資源本身看得出來的檢查（服務的寫入路徑共用同一份）。
		const lifecycleId = '019a0000-0000-7000-8000-000000000001'
		const state = '019a0000-0000-7000-8000-000000000002'
		expect(validateAnchorsField({ anchors: [{ lifecycleId, state, kind: 'invariant', predicate: 'not-an-id' }] }).map(item => [item.code, item.path])).toEqual([['semantic.invalid_id', '/anchors/0/predicate']])
		expect(validateAnchorsField({ anchors: [{ lifecycleId, event: state, kind: 'permission', predicate: lifecycleId }] }).map(item => [item.code, item.path])).toEqual([['semantic.anchor_predicate_kind', '/anchors/0/predicate']])
		expect(validateAnchorsField({ anchors: [{ lifecycleId, state, kind: 'invariant', predicate: lifecycleId }] })).toEqual([])
		// 一個地方一個 invariant 錨點，重複的判斷不看 `predicate`（D386）：訊息提示用 all 合併。
		const twice = validateAnchorsField({ anchors: [{ lifecycleId, state, kind: 'invariant', predicate: lifecycleId }, { lifecycleId, state, kind: 'invariant', predicate: state }] })
		expect(twice.map(item => item.code)).toEqual(['semantic.duplicate_anchor'])
		expect(twice[0]!.message).toMatch(/combine several conditions in one Predicate with all/u)
	})

	it('refuses a write that links two Predicates at the same place of a Rule, and points to all (D386)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const two = { couponWithinSubtotal: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } }, couponPositive: { predicate: { op: 'gte', args: [{ noun: 'coupon' }, { literal: { type: 'money', currency: 'TWD', value: '0' } }] } } }
		const place = { lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant' }
		const found = await refusalOf(write(engine, [...BASE, { op: 'create', kind: 'rule', alias: 'tmp:two', data: { parent: 'tmp:order', statement: '兩件事', expression: { predicates: two }, anchors: [{ ...place, predicate: 'couponWithinSubtotal' }, { ...place, predicate: 'couponPositive' }] } }]))
		expect(found.map(item => item.code)).toEqual(['semantic.duplicate_anchor'])
		expect(found[0]!.message).toContain('with all')
	})

	it('blocks the merge when the Predicate does not exist or is not a Predicate, only warns when it is deleted, and only warns on a deleted Rule (D110, D257)', async () => {
		const { engine, ids } = await workspace([couponRule()])
		const rule = ids['tmp:invariant']!
		const data = await stored(engine, 'rule', rule)
		const anchor = (data.anchors as JsonObject[])[0]!
		const rewrite = async (predicate: string) => write(engine, [{ op: 'update', id: rule, data: { ...data, anchors: [{ ...anchor, predicate }] } as JsonObject }], { [rule]: await revisionOf(engine, 'rule', rule) })
		const formulaId = Object.entries(((await stored(engine, 'rule', ids['tmp:subtotal']!)).expression as { formulas: Record<string, { key: string }> }).formulas).find(([, definition]) => definition.key === 'subtotal')![0]
		await rewrite('019a0000-0000-7000-8000-00000000abcd')
		expect(brief(await validate(engine))).toEqual([['error', '', 'anchor.predicate_missing', '/anchors/0/predicate']])
		await rewrite(formulaId)
		expect(brief(await validate(engine))).toEqual([['error', '', 'anchor.predicate_kind', '/anchors/0/predicate']])
		// 別的 Rule 的 Predicate，那條 Rule 已軟刪除：只警告。
		await rewrite(await predicateIdOf(engine, ids['tmp:shipping']!, 'freeShipping'))
		expect(brief(await validate(engine))).toEqual([])
		await softDelete(engine, 'rule', ids['tmp:shipping']!)
		expect(brief(await validate(engine))).toEqual([['warning', '', 'anchor.predicate_deleted', '/anchors/0/predicate']])
		// 錨點所在的 Rule 已軟刪除：error 降成 warning。
		await rewrite('019a0000-0000-7000-8000-00000000abcd')
		await softDelete(engine, 'rule', rule)
		expect(brief(await validate(engine))).toEqual([['warning', '', 'anchor.predicate_missing', '/anchors/0/predicate']])
	})
})

describe('the examples of an invariant anchor that links a Predicate (W-03g1 acceptance 2, 4, 6; 11 §6, D312, D327, D355)', () => {
	it('counts every snapshot a row passes, rows with a state column at the anchored state, and rows of a demonstrating Scenario with no position; the evidence is examples-level', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			// 路徑經過 awaitingPayment、停在 paid：只看最後狀態時不算。
			scenario('tmp:path', { eventPath: PAID_PATH, examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('500')], coupon: '100' })] } }),
			// 狀態欄：一列在 awaitingPayment（算），一列在 draft（不算）。
			scenario('tmp:state', { examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:payment' }], expects: [], rows: [row({ items: [item('300')], coupon: '300', payment: 'awaitingPayment' }), row({ items: [item('1')], coupon: '999', payment: 'draft' })] } }),
			// demonstrates 錨點所在的 Rule、在付款上沒有位置。
			scenario('tmp:demo', { demonstrates: ['tmp:invariant'], examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('80')], coupon: '0' })] } }),
		])
		expect(brief(await validate(engine))).toEqual([])
		const covered = rowOf(await coverageOf(engine), ids['tmp:invariant']!)
		expect(covered.lifecycle.map(cell => cell.status)).toEqual(['examples_consistent'])
		const evidence = covered.evidence.find(entry => entry.kind === 'invariant_anchor')!
		expect(evidence).toMatchObject({ kind: 'invariant_anchor', level: 'examples', predicate: await predicateIdOf(engine, ids['tmp:invariant']!, 'couponWithinSubtotal') })
		expect(evidence.claim).toMatch(/holds on 3 example row\(s\) \(2 at the anchored state awaitingPayment.*1 from Scenarios that demonstrate this Rule/u)
		expect(evidence.claim).not.toMatch(/checked/u)
		expect(evidence.assumptions).toEqual(INVARIANT_EXAMPLES_ASSUMPTIONS)
		expect(evidence.assumptions[0]).toMatch(/unchanged along the eventPath; the operation under test changes them as its effects say/u)
	})

	it('counts a row at an event anchor when its eventPath takes that event, and not otherwise (D355 point 1)', async () => {
		const anchors = [{ lifecycleId: 'tmp:payment', event: 'paymentAccepted', kind: 'invariant', predicate: 'couponWithinSubtotal' }]
		const taken = await workspace([couponRule(anchors), scenario('tmp:path', { eventPath: PAID_PATH, examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('500')], coupon: '100' })] } })])
		expect(rowOf(await coverageOf(taken.engine), taken.ids['tmp:invariant']!).lifecycle[0]!.status).toBe('examples_consistent')
		const notTaken = await workspace([couponRule(anchors), scenario('tmp:path', { eventPath: { lifecycleId: 'tmp:payment', events: ['submit'] }, examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('500')], coupon: '100' })] } })])
		expect(rowOf(await coverageOf(notTaken.engine), notTaken.ids['tmp:invariant']!).lifecycle[0]!.status).toBe('examples_empty')
	})

	it('reports a row at the anchored place whose Predicate is false as a known contradiction with the row\'s source hint, and drops the evidence (D327)', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			scenario('tmp:path', { eventPath: PAID_PATH, examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('500')], coupon: '100' }), row({ items: [item('100')], coupon: '200' }, {}, 'derived')] } }),
		])
		const found = (await validate(engine)).filter(item => item.code === 'example.invariant_violated')
		expect(brief(found)).toEqual([['advisory', 'knownContradiction', 'example.invariant_violated', '/examples/rows/1']])
		expect(found[0]!.node).toBe(ids['tmp:path'])
		expect(found[0]!.example).toMatchObject({ rule: ids['tmp:invariant'], anchor: 0, via: 'position', layer: 'predicate', source: 'derived', hint: expect.stringContaining('check the example first') })
		expect(rowOf(await coverageOf(engine), ids['tmp:invariant']!)).toMatchObject({ status: 'gap', lifecycle: [{ status: 'predicate_violated' }] })
	})

	it('counts a demonstrating row whose Predicate is false as a known contradiction too (derived from D327, D355)', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			scenario('tmp:demo', { demonstrates: ['tmp:invariant'], examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('100')], coupon: '200' })] } }),
		])
		expect(brief(await validate(engine))).toEqual([['advisory', 'knownContradiction', 'example.invariant_violated', '/examples/rows/0']])
		expect(rowOf(await coverageOf(engine), ids['tmp:invariant']!).lifecycle[0]!.status).toBe('predicate_violated')
	})

	it('leaves out rows at the anchored place that cannot compute the Predicate, as information; with no other row the scope is empty, which is unfinished (D355; acceptance 6)', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			// 沒有 coupon：求不出 Predicate。
			scenario('tmp:path', { eventPath: PAID_PATH, examples: { inputs: ['items'], expects: [], rows: [row({ items: [item('500')] })] } }),
		])
		const found = brief(await validate(engine))
		expect(found).toEqual([['advisory', 'information', 'example.invariant_out_of_scope', '/examples/rows/0']])
		const report = await coverageOf(engine)
		expect(rowOf(report, ids['tmp:invariant']!)).toMatchObject({ status: 'gap', lifecycle: [{ status: 'examples_empty' }] })
		expect(report.findings.filter(item => item.code === 'anchor.invariant_examples_empty')).toEqual([expect.objectContaining({ kind: 'unfinished', nodeId: ids['tmp:invariant'], path: '/anchors/0', message: expect.stringContaining('1 row(s) there cannot compute it') })])
	})

	it('treats an anchor without any row as unfinished, and a row of another Lifecycle position as no row (D327, D355)', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			// 在付款上有位置（draft），不在錨定處：不算，也不是依 demonstrates 進來。
			scenario('tmp:state', { demonstrates: ['tmp:invariant'], examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:payment' }], expects: [], rows: [row({ items: [item('1')], coupon: '999', payment: 'draft' })] } }),
		])
		expect(brief(await validate(engine))).toEqual([])
		const report = await coverageOf(engine)
		expect(rowOf(report, ids['tmp:invariant']!).lifecycle[0]!.status).toBe('examples_empty')
		expect(report.findings.map(item => [item.kind, item.code])).toContainEqual(['unfinished', 'anchor.invariant_examples_empty'])
	})

	it('reports a demonstrating row that cannot compute the Predicate as unfinished, and the anchor is not evidence (D355)', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			scenario('tmp:path', { eventPath: PAID_PATH, examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('500')], coupon: '100' })] } }),
			scenario('tmp:demo', { demonstrates: ['tmp:invariant'], examples: { inputs: ['coupon'], expects: [], rows: [row({ coupon: '0' })] } }),
		])
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:demo'])
		expect(brief(found)).toEqual([['advisory', 'unfinished', 'example.not_evaluable', '/examples/rows/0']])
		expect(found.find(item => item.code === 'example.not_evaluable')!.example).toMatchObject({ via: 'demonstrates', rule: ids['tmp:invariant'] })
		const covered = rowOf(await coverageOf(engine), ids['tmp:invariant']!)
		expect(covered.lifecycle.map(cell => cell.status)).toEqual(['examples_unfinished'])
		// 這條 Rule 有 Scenario `demonstrates` 它，那是依據；invariant 錨點不是。
		expect(covered.evidence.map(item => item.kind)).toEqual(['scenario'])
	})

	it('looks only at known contradictions on the Predicate and what it reads: a wrong shipping fee does not matter, a wrong subtotal anywhere does (D355 point 3)', async () => {
		const shipping = (expected: string) => scenario('tmp:fee', { eventPath: PAID_PATH, examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row({ items: [item('500')], coupon: '100' }, { shipping: expected })] } })
		// 同一列的運費寫錯：只是那個值上的矛盾。
		const wrongFee = await workspace([couponRule(), shipping('0')])
		expect((await validate(wrongFee.engine)).filter(item => item.code === 'example.mismatch')).toHaveLength(1)
		expect(rowOf(await coverageOf(wrongFee.engine), wrongFee.ids['tmp:invariant']!).lifecycle[0]!.status).toBe('examples_consistent')
		// 另一個不在範圍裡的 Scenario 把小計寫錯：小計是 Predicate 依賴的公式。
		const wrongSubtotal = await workspace([couponRule(), shipping('80'), scenario('tmp:sub', { demonstrates: ['tmp:subtotal'], examples: { inputs: ['items'], expects: ['subtotal'], rows: [row({ items: [item('500')] }, { subtotal: '400' })] } })])
		const cell = rowOf(await coverageOf(wrongSubtotal.engine), wrongSubtotal.ids['tmp:invariant']!).lifecycle[0]!
		expect(cell.status).toBe('predicate_contradiction')
	})

	it('keeps the first and third conditions of D279: the anchored state on a derived path, and no unwaived necessary assertion failure; the Lifecycle check status no longer counts (D312 point 4)', async () => {
		const { engine, ids } = await workspace([
			couponRule([{ lifecycleId: 'tmp:payment', state: 'archived', kind: 'invariant', predicate: 'couponWithinSubtotal' }]),
			scenario('tmp:state', { examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:payment' }], expects: [], rows: [row({ items: [item('300')], coupon: '0', payment: 'archived' })] } }),
		])
		// 列寫了 archived、Predicate 成立，但 archived 不在衍生路徑上。
		expect(brief(await validate(engine))).toEqual([])
		expect(rowOf(await coverageOf(engine), ids['tmp:invariant']!).lifecycle[0]!.status).toBe('not_on_derived_path')
		// 純函式：衍生路徑上、範圍有一列成立。
		const anchor = { lifecycleId: 'L', state: 'S', kind: 'invariant' as const, predicate: 'P' }
		const examples: InvariantExamples = { predicate: 'P', position: 1, demonstrates: 0, violated: [], unfinished: [], excluded: 0, incomplete: 0, outOfRange: 0, contradictions: [] }
		const model = { compiledStateKey: () => 'S', displayState: () => 'S', eventKey: () => 'E' } as unknown as LifecycleView['model']
		const view = (status: 'complete' | 'incomplete', necessaryFailures: readonly string[] = [], waiver?: string): LifecycleView => ({ deleted: false, model, facts: { status, derived: 'complete', events: new Set(), states: new Set(['S']), failing: [] }, necessaryFailures, ...(waiver ? { waiver } : {}) })
		expect(anchorCell(anchor, view('incomplete'), examples).cell.status).toBe('examples_consistent')
		expect(anchorCell(anchor, view('complete', ['must']), examples).cell.status).toBe('necessary_assertion_failed')
		const waived = anchorCell(anchor, view('complete', ['must'], 'decision-1'), examples)
		expect(waived.cell.status).toBe('examples_consistent')
		expect(waived.evidence!.claim).toContain('waived by Decision decision-1')
		// 沒有連到 Predicate 的錨點照舊看 Lifecycle 的檢查有沒有完成。
		expect(anchorCell({ lifecycleId: 'L', state: 'S', kind: 'invariant' }, view('incomplete')).cell.status).toBe('check_incomplete')
		expect(anchorCell({ lifecycleId: 'L', state: 'S', kind: 'invariant' }, view('complete')).evidence).toMatchObject({ level: 'structure', assumptions: LIFECYCLE_ANALYSIS_ASSUMPTIONS })
		// Predicate 解析不到：不是依據。
		expect(anchorCell(anchor, view('complete')).cell.status).toBe('predicate_unresolved')
	})

	it('checks nothing for an anchor on a deleted Lifecycle and does not count it (11 §6, D257)', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			scenario('tmp:demo', { demonstrates: ['tmp:invariant'], examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('100')], coupon: '200' })] } }),
		])
		await write(engine, [{ op: 'delete', id: ids['tmp:payment']! }], { [ids['tmp:payment']!]: await revisionOf(engine, 'lifecycle', ids['tmp:payment']!) })
		expect(brief(await validate(engine))).toEqual([])
		const report = await coverageOf(engine)
		expect(rowOf(report, ids['tmp:invariant']!).lifecycle[0]!.status).toBe('lifecycle_deleted')
		expect(report.findings.filter(item => item.code === 'anchor.invariant_examples_empty')).toEqual([])
	})

	it('evaluates the Predicate within the validation\'s shared budget: rows past it are check incomplete (11 §7.4)', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			scenario('tmp:demo', { demonstrates: ['tmp:invariant'], examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('100')], coupon: '0' })] } }),
		])
		const index = await indexOf(engine)
		const resource = index.resources.find(item => item.id === ids['tmp:demo'])!
		const spent = await analyzeExamples(resource.data, false, indexExamplesContext(index, {}, { invariants: true, budget: { remaining: 0 } }))
		expect(spent.invariants.map(item => item.status)).toEqual(['incomplete'])
		expect(spent.findings.map(item => [item.kind, item.code])).toEqual([['checkIncomplete', 'example.evaluation_incomplete']])
		const fresh = await analyzeExamples(resource.data, false, indexExamplesContext(index, {}, { invariants: true, budget: { remaining: 10 } }))
		expect(fresh.invariants.map(item => item.status)).toEqual(['holds'])
	})

	it('gives the focused validation of a written Scenario the same invariant findings as the whole Workspace (24 §1)', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			scenario('tmp:path', { eventPath: PAID_PATH, examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('100')], coupon: '200' })] } }),
			scenario('tmp:state', { examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:payment' }], expects: [], rows: [row({ items: [item('100')], coupon: '200', payment: 'awaitingPayment' })] } }),
			scenario('tmp:demo', { demonstrates: ['tmp:invariant'], examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('100')], coupon: '200' })] } }),
		])
		const full = await validate(engine)
		for (const alias of ['tmp:path', 'tmp:state', 'tmp:demo']) {
			const file = `semantic/scenarios/${ids[alias]}.json`
			const expected = full.filter(item => item.file === file)
			expect(brief(expected)).toEqual([['advisory', 'knownContradiction', 'example.invariant_violated', '/examples/rows/0']])
			clearFocusedCache()
			expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(expected)
		}
	})
})

describe('evidence levels and the examples check mark (W-03g1 acceptance 4, 5; 11 §6, D265, D312)', () => {
	it('labels every piece of evidence with kind, level, claim and assumptions', async () => {
		const { engine } = await workspace([couponRule(), DECISION, scenario('tmp:demo', { demonstrates: ['tmp:invariant'], examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('80')], coupon: '0' })] } }), scenario('tmp:plain', {})])
		const report = await coverageOf(engine)
		const evidence = report.rows.flatMap(entry => entry.evidence)
		// Scenario、invariant 錨點連到 Predicate、通過檢查器的決策表都在。
		expect(new Set(evidence.map(entry => entry.kind === 'invariant_anchor' && 'predicate' in entry ? 'linked' : entry.kind))).toEqual(new Set(['scenario', 'linked', 'decision_table']))
		const marked = new Set(report.rows.flatMap(entry => entry.scenarios.filter(cell => cell.examplesMark).map(cell => cell.scenarioId)))
		for (const entry of evidence) {
			expect(Object.keys(entry)).toEqual(expect.arrayContaining(['kind', 'level', 'claim', 'assumptions']))
			const expected = entry.kind === 'invariant_anchor' && 'predicate' in entry ? 'examples' : entry.kind === 'decision_table' ? 'proved' : entry.kind === 'scenario' && marked.has(entry.scenarioId) ? 'examples' : 'structure'
			expect(entry.level).toBe(expected)
		}
		// 例子表都一致的 Scenario 是例子求值一致，沒有例子表的 Scenario 是結構（D306、D312〔推得〕）。
		expect(evidence.filter(entry => entry.kind === 'scenario').map(entry => entry.level).sort()).toEqual(['examples', 'structure'])
	})

	it('marks the Scenario cells of a Scenario whose rows all agree, says how many rows and what was compared, and does not change coverage (11 §6)', async () => {
		const { engine, ids } = await workspace([
			scenario('tmp:good', { examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row({ items: [item('999')], coupon: '0' }, { shipping: '80' }), row({ items: [item('1000')], coupon: '0' }, { shipping: '0' })] } }),
			scenario('tmp:bad', { examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row({ items: [item('999')], coupon: '0' }, { shipping: '0' })] } }),
			scenario('tmp:plain', {}),
		])
		const shipping = rowOf(await coverageOf(engine), ids['tmp:shipping']!)
		const cell = (alias: string) => shipping.scenarios.find(item => item.scenarioId === ids[alias])!
		expect(cell('tmp:good').examplesMark).toEqual({ source: 'examples_consistent', claim: expect.stringMatching(/2 row\(s\) evaluate consistently on the formulas, decision tables and Lifecycle: 2 expected value\(s\)/u) })
		expect(cell('tmp:bad').examplesMark).toBeUndefined()
		expect(cell('tmp:plain').examplesMark).toBeUndefined()
		expect(shipping.status).toBe('covered')
		expect(shipping.evidence.filter(item => item.kind === 'scenario')).toHaveLength(3)
	})
})

describe('boundary coverage (W-03g1 acceptance 3; 11 §6, D328)', () => {
	it('reports thresholds with examples on both sides and domain ends, and lists the uncovered ones as information only', async () => {
		const one = await workspace([scenario('tmp:fee', { examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row({ items: [item('999')], coupon: '0' }, { shipping: '80' })] } })])
		const before = await coverageOf(one.engine)
		const row1 = rowOf(before, one.ids['tmp:shipping']!)
		// freeShipping：折扣後金額 ≥ 1000，切換點是差 −1 和 0；只有 999（差 −1）。
		expect(row1.boundaries).toMatchObject({ rows: 1, thresholds: { covered: 0, total: 1 } })
		expect(row1.boundaries!.claim).toMatch(/1 row\(s\) reach this Rule; thresholds with examples on both sides: 0\/1/u)
		const uncovered = before.findings.filter(item => item.code === 'example.boundary_uncovered' && item.nodeId === one.ids['tmp:shipping'])
		expect(uncovered.map(item => item.kind)).toEqual(uncovered.map(() => 'information'))
		expect(uncovered.some(item => item.message.includes('d = 0') && item.path.startsWith('/expression/predicates/'))).toBe(true)
		// 不屬於四種：不改變覆蓋（沒有依據就是缺口，有例子不加依據）。
		expect(row1.status).toBe('covered')

		const both = await workspace([scenario('tmp:fee', { examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row({ items: [item('999')], coupon: '0' }, { shipping: '80' }), row({ items: [item('1000')], coupon: '0' }, { shipping: '0' })] } })])
		const after = await coverageOf(both.engine)
		const row2 = rowOf(after, both.ids['tmp:shipping']!)
		expect(row2.boundaries).toMatchObject({ rows: 2, thresholds: { covered: 1, total: 1 } })
		// 值域端點：運費的 min 0（第二列算出 0）、折價券的 min 0（兩列都給 0）。
		expect(row2.boundaries!.domainEnds).toEqual({ covered: 2, total: 2 })
		expect(after.findings.filter(item => item.code === 'example.boundary_uncovered' && item.nodeId === both.ids['tmp:shipping'])).toEqual([])
	})

	it('counts the switch points of decision table cells: x and x + s for lte x, and needs a row on each', async () => {
		const rows = (amounts: readonly string[]) => scenario('tmp:pay', { demonstrates: ['tmp:decision'], examples: { inputs: ['paymentMethod', 'paymentAmount'], expects: ['paymentDecision.allowed'], rows: amounts.map(amount => row({ paymentMethod: 'cashOnDelivery', paymentAmount: amount }, { 'paymentDecision.allowed': Number(amount) <= 20000 })) } })
		const one = await workspace([DECISION, rows(['20000'])])
		const partial = rowOf(await coverageOf(one.engine), one.ids['tmp:decision']!).boundaries!
		// `lte 20000` 和 `gt 20000` 的切換點相同（20000、20001），算一個門檻。
		expect(partial.thresholds).toEqual({ covered: 0, total: 1 })
		expect(partial.uncovered).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'threshold', missing: ['20001'] })]))
		const two = await workspace([DECISION, rows(['20000', '20001'])])
		expect(rowOf(await coverageOf(two.engine), two.ids['tmp:decision']!).boundaries!.thresholds).toEqual({ covered: 1, total: 1 })
	})
})

// W-03g1 第一輪 review 的修正：每一個都改壞實作確認過會失敗（見 PR 說明）。
describe('review fixes (W-03g1 review round 1)', () => {
	/** 小計的上限 1000：明細超過時算出超出宣告範圍的結果（D314）。P、Q 都讀它。 */
	const CAPPED: readonly SemanticOperation[] = [
		{ op: 'create', kind: 'rule', alias: 'tmp:cap', data: { parent: 'tmp:order', statement: '上限 1000。', expression: { formulas: { capped: { type: { type: 'money', currency: 'TWD', scale: 0, max: '1000' }, expression: { formula: 'subtotal' } } } } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:p', data: { parent: 'tmp:order', statement: 'P', expression: { predicates: { pAwaiting: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'capped' }] } } } }, anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'pAwaiting' }] } },
		{ op: 'create', kind: 'rule', alias: 'tmp:q', data: { parent: 'tmp:order', statement: 'Q', expression: { predicates: { qPaid: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'capped' }] } } } }, anchors: [{ lifecycleId: 'tmp:payment', state: 'paid', kind: 'invariant', predicate: 'qPaid' }] } },
	]
	const STATE = ['items', 'coupon', { lifecycleId: 'tmp:payment' }]

	/** 決策表的欄讀 P（P 讀 capped）：求欄的值時超出範圍的是 capped。 */
	const CAP_TABLE: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:capTable', data: { parent: 'tmp:order', statement: '依 P 決定。',
		decisionTable: { key: 'capDecision', inputs: ['pAwaiting'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique',
			rules: [{ key: 'yes', when: { pAwaiting: true }, then: { ok: true } }, { key: 'no', when: { pAwaiting: false }, then: { ok: false } }] } } }

	/** 決策表的欄讀中間的公式 viaCap（viaCap 讀 capped）：欄讀的定義不是 Predicate，也不是超出範圍的公式。 */
	const VIA_TABLE: readonly SemanticOperation[] = [
		{ op: 'create', kind: 'rule', alias: 'tmp:via', data: { parent: 'tmp:order', statement: '經過。', expression: { formulas: { viaCap: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { formula: 'capped' } } } } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:viaTable', data: { parent: 'tmp:order', statement: '依 viaCap 決定。',
			decisionTable: { key: 'viaDecision', inputs: ['viaCap'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first',
				rules: [{ key: 'small', when: { viaCap: { lte: '500' } }, then: { ok: true } }, { key: 'large', when: { viaCap: { gt: '500' } }, then: { ok: false } }] } } },
	]

	// 五條路徑：求錨點的 Predicate、預期欄就是那個公式、預期欄是讀它的 Predicate、決策表的欄讀 Predicate、決策表的欄讀中間的公式（失敗的是 Predicate、欄或中間的公式，
	// 超出範圍的是 capped）。
	for (const via of ['invariant', 'expect', 'expect a dependent', 'decision table column', 'decision table column via a formula'] as const) {
		it(`records an out-of-range result on the formula that is out of range, whichever way it is found (via ${via}; D314, D355 point 3)`, async () => {
			const b = {
				'invariant': scenario('tmp:b', { examples: { inputs: STATE, expects: [], rows: [row({ items: [item('2000')], coupon: '0', payment: 'awaitingPayment' })] } }),
				'expect': scenario('tmp:b', { demonstrates: ['tmp:cap'], examples: { inputs: ['items'], expects: ['capped'], rows: [row({ items: [item('2000')] }, { capped: '2000' })] } }),
				'expect a dependent': scenario('tmp:b', { examples: { inputs: ['items', 'coupon'], expects: ['pAwaiting'], rows: [row({ items: [item('2000')], coupon: '0' }, { pAwaiting: true })] } }),
				'decision table column': scenario('tmp:b', { examples: { inputs: ['items', 'coupon'], expects: ['capDecision.ok'], rows: [row({ items: [item('2000')], coupon: '0' }, { 'capDecision.ok': true })] } }),
				'decision table column via a formula': scenario('tmp:b', { examples: { inputs: ['items'], expects: ['viaDecision.ok'], rows: [row({ items: [item('2000')] }, { 'viaDecision.ok': false })] } }),
			}[via]
			const extra = via === 'decision table column' ? [CAP_TABLE] : via === 'decision table column via a formula' ? VIA_TABLE : []
			const { engine, ids } = await workspace([...CAPPED, ...extra,
				scenario('tmp:a', { examples: { inputs: STATE, expects: [], rows: [row({ items: [item('500')], coupon: '0', payment: 'awaitingPayment' }), row({ items: [item('500')], coupon: '0', payment: 'paid' })] } }),
				b])
			const capped = Object.keys(((await stored(engine, 'rule', ids['tmp:cap']!)).expression as { formulas: JsonObject }).formulas)[0]!
			const found = (await validate(engine)).filter(item => item.code === 'formula.result_out_of_range')
			// 例子列發現的那一筆記在情境上；抽樣自己也會找到同一個公式（W-03g2），那一筆記在 Rule 上，只有一筆。
			expect(found.filter(item => item.example).map(item => (item.example as { definition?: string }).definition)).toEqual([capped])
			expect(found.filter(item => item.sampling).map(item => [item.node, item.sampling!.definition])).toEqual([[ids['tmp:cap'], capped]])
			const report = await coverageOf(engine)
			// Q 不在 b 的範圍裡，但讀同一個公式：兩條路徑發現時結果相同。
			expect([rowOf(report, ids['tmp:p']!).lifecycle[0]!.status, rowOf(report, ids['tmp:q']!).lifecycle[0]!.status]).toEqual(['predicate_contradiction', 'predicate_contradiction'])
		})
	}

	it('gives no examples check mark when the eventPath is blocked or not fully replayed (11 §6)', async () => {
		// 這個環是照舊的 1,000,000 工作量上限做的「超過上限」的模型（D421 之後預設是 4,000,000）。
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 1_000_000 })
		try {
			const members: Record<string, string> = {}
			const events: Record<string, unknown> = {}
			for (let index = 0; index < 12; index++) {
				members[`m${index}`] = 'toggle'
				events[`e${index}`] = [{ member: `m${index}`, event: 'flip' }, { member: `m${(index + 1) % 12}`, event: 'flip' }]
			}
			const ring = { kind: 'composition', id: 'ring', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members, events }
			const fee = { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row({ items: [item('999')], coupon: '0' }, { shipping: '80' })] }
			const { engine, ids } = await workspace([
				{ op: 'create', kind: 'lifecycle', alias: 'tmp:ring', data: keyViewOf({ subject: { title: '環', summary: '很大' }, model: ring }) },
				scenario('tmp:walks', { eventPath: { lifecycleId: 'tmp:payment', events: ['submit'] }, examples: fee }),
				scenario('tmp:blocked', { eventPath: { lifecycleId: 'tmp:payment', events: ['paymentAccepted'] }, examples: fee }),
				scenario('tmp:unknown', { eventPath: { lifecycleId: 'tmp:ring', events: ['e0'] }, examples: fee }),
			])
			const codes = (await validate(engine)).map(item => item.code)
			expect(codes).toEqual(expect.arrayContaining(['event_path.blocked', 'event_path.replay_incomplete']))
			const cells = rowOf(await coverageOf(engine), ids['tmp:shipping']!).scenarios
			const mark = (alias: string) => cells.find(cell => cell.scenarioId === ids[alias])!.examplesMark
			expect(mark('tmp:walks')).toBeDefined()
			expect(mark('tmp:blocked')).toBeUndefined()
			expect(mark('tmp:unknown')).toBeUndefined()
		
		}
		finally {
			setCheckLimits(undefined)
		}
	})

	it('does not count a linked anchor when the shared budget ran out before every row was checked (D276)', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			scenario('tmp:a', { examples: { inputs: STATE, expects: [], rows: [row({ items: [item('300')], coupon: '0', payment: 'awaitingPayment' })] } }),
			scenario('tmp:b', { examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row({ items: [item('999')], coupon: '0' }, { shipping: '80' }), row({ items: [item('999')], coupon: '0' }, { shipping: '80' })] } }),
		])
		const index = await indexOf(engine)
		expect(rowOf(await computeCoverage(index, { examplesBudget: 1000 }), ids['tmp:invariant']!).lifecycle[0]!.status).toBe('examples_consistent')
		// a 用掉 1、b 的第一列用掉 1，第二列沒有檢查：「沒有已知矛盾」沒有查完。
		const short = rowOf(await computeCoverage(index, { examplesBudget: 2 }), ids['tmp:invariant']!)
		expect(short.lifecycle[0]!.status).toBe('check_incomplete')
		expect(short.evidence.filter(entry => entry.kind === 'invariant_anchor')).toEqual([])
	})

	it('runs every Scenario file the validation runs, duplicates too, so the budget runs out at the same place', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			scenario('tmp:a', { examples: { inputs: STATE, expects: [], rows: [row({ items: [item('300')], coupon: '0', payment: 'awaitingPayment' })] } }),
			scenario('tmp:c', { examples: { inputs: STATE, expects: [], rows: [row({ items: [item('300')], coupon: '0', payment: 'awaitingPayment' })] } }),
		])
		const index = await indexOf(engine)
		const a = index.resources.find(resource => resource.id === ids['tmp:a'])!
		// 同一個 ID 的第二份檔案（繞過服務才會有），排在 a 和 c 之間。
		const resources = [...index.resources, { ...a, file: `${a.file}.copy` }]
		const duplicated = new DerivedIndex({ nodes: [...index.nodes.values()].flat(), references: index.references, resources, diagnostics: [], config: index.config })
		expect(rowOf(await computeCoverage(duplicated, { examplesBudget: 2 }), ids['tmp:invariant']!).lifecycle[0]!.status).toBe('check_incomplete')
		expect(rowOf(await computeCoverage(index, { examplesBudget: 2 }), ids['tmp:invariant']!).lifecycle[0]!.status).toBe('examples_consistent')
	})

	describe('a composition: the position is the anchored member (derived from D327, D354)', () => {
		const FLOW: LegacyLifecycleInput = {
			subject: { title: '訂單流程', summary: '付款和出貨。' },
			model: { kind: 'composition', id: 'orderFlow', members: { pay: 'payMachine', ship: 'shipMachine' }, events: { pay: [{ member: 'pay', event: 'pay' }], ship: [{ member: 'ship', event: 'ship' }] }, defs: {
				payMachine: { kind: 'fsm', id: 'payMachine', initial: 'unpaid', states: { unpaid: { on: { pay: 'paid' } }, paid: {} } },
				shipMachine: { kind: 'fsm', id: 'shipMachine', initial: 'pending', states: { pending: { on: { ship: 'shipped' } }, shipped: {} } } } },
		}
		const flow: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:flow', data: keyViewOf(FLOW) }
		const paidRule = couponRule([{ lifecycleId: 'tmp:flow', state: 'paid', member: ['pay'], kind: 'invariant', predicate: 'couponWithinSubtotal' }])

		it('counts rows whose eventPath passes the member state, and rows with a state column of that member', async () => {
			const { engine, ids } = await workspace([flow, paidRule,
				scenario('tmp:path', { eventPath: { lifecycleId: 'tmp:flow', events: ['pay', 'ship'] }, examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('100')], coupon: '50' })] } }),
				scenario('tmp:col', { examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:flow', member: ['pay'] }], expects: [], rows: [row({ items: [item('100')], coupon: '50', pay: 'paid' }), row({ items: [item('1')], coupon: '50', pay: 'unpaid' })] } }),
			])
			expect(brief(await validate(engine))).toEqual([])
			const evidence = rowOf(await coverageOf(engine), ids['tmp:invariant']!).evidence.find(entry => entry.kind === 'invariant_anchor')!
			expect(evidence.claim).toMatch(/holds on 2 example row\(s\) \(2 at the anchored state pay=paid/u)
		})

		it('takes a demonstrating row whose state column is another member\'s as having no position on the anchored member', async () => {
			const { engine, ids } = await workspace([flow, paidRule,
				scenario('tmp:col', { demonstrates: ['tmp:invariant'], examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:flow', member: ['ship'] }], expects: [], rows: [row({ items: [item('100')], coupon: '500', ship: 'shipped' })] } }),
			])
			expect(brief(await validate(engine))).toEqual([['advisory', 'knownContradiction', 'example.invariant_violated', '/examples/rows/0']])
			expect(rowOf(await coverageOf(engine), ids['tmp:invariant']!).lifecycle[0]!.status).toBe('predicate_violated')
		})
	})

	it('takes a row with only a state column as having no position for an event anchor, so a demonstrating row comes in by demonstrates (D385)', async () => {
		const { engine, ids } = await workspace([
			couponRule([{ lifecycleId: 'tmp:payment', event: 'paymentAccepted', kind: 'invariant', predicate: 'couponWithinSubtotal' }]),
			// 只有 payment 的狀態欄、demonstrates 這條 Rule：狀態欄說明不了事件史，依 demonstrates 進範圍；Predicate 不成立是已知矛盾。
			scenario('tmp:col', { demonstrates: ['tmp:invariant'], examples: { inputs: STATE, expects: [], rows: [row({ items: [item('100')], coupon: '500', payment: 'paid' })] } }),
		])
		expect(brief(await validate(engine))).toEqual([['advisory', 'knownContradiction', 'example.invariant_violated', '/examples/rows/0']])
		expect(rowOf(await coverageOf(engine), ids['tmp:invariant']!).lifecycle[0]!.status).toBe('predicate_violated')
	})

	it('counts the initial state an eventPath starts from', async () => {
		const { engine, ids } = await workspace([
			couponRule([{ lifecycleId: 'tmp:payment', state: 'draft', kind: 'invariant', predicate: 'couponWithinSubtotal' }]),
			scenario('tmp:path', { eventPath: { lifecycleId: 'tmp:payment', events: ['submit'] }, examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('500')], coupon: '100' })] } }),
		])
		expect(rowOf(await coverageOf(engine), ids['tmp:invariant']!).lifecycle[0]!.status).toBe('examples_consistent')
	})

	it('is check incomplete while a row in scope was not checked (D276)', () => {
		const anchor = { lifecycleId: 'L', state: 'S', kind: 'invariant' as const, predicate: 'P' }
		const model = { compiledStateKey: () => 'S', displayState: () => 'S', eventKey: () => 'E' } as unknown as LifecycleView['model']
		const view: LifecycleView = { deleted: false, model, facts: { status: 'complete', derived: 'complete', events: new Set(), states: new Set(['S']), failing: [] }, necessaryFailures: [] }
		const examples: InvariantExamples = { predicate: 'P', position: 1, demonstrates: 0, violated: [], unfinished: [], excluded: 0, incomplete: 1, outOfRange: 0, contradictions: [] }
		expect(anchorCell(anchor, view, examples).cell.status).toBe('check_incomplete')
		expect(anchorCell(anchor, view, { ...examples, incomplete: 0, unchecked: true }).cell.status).toBe('check_incomplete')
		expect(anchorCell(anchor, view, { ...examples, incomplete: 0 }).cell.status).toBe('examples_consistent')
	})

	it('gives no examples check mark to a Scenario whose rows break an invariant, or that reads a deleted Lifecycle', async () => {
		const fee = (coupon: string) => ({ inputs: STATE, expects: ['shipping'], rows: [row({ items: [item('999')], coupon, payment: 'awaitingPayment' }, { shipping: '80' })] })
		const { engine, ids } = await workspace([couponRule(), scenario('tmp:ok', { examples: fee('0') }), scenario('tmp:breaks', { examples: fee('1000') })])
		const mark = async (alias: string) => rowOf(await coverageOf(engine), ids['tmp:shipping']!).scenarios.find(cell => cell.scenarioId === ids[alias])!.examplesMark
		expect(await mark('tmp:ok')).toBeDefined()
		expect(await mark('tmp:breaks')).toBeUndefined()
		await write(engine, [{ op: 'delete', id: ids['tmp:payment']! }], { [ids['tmp:payment']!]: await revisionOf(engine, 'lifecycle', ids['tmp:payment']!) })
		clearCoverageCaches()
		expect(await mark('tmp:ok')).toBeUndefined()
	})

	it('resolves a Predicate name that another Rule of the same batch creates', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:other', data: { parent: 'tmp:order', statement: '別的', expression: { predicates: { couponPositive: { predicate: { op: 'gt', args: [{ noun: 'coupon' }, { literal: { type: 'money', currency: 'TWD', value: '0' } }] } } } } } },
			couponRule([{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'couponPositive' }]),
		])
		const anchors = (await stored(engine, 'rule', ids['tmp:invariant']!)).anchors as JsonObject[]
		expect(anchors[0]!.predicate).toBe(await predicateIdOf(engine, ids['tmp:other']!, 'couponPositive'))
	})

	it('prefers the anchor\'s own Rule when the name is used twice (only files changed outside specdesk can have that; validate reports it)', () => {
		// 名稱空間在寫入時不讓兩個沒刪除的定義同名，所以直接用一份同名的 Workspace 檢查解析的順序（和決策表的欄、公式的引用相同）。
		const predicate = (id: string) => ({ [id]: { key: 'same', predicate: { op: 'gt', args: [{ noun: '019a0000-0000-7000-8000-0000000000c1' }, { literal: { type: 'money', currency: 'TWD', value: '0' } }] } } })
		const mine = '019a0000-0000-7000-8000-0000000000a1'
		const theirs = '019a0000-0000-7000-8000-0000000000b1'
		const world = new ExpressionWorld([
			{ kind: 'rule', id: '019a0000-0000-7000-8000-0000000000a0', deleted: false, data: { statement: 'a', expression: { predicates: predicate(mine) } } as unknown as JsonObject },
			{ kind: 'rule', id: '019a0000-0000-7000-8000-0000000000b0', deleted: false, data: { statement: 'b', expression: { predicates: predicate(theirs) } } as unknown as JsonObject },
		])
		expect(resolveAnchorPredicateName('same', '019a0000-0000-7000-8000-0000000000a0', world, '/p')).toEqual({ id: mine })
		expect(resolveAnchorPredicateName('same', '019a0000-0000-7000-8000-0000000000b0', world, '/p')).toEqual({ id: theirs })
		// 第三條 Rule 沒有自己的：同名的超過一個，拒絕。
		expect(resolveAnchorPredicateName('same', '019a0000-0000-7000-8000-0000000000d0', world, '/p')).toMatchObject({ issue: { code: 'semantic.anchor_predicate_ambiguous' } })
		// 讀取的 key 檢視：自己的寫名稱，別人的（寫回會解析到自己的）寫 ID。
		expect(anchorPredicateKeyView([{ predicate: mine }, { predicate: theirs }], '019a0000-0000-7000-8000-0000000000a0', world)).toEqual([{ predicate: 'same' }, { predicate: theirs }])
	})

	it('puts the switch points of gte at d = −s and 0, of eq at −s, 0 and +s, with s from the scale', async () => {
		const RATE: readonly SemanticOperation[] = [
			{ op: 'create', kind: 'noun', alias: 'tmp:rate', data: { key: 'rate', title: '比例', definition: '比例。', type: { type: 'decimal', scale: 2 } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:half', data: { parent: 'tmp:order', statement: '一半。', expression: { predicates: { isHalf: { predicate: { op: 'eq', args: [{ noun: 'rate' }, { literal: { type: 'decimal', value: '0.5' } }] } } } } } },
		]
		const rates = (values: readonly string[]) => scenario('tmp:rates', { demonstrates: ['tmp:half'], examples: { inputs: ['rate'], expects: ['isHalf'], rows: values.map(value => row({ rate: value }, { isHalf: value === '0.5' })) } })
		const thresholds = async (values: readonly string[]) => {
			const { engine, ids } = await workspace([...RATE, rates(values)])
			return rowOf(await coverageOf(engine), ids['tmp:half']!).boundaries!.thresholds
		}
		expect(await thresholds(['0.49', '0.5'])).toEqual({ covered: 0, total: 1 })
		expect(await thresholds(['0.49', '0.5', '0.51'])).toEqual({ covered: 1, total: 1 })
		// gte：只有差 0 的列（折扣後剛好 1000）不夠，還要差 −1。
		const only = await workspace([scenario('tmp:fee', { examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row({ items: [item('1000')], coupon: '0' }, { shipping: '0' })] } })])
		expect(rowOf(await coverageOf(only.engine), only.ids['tmp:shipping']!).boundaries!.thresholds).toEqual({ covered: 0, total: 1 })
	})
})

describe('owner decisions D383 and D384', () => {
	/** Predicate 在自己的 Rule（tmp:pred），錨點在 tmp:inv；一列在 awaitingPayment（範圍內），一列在 draft（範圍外）。 */
	const predRule: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:pred', data: { parent: 'tmp:order', statement: '折價券不超過小計。', expression: { predicates: { couponWithinSubtotal: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } } } } } }
	const ANCHOR = { lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'couponWithinSubtotal' }
	const invRule = (anchors: readonly JsonObject[] = [ANCHOR]): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:order', statement: '等待付款時，折價券不超過小計。', ...(anchors.length > 0 ? { anchors: anchors as JsonObject[] } : {}) } })
	const rows = scenario('tmp:state', { examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:payment' }], expects: [], rows: [row({ items: [item('300')], coupon: '300', payment: 'awaitingPayment' }), row({ items: [item('300')], coupon: '300', payment: 'draft' })] } })

	/** 改一條 Rule 之後的 Impact：每個受影響的節點寫成 `[種類, 名稱或列的位置, relation]`。 */
	async function impactOf(engine: FileNativePersistence, ids: Ids, rule: string, change: (data: JsonObject) => JsonObject) {
		const before = await indexOf(engine)
		const data = await stored(engine, 'rule', rule)
		await write(engine, [{ op: 'update', id: rule, data: change(structuredClone(data)) }], { [rule]: await revisionOf(engine, 'rule', rule) })
		const examples = (await stored(engine, 'scenario', ids['tmp:state']!)).examples as { rows: { id: string }[] }
		const name = (node: Readonly<{ id: string; holder?: string }>) => node.id === ids['tmp:inv'] ? 'inv' : node.holder === ids['tmp:state'] ? `row ${examples.rows.findIndex(entry => entry.id === node.id)}` : node.id
		return computeImpact(await indexOf(engine), [rule], PRODUCT_IMPACT_POLICY, new Set(), before)
			.filter(node => node.id === ids['tmp:inv'] || node.holder === ids['tmp:state'])
			.map(node => [node.kind, name(node), node.via.map(via => via.relation).sort().join(',')])
	}

	it('affects the Rule holding the anchor and the rows in its scope when the Predicate changes (D383)', async () => {
		const { engine, ids } = await workspace([predRule, invRule(), rows])
		expect(await impactOf(engine, ids, ids['tmp:pred']!, (data) => {
			const predicate = Object.values((data.expression as { predicates: Record<string, { predicate: { op: string } }> }).predicates)[0]!
			predicate.predicate.op = 'lt'
			return data
		// 持有錨點的 Rule 直接引用 Predicate（結構性引用 `anchors.predicate`，D147）；沿依賴遞移的情形見下一個測試。
		})).toEqual([['rule', 'inv', 'anchors.predicate'], ['exampleRow', 'row 0', 'examples.dependency']])
	})

	it('affects them too when a formula the Predicate reads changes (D383, D330)', async () => {
		const { engine, ids } = await workspace([predRule, invRule(), rows])
		expect(await impactOf(engine, ids, ids['tmp:subtotal']!, (data) => {
			const formula = Object.values((data.expression as { formulas: Record<string, { key: string; expression: unknown }> }).formulas).find(item => item.key === 'subtotal')!
			formula.expression = { op: 'sub', args: [formula.expression, { literal: { type: 'money', currency: 'TWD', value: '1' } }] }
			return data
		})).toEqual([['rule', 'inv', 'anchors.dependency'], ['exampleRow', 'row 0', 'examples.dependency']])
	})

	it('affects the rows in scope after an anchor is added, and before it is removed (D383)', async () => {
		const added = await workspace([predRule, invRule([]), rows])
		expect(await impactOf(added.engine, added.ids, added.ids['tmp:inv']!, data => ({ ...data, anchors: [{ ...ANCHOR, lifecycleId: added.ids['tmp:payment']! }] }))).toEqual([['exampleRow', 'row 0', 'examples.dependency']])
		const removed = await workspace([predRule, invRule(), rows])
		expect(await impactOf(removed.engine, removed.ids, removed.ids['tmp:inv']!, (data) => {
			delete data.anchors
			return data
		})).toEqual([['exampleRow', 'row 0', 'examples.dependency']])
	})

	it('does not count an anchor whose Predicate is deleted, and counts it again once the Predicate is restored (D384)', async () => {
		const { engine, ids } = await workspace([predRule, invRule(), rows])
		expect(rowOf(await coverageOf(engine), ids['tmp:inv']!).lifecycle[0]!.status).toBe('examples_consistent')
		await softDelete(engine, 'rule', ids['tmp:pred']!)
		expect(brief(await validate(engine))).toEqual([['warning', '', 'anchor.predicate_deleted', '/anchors/0/predicate']])
		clearCoverageCaches()
		const deleted = rowOf(await coverageOf(engine), ids['tmp:inv']!)
		expect(deleted.lifecycle[0]!.status).toBe('predicate_deleted')
		expect(deleted.evidence).toEqual([])
		await restore(engine, 'rule', ids['tmp:pred']!)
		clearCoverageCaches()
		expect(rowOf(await coverageOf(engine), ids['tmp:inv']!).lifecycle[0]!.status).toBe('examples_consistent')
	})

	it('does not check the rows against a deleted Predicate, like an anchor on a deleted Lifecycle (D384)', async () => {
		const { engine, ids } = await workspace([predRule, invRule(), scenario('tmp:state', { examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:payment' }], expects: [], rows: [row({ items: [item('100')], coupon: '300', payment: 'awaitingPayment' })] } })])
		expect(brief(await validate(engine)).map(item => item[2])).toEqual(['example.invariant_violated'])
		await softDelete(engine, 'rule', ids['tmp:pred']!)
		expect(brief(await validate(engine)).map(item => item[2])).toEqual(['anchor.predicate_deleted'])
	})

	// W-03g1 第二輪 review。
	it('lists the rows in the scope of the anchors of a Feature\'s Rules when the Feature is given before changing it, like the Rule itself (D383)', async () => {
		const { engine, ids } = await workspace([predRule, { op: 'create', kind: 'feature', alias: 'tmp:f2', data: { title: '另一個', summary: '只有錨點' } }, { ...invRule(), data: { ...(invRule() as { data: JsonObject }).data, parent: 'tmp:f2' } } as SemanticOperation, rows])
		const head = await indexOf(engine)
		const rowsOf = (sources: readonly string[]) => computeImpact(head, sources, PRODUCT_IMPACT_POLICY).filter(node => node.holder === ids['tmp:state']).length
		expect(rowsOf([ids['tmp:inv']!])).toBe(1)
		expect(rowsOf([ids['tmp:f2']!])).toBe(1)
	})

	for (const change of ['demonstrates', 'eventPath'] as const) {
		it(`affects every row of a Scenario whose ${change} changes, since every row is checked with it (derived from D330, D357)`, async () => {
			const { engine, ids } = await workspace([predRule, invRule(), scenario('tmp:demo', { demonstrates: ['tmp:shipping'], examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('100')], coupon: '300' }), row({ items: [item('500')], coupon: '0' })] } })])
			const before = await indexOf(engine)
			const data = await stored(engine, 'scenario', ids['tmp:demo']!)
			const changed = change === 'demonstrates' ? { ...data, demonstrates: [ids['tmp:inv']!] } : { ...data, eventPath: { lifecycleId: ids['tmp:payment']!, events: ['submit'] } }
			await write(engine, [{ op: 'update', id: ids['tmp:demo']!, data: changed }], { [ids['tmp:demo']!]: await revisionOf(engine, 'scenario', ids['tmp:demo']!) })
			// 第一列這時落在錨點的範圍、Predicate 不成立：列的檢查結果變了。
			expect(brief(await validate(engine)).map(item => item[2])).toEqual(['example.invariant_violated'])
			const affected = computeImpact(await indexOf(engine), [ids['tmp:demo']!], PRODUCT_IMPACT_POLICY, new Set(), before).filter(node => node.holder === ids['tmp:demo'])
			expect(affected.map(node => node.via.map(via => via.relation).join(','))).toEqual(['examples.dependency', 'examples.dependency'])
		})
	}
})

describe('causes of a row whose Scenario changed, with a base (review of D404)', () => {
	const predRule: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:pred', data: { parent: 'tmp:order', statement: '折價券不超過小計。', expression: { predicates: { couponWithinSubtotal: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } } } } } }
	const invRule: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:order', statement: '等待付款時，折價券不超過小計。', anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'couponWithinSubtotal' }] } }

	it('lists only the Scenario for its rows when its shared part changed, and never an unrelated source for a scope that changed too', async () => {
		const { engine, ids } = await workspace([predRule, invRule, scenario('tmp:state', { examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:payment' }], expects: [], rows: [row({ items: [item('500')], coupon: '300', payment: 'awaitingPayment' })] } })])
		const state = ids['tmp:state']!
		const before = await indexOf(engine)
		// Scenario 共用的部分改了（`demonstrates`），同時錨點拿掉了（這一列在錨點的範圍從有變成沒有）。
		const data = await stored(engine, 'scenario', state)
		await write(engine, [{ op: 'update', id: state, data: { ...data, demonstrates: [ids['tmp:inv']!] } }], { [state]: await revisionOf(engine, 'scenario', state) })
		const inv = await stored(engine, 'rule', ids['tmp:inv']!)
		const withoutAnchors = Object.fromEntries(Object.entries(inv).filter(([key]) => key !== 'anchors'))
		await write(engine, [{ op: 'update', id: ids['tmp:inv']!, data: withoutAnchors }], { [ids['tmp:inv']!]: await revisionOf(engine, 'rule', ids['tmp:inv']!) })
		const head = await indexOf(engine)
		const causes = (sources: readonly string[]) => computeImpact(head, sources, PRODUCT_IMPACT_POLICY, new Set(), before).filter(node => node.holder === state).map(node => node.via.map(via => via.changed))
		// 給的來源不包含拿掉錨點的那條 Rule（例如只看一部分檔案時）：不會把範圍的改變記到不相干的來源（這裡是沒有改的 tmp:shipping）上。
		expect(causes([state, ids['tmp:shipping']!])).toEqual([[state]])
		// 有 base 時照舊一列只列一個原因：共用的部分改了就列 Scenario。
		expect(causes([state, ids['tmp:inv']!])).toEqual([[state]])
		expect(causes([state])).toEqual([[state]])
	})
})

describe('W-03g1 review round 2', () => {
	it('reports an out-of-range formula once per row, whichever ways find it', async () => {
		const capped: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:cap', data: { parent: 'tmp:order', statement: '上限 1000。', expression: { formulas: { capped: { type: { type: 'money', currency: 'TWD', scale: 0, max: '1000' }, expression: { formula: 'subtotal' } } } } } }
		const anchored: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:p', data: { parent: 'tmp:order', statement: 'P', expression: { predicates: { pAwaiting: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'capped' }] } } } }, anchors: [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant', predicate: 'pAwaiting' }] } }
		// 同一列：預期欄 capped 和錨點的 Predicate 都算到 capped 超出範圍。
		const { engine } = await workspace([capped, anchored, scenario('tmp:b', { examples: { inputs: ['items', 'coupon', { lifecycleId: 'tmp:payment' }], expects: ['capped'], rows: [row({ items: [item('2000')], coupon: '0', payment: 'awaitingPayment' }, { capped: '2000' })] } })])
		// 抽樣在 Rule 上另外報的那一筆（W-03g2）不算在列的次數裡。
		expect((await validate(engine)).filter(item => item.code === 'formula.result_out_of_range' && item.example)).toHaveLength(1)
	})

	it('labels a demonstrating Scenario examples-level only for a Rule whose definitions its rows compute (D265, D306, D312)', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'rule', alias: 'tmp:text', data: { parent: 'tmp:order', statement: '只有文字。' } },
			scenario('tmp:fee', { demonstrates: ['tmp:shipping', 'tmp:text'], examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row({ items: [item('999')], coupon: '0' }, { shipping: '80' })] } }),
		])
		const report = await coverageOf(engine)
		const level = (rule: string) => rowOf(report, ids[rule]!).evidence.find(entry => entry.kind === 'scenario')!.level
		expect(level('tmp:shipping')).toBe('examples')
		expect(level('tmp:text')).toBe('structure')
		// 標示照樣在兩條 Rule 的 Scenario 格（11 §6 的第四種來源）。
		expect(rowOf(report, ids['tmp:text']!).scenarios[0]!.examplesMark).toBeDefined()
	})
})

describe('W-03g1 review round 3', () => {
	it('does not count a Predicate the row could not compute as computed for the evidence level (D265)', async () => {
		const { engine, ids } = await workspace([
			couponRule(),
			// 列落在 awaitingPayment，但沒給 coupon：錨點的 Predicate 求不出（只是資訊），列只算了小計。
			scenario('tmp:s', { demonstrates: ['tmp:invariant'], examples: { inputs: ['items', { lifecycleId: 'tmp:payment' }], expects: ['subtotal'], rows: [row({ items: [item('100')], payment: 'awaitingPayment' }, { subtotal: '100' })] } }),
		])
		expect(brief(await validate(engine)).map(item => item[2])).toEqual(['example.invariant_out_of_scope'])
		const report = await coverageOf(engine)
		expect(rowOf(report, ids['tmp:invariant']!).scenarios[0]!.examplesMark).toBeDefined()
		expect(rowOf(report, ids['tmp:invariant']!).evidence.find(entry => entry.kind === 'scenario')!.level).toBe('structure')
	})

	it('labels a Scenario examples-level for a Rule that only has a decision table its rows match', async () => {
		const { engine, ids } = await workspace([DECISION, scenario('tmp:pay', { demonstrates: ['tmp:decision'], examples: { inputs: ['paymentMethod', 'paymentAmount'], expects: ['paymentDecision.allowed'], rows: [row({ paymentMethod: 'cashOnDelivery', paymentAmount: '100' }, { 'paymentDecision.allowed': true })] } })])
		expect(rowOf(await coverageOf(engine), ids['tmp:decision']!).evidence.find(entry => entry.kind === 'scenario')!.level).toBe('examples')
	})

	it('does not affect the rows when only the order of the columns changes (D254, D330)', async () => {
		const { engine, ids } = await workspace([scenario('tmp:s', { examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [row({ items: [item('100')], coupon: '0' }, { shipping: '80' }), row({ items: [item('2000')], coupon: '0' }, { shipping: '0' })] } })])
		const before = await indexOf(engine)
		const data = await stored(engine, 'scenario', ids['tmp:s']!)
		const examples = data.examples as { inputs: JsonObject[] }
		await write(engine, [{ op: 'update', id: ids['tmp:s']!, data: { ...data, examples: { ...examples, inputs: [...examples.inputs].reverse() } as JsonObject } }], { [ids['tmp:s']!]: await revisionOf(engine, 'scenario', ids['tmp:s']!) })
		expect(((await stored(engine, 'scenario', ids['tmp:s']!)).examples as { inputs: JsonObject[] }).inputs).toEqual([...examples.inputs].reverse())
		expect(computeImpact(await indexOf(engine), [ids['tmp:s']!], PRODUCT_IMPACT_POLICY, new Set(), before).filter(node => node.holder === ids['tmp:s'])).toEqual([])
	})

	it('mentions all only for a repeated invariant anchor (D386)', () => {
		const lifecycleId = '019a0000-0000-7000-8000-000000000001'
		const event = '019a0000-0000-7000-8000-000000000002'
		const [found] = validateAnchorsField({ anchors: [{ lifecycleId, event, kind: 'permission' }, { lifecycleId, event, kind: 'permission' }] })
		expect(found!.code).toBe('semantic.duplicate_anchor')
		expect(found!.message).not.toMatch(/Predicate|with all/u)
	})
})
