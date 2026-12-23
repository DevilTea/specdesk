import type { ExpressionDefinition, ExpressionNode } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { defineExpression, getExpressionDependencies } from './definition'
import { evaluateExpression } from './evaluation'
import { proveExpression } from './proof'
import { DEFAULT_EXPRESSION_LIMITS } from './shape'

const money = (value: string): ExpressionNode => ({ literal: { type: 'money', currency: 'TWD', value } })

/** 訂單付款的公式：總額只定義一次，付款檢查引用同一個總額。 */
const order: ExpressionDefinition = {
	nouns: {
		items: { type: { type: 'list', fields: { unitPrice: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, quantity: { type: 'integer', min: '1' } }, maxItems: 100 } },
		coupon: { type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } },
		paymentAmount: { type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } },
		paymentMethod: { type: { type: 'enum', values: ['card', 'cashOnDelivery'] } },
	},
	formulas: {
		subtotal: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sum', list: 'items', of: { op: 'mul', args: [{ field: 'unitPrice' }, { field: 'quantity' }] } } },
		discounted: { type: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, expression: { op: 'max', args: [money('0'), { op: 'sub', args: [{ formula: 'subtotal' }, { noun: 'coupon' }] }] } },
		shipping: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'if', condition: { op: 'gte', args: [{ formula: 'discounted' }, money('1000')] }, then: money('0'), else: money('80') } },
		total: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'add', args: [{ formula: 'discounted' }, { formula: 'shipping' }] } },
	},
	predicates: {
		amountMatchesTotal: { predicate: { op: 'eq', args: [{ noun: 'paymentAmount' }, { formula: 'total' }] } },
		couponWithinSubtotal: { predicate: { op: 'lte', args: [{ noun: 'coupon' }, { formula: 'subtotal' }] } },
		paymentValid: { predicate: { op: 'all', args: [{ predicate: 'amountMatchesTotal' }, { predicate: 'couponWithinSubtotal' }] } },
	},
}

function valid(definition: unknown) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

function codes(definition: unknown): [string, readonly (string | number)[]][] {
	const result = defineExpression(definition)
	return result.valid ? [] : result.diagnostics.map(d => [d.code, d.path])
}

const items = (...pairs: [string, string][]) => pairs.map(([unitPrice, quantity]) => ({ unitPrice, quantity }))

describe('defineExpression', () => {
	it('accepts the order payment definition and freezes it', () => {
		const handle = valid(order)
		expect(Object.isFrozen(handle))
			.toBe(true)
		expect(Object.isFrozen(handle.definition.formulas!.total!.expression))
			.toBe(true)
		expect(handle.definition)
			.toEqual(order)
		expect(handle.definition).not.toBe(order)
	})

	it('reports the dependencies of every formula and predicate, and who depends on each name', () => {
		const dependencies = getExpressionDependencies(valid(order))!
		expect(dependencies.formulas.total)
			.toEqual({ nouns: [], formulas: ['discounted', 'shipping'], predicates: [], transitiveNouns: ['coupon', 'items'], transitiveFormulas: ['discounted', 'shipping', 'subtotal'], transitivePredicates: [] })
		expect(dependencies.predicates.paymentValid)
			.toEqual({ nouns: [], formulas: [], predicates: ['amountMatchesTotal', 'couponWithinSubtotal'], transitiveNouns: ['coupon', 'items', 'paymentAmount'], transitiveFormulas: ['discounted', 'shipping', 'subtotal', 'total'], transitivePredicates: ['amountMatchesTotal', 'couponWithinSubtotal'] })
		expect(dependencies.dependents.coupon)
			.toEqual(['formula:discounted', 'formula:shipping', 'formula:total', 'predicate:amountMatchesTotal', 'predicate:couponWithinSubtotal', 'predicate:paymentValid'])
		expect(dependencies.dependents.paymentMethod)
			.toEqual([])
		expect(dependencies.dependents.total)
			.toEqual(['predicate:amountMatchesTotal', 'predicate:paymentValid'])
		expect(getExpressionDependencies({ definition: order } as never))
			.toBeUndefined()
	})

	it('rejects non-JSON input, malformed shapes and bad names', () => {
		const cyclic: Record<string, unknown> = { nouns: {} }
		cyclic.self = cyclic
		expect(codes(cyclic))
			.toEqual([['JSON_INVALID', ['self']]])
		expect(codes({ nouns: { a: { type: { type: 'boolean' } } }, extra: 1 }))
			.toEqual([['SHAPE_INVALID', []]])
		expect(codes({ nouns: { Bad: { type: { type: 'boolean' } } } }))
			.toEqual([['NAME_INVALID', ['nouns', 'Bad']]])
		expect(codes({ nouns: { a: { type: { type: 'boolean' } } }, formulas: { a: { type: { type: 'boolean' }, expression: { noun: 'a' } } } }))
			.toEqual([['NAME_INVALID', ['formulas', 'a']]])
		expect(codes({ nouns: { a: { type: { type: 'money', currency: 'twd', scale: 0 } } } }))
			.toEqual([['SHAPE_INVALID', ['nouns', 'a', 'type', 'currency']]])
		expect(codes({ nouns: { a: { type: { type: 'decimal', scale: 30 } } } }))
			.toEqual([['SHAPE_INVALID', ['nouns', 'a', 'type', 'scale']]])
		expect(codes({ nouns: { a: { type: { type: 'integer', min: '5', max: '1' } } } }))
			.toEqual([['RANGE_INVALID', ['nouns', 'a', 'type']]])
		expect(codes({ nouns: { a: { type: { type: 'integer', min: '1.5' } } } }))
			.toEqual([['SCALE_MISMATCH', ['nouns', 'a', 'type', 'min']]])
		expect(codes({ nouns: { a: { type: { type: 'integer', min: 'one' } } } }))
			.toEqual([['NUMBER_INVALID', ['nouns', 'a', 'type', 'min']]])
		expect(codes({ nouns: { a: { type: { type: 'decimal', scale: 1, max: '1.25' } } } }))
			.toEqual([['SCALE_MISMATCH', ['nouns', 'a', 'type', 'max']]])
		expect(codes({ nouns: { a: { type: { type: 'enum', values: ['x', 'x'] } } } }))
			.toEqual([['SHAPE_INVALID', ['nouns', 'a', 'type']]])
		expect(codes({ nouns: { a: { type: { type: 'list', fields: {} } } } }))
			.toEqual([['SHAPE_INVALID', ['nouns', 'a', 'type']]])
		expect(codes({ nouns: { a: { type: { type: 'list', fields: { Bad: { type: 'boolean' } } } } } }))
			.toEqual([['NAME_INVALID', ['nouns', 'a', 'type', 'fields', 'Bad']]])
		expect(codes({ nouns: { a: 1 } }))
			.toEqual([['SHAPE_INVALID', ['nouns', 'a']]])
		expect(codes({ nouns: { a: { type: 'boolean' } } }))
			.toEqual([['SHAPE_INVALID', ['nouns', 'a', 'type']]])
		expect(codes({ nouns: { a: { type: { type: 'string' } } } }))
			.toEqual([['SHAPE_INVALID', ['nouns', 'a', 'type']]])
		expect(codes([1]))
			.toEqual([['SHAPE_INVALID', []]])
		const accessor = Object.defineProperty({ nouns: { a: { type: { type: 'boolean' } } } }, 'formulas', { enumerable: true, get: () => ({}) })
		expect(codes(accessor))
			.toEqual([['JSON_INVALID', ['formulas']]])
		expect(codes({ nouns: new Map() }))
			.toEqual([['JSON_INVALID', ['nouns']]])
	})

	it('checks references, cycles and where fields may appear', () => {
		const nouns = { n: { type: { type: 'integer' } }, list: { type: { type: 'list', fields: { x: { type: 'integer' } } } } }
		const formula = (expression: unknown) => ({ nouns, formulas: { f: { type: { type: 'integer' }, expression } } })
		expect(codes(formula({ noun: 'missing' })))
			.toEqual([['UNKNOWN_NOUN', ['formulas', 'f', 'expression']]])
		expect(codes(formula({ formula: 'missing' })))
			.toEqual([['UNKNOWN_FORMULA', ['formulas', 'f', 'expression']]])
		expect(codes(formula({ field: 'x' })))
			.toEqual([['FIELD_OUTSIDE_LIST', ['formulas', 'f', 'expression']]])
		expect(codes(formula({ noun: 'list' })))
			.toEqual([['TYPE_MISMATCH', ['formulas', 'f', 'expression']]])
		expect(codes(formula({ op: 'sum', list: 'list', of: { field: 'y' } })))
			.toEqual([['UNKNOWN_FIELD', ['formulas', 'f', 'expression', 'of']]])
		expect(codes(formula({ op: 'sum', list: 'n', of: { field: 'x' } })))
			.toEqual([['TYPE_MISMATCH', ['formulas', 'f', 'expression', 'list']]])
		expect(codes(formula({ op: 'sum', list: 'nope', of: { field: 'x' } })))
			.toEqual([['UNKNOWN_NOUN', ['formulas', 'f', 'expression', 'list']]])
		expect(codes(formula({ op: 'sum', list: 'list', of: { op: 'sum', list: 'list', of: { field: 'x' } } })))
			.toEqual([['UNKNOWN_ITEM', ['formulas', 'f', 'expression', 'of', 'of']]])
		expect(codes(formula({ op: 'sum', list: 'list', of: { field: 'x' }, where: { predicate: 'p' } })))
			.toEqual([['FIELD_OUTSIDE_LIST', ['formulas', 'f', 'expression', 'where']]])
		expect(codes({ nouns, formulas: { f: { type: { type: 'integer' }, expression: { op: 'sum', list: 'list', of: { field: 'x' }, where: { predicate: 'p' } } } }, predicates: { p: { predicate: { op: 'eq', args: [{ noun: 'n' }, { noun: 'n' }] } } } }))
			.toEqual([['FIELD_OUTSIDE_LIST', ['formulas', 'f', 'expression', 'where']]])
		expect(codes({ nouns, formulas: { a: { type: { type: 'integer' }, expression: { formula: 'b' } }, b: { type: { type: 'integer' }, expression: { formula: 'a' } } } })
			.map(([code]) => code))
			.toContain('REFERENCE_CYCLE')
		expect(codes({ nouns, predicates: { p: { predicate: { predicate: 'p' } } } }))
			.toEqual([['REFERENCE_CYCLE', ['predicates', 'p']]])
		expect(codes({ nouns, predicates: { p: { predicate: { op: 'eq', args: [{ noun: 'n' }] } } } }))
			.toEqual([['SHAPE_INVALID', ['predicates', 'p', 'predicate']]])
		expect(codes({ nouns, predicates: { p: { predicate: 'x' } } }))
			.toEqual([['SHAPE_INVALID', ['predicates', 'p', 'predicate']]])
		expect(codes({ nouns, predicates: { p: { predicate: { predicate: 1 } } } }))
			.toEqual([['SHAPE_INVALID', ['predicates', 'p', 'predicate']]])
		expect(codes({ nouns, predicates: { p: 1 } }))
			.toEqual([['SHAPE_INVALID', ['predicates', 'p']]])
		expect(codes({ nouns, formulas: { f: { type: { type: 'integer' } } } }))
			.toEqual([['SHAPE_INVALID', ['formulas', 'f']]])
		for (const malformed of [1, {}, { literal: { type: 'integer', value: '1' }, extra: 1 }, { noun: 1 }, { formula: 1 }, { field: 1 }, { op: 'add', args: [] }, { op: 'pow', args: [] }, { op: 'round', arg: { noun: 'n' } }, { op: 'min', args: [] }, { op: 'if', condition: {} }, { op: 'sum', list: 1 }]) {
			expect(codes(formula(malformed))
				.map(([code]) => code), JSON.stringify(malformed))
				.toContain('SHAPE_INVALID')
		}
	})

	it('checks types, currencies, scales and rounding', () => {
		const nouns = {
			twd: { type: { type: 'money', currency: 'TWD', scale: 0 } },
			usd: { type: { type: 'money', currency: 'USD', scale: 2 } },
			rate: { type: { type: 'decimal', scale: 4 } },
			count: { type: { type: 'integer' } },
			flag: { type: { type: 'boolean' } },
			level: { type: { type: 'enum', values: ['low', 'high'] } },
		}
		const formula = (type: unknown, expression: unknown) => codes({ nouns, formulas: { f: { type, expression } } })
			.map(([code]) => code)
		const twd = { type: 'money', currency: 'TWD', scale: 0 }
		expect(formula(twd, { op: 'add', args: [{ noun: 'twd' }, { noun: 'usd' }] }))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(formula(twd, { op: 'add', args: [{ noun: 'twd' }, { noun: 'count' }] }))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(formula(twd, { op: 'mul', args: [{ noun: 'twd' }, { noun: 'twd' }] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formula(twd, { op: 'div', args: [{ noun: 'count' }, { noun: 'twd' }], scale: 0, rounding: 'half-up' }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formula(twd, { op: 'div', args: [{ noun: 'twd' }, { noun: 'count' }] }))
			.toEqual(['ROUNDING_REQUIRED'])
		expect(formula(twd, { op: 'mul', args: [{ noun: 'twd' }, { noun: 'rate' }] }))
			.toEqual(['SCALE_MISMATCH'])
		expect(formula(twd, { op: 'mul', args: [{ noun: 'twd' }, { noun: 'rate' }], scale: 0 }))
			.toEqual(['ROUNDING_REQUIRED'])
		expect(formula(twd, { op: 'mul', args: [{ noun: 'twd' }, { noun: 'rate' }], scale: 0, rounding: 'sideways' }))
			.toEqual(['SHAPE_INVALID'])
		expect(formula(twd, { op: 'mul', args: [{ noun: 'twd' }, { noun: 'rate' }], scale: -1, rounding: 'down' }))
			.toEqual(['SHAPE_INVALID'])
		expect(formula(twd, { op: 'mul', args: [{ noun: 'twd' }, { noun: 'rate' }], scale: 0, rounding: 'half-even' }))
			.toEqual([])
		expect(formula(twd, { op: 'round', arg: { op: 'mul', args: [{ noun: 'twd' }, { noun: 'rate' }] }, scale: 0, rounding: 'half-up' }))
			.toEqual([])
		expect(formula(twd, { op: 'round', arg: { noun: 'flag' }, scale: 0, rounding: 'half-up' }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formula(twd, { op: 'add', args: [{ noun: 'flag' }, { noun: 'twd' }] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formula(twd, { op: 'max', args: [{ noun: 'twd' }, { noun: 'usd' }] }))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(formula(twd, { op: 'max', args: [{ noun: 'level' }] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formula(twd, { op: 'if', condition: { op: 'eq', args: [{ noun: 'flag' }, { literal: { type: 'boolean', value: true } }] }, then: { noun: 'twd' }, else: { noun: 'level' } }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formula({ type: 'integer' }, { op: 'div', args: [{ noun: 'count' }, { noun: 'count' }], scale: 1, rounding: 'down' }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formula({ type: 'integer' }, { op: 'mul', args: [{ noun: 'count' }, { literal: { type: 'integer', value: '3' } }] }))
			.toEqual([])
		expect(formula({ type: 'decimal', scale: 2 }, { noun: 'twd' }))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(formula({ type: 'decimal', scale: 4 }, { op: 'div', args: [{ noun: 'twd' }, { noun: 'twd' }], scale: 4, rounding: 'half-even' }))
			.toEqual([])
		expect(formula({ type: 'decimal', scale: 4 }, { op: 'div', args: [{ noun: 'twd' }, { noun: 'usd' }], scale: 4, rounding: 'half-even' }))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(formula({ type: 'enum', values: ['low'] }, { noun: 'level' }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formula({ type: 'enum', values: ['low', 'high', 'mid'] }, { op: 'if', condition: { op: 'eq', args: [{ noun: 'flag' }, { literal: { type: 'boolean', value: true } }] }, then: { literal: { type: 'enum', value: 'low' } }, else: { noun: 'level' } }))
			.toEqual([])
		expect(formula({ type: 'boolean' }, { op: 'if', condition: { op: 'in', args: [{ noun: 'level' }, [{ literal: { type: 'enum', value: 'low' } }]] }, then: { noun: 'flag' }, else: { literal: { type: 'boolean', value: false } } }))
			.toEqual([])
		expect(formula({ type: 'boolean' }, { noun: 'count' }))
			.toEqual(['TYPE_MISMATCH'])
		expect(formula(twd, { literal: { type: 'money', currency: 'TWD', value: '1.5' } }))
			.toEqual(['SCALE_MISMATCH'])
		expect(formula(twd, { literal: { type: 'money', currency: 'TWD', value: 'one' } }))
			.toEqual(['NUMBER_INVALID'])
		expect(formula(twd, { literal: { type: 'money', currency: 'tw', value: '1' } }))
			.toEqual(['SHAPE_INVALID'])
		expect(formula(twd, { literal: { type: 'enum', value: 'a\nb' } }))
			.toEqual(['SHAPE_INVALID'])
		expect(formula(twd, { literal: 1 }))
			.toEqual(['SHAPE_INVALID'])
		const predicate = (value: unknown) => codes({ nouns, predicates: { p: { predicate: value } } })
			.map(([code]) => code)
		expect(predicate({ op: 'gt', args: [{ noun: 'level' }, { noun: 'level' }] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(predicate({ op: 'eq', args: [{ noun: 'level' }, { noun: 'flag' }] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(predicate({ op: 'lt', args: [{ noun: 'twd' }, { noun: 'usd' }] }))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(predicate({ op: 'in', args: [{ noun: 'level' }, [{ noun: 'flag' }]] }))
			.toEqual(['TYPE_MISMATCH'])
		expect(predicate({ op: 'any', args: [] }))
			.toEqual(['SHAPE_INVALID'])
		expect(predicate({ op: 'not', args: [{ op: 'eq', args: [{ noun: 'flag' }, { noun: 'flag' }] }] }))
			.toEqual([])
	})

	it('stops at its limits and reports them as incomplete, not as an error in the definition', () => {
		const deep = { nouns: { n: { type: { type: 'integer' } } }, formulas: { f: { type: { type: 'integer' }, expression: Array.from({ length: 80 })
			.reduce<unknown>(inner => ({ op: 'add', args: [inner, { noun: 'n' }] }), { noun: 'n' }) } } }
		const result = defineExpression(deep)
		expect(result)
			.toEqual({ valid: false, diagnostics: [{ code: 'DEFINITION_LIMIT', severity: 'incomplete', path: [], message: 'The definition exceeds its node or depth limit' }] })
		expect(defineExpression(deep, { limits: { maxDepth: 200 } }).valid)
			.toBe(true)
		expect(defineExpression(order, { limits: { maxNodes: 1 } }))
			.toMatchObject({ valid: false, diagnostics: [{ code: 'DEFINITION_LIMIT', severity: 'incomplete' }] })
		expect(() => defineExpression(order, { limits: { maxWork: -1 } }))
			.toThrow(RangeError)
		expect(DEFAULT_EXPRESSION_LIMITS)
			.toEqual({ maxNodes: 10_000, maxDepth: 64, maxWork: 1_000_000, maxListItems: 10_000, maxDigits: 1_000 })
	})
})

describe('evaluateExpression', () => {
	const handle = () => valid(order)
	const run = (inputs: Record<string, unknown>) => {
		const result = evaluateExpression(handle(), inputs)
		if (!result.success)
			throw new Error(JSON.stringify(result.diagnostics))
		return result
	}
	const value = (result: ReturnType<typeof run>, name: string) => {
		const item = result.formulas[name]!
		return item.status === 'value' ? (item.value as { value: unknown }).value : item.diagnostic.code
	}

	it('evaluates the order example table with exact money', () => {
		const table: [ReturnType<typeof items>, string, string, string, string][] = [
			// 明細、折價券 → 小計、折扣後、運費、總額
			[items(['500', '2']), '0', '1000', '0', '1000'],
			[items(['999', '1']), '0', '999', '80', '1079'],
			[items(['1001', '1']), '0', '1001', '0', '1001'],
			[items(['600', '2']), '200', '1000', '0', '1000'],
			[items(['600', '2']), '201', '999', '80', '1079'],
			[items(['100', '1']), '300', '0', '80', '80'],
			[[], '0', '0', '80', '80'],
		]
		for (const [list, coupon, discounted, shipping, total] of table) {
			const result = run({ items: list, coupon, paymentAmount: total, paymentMethod: 'card' })
			expect([value(result, 'discounted'), value(result, 'shipping'), value(result, 'total')], JSON.stringify([list, coupon]))
				.toEqual([discounted, shipping, total])
			expect(result.predicates.amountMatchesTotal)
				.toEqual({ status: 'value', value: true })
		}
		const mismatch = run({ items: items(['500', '2']), coupon: '0', paymentAmount: '1080', paymentMethod: 'card' })
		expect(mismatch.predicates.amountMatchesTotal)
			.toEqual({ status: 'value', value: false })
		expect(mismatch.predicates.paymentValid)
			.toEqual({ status: 'value', value: false })
		const overCoupon = run({ items: items(['100', '1']), coupon: '300', paymentAmount: '80', paymentMethod: 'card' })
		expect(overCoupon.predicates.couponWithinSubtotal)
			.toEqual({ status: 'value', value: false })
		expect(overCoupon.formulas.total)
			.toEqual({ status: 'value', value: { type: 'money', currency: 'TWD', value: '80' } })
	})

	it('evaluates only what is asked, and needs only the nouns it depends on', () => {
		const result = evaluateExpression(handle(), { items: items(['10', '3']) }, { formulas: ['subtotal'], predicates: [] })
		expect(result)
			.toEqual({ success: true, formulas: { subtotal: { status: 'value', value: { type: 'money', currency: 'TWD', value: '30' } } }, predicates: {} })
		expect(evaluateExpression(handle(), { items: [] }, { formulas: ['total'], predicates: [] }))
			.toEqual({ success: false, diagnostics: [{ code: 'INPUT_MISSING', severity: 'error', path: ['coupon'], message: 'Missing value for coupon' }] })
		expect(evaluateExpression(handle(), {}, { formulas: ['nope'] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID' }] })
		expect(evaluateExpression(handle(), {}, { predicates: ['nope'] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID' }] })
	})

	it('rejects invalid inputs with their paths', () => {
		const result = evaluateExpression(handle(), { items: [{ unitPrice: '1.5', quantity: '0', extra: true }, 3], coupon: 'free', paymentAmount: '-1', paymentMethod: 'cash', other: 1 })
		expect(result.success)
			.toBe(false)
		expect(!result.success && result.diagnostics.map(d => [d.code, d.path]))
			.toEqual([
				['INPUT_UNEXPECTED', ['other']],
				['INPUT_UNEXPECTED', ['items', 0, 'extra']],
				['INPUT_INVALID', ['items', 0, 'unitPrice']],
				['INPUT_OUT_OF_RANGE', ['items', 0, 'quantity']],
				['INPUT_INVALID', ['items', 1]],
				['INPUT_INVALID', ['coupon']],
				['INPUT_OUT_OF_RANGE', ['paymentAmount']],
				['INPUT_INVALID', ['paymentMethod']],
			])
		expect(evaluateExpression(handle(), null))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INVALID', path: [] }] })
		expect(evaluateExpression(handle(), { items: 'x' }, { formulas: ['subtotal'], predicates: [] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INVALID', path: ['items'] }] })
		expect(evaluateExpression(handle(), { items: [{ unitPrice: '1' }] }, { formulas: ['subtotal'], predicates: [] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_MISSING', path: ['items', 0, 'quantity'] }] })
		expect(evaluateExpression(handle(), { items: Array.from({ length: 101 }, () => ({ unitPrice: '1', quantity: '1' })) }, { formulas: ['subtotal'], predicates: [] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_OUT_OF_RANGE', path: ['items'] }] })
		expect(evaluateExpression({ definition: order } as never, {}))
			.toMatchObject({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED' }] })
	})

	it('reports a formula it cannot compute as failed, and still computes the others', () => {
		const definition = valid({
			nouns: { a: { type: { type: 'decimal', scale: 2 } }, b: { type: { type: 'decimal', scale: 2 } }, ok: { type: { type: 'boolean' } } },
			formulas: {
				ratio: { type: { type: 'decimal', scale: 4, max: '10' }, expression: { op: 'div', args: [{ noun: 'a' }, { noun: 'b' }], scale: 4, rounding: 'half-even' } },
				doubled: { type: { type: 'decimal', scale: 4 }, expression: { op: 'mul', args: [{ formula: 'ratio' }, { literal: { type: 'integer', value: '2' } }] } },
				plain: { type: { type: 'decimal', scale: 2 }, expression: { op: 'min', args: [{ noun: 'a' }, { noun: 'b' }] } },
				flag: { type: { type: 'boolean' }, expression: { noun: 'ok' } },
			},
			predicates: { big: { predicate: { op: 'gt', args: [{ formula: 'ratio' }, { literal: { type: 'integer', value: '1' } }] } } },
		})
		const zero = evaluateExpression(definition, { a: '1.00', b: '0', ok: true })
		expect(zero)
			.toMatchObject({ success: true, formulas: { ratio: { status: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO' } }, doubled: { status: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO' } }, plain: { status: 'value', value: { value: '0.00' } }, flag: { status: 'value', value: { type: 'boolean', value: true } } }, predicates: { big: { status: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO' } } } })
		const range = evaluateExpression(definition, { a: '100.00', b: '1.00', ok: false })
		expect(range)
			.toMatchObject({ success: true, formulas: { ratio: { status: 'failed', diagnostic: { code: 'RESULT_OUT_OF_RANGE' } }, plain: { status: 'value', value: { value: '1.00' } } } })
		expect(evaluateExpression(definition, { a: '1.00', b: '3.00', ok: true }))
			.toMatchObject({ success: true, formulas: { ratio: { status: 'value', value: { type: 'decimal', value: '0.3333' } }, doubled: { status: 'value', value: { value: '0.6666' } } }, predicates: { big: { status: 'value', value: false } } })
	})

	it('stops at the work limit with an incomplete diagnostic', () => {
		const limited = defineExpression(order, { limits: { maxWork: 5, maxListItems: 2 } })
		expect(limited.valid)
			.toBe(true)
		if (!limited.valid)
			return
		const result = evaluateExpression(limited.data, { items: items(['1', '1'], ['2', '2']), coupon: '0', paymentAmount: '0', paymentMethod: 'card' })
		expect(result)
			.toMatchObject({ success: true, formulas: { total: { status: 'failed', diagnostic: { code: 'EVALUATION_LIMIT', severity: 'incomplete' } } } })
		expect(evaluateExpression(limited.data, { items: items(['1', '1'], ['2', '2'], ['3', '3']) }, { formulas: ['subtotal'], predicates: [] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'EVALUATION_LIMIT', severity: 'incomplete' }] })
	})

	it('sums with a filter, rounds and compares enums', () => {
		const definition = valid({
			nouns: {
				lines: { type: { type: 'list', fields: { amount: { type: 'money', currency: 'USD', scale: 2 }, kind: { type: 'enum', values: ['refund', 'charge'] }, taxable: { type: 'boolean' } } } },
				rate: { type: { type: 'decimal', scale: 3 } },
			},
			formulas: {
				refunds: { type: { type: 'money', currency: 'USD', scale: 2 }, expression: { op: 'sum', list: 'lines', of: { field: 'amount' }, where: { op: 'eq', args: [{ field: 'kind' }, { literal: { type: 'enum', value: 'refund' } }] } } },
				tax: { type: { type: 'money', currency: 'USD', scale: 2 }, expression: { op: 'sum', list: 'lines', of: { op: 'mul', args: [{ field: 'amount' }, { noun: 'rate' }], scale: 2, rounding: 'half-up' }, where: { op: 'all', args: [{ op: 'eq', args: [{ field: 'taxable' }, { literal: { type: 'boolean', value: true } }] }, { op: 'not', args: [{ op: 'in', args: [{ field: 'kind' }, [{ literal: { type: 'enum', value: 'refund' } }]] }] }] } } },
				rounded: { type: { type: 'integer' }, expression: { op: 'round', arg: { op: 'mul', args: [{ noun: 'rate' }, { literal: { type: 'integer', value: '1000' } }] }, scale: 0, rounding: 'floor' } },
			},
		})
		const result = evaluateExpression(definition, { lines: [{ amount: '10.00', kind: 'refund', taxable: true }, { amount: '19.99', kind: 'charge', taxable: true }, { amount: '5.00', kind: 'charge', taxable: false }], rate: '0.075' })
		expect(result)
			.toEqual({ success: true, formulas: {
				refunds: { status: 'value', value: { type: 'money', currency: 'USD', value: '10.00' } },
				tax: { status: 'value', value: { type: 'money', currency: 'USD', value: '1.50' } },
				rounded: { status: 'value', value: { type: 'integer', value: '75' } },
			}, predicates: {} })
		expect(evaluateExpression(definition, { lines: [], rate: '0' }))
			.toMatchObject({ success: true, formulas: { refunds: { status: 'value', value: { currency: 'USD', value: '0.00' } } } })
	})

	it('agrees with an independent computation of the order total for random carts', () => {
		const line = fc.record({ unitPrice: fc.integer({ min: 0, max: 50_000 }), quantity: fc.integer({ min: 1, max: 20 }) })
		fc.assert(fc.property(fc.array(line, { maxLength: 8 }), fc.integer({ min: 0, max: 100_000 }), (cart, coupon) => {
			const subtotal = cart.reduce((sum, item) => sum + BigInt(item.unitPrice) * BigInt(item.quantity), 0n)
			const discounted = subtotal - BigInt(coupon) > 0n ? subtotal - BigInt(coupon) : 0n
			const total = discounted + (discounted >= 1000n ? 0n : 80n)
			const result = run({ items: cart.map(item => ({ unitPrice: String(item.unitPrice), quantity: String(item.quantity) })), coupon: String(coupon), paymentAmount: String(total), paymentMethod: 'card' })
			expect(value(result, 'total'))
				.toBe(String(total))
			expect(result.predicates.amountMatchesTotal)
				.toEqual({ status: 'value', value: true })
			expect(result.predicates.couponWithinSubtotal)
				.toEqual({ status: 'value', value: BigInt(coupon) <= subtotal })
		}))
	})
})

describe('proveExpression', () => {
	it('proves what the ranges decide and reports the product of two inputs as outside the fragment', () => {
		const handle = valid(order)
		// discounted 是 max(0, …)，一定不小於 0。
		expect(proveExpression(handle, { kind: 'range', formula: 'discounted' }))
			.toEqual({ status: 'proved', method: 'interval' })
		// subtotal 是單價乘數量的總和，兩邊都是輸入：不在線性片段裡，不當成證明也不當成反例。
		expect(proveExpression(handle, 'paymentValid'))
			.toEqual({ status: 'incomplete', reason: 'nonlinear', method: 'linear', diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['formulas', 'subtotal', 'expression', 'of'], message: 'Multiplying two operands that both depend on inputs is outside the linear fragment' }] })
		expect(proveExpression(handle, 'nope'))
			.toMatchObject({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'QUERY_INVALID' }] })
		expect(proveExpression({ definition: order } as never, 'paymentValid'))
			.toMatchObject({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED' }] })
	})
})
