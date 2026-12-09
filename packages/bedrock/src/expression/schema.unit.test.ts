import type { ExpressionValueType } from './types'
import Ajv2020 from 'ajv/dist/2020.js'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { fromUnits, toUnits } from '../core/lattice'
import { defineExpression } from './definition'
import { evaluateExpression } from './evaluation'
import { decimalPattern, expressionValueSchema } from './schema'

// 由型別產生的 JSON Schema（D313、D317、D333）：接受合法的值、擋下不合法的值；帶單位的數值有 x-bedrock-unit（D359、D367）。
const ajv = new Ajv2020({ strict: true, allErrors: true })
ajv.addKeyword('x-bedrock-unit')
function schemaOf(type: unknown) {
	const result = expressionValueSchema(type)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.schema
}
const validator = (type: unknown) => ajv.compile(schemaOf(type) as object)

/** oracle：evaluateExpression 接不接受這個輸入。JSON Schema 要和求值的輸入檢查一致。 */
function accepted(type: ExpressionValueType, value: unknown): boolean {
	const result = defineExpression({ nouns: { x: { type } }, ...(type.type === 'list' ? {} : { predicates: { p: { predicate: { op: 'eq', args: [{ noun: 'x' }, { noun: 'x' }] } } } }) })
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return evaluateExpression(result.data, { x: value }).success
}

describe('expressionValueSchema', () => {
	it('writes scalar schemas and the x-bedrock-unit annotation with the canonical unit string', () => {
		expect(schemaOf({ type: 'boolean' }))
			.toEqual({ type: 'boolean' })
		expect(schemaOf({ type: 'enum', values: ['IN_PROGRESS', 'PAID'] }))
			.toEqual({ type: 'string', enum: ['IN_PROGRESS', 'PAID'] })
		expect(schemaOf({ type: 'decimal', scale: 3, unit: { kg: 1 } }))
			.toMatchObject({ 'type': 'string', 'x-bedrock-unit': 'kg' })
		// 單位字串不含幣別：每公斤的運費是 1/kg，幣別照舊在 money 的型別裡。
		expect(schemaOf({ type: 'money', currency: 'TWD', scale: 0, unit: { kg: -1 } }))
			.toMatchObject({ 'type': 'string', 'x-bedrock-unit': '1/kg' })
		expect(schemaOf({ type: 'integer', unit: { s: -2, m: 1, kg: 1 } })['x-bedrock-unit'])
			.toBe('kg*m/s^2')
		expect(schemaOf({ type: 'integer' }))
			.not.toHaveProperty('x-bedrock-unit')
		expect(Object.isFrozen(schemaOf({ type: 'integer' })))
			.toBe(true)
	})

	it('accepts lattice values inside the range and rejects the rest', () => {
		const money = validator({ type: 'money', currency: 'TWD', scale: 2, min: '0', max: '1000' })
		// 依數學上的值判斷（D369）：格點上的值可以有任意個結尾的零。
		for (const value of ['0', '-0', '0.5', '0.50', '0.500', '999.99', '999.990', '1000', '1000.0', '1000.00', '1000.0000', '12', '-0.000']) {
			expect(money(value), value)
				.toBe(true)
		}
		for (const value of ['1000.01', '1000.010', '-0.01', '0.505', '0.5050', '.5', '1.', '01', '+1', '1e3', '', 5, null]) {
			expect(money(value), String(value))
				.toBe(false)
		}
		const integer = validator({ type: 'integer', min: '-5', max: '120' })
		for (const value of ['-5', '0', '-0', '9', '10', '99', '100', '120', '1.0', '-5.00', '120.000']) {
			expect(integer(value), value)
				.toBe(true)
		}
		for (const value of ['-6', '121', '1.5', '1.05', '120.0001', '1000', '-10', 'a']) {
			expect(integer(value), value)
				.toBe(false)
		}
		const open = validator({ type: 'decimal', scale: 1 })
		for (const value of ['123456789012345678901234567890.5', '-3', '0.0', '0.50']) {
			expect(open(value), value)
				.toBe(true)
		}
		expect(open('0.05'))
			.toBe(false)
	})

	it('writes a list as an array of complete records keyed by field', () => {
		const list = validator({ type: 'list', maxItems: 2, fields: { unitPrice: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, status: { type: 'enum', values: ['IN_PROGRESS'] }, gift: { type: 'boolean' } } })
		expect(list([]))
			.toBe(true)
		expect(list([{ unitPrice: '10', status: 'IN_PROGRESS', gift: false }]))
			.toBe(true)
		for (const value of [[{ unitPrice: '10', status: 'IN_PROGRESS' }], [{ unitPrice: '10', status: 'IN_PROGRESS', gift: false, extra: 1 }], [{ unitPrice: '-1', status: 'IN_PROGRESS', gift: false }], [{ unitPrice: '1', status: 'PAID', gift: false }], Array.from({ length: 3 }, () => ({ unitPrice: '1', status: 'IN_PROGRESS', gift: true })), {}]) {
			expect(list(value), JSON.stringify(value))
				.toBe(false)
		}
		expect(schemaOf({ type: 'list', fields: { a: { type: 'boolean' } } }))
			.toStrictEqual({ type: 'array', items: { type: 'object', properties: { a: { type: 'boolean' } }, required: ['a'], additionalProperties: false } })
		const nested = schemaOf({ type: 'list', maxItems: 3, fields: { a: { type: 'enum', values: ['x'] } } }) as { maxItems: number, items: { properties: { a: { enum: string[] } }, required: string[] } }
		expect([nested.maxItems, Object.isFrozen(nested.items), Object.isFrozen(nested.items.properties.a), Object.isFrozen(nested.items.properties.a.enum), Object.isFrozen(nested.items.required)])
			.toEqual([3, true, true, true, true])
	})

	it('rejects values over the digit limit exactly like evaluation, and bounds over the limit at definition time', () => {
		const type = { type: 'decimal', scale: 1 } as const
		const schema = expressionValueSchema(type, { limits: { maxDigits: 4 } })
		const validate = ajv.compile((schema as { schema: object }).schema)
		const definition = defineExpression({ nouns: { x: { type } }, predicates: { p: { predicate: { op: 'eq', args: [{ noun: 'x' }, { noun: 'x' }] } } } }, { limits: { maxDigits: 4 } })
		for (const value of ['123.4', '-1234', '12.30', '1.000', '12345', '1234.0', '-0.0000']) {
			expect(validate(value), value)
				.toBe(definition.valid && evaluateExpression(definition.data, { x: value }).success)
		}
		expect(['123.4', '12.30', '12345'].map(value => validate(value)))
			.toEqual([true, true, false])
		// 範圍的端點超過位數上限時，在形狀檢查就停下來，不會產生很大的 pattern。
		expect(expressionValueSchema({ type: 'decimal', scale: 18, max: '9'.repeat(1001) }))
			.toEqual({ valid: false, diagnostics: [{ code: 'DEFINITION_LIMIT', severity: 'incomplete', path: [], message: 'The definition exceeds its node or depth limit' }] })
		expect(expressionValueSchema({ type: 'integer', min: '-1234' }, { limits: { maxDigits: 4 } }).valid)
			.toBe(true)
	})

	it('returns shape diagnostics for an invalid type', () => {
		expect(expressionValueSchema({ type: 'decimal' }))
			.toMatchObject({ valid: false, diagnostics: [{ code: 'SHAPE_INVALID' }] })
		expect(expressionValueSchema({ type: 'integer', unit: {} }))
			.toMatchObject({ valid: false, diagnostics: [{ code: 'UNIT_INVALID', path: ['unit'] }] })
	})
})

/** 候選的寫法：同一個值的各種寫法（結尾的零、-0），加上格點之間、前導零和其他文法錯誤的字串。 */
function candidates(scale: number) {
	return fc.oneof(
		fc.record({ units: fc.integer({ min: -3000, max: 3000 }), extra: fc.integer({ min: 0, max: 2 }), negativeZero: fc.boolean() })
			.map(({ units, extra, negativeZero }) => {
				const text = fromUnits(BigInt(units) * 10n ** BigInt(extra), scale + extra)
				return negativeZero && units === 0 ? `-${text}` : text
			}),
		fc.record({ units: fc.integer({ min: -30_000, max: 30_000 }) })
			.map(({ units }) => fromUnits(BigInt(units), scale + 1)),
		fc.constantFrom('', '-', '.5', '1.', '01', '-01', '+1', '1e2', '0x1', ' 1', '1 ', '--1', '00', '1.2.3'),
	)
}

describe('decimal patterns against the evaluation input check', () => {
	it('accepts exactly the inputs that evaluateExpression accepts', () => {
		const bound = fc.option(fc.integer({ min: -2500, max: 2500 }), { nil: undefined })
		fc.assert(fc.property(fc.integer({ min: 0, max: 3 }), bound, bound, fc.constantFrom('integer', 'decimal', 'money'), fc.context(), (scale, a, b, kind, context) => {
			const effectiveScale = kind === 'integer' ? 0 : scale
			const [low, high] = a !== undefined && b !== undefined && a > b ? [b, a] : [a, b]
			const type = {
				type: kind,
				...(kind === 'integer' ? {} : { scale: effectiveScale }),
				...(kind === 'money' ? { currency: 'TWD' } : {}),
				...(low === undefined ? {} : { min: fromUnits(BigInt(low), effectiveScale) }),
				...(high === undefined ? {} : { max: fromUnits(BigInt(high), effectiveScale) }),
			} as ExpressionValueType
			const validate = validator(type)
			fc.assert(fc.property(candidates(effectiveScale), (value) => {
				context.log(`${JSON.stringify(type)} ${value}`)
				expect(validate(value))
					.toBe(accepted(type, value))
			}), { numRuns: 40 })
		}), { numRuns: 60, seed: 20261209 })
	})

	// 產生的 pattern 會進到匯出的 JSON Schema，寫法也要穩定：同一個型別每次產生同一個字串。
	const fixedCases: [number, bigint | undefined, bigint | undefined, string][] = [
		[0, 12n, 17n, '^(?!(?:\\D*\\d){1001})(?:(?:1[2-7])(?:\\.0+)?)$'],
		[0, undefined, undefined, '^(?!(?:\\D*\\d){1001})(?:(?:\\d|[1-9]\\d{1,})(?:\\.0+)?|-(?:(?:\\d|[1-9]\\d{1,})(?:\\.0+)?))$'],
		[0, 0n, undefined, '^(?!(?:\\D*\\d){1001})(?:(?:\\d|[1-9]\\d{1,})(?:\\.0+)?|-(?:(?:0)(?:\\.0+)?))$'],
		[0, undefined, -7n, '^(?!(?:\\D*\\d){1001})(?:-(?:(?:[7-9]|[1-9]\\d{1,})(?:\\.0+)?))$'],
		[0, -3n, 0n, '^(?!(?:\\D*\\d){1001})(?:(?:0)(?:\\.0+)?|-(?:(?:[0-3])(?:\\.0+)?))$'],
		[1, 105n, 109n, '^(?!(?:\\D*\\d){1001})(?:(?:10)\\.[5-9]0*)$'],
		[2, -250n, 1003n, '^(?!(?:\\D*\\d){1001})(?:(?:0)(?:\\.\\d(?:\\d0*)?)?|(?:[1-9])(?:\\.\\d{1,2}0*)?|(?:10)(?:\\.0(?:[0-3]0*)?)?|-(?:(?:0)(?:\\.\\d(?:\\d0*)?)?|(?:1)(?:\\.\\d{1,2}0*)?|(?:2)(?:\\.[0-4](?:\\d0*)?)?|(?:2)\\.5(?:00*)?))$'],
		[1, 0n, 0n, '^(?!(?:\\D*\\d){1001})(?:(?:0)(?:\\.00*)?|-(?:(?:0)(?:\\.00*)?))$'],
	]

	it.each(fixedCases)('writes a stable pattern for scale %i from %s to %s', (scale, min, max, expected) => {
		expect(decimalPattern(scale, 1000, min, max))
			.toBe(expected)
	})

	it.each(fixedCases)('matches exactly the lattice values in range for scale %i from %s to %s', (scale, min, max) => {
		// 在端點附近的視窗裡列舉每個整數單位和它的各種寫法，和整數單位的 oracle 比較。
		const pattern = new RegExp(decimalPattern(scale, 1000, min, max), 'u')
		const anchors = [min ?? -40n, max ?? 40n, 0n]
		for (const anchor of anchors) {
			for (let units = anchor - 40n; units <= anchor + 40n; units++) {
				const inside = (min === undefined || units >= min) && (max === undefined || units <= max)
				const written = fromUnits(units, scale)
				// 結尾多寫零（D369）和 -0 都是同一個值。
				for (const value of [written, fromUnits(units * 10n, scale + 1), fromUnits(units * 1000n, scale + 3), units === 0n ? `-${written}` : written]) {
					expect(pattern.test(value), `${value} in ${min}..${max}`)
						.toBe(inside)
				}
				// 格點之間的值一律不接受。
				expect(pattern.test(`${fromUnits(units * 10n + 5n, scale + 1)}`))
					.toBe(false)
			}
		}
		for (const junk of ['', '-', 'abc', 'Stryker was here', '1.2.3', '--1', '+1']) {
			expect(pattern.test(junk), junk)
				.toBe(false)
		}
	})

	it('builds the pattern from integer units on the lattice', () => {
		const matches = (pattern: string, value: string) => new RegExp(pattern, 'u')
			.test(value)
		const pattern = decimalPattern(2, 1000, 105n, 2003n)
		expect(['1.05', '1.1', '9.99', '10', '19.99', '20', '20.03', '20.0', '1.050', '20.030'].every(value => matches(pattern, value)))
			.toBe(true)
		expect(['1.04', '1.0', '1', '20.04', '20.1', '21', '-1.05', '1.051', '20.0301'].some(value => matches(pattern, value)))
			.toBe(false)
		const negative = decimalPattern(1, 1000, -25n, -3n)
		expect(['-2.5', '-0.3', '-1', '-1.0', '-2', '-2.50'].every(value => matches(negative, value)))
			.toBe(true)
		expect(['-0.2', '-2.6', '0', '-0', '0.3', '-2.51'].some(value => matches(negative, value)))
			.toBe(false)
		// 沒有界的範圍：任何格點上的值。
		const any = decimalPattern(0, 1000)
		expect(['0', '-0', '7', '-123456789', '10', '1.0', '7.000'].every(value => matches(any, value)))
			.toBe(true)
		expect(['1.5', '00', '-', '1.', '1.00001'].some(value => matches(any, value)))
			.toBe(false)
		expect(toUnits('20.03', 2))
			.toBe(2003n)
		// 位數上限：不算正負號和小數點，最多 maxDigits 位，和求值時相同。
		const short = decimalPattern(2, 5)
		expect(['123.45', '-12345', '1.2000', '0.0000'].map(value => matches(short, value)))
			.toEqual([true, true, true, true])
		expect(['123.450', '123456', '-0.00000'].some(value => matches(short, value)))
			.toBe(false)
	})
})
