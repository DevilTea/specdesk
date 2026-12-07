import type { FiniteEdge, FiniteValue } from './finite-theory'
import type { NumericNode, OrderEdge } from './numeric-theory'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { solveFinite } from './finite-theory'
import { solveNumeric } from './numeric-theory'
import { Budget, SolverLimit } from './solver-types'

describe('numeric theory boundaries', () => {
	it('agrees with an exhaustive bounded order oracle for mixed integer and dense variables', () => {
		const membership = fc.constantFrom<NumericNode['membership']>('integer', 'noninteger', 'any')
		const edge = fc.record({ from: fc.integer({ min: 0, max: 5 }), to: fc.integer({ min: 0, max: 5 }), strict: fc.boolean() })
		const grid = Array.from({ length: 25 }, (_, index) => (index - 12) / 8)
		const anchors = [-1.5, 0, 1.5]
		fc.assert(fc.property(fc.tuple(membership, membership, membership), fc.array(edge, { maxLength: 12 }), (memberships, generated) => {
			const nodes: NumericNode[] = [
				...memberships.map(membership => ({ membership })),
				...anchors.map(value => ({ membership: 'any' as const, constant: { type: 'number' as const, value: String(value) } })),
			]
			const edges = [...generated, ...memberships.flatMap((_, index) => [
				{ from: 3, to: index, strict: false },
				{ from: index, to: 5, strict: false },
			])]
			function matches(value: number, membership: NumericNode['membership']): boolean {
				return membership === 'any' || Number.isInteger(value) === (membership === 'integer')
			}
			function accepts(values: number[]): boolean {
				return edges.every(({ from, to, strict }) => strict ? values[from]! < values[to]! : values[from]! <= values[to]!)
			}
			const domains = memberships.map(membership => grid.filter(value => matches(value, membership)))
			// Three variables need at most three interior grid points between adjacent anchors.
			const oracle = domains[0]!.some(a => domains[1]!.some(b => domains[2]!.some(c => accepts([a, b, c, ...anchors]))))
			const result = solveNumeric(nodes, edges, new Budget(10_000))
			expect(result !== undefined)
				.toBe(oracle)
			if (result) {
				const values = result.map(literal => Number(literal.value))
				expect(values.slice(3))
					.toEqual(anchors)
				expect(values.slice(0, 3)
					.every((value, index) => matches(value, memberships[index]!)))
					.toBe(true)
				expect(accepts(values))
					.toBe(true)
			}
		}), { numRuns: 500, seed: 20261207 })
	})
	it('preserves fixed integer and decimal anchors with valid canonical witness representation', () => {
		const nodes: NumericNode[] = [
			{ constant: { type: 'number', value: '-10.2000' }, membership: 'noninteger' },
			{ constant: { type: 'integer', value: '-3' }, membership: 'integer' },
			{ constant: { type: 'number', value: '-0.000' }, membership: 'integer' },
			{ constant: { type: 'number', value: '0.0001250' }, membership: 'any' },
			{ constant: { type: 'number', value: '1.200000' }, membership: 'any' },
		]
		const edges: OrderEdge[] = nodes.slice(1)
			.map((_, index) => ({ from: index, to: index + 1, strict: true }))
		expect(solveNumeric(nodes, edges, new Budget(10_000)))
			.toEqual([
				{ type: 'number', value: '-10.2' },
				{ type: 'integer', value: '-3' },
				{ type: 'integer', value: '0' },
				{ type: 'number', value: '0.000125' },
				{ type: 'number', value: '1.2' },
			])
	})
	it('respects non-strict equal anchors and integer boundaries at negative offsets', () => {
		const nodes: NumericNode[] = [
			{ constant: { type: 'number', value: '-2.1' }, membership: 'any' },
			{ membership: 'integer' },
			{ constant: { type: 'integer', value: '-2' }, membership: 'any' },
		]
		expect(solveNumeric(nodes, [{ from: 0, to: 1, strict: true }, { from: 1, to: 2, strict: false }], new Budget(10_000))?.[1])
			.toEqual({ type: 'integer', value: '-2' })
		expect(solveNumeric(nodes, [{ from: 0, to: 1, strict: true }, { from: 1, to: 2, strict: true }], new Budget(10_000)))
			.toBeUndefined()
		expect(solveNumeric([{ membership: 'integer' }, { membership: 'noninteger' }], [{ from: 0, to: 1, strict: false }, { from: 1, to: 0, strict: false }], new Budget(10_000)))
			.toBeUndefined()
	})
})
describe('finite theory boundaries', () => {
	it('checks domain intersections and inequalities against an independent exhaustive oracle', () => {
		const values: FiniteValue[] = ['a', 'b', 'c']
		const domains = fc.array(fc.subarray([...values]), { minLength: 4, maxLength: 4 })
		const edge = fc.record({ left: fc.integer({ min: 0, max: 3 }), right: fc.integer({ min: 0, max: 3 }), equal: fc.boolean() })
		fc.assert(fc.property(domains, fc.array(edge, { maxLength: 10 }), (nodes, edges) => {
			function accepts(assignment: readonly FiniteValue[], edge: FiniteEdge): boolean {
				return (assignment[edge.left] === assignment[edge.right]) === edge.equal
			}
			const oracle = nodes[0]!.flatMap(a => nodes[1]!.flatMap(b => nodes[2]!.flatMap(c => nodes[3]!.map(d => [a, b, c, d]))))
				.some(assignment => edges.every(edge => accepts(assignment, edge)))
			const result = solveFinite(nodes, edges, new Budget(10_000))
			expect(result !== undefined)
				.toBe(oracle)
			if (result) {
				expect(result)
					.toHaveLength(nodes.length)
				expect(result.every((value, index) => nodes[index]!.includes(value)))
					.toBe(true)
				expect(edges.every(edge => accepts(result, edge)))
					.toBe(true)
			}
		}), { numRuns: 500, seed: 20261206 })
	})
	it('distinguishes empty domains from an empty conjunction and supports mixed finite values', () => {
		expect(solveFinite([], [], new Budget(10_000)))
			.toEqual([])
		expect(solveFinite([[]], [], new Budget(10_000)))
			.toBeUndefined()
		expect(solveFinite([[false, true], ['a']], [{ left: 0, right: 1, equal: true }], new Budget(10_000)))
			.toBeUndefined()
		expect(solveFinite([[false, true], ['a']], [{ left: 0, right: 1, equal: false }], new Budget(10_000)))
			.toEqual([false, 'a'])
	})
})
describe('resource accounting', () => {
	it('allows using exactly the budget but fails closed on the next positive charge', () => {
		const budget = new Budget(3)
		budget.tick(2)
		budget.tick()
		budget.tick(0)
		expect(() => budget.tick())
			.toThrow(SolverLimit)
		expect(() => new Budget(0)
			.tick(1))
			.toThrow('Solver work limit exceeded')
	})
	it('charges for exact decimal precision and finite domain traversal before producing a witness', () => {
		const large = { type: 'number', value: `0.${'0'.repeat(10_000)}1` } as const
		expect(() => solveNumeric([{ membership: 'any', constant: large }], [], new Budget(100)))
			.toThrow(SolverLimit)
		expect(() => solveFinite([Array.from({ length: 100 }, (_, i) => String(i))], [], new Budget(10)))
			.toThrow(SolverLimit)
	})
})

describe('exact solver witness boundaries', () => {
	it('materializes a dense strict chain inside an extremely narrow negative interval', () => {
		const anchor = { type: 'number', value: `-0.${'0'.repeat(79)}1` } as const
		const nodes: NumericNode[] = [
			{ constant: anchor, membership: 'noninteger' },
			...Array.from({ length: 24 }, () => ({ membership: 'noninteger' as const })),
			{ constant: { type: 'integer', value: '0' }, membership: 'integer' },
		]
		const edges = nodes.slice(1)
			.map((_, index) => ({ from: index, to: index + 1, strict: true }))
		const result = solveNumeric(nodes, edges, new Budget(100_000))
		expect(result)
			.toBeDefined()
		// Independent exact integer oracle at a precision finer than every witness.
		const scale = 100
		const units = (text: string): bigint => {
			const negative = text.startsWith('-')
			const [whole, fraction = ''] = (negative ? text.slice(1) : text).split('.')
			if (fraction.length > scale)
				throw new Error('unexpected witness precision')
			const value = BigInt(whole! + fraction.padEnd(scale, '0'))
			return negative ? -value : value
		}
		const values = result!.map(literal => units(literal.value))
		expect(values[0])
			.toBe(units(anchor.value))
		expect(values.at(-1))
			.toBe(0n)
		for (let index = 1; index < values.length; index++) {
			expect(values[index]!)
				.toBeGreaterThan(values[index - 1]!)
		}
		expect(values.slice(0, -1)
			.every(value => value % (10n ** BigInt(scale)) !== 0n))
			.toBe(true)
	})
	it('distinguishes an integral lower bound from one with a strict offset', () => {
		const nodes: NumericNode[] = [
			{ constant: { type: 'number', value: '-3.00' }, membership: 'integer' },
			{ membership: 'noninteger' },
			{ membership: 'integer' },
			{ constant: { type: 'integer', value: '-2' }, membership: 'integer' },
		]
		const edges: OrderEdge[] = [{ from: 0, to: 1, strict: false }, { from: 1, to: 2, strict: false }, { from: 2, to: 3, strict: false }]
		const result = solveNumeric(nodes, edges, new Budget(1000))
		expect(result?.[2])
			.toEqual({ type: 'integer', value: '-2' })
		expect(solveNumeric(nodes, [...edges, { from: 2, to: 3, strict: true }], new Budget(1000)))
			.toBeUndefined()
	})
	it('forces finite backtracking when initially compatible choices cannot satisfy later neighbors', () => {
		const domains: FiniteValue[][] = [['a', 'b'], ['a', 'b'], ['a', 'c'], ['b', 'c']]
		const edges: FiniteEdge[] = [
			{ left: 0, right: 1, equal: false },
			{ left: 0, right: 2, equal: false },
			{ left: 1, right: 3, equal: false },
			{ left: 2, right: 3, equal: false },
		]
		const result = solveFinite(domains, edges, new Budget(1000))
		expect(result?.slice(0, 2))
			.toEqual(['b', 'a'])
		expect(edges.every(({ left, right }) => result?.[left] !== result?.[right]))
			.toBe(true)
		expect(result?.every((value, index) => domains[index]!.includes(value)))
			.toBe(true)
		expect(solveFinite(domains, [...edges, { left: 0, right: 3, equal: false }, { left: 1, right: 2, equal: false }], new Budget(1000)))
			.toBeUndefined()
	})
})
