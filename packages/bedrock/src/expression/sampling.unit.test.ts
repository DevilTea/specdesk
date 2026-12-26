// 抽樣檢查（W-03b3 驗收 1、3、4、5；D347 第 1 點和第 4 點、D328、D361、D395）：產生器的順序和偏向、同一個種子同樣的
// 結果、反例縮到局部最小、捨棄的樣本計數，以及「先證明、證不出再抽樣」。
import type { Space } from './samples'
import type { ExpressionDefinition, ExpressionInputs, ExpressionLimits, ExpressionNode, ExpressionPredicate, ExpressionProperty } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression } from './definition'
import { evaluateExpression, evaluateExpressionProperty } from './evaluation'
import { proveExpression } from './proof'
import { everySample } from './samples'
import { checkExpression, DEFAULT_EXPRESSION_SAMPLING, MIN_CHECKED_SAMPLES, sampleExpression, sampleInputs } from './sampling'

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const money = (value: string): ExpressionNode => ({ literal: { type: 'money', currency: 'TWD', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const ref = (name: string): ExpressionNode => ({ formula: name })
const after = (name: string): ExpressionNode => ({ formula: name, run: 'followUp' })
const field = (name: string): ExpressionNode => ({ field: name })
const is = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const yes: ExpressionNode = { literal: { type: 'boolean', value: true } }
const twd = (range: { min?: string, max?: string } = {}) => ({ type: 'money' as const, currency: 'TWD', scale: 0, ...range })

function valid(definition: unknown, limits?: Partial<ExpressionLimits>) {
	const result = defineExpression(definition, limits === undefined ? {} : { limits })
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

/** 每一種位置各一個：有界、只有一邊有界、沒有界的數值，boolean、enum，有上限和沒有上限的 list。 */
const wide: ExpressionDefinition = {
	nouns: {
		amount: { type: { type: 'money', currency: 'TWD', scale: 2, min: '0', max: '1000000' } },
		rate: { type: { type: 'decimal', scale: 3, min: '-1', max: '1' } },
		count: { type: { type: 'integer' } },
		floor: { type: { type: 'integer', min: '10' } },
		debt: { type: { type: 'integer', max: '-5' } },
		vip: { type: { type: 'boolean' } },
		tier: { type: { type: 'enum', values: ['basic', 'silver', 'gold'] } },
		lines: { type: { type: 'list', maxItems: 3, fields: { qty: { type: 'integer', min: '1', max: '9' }, price: twd({ min: '0', max: '5000' }) } } },
		notes: { type: { type: 'list', fields: { flag: { type: 'boolean' } } } },
	},
	predicates: {
		everything: { predicate: { op: 'all', args: [
			is('gte', noun('amount'), money('1000')),
			is('lt', noun('rate'), { literal: { type: 'decimal', value: '0.125' } }),
			is('gt', noun('count'), int('42')),
			is('gt', noun('floor'), int('42')),
			is('lt', noun('debt'), int('-7')),
			is('eq', noun('vip'), yes),
			is('eq', noun('tier'), { literal: { type: 'enum', value: 'gold' } }),
			is('gt', { op: 'sum', list: 'lines', of: { op: 'mul', args: [field('price'), field('qty')] } }, money('3000')),
			is('gt', { op: 'sum', list: 'notes', of: int('1') }, int('2')),
		] } },
		notJustOver: { predicate: is('neq', noun('amount'), money('1000.01')) },
		notTop: { predicate: is('neq', noun('amount'), money('1000000')) },
		notHalf: { predicate: is('neq', { op: 'mul', args: [noun('amount'), int('2')] }, money('246914')) },
		fewNotes: { predicate: is('lt', { op: 'sum', list: 'notes', of: int('1') }, int('8')) },
	},
}
const wideHandle = () => valid(wide)
const low = { amount: '0', count: '0', debt: '-5', floor: '10', rate: '-1', tier: 'basic', vip: false }
const high = { amount: '1000000', count: '0', debt: '-5', floor: '10', rate: '1', tier: 'gold', vip: true }
const base: ExpressionInputs = { ...low, lines: [{ price: '0', qty: '1' }], notes: [{ flag: false }] }
/** 和基準只差一個位置的樣本，回傳那個位置的名詞。 */
function movedNoun(inputs: ExpressionInputs): string | undefined {
	const names = Object.keys(base)
		.filter(name => JSON.stringify(inputs[name]) !== JSON.stringify(base[name]))
	return names.length === 1 ? names[0] : undefined
}

describe('sample generation (W-03b3 acceptance 1)', () => {
	it('starts at the corners: every noun at an end of its range, lists empty, full or with one item', () => {
		expect(sampleInputs(wideHandle(), 'everything', { samples: 5 }))
			.toEqual([
				{ ...low, lines: [], notes: [] },
				{ ...high, lines: Array.from({ length: 3 }, () => ({ price: '5000', qty: '9' })), notes: Array.from({ length: 8 }, () => ({ flag: true })) },
				{ ...low, lines: Array.from({ length: 3 }, () => ({ price: '0', qty: '1' })), notes: Array.from({ length: 8 }, () => ({ flag: false })) },
				{ ...high, lines: [{ price: '5000', qty: '9' }], notes: [{ flag: true }] },
				base,
			])
	})

	it('then moves one position at a time through the range ends and both sides of every threshold', () => {
		const all = sampleInputs(wideHandle(), 'everything', { samples: 600 })
		const samples = all.slice(5, all.findIndex((inputs, index) => index >= 5 && movedNoun(inputs) === undefined))
		/** 只有這個位置和基準不同的樣本裡，這個位置取過的值。 */
		const moved = (name: string, pick: (inputs: ExpressionInputs) => unknown): unknown[] => samples
			.filter(inputs => movedNoun(inputs) === name)
			.map(pick)
		// 每個位置的候選值都走完就停，不用滿一半的預算。
		expect(samples.length)
			.toBe(125)
		const amount = moved('amount', inputs => inputs.amount)
		// 先是範圍的兩端和它們的內側，再是同幣別的門檻（1000）的兩側。
		expect(amount.slice(0, 6))
			.toEqual(['0.01', '999999.99', '1000000', '999.99', '1000', '1000.01'])
		expect(moved('rate', inputs => inputs.rate))
			.toEqual(expect.arrayContaining(['-0.999', '0.999', '1', '-0.001', '0', '0.001', '0.124', '0.125', '0.126']))
		expect(moved('count', inputs => inputs.count))
			.toEqual(expect.arrayContaining(['-1', '1', '41', '42', '43']))
		expect(moved('floor', inputs => inputs.floor))
			.toEqual(expect.arrayContaining(['11', '41', '42', '43']))
		expect(moved('debt', inputs => inputs.debt))
			.toEqual(expect.arrayContaining(['-6', '-8', '-7']))
		expect(moved('lines', inputs => (inputs.lines as { price: string }[])[0]!.price))
			.toEqual(expect.arrayContaining(['1', '4999', '5000', '2999', '3000', '3001']))
		expect(moved('lines', inputs => (inputs.lines as { qty: string }[])[0]!.qty))
			.toEqual(expect.arrayContaining(['2', '8', '9']))
		// 這一段的樣本沒有重複，也不重複角落。
		expect(new Set(samples.map(inputs => JSON.stringify(inputs))).size)
			.toBe(samples.length)
	})

	it('spends at most half of the budget on that walk', () => {
		const samples = sampleInputs(wideHandle(), 'everything', { samples: 40 })
		expect(samples.slice(5, 25)
			.every(inputs => movedNoun(inputs) !== undefined))
			.toBe(true)
		expect(samples.slice(25)
			.some(inputs => movedNoun(inputs) !== undefined))
			.toBe(false)
	})

	it('puts the thresholds given by the caller right after the range ends, on the lattice', () => {
		// 2500.005 不在格點上：兩側是 2500 和 2500.01。
		expect(sampleInputs(wideHandle(), 'notJustOver', { samples: 24, thresholds: ['2500.005', '77'] })
			.slice(0, 11)
			.map(inputs => inputs.amount))
			.toEqual(['0', '1000000', '0.01', '999999.99', '76.99', '77', '77.01', '2499.99', '2500', '2500.01', '999.99'])
	})

	it('produces only legal inputs', () => {
		for (const inputs of sampleInputs(wideHandle(), 'everything', { samples: 700, seed: 'legal' })) {
			expect(evaluateExpression(wideHandle(), inputs, { formulas: [], predicates: ['everything'] }))
				.toMatchObject({ success: true, predicates: { everything: { status: 'value' } } })
		}
	})

	it('gives the same samples for the same seed and different ones for another seed', () => {
		const first = sampleInputs(wideHandle(), 'everything', { samples: 60, seed: 'a' })
		expect(sampleInputs(wideHandle(), 'everything', { samples: 60, seed: 'a' }))
			.toEqual(first)
		const other = sampleInputs(wideHandle(), 'everything', { samples: 60, seed: 'b' })
		// 角落和逐一移動的那一段（5 個加上預算的一半）不靠亂數。
		expect(other.slice(0, 35))
			.toEqual(first.slice(0, 35))
		for (let index = 35; index < 60; index++) {
			expect(other[index])
				.not
				.toEqual(first[index])
		}
	})

	it('derives the default seed from the content of the definition and the claim', () => {
		const reordered = valid({ predicates: wide.predicates, nouns: Object.fromEntries(Object.entries(wide.nouns)
			.reverse()) })
		const first = sampleInputs(wideHandle(), 'everything', { samples: 60 })
		expect(sampleInputs(reordered, 'everything', { samples: 60 }))
			.toEqual(first)
		expect(first)
			.not
			.toEqual(sampleInputs(wideHandle(), 'everything', { samples: 60, seed: 'a' }))
		const never = sampleInputs(wideHandle(), { kind: 'never', predicate: 'everything' }, { samples: 60 })
		expect(never.slice(0, 35))
			.toEqual(first.slice(0, 35))
		expect(never.slice(35))
			.not
			.toEqual(first.slice(35))
	})

	it('pins the random samples of a seed', () => {
		// 12 個樣本：5 個角落、6 個逐一移動的，最後 1 個是隨機的。
		expect(sampleInputs(wideHandle(), 'everything', { samples: 12, seed: 'golden' })
			.slice(11))
			.toEqual([{
				amount: '246914',
				count: '246914',
				debt: '-832677',
				floor: '3124919126',
				lines: [{ price: '2', qty: '6' }, { price: '2999', qty: '1' }, { price: '1587', qty: '9' }],
				notes: [{ flag: false }, { flag: false }, { flag: false }, { flag: true }],
				rate: '-0.301',
				tier: 'basic',
				vip: false,
			}])
	})

	it('cycles through scalar enum and boolean values and varies list lengths in the random part', () => {
		const random = sampleInputs(wideHandle(), 'everything', { samples: 630, seed: 'spread' })
			.slice(130)
		// 名詞依名稱排序：tier 是個位（三個值），vip 是下一位。
		expect(random.slice(0, 6)
			.map(inputs => `${String(inputs.tier)}/${String(inputs.vip)}`))
			.toEqual(['basic/false', 'silver/false', 'gold/false', 'basic/true', 'silver/true', 'gold/true'])
		const lengths = (name: string): number[] => [...new Set(random.map(inputs => (inputs[name] as unknown[]).length))].sort((a, b) => a - b)
		expect(lengths('lines'))
			.toEqual([0, 1, 2, 3])
		expect(lengths('notes'))
			.toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
		// 一半左右的數值取候選值（範圍的兩端、門檻的兩側），其餘散在整個範圍裡。
		const nearThreshold = random.filter(inputs => ['999.99', '1000', '1000.01'].includes(inputs.amount as string)).length
		expect(nearThreshold)
			.toBeGreaterThan(5)
		expect(random.some(inputs => Number(inputs.amount) > 100_000 && Number(inputs.amount) < 900_000))
			.toBe(true)
		// 沒有界的數值兩個方向都走得遠。
		expect(random.some(inputs => BigInt(inputs.count as string) > 10n ** 12n))
			.toBe(true)
		expect(random.some(inputs => BigInt(inputs.count as string) < -(10n ** 12n)))
			.toBe(true)
		expect(random.some(inputs => BigInt(inputs.floor as string) > 10n ** 12n))
			.toBe(true)
		expect(random.some(inputs => BigInt(inputs.debt as string) < -(10n ** 12n)))
			.toBe(true)
	})
})

describe('sampleExpression', () => {
	it('finds the failures that sit exactly on a threshold or on an end of a range', () => {
		// 一百萬零一種金額裡只有一個會錯，均勻取樣碰不到。
		expect(sampleExpression(wideHandle(), 'notJustOver'))
			.toEqual({ status: 'counterexample', inputs: { amount: '1000.01' }, minimal: true, counts: { samples: 7, checked: 7, unmet: 0, discarded: 0, failed: 0, limited: 0 } })
		expect(sampleExpression(wideHandle(), 'notTop'))
			.toEqual({ status: 'counterexample', inputs: { amount: '1000000' }, minimal: true, counts: { samples: 2, checked: 2, unmet: 0, discarded: 0, failed: 0, limited: 0 } })
		expect(sampleExpression(wideHandle(), 'fewNotes'))
			.toMatchObject({ status: 'counterexample', inputs: { notes: Array.from({ length: 8 }, () => ({ flag: false })) }, minimal: true })
	})

	it('reports a pass with the number of samples it checked', () => {
		// 門檻 246914 的一半（123457）不是定義裡的常數：200 個樣本碰不到。
		expect(sampleExpression(wideHandle(), 'notHalf'))
			.toEqual({ status: 'passed', counts: { samples: 200, checked: 200, unmet: 0, discarded: 0, failed: 0, limited: 0 } })
		expect(sampleExpression(wideHandle(), 'notHalf', { samples: 30 }))
			.toEqual({ status: 'passed', counts: { samples: 30, checked: 30, unmet: 0, discarded: 0, failed: 0, limited: 0 } })
		// 呼叫端知道的門檻可以另外給。
		expect(sampleExpression(wideHandle(), 'notHalf', { thresholds: ['123457'] }))
			.toMatchObject({ status: 'counterexample', inputs: { amount: '123457' }, minimal: true })
	})

	it('returns the same result for the same definition, claim and settings', () => {
		const claim = { kind: 'never', predicate: 'everything' } as const
		expect(sampleExpression(wideHandle(), claim, { seed: 's', samples: 5000 }))
			.toEqual(sampleExpression(wideHandle(), claim, { seed: 's', samples: 5000 }))
	})

	it('rejects a handle or a claim that is not valid', () => {
		expect(sampleExpression({} as never, 'everything'))
			.toEqual({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Sampling requires a validated definition' }] })
		expect(sampleExpression(wideHandle(), 'missing'))
			.toMatchObject({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'QUERY_INVALID', path: ['predicates', 'missing'] }] })
		expect(checkExpression(wideHandle(), 'missing'))
			.toMatchObject({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'QUERY_INVALID', path: ['predicates', 'missing'] }] })
		expect(checkExpression({} as never, 'everything'))
			.toMatchObject({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED' }] })
	})

	it('validates its settings', () => {
		for (const options of [{ samples: -1 }, { samples: 1.5 }, { samples: '3' }, { shrinkSteps: -1 }, { shrinkSteps: Number.NaN }, { seed: 7 }, { thresholds: '1' }, { thresholds: ['x'] }, { thresholds: [1] }]) {
			expect(() => sampleExpression(wideHandle(), 'everything', options as never))
				.toThrow(RangeError)
			expect(() => checkExpression(wideHandle(), 'everything', options as never))
				.toThrow(RangeError)
		}
		expect(() => sampleExpression(wideHandle(), 'everything', { samples: -1 }))
			.toThrow('Invalid expression sampling option: samples.')
		expect(() => sampleExpression(wideHandle(), 'everything', { shrinkSteps: -1 }))
			.toThrow('Invalid expression sampling option: shrinkSteps.')
		expect(() => sampleExpression(wideHandle(), 'everything', { seed: 7 as never }))
			.toThrow('Invalid expression sampling option: seed.')
		expect(() => sampleExpression(wideHandle(), 'everything', { thresholds: ['x'] }))
			.toThrow('Invalid expression sampling option: thresholds.')
		expect(DEFAULT_EXPRESSION_SAMPLING)
			.toEqual({ samples: 200, shrinkSteps: 500 })
		expect(Object.isFrozen(DEFAULT_EXPRESSION_SAMPLING))
			.toBe(true)
	})
})

/** 設計第三版 §2.8 的訂單：單價乘數量在線性片段外，證明層證不出來。 */
function shop(properties: Record<string, ExpressionProperty>): ExpressionDefinition {
	return {
		nouns: {
			items: { type: { type: 'list', maxItems: 3, fields: { unitPrice: twd({ min: '0', max: '5000' }), quantity: { type: 'integer', min: '1', max: '9' } } } },
			coupon: { type: twd({ min: '0', max: '500' }) },
		},
		formulas: {
			subtotal: { type: twd({ min: '0' }), expression: { op: 'sum', list: 'items', of: { op: 'mul', args: [field('unitPrice'), field('quantity')] } } },
			discounted: { type: twd({ min: '0' }), expression: { op: 'max', args: [{ op: 'sub', args: [ref('subtotal'), noun('coupon')] }, money('0')] } },
			shipping: { type: twd({ min: '0', max: '80' }), expression: { op: 'if', condition: is('gte', ref('discounted'), money('1000')), then: money('0'), else: money('80') } },
			total: { type: twd({ min: '0' }), expression: { op: 'add', args: [ref('discounted'), ref('shipping')] } },
			average: { type: twd({ min: '0' }), expression: { op: 'div', args: [ref('subtotal'), { op: 'sum', list: 'items', of: field('quantity') }], scale: 0, rounding: 'down' } },
		},
		predicates: {
			small: { predicate: is('lte', ref('subtotal'), money('15000')) },
			bounded: { predicate: is('lte', ref('subtotal'), money('135000')) },
			coupled: { predicate: { op: 'all', args: [is('gte', ref('discounted'), money('1000')), is('eq', ref('shipping'), money('80'))] } },
		},
		properties,
	}
}
const moreCoupon: ExpressionProperty = { followUp: { coupon: { op: 'add', args: [noun('coupon'), money('1')] } }, holds: is('lte', after('total'), ref('total')) }
const moreQuantity: ExpressionProperty = { followUp: { items: { op: 'map', set: { quantity: { op: 'add', args: [field('quantity'), int('1')] } } } }, holds: is('gte', after('subtotal'), ref('subtotal')) }
function shopHandle() {
	return valid(shop({
		moreCoupon,
		moreQuantity,
		tooFar: { followUp: { coupon: { op: 'add', args: [noun('coupon'), money('501')] } }, holds: is('eq', noun('coupon'), noun('coupon')) },
		unmet: { assume: { predicate: 'coupled' }, holds: is('eq', ref('subtotal'), ref('subtotal')) },
	}))
}

describe('authored properties under sampling (W-03b3 acceptance 4)', () => {
	it('finds the design example: one more coupon dollar loses free shipping', () => {
		// 小計 1000、折價券 0 → 1：折扣後 1000 → 999，運費 0 → 80，總額 1000 → 1079。
		const result = sampleExpression(shopHandle(), { kind: 'property', property: 'moreCoupon' })
		expect(result)
			.toMatchObject({ status: 'counterexample', inputs: { coupon: '0', items: [{ quantity: '1', unitPrice: '1000' }] }, followUp: { coupon: '1', items: [{ quantity: '1', unitPrice: '1000' }] }, minimal: true })
	})

	it('discards the samples whose follow-up inputs leave their range and counts them', () => {
		const result = sampleExpression(shopHandle(), { kind: 'property', property: 'moreQuantity' })
		expect(result)
			.toMatchObject({ status: 'passed', counts: { samples: 200, unmet: 0, failed: 0, limited: 0 } })
		if (result.status !== 'passed')
			throw new Error('unreachable')
		// 數量已經是 9 的明細加 1 之後超出範圍。
		expect(result.counts.discarded)
			.toBeGreaterThan(10)
		expect(result.counts.checked + result.counts.discarded)
			.toBe(200)
	})

	it('reports the check as not completed when every sample is discarded or misses the assumption', () => {
		expect(sampleExpression(shopHandle(), { kind: 'property', property: 'tooFar' }))
			.toEqual({ status: 'incomplete', reason: 'no-samples', counts: { samples: 200, checked: 0, unmet: 0, discarded: 200, failed: 0, limited: 0 }, diagnostics: [{ code: 'SAMPLE_LIMIT', severity: 'incomplete', path: ['properties', 'tooFar'], message: 'No sample reached the claim: 0 unmet, 200 discarded, 0 failed, 0 over the evaluation limits' }] })
		expect(sampleExpression(shopHandle(), { kind: 'property', property: 'unmet' }, { samples: 50 }))
			.toEqual({ status: 'incomplete', reason: 'no-samples', counts: { samples: 50, checked: 0, unmet: 50, discarded: 0, failed: 0, limited: 0 }, diagnostics: [{ code: 'SAMPLE_LIMIT', severity: 'incomplete', path: ['properties', 'unmet'], message: 'No sample reached the claim: 50 unmet, 0 discarded, 0 failed, 0 over the evaluation limits' }] })
		// 沒有預算也是沒有完成。
		expect(sampleExpression(shopHandle(), 'small', { samples: 0 }))
			.toEqual({ status: 'incomplete', reason: 'no-samples', counts: { samples: 0, checked: 0, unmet: 0, discarded: 0, failed: 0, limited: 0 }, diagnostics: [{ code: 'SAMPLE_LIMIT', severity: 'incomplete', path: ['predicates', 'small'], message: 'No sample reached the claim: 0 unmet, 0 discarded, 0 failed, 0 over the evaluation limits' }] })
		expect(sampleExpression(shopHandle(), { kind: 'range', formula: 'total' }, { samples: 0 }))
			.toMatchObject({ status: 'incomplete', reason: 'no-samples', diagnostics: [{ path: ['formulas', 'total'] }] })
	})

	it('counts the samples that miss the assumption of a claim', () => {
		expect(sampleExpression(shopHandle(), { kind: 'always', predicate: 'small', assume: 'coupled' }))
			.toEqual({ status: 'incomplete', reason: 'no-samples', counts: { samples: 200, checked: 0, unmet: 200, discarded: 0, failed: 0, limited: 0 }, diagnostics: [expect.objectContaining({ code: 'SAMPLE_LIMIT', path: ['predicates', 'small'] })] })
	})
})

/** 局部最小的定義：對反例做任何一步縮小，都不再是反例。 */
function shopSteps(inputs: ExpressionInputs): ExpressionInputs[] {
	const items = inputs.items as { unitPrice: string, quantity: string }[]
	const steps: ExpressionInputs[] = []
	if ('coupon' in inputs && inputs.coupon !== '0')
		steps.push({ ...inputs, coupon: String(Number(inputs.coupon) - 1) })
	items.forEach((item, index) => {
		steps.push({ ...inputs, items: items.filter((_, position) => position !== index) })
		if (item.unitPrice !== '0')
			steps.push({ ...inputs, items: items.map((other, position) => position === index ? { ...other, unitPrice: String(Number(other.unitPrice) - 1) } : other) })
		if (item.quantity !== '1')
			steps.push({ ...inputs, items: items.map((other, position) => position === index ? { ...other, quantity: String(Number(other.quantity) - 1) } : other) })
	})
	return steps
}

describe('counterexamples are shrunk to a local minimum (W-03b3 acceptance 3)', () => {
	it('shrinks a sampled counterexample until no single step keeps it failing', () => {
		for (const seed of ['a', 'b', 'c', 'd', 'e']) {
			const result = sampleExpression(shopHandle(), 'small', { seed })
			expect(result)
				.toMatchObject({ status: 'counterexample', minimal: true })
			if (result.status !== 'counterexample')
				throw new Error('unreachable')
			const fails = (inputs: ExpressionInputs): boolean => {
				const evaluated = evaluateExpression(shopHandle(), inputs, { formulas: [], predicates: ['small'] })
				const small = evaluated.success ? evaluated.predicates.small! : undefined
				return small?.status === 'value' && !small.value
			}
			expect(fails(result.inputs))
				.toBe(true)
			expect(shopSteps(result.inputs)
				.filter(fails))
				.toEqual([])
		}
	})

	it('shrinks a property counterexample the same way', () => {
		const result = sampleExpression(shopHandle(), { kind: 'property', property: 'moreCoupon' }, { seed: 'x' })
		if (result.status !== 'counterexample')
			throw new Error('unreachable')
		const fails = (inputs: ExpressionInputs): boolean => (evaluateExpressionProperty(shopHandle(), 'moreCoupon', inputs) as { outcome: string }).outcome === 'violated'
		expect(fails(result.inputs))
			.toBe(true)
		expect(shopSteps(result.inputs)
			.filter(fails))
			.toEqual([])
	})

	it('stops when the shrinking budget runs out and says the result is not minimal', () => {
		const full = sampleExpression(shopHandle(), 'small', { seed: 'a' })
		const none = sampleExpression(shopHandle(), 'small', { seed: 'a', shrinkSteps: 0 })
		const some = sampleExpression(shopHandle(), 'small', { seed: 'a', shrinkSteps: 3 })
		expect(none)
			.toMatchObject({ status: 'counterexample', minimal: false })
		expect(some)
			.toMatchObject({ status: 'counterexample', minimal: false })
		expect(none)
			.not
			.toEqual(full)
		// 沒有預算時回報的是原本的樣本。
		if (none.status !== 'counterexample' || full.status !== 'counterexample')
			throw new Error('unreachable')
		expect(sampleInputs(shopHandle(), 'small', { seed: 'a' })[none.counts.samples - 1])
			.toEqual(none.inputs)
		expect(none.counts)
			.toEqual(full.counts)
	})
})

/** 縮小的方向：數值往 0（範圍不含 0 時往最靠近 0 的一端），enum 往前面的值，boolean 往 false，list 往短的。 */
const drift: ExpressionDefinition = {
	nouns: {
		x: { type: { type: 'integer' } },
		y: { type: { type: 'integer', min: '10', max: '1000' } },
		z: { type: { type: 'integer', min: '-1000', max: '-5' } },
		tier: { type: { type: 'enum', values: ['a', 'b', 'c'] } },
		flag: { type: { type: 'boolean' } },
		rows: { type: { type: 'list', maxItems: 4, fields: { n: { type: 'integer', min: '0', max: '100' }, on: { type: 'boolean' } } } },
	},
	predicates: {
		calm: { predicate: { op: 'not', args: [{ op: 'all', args: [
			is('lt', noun('x'), int('-20')),
			is('gte', noun('y'), int('30')),
			is('lte', noun('z'), int('-40')),
			is('neq', noun('tier'), { literal: { type: 'enum', value: 'a' } }),
			is('eq', noun('flag'), yes),
			is('gte', { op: 'sum', list: 'rows', of: field('n'), where: is('eq', field('on'), yes) }, int('150')),
		] }] } },
		positive: { predicate: is('lt', noun('x'), int('1000')) },
	},
}
const driftHandle = () => valid(drift)

describe('checkExpression: prove first, sample when the proof cannot finish (W-03b3 acceptance 5)', () => {
	it('returns the proof when there is one and does not sample', () => {
		expect(checkExpression(shopHandle(), 'bounded'))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(checkExpression(shopHandle(), { kind: 'vacuous', property: 'tooFar' }))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('does not report a property as proved when it is proved that no input reaches it (D360, D361)', () => {
		const handle = valid({
			nouns: { x: { type: { type: 'integer', min: '0', max: '10' } } },
			properties: {
				// 第二組輸入一定超出範圍：每一組輸入都被捨棄。
				pushedOut: { followUp: { x: { op: 'add', args: [noun('x'), int('11')] } }, holds: is('eq', noun('x'), int('99')) },
				// 前提不會成立。
				neverAssumed: { assume: is('gt', noun('x'), int('10')), holds: is('eq', noun('x'), int('3')) },
				// 求值一定失敗。
				alwaysFails: { holds: is('eq', { op: 'div', args: [noun('x'), { op: 'sub', args: [noun('x'), noun('x')] }], scale: 0, rounding: 'half-up' }, int('1')) },
				reached: { assume: is('gt', noun('x'), int('5')), holds: is('lte', noun('x'), int('10')) },
			},
		})
		for (const property of ['pushedOut', 'neverAssumed', 'alwaysFails']) {
			// 沒有輸入可以反駁，所以性質本身證得出來；`checkExpression` 不能把它當成證明。
			expect(proveExpression(handle, { kind: 'property', property }))
				.toMatchObject({ status: 'proved' })
			expect(checkExpression(handle, { kind: 'property', property }))
				.toEqual({ status: 'incomplete', reason: 'vacuous', method: expect.stringMatching(/^(interval|linear)$/) })
		}
		expect(sampleExpression(handle, { kind: 'property', property: 'pushedOut' }))
			.toMatchObject({ status: 'incomplete', reason: 'no-samples', counts: { discarded: 200 } })
		expect(checkExpression(handle, { kind: 'property', property: 'reached' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(checkExpression(shopHandle(), { kind: 'property', property: 'tooFar' }))
			.toEqual({ status: 'incomplete', reason: 'vacuous', method: 'linear' })
	})

	it('asks the same question when the property itself cannot be proved and no sample reaches it', () => {
		const handle = valid({
			nouns: { x: { type: { type: 'integer', min: '0', max: '5' } }, y: { type: { type: 'integer', min: '0', max: '5' } } },
			properties: {
				// `holds` 是非線性的，性質證不出來；前提不會成立證得出來。
				neverAssumed: { assume: is('gt', noun('x'), int('10')), holds: is('eq', { op: 'mul', args: [noun('x'), noun('y')] }, { op: 'mul', args: [noun('y'), noun('x')] }) },
				// 前提是非線性的：36 組輸入沒有一組的乘積是 7，但證不出來，只知道樣本都沒走到。
				unknown: { assume: is('eq', { op: 'mul', args: [noun('x'), noun('y')] }, int('7')), holds: is('eq', { op: 'mul', args: [noun('x'), noun('y')] }, int('8')) },
			},
		})
		expect(proveExpression(handle, { kind: 'property', property: 'neverAssumed' }))
			.toMatchObject({ status: 'incomplete', reason: 'nonlinear' })
		expect(checkExpression(handle, { kind: 'property', property: 'neverAssumed' }))
			.toEqual({ status: 'incomplete', reason: 'vacuous', method: 'interval' })
		expect(checkExpression(handle, { kind: 'property', property: 'unknown' }))
			.toMatchObject({ status: 'incomplete', reason: 'no-samples', proof: { reason: 'nonlinear' }, counts: { samples: 200, unmet: 200 }, diagnostics: [{ code: 'SAMPLE_LIMIT' }] })
	})

	it('passes the proof budget to that question too, and keeps the proof when it cannot be answered', () => {
		// 只有 x = 5 走得到：沒有上限時「什麼都檢查不到」有反例，性質是證明。
		const handle = valid({
			nouns: { x: { type: { type: 'integer', min: '0', max: '5' } } },
			predicates: { top: { predicate: is('gte', noun('x'), int('5')) } },
			properties: { onePoint: { assume: { predicate: 'top' }, holds: is('lte', noun('x'), int('5')) } },
		})
		const none = { maxNodes: 0, maxCases: 0, maxWork: 0 }
		expect(proveExpression(handle, { kind: 'vacuous', property: 'onePoint' }))
			.toMatchObject({ status: 'counterexample', inputs: { x: '5' } })
		expect(proveExpression(handle, { kind: 'vacuous', property: 'onePoint' }, { limits: none }))
			.toMatchObject({ status: 'incomplete', reason: 'budget' })
		for (const options of [{}, { limits: none }]) {
			expect(checkExpression(handle, { kind: 'property', property: 'onePoint' }, options))
				.toEqual({ status: 'proved', method: 'interval' })
		}
		// 上限有傳下去：`maxVariables` 是 0 時性質和「什麼都檢查不到」都證不出來，留下抽樣的結果。
		const never = valid({
			nouns: { x: { type: { type: 'integer', min: '0', max: '5' } }, y: { type: { type: 'integer', min: '0', max: '5' } } },
			// 和大於 5 又小於 6：區間分析看不出來，線性整數算術證得出沒有這種輸入。
			properties: { p: { assume: { op: 'all', args: [is('gt', { op: 'add', args: [noun('x'), noun('y')] }, int('5')), is('lt', { op: 'add', args: [noun('x'), noun('y')] }, int('6'))] }, holds: is('eq', noun('x'), noun('y')) } },
		})
		expect(checkExpression(never, { kind: 'property', property: 'p' }))
			.toEqual({ status: 'incomplete', reason: 'vacuous', method: 'linear' })
		expect(checkExpression(never, { kind: 'property', property: 'p' }, { limits: { maxVariables: 0 } }))
			.toMatchObject({ status: 'incomplete', reason: 'no-samples', counts: { unmet: 200 } })
	})

	it('shrinks the counterexample the proof found', () => {
		const result = checkExpression(driftHandle(), 'calm')
		// 六個條件要同時成立：抽樣碰不到，線性整數算術找得到；每個位置都縮到剛好還是反例的那一格。
		expect(result)
			.toMatchObject({ status: 'counterexample', found: 'proof', minimal: true, inputs: { x: '-21', y: '30', z: '-40', tier: 'b', flag: true } })
		if (result.status !== 'counterexample')
			throw new Error('unreachable')
		const rows = result.inputs.rows as { n: string, on: boolean }[]
		expect(rows)
			.toHaveLength(2)
		expect(rows.every(row => row.on))
			.toBe(true)
		expect(rows.reduce((sum, row) => sum + Number(row.n), 0))
			.toBe(150)
		expect(result)
			.not
			.toHaveProperty('counts')
		expect(sampleExpression(driftHandle(), 'calm'))
			.toMatchObject({ status: 'passed' })
		// 往 0 走：上界以內最大的反例是 1000，再小一格就不是。
		expect(checkExpression(driftHandle(), 'positive'))
			.toEqual({ status: 'counterexample', found: 'proof', inputs: { x: '1000' }, minimal: true })
		expect(checkExpression(driftHandle(), 'calm', { shrinkSteps: 2 }))
			.toMatchObject({ status: 'counterexample', found: 'proof', minimal: false })
	})

	it('samples when the claim is outside the fragment and keeps the reason the proof gave', () => {
		const unproved = { reason: 'nonlinear', diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['formulas', 'subtotal', 'expression', 'of'], message: 'Multiplying two operands that both depend on inputs is outside the linear fragment' }] }
		expect(checkExpression(shopHandle(), { kind: 'property', property: 'moreQuantity' }))
			.toMatchObject({ status: 'sampled', proof: unproved, counts: { samples: 200 } })
		expect(checkExpression(shopHandle(), { kind: 'property', property: 'moreCoupon' }))
			.toMatchObject({ status: 'counterexample', found: 'sample', inputs: { coupon: '0', items: [{ quantity: '1', unitPrice: '1000' }] }, minimal: true, counts: { unmet: 0 } })
		expect(checkExpression(shopHandle(), { kind: 'property', property: 'unmet' }, { samples: 20 }))
			.toMatchObject({ status: 'incomplete', reason: 'no-samples', proof: unproved, counts: { samples: 20, unmet: 20 }, diagnostics: [{ code: 'SAMPLE_LIMIT' }] })
		// 除以零是「求值不會失敗」的反例：空的明細。
		expect(checkExpression(shopHandle(), { kind: 'defined', formula: 'average' }))
			.toMatchObject({ status: 'counterexample', found: 'sample', inputs: { items: [] }, minimal: true })
	})

	it('passes the proof budget on and samples when the budget runs out', () => {
		expect(checkExpression(driftHandle(), 'calm', { limits: { maxVariables: 0 } }))
			.toMatchObject({ status: 'sampled', proof: { reason: 'budget', diagnostics: [{ code: 'PROOF_LIMIT' }] }, counts: { samples: 200, checked: 200 } })
		expect(() => checkExpression(driftHandle(), 'calm', { limits: { maxVariables: -1 } }))
			.toThrow(RangeError)
	})
})

describe('evaluation limits under sampling (D395)', () => {
	const squares: ExpressionDefinition = {
		nouns: { n: { type: { type: 'integer', min: '0', max: '999999' } }, rows: { type: { type: 'list', fields: { on: { type: 'boolean' } } } } },
		formulas: {
			square: { type: { type: 'integer', min: '0' }, expression: { op: 'mul', args: [noun('n'), noun('n')] } },
			zero: { type: { type: 'integer', min: '0', max: '0' }, expression: { op: 'sub', args: [{ op: 'mul', args: [noun('n'), noun('n')] }, { op: 'mul', args: [noun('n'), noun('n')] }] } },
		},
		predicates: { nonNegative: { predicate: is('gte', ref('square'), int('0')) }, fewRows: { predicate: is('lte', { op: 'sum', list: 'rows', of: int('1') }, int('2')) } },
	}
	const handle = () => valid(squares, { maxDigits: 8, maxListItems: 2 })

	it('does not call a "never fails" claim passed when a sample ran over the limits', () => {
		const limit = { code: 'EVALUATION_LIMIT', severity: 'incomplete', path: ['formulas', 'square', 'expression'], message: 'A value has more than 8 digits' }
		const result = sampleExpression(handle(), { kind: 'defined', formula: 'square' })
		expect(result)
			.toMatchObject({ status: 'incomplete', reason: 'limit', diagnostics: [limit], counts: { samples: 200, unmet: 0, discarded: 0, failed: 0 } })
		if (result.status !== 'incomplete')
			throw new Error('unreachable')
		expect(result.counts!.limited)
			.toBeGreaterThan(0)
		expect(result.counts!.checked + result.counts!.limited)
			.toBe(200)
		// 證明不把位數上限算進去（D395）：區間分析證得出平方不會低於 0。
		expect(checkExpression(handle(), { kind: 'defined', formula: 'square' }))
			.toEqual({ status: 'proved', method: 'interval' })
		// 證不出來的主張才會抽樣，抽樣碰到上限就是沒有完成。
		expect(checkExpression(handle(), { kind: 'defined', formula: 'zero' }))
			.toMatchObject({ status: 'incomplete', reason: 'limit', proof: { reason: 'nonlinear' }, diagnostics: [{ code: 'EVALUATION_LIMIT', path: ['formulas', 'zero', 'expression', 'args', 0] }] })
	})

	it('only counts those samples for the other kinds of claim', () => {
		const result = sampleExpression(handle(), 'nonNegative')
		expect(result)
			.toMatchObject({ status: 'passed', counts: { samples: 200 } })
		expect(result.status === 'passed' && result.counts.limited > 0 && result.counts.checked > 0)
			.toBe(true)
	})

	it('keeps generated lists within the evaluation limit', () => {
		expect(sampleExpression(handle(), 'fewRows'))
			.toEqual({ status: 'passed', counts: { samples: 200, checked: 200, unmet: 0, discarded: 0, failed: 0, limited: 0 } })
	})
})

// 先用一部分的預算證明、再抽樣（2c-1）：抽樣沒有反例時一定用完整的預算再證，不管第一輪回報的原因是什麼。
describe('proving with the whole budget after sampling', () => {
	const integer = (max: string) => ({ type: 'integer', min: '0', max })
	/** 七個欄位的值只有六種，一定有兩個相同；少比 `f3`、`f6` 這一對時，反例很少，抽樣碰不到。 */
	const pigeons = (count: number, read: (name: string) => ExpressionNode, left?: string): ExpressionPredicate[] => Array.from({ length: count }, (_, i) => i)
		.flatMap(i => Array.from({ length: count - i - 1 }, (_, j) => [i, i + j + 1] as const))
		.filter(([i, j]) => `${i}${j}` !== left)
		.map(([i, j]) => is('eq', read(`f${i}`), read(`f${j}`)))
	const birds = (count: number, holes: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, { type: 'integer', min: '1', max: String(holes) }]))
	const times = (factor: string, value: ExpressionNode): ExpressionNode => ({ op: 'mul', args: [int(factor), value] })
	const rare = (read: (name: string) => ExpressionNode) => is('neq', { op: 'add', args: [times('7', read('u')), times('11', read('v'))] }, int('48611'))
	const hard = (read: (name: string) => ExpressionNode): ExpressionPredicate[] => [...pigeons(7, read, '36'), rare(read)]
	const scalars = { ...birds(7, 6), u: integer('100000'), v: integer('100000') }

	it('keeps the size and the counterexample of a list without a limit', () => {
		const list = (fields: object, args: ExpressionPredicate[]) => valid({ nouns: { l: { type: { type: 'list', fields } } }, predicates: { q: { predicate: { op: 'forall', list: 'l', holds: { op: 'any', args } } } } })
		expect(checkExpression(list(birds(6, 5), pigeons(6, field)), { kind: 'always', predicate: 'q' }))
			.toMatchObject({ status: 'sampled', bounded: { size: 2 } })
		expect(checkExpression(list(scalars, hard(field)), { kind: 'always', predicate: 'q' }))
			.toMatchObject({ status: 'counterexample', found: 'proof', inputs: { l: [expect.anything()] } })
	})

	it('keeps the counterexample when another part of the claim stops for another reason', () => {
		const nouns = Object.fromEntries(Object.entries({ ...scalars, x: integer('5'), opt: { type: 'integer', optional: true } })
			.map(([name, type]) => [name, { type }]))
		const handle = valid({
			nouns,
			formulas: { lim: { type: { type: 'integer', max: '3' }, expression: noun('x') } },
			properties: { p: { assume: { op: 'any', args: [...hard(noun), is('lte', noun('opt'), int('5'))] }, followUp: { x: noun('x') }, holds: is('gte', ref('lim'), int('0')) } },
		})
		const result = checkExpression(handle, { kind: 'given', property: 'p' })
		expect(result)
			.toMatchObject({ status: 'counterexample', found: 'proof' })
		expect(result.status === 'counterexample' ? result.inputs.opt : 'none')
			.toBeNull()
	})
})

describe('claims whose premise almost never holds (D526)', () => {
	const and = (...args: ExpressionPredicate[]): ExpressionPredicate => ({ op: 'all', args })
	/** 平方讓證明層做不完，結論要靠抽樣。 */
	const squared = (name: string): ExpressionNode => ({ op: 'mul', args: [noun(name), noun(name)] })
	const claim = { kind: 'always', predicate: 'holds', assume: 'premise' } as const
	const whole = { type: { type: 'integer', min: '0', max: '100000' } } as const
	const scalar = (premise: ExpressionPredicate, holds: ExpressionPredicate) => valid({ nouns: { a: whole, b: whole, c: whole }, predicates: { premise: { predicate: premise }, holds: { predicate: holds } } })
	const near = and(is('eq', noun('a'), noun('b')), is('gt', noun('a'), int('70')), is('lt', noun('c'), noun('a')))

	it('starts from inputs that satisfy the premise and changes them', () => {
		const result = sampleExpression(scalar(near, is('gte', squared('a'), noun('a'))), claim)
		expect(result)
			.toMatchObject({ status: 'passed' })
		expect(result.counts!.checked)
			.toBeGreaterThanOrEqual(DEFAULT_EXPRESSION_SAMPLING.samples / 4)
		// 每個樣本都只算一次。
		const { samples, checked, unmet, discarded, failed, limited } = result.counts!
		expect(checked + unmet + discarded + failed + limited)
			.toBe(samples)
	})

	it('finds the counterexample that sampling the ranges alone does not reach', () => {
		const row = { type: { type: 'list', maxItems: 6, fields: { room: whole.type, at: whole.type } } } as const
		const handle = valid({ nouns: { rows: row, room: whole, at: whole, off: { type: { type: 'boolean' } } }, predicates: {
			premise: { predicate: and(
				is('gte', { op: 'sum', list: 'rows', of: int('1'), where: and(is('eq', field('room'), noun('room')), is('eq', field('at'), noun('at'))) }, int('1')),
				is('gt', noun('at'), int('1000')),
				is('eq', noun('room'), int('4321')),
			) },
			holds: { predicate: { op: 'any', args: [is('neq', noun('off'), yes), is('lt', squared('at'), int('0'))] } },
		} })
		const result = sampleExpression(handle, claim)
		expect(result)
			.toMatchObject({ status: 'counterexample', inputs: { off: true, room: '4321', rows: [{ room: '4321' }] } })
		expect(evaluateExpression(handle, result.status === 'counterexample' ? result.inputs : {}))
			.toMatchObject({ success: true, predicates: { premise: { value: true }, holds: { value: false } } })
	})

	it('gives the same result every time', () => {
		const handle = () => scalar(near, is('gte', squared('a'), noun('a')))
		expect(sampleExpression(handle(), claim))
			.toEqual(sampleExpression(handle(), claim))
	})

	it('does not pass on fewer inputs than the minimum, and says how many there were', () => {
		// 前提也是平方：證明層找不到起點，也問不出還有沒有別種。
		const handle = scalar(and(is('eq', squared('a'), int('0')), is('eq', squared('b'), int('0')), is('lt', squared('c'), int('4'))), is('gte', squared('a'), noun('a')))
		const result = sampleExpression(handle, claim)
		expect(result)
			.toMatchObject({ status: 'incomplete', reason: 'few-samples', diagnostics: [{ code: 'SAMPLE_LIMIT', severity: 'incomplete' }] })
		if (result.status !== 'incomplete')
			throw new Error('unreachable')
		expect(result.distinct)
			.toBeLessThan(MIN_CHECKED_SAMPLES)
		expect(result.diagnostics[0]!.message)
			.toContain(`Only ${result.distinct} different input(s)`)
		expect(checkExpression(handle, claim))
			.toMatchObject({ status: 'incomplete', reason: 'few-samples', distinct: result.distinct, proof: { reason: 'nonlinear' } })
	})

	it.each([1, 3, MIN_CHECKED_SAMPLES - 1])('passes when only %i inputs satisfy the premise and all of them were checked', (count) => {
		const only = and(is('gte', noun('a'), int('54321')), is('lt', noun('a'), int(String(54321 + count))), is('eq', noun('b'), int('7')), is('eq', noun('c'), int('8')))
		const result = sampleExpression(scalar(only, is('gte', squared('a'), noun('a'))), claim)
		expect(result)
			.toMatchObject({ status: 'passed', exhausted: true })
		expect(result.counts!.checked)
			.toBeGreaterThanOrEqual(count)
		// 最後一種不成立時一定找得到。
		expect(sampleExpression(scalar(only, is('neq', squared('a'), int(String((54321 + count - 1) ** 2)))), claim))
			.toMatchObject({ status: 'counterexample', inputs: { a: String(54321 + count - 1) } })
	})

	it('checks every input when the types allow only a few, so that it knows when there are no others', () => {
		// 平方：證明層問不出還有沒有別種。
		const small = { type: { type: 'integer', min: '0', max: '499' } } as const
		const flag = { type: { type: 'boolean', optional: true } } as const
		const handle = (holds: unknown, nouns: Readonly<Record<string, unknown>> = {}) => valid({ nouns: { a: small, on: flag, ...nouns }, predicates: { premise: { predicate: and(is('gte', squared('a'), int('245025')), is('eq', noun('on'), { literal: { type: 'boolean', value: true } })) }, holds: { predicate: holds as never } } })
		const result = sampleExpression(handle(is('gte', squared('a'), noun('a'))), claim)
		expect(result)
			.toMatchObject({ status: 'passed', exhausted: true, distinct: 5 })
		for (const a of [495, 496, 497, 498, 499]) {
			expect(sampleExpression(handle(is('neq', squared('a'), int(String(a ** 2)))), claim))
				.toMatchObject({ status: 'counterexample', inputs: { a: String(a), on: true } })
		}
		// 多讀一個沒有上限的就列不完。
		expect(sampleExpression(handle(is('gte', { op: 'add', args: [squared('a'), noun('n')] }, noun('a')), { n: { type: { type: 'integer', min: '0' } } }), claim))
			.not.toHaveProperty('exhausted')
	})

	it('does not call it all of them when the claim has no answer for one of the inputs', () => {
		// a 是 3 時除以 0：前提成立，卻檢查不到。
		const handle = valid({ nouns: { a: { type: { type: 'integer', min: '0', max: '499' } } }, predicates: {
			premise: { predicate: is('lte', squared('a'), int('16')) },
			holds: { predicate: is('gte', { op: 'div', args: [int('16'), { op: 'sub', args: [squared('a'), int('9')] }], scale: 0, rounding: 'down' }, int('-100')) },
		} })
		expect(sampleExpression(handle, claim))
			.toMatchObject({ status: 'incomplete', reason: 'few-samples', distinct: 4 })
	})

	it('says that no input satisfies the premise only when it tried every one', () => {
		const small = { type: { type: 'integer', min: '0', max: '499' } } as const
		const never = (premise: unknown, nouns: Readonly<Record<string, unknown>> = {}) => sampleExpression(valid({ nouns: { a: small, ...nouns }, predicates: { premise: { predicate: premise }, holds: { predicate: is('gte', noun('a'), int('0')) } } }), claim)
		// 沒有整數的平方是 3。
		expect(never(is('eq', squared('a'), int('3'))))
			.toMatchObject({ status: 'incomplete', reason: 'no-samples', exhausted: true })
		// 前提求不出值的輸入也是不符合：這裡永遠除以 0。
		expect(never(is('eq', { op: 'div', args: [int('6'), { op: 'sub', args: [noun('a'), noun('a')] }], scale: 0, rounding: 'down' }, int('3'))))
			.toMatchObject({ status: 'incomplete', reason: 'no-samples', exhausted: true })
		// 只有一種符合，抽樣沒碰到也不能說沒有。
		for (const a of [317, 318, 319]) {
			expect(never(is('eq', squared('a'), int(String(a ** 2)))))
				.not.toMatchObject({ status: 'incomplete', exhausted: true })
		}
		// 多讀一個沒有上限的就列不完。
		expect(never(is('eq', { op: 'mul', args: [squared('a'), noun('n')] }, int('-3')), { n: { type: { type: 'integer', min: '0' } } }))
			.not.toHaveProperty('exhausted')
	})

	it('lists every value a position accepts, including no value', () => {
		const space: Space = [
			['a', { kind: 'number', scale: 1, min: -1n, max: 1n, pool: [] }],
			['on', { kind: 'boolean', optional: true }],
			['some', { kind: 'set', values: ['x', 'y'] }],
			['tier', { kind: 'enum', values: ['p', 'q'], within: 'on' }],
		]
		const every = everySample(space, 1000)!
		expect(new Set(every.map(sample => JSON.stringify([...sample].map(([, cell]) => typeof cell === 'bigint' ? String(cell) : cell)))).size)
			.toBe(3 * 3 * 4 * 3)
		expect(every)
			.toHaveLength(108)
		expect(everySample(space, 107))
			.toBeUndefined()
		for (const open of [{ kind: 'number', scale: 0, min: 0n, pool: [] }, { kind: 'text', pool: ['a'], first: [] }, { kind: 'list', fields: [], cap: 1, refs: [] }] as const) {
			expect(everySample([['n', open]], 1000))
				.toBeUndefined()
		}
	})

	it('does not call it all of them when there are more than the minimum', () => {
		const some = and(is('gte', noun('a'), int('54321')), is('lt', noun('a'), int(String(54321 + MIN_CHECKED_SAMPLES))), is('eq', noun('b'), int('7')), is('eq', noun('c'), int('8')))
		const result = sampleExpression(scalar(some, is('gte', squared('a'), noun('a'))), claim)
		expect(result.status)
			.toBe('passed')
		expect(result)
			.not.toHaveProperty('exhausted')
	})

	it('tells a missing value apart when it lists the inputs that satisfy the premise', () => {
		const handle = valid({ nouns: { a: { type: { type: 'integer', min: '0', max: '9', optional: true } }, tier: { type: { type: 'enum', values: ['x', 'y'] } }, n: whole }, predicates: {
			premise: { predicate: and({ op: 'not', args: [{ op: 'isPresent', args: [noun('a')] }] }, is('eq', noun('n'), int('77'))) },
			holds: { predicate: is('gte', squared('n'), noun('n')) },
			used: { predicate: { op: 'any', args: [is('gte', squared('n'), noun('n')), is('eq', noun('tier'), { literal: { type: 'enum', value: 'x' } })] } },
		} })
		expect(sampleExpression(handle, claim))
			.toMatchObject({ status: 'passed', exhausted: true })
		expect(sampleExpression(handle, { ...claim, predicate: 'used' }))
			.toMatchObject({ status: 'passed', exhausted: true })
	})

	it('keeps the size it proved no matter how many samples reach the premise', () => {
		const count = { op: 'sum', list: 'rows', of: int('1') } as const
		const total = { op: 'sum', list: 'rows', of: field('n') } as const
		const handle = valid({ nouns: { rows: { type: { type: 'list', fields: { n: whole.type } } }, m: whole }, predicates: {
			premise: { predicate: and(is('eq', total, int('54321')), is('eq', noun('m'), int('777')), is('gt', count, int('0'))) },
			holds: { predicate: is('lt', { ...total, where: is('gt', field('n'), noun('m')) }, int('54322')) },
		} })
		// 只看抽樣是太少；讀到清單的不問還有沒有別種。
		expect(sampleExpression(handle, claim))
			.toMatchObject({ status: 'incomplete', reason: 'few-samples' })
		const result = checkExpression(handle, claim, { limits: { maxNodes: 200 } })
		expect(result)
			.toMatchObject({ status: 'sampled', proof: { reason: 'unbounded-list' } })
		expect(result.status === 'sampled' && result.bounded!.size)
			.toBeGreaterThan(1)
		expect(result.status === 'sampled' && result.bounded!.unreached)
			.toBe(undefined)
	})

	it('does not keep a size that never meets the premise', () => {
		const rows = { type: { type: 'list', fields: { n: whole.type } } } as const
		const count = { op: 'count', list: 'rows' } as const
		const total = { op: 'sum', list: 'rows', of: field('n') } as const
		const handle = valid({ nouns: { rows, m: whole }, predicates: {
			// 60 筆以上才成立：抽樣和做得完的大小都碰不到。
			premise: { predicate: and(is('gte', count, int('60')), is('eq', noun('m'), int('777'))) },
			holds: { predicate: is('lt', { ...total, where: is('gt', field('n'), noun('m')) }, int('54322')) },
		} })
		const result = checkExpression(handle, claim, { limits: { maxNodes: 200 } })
		expect(result)
			.toMatchObject({ status: 'incomplete', bounded: { size: expect.any(Number), unreached: 'premise' } })
	})
})
