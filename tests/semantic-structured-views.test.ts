import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import type { DecisionTableAnalysisView } from '../src/platform/semantic/decision-table-check'
import { DECISION_TABLE_REGION_BOX_LIMIT, DECISION_TABLE_REGION_GROUP_LIMIT, decisionTableCheckView } from '../src/platform/semantic/decision-table-check-view'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { indexSemanticSource, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById, type SemanticNodeView } from '../src/platform/semantic/reads'
import { coverageFindingView, RULE_EXAMPLE_ROW_LIMIT, ruleExampleValues, specMutationView } from '../src/platform/semantic/rule-examples-view'
import { ruleSpecMutation } from '../src/platform/semantic/spec-mutation'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（W-03i2，docs/plan/phase-1.md 的 W-03i2 列和 P1-26；11 §6、§8）。這個檔案測 Workbench 的結構化內文畫面讀的資料（平台層）：
// (1) 決策表的檢查結果和區域：和 validate 同一份判斷，區域換成 key 檢視的寫法（欄的 key、enum 的傳輸值、狀態的 key），排得進表格的欄底下；
//     只在要求時才帶；`fallback`、`incomplete` 時只有算完的部分；每個區域列出來的方塊有上限、帶實際的個數。
// (2) 公式和 Predicate 在例子上的值（D306）：算到這條 Rule 的 Scenario 的每一列，包括被別的公式讀的中間公式；沒有給齊輸入的定義沒有值；
//     列數有上限、帶實際的列數。
// (3) 建議的例子列（D347 第 3 點）：輸入帶名詞的 key 和標題，畫面排得出來。
// HTTP 的接線在 platform-projects-semantic-views.test.ts，畫面在 workbench-spec-browser.test.ts。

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

const item = (unitPrice: string, quantity = '1') => ({ unitPrice, quantity })
const row = (title: string, values: JsonObject, expect: JsonObject = {}): JsonObject => ({ title, source: 'requirement', values, expect })
const DOOR = { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }

/** 貨到付款 20000 元以下接受、超過 30000 元不接受：20001 到 30000 沒有任何一列回答（缺口）。 */
const PAYMENT: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:payment', data: { parent: 'tmp:order', statement: '貨到付款 20000 元以下接受。',
	decisionTable: { key: 'paymentDecision', inputs: ['paymentMethod', 'paymentAmount'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'first',
		rules: [
			{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true } },
			{ key: 'codSmall', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { lte: '20000' } }, then: { allowed: true } },
			{ key: 'codLarge', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { gt: '30000' } }, then: { allowed: false } },
		] } } }

/** `unique` 的表：門開著又用信用卡時前兩列都命中、輸出不同（矛盾）。欄是名詞和 Lifecycle 的狀態，輸出是 enum。 */
const LANE: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:lane', data: { parent: 'tmp:order', statement: '門開著時信用卡走快速通道。',
	decisionTable: { key: 'lane', inputs: ['paymentMethod', { lifecycleId: 'tmp:door' }], outputs: [{ key: 'lane', type: { type: 'enum', values: ['fast', 'normal'] } }], hitPolicy: 'unique',
		rules: [
			{ key: 'cardOpen', when: { paymentMethod: 'card', door: 'opened' }, then: { lane: 'fast' } },
			{ key: 'anyOpen', when: { door: 'opened' }, then: { lane: 'normal' } },
			{ key: 'closed', when: { door: 'closed' }, then: { lane: 'normal' } },
		] } } }

/** 運費的例子：兩列都給了明細和折價券，預期欄只寫運費（折扣後金額、小計、免運是中間的定義）。 */
const FEES: SemanticOperation = { op: 'create', kind: 'scenario', alias: 'tmp:fees', data: { title: '運費的例子', when: ['顧客結帳'], then: ['看到運費'], demonstrates: ['tmp:shipping'], examples: { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [
	row('剛好免運', { items: [item('500', '2')], coupon: '0' }, { shipping: '0' }),
	row('要運費', { items: [item('500')], coupon: '100' }, { shipping: '80' }),
] } } }

const BASE: readonly SemanticOperation[] = [
	...ORDER_NOUNS,
	{ op: 'create', kind: 'noun', alias: 'tmp:paymentAmount', data: { key: 'paymentAmount', title: '付款金額', definition: '顧客付款的金額。', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
	...ORDER_RULES,
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
]

type Ids = Readonly<Record<string, string>>
// 讀取結果的 JSON 只在測試裡讀。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

async function workspace(extra: readonly SemanticOperation[]): Promise<Readonly<{ index: DerivedIndex; ids: Ids }>> {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [...BASE, ...extra])
	return { index: await indexOf(engine), ids: Object.fromEntries(Object.entries(aliases).map(([alias, id]) => [alias.slice(4), id])) }
}

async function ruleView(index: DerivedIndex, id: string, options: Parameters<typeof readSemanticNodeById>[2] = { decisionTableCheck: true }): Promise<SemanticNodeView> {
	return (await readSemanticNodeById(indexSemanticSource(index), id, options)).view!
}

/** 存放的定義的 ID（key 檢視的 `data.expression` 以 key 為索引）。 */
function definitionIds(view: SemanticNodeView): Readonly<Record<string, string>> {
	const expression = view.node.data.expression as Json
	return Object.fromEntries([...Object.entries(expression.formulas ?? {}), ...Object.entries(expression.predicates ?? {})].map(([key, value]) => [key, (value as Json).id as string]))
}

describe('the decision table check for the Workbench (W-03i2; P1-26, 11 §8)', () => {
	it('gives the findings of the checker and the regions in the wording of the key view, under the columns of the table', async () => {
		const { index, ids } = await workspace([PAYMENT])
		const view = await ruleView(index, ids.payment!)
		const table = view.node.data.decisionTable as Json
		const check = view.decisionTableCheck as Json
		// 和 validate 同一份判斷：缺口是未完成（D241 的建議性診斷）。
		expect(check.findings.map((finding: Json) => [finding.level, finding.kind, finding.code, finding.path])).toEqual([['advisory', 'unfinished', 'decision_table.gap', '/decisionTable/rules']])
		expect(check.analysis.status).toBe('complete')
		// 區域用欄的 key 和傳輸值寫（不是 ID），和表格的 `when` 同一種寫法；金額是整數格點，所以缺口是 20001 到 30000。
		expect(check.analysis.gap).toEqual({ exists: true, witness: { paymentMethod: 'cashOnDelivery', paymentAmount: '20001' } })
		expect(check.analysis.gaps).toEqual({ boxes: [{ paymentMethod: 'cashOnDelivery', paymentAmount: { gte: '20001', lte: '30000' } }], total: 1 })
		expect(check.analysis.contradiction).toEqual({ exists: false })
		expect(check.analysis.overlaps).toEqual({ groups: [], total: 0 })
		expect(check.analysis.contradictions).toEqual({ groups: [], total: 0 })
		expect(check.analysis.unreachable).toEqual([])
		expect(check.analysis.ineffective).toEqual([])
		// 每一列命中的區域，列的 ID 和表格相同。
		expect(check.analysis.rules.map((rule: Json) => [rule.id, rule.matches, rule.decides])).toEqual([
			[table.rules[0].id, { boxes: [{ paymentMethod: 'card' }], total: 1 }, { boxes: [{ paymentMethod: 'card' }], total: 1 }],
			[table.rules[1].id, { boxes: [{ paymentMethod: 'cashOnDelivery', paymentAmount: { lte: '20000' } }], total: 1 }, { boxes: [{ paymentMethod: 'cashOnDelivery', paymentAmount: { lte: '20000' } }], total: 1 }],
			[table.rules[2].id, { boxes: [{ paymentMethod: 'cashOnDelivery', paymentAmount: { gte: '30001' } }], total: 1 }, { boxes: [{ paymentMethod: 'cashOnDelivery', paymentAmount: { gte: '30001' } }], total: 1 }],
		])
		// 每個輸出值在哪個區域。
		expect(check.analysis.outputs).toEqual([{ output: table.outputs[0].id, total: 2, groups: [
			{ values: [true], region: { boxes: [{ paymentMethod: 'card' }, { paymentMethod: 'cashOnDelivery', paymentAmount: { lte: '20000' } }], total: 2 } },
			{ values: [false], region: { boxes: [{ paymentMethod: 'cashOnDelivery', paymentAmount: { gte: '30001' } }], total: 1 } },
		] }])
		expect(check.analysis.guards).toEqual([])
		// 存放的 ID 不出現在區域裡（欄、enum 值都換成名稱了）。
		const stored = JSON.stringify([check.analysis.gap, check.analysis.gaps, check.analysis.rules.map((rule: Json) => rule.matches)])
		for (const column of table.inputs) expect(stored).not.toContain(column.id)
	})

	it('writes Lifecycle states and enum outputs by name, and lists the rules that contradict each other with where', async () => {
		const { index, ids } = await workspace([LANE])
		const view = await ruleView(index, ids.lane!, { decisionTableCheck: true, decisionTableColumns: true })
		const table = view.node.data.decisionTable as Json
		const check = view.decisionTableCheck as Json
		// 區域裡的欄用的 key 就是 `decisionTableColumns` 的 key。
		expect(view.decisionTableColumns!.map(column => column.key)).toEqual(['paymentMethod', 'door'])
		expect(check.findings.map((finding: Json) => [finding.kind, finding.code])).toEqual([['knownContradiction', 'decision_table.contradiction']])
		expect(check.analysis.contradiction).toEqual({ exists: true, witness: { paymentMethod: 'card', door: 'opened' } })
		expect(check.analysis.contradictions).toEqual({ total: 1, groups: [{ rules: [table.rules[0].id, table.rules[1].id], region: { boxes: [{ paymentMethod: 'card', door: 'opened' }], total: 1 } }] })
		expect(check.analysis.gaps).toEqual({ boxes: [], total: 0 })
		// 輸出是 enum：值寫傳輸值。矛盾的區域兩個值都可能。
		expect(check.analysis.outputs).toEqual([{ output: table.outputs[0].id, total: 2, groups: [
			{ values: ['fast', 'normal'], region: { boxes: [{ paymentMethod: 'card', door: 'opened' }], total: 1 } },
			{ values: ['normal'], region: { boxes: [{ paymentMethod: 'cashOnDelivery', door: 'opened' }, { door: 'closed' }], total: 2 } },
		] }])
	})

	it('comes only when asked for, and only for a Rule with a decision table', async () => {
		const { index, ids } = await workspace([PAYMENT])
		expect(await ruleView(index, ids.payment!, {})).not.toHaveProperty('decisionTableCheck')
		expect(await ruleView(index, ids.payment!, { decisionTableColumns: true })).not.toHaveProperty('decisionTableCheck')
		expect(await ruleView(index, ids.shipping!)).not.toHaveProperty('decisionTableCheck')
		expect(await ruleView(index, ids.coupon!)).not.toHaveProperty('decisionTableCheck')
	})

	it('lists at most a fixed number of boxes and groups, with the real count, and only what the analysis finished', () => {
		const naming = { when: (box: unknown) => ({ seen: box }) as never, value: (_output: string, value: unknown) => `v:${String(value)}` as never }
		const boxes = Array.from({ length: DECISION_TABLE_REGION_BOX_LIMIT + 5 }, (_, at) => ({ c: String(at) }))
		const groups = Array.from({ length: DECISION_TABLE_REGION_GROUP_LIMIT + 3 }, (_, at) => ({ rules: [`r${at}`, 'r'], region: [{ c: String(at) }] }))
		const complete: DecisionTableAnalysisView = {
			status: 'complete', boxes: 1, gap: { exists: true, witness: { c: '1' } }, contradiction: { exists: 'unknown' },
			possible: [], unreachable: ['r1'], gaps: boxes, overlaps: groups, contradictions: [], ineffective: ['r2'],
			rules: [{ id: 'r1', matches: boxes, decides: [] }],
			outputs: { o: Array.from({ length: DECISION_TABLE_REGION_GROUP_LIMIT + 1 }, (_, at) => ({ values: [String(at), true], region: [{ c: String(at) }] })) },
			guards: [{ index: 0, event: 'e', output: 'o', occurs: boxes, absent: [] }],
		}
		const view = decisionTableCheckView([], complete, naming).analysis! as Json
		expect(view.gaps.total).toBe(DECISION_TABLE_REGION_BOX_LIMIT + 5)
		expect(view.gaps.boxes).toHaveLength(DECISION_TABLE_REGION_BOX_LIMIT)
		expect(view.gaps.boxes[0]).toEqual({ seen: { c: '0' } })
		expect(view.gap).toEqual({ exists: true, witness: { seen: { c: '1' } } })
		expect(view.contradiction).toEqual({ exists: 'unknown' })
		expect(view.overlaps.total).toBe(DECISION_TABLE_REGION_GROUP_LIMIT + 3)
		expect(view.overlaps.groups).toHaveLength(DECISION_TABLE_REGION_GROUP_LIMIT)
		expect(view.overlaps.groups[1]).toEqual({ rules: ['r1', 'r'], region: { boxes: [{ seen: { c: '1' } }], total: 1 } })
		expect(view.rules).toEqual([{ id: 'r1', matches: { boxes: view.gaps.boxes, total: DECISION_TABLE_REGION_BOX_LIMIT + 5 }, decides: { boxes: [], total: 0 } }])
		expect(view.outputs[0].total).toBe(DECISION_TABLE_REGION_GROUP_LIMIT + 1)
		expect(view.outputs[0].groups).toHaveLength(DECISION_TABLE_REGION_GROUP_LIMIT)
		expect(view.outputs[0].groups[2]).toEqual({ values: ['v:2', 'v:true'], region: { boxes: [{ seen: { c: '2' } }], total: 1 } })
		expect(view.guards).toEqual([{ index: 0, occurs: { boxes: view.gaps.boxes, total: DECISION_TABLE_REGION_BOX_LIMIT + 5 }, absent: { boxes: [], total: 0 } }])
		expect(view.unreachable).toEqual(['r1'])
		expect(view.ineffective).toEqual(['r2'])
		// `incomplete`（或 `fallback`）：只有算完的部分，沒算的不寫成空的（11 §8）。
		const partial = decisionTableCheckView([], { status: 'incomplete', boxes: 0, gap: { exists: 'unknown' }, contradiction: { exists: 'unknown' }, rules: [{ id: 'r1', matches: [] }] }, naming).analysis!
		expect(partial).toEqual({ status: 'incomplete', gap: { exists: 'unknown' }, contradiction: { exists: 'unknown' }, rules: [{ id: 'r1', matches: { boxes: [], total: 0 } }] })
		// 沒有分析（引用解析不到、編譯不過）：只有診斷。
		const finding = { level: 'error' as const, code: 'decision_table.compile_failed', path: '/decisionTable', message: 'x' }
		expect(decisionTableCheckView([finding], undefined, naming)).toEqual({ findings: [finding] })
	})
})

describe('the values of formulas and predicates on the example rows (W-03i2; D306)', () => {
	it('computes every formula and predicate of the Rule on each row of the Scenarios that reach it, the ones in between too', async () => {
		const { index, ids } = await workspace([FEES])
		const world = indexWorld(index)
		const shipping = definitionIds(await ruleView(index, ids.shipping!))
		const subtotal = definitionIds(await ruleView(index, ids.subtotal!))
		const fees = (await ruleView(index, ids.fees!)).node.data.examples as Json
		// 運費的 Rule：運費是預期欄，免運（Predicate）只被運費讀。
		expect(await ruleExampleValues(index, world, ids.shipping!)).toEqual({ total: 2, scenarios: [{ id: ids.fees, title: '運費的例子', rows: [
			{ row: fees.rows[0].id, title: '剛好免運', values: { [shipping.shipping!]: { value: '0' }, [shipping.freeShipping!]: { value: true } } },
			{ row: fees.rows[1].id, title: '要運費', values: { [shipping.shipping!]: { value: '80' }, [shipping.freeShipping!]: { value: false } } },
		] }] })
		// 小計的 Rule 不是這個 Scenario 示範的，但求運費時算到它（D265 的 `reached`）：小計 500×2、500×1，折扣後金額扣掉折價券。
		expect(await ruleExampleValues(index, world, ids.subtotal!)).toEqual({ total: 2, scenarios: [{ id: ids.fees, title: '運費的例子', rows: [
			{ row: fees.rows[0].id, title: '剛好免運', values: { [subtotal.subtotal!]: { value: '1000' }, [subtotal.discounted!]: { value: '1000' } } },
			{ row: fees.rows[1].id, title: '要運費', values: { [subtotal.subtotal!]: { value: '500' }, [subtotal.discounted!]: { value: '400' } } },
		] }] })
	})

	it('lists no more rows than the limit and still says how many there are', async () => {
		const { index, ids } = await workspace([FEES])
		const limited = await ruleExampleValues(index, indexWorld(index), ids.shipping!, 1)
		expect(limited.total).toBe(2)
		expect(limited.scenarios.map(scenario => scenario.rows.map(item => item.title))).toEqual([['剛好免運']])
		expect(RULE_EXAMPLE_ROW_LIMIT).toBe(100)
	})

	it('has nothing for a Rule without formulas, or one no example row reaches', async () => {
		const { index, ids } = await workspace([PAYMENT, FEES, { op: 'create', kind: 'rule', alias: 'tmp:lonely', data: { parent: 'tmp:order', statement: '折價券不是負的。', expression: { predicates: { couponNotNegative: { predicate: { op: 'gte', args: [{ noun: 'coupon' }, { literal: { type: 'money', currency: 'TWD', value: '0' } }] } } } } } }])
		const world = indexWorld(index)
		expect(await ruleExampleValues(index, world, ids.payment!)).toEqual({ scenarios: [], total: 0 })
		// 例子列有折價券的值，但沒有任何一列的求值算到這條 Rule：不拿別的 Rule 的例子來算。
		expect(await ruleExampleValues(index, world, ids.lonely!)).toEqual({ scenarios: [], total: 0 })
	})

	it('leaves out a definition the rows give no input for, and records why a value cannot be computed', async () => {
		// 例子表只給明細（每一列都要給每一個輸入欄的值，11 §2），所以要讀折價券的「應付」算不了、小計算得了。
		// 小計的上限是 1500：第二列的小計 2000 超出宣告的範圍（D314）。
		const capped: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:capped', data: { parent: 'tmp:order', statement: '小計不超過 1500 元；應付是小計減折價券。', expression: { formulas: {
			cappedSubtotal: { title: '小計', type: { type: 'money', currency: 'TWD', scale: 0, min: '0', max: '1500' }, expression: { op: 'sum', list: 'items', of: { op: 'mul', args: [{ field: 'unitPrice' }, { field: 'quantity' }] } } },
			payable: { title: '應付', type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sub', args: [{ formula: 'cappedSubtotal' }, { noun: 'coupon' }] } },
		} } } }
		const totals: SemanticOperation = { op: 'create', kind: 'scenario', alias: 'tmp:totals', data: { title: '小計的例子', when: ['顧客結帳'], then: ['看到小計'], demonstrates: ['tmp:capped'], examples: { inputs: ['items'], expects: ['cappedSubtotal'], rows: [
			row('一般', { items: [item('500', '2')] }, { cappedSubtotal: '1000' }),
			row('超出上限', { items: [item('500', '4')] }, { cappedSubtotal: '1500' }),
		] } } }
		const { index, ids } = await workspace([capped, totals])
		const definitions = definitionIds(await ruleView(index, ids.capped!))
		const values = await ruleExampleValues(index, indexWorld(index), ids.capped!)
		expect(values.total).toBe(2)
		expect(values.scenarios[0]!.rows.map(item => [item.title, item.values])).toEqual([
			['一般', { [definitions.cappedSubtotal!]: { value: '1000' } }],
			['超出上限', { [definitions.cappedSubtotal!]: { failed: 'RESULT_OUT_OF_RANGE' } }],
		])
		// 失敗的代碼和 `evaluate` 工具回的是同一套（D328）。
	})
})

describe('suggested example rows for the Workbench (W-03i2; D347 point 3)', () => {
	it('names each input by the key and title of its noun, for uncovered boundaries and for surviving mutants', async () => {
		const { index, ids } = await workspace([FEES])
		const world = indexWorld(index)
		const coverage = await computeCoverage(index)
		const finding = coverage.findings.find(found => found.code === 'example.boundary_uncovered' && found.nodeId === ids.shipping)!
		const shown = coverageFindingView(world, finding)
		// 其他欄位原樣帶著；建議的列的輸入從「名詞 ID → 值」換成一項一項帶名稱的。
		expect({ ...shown, suggestions: undefined }).toEqual({ ...finding, suggestions: undefined })
		expect(shown.suggestions).toEqual([{ reason: 'boundary', note: finding.suggestions![0]!.note, inputs: [
			{ noun: ids.items, key: 'items', title: '訂單明細', value: [{ unitPrice: '999', quantity: '1' }] },
			{ noun: ids.coupon, key: 'coupon', title: '折價券金額', value: '0' },
		] }])
		// 規格 mutation：門檻 1000 改成 999 沒有例子抓得到（兩列是 1000 和 400），建議的列落在 999。
		const report = await ruleSpecMutation(index, ids.shipping!)
		const mutation = specMutationView(world, report)
		expect(mutation).toMatchObject({ rule: ids.shipping, status: 'complete', truncated: false, counts: report.counts })
		expect(mutation.findings.map(found => [found.code, found.mutant.before, found.mutant.after, found.suggestions?.map(suggestion => suggestion.inputs.map(input => [input.key, input.value]))])).toEqual([
			['example.weak', '1000 TWD', '999 TWD', [[['items', [{ unitPrice: '999', quantity: '1' }]], ['coupon', '0']]]],
		])
		// 找不到的名詞只有 ID。
		expect(coverageFindingView(world, { ...finding, suggestions: [{ values: { missing: '1' }, reason: 'boundary', note: 'n' }] }).suggestions).toEqual([{ inputs: [{ noun: 'missing', value: '1' }], reason: 'boundary', note: 'n' }])
	})
})
