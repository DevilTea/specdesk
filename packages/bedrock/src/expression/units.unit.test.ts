import type { ExpressionNode, ExpressionPredicate } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { defineExpression } from './definition'
import { evaluateExpression } from './evaluation'

// 數值型別帶量綱\uFF08D359，11 §2\uFF09：單位的指數是型別的一部分，只做型別檢查，值照舊是精確的十進位。
const nouns = {
	parcelWeight: { type: { type: 'decimal', scale: 3, unit: { kg: 1 } } },
	packagingWeight: { type: { type: 'decimal', scale: 0, unit: { g: 1 } } },
	feePerKg: { type: { type: 'money', currency: 'TWD', scale: 0, unit: { kg: -1 } } },
	feePerUsdKg: { type: { type: 'money', currency: 'USD', scale: 2, unit: { kg: -1 } } },
	distance: { type: { type: 'decimal', scale: 1, unit: { m: 1 } } },
	duration: { type: { type: 'decimal', scale: 1, unit: { s: 1 } } },
	count: { type: { type: 'integer' } },
	boxes: { type: { type: 'integer', unit: { 箱: 1 } } },
	parcels: { type: { type: 'list', fields: { weight: { type: 'decimal', scale: 3, unit: { kg: 1 } } } } },
} as const
const noun = (name: string): ExpressionNode => ({ noun: name })
const decimal = (value: string, unit?: Record<string, number>): ExpressionNode => ({ literal: { type: 'decimal', value, ...(unit ? { unit } : {}) } })
const integer = (value: string, unit?: Record<string, number>): ExpressionNode => ({ literal: { type: 'integer', value, ...(unit ? { unit } : {}) } })
const kg = { kg: 1 }

function formula(type: unknown, expression: unknown): string[] {
	const result = defineExpression({ nouns, formulas: { f: { type, expression } } })
	return result.valid ? [] : result.diagnostics.map(item => item.code)
}
function predicate(value: unknown): string[] {
	const result = defineExpression({ nouns, predicates: { p: { predicate: value } } })
	return result.valid ? [] : result.diagnostics.map(item => item.code)
}

describe('unit type checking', () => {
	it('multiplies and divides units by adding and subtracting exponents', () => {
		// 公斤 \u00D7 每公斤的運費：單位抵銷，結果是 TWD。
		expect(formula({ type: 'money', currency: 'TWD', scale: 3 }, { op: 'mul', args: [noun('parcelWeight'), noun('feePerKg')] }))
			.toEqual([])
		expect(formula({ type: 'decimal', scale: 2, unit: { m: 1, s: -1 } }, { op: 'div', args: [noun('distance'), noun('duration')], scale: 2, rounding: 'half-even' }))
			.toEqual([])
		expect(formula({ type: 'decimal', scale: 2, unit: { m: 1, s: -2 } }, { op: 'div', args: [{ op: 'div', args: [noun('distance'), noun('duration')], scale: 2, rounding: 'half-even' }, noun('duration')], scale: 2, rounding: 'half-even' }))
			.toEqual([])
		expect(formula({ type: 'decimal', scale: 2 }, { op: 'div', args: [noun('parcelWeight'), noun('parcelWeight')], scale: 2, rounding: 'down' }))
			.toEqual([])
		expect(formula({ type: 'decimal', scale: 2, unit: { m: 2 } }, { op: 'mul', args: [noun('distance'), noun('distance')] }))
			.toEqual([])
		expect(formula({ type: 'decimal', scale: 2, unit: { m: 1 } }, { op: 'mul', args: [noun('distance'), noun('distance')] }))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula({ type: 'integer', unit: { 箱: 1 } }, { op: 'mul', args: [noun('boxes'), noun('count')] }))
			.toEqual([])
	})

	it('requires the same unit for add, sub, comparisons, min, max, if and in', () => {
		const twd = { type: 'decimal', scale: 3, unit: kg }
		expect(formula(twd, { op: 'add', args: [noun('parcelWeight'), noun('packagingWeight')] }))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula(twd, { op: 'sub', args: [noun('parcelWeight'), noun('count')] }))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula(twd, { op: 'max', args: [noun('parcelWeight'), noun('packagingWeight')] }))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula(twd, { op: 'min', args: [noun('parcelWeight'), decimal('1', kg), decimal('2')] }))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula(twd, { op: 'if', condition: { op: 'gt', args: [noun('count'), integer('0')] }, then: noun('parcelWeight'), else: noun('packagingWeight') }))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula(twd, { op: 'if', condition: { op: 'gt', args: [noun('count'), integer('0')] }, then: noun('parcelWeight'), else: decimal('0', kg) }))
			.toEqual([])
		for (const op of ['eq', 'neq', 'gt', 'gte', 'lt', 'lte']) {
			expect(predicate({ op, args: [noun('parcelWeight'), decimal('0')] }), op)
				.toEqual(['UNIT_MISMATCH'])
			expect(predicate({ op, args: [noun('parcelWeight'), decimal('0', kg)] }), op)
				.toEqual([])
		}
		expect(predicate({ op: 'in', args: [noun('parcelWeight'), [decimal('1', kg), decimal('2', { g: 1 })]] }))
			.toEqual(['UNIT_MISMATCH'])
		expect(predicate({ op: 'in', args: [noun('parcelWeight'), [decimal('1', kg), decimal('2', kg)]] }))
			.toEqual([])
	})

	it('has no implicit conversion: kg + g is rejected, \u00F7 1000 g/kg gives kg', () => {
		const kgType = { type: 'decimal', scale: 3, unit: kg }
		expect(formula(kgType, { op: 'add', args: [noun('parcelWeight'), noun('packagingWeight')] }))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula(kgType, { op: 'add', args: [noun('parcelWeight'), { op: 'div', args: [noun('packagingWeight'), decimal('1000', { g: 1, kg: -1 })], scale: 3, rounding: 'half-up' }] }))
			.toEqual([])
		// 換算的常數沒寫單位時，結果還是公克。
		expect(formula(kgType, { op: 'add', args: [noun('parcelWeight'), { op: 'div', args: [noun('packagingWeight'), decimal('1000')], scale: 3, rounding: 'half-up' }] }))
			.toEqual(['UNIT_MISMATCH'])
		const result = defineExpression({ nouns, formulas: { total: { type: kgType, expression: { op: 'add', args: [noun('parcelWeight'), { op: 'div', args: [noun('packagingWeight'), decimal('1000', { g: 1, kg: -1 })], scale: 3, rounding: 'half-up' }] } } } })
		expect(result.valid && evaluateExpression(result.data, { parcelWeight: '1.250', packagingWeight: '300' }))
			.toEqual({ success: true, formulas: { total: { status: 'value', value: { type: 'decimal', value: '1.550' } } }, predicates: {} })
	})

	it('checks the declared unit of a formula and keeps units through round and sum', () => {
		expect(formula({ type: 'decimal', scale: 3, unit: { g: 1 } }, noun('parcelWeight')))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula({ type: 'decimal', scale: 3 }, noun('parcelWeight')))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula({ type: 'decimal', scale: 3, unit: kg }, noun('count')))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula({ type: 'decimal', scale: 0, unit: kg }, { op: 'round', arg: noun('parcelWeight'), scale: 0, rounding: 'half-up' }))
			.toEqual([])
		expect(formula({ type: 'decimal', scale: 0 }, { op: 'round', arg: noun('parcelWeight'), scale: 0, rounding: 'half-up' }))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula({ type: 'decimal', scale: 3, unit: kg }, { op: 'sum', list: 'parcels', of: { field: 'weight' } }))
			.toEqual([])
		expect(formula({ type: 'decimal', scale: 3, unit: kg }, { op: 'sum', list: 'parcels', of: { field: 'weight' }, where: { op: 'gt', args: [{ field: 'weight' }, decimal('1')] } }))
			.toEqual(['UNIT_MISMATCH'])
		expect(formula({ type: 'decimal', scale: 3, unit: { kg: 1 } }, decimal('2.5', kg)))
			.toEqual([])
		expect(formula({ type: 'integer', unit: { 箱: 1 } }, integer('3', { 箱: 1 })))
			.toEqual([])
	})

	it('keeps the currency rules and computes units separately from the currency', () => {
		// 幣別不同時報 CURRENCY_MISMATCH，不是 UNIT_MISMATCH。
		expect(predicate({ op: 'lt', args: [noun('feePerKg'), noun('feePerUsdKg')] }))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(formula({ type: 'money', currency: 'TWD', scale: 0 }, { op: 'mul', args: [noun('feePerKg'), noun('feePerKg')] }))
			.toEqual(['TYPE_MISMATCH'])
		// 同幣別相除：幣別抵銷，單位照乘除計算。
		expect(formula({ type: 'decimal', scale: 2 }, { op: 'div', args: [noun('feePerKg'), noun('feePerKg')], scale: 2, rounding: 'half-up' }))
			.toEqual([])
		expect(formula({ type: 'decimal', scale: 2, unit: { kg: -1 } }, { op: 'div', args: [noun('feePerKg'), { literal: { type: 'money', currency: 'TWD', value: '1' } }], scale: 2, rounding: 'half-up' }))
			.toEqual([])
		expect(formula({ type: 'money', currency: 'TWD', scale: 0, unit: { kg: -1 } }, { op: 'div', args: [noun('feePerKg'), integer('2')], scale: 0, rounding: 'half-up' }))
			.toEqual([])
		expect(formula({ type: 'money', currency: 'TWD', scale: 0, unit: { kg: -1 } }, { op: 'add', args: [noun('feePerKg'), { literal: { type: 'money', currency: 'TWD', value: '1', unit: { kg: -1 } } }] }))
			.toEqual([])
		expect(formula({ type: 'money', currency: 'TWD', scale: 0, unit: { kg: -1 } }, { op: 'add', args: [noun('feePerKg'), { literal: { type: 'money', currency: 'TWD', value: '1' } }] }))
			.toEqual(['UNIT_MISMATCH'])
	})

	it('describes both units in the diagnostic', () => {
		const result = defineExpression({ nouns, predicates: { p: { predicate: { op: 'lt', args: [noun('parcelWeight'), noun('feePerKg')] } } } })
		expect(result)
			.toMatchObject({ valid: false, diagnostics: [{ code: 'CURRENCY_MISMATCH', message: 'Cannot combine decimal in kg with money TWD in 1/kg' }] })
		const units = defineExpression({ nouns, predicates: { p: { predicate: { op: 'lt', args: [noun('distance'), noun('count')] } } } })
		expect(units)
			.toMatchObject({ valid: false, diagnostics: [{ code: 'UNIT_MISMATCH', path: ['predicates', 'p', 'predicate'], message: 'Cannot combine decimal in m with integer' }] })
	})

	it('rejects malformed units on types and literals', () => {
		const typeWith = (unit: unknown, type = 'decimal') => defineExpression({ nouns: { x: { type: { type, scale: 0, ...(type === 'money' ? { currency: 'TWD' } : {}), unit } } } })
		for (const unit of [{}, { kg: 0 }, { kg: 1.5 }, { 1: 1 }, { 'k g': 1 }, { e\u0301: 1 }, 'kg', [], null]) {
			expect(typeWith(unit), JSON.stringify(unit))
				.toMatchObject({ valid: false, diagnostics: [{ code: 'UNIT_INVALID', path: ['nouns', 'x', 'type', 'unit'] }] })
		}
		expect(typeWith({ kg: -2 }, 'money').valid)
			.toBe(true)
		expect(defineExpression({ nouns: { x: { type: { type: 'integer', unit: { kg: 0 } } } } }))
			.toMatchObject({ valid: false, diagnostics: [{ code: 'UNIT_INVALID' }] })
		for (const type of [{ type: 'boolean', unit: kg }, { type: 'enum', values: ['a'], unit: kg }]) {
			expect(defineExpression({ nouns: { x: { type } } }))
				.toMatchObject({ valid: false, diagnostics: [{ code: 'SHAPE_INVALID' }] })
		}
		expect(formula({ type: 'decimal', scale: 0 }, { literal: { type: 'decimal', value: '1', unit: {} } }))
			.toEqual(['UNIT_INVALID'])
		expect(formula({ type: 'boolean' }, { literal: { type: 'boolean', value: true, unit: kg } }))
			.toEqual(['SHAPE_INVALID'])
		expect(formula({ type: 'enum', values: ['a'] }, { literal: { type: 'enum', value: 'a', unit: kg } }))
			.toEqual(['SHAPE_INVALID'])
		// 指數超出安全整數時回報，不會失去精度。
		const huge = defineExpression({ nouns: { x: { type: { type: 'integer', unit: { kg: 2 ** 52 } } } }, formulas: { f: { type: { type: 'integer' }, expression: { op: 'mul', args: [noun('x'), noun('x')] } } } })
		expect(huge)
			.toMatchObject({ valid: false, diagnostics: [{ code: 'UNIT_INVALID', path: ['formulas', 'f', 'expression'] }] })
	})
})

// 同一份定義去掉單位後，求值的結果逐項相同：單位只是型別檢查\uFF08D359 第 5 點\uFF09。
function strip(value: unknown): unknown {
	if (Array.isArray(value))
		return value.map(strip)
	if (typeof value !== 'object' || value === null)
		return value
	return Object.fromEntries(Object.entries(value)
		.filter(([key]) => key !== 'unit')
		.map(([key, item]) => [key, strip(item)]))
}

describe('units do not change values', () => {
	const leafNouns = {
		a: { type: { type: 'decimal', scale: 2, unit: kg } },
		b: { type: { type: 'decimal', scale: 1, unit: kg } },
		c: { type: { type: 'decimal', scale: 0, unit: { s: 1 } } },
		d: { type: { type: 'integer' } },
	}
	// 依型別產生運算式：單位是 kg^i\u00B7s^j，每個節點照目標單位挑子節點\uFF08乘除把目標拆成兩個單位\uFF09，所以產生的定義大多合法；
	// 偶爾故意換掉一個葉子的單位，讓不合法的定義也出現。用 seed 建樹，結果是決定性的。
	function generate(seed: number): ExpressionPredicate {
		let state = seed >>> 0
		const random = (n: number): number => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0
			return Math.floor(state / 2 ** 32 * n)
		}
		const unitOf = (i: number, j: number): Record<string, number> | undefined => i || j ? { ...(i ? { kg: i } : {}), ...(j ? { s: j } : {}) } : undefined
		const leafOf = (i: number, j: number): ExpressionNode => {
			const nounFor = i === 1 && j === 0 ? ['a', 'b'] : i === 0 && j === 1 ? ['c'] : i === 0 && j === 0 ? ['d'] : []
			if (nounFor.length && random(2))
				return { noun: nounFor[random(nounFor.length)]! }
			const wrong = random(300) === 0
			return decimal(String(random(41) - 20), wrong ? unitOf(i + 1, j) : unitOf(i, j))
		}
		function nodeOf(i: number, j: number, depth: number): ExpressionNode {
			const kind = depth >= 4 ? 0 : random(7)
			if (kind === 0)
				return leafOf(i, j)
			if (kind <= 2)
				return { op: (['add', 'sub', 'min', 'max'] as const)[random(4)]!, args: [nodeOf(i, j, depth + 1), nodeOf(i, j, depth + 1)] } as ExpressionNode
			const k = random(3) - 1
			const l = random(3) - 1
			if (kind === 3)
				return { op: 'mul', args: [nodeOf(k, l, depth + 1), nodeOf(i - k, j - l, depth + 1)] }
			if (kind === 4)
				return { op: 'div', args: [nodeOf(i + k, j + l, depth + 1), nodeOf(k, l, depth + 1)], scale: 3, rounding: 'half-even' }
			return { op: 'if', condition: conditionOf(depth + 1), then: nodeOf(i, j, depth + 1), else: nodeOf(i, j, depth + 1) }
		}
		function conditionOf(depth: number): ExpressionPredicate {
			const i = random(3) - 1
			const j = random(3) - 1
			return { op: (['gte', 'lt', 'eq', 'neq'] as const)[random(4)]!, args: [nodeOf(i, j, depth), nodeOf(i, j, depth)] }
		}
		return conditionOf(0)
	}
	const condition = fc.integer()
		.map(generate)
	const inputs = fc.record({ a: fc.integer({ min: -999, max: 999 }), b: fc.integer({ min: -99, max: 99 }), c: fc.integer({ min: -9, max: 9 }), d: fc.integer({ min: -9, max: 9 }) })
		.map(({ a, b, c, d }) => ({ a: (a / 100).toFixed(2), b: (b / 10).toFixed(1), c: String(c), d: String(d) }))

	it('gives the same results and comparisons with and without units', () => {
		let checked = 0
		fc.assert(fc.property(condition, fc.array(inputs, { minLength: 1, maxLength: 3 }), (predicateNode, samples) => {
			const definition = { nouns: leafNouns, predicates: { p: { predicate: predicateNode } } }
			const withUnits = defineExpression(definition)
			const withoutUnits = defineExpression(strip(definition))
			// 去掉單位不會讓定義變得不合法；帶單位時不合法的\uFF08UNIT_MISMATCH 等\uFF09略過。
			expect(withoutUnits.valid || !withUnits.valid)
				.toBe(true)
			if (!withUnits.valid || !withoutUnits.valid)
				return
			checked++
			for (const sample of samples) {
				expect(evaluateExpression(withUnits.data, sample, { comparisons: true }))
					.toEqual(evaluateExpression(withoutUnits.data, sample, { comparisons: true }))
			}
		}), { numRuns: 600, seed: 20261209 })
		expect(checked)
			.toBeGreaterThan(300)
	})

	it('gives the same formula outputs with and without units', () => {
		const definition = {
			nouns: { weight: { type: { type: 'decimal', scale: 3, unit: kg } }, fee: { type: { type: 'money', currency: 'TWD', scale: 0, unit: { kg: -1 } } }, extra: { type: { type: 'decimal', scale: 0, unit: { g: 1 } } } },
			formulas: {
				total: { type: { type: 'decimal', scale: 3, unit: kg }, expression: { op: 'add', args: [noun('weight'), { op: 'div', args: [noun('extra'), decimal('1000', { g: 1, kg: -1 })], scale: 3, rounding: 'half-up' }] } },
				charge: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'round', arg: { op: 'mul', args: [{ formula: 'total' }, noun('fee')] }, scale: 0, rounding: 'half-up' } },
			},
			predicates: { heavy: { predicate: { op: 'gte', args: [{ formula: 'total' }, decimal('20', kg)] } } },
		}
		const a = defineExpression(definition)
		const b = defineExpression(strip(definition))
		fc.assert(fc.property(fc.integer({ min: 0, max: 99_999 }), fc.integer({ min: 0, max: 500 }), fc.integer({ min: 0, max: 5000 }), (weight, fee, extra) => {
			const sample = { weight: (weight / 1000).toFixed(3), fee: String(fee), extra: String(extra) }
			expect(a.valid && b.valid && evaluateExpression(a.data, sample))
				.toEqual(b.valid && evaluateExpression(b.data, sample))
		}))
	})
})
