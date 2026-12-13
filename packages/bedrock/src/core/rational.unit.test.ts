import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { addRational, ceilDivide, compareRational, divideRational, floorDivide, floorRational, gcdOf, isIntegerRational, multiplyRational, rational, subtractRational, ZERO } from './rational'

// 精確有理數（D345）：和「交叉相乘」的整數 oracle 比較，不經過 JS number。
const integers = fc.bigInt({ min: -60n, max: 60n })
const denominators = integers.filter(value => value !== 0n)
const fractions = fc.tuple(integers, denominators)

describe('rational numbers', () => {
	it('keeps one representation per value: positive denominator, coprime parts', () => {
		expect(rational(6n, -4n))
			.toEqual({ n: -3n, d: 2n })
		expect(rational(-6n, -4n))
			.toEqual({ n: 3n, d: 2n })
		expect(rational(0n, -7n))
			.toEqual({ n: 0n, d: 1n })
		expect(rational(5n))
			.toEqual({ n: 5n, d: 1n })
		expect(ZERO)
			.toEqual({ n: 0n, d: 1n })
		expect(() => rational(1n, 0n))
			.toThrow(RangeError)
		expect(() => divideRational(rational(1n), ZERO))
			.toThrow(RangeError)
	})

	it('normalizes every result', () => {
		fc.assert(fc.property(fractions, ([n, d]) => {
			const value = rational(n, d)
			expect(value.d > 0n)
				.toBe(true)
			expect(gcdOf([value.n, value.d]))
				.toBe(1n)
			expect(value.n * d)
				.toBe(n * value.d)
		}), { numRuns: 200, seed: 20261213 })
	})

	it('matches integer cross-multiplication for arithmetic and comparison', () => {
		fc.assert(fc.property(fractions, fractions, ([an, ad], [bn, bd]) => {
			const a = rational(an, ad)
			const b = rational(bn, bd)
			expect(addRational(a, b))
				.toEqual(rational(an * bd + bn * ad, ad * bd))
			expect(subtractRational(a, b))
				.toEqual(rational(an * bd - bn * ad, ad * bd))
			expect(multiplyRational(a, b))
				.toEqual(rational(an * bn, ad * bd))
			if (bn !== 0n) {
				expect(divideRational(a, b))
					.toEqual(rational(an * bd, ad * bn))
			}
			// 兩邊同乘正的 |ad × bd|，大小關係不變。
			const sign = (ad < 0n) === (bd < 0n) ? 1n : -1n
			const left = an * bd * sign
			const right = bn * ad * sign
			expect(compareRational(a, b))
				.toBe(left < right ? -1 : left > right ? 1 : 0)
		}), { numRuns: 300, seed: 20261213 })
	})

	it('rounds integer division toward negative and positive infinity', () => {
		expect(floorDivide(7n, 2n))
			.toBe(3n)
		expect(floorDivide(-7n, 2n))
			.toBe(-4n)
		expect(floorDivide(-8n, 2n))
			.toBe(-4n)
		expect(ceilDivide(7n, 2n))
			.toBe(4n)
		expect(ceilDivide(-7n, 2n))
			.toBe(-3n)
		expect(ceilDivide(8n, 2n))
			.toBe(4n)
		fc.assert(fc.property(integers, fc.bigInt({ min: 1n, max: 9n }), (n, d) => {
			const floor = floorDivide(n, d)
			expect(floor * d <= n && n < (floor + 1n) * d)
				.toBe(true)
			const ceil = ceilDivide(n, d)
			expect((ceil - 1n) * d < n && n <= ceil * d)
				.toBe(true)
			expect(floorRational(rational(n, d)))
				.toBe(floor)
		}), { numRuns: 200, seed: 20261213 })
	})

	it('tells integers from fractions', () => {
		expect(isIntegerRational(rational(4n, 2n)))
			.toBe(true)
		expect(isIntegerRational(rational(3n, 2n)))
			.toBe(false)
	})

	it('takes the greatest common divisor without signs', () => {
		expect(gcdOf([]))
			.toBe(0n)
		expect(gcdOf([0n, 0n]))
			.toBe(0n)
		expect(gcdOf([-12n, 18n, 30n]))
			.toBe(6n)
		expect(gcdOf([-7n]))
			.toBe(7n)
	})
})
