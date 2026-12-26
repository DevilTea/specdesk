import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage, type CoverageFinding } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { clearEventPathReplayCache } from '../src/platform/semantic/event-path'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, revisionOf, write } from './support/expressions'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（W-03g2，docs/plan/phase-1.md 的 W-03g2 列第 4 點；11 §6、§7.4「建議的例子列」〔推得：D347 第 3 點〕、設計第三版 §3.5「缺的切換點附建議的例子列」、§3.7）：
// - 沒涵蓋的邊界（比較的門檻、決策表的切換點、值域端點）各附一組落在上面的輸入：輸入填好、預期留空、不儲存；
// - 照建議的輸入補一列，那個邊界就涵蓋了；
// - 證明沒有任何輸入落得上去的切換點不給建議，另外列出來；
// - 結果由內容決定，改 `key` 不改變（D328、D337）；
// - 抽樣預算用完時不找，另外標出來。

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

/** 付款決策表：貨到付款 20000 元以下接受（`lte 20000`、`gt 20000`，切換點 20000、20001）。 */
const DECISION: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:decision', data: { parent: 'tmp:order', statement: '貨到付款 20000 元以下接受。',
	decisionTable: { key: 'paymentDecision', inputs: ['paymentMethod', 'paymentAmount'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'first',
		rules: [
			{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true } },
			{ key: 'codSmall', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { lte: '20000' } }, then: { allowed: true } },
			{ key: 'codLarge', when: { paymentMethod: 'cashOnDelivery', paymentAmount: { gt: '20000' } }, then: { allowed: false } },
		] } } }

/** 折價券不是負的：折價券的範圍從 0 起，差 −1 沒有任何輸入落得上去。 */
const NON_NEGATIVE: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:nonNegative', data: { parent: 'tmp:order', statement: '折價券不是負的。', expression: { predicates: { couponNotNegative: { predicate: { op: 'gte', args: [{ noun: 'coupon' }, money('0')] } } } } } }

type Ids = Readonly<Record<string, string>>

async function workspace(extra: readonly SemanticOperation[]): Promise<Readonly<{ engine: FileNativePersistence; ids: Ids }>> {
	const { engine } = await expressionWorkspace(cleanup)
	return { engine, ids: (await write(engine, [...BASE, ...extra])).aliases }
}

async function uncovered(engine: FileNativePersistence, rule: string): Promise<readonly CoverageFinding[]> {
	return (await computeCoverage(await indexOf(engine))).findings.filter(found => found.code === 'example.boundary_uncovered' && found.nodeId === rule)
}

/** 建議的列的輸入（名詞 ID → 值）換成例子列的寫法（名詞的 `key` → 值）。 */
function valuesByKey(ids: Ids, values: Readonly<Record<string, unknown>>): JsonObject {
	const keys = new Map(Object.entries(ids).map(([alias, id]) => [id, alias.slice(4)]))
	return Object.fromEntries(Object.entries(values).map(([id, value]) => [keys.get(id) ?? id, value])) as JsonObject
}

const total = (values: JsonObject) => (values.items as { unitPrice: string; quantity: string }[]).reduce((sum, line) => sum + Number(line.unitPrice) * Number(line.quantity), 0) - Number(values.coupon)

describe('suggested example rows for uncovered boundaries (W-03g2 acceptance 4; 11 §6, §7.4, D347 point 3)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
	const FEE = (rows: readonly JsonObject[]) => scenario('tmp:fee', 'tmp:shipping', { inputs: ['items', 'coupon'], expects: ['shipping'], rows: [...rows] })

	it('suggests inputs on the missing switch point of a comparison and on a missing domain end; adding those rows covers them', async () => {
		// 一列 999、折價券 5：免運門檻（折扣後金額 ≥ 1000）只有差不是 −1 也不是 0 的例子；運費的 min 0、折價券的 min 0 都沒有例子。
		const one = await workspace([FEE([row({ items: [item('999')], coupon: '5' }, { shipping: '80' })])])
		const found = await uncovered(one.engine, one.ids['tmp:shipping']!)
		const threshold = found.find(item => item.path.startsWith('/expression/predicates/'))!
		expect(threshold.message).toMatch(/No example row is on d = -1, d = 0 for the gte comparison in freeShipping/u)
		expect(threshold.suggestions).toHaveLength(2)
		expect(threshold.unreachable).toBeUndefined()
		expect(threshold.suggestionsSkipped).toBeUndefined()
		const suggested = threshold.suggestions!.map(suggestion => valuesByKey(one.ids, suggestion.values))
		// 輸入填好（讀到的名詞都有值），落在差 −1 和差 0 上；預期留空（建議裡沒有預期欄）。
		expect(suggested.map(total)).toEqual([999, 1000])
		for (const suggestion of threshold.suggestions!) {
			expect(Object.keys(suggestion).sort()).toEqual(['note', 'reason', 'values'])
			expect(suggestion.reason).toBe('boundary')
			expect(Object.keys(suggestion.values).sort()).toEqual([one.ids['tmp:coupon'], one.ids['tmp:items']].sort())
		}
		expect(threshold.suggestions![1]!.note).toMatch(/^On d = 0 for the gte comparison in freeShipping; fill in the expected values from the requirement\.$/u)

		const ends = found.filter(item => item.message.includes('a domain end'))
		expect(ends.map(item => item.message.match(/the (noun|formula) (\w+) at its declared (min|max) (\S+)/u)!.slice(1, 5).join(' ')).sort()).toEqual(['formula shipping min 0', 'noun coupon min 0'])
		const shippingEnd = valuesByKey(one.ids, ends.find(item => item.message.includes('formula shipping'))!.suggestions![0]!.values)
		const couponEnd = valuesByKey(one.ids, ends.find(item => item.message.includes('noun coupon'))!.suggestions![0]!.values)
		// 運費是 0：免運（折扣後金額 ≥ 1000）；折價券是 0，而且這條 Rule 算得出來（明細也有值）。
		expect(total(shippingEnd)).toBeGreaterThanOrEqual(1000)
		expect(couponEnd.coupon).toBe('0')
		expect(Array.isArray(couponEnd.items)).toBe(true)

		// 照建議補列（預期由人填）：門檻和兩個值域端點都涵蓋了。建議沒有存進任何節點。
		const fee = (values: JsonObject) => row(values, { shipping: total(values) >= 1000 ? '0' : '80' })
		const all = await workspace([FEE([row({ items: [item('999')], coupon: '5' }, { shipping: '80' }), ...suggested.map(fee), fee(shippingEnd), fee(couponEnd)])])
		expect(await uncovered(all.engine, all.ids['tmp:shipping']!)).toEqual([])
		expect(JSON.stringify((await readSemanticNodeById(one.engine, one.ids['tmp:fee']!)).view!.node.data)).not.toMatch(/boundary|suggest/u)
	})

	it('suggests inputs on the missing switch point of a decision table cell, with the other columns filled in', async () => {
		const pay = (amounts: readonly string[]) => scenario('tmp:pay', 'tmp:decision', { inputs: ['paymentMethod', 'paymentAmount'], expects: ['paymentDecision.allowed'], rows: amounts.map(amount => row({ paymentMethod: 'cashOnDelivery', paymentAmount: amount }, { 'paymentDecision.allowed': Number(amount) <= 20000 })) })
		const one = await workspace([DECISION, pay(['20000'])])
		const found = (await uncovered(one.engine, one.ids['tmp:decision']!)).find(item => item.path.startsWith('/decisionTable/'))!
		expect(found.message).toMatch(/No example row is on 20001 for the decision table cell/u)
		expect(found.suggestions).toHaveLength(1)
		const values = valuesByKey(one.ids, found.suggestions![0]!.values)
		expect(values.paymentAmount).toBe('20001')
		// 其他欄也有值（列舉寫傳輸值），這一列才算得到這張表。
		expect(['card', 'cashOnDelivery']).toContain(values.paymentMethod)
		expect(found.suggestions![0]).toMatchObject({ reason: 'boundary', note: expect.stringMatching(/is 20001; fill in the expected values from the requirement\.$/u) })

		const two = await workspace([DECISION, scenario('tmp:pay', 'tmp:decision', { inputs: ['paymentMethod', 'paymentAmount'], expects: ['paymentDecision.allowed'], rows: [row({ paymentMethod: 'cashOnDelivery', paymentAmount: '20000' }, { 'paymentDecision.allowed': true }), row(values, { 'paymentDecision.allowed': values.paymentMethod === 'card' })] })])
		expect((await uncovered(two.engine, two.ids['tmp:decision']!)).filter(item => item.path.startsWith('/decisionTable/'))).toEqual([])
	})

	it('lists a switch point that no input can be on as unreachable, without a suggestion', async () => {
		const { engine, ids } = await workspace([NON_NEGATIVE, scenario('tmp:coupons', 'tmp:nonNegative', { inputs: ['coupon'], expects: ['couponNotNegative'], rows: [row({ coupon: '7' }, { couponNotNegative: true })] })])
		const found = (await uncovered(engine, ids['tmp:nonNegative']!)).find(item => item.path.startsWith('/expression/predicates/'))!
		// 折價券 ≥ 0：差 0 找得到（折價券 0），差 −1 要折價券是 −1，在宣告的範圍之外。
		expect(found.unreachable).toEqual(['d = -1'])
		expect(found.suggestions!.map(suggestion => valuesByKey(ids, suggestion.values))).toEqual([{ coupon: '0' }])
		expect(found.message).toMatch(/No example row is on d = -1, d = 0 for the gte comparison in couponNotNegative.* No input can be on d = -1 \(proved\), so no example can cover it\.$/u)
	})

	it('looks at every definition of the Rule that can reach a noun domain end, not only the first one that reads the noun (review of W-03g2)', async () => {
		const integer = (value: string) => ({ literal: { type: 'integer', value } })
		const COUNT: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:count', data: { key: 'count', title: '件數', definition: '件數。', type: { type: 'integer', min: '0', max: '10' } } }
		const small = { small: { predicate: { op: 'lte', args: [{ noun: 'count' }, integer('5')] } } }
		const rule = (expression: JsonObject): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:counted', data: { parent: 'tmp:order', statement: '件數的規則。', expression } })
		const rows = (expects: string, list: readonly JsonObject[]) => scenario('tmp:counts', 'tmp:counted', { inputs: ['count'], expects: [expects], rows: [...list] })
		const minEnd = async (operations: readonly SemanticOperation[]) => {
			const { engine, ids } = await workspace(operations)
			const found = (await uncovered(engine, ids['tmp:counted']!)).find(item => item.message.includes('the noun count at its declared min 0'))
			return found && { unreachable: found.unreachable, suggestions: found.suggestions?.map(suggestion => valuesByKey(ids, suggestion.values)), message: found.message }
		}
		// 第一個讀件數的定義（件數 − 1，下限 0）在件數 0 算不出來，但第二個（件數 ≤ 5）算得出來：件數 0 走得到，要給建議，不能說證明了走不到。
		const minus = { ratio: { type: { type: 'integer', min: '0' }, expression: { op: 'sub', args: [{ noun: 'count' }, integer('1')] } } }
		const first = await minEnd([COUNT, rule({ formulas: minus, predicates: small }), rows('small', [row({ count: '3' }, { small: true })])])
		expect(first).toMatchObject({ suggestions: [{ count: '0' }] })
		expect(first!.unreachable).toBeUndefined()
		expect(first!.message).not.toMatch(/proved/u)
		// 照建議補一列，端點就涵蓋了。
		expect(await minEnd([COUNT, rule({ formulas: minus, predicates: small }), rows('small', [row({ count: '3' }, { small: true }), row({ count: '0' }, { small: true })])])).toBeUndefined()
		// 第一個定義在端點上除以 0（證明層不處理除法的走不到），第二個照樣算得出來：也要有建議。
		const divided = { ratio: { type: { type: 'integer' }, expression: { op: 'div', args: [integer('100'), { noun: 'count' }], scale: 0, rounding: 'half-up' } } }
		expect(await minEnd([COUNT, rule({ formulas: divided, predicates: small }), rows('small', [row({ count: '3' }, { small: true })])])).toMatchObject({ suggestions: [{ count: '0' }] })
		// 讀件數的定義只有那個公式時，件數 0 的列求不出值，但是讀到了件數，算到這條 Rule（另有診斷）：補那一列端點就涵蓋了。找不到算得出來的輸入，所以沒有建議，但也不說證明了走不到。
		const only = await minEnd([COUNT, rule({ formulas: minus }), rows('ratio', [row({ count: '3' }, { ratio: '2' })])])
		expect(only).toBeDefined()
		expect(only!.unreachable).toBeUndefined()
		expect(only!.suggestions).toBeUndefined()
		expect(only!.message).not.toMatch(/proved/u)
		expect(await minEnd([COUNT, rule({ formulas: minus }), rows('ratio', [row({ count: '3' }, { ratio: '2' }), row({ count: '0' }, { ratio: '0' })])])).toBeUndefined()
		// 公式裡有比較時相同（review 第二輪）。
		const branching = { ratio: { type: { type: 'integer', min: '0' }, expression: { op: 'if', condition: { op: 'gte', args: [{ noun: 'count' }, integer('3')] }, then: { noun: 'count' }, else: { op: 'sub', args: [{ noun: 'count' }, integer('1')] } } } }
		const compared = await minEnd([COUNT, rule({ formulas: branching }), rows('ratio', [row({ count: '3' }, { ratio: '3' })])])
		expect(compared).toBeDefined()
		expect(compared!.unreachable).toBeUndefined()
		expect(compared!.suggestions).toBeUndefined()
		expect(compared!.message).not.toMatch(/proved/u)
		expect(await minEnd([COUNT, rule({ formulas: branching }), rows('ratio', [row({ count: '3' }, { ratio: '3' }), row({ count: '0' }, { ratio: '0' })])])).toBeUndefined()
	})

	it('gives the same suggestions after the keys are renamed (D328, D337)', async () => {
		const { engine, ids } = await workspace([FEE([row({ items: [item('999')], coupon: '5' }, { shipping: '80' })])])
		const rule = ids['tmp:shipping']!
		const before = await uncovered(engine, rule)
		const coupon = (await readSemanticNodeById(engine, ids['tmp:coupon']!)).view!.node.data
		await write(engine, [{ op: 'update', id: ids['tmp:coupon']!, data: { ...coupon, key: 'voucher' } as JsonObject }], { [ids['tmp:coupon']!]: await revisionOf(engine, 'noun', ids['tmp:coupon']!) })
		const view = (await readSemanticNodeById(engine, rule)).view!.node.data
		// Predicate 改名：定義的 key 和公式裡引用它的名稱一起換。
		const renamed = JSON.parse(JSON.stringify(view.expression).replaceAll('freeShipping', 'shipsFree')) as JsonObject
		await write(engine, [{ op: 'update', id: rule, data: { ...view, expression: renamed } as JsonObject }], { [rule]: await revisionOf(engine, 'rule', rule) })
		const after = await uncovered(engine, rule)
		expect(after.map(item => item.message).join('\n')).toMatch(/shipsFree/u)
		expect(after.map(item => item.suggestions?.map(suggestion => suggestion.values))).toEqual(before.map(item => item.suggestions?.map(suggestion => suggestion.values)))
		expect(after.flatMap(item => item.suggestions ?? [])).not.toEqual([])
	})

	it('stops looking when the sampling budget is used up, and says so', async () => {
		const { engine, ids } = await workspace([FEE([row({ items: [item('999')], coupon: '5' }, { shipping: '80' })])])
		const all = async (suggestionBudget: number) => (await computeCoverage(await indexOf(engine), { suggestionBudget })).findings.filter(item => item.code === 'example.boundary_uncovered')
		const found = await all(1)
		expect(found.length).toBeGreaterThan(1)
		expect(found.some(item => item.nodeId === ids['tmp:shipping'])).toBe(true)
		// 整份覆蓋共用一份預算：第一個邊界還在預算裡；之後的不找，標出來，也不說它走不到。
		expect(found[0]!.suggestions).not.toBeUndefined()
		expect(found[0]!.suggestionsSkipped).toBeUndefined()
		for (const later of found.slice(1)) {
			expect(later.suggestionsSkipped).toBe(true)
			expect(later.suggestions).toBeUndefined()
			expect(later.unreachable).toBeUndefined()
		}
		expect((await all(0)).every(item => item.suggestionsSkipped === true && item.suggestions === undefined)).toBe(true)
	})
})
