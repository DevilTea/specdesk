import type { Formula, SolverQuery, Term } from './solver-types'
import type { DecisionLiteral, DecisionScalarDomain } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { solve } from './solver'

const v = (variable: number): Term => ({ variable })
const n = (value: string): DecisionLiteral => ({ type: 'number', value })
const i = (value: string): DecisionLiteral => ({ type: 'integer', value })
const e = (value: string): DecisionLiteral => ({ type: 'enum', value })
const b = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const eq = (left: Term, right: Term): Formula => ({ op: 'eq', left, right })
const lt = (left: Term, right: Term): Formula => ({ op: 'lt', left, right })
const lte = (left: Term, right: Term): Formula => ({ op: 'lte', left, right })
const integral = (term: Term): Formula => ({ op: 'integral', term })
const member = (term: Term, values: string[]): Formula => ({ op: 'member', term, values })
const not = (arg: Formula): Formula => ({ op: 'not', arg })
const and = (...args: Formula[]): Formula => ({ op: 'and', args })
const or = (...args: Formula[]): Formula => ({ op: 'or', args })
const number: DecisionScalarDomain = { type: 'number' }
const integer: DecisionScalarDomain = { type: 'integer' }
const boolean: DecisionScalarDomain = { type: 'boolean' }
const enums: DecisionScalarDomain = { type: 'enum', values: ['a', 'b', 'c'] }

function rational(value: DecisionLiteral): [bigint, bigint] {
	if (value.type !== 'number' && value.type !== 'integer')
		throw new Error('expected numeric')
	const [whole = '', frac = ''] = value.value.split('.')
	return [BigInt(whole + frac), 10n ** BigInt(frac.length)]
}
function compare(a: DecisionLiteral, b: DecisionLiteral): bigint {
	const [x, dx] = rational(a)
	const [y, dy] = rational(b)
	return x * dy - y * dx
}
function evaluate(formula: Formula, values: readonly DecisionLiteral[]): boolean {
	const get = (term: Term): DecisionLiteral => 'variable' in term ? values[term.variable]! : term
	if (typeof formula === 'boolean')
		return formula
	switch (formula.op) {
		case 'and': return formula.args.every(arg => evaluate(arg, values))
		case 'or': return formula.args.some(arg => evaluate(arg, values))
		case 'not': return !evaluate(formula.arg, values)
		case 'integral': {
			const [value, denominator] = rational(get(formula.term))
			return value % denominator === 0n
		}
		case 'member': {
			const value = get(formula.term)
			return value.type === 'enum' && formula.values.includes(value.value)
		}
		default: {
			const x = get(formula.left)
			const y = get(formula.right)
			if (x.type === 'boolean' || x.type === 'enum')
				return formula.op === 'eq' && x.type === y.type && x.value === y.value
			const delta = compare(x, y)
			return formula.op === 'eq' ? delta === 0n : formula.op === 'lt' ? delta < 0n : delta <= 0n
		}
	}
}
function assertModel(query: SolverQuery, witness: readonly DecisionLiteral[]): void {
	expect(witness)
		.toHaveLength(query.variables.length)
	for (const [index, domain] of query.variables.entries()) {
		const value = witness[index]!
		if (domain.type === 'integer') {
			expect(evaluate(integral(v(index)), witness))
				.toBe(true)
		}
		else if (domain.type === 'boolean') {
			expect(value.type)
				.toBe('boolean')
		}
		else if (domain.type === 'enum') {
			expect(value.type === 'enum' && domain.values.includes(value.value))
				.toBe(true)
		}
		else {
			expect(value.type === 'number' || value.type === 'integer')
				.toBe(true)
		}
	}
	expect(evaluate(query.formula, witness))
		.toBe(true)
}
function check(variables: DecisionScalarDomain[], formula: Formula, expected: 'sat' | 'unsat'): void {
	const query = { variables, formula }
	const result = solve(query)
	expect(result.status)
		.toBe(expected)
	if (result.status === 'sat')
		assertModel(query, result.witness)
}
function brute(query: SolverQuery, domains: readonly (readonly DecisionLiteral[])[]): boolean {
	const assignment: DecisionLiteral[] = []
	function recurse(index: number): boolean {
		if (index === domains.length)
			return evaluate(query.formula, assignment)
		for (const value of domains[index]!) {
			assignment[index] = value
			if (recurse(index + 1))
				return true
		}
		return false
	}
	return recurse(0)
}

describe('dedicated order solver', () => {
	it('handles Boolean identities, negation and empty input domains', () => {
		check([], true, 'sat')
		check([], false, 'unsat')
		check([], and(), 'sat')
		check([], or(), 'unsat')
		check([], not(and()), 'unsat')
		check([], not(or()), 'sat')
		check([{ type: 'enum', values: [] }], true, 'unsat')
	})
	it('detects strict cycles and inconsistent fixed anchors', () => {
		check([number, number], and(lt(v(0), v(1)), lte(v(1), v(0))), 'unsat')
		check([number, number], and(lte(v(0), v(1)), lte(v(1), v(0)), not(eq(v(0), v(1)))), 'unsat')
		check([number], and(eq(v(0), i('1')), eq(v(0), n('1.00'))), 'sat')
		check([number], and(eq(v(0), i('1')), eq(v(0), n('1.001'))), 'unsat')
		check([], lt(n('-1.0001'), i('-1')), 'sat')
	})
	it('separates integer anchors from dense number intervals', () => {
		check([integer], and(lt(i('0'), v(0)), lt(v(0), i('1'))), 'unsat')
		check([number], and(lt(i('0'), v(0)), lt(v(0), i('1'))), 'sat')
		check([integer, number, integer], and(eq(v(0), i('0')), lt(v(0), v(1)), lt(v(1), v(2)), eq(v(2), i('1'))), 'sat')
		check([integer, number, integer], and(eq(v(0), i('0')), lt(v(0), v(1)), lt(v(1), v(2)), eq(v(2), i('0'))), 'unsat')
		check([integer], and(lt(n('-1.5'), v(0)), lt(v(0), n('-0.5'))), 'sat')
		check([integer], and(lt(n('-0.5'), v(0)), lt(v(0), i('0'))), 'unsat')
	})
	it('constructs arbitrary-precision witnesses, not IEEE values', () => {
		const lower = '9'.repeat(100)
		const upper = `${lower}.0000000000000000000000000000000000001`
		check([number, number], and(lt(i(lower), v(0)), lt(v(0), v(1)), lt(v(1), n(upper))), 'sat')
		check([integer], and(lt(i(lower), v(0)), lt(v(0), n(upper))), 'unsat')
	})
	it('supports integrality and nonintegrality, including equality groups', () => {
		check([number], and(integral(v(0)), not(integral(v(0)))), 'unsat')
		check([integer, number], and(eq(v(0), v(1)), not(integral(v(1)))), 'unsat')
		check([number], and(eq(v(0), n('1.000')), not(integral(v(0)))), 'unsat')
		check([number], and(eq(v(0), n('-1.1')), integral(v(0))), 'unsat')
		check([number], and(not(integral(v(0))), lte(i('0'), v(0)), lt(v(0), i('1'))), 'sat')
		check([number], and(not(integral(v(0))), eq(v(0), n('-1.1'))), 'sat')
	})
	it('handles negative comparison polarity and lazy disjunctions', () => {
		check([number], and(not(lt(v(0), i('0'))), not(lte(i('0'), v(0)))), 'unsat')
		check([number], or(and(eq(v(0), i('0')), not(eq(v(0), i('0')))), eq(v(0), i('1'))), 'sat')
		check([number], not(or(lt(v(0), i('0')), lte(i('0'), v(0)))), 'unsat')
		check([number], not(and(lt(v(0), i('0')), lte(i('0'), v(0)))), 'sat')
	})
	it('solves finite equality, membership and graph-coloring constraints', () => {
		check([boolean], and(eq(v(0), b(true)), not(eq(v(0), b(true)))), 'unsat')
		check([enums, enums], and(eq(v(0), v(1)), member(v(0), ['a']), not(member(v(1), ['a']))), 'unsat')
		check([enums, enums], and(not(eq(v(0), v(1))), member(v(0), ['a']), member(v(1), ['a', 'b'])), 'sat')
		check([{ type: 'enum', values: ['a'] }, { type: 'enum', values: ['b'] }], eq(v(0), v(1)), 'unsat')
		const triangle = and(not(eq(v(0), v(1))), not(eq(v(1), v(2))), not(eq(v(2), v(0))))
		check([boolean, boolean, boolean], triangle, 'unsat')
		check([enums, enums, enums], triangle, 'sat')
		check([enums], eq(v(0), e('outside')), 'unsat')
		check([number, boolean, enums], and(lt(v(0), i('0')), eq(v(1), b(false)), member(v(2), ['c'])), 'sat')
	})
	it('reports exhausted budget as UNKNOWN and validates requested work budget', () => {
		expect(solve({ variables: [number], formula: true }, 0))
			.toEqual({ status: 'unknown', reason: 'budget' })
		expect(solve({ variables: [number], formula: true }, 2))
			.toEqual({ status: 'unknown', reason: 'budget' })
		expect(() => solve({ variables: [], formula: false }, -1))
			.toThrow(TypeError)
	})
})
describe('independent finite-model differential tests', () => {
	it('matches exhaustive numeric assignments on bounded representative domains', () => {
		// Constants at half-integers, 2 variables: 1/8 grid gives >= 3
		// dense representatives per half-unit gap; +/-4 allows unbounded ordering.
		const grid = Array.from({ length: 65 }, (_, k) => n(String((k - 32) / 8)))
		const ints = grid.filter(value => Number.isInteger(Number(value.value)))
			.map(value => i(String(value.value)))
		const terms = fc.constantFrom(v(0), v(1), n('-1.5'), i('-1'), n('-0.5'), i('0'), n('0.5'), i('1'), n('1.5'))
		const atom = fc.oneof(fc.tuple(fc.constantFrom('eq', 'lt', 'lte'), terms, terms)
			.map(([op, left, right]): Formula => ({ op, left, right })), terms.map(integral))
		const signed = fc.tuple(atom, fc.boolean())
			.map(([formula, negative]) => negative ? not(formula) : formula)
		const formulas = fc.array(fc.array(signed, { minLength: 1, maxLength: 5 }), { minLength: 1, maxLength: 3 })
			.map(groups => and(...groups.map(group => or(...group))))
		fc.assert(fc.property(fc.boolean(), fc.boolean(), formulas, (first, second, formula) => {
			const query = { variables: [first ? integer : number, second ? integer : number], formula }
			const expected = brute(query, [first ? ints : grid, second ? ints : grid])
			const result = solve(query)
			expect(result.status)
				.toBe(expected ? 'sat' : 'unsat')
			if (result.status === 'sat')
				assertModel(query, result.witness)
		}), { numRuns: 1000, seed: 20261206 })
	})
	it('matches exhaustive finite-domain assignments', () => {
		const terms = fc.constantFrom(v(0), v(1), v(2), e('a'), e('b'), e('c'), e('d'))
		const atom = fc.oneof(fc.tuple(terms, terms)
			.map(([a, b]) => eq(a, b)), fc.tuple(terms, fc.subarray(['a', 'b', 'c', 'd']))
			.map(([a, values]) => member(a, values)))
		const signed = fc.tuple(atom, fc.boolean())
			.map(([formula, negative]) => negative ? not(formula) : formula)
		const formulas = fc.array(fc.array(signed, { minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 4 })
			.map(groups => and(...groups.map(group => or(...group))))
		fc.assert(fc.property(fc.tuple(...Array.from({ length: 3 }, () => fc.subarray(['a', 'b', 'c'], { minLength: 1 }))), formulas, (values, formula) => {
			const query: SolverQuery = { variables: values.map(items => ({ type: 'enum', values: items })), formula }
			const expected = brute(query, values.map(items => items.map(e)))
			const result = solve(query)
			expect(result.status)
				.toBe(expected ? 'sat' : 'unsat')
			if (result.status === 'sat')
				assertModel(query, result.witness)
		}), { numRuns: 1000, seed: 20261206 })
	})
})

describe('shared symbolic DAG search', () => {
	it('recognizes repeated and opposite signed goals within the same search branch', () => {
		const shared = or(eq(v(0), i('0')), eq(v(0), i('1')))
		const formula = and(...Array.from<Formula>({ length: 100 })
			.fill(shared), not(shared))
		expect(solve({ variables: [number], formula }, 10_000))
			.toEqual({ status: 'unsat' })
	})
	it('does not leak signed goals from a failed alternative into a sibling search branch', () => {
		const shared = eq(v(0), b(true))
		check([boolean], or(and(shared, false), not(shared)), 'sat')
		check([boolean], and(or(shared, not(shared)), not(shared)), 'sat')
		check([boolean], and(shared, not(shared)), 'unsat')
	})
})

describe('solver query invariants', () => {
	it('rejects incompatible sorts instead of silently inferring a model', () => {
		for (const [formula, message] of [
			[integral(b(true)), 'Integrality requires numeric term'],
			[member(i('1'), ['a']), 'Membership requires enum term'],
			[eq(b(true), e('a')), 'Incompatible theory sorts'],
			[lt(b(true), b(false)), 'Ordering requires numeric terms'],
		] as const) {
			expect(() => solve({ variables: [], formula }))
				.toThrow(new TypeError(message))
		}
		for (const budget of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
			expect(() => solve({ variables: [], formula: true }, budget))
				.toThrow(new TypeError('maxWork must be a nonnegative safe integer'))
		}
	})
	it('charges for unbounded literal and enum domain size, even with a single atom', () => {
		const value = '9'.repeat(2000)
		expect(solve({ variables: [number], formula: eq(v(0), i(value)) }, 100))
			.toEqual({ status: 'unknown', reason: 'budget' })
		const values = Array.from({ length: 2000 }, (_, i) => String(i))
		expect(solve({ variables: [{ type: 'enum', values }], formula: member(v(0), values) }, 100))
			.toEqual({ status: 'unknown', reason: 'budget' })
	})
})
