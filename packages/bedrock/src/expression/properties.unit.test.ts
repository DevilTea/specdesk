// 撰寫的性質（W-03b3 驗收 4、D361）：`assume`、`followUp`（包括 list 的 `map`）、`holds` 和 `run` 的形狀、型別檢查和求值。
import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate, ExpressionProperty } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression, getExpressionComparisons, getExpressionDependencies } from './definition'
import { evaluateExpression, evaluateExpressionProperty } from './evaluation'
import { checkExpressionShape } from './shape'

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const money = (value: string): ExpressionNode => ({ literal: { type: 'money', currency: 'TWD', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const ref = (name: string): ExpressionNode => ({ formula: name })
const after = (name: string): ExpressionNode => ({ formula: name, run: 'followUp' })
const field = (name: string): ExpressionNode => ({ field: name })
const is = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const twd = (range: { min?: string, max?: string } = {}) => ({ type: 'money' as const, currency: 'TWD', scale: 0, ...range })

/** 設計第三版 §2.8 的訂單：折扣後滿 1000 免運，否則運費 80。 */
function shop(properties: Record<string, ExpressionProperty>): ExpressionDefinition {
	return {
		nouns: {
			items: { type: { type: 'list', maxItems: 3, fields: { unitPrice: twd({ min: '0', max: '5000' }), quantity: { type: 'integer', min: '1', max: '9' } } } },
			coupon: { type: twd({ min: '0', max: '500' }) },
			tier: { type: { type: 'enum', values: ['basic', 'gold'] } },
		},
		formulas: {
			subtotal: { type: twd({ min: '0' }), expression: { op: 'sum', list: 'items', of: { op: 'mul', args: [field('unitPrice'), field('quantity')] } } },
			discounted: { type: twd({ min: '0' }), expression: { op: 'max', args: [{ op: 'sub', args: [ref('subtotal'), noun('coupon')] }, money('0')] } },
			shipping: { type: twd({ min: '0', max: '80' }), expression: { op: 'if', condition: is('gte', ref('discounted'), money('1000')), then: money('0'), else: money('80') } },
			total: { type: twd({ min: '0' }), expression: { op: 'add', args: [ref('discounted'), ref('shipping')] } },
		},
		predicates: {
			freeShipping: { predicate: is('eq', ref('shipping'), money('0')) },
		},
		properties,
	}
}

const moreCoupon: ExpressionProperty = {
	followUp: { coupon: { op: 'add', args: [noun('coupon'), money('1')] } },
	holds: is('lte', after('total'), ref('total')),
}
const zeroCoupon: ExpressionProperty = {
	assume: is('eq', noun('coupon'), money('0')),
	holds: is('eq', ref('discounted'), ref('subtotal')),
}
const moreQuantity: ExpressionProperty = {
	followUp: { items: { op: 'map', set: { quantity: { op: 'add', args: [field('quantity'), int('1')] } } } },
	holds: is('gte', after('subtotal'), ref('subtotal')),
}

function valid(definition: unknown) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

function codes(definition: unknown): string[] {
	const result = defineExpression(definition)
	return result.diagnostics.map(item => `${item.code} ${item.path.join('/')}`)
}

describe('authored properties: evaluation', () => {
	const handle = () => valid(shop({ moreCoupon, zeroCoupon, moreQuantity }))
	const items = [{ unitPrice: '1000', quantity: '1' }]

	it('evaluates holds on the source inputs when there is no followUp', () => {
		expect(evaluateExpressionProperty(handle(), 'zeroCoupon', { items, coupon: '0' }))
			.toEqual({ success: true, outcome: 'holds' })
		expect(evaluateExpressionProperty(handle(), 'zeroCoupon', { items, coupon: '1' }))
			.toEqual({ success: true, outcome: 'unmet' })
	})

	it('computes the follow-up inputs from the source inputs and reads them with run', () => {
		// 設計第三版的例子：小計 1000、折價券 0 → 1，折扣後 1000 → 999，運費 0 → 80，總額 1000 → 1079。
		expect(evaluateExpressionProperty(handle(), 'moreCoupon', { items, coupon: '0' }))
			.toEqual({ success: true, outcome: 'violated', followUp: { items, coupon: '1' } })
		expect(evaluateExpressionProperty(handle(), 'moreCoupon', { items, coupon: '1' }))
			.toEqual({ success: true, outcome: 'holds', followUp: { items, coupon: '2' } })
		expect(evaluateExpression(handle(), { items, coupon: '1' }, { formulas: ['total'] }))
			.toMatchObject({ formulas: { total: { status: 'value', value: { value: '1079' } } } })
	})

	it('maps every item of a list and copies the fields that are not set', () => {
		const two = [{ unitPrice: '10', quantity: '1' }, { unitPrice: '20', quantity: '8' }]
		expect(evaluateExpressionProperty(handle(), 'moreQuantity', { items: two }))
			.toEqual({ success: true, outcome: 'holds', followUp: { items: [{ unitPrice: '10', quantity: '2' }, { unitPrice: '20', quantity: '9' }] } })
		expect(evaluateExpressionProperty(handle(), 'moreQuantity', { items: [] }))
			.toEqual({ success: true, outcome: 'holds', followUp: { items: [] } })
	})

	it('discards the sample when a follow-up value leaves the range of its noun or field', () => {
		expect(evaluateExpressionProperty(handle(), 'moreCoupon', { items, coupon: '500' }))
			.toEqual({ success: true, outcome: 'discarded', diagnostic: { code: 'INPUT_OUT_OF_RANGE', severity: 'error', path: ['properties', 'moreCoupon', 'followUp', 'coupon'], message: 'The follow-up value is outside the range of its type' } })
		expect(evaluateExpressionProperty(handle(), 'moreQuantity', { items: [{ unitPrice: '10', quantity: '1' }, { unitPrice: '20', quantity: '9' }] }))
			.toMatchObject({ outcome: 'discarded', diagnostic: { code: 'INPUT_OUT_OF_RANGE', path: ['properties', 'moreQuantity', 'followUp', 'items', 1, 'quantity'] } })
	})

	it('reports a failed evaluation in either run and keeps the follow-up inputs it had computed', () => {
		const failing = valid(shop({
			sourceFails: { assume: is('gt', { op: 'div', args: [money('1'), noun('coupon')], scale: 0, rounding: 'down' }, int('0')), holds: is('eq', noun('coupon'), noun('coupon')) },
			followUpFails: { followUp: { coupon: { op: 'div', args: [money('1'), { op: 'sum', list: 'items', of: field('quantity') }], scale: 0, rounding: 'down' } }, holds: is('eq', noun('coupon'), noun('coupon')) },
			holdsFails: { followUp: { coupon: { op: 'sub', args: [noun('coupon'), money('1')] } }, holds: is('gt', { op: 'div', args: [money('1'), { noun: 'coupon', run: 'followUp' }], scale: 0, rounding: 'down' }, int('0')) },
		}))
		expect(evaluateExpressionProperty(failing, 'sourceFails', { coupon: '0' }))
			.toMatchObject({ success: true, outcome: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO', path: ['properties', 'sourceFails', 'assume', 'args', 0] } })
		expect(evaluateExpressionProperty(failing, 'followUpFails', { items: [], coupon: '0' }))
			.toMatchObject({ success: true, outcome: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO', path: ['properties', 'followUpFails', 'followUp', 'coupon'] } })
		expect(evaluateExpressionProperty(failing, 'followUpFails', { items: [], coupon: '0' }))
			.not
			.toHaveProperty('followUp')
		expect(evaluateExpressionProperty(failing, 'holdsFails', { coupon: '1' }))
			.toEqual({ success: true, outcome: 'failed', diagnostic: expect.objectContaining({ code: 'DIVISION_BY_ZERO' }), followUp: { coupon: '0' } })
	})

	it('reads a noun, a formula and a named predicate from the follow-up run, also inside sum', () => {
		const mixed = valid(shop({
			nounRun: { followUp: { coupon: { op: 'add', args: [noun('coupon'), money('5')] } }, holds: is('gt', { noun: 'coupon', run: 'followUp' }, noun('coupon')) },
			predicateRun: { followUp: { coupon: money('0') }, holds: { op: 'any', args: [{ op: 'not', args: [{ predicate: 'freeShipping' }] }, { predicate: 'freeShipping', run: 'followUp' }] } },
			insideSum: { followUp: { coupon: money('7') }, holds: is('eq', { op: 'sum', list: 'items', of: { noun: 'coupon', run: 'followUp' } }, { op: 'mul', args: [money('7'), { op: 'sum', list: 'items', of: int('1') }] }) },
			keepsEnum: { followUp: { tier: { literal: { type: 'enum', value: 'gold' } } }, holds: is('eq', { noun: 'tier', run: 'followUp' }, { literal: { type: 'enum', value: 'gold' } }) },
		}))
		expect(evaluateExpressionProperty(mixed, 'nounRun', { coupon: '3' }))
			.toEqual({ success: true, outcome: 'holds', followUp: { coupon: '8' } })
		// 來源免運（折價券 100、小計 1100），第二組沒有折價券也免運。
		expect(evaluateExpressionProperty(mixed, 'predicateRun', { items: [{ unitPrice: '1100', quantity: '1' }], coupon: '100' }))
			.toMatchObject({ outcome: 'holds' })
		expect(evaluateExpressionProperty(mixed, 'insideSum', { items: [...items, ...items], coupon: '0' }))
			.toMatchObject({ outcome: 'holds' })
		expect(evaluateExpressionProperty(mixed, 'keepsEnum', { tier: 'basic' }))
			.toEqual({ success: true, outcome: 'holds', followUp: { tier: 'gold' } })
	})

	it('needs exactly the nouns the property uses and rejects bad queries', () => {
		expect(evaluateExpressionProperty(handle(), 'zeroCoupon', { coupon: '0' }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_MISSING', path: ['items'] }] })
		expect(evaluateExpressionProperty(handle(), 'moreCoupon', { items, coupon: '0', tier: 'gold' }))
			.toMatchObject({ success: true, outcome: 'violated', followUp: { tier: 'gold' } })
		expect(evaluateExpressionProperty(handle(), 'missing', {}))
			.toEqual({ success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['properties', 'missing'], message: 'Unknown property "missing"' }] })
		expect(evaluateExpressionProperty(handle(), 7 as unknown as string, {}))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID', path: ['properties', '7'] }] })
		expect(evaluateExpressionProperty({} as never, 'zeroCoupon', {}))
			.toMatchObject({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED' }] })
	})
})

describe('authored properties: definition', () => {
	it('keeps properties out of the dependency graph and the comparison sites', () => {
		const handle = valid(shop({ moreCoupon, zeroCoupon }))
		const plain = valid(shop({}))
		expect(getExpressionDependencies(handle))
			.toEqual(getExpressionDependencies(plain))
		expect(getExpressionComparisons(handle))
			.toEqual(getExpressionComparisons(plain))
	})

	it('rejects run outside the holds of a property that has followUp', () => {
		expect(codes(shop({ bad: { holds: is('lte', after('total'), ref('total')) } })))
			.toEqual(['SHAPE_INVALID properties/bad/holds/args/0/run'])
		expect(codes(shop({ bad: { assume: { predicate: 'freeShipping', run: 'followUp' }, followUp: {}, holds: is('eq', ref('total'), ref('total')) } })))
			.toEqual(['SHAPE_INVALID properties/bad/assume/run'])
		expect(codes(shop({ bad: { followUp: { coupon: { noun: 'coupon', run: 'followUp' } }, holds: is('eq', ref('total'), ref('total')) } })))
			.toEqual(['SHAPE_INVALID properties/bad/followUp/coupon/run'])
		expect(codes({ ...shop({}), formulas: { again: { type: twd(), expression: after('total') } } }))
			.toEqual(['SHAPE_INVALID formulas/again/expression/run'])
		expect(codes(shop({ bad: { followUp: {}, holds: is('lte', { formula: 'total', run: 'source' } as never, ref('total')) } })))
			.toEqual(['SHAPE_INVALID properties/bad/holds/args/0/run'])
		expect(checkExpressionShape({ predicate: 'p', run: 'followUp' }, 'predicate').valid)
			.toBe(false)
		expect(checkExpressionShape({ field: 'quantity', run: 'followUp' }, 'expression').valid)
			.toBe(false)
	})

	it('rejects malformed properties', () => {
		expect(codes(shop({ Bad: zeroCoupon })))
			.toEqual(['NAME_INVALID properties/Bad'])
		expect(codes({ ...shop({}), properties: [] }))
			.toEqual(['SHAPE_INVALID '])
		for (const bad of [{}, { holds: zeroCoupon.holds, title: 'x' }, { holds: zeroCoupon.holds, description: 1 }, { holds: zeroCoupon.holds, followUp: [] }, 'x']) {
			expect(codes(shop({ bad: bad as never })))
				.toEqual(['SHAPE_INVALID properties/bad'])
		}
		expect(codes(shop({ bad: { followUp: { items: { op: 'map', set: {} } }, holds: zeroCoupon.holds } })))
			.toEqual(['SHAPE_INVALID properties/bad/followUp/items'])
		expect(codes(shop({ bad: { followUp: { items: { op: 'map', set: { quantity: int('1') }, extra: 1 } as never }, holds: zeroCoupon.holds } })))
			.toEqual(['SHAPE_INVALID properties/bad/followUp/items'])
		expect(codes(shop({ bad: { followUp: { items: { op: 'map', set: [] } as never }, holds: zeroCoupon.holds } })))
			.toEqual(['SHAPE_INVALID properties/bad/followUp/items'])
		// map 的運算式在明細裡：可以用 field；再包 sum 時要說讀的是哪一筆。
		expect(codes(shop({ bad: { followUp: { items: { op: 'map', set: { quantity: { op: 'sum', list: 'items', of: field('quantity') } } } }, holds: zeroCoupon.holds } })))
			.toEqual(['UNKNOWN_ITEM properties/bad/followUp/items/set/quantity/of'])
		expect(codes(shop({ bad: { followUp: { coupon: field('quantity') }, holds: zeroCoupon.holds } })))
			.toEqual(['FIELD_OUTSIDE_LIST properties/bad/followUp/coupon'])
		expect(codes(shop({ good: { ...zeroCoupon, description: 'ok' } })))
			.toEqual([])
	})

	it('type-checks assume, followUp and holds', () => {
		const holds = zeroCoupon.holds
		expect(codes(shop({ bad: { followUp: { nobody: money('1') }, holds } })))
			.toEqual(['UNKNOWN_NOUN properties/bad/followUp/nobody'])
		expect(codes(shop({ bad: { followUp: { items: money('1') }, holds } })))
			.toEqual(['TYPE_MISMATCH properties/bad/followUp/items'])
		expect(codes(shop({ bad: { followUp: { coupon: { op: 'map', set: { quantity: int('1') } } }, holds } })))
			.toEqual(['TYPE_MISMATCH properties/bad/followUp/coupon'])
		expect(codes(shop({ bad: { followUp: { items: { op: 'map', set: { weight: int('1') } } }, holds } })))
			.toEqual(['UNKNOWN_FIELD properties/bad/followUp/items/set/weight'])
		// 值要放得進名詞或欄位的型別：種類、幣別和小數位數。
		expect(codes(shop({ bad: { followUp: { coupon: int('1') }, holds } })))
			.toEqual(['CURRENCY_MISMATCH properties/bad/followUp/coupon'])
		expect(defineExpression(shop({ bad: { followUp: { coupon: { literal: { type: 'money', currency: 'TWD', value: '0.5' } } }, holds } })).diagnostics)
			.toMatchObject([{ code: 'SCALE_MISMATCH', message: 'The expression has 1 fraction digits but the noun declares 0; use round' }])
		expect(defineExpression(shop({ bad: { followUp: { items: { op: 'map', set: { quantity: { literal: { type: 'decimal', value: '1.5' } } } } }, holds } })).diagnostics)
			.toMatchObject([{ code: 'TYPE_MISMATCH', path: ['properties', 'bad', 'followUp', 'items', 'set', 'quantity'] }])
		expect(defineExpression(shop({ bad: { followUp: { tier: { literal: { type: 'boolean', value: true } } }, holds } })).diagnostics)
			.toMatchObject([{ code: 'TYPE_MISMATCH', message: 'The expression is boolean but the noun declares enum' }])
		expect(codes(shop({ bad: { assume: is('eq', noun('nobody'), money('0')), holds: is('eq', ref('nothing'), money('0')) } })))
			.toEqual(['UNKNOWN_NOUN properties/bad/assume/args/0', 'UNKNOWN_FORMULA properties/bad/holds/args/0'])
		expect(codes(shop({ bad: { holds: { predicate: 'nothing' } } })))
			.toEqual(['UNKNOWN_PREDICATE properties/bad/holds'])
	})

	it('does not check properties while a reference cycle is reported', () => {
		const cyclic = { ...shop({ bad: { holds: is('eq', ref('loop'), noun('nobody')) } }), formulas: { loop: { type: twd(), expression: ref('loop') } }, predicates: {} }
		expect(codes(cyclic))
			.toEqual(['REFERENCE_CYCLE formulas/loop'])
	})
})
