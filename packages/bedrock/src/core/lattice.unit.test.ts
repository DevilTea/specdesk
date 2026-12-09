import type { Interval } from './lattice'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { canonicalDecimal, ceilUnits, compareDecimal, floorUnits, fromUnits, intersectIntervals, intervalContains, latticeRange, onLattice, toUnits } from './lattice'
import { currencyOf, isCurrency, isEnumValue, isScale, latticeScale, MAX_SCALE } from './scalar'

// 格點和區間\uFF08D326 第 5 點\uFF09：和 BigInt 的整數單位 oracle 比較。
/** 隨機的十進位數：整數 n / 10^scale，寫成字串時可以帶結尾的零。 */
const decimals = fc.record({ n: fc.bigInt({ min: -5000n, max: 5000n }), scale: fc.integer({ min: 0, max: 4 }), padding: fc.integer({ min: 0, max: 2 }) })
	.map(({ n, scale, padding }) => ({ n, scale, text: fromUnits(n * 10n ** BigInt(padding), scale + padding) }))
const floorDivide = (a: bigint, b: bigint): bigint => a / b - (a % b !== 0n && a < 0n ? 1n : 0n)
/** oracle：值 n / 10^k 在 scale s 的格點上的 floor，用整數運算算。 */
function oracleFloor(n: bigint, k: number, s: number): bigint {
	return s >= k ? n * 10n ** BigInt(s - k) : floorDivide(n, 10n ** BigInt(k - s))
}

describe('lattice points', () => {
	it('converts values to integer units only when they are on the lattice', () => {
		expect(toUnits('1.25', 2))
			.toBe(125n)
		expect(toUnits('1.250', 2))
			.toBe(125n)
		expect(toUnits('1.255', 2))
			.toBeUndefined()
		expect(toUnits('-0.5', 1))
			.toBe(-5n)
		expect(toUnits('-0', 0))
			.toBe(0n)
		expect(toUnits('12', 3))
			.toBe(12000n)
		expect(onLattice('0.1', 0))
			.toBe(false)
		expect(onLattice('0.10', 1))
			.toBe(true)
		expect(fromUnits(-5n, 2))
			.toBe('-0.05')
		expect(fromUnits(0n, 2))
			.toBe('0.00')
		expect(fromUnits(1234n, 0))
			.toBe('1234')
		expect(fromUnits(-1234n, 1))
			.toBe('-123.4')
	})

	it('rounds to the nearest lattice point below and above', () => {
		expect(floorUnits('-1.25', 1))
			.toBe(-13n)
		expect(ceilUnits('-1.25', 1))
			.toBe(-12n)
		expect(floorUnits('1.25', 1))
			.toBe(12n)
		expect(ceilUnits('1.25', 1))
			.toBe(13n)
		expect(ceilUnits('-0.5', 0))
			.toBe(0n)
		expect(floorUnits('0', 2))
			.toBe(0n)
		expect(ceilUnits('0', 2))
			.toBe(0n)
		expect(ceilUnits('3', 0))
			.toBe(3n)
		// 值剛好在格點上\uFF08位數等於 scale\uFF09時不捨入，負數也一樣。
		expect([floorUnits('-1.25', 2), ceilUnits('-1.25', 2), floorUnits('-7', 0), ceilUnits('7', 0)])
			.toEqual([-125n, -125n, -7n, 7n])
	})

	it('agrees with the integer-unit oracle for random values and scales', () => {
		fc.assert(fc.property(decimals, fc.integer({ min: 0, max: 4 }), ({ n, scale, text }, s) => {
			const floor = oracleFloor(n, scale, s)
			const exact = s >= scale || n % 10n ** BigInt(scale - s) === 0n
			expect(floorUnits(text, s))
				.toBe(floor)
			expect(ceilUnits(text, s))
				.toBe(exact ? floor : floor + 1n)
			expect(toUnits(text, s))
				.toBe(exact ? floor : undefined)
			expect(onLattice(text, s))
				.toBe(exact)
			if (exact) {
				expect(toUnits(fromUnits(floor, s), s))
					.toBe(floor)
			}
		}))
	})

	it('writes the canonical form of a decimal (D369)', () => {
		expect(['1.250', '1.25', '-0.0', '0', '-0', '10.00', '-3.10', '7'].map(canonicalDecimal))
			.toEqual(['1.25', '1.25', '0', '0', '0', '10', '-3.1', '7'])
		fc.assert(fc.property(decimals, ({ n, scale, text }) => {
			const canonical = canonicalDecimal(text)
			expect(compareDecimal(canonical, text))
				.toBe(0)
			expect(canonical)
				.not.toMatch(/\.\d*0$|^-0$|\.$/)
			expect(canonicalDecimal(fromUnits(n, scale)))
				.toBe(canonical)
		}))
	})

	it('compares decimals exactly', () => {
		fc.assert(fc.property(decimals, decimals, (a, b) => {
			const left = a.n * 10n ** BigInt(b.scale)
			const right = b.n * 10n ** BigInt(a.scale)
			expect(compareDecimal(a.text, b.text))
				.toBe(left < right ? -1 : left > right ? 1 : 0)
		}))
		expect(compareDecimal('1.50', '1.5'))
			.toBe(0)
		expect(compareDecimal('-0', '0'))
			.toBe(0)
	})
})

const bound = fc.option(fc.record({ value: decimals.map(item => item.text), inclusive: fc.boolean() }), { nil: undefined })
const intervals = fc.record({ lower: bound, upper: bound })
	.map(({ lower, upper }): Interval => ({ ...(lower ? { lower } : {}), ...(upper ? { upper } : {}) }))

describe('intervals', () => {
	it('checks membership with open and closed ends', () => {
		const interval: Interval = { lower: { value: '0', inclusive: false }, upper: { value: '1.5', inclusive: true } }
		expect(['0', '0.0001', '1.5', '1.50', '1.5001', '-1'].map(value => intervalContains(interval, value)))
			.toEqual([false, true, true, true, false, false])
		expect(intervalContains({}, '-99'))
			.toBe(true)
		expect(intervalContains({ lower: { value: '2', inclusive: true } }, '2'))
			.toBe(true)
		expect(intervalContains({ upper: { value: '2', inclusive: false } }, '2'))
			.toBe(false)
	})

	it('maps an interval onto the lattice', () => {
		expect(latticeRange({ lower: { value: '0', inclusive: false }, upper: { value: '0.01', inclusive: false } }, 2))
			.toStrictEqual({ empty: true })
		expect(latticeRange({ lower: { value: '0', inclusive: false }, upper: { value: '0.02', inclusive: false } }, 2))
			.toStrictEqual({ empty: false, min: 1n, max: 1n })
		expect(latticeRange({ lower: { value: '999', inclusive: false }, upper: { value: '1000', inclusive: false } }, 0))
			.toStrictEqual({ empty: true })
		expect(latticeRange({ lower: { value: '0.05', inclusive: true } }, 1))
			.toStrictEqual({ empty: false, min: 1n })
		expect(latticeRange({ upper: { value: '0.05', inclusive: true } }, 1))
			.toStrictEqual({ empty: false, max: 0n })
		expect(latticeRange({}, 3))
			.toStrictEqual({ empty: false })
	})

	it('agrees with brute-force enumeration of lattice points', () => {
		fc.assert(fc.property(intervals, fc.integer({ min: 0, max: 3 }), (interval, scale) => {
			const range = latticeRange(interval, scale)
			// 端點最大是 5000，scale 3 時是 5,000,000 個單位；只在端點附近的視窗列舉。
			const anchors = [interval.lower, interval.upper].flatMap(item => item ? [floorUnits(item.value, scale)] : [0n])
			for (const anchor of anchors) {
				for (let units = anchor - 3n; units <= anchor + 3n; units++) {
					const inside = intervalContains(interval, fromUnits(units, scale))
					const predicted = !range.empty && (range.min === undefined || units >= range.min) && (range.max === undefined || units <= range.max)
					expect(predicted, `${units}`)
						.toBe(inside)
				}
			}
		}))
	})

	it('intersects intervals exactly', () => {
		fc.assert(fc.property(intervals, intervals, decimals, (a, b, { text }) => {
			expect(intervalContains(intersectIntervals(a, b), text))
				.toBe(intervalContains(a, text) && intervalContains(b, text))
		}))
		expect(intersectIntervals({ lower: { value: '1', inclusive: true } }, { lower: { value: '1.0', inclusive: false } }))
			.toEqual({ lower: { value: '1', inclusive: false } })
		expect(intersectIntervals({}, {}))
			.toEqual({})
		expect(intersectIntervals({ upper: { value: '3', inclusive: true } }, { upper: { value: '2', inclusive: true } }))
			.toEqual({ upper: { value: '2', inclusive: true } })
	})
})

describe('scalar types', () => {
	it('shares the currency, scale, lattice and single-line rules', () => {
		expect([isCurrency('TWD'), isCurrency('twd'), isCurrency('TWDX'), isCurrency(1)])
			.toEqual([true, false, false, false])
		expect([isScale(0), isScale(MAX_SCALE), isScale(MAX_SCALE + 1), isScale(-1), isScale(1.5), isScale('2')])
			.toEqual([true, true, false, false, false, false])
		expect([latticeScale({ type: 'integer' }), latticeScale({ type: 'decimal', scale: 3 }), latticeScale({ type: 'money', currency: 'TWD', scale: 2 })])
			.toEqual([0, 3, 2])
		expect([currencyOf({ type: 'integer' }), currencyOf({ type: 'decimal', scale: 1 }), currencyOf({ type: 'money', currency: 'TWD', scale: 2 })])
			.toEqual([undefined, undefined, 'TWD'])
		expect(['IN_PROGRESS', 'in progress', '處理中', '1', ' padded '].every(isEnumValue))
			.toBe(true)
		expect(['', ' ', '\t\u3000', 'a\nb', 'a\rb', 'a\vb', 'a\fb', 'a\u0085b', 'a\u2028b', 'a\u2029b', 1, null].some(isEnumValue))
			.toBe(false)
	})
})
