import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleSpecMutation, type SpecMutationFinding, type SpecMutationReport } from '../src/platform/semantic/spec-mutation'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, revisionOf, validate, write } from './support/expressions'

// 驗收依據（W-03g2，docs/plan/phase-1.md 的 W-03g2 列第 4、5 點；11 §6「規格 mutation」〔推得：D345〕、歸屬〔共識：D360〕、設計第三版 §3.6、§3.11）：
// - 把規格微調一處（運算式的數值字面值 ±格點、比較子互換；決策表規則的數值儲存格），至少有一列從一致變成矛盾就算抓到；
// - 抓不到的列成資訊（`example.weak`，「例子太弱」），附能分辨兩者的建議的例子列：輸入填好、預期留空、不儲存（D347 第 3 點）；
// - 改了也不影響任何可能輸入的 mutant 排除，不算存活；
// - 一列的預期隔著一層（公式的值餵給決策表）也算抓到；
// - 按需計算、不放 validate；一條 Rule 最多 200 個 mutant，超過時標沒有跑完；
// - 結果由內容決定，改 `key` 不改變（D337）。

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

const money = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } })
const item = (unitPrice: string, quantity = '1') => ({ unitPrice, quantity })
const row = (values: JsonObject, expect: JsonObject = {}): JsonObject => ({ source: 'requirement', values, expect })
const scenario = (alias: string, demonstrates: string, examples: JsonObject): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: { title: alias.slice(4), when: ['顧客結帳'], then: ['看到結果'], demonstrates: [demonstrates], examples } })

const BASE: readonly SemanticOperation[] = [
	...ORDER_NOUNS,
	{ op: 'create', kind: 'noun', alias: 'tmp:paymentAmount', data: { key: 'paymentAmount', title: '付款金額', definition: '顧客付款的金額。', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
	...ORDER_RULES,
]

/** 付款決策表：貨到付款 20000 元以下接受（`lte 20000`、`gt 20000`）。 */
const DECISION: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:decision', data: { parent: 'tmp:order', statement: '貨到付款 20000 元以下接受。',
	decisionTable: { key: 'paymentDecision', inputs: ['paymentMethod', 'paymentAmount'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'first',
		rules: [
			{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true } },
			{ key: 'codSmall', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { lte: '20000' } }, then: { allowed: true } },
			{ key: 'codLarge', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { gt: '20000' } }, then: { allowed: false } },
		] } } }

/** 贈品決策表讀別的 Rule 的 Predicate（免運）：免運門檻的 mutant 只有透過這張表的輸出才看得出來。 */
const GIFT: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:gift', data: { parent: 'tmp:order', statement: '免運的訂單送贈品。',
	decisionTable: { key: 'giftDecision', inputs: ['freeShipping'], outputs: [{ key: 'gift', type: { type: 'boolean' } }], hitPolicy: 'first',
		rules: [{ key: 'yes', when: { freeShipping: true }, then: { gift: true } }, { key: 'no', when: { freeShipping: false }, then: { gift: false } }] } } }

/** 折價券不是負的：折價券的範圍從 0 起，門檻 0 改成 −1 不影響任何可能的輸入。 */
const NON_NEGATIVE: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:nonNegative', data: { parent: 'tmp:order', statement: '折價券不是負的。', expression: { predicates: { couponNotNegative: { predicate: { op: 'gte', args: [{ noun: 'coupon' }, money('0')] } } } } } }

/** 同一條 Rule 有 Predicate 也有決策表：折價券 100 元以上、付款 500 元以下才回饋。運算式 2 個 mutant（100 ± 1）、決策表 2 個（500 ± 1）。 */
const REWARD: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:reward', data: { parent: 'tmp:order', statement: '折價券 100 元以上、付款 500 元以下才回饋。',
	expression: { predicates: { bigCoupon: { predicate: { op: 'gte', args: [{ noun: 'coupon' }, money('100')] } } } },
	decisionTable: { key: 'rewardDecision', inputs: ['bigCoupon', 'paymentAmount'], outputs: [{ key: 'reward', type: { type: 'boolean' } }], hitPolicy: 'first',
		rules: [{ key: 'yes', when: { bigCoupon: true, paymentAmount: { lte: '500' } }, then: { reward: true } }, { key: 'no', then: { reward: false } }] } } }

type Ids = Readonly<Record<string, string>>

async function workspace(extra: readonly SemanticOperation[]): Promise<Readonly<{ engine: FileNativePersistence; ids: Ids }>> {
	const { engine } = await expressionWorkspace(cleanup)
	return { engine, ids: (await write(engine, [...BASE, ...extra])).aliases }
}

async function mutation(engine: FileNativePersistence, rule: string, options?: Parameters<typeof ruleSpecMutation>[2]): Promise<SpecMutationReport> {
	return ruleSpecMutation(await indexOf(engine), rule, options)
}

/** 建議的列的輸入（名詞 ID → 值）換成例子列的寫法（名詞的 `key` → 值）。 */
function valuesByKey(ids: Ids, values: Readonly<Record<string, unknown>>): JsonObject {
	const keys = new Map(Object.entries(ids).map(([alias, id]) => [id, alias.slice(4)]))
	return Object.fromEntries(Object.entries(values).map(([id, value]) => [keys.get(id) ?? id, value])) as JsonObject
}

const total = (values: JsonObject) => (values.items as { unitPrice: string; quantity: string }[]).reduce((sum, line) => sum + Number(line.unitPrice) * Number(line.quantity), 0) - Number(values.coupon)
const changes = (findings: readonly SpecMutationFinding[]) => findings.map(found => `${found.mutant.before} -> ${found.mutant.after}`)
const FEE = (rows: readonly JsonObject[]) => scenario('tmp:fee', 'tmp:shipping', { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [...rows] })
const PAY = (rows: readonly JsonObject[]) => scenario('tmp:pay', 'tmp:decision', { inputs: ['paymentMethod', 'paymentAmount'], expects: ['paymentDecision.allowed'], rows: [...rows] })

describe('spec mutation (W-03g2 acceptance 4 and 5; 11 §6, D345, D360)', () => {
	it('lists the mutants of formulas and predicates that no row notices, with a row that tells them apart; adding those rows catches them', async () => {
		// 一列 994 元、運費 80：運費 80 的 mutant 抓得到；免運的運費 0 和門檻 1000 的 mutant 都沒有列分辨得出來。
		const weak = await workspace([FEE([row({ items: [item('999')], coupon: '5' }, { shipping: '80' })])])
		const rule = weak.ids['tmp:shipping']!
		const report = await mutation(weak.engine, rule)
		expect(report).toMatchObject({ rule, status: 'complete', truncated: false, counts: { mutants: 6, killed: 2, equivalent: 0, survived: 4, unknown: 0 } })
		expect(changes(report.findings).sort()).toEqual(['0 TWD -> -1 TWD', '0 TWD -> 1 TWD', '1000 TWD -> 1001 TWD', '1000 TWD -> 999 TWD'])
		for (const found of report.findings) {
			expect(found).toMatchObject({ kind: 'information', code: 'example.weak', nodeId: rule, nodeKind: 'rule', mutant: { layer: 'expression' } })
			expect(found.file).toMatch(/^semantic\/rules\//u)
			expect(found.message).toMatch(/^No example row tells the (formula shipping|predicate freeShipping) from the same (formula|predicate) with the value .* changed to .*: the examples are too weak here \(11 §6, D360\)\.$/u)
			// 輸入填好、預期留空（建議裡沒有預期欄）。
			expect(found.suggestions).toHaveLength(1)
			expect(Object.keys(found.suggestions![0]!).sort()).toEqual(['note', 'reason', 'values'])
			expect(found.suggestions![0]!.reason).toBe('mutant')
			expect(Object.keys(found.suggestions![0]!.values).sort()).toEqual([weak.ids['tmp:coupon'], weak.ids['tmp:items']].sort())
		}
		const threshold = report.findings.filter(found => found.path.startsWith('/expression/predicates/'))
		expect(threshold.map(found => found.path.replace(/[0-9a-f-]{36}/u, '<id>'))).toEqual(['/expression/predicates/<id>/predicate/args/1', '/expression/predicates/<id>/predicate/args/1'])
		expect(threshold.every(found => found.target !== undefined && found.path.includes(found.target))).toBe(true)
		// 建議的列落在兩邊結果不同的地方：門檻改成 999 是折扣後 999 元，改成 1001 是 1000 元；運費 0 的 mutant 是免運的訂單。
		const suggested = report.findings.map(found => valuesByKey(weak.ids, found.suggestions![0]!.values))
		expect(threshold.map(found => total(valuesByKey(weak.ids, found.suggestions![0]!.values))).sort()).toEqual([1000, 999])
		expect(report.findings.filter(found => found.path.startsWith('/expression/formulas/')).every(found => total(valuesByKey(weak.ids, found.suggestions![0]!.values)) >= 1000)).toBe(true)

		// 照建議補列（預期由人照需求填）：每個 mutant 都抓得到。建議沒有存進任何節點。
		const fee = (values: JsonObject) => row(values, { shipping: total(values) >= 1000 ? '0' : '80' })
		const strong = await workspace([FEE([row({ items: [item('999')], coupon: '5' }, { shipping: '80' }), ...suggested.map(fee)])])
		expect(await mutation(strong.engine, strong.ids['tmp:shipping']!)).toMatchObject({ status: 'complete', counts: { mutants: 6, killed: 6, equivalent: 0, survived: 0, unknown: 0 }, findings: [] })
		expect(JSON.stringify((await readSemanticNodeById(weak.engine, weak.ids['tmp:fee']!)).view!.node.data)).not.toMatch(/weak|mutant|suggest/u)
	})

	it('counts a mutant as caught when a row turns contradictory one layer away (a decision table that reads the predicate)', async () => {
		// 列只寫贈品決策的預期：免運門檻的 mutant 讓 999 元或 1000 元那一列的決策變了，算抓到；運費的金額沒有列看，存活。
		const { engine, ids } = await workspace([GIFT, scenario('tmp:gifts', 'tmp:gift', { inputs: ['items', 'coupon'], expects: ['giftDecision.gift'], rows: [
			row({ items: [item('999')], coupon: '0' }, { 'giftDecision.gift': false }),
			row({ items: [item('1000')], coupon: '0' }, { 'giftDecision.gift': true }),
		] })])
		const report = await mutation(engine, ids['tmp:shipping']!)
		expect(report).toMatchObject({ status: 'complete', counts: { mutants: 6, killed: 2, equivalent: 0, survived: 4, unknown: 0 } })
		expect(report.findings.every(found => found.path.startsWith('/expression/formulas/'))).toBe(true)
		expect(changes(report.findings).sort()).toEqual(['0 TWD -> -1 TWD', '0 TWD -> 1 TWD', '80 TWD -> 79 TWD', '80 TWD -> 81 TWD'])
		// 贈品決策表沒有數值儲存格，也沒有自己的公式：沒有 mutant。
		expect(await mutation(engine, ids['tmp:gift']!)).toMatchObject({ status: 'complete', counts: { mutants: 0 }, findings: [] })
	})

	it('lists the surviving mutants of decision table cells and leaves out the ones that change nothing', async () => {
		const pay = (amount: string) => row({ paymentMethod: 'cashOnDelivery', paymentAmount: amount }, { 'paymentDecision.allowed': Number(amount) <= 20000 })
		const weak = await workspace([DECISION, PAY([pay('20000')])])
		const rule = weak.ids['tmp:decision']!
		const report = await mutation(weak.engine, rule)
		// `lte 20000` 改成 19999：20000 那一列抓到。`gt 20000` 改成 19999：前一條規則先接走 20000，結果不變，排除。兩個往上的 mutant 要 20001 才分得出來。
		expect(report).toMatchObject({ status: 'complete', truncated: false, counts: { mutants: 4, killed: 1, equivalent: 1, survived: 2, unknown: 0 } })
		expect(changes(report.findings)).toEqual(['lte 20000 -> lte 20001', 'gt 20000 -> gt 20001'])
		const amount = weak.ids['tmp:paymentAmount']!
		// 位置是存放格式裡被改的那一格（欄寫 ID），`target` 是決策表。
		expect(report.findings.map(item => item.path.replace(/[0-9a-f-]{36}/u, '<column>'))).toEqual(['/decisionTable/rules/1/when/<column>/lte', '/decisionTable/rules/2/when/<column>/gt'])
		expect(new Set(report.findings.map(item => item.target)).size).toBe(1)
		for (const item of report.findings) {
			expect(item).toMatchObject({ kind: 'information', code: 'example.weak', nodeId: rule, mutant: { layer: 'decisionTable', change: 'increase' } })
			expect(item.message).toMatch(/^No example row tells the decision table paymentDecision from the same table with the cell at \/decisionTable\/rules\/\d\/when\/\S+ changed from (lte|gt) 20000 to (lte|gt) 20001: the examples are too weak here \(11 §6, D360\)\.$/u)
			// 每一欄都有值（列舉寫傳輸值），這一列才算得到這張表。
			expect(item.suggestions).toEqual([{ values: { [weak.ids['tmp:paymentMethod']!]: 'cashOnDelivery', [amount]: '20001' }, reason: 'mutant', note: expect.stringMatching(/^The decision table paymentDecision decides differently .* on these inputs; fill in the expected values from the requirement\.$/u) }])
		}
		const strong = await workspace([DECISION, PAY([pay('20000'), pay('20001')])])
		expect(await mutation(strong.engine, strong.ids['tmp:decision']!)).toMatchObject({ status: 'complete', counts: { mutants: 4, killed: 3, equivalent: 1, survived: 0, unknown: 0 }, findings: [] })
	})

	it('leaves out a mutant of a predicate that no possible input can tell apart', async () => {
		const { engine, ids } = await workspace([NON_NEGATIVE, scenario('tmp:coupons', 'tmp:nonNegative', { inputs: ['coupon'], expects: ['couponNotNegative'], rows: [row({ coupon: '7' }, { couponNotNegative: true })] })])
		const report = await mutation(engine, ids['tmp:nonNegative']!)
		// 折價券 ≥ 0 改成 ≥ −1：折價券的範圍從 0 起，沒有輸入分得出來，不算存活。改成 ≥ 1：折價券 0 分得出來，沒有這一列。
		expect(report).toMatchObject({ status: 'complete', counts: { mutants: 2, killed: 0, equivalent: 1, survived: 1, unknown: 0 } })
		expect(changes(report.findings)).toEqual(['0 TWD -> 1 TWD'])
		expect(report.findings[0]!.suggestions![0]!.values).toEqual({ [ids['tmp:coupon']!]: '0' })
	})

	it('shares the limit of mutants between the formulas and the decision table of a Rule, and says when it did not finish', async () => {
		const reward = (coupon: string, amount: string, expected: boolean) => row({ coupon, paymentAmount: amount }, { 'rewardDecision.reward': expected })
		const { engine, ids } = await workspace([REWARD, scenario('tmp:rewards', 'tmp:reward', { inputs: ['coupon', 'paymentAmount'], expects: ['rewardDecision.reward'], rows: [reward('100', '500', true), reward('99', '500', false), reward('100', '501', false)] })])
		const rule = ids['tmp:reward']!
		// 全部 4 個：Predicate 的 2 個隔著決策表抓到，決策表的 2 個直接抓到。
		expect(await mutation(engine, rule)).toMatchObject({ status: 'complete', truncated: false, counts: { mutants: 4, killed: 4, equivalent: 0, survived: 0, unknown: 0 }, findings: [] })
		expect(await mutation(engine, rule, { limit: 4 })).toMatchObject({ status: 'complete', truncated: false, counts: { mutants: 4 } })
		// 上限 3：決策表只輪到 1 個；上限 2：決策表一個都輪不到；上限 1：運算式自己就超過。都標沒有跑完。
		expect(await mutation(engine, rule, { limit: 3 })).toMatchObject({ status: 'incomplete', truncated: true, counts: { mutants: 3, killed: 3 }, findings: [] })
		expect(await mutation(engine, rule, { limit: 2 })).toMatchObject({ status: 'incomplete', truncated: true, counts: { mutants: 2, killed: 2 }, findings: [] })
		expect(await mutation(engine, rule, { limit: 1 })).toMatchObject({ status: 'incomplete', truncated: true, counts: { mutants: 1, killed: 1 }, findings: [] })
	})

	it('marks the mutants it could not recheck as unknown when the evaluation budget is used up', async () => {
		const { engine, ids } = await workspace([FEE([row({ items: [item('999')], coupon: '5' }, { shipping: '80' })])])
		const report = await mutation(engine, ids['tmp:shipping']!, { budget: 0 })
		// 向量直接抓到的 2 個照算；其他 4 個沒有重新檢查例子列，不知道是不是存活，不列成「例子太弱」。
		expect(report).toMatchObject({ status: 'incomplete', truncated: false, counts: { mutants: 6, killed: 2, equivalent: 0, survived: 0, unknown: 4 }, findings: [] })
	})

	it('has nothing to measure without a consistent row that reaches the Rule, and cannot run for a Rule that does not exist', async () => {
		// 付款決策表沒有例子；運費的例子列和公式矛盾（已知矛盾），不算原本一致的列。
		const { engine, ids } = await workspace([DECISION, FEE([row({ items: [item('999')], coupon: '5' }, { shipping: '0' })])])
		expect(await mutation(engine, ids['tmp:decision']!)).toEqual({ rule: ids['tmp:decision'], status: 'noExamples', counts: { mutants: 0, killed: 0, equivalent: 0, survived: 0, unknown: 0 }, truncated: false, findings: [] })
		expect(await mutation(engine, ids['tmp:shipping']!)).toMatchObject({ status: 'noExamples', findings: [] })
		expect(await mutation(engine, ids['tmp:items']!)).toMatchObject({ status: 'unavailable', reason: 'The Rule does not exist or is deleted.', findings: [] })
	})

	it('is computed on demand: validate does not report it, and the same index answers from its cache', async () => {
		const { engine, ids } = await workspace([FEE([row({ items: [item('999')], coupon: '5' }, { shipping: '80' })])])
		expect((await validate(engine)).filter(item => item.code === 'example.weak')).toEqual([])
		const index = await indexOf(engine)
		const first = await ruleSpecMutation(index, ids['tmp:shipping']!)
		expect(await ruleSpecMutation(index, ids['tmp:shipping']!)).toBe(first)
		expect(first.findings).toHaveLength(4)
	})

	it('gives the same result after the keys are renamed (D337)', async () => {
		const { engine, ids } = await workspace([DECISION, FEE([row({ items: [item('999')], coupon: '5' }, { shipping: '80' })]), PAY([row({ paymentMethod: 'cashOnDelivery', paymentAmount: '20000' }, { 'paymentDecision.allowed': true })])])
		const shape = (report: SpecMutationReport) => ({ status: report.status, counts: report.counts, findings: report.findings.map(item => ({ path: item.path, target: item.target, mutant: item.mutant, values: item.suggestions?.map(suggestion => suggestion.values) })) })
		const before = { shipping: await mutation(engine, ids['tmp:shipping']!), decision: await mutation(engine, ids['tmp:decision']!) }
		for (const [alias, key] of [['tmp:coupon', 'voucher'], ['tmp:paymentAmount', 'amountDue']] as const) {
			const noun = (await readSemanticNodeById(engine, ids[alias]!)).view!.node.data
			await write(engine, [{ op: 'update', id: ids[alias]!, data: { ...noun, key } as JsonObject }], { [ids[alias]!]: await revisionOf(engine, 'noun', ids[alias]!) })
		}
		// Predicate 和決策表改名：定義的 key 和引用它的名稱一起換。
		for (const [alias, from, to] of [['tmp:shipping', 'freeShipping', 'shipsFree'], ['tmp:decision', 'paymentDecision', 'payDecision']] as const) {
			const view = (await readSemanticNodeById(engine, ids[alias]!)).view!.node.data
			await write(engine, [{ op: 'update', id: ids[alias]!, data: JSON.parse(JSON.stringify(view).replaceAll(from, to)) as JsonObject }], { [ids[alias]!]: await revisionOf(engine, 'rule', ids[alias]!) })
		}
		const after = { shipping: await mutation(engine, ids['tmp:shipping']!), decision: await mutation(engine, ids['tmp:decision']!) }
		expect(after.shipping.findings.map(item => item.message).join('\n')).toMatch(/shipsFree/u)
		expect(after.decision.findings.map(item => item.message).join('\n')).toMatch(/payDecision/u)
		expect(shape(after.shipping)).toEqual(shape(before.shipping))
		expect(shape(after.decision)).toEqual(shape(before.decision))
		expect(before.shipping.findings.length + before.decision.findings.length).toBe(6)
	})
})
