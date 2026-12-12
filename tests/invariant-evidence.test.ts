import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge } from '../src/platform/derived-index/validate'
import { validateAnchorsField } from '../src/platform/semantic/anchors'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { anchorCell, clearCoverageCaches, computeCoverage, INVARIANT_EXAMPLES_ASSUMPTIONS, LIFECYCLE_ANALYSIS_ASSUMPTIONS, type CoverageReport, type CoverageRow, type InvariantExamples, type LifecycleView } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { analyzeExamples } from '../src/platform/semantic/examples-check'
import { indexExamplesContext } from '../src/platform/semantic/index-contributors'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, refusal, revisionOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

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
		// 重複的錨點不看 `predicate`（D250 的「Lifecycle、目標和種類都相同」照舊）：同一個地方連兩個 Predicate 要合成一個（推得，見回報）。
		expect(validateAnchorsField({ anchors: [{ lifecycleId, state, kind: 'invariant', predicate: lifecycleId }, { lifecycleId, state, kind: 'invariant', predicate: state }] }).map(item => item.code)).toEqual(['semantic.duplicate_anchor'])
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
		expect(evidence.assumptions[0]).toMatch(/unchanged along the whole event sequence/u)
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
		const { engine } = await workspace([couponRule(), DECISION, scenario('tmp:demo', { demonstrates: ['tmp:invariant'], examples: { inputs: ['items', 'coupon'], expects: [], rows: [row({ items: [item('80')], coupon: '0' })] } })])
		const report = await coverageOf(engine)
		const evidence = report.rows.flatMap(entry => entry.evidence)
		// Scenario、invariant 錨點連到 Predicate、通過檢查器的決策表都在。
		expect(new Set(evidence.map(entry => entry.kind === 'invariant_anchor' && 'predicate' in entry ? 'linked' : entry.kind))).toEqual(new Set(['scenario', 'linked', 'decision_table']))
		for (const entry of evidence) {
			expect(Object.keys(entry)).toEqual(expect.arrayContaining(['kind', 'level', 'claim', 'assumptions']))
			expect(entry.level).toBe(entry.kind === 'invariant_anchor' && 'predicate' in entry ? 'examples' : entry.kind === 'decision_table' ? 'proved' : 'structure')
		}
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
