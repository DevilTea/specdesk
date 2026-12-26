import type { SearchStats } from './proof-probe'
import type { Point, Relaxation } from './relaxation'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { addRational, compareRational, multiplyRational, rational, ZERO } from './rational'
import { floorOf, relaxation } from './relaxation'

// 放鬆問題的可行性：找到的點一定真的在每個界和每一列裡；說不可行時，整數點也不會有。大多數的問題一開始的那組值就成立，用 number 看一次就結束，所以另外測放不進安全整數的數。
const BIG = BigInt(Number.MAX_SAFE_INTEGER)

/** oracle：照定義用有理數算，這個點在不在每個界和每一列裡。 */
function holds({ lower, upper, rows }: Relaxation, point: Point): boolean {
	const values = point.map(value => typeof value === 'bigint' ? rational(value) : value)
	const inside = (value: typeof ZERO, min: bigint | undefined, max: bigint | undefined): boolean =>
		(min === undefined || compareRational(value, rational(min)) >= 0) && (max === undefined || compareRational(value, rational(max)) <= 0)
	return values.every((value, index) => inside(value, lower[index], upper[index]))
		&& rows.every(({ coefficients, min, max }) => inside([...coefficients].reduce((sum, [variable, coefficient]) => addRational(sum, multiplyRational(rational(coefficient), values[variable]!)), ZERO), min, max))
}

function row(coefficients: readonly bigint[], min?: bigint, max?: bigint) {
	return { coefficients: new Map([...coefficients.entries()].filter(([, coefficient]) => coefficient !== 0n)), ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) }
}

function nothing(): void {}

describe('relaxation', () => {
	it('finds a point inside every bound and row, or there is no integer point either', () => {
		const coefficients = fc.array(fc.bigInt({ min: -3n, max: 3n }), { minLength: 3, maxLength: 3 })
			.filter(items => items.some(item => item !== 0n))
		const bound = fc.option(fc.bigInt({ min: -8n, max: 8n }), { nil: undefined })
		const near = fc.option(fc.array(fc.oneof(fc.bigInt({ min: -9n, max: 9n }), fc.bigInt({ min: -9n, max: 9n })
			.map(n => rational(2n * n + 1n, 2n))), { minLength: 3, maxLength: 3 }), { nil: undefined })
		const seen = new Set<string>()
		fc.assert(fc.property(fc.array(fc.tuple(coefficients, bound, bound), { minLength: 1, maxLength: 4 }), near, (parts, from) => {
			const problem: Relaxation = {
				lower: [0n, 0n, -4n],
				upper: [4n, 4n, 0n],
				// 界反過來的列，搜尋在解之前就排除了。
				rows: parts.map(([items, min, max]) => min !== undefined && max !== undefined && min > max ? row(items, max, min) : row(items, min, max)),
				near: from,
			}
			const point = relaxation(problem, nothing)
			seen.add(point === undefined ? 'none' : point.every(value => typeof value === 'bigint') ? 'integers' : 'fractions')
			if (point)
				return holds(problem, point)
			for (let x = 0n; x <= 4n; x++) {
				for (let y = 0n; y <= 4n; y++) {
					for (let z = -4n; z <= 0n; z++) {
						if (holds(problem, [x, y, z]))
							return false
					}
				}
			}
			return true
		}), { numRuns: 2_000 })
		expect(seen)
			.toEqual(new Set(['none', 'integers', 'fractions']))
	})

	it('starts from the bounds, or as near to the given point as they allow', () => {
		const problem: Relaxation = { lower: [1n, undefined, undefined, 0n, 0n, 0n], upper: [9n, 5n, undefined, 9n, 9n, 9n], rows: [] }
		expect(relaxation(problem, nothing))
			.toEqual([1n, 5n, 0n, 0n, 0n, 0n])
		expect(relaxation({ ...problem, near: [0n, 7n, -3n, rational(-1n, 2n), rational(7n, 2n), 12n] }, nothing))
			.toEqual([1n, 5n, -3n, 0n, 3n, 9n])
		expect([floorOf(-2n), floorOf(rational(-3n, 2n))])
			.toEqual([-2n, -2n])
	})

	it('does not round what does not fit in a safe integer', () => {
		// 用 number 算時，2^53 和 2^53 + 1 分不出來：係數、界、變數的值和加起來的結果各放一次。
		const edge = BIG + 1n
		const problems: readonly (readonly [Relaxation, boolean])[] = [
			// 值。
			[{ lower: [edge + 1n], upper: [edge + 1n], rows: [row([1n], undefined, edge)] }, false],
			[{ lower: [edge + 1n], upper: [edge + 1n], rows: [row([1n], undefined, edge + 1n)] }, true],
			// 係數。
			[{ lower: [1n], upper: [1n], rows: [row([edge + 1n], undefined, edge)] }, false],
			[{ lower: [1n], upper: [1n], rows: [row([edge + 1n], edge + 1n, edge + 1n)] }, true],
			// 相乘的結果。
			[{ lower: [3n], upper: [3n], rows: [row([BIG], undefined, 3n * BIG - 1n)] }, false],
			[{ lower: [3n], upper: [3n], rows: [row([BIG], 3n * BIG, 3n * BIG)] }, true],
			// 中途超出、最後又回來。
			[{ lower: [BIG, 2n, BIG], upper: [BIG, 2n, BIG], rows: [row([1n, 1n, -1n], undefined, 1n)] }, false],
			[{ lower: [BIG, 2n, BIG], upper: [BIG, 2n, BIG], rows: [row([1n, 1n, -1n], 2n, 2n)] }, true],
			[{ lower: [-BIG, 2n, -BIG], upper: [-BIG, 2n, -BIG], rows: [row([1n, -1n, -1n], -1n)] }, false],
			// 界。
			[{ lower: [BIG], upper: [BIG], rows: [row([1n], edge + 1n)] }, false],
			[{ lower: [-BIG], upper: [-BIG], rows: [row([1n], undefined, -edge - 1n)] }, false],
		]
		for (const [index, [problem, possible]] of problems.entries()) {
			const point = relaxation(problem, nothing)
			expect(point !== undefined, `problem ${index}`)
				.toBe(possible)
			expect(point === undefined || holds(problem, point))
				.toBe(true)
		}
	})

	it('counts every coefficient once for looking at the rows, and more only when it has to pivot', () => {
		const spent = (problem: Relaxation): number[] => {
			const amounts: number[] = []
			relaxation(problem, work => void amounts.push(work))
			return amounts
		}
		const bounds = { lower: [0n, 0n, 0n], upper: [9n, 9n, 9n] }
		expect(spent({ ...bounds, rows: [row([1n, 1n, 0n], undefined, 5n), row([1n, 2n, 3n], undefined, 5n)] }))
			.toEqual([2, 3])
		// 第一列就超出界：其他列照樣記，之後的 pivot 另外算。
		const pivots = spent({ ...bounds, rows: [row([1n, 1n, 0n], 5n), row([1n, 2n, 3n], undefined, 5n)] })
		expect(pivots.slice(0, 2))
			.toEqual([2, 3])
		expect(pivots.length)
			.toBeGreaterThan(2)
	})

	it('measures the pivots and the largest number of the table, with or without a pivot', () => {
		const measured = (min?: bigint) => {
			const stats: SearchStats = { nodes: 0, cases: 0, work: 0, variables: 2, rows: 1, splits: 0, branches: 0, pivots: 0, simplex: 0, largest: 0n }
			const point = relaxation({ lower: [0n, 0n], upper: [9n, 9n], rows: [row([3n, -7n], min)] }, nothing, stats)
			return { point, pivots: stats.pivots, largest: stats.largest }
		}
		expect(measured())
			.toEqual({ point: [0n, 0n], pivots: 0, largest: 7n })
		// 3x − 7y ≥ 5：x 換成 5/3。
		expect(measured(5n))
			.toEqual({ point: [rational(5n, 3n), 0n], pivots: 1, largest: 7n })
		expect(measured(28n))
			.toEqual({ point: undefined, pivots: 1, largest: 7n })
	})
})
