import type { DecisionNumericLiteral } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { compareNumeric, equalValues, isIntegral, parseNumeric } from '../core/decimal'

const i = (value: string): DecisionNumericLiteral => ({ type: 'integer', value })
const n = (value: string): DecisionNumericLiteral => ({ type: 'number', value })

describe('exact numeric model', () => {
	it.each([
		[i('9007199254740993'), i('9007199254740992'), 1],
		[n('0.000000000000000000000001'), i('0'), 1],
		[n('-0.01'), n('-0.1'), 1],
		[n('-100.01'), i('-100'), -1],
		[n('0.1000'), n('0.1'), 0],
		[n('-0.000'), i('0'), 0],
		[i('100'), n('100.000'), 0],
		[n('0.0012'), n('0.0013'), -1],
		[n('1.01'), n('1.001'), 1],
		[i('9'.repeat(2000)), i(`1${'0'.repeat(2000)}`), -1],
	] as const)('compares exact values %#', (left, right, expected) => {
		expect(compareNumeric(left, right))
			.toBe(expected)
		expect(compareNumeric(right, left))
			.toBe(expected === 0 ? 0 : -expected)
	})
	it.each(['', ' 1', '1 ', '1\n', '+1', '01', '-01', '.', '1.', '.1', '1e2', 'NaN', 'Infinity', '0x10'])('rejects malformed decimal %j', (value) => {
		expect(() => parseNumeric(n(value)))
			.toThrow(TypeError)
	})
	it('rejects fractional integer spellings and detects mathematical integers', () => {
		expect(() => parseNumeric(i('1.0')))
			.toThrow(TypeError)
		expect(isIntegral(n('12.000')))
			.toBe(true)
		expect(isIntegral(n('12.001')))
			.toBe(false)
		expect(isIntegral(n('-0.0')))
			.toBe(true)
		expect(isIntegral(i('10')))
			.toBe(true)
	})
	it('keeps equality typed without implicit coercion', () => {
		expect(equalValues(i('1'), n('1.00')))
			.toBe(true)
		expect(equalValues({ type: 'enum', value: 'x' }, { type: 'enum', value: 'y' }))
			.toBe(false)
		expect(equalValues({ type: 'boolean', value: true }, { type: 'boolean', value: true }))
			.toBe(true)
		expect(() => equalValues(i('1'), { type: 'boolean', value: true }))
			.toThrow(TypeError)
	})
	it('agrees with independent scaled BigInt comparison', () => {
		const decimal = fc.tuple(fc.bigInt({ min: -(10n ** 80n), max: 10n ** 80n }), fc.integer({ min: 0, max: 100 }))
		const spell = (coefficient: bigint, scale: number): DecisionNumericLiteral => {
			const magnitude = (coefficient < 0n ? -coefficient : coefficient).toString()
				.padStart(scale + 1, '0')
			const digits = scale ? `${magnitude.slice(0, -scale)}.${magnitude.slice(-scale)}` : magnitude
			return { type: scale ? 'number' : 'integer', value: (coefficient < 0n ? '-' : '') + digits }
		}
		fc.assert(fc.property(decimal, decimal, ([a, sa], [b, sb]) => {
			const x = a * 10n ** BigInt(sb)
			const y = b * 10n ** BigInt(sa)
			expect(compareNumeric(spell(a, sa), spell(b, sb)))
				.toBe(x < y ? -1 : x > y ? 1 : 0)
		}), { numRuns: 5000, seed: 20261206 })
	})
	it('names malformed literals and mixed kinds distinctly', () => {
		expect(() => parseNumeric(n('1.')))
			.toThrow(new TypeError('Invalid numeric literal'))
		// 數值和非數值比較時是種類不相容，不是把布林值當成不合法的數字。
		expect(() => equalValues(i('1'), { type: 'boolean', value: true }))
			.toThrow(new TypeError('Incompatible value kinds'))
		expect(() => equalValues({ type: 'enum', value: '1' }, n('1')))
			.toThrow(new TypeError('Incompatible value kinds'))
	})
	it('treats every spelling of zero as the same value', () => {
		const zeros = [i('0'), i('-0'), n('0.000'), n('-0.0')]
		for (const left of zeros) {
			for (const right of zeros) {
				expect(compareNumeric(left, right))
					.toBe(0)
				expect(equalValues(left, right))
					.toBe(true)
			}
			expect(isIntegral(left))
				.toBe(true)
		}
	})
})
