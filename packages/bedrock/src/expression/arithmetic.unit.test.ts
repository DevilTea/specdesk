import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { add, compare, divide, DivisionByZero, exact, format, multiply, rescale, subtract } from './arithmetic'

/** 寫出來的小數位數（`"0.50"` 是 2）。 */
function writtenScale(value: string): number {
	const point = value.indexOf('.')
	return point < 0 ? 0 : value.length - point - 1
}

const decimal = fc.tuple(fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }), fc.integer({ min: 0, max: 12 }))
	.map(([n, scale]) => ({ n, scale }))
const text = decimal.map(value => format(value, value.scale))
const modes = fc.constantFrom('half-up', 'half-even', 'down', 'up', 'floor', 'ceiling' as const)

/** 參考實作：用有理數（分子、分母都是 bigint）算捨入，和 arithmetic.ts 的寫法無關。 */
function reference(num: bigint, den: bigint, mode: string): bigint {
	if (den < 0n) {
		num = -num
		den = -den
	}
	const floor = num >= 0n ? num / den : -((-num + den - 1n) / den)
	const fraction2 = (num - floor * den) * 2n
	const ceil = floor + 1n
	const exactHit = num % den === 0n
	if (exactHit)
		return floor
	switch (mode) {
		case 'floor':
			return floor
		case 'ceiling':
			return ceil
		case 'down':
			return num >= 0n ? floor : ceil
		case 'up':
			return num >= 0n ? ceil : floor
		case 'half-up':
			return fraction2 > den ? ceil : fraction2 < den ? floor : (num >= 0n ? ceil : floor)
		default:
			return fraction2 > den ? ceil : fraction2 < den ? floor : (floor % 2n === 0n ? floor : ceil)
	}
}

describe('exact decimal arithmetic', () => {
	it('parses and formats exactly, without JS numbers', () => {
		expect(exact('1080.00'))
			.toEqual({ n: 1080n, scale: 0 })
		expect(format(exact('1080.00'), 2))
			.toBe('1080.00')
		expect(format(exact('-0.5'), 3))
			.toBe('-0.500')
		expect(format({ n: 0n, scale: 0 }, 2))
			.toBe('0.00')
		expect(format(exact('12345678901234567890.123456789'), 9))
			.toBe('12345678901234567890.123456789')
		expect(() => format(exact('0.125'), 2))
			.toThrow(RangeError)
		expect(() => exact('1.5', true))
			.toThrow(TypeError)
		expect(() => exact('01'))
			.toThrow(TypeError)
	})

	it('round-trips any value through format and exact', () => {
		fc.assert(fc.property(decimal, (value) => {
			const back = exact(format(value, value.scale))
			expect(compare(back, value))
				.toBe(0)
		}))
	})

	it('adds, subtracts, multiplies and compares like scaled integers', () => {
		fc.assert(fc.property(decimal, decimal, (a, b) => {
			const scale = Math.max(a.scale, b.scale)
			const x = a.n * 10n ** BigInt(scale - a.scale)
			const y = b.n * 10n ** BigInt(scale - b.scale)
			expect(compare(add(a, b), { n: x + y, scale }))
				.toBe(0)
			expect(compare(subtract(a, b), { n: x - y, scale }))
				.toBe(0)
			expect(compare(subtract(add(a, b), b), a))
				.toBe(0)
			expect(compare(multiply(a, b), { n: a.n * b.n, scale: a.scale + b.scale }))
				.toBe(0)
			expect(compare(a, b))
				.toBe(x < y ? -1 : x > y ? 1 : 0)
		}))
	})

	it('rounds division and rescaling exactly like a rational reference for every mode', () => {
		fc.assert(fc.property(decimal, decimal.filter(value => value.n !== 0n), fc.integer({ min: 0, max: 10 }), modes, (a, b, scale, mode) => {
			// a / b = (a.n / 10^a.scale) / (b.n / 10^b.scale)；結果乘上 10^scale 之後捨入。
			const num = a.n * 10n ** BigInt(b.scale + scale)
			const den = b.n * 10n ** BigInt(a.scale)
			expect(divide(a, b, scale, mode))
				.toEqual({ n: reference(num, den, mode), scale })
			const down = rescale(a, scale, mode)
			expect(down)
				.toEqual(scale >= a.scale ? { n: a.n * 10n ** BigInt(scale - a.scale), scale } : { n: reference(a.n, 10n ** BigInt(a.scale - scale), mode), scale })
		}))
	})

	it('handles the half cases of each rounding mode', () => {
		const cases: [string, Record<string, string>][] = [
			['2.5', { 'half-up': '3', 'half-even': '2', 'down': '2', 'up': '3', 'floor': '2', 'ceiling': '3' }],
			['3.5', { 'half-up': '4', 'half-even': '4', 'down': '3', 'up': '4', 'floor': '3', 'ceiling': '4' }],
			['-2.5', { 'half-up': '-3', 'half-even': '-2', 'down': '-2', 'up': '-3', 'floor': '-3', 'ceiling': '-2' }],
			['-2.4', { 'half-up': '-2', 'half-even': '-2', 'down': '-2', 'up': '-3', 'floor': '-3', 'ceiling': '-2' }],
			['2.6', { 'half-up': '3', 'half-even': '3', 'down': '2', 'up': '3', 'floor': '2', 'ceiling': '3' }],
		]
		for (const [value, expected] of cases) {
			for (const [mode, result] of Object.entries(expected)) {
				expect(format(rescale(exact(value), 0, mode as 'half-up'), 0), `${value} ${mode}`)
					.toBe(result)
			}
		}
		expect(format(divide(exact('10'), exact('-4'), 0, 'half-even'), 0))
			.toBe('-2')
		expect(format(divide(exact('1'), exact('3'), 4, 'half-up'), 4))
			.toBe('0.3333')
		expect(format(divide(exact('1.000'), exact('0.1'), 0, 'down'), 0))
			.toBe('10')
		// 除得盡時不捨入，任何模式都一樣。
		for (const mode of ['half-up', 'half-even', 'down', 'up', 'floor', 'ceiling'] as const) {
			expect([format(divide(exact('6'), exact('3'), 0, mode), 0), format(divide(exact('-6'), exact('3'), 0, mode), 0), format(rescale(exact('2.50'), 1, mode), 1)], mode)
				.toEqual(['2', '-2', '2.5'])
		}
	})

	it('refuses to divide by zero', () => {
		expect(() => divide(exact('1'), exact('0.00'), 2, 'half-up'))
			.toThrow(DivisionByZero)
	})

	it('keeps formatted text and parsing consistent for generated strings', () => {
		fc.assert(fc.property(text, (value) => {
			expect(format(exact(value), writtenScale(value)))
				.toBe(value)
		}))
	})
})
