import type { Formula, SolverQuery, Term } from './solver-types'
import type { DecisionDefinition, DecisionExpression, DecisionLiteral, DecisionPredicate, DecisionScalarDomain } from './types'
import Ajv2020 from 'ajv/dist/2020.js'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { fromUnits } from '../core/lattice'
import { analyzeDecision, compareDecisions, decisionSchema, defineDecision, evaluateDecision, inspectDecision } from './index'
import { belongs, checkInputs } from './runtime-values'
import { solve } from './solver'

// decision 原生的 decimal 和 money 值域（D326 第 5 點）：在格點上推理，solver 不會找到格點之間的值；不同幣別在定義時拒絕。
const i = (value: string): DecisionLiteral => ({ type: 'integer', value })
const n = (value: string): DecisionLiteral => ({ type: 'number', value })
const d = (value: string): DecisionLiteral => ({ type: 'decimal', value })
const m = (value: string, currency = 'TWD'): DecisionLiteral => ({ type: 'money', currency, value })
const input = (name: string): DecisionExpression => ({ input: name })
const compare = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: DecisionExpression, b: DecisionExpression): DecisionPredicate => ({ op, args: [a, b] })
const decimal = (scale: number): DecisionScalarDomain => ({ type: 'decimal', scale })
const money = (scale: number, currency = 'TWD'): DecisionScalarDomain => ({ type: 'money', currency, scale })

function identity(domain: DecisionScalarDomain, output: DecisionScalarDomain = domain, extras: Partial<DecisionDefinition> = {}): DecisionDefinition {
	return { inputs: { x: domain }, output, entry: 'end', nodes: { end: { kind: 'result', value: input('x') } }, ...extras }
}
function codes(definition: unknown): string[] {
	const result = defineDecision(definition)
	return result.valid ? [] : result.diagnostics.map(item => item.code)
}
function valid(definition: DecisionDefinition) {
	const result = defineDecision(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

describe('decimal and money wire format', () => {
	const ajv = new Ajv2020({ strict: true, allErrors: true })
	const validate = ajv.compile(decisionSchema)
	const minimal = (domain: unknown, value: unknown) => ({ inputs: { x: domain }, output: domain, entry: 'a', nodes: { a: { kind: 'result', value } } })

	it('accepts decimal and money domains and literals in the schema and the runtime shape check', () => {
		for (const definition of [minimal(decimal(2), d('1.25')), minimal(money(0), m('10')), minimal(decimal(18), d('-0.5')), minimal(money(2, 'USD'), m('0.10', 'USD'))]) {
			expect(validate(definition))
				.toBe(true)
			expect(inspectDecision(definition).status)
				.toBe('structurally-valid')
		}
	})

	it.each([
		minimal({ type: 'decimal' }, d('1')),
		minimal({ type: 'decimal', scale: 19 }, d('1')),
		minimal({ type: 'decimal', scale: -1 }, d('1')),
		minimal({ type: 'decimal', scale: 1.5 }, d('1')),
		minimal({ type: 'decimal', scale: '2' }, d('1')),
		minimal({ type: 'decimal', scale: 2, currency: 'TWD' }, d('1')),
		minimal({ type: 'money', scale: 0 }, m('1')),
		minimal({ type: 'money', currency: 'twd', scale: 0 }, m('1')),
		minimal({ type: 'money', currency: 'TWDX', scale: 0 }, m('1')),
		minimal(money(0), { type: 'money', value: '1' }),
		minimal(money(0), { type: 'money', currency: 'TWD', value: '1e3' }),
		minimal(money(0), { type: 'money', currency: 'TW', value: '1' }),
		minimal(decimal(1), { type: 'decimal', value: '.5' }),
		minimal(decimal(1), { type: 'decimal', value: '1', currency: 'TWD' }),
	])('rejects malformed decimal and money shapes %#', (definition) => {
		expect(validate(definition))
			.toBe(false)
		expect(inspectDecision(definition).status)
			.toBe('invalid')
	})
})

describe('runtime membership', () => {
	it('places decimal values on the lattice and keeps money in its own currency', () => {
		const cases: [DecisionLiteral, boolean[]][] = [
			// number, integer, decimal(2), money(TWD, 0)
			[i('3'), [true, true, true, false]],
			[n('1.25'), [true, false, true, false]],
			[d('1.250'), [true, false, true, false]],
			[d('2.00'), [true, true, true, false]],
			[n('1.255'), [true, false, false, false]],
			[m('10'), [false, false, false, true]],
			[m('10.0'), [false, false, false, true]],
			[m('10.5'), [false, false, false, false]],
			[m('10', 'USD'), [false, false, false, false]],
			[{ type: 'boolean', value: true }, [false, false, false, false]],
		]
		for (const [value, expected] of cases) {
			expect([{ type: 'number' } as const, { type: 'integer' } as const, decimal(2), money(0)].map(domain => belongs(value, domain)))
				.toEqual(expected)
		}
	})

	it('rejects malformed money inputs and accepts lattice members', () => {
		for (const value of [{ type: 'money', value: '1' }, { type: 'money', currency: 'TWD', value: '1', extra: true }, { type: 'money', currency: 'twd', value: '1' }, { type: 'money', currency: 'TWD', value: 1 }, { type: 'decimal', value: '1', currency: 'TWD' }, n('1')]) {
			expect(checkInputs({ x: value }, { x: money(0) }))
				.toEqual({ violation: { path: ['x'], message: 'Input is not a valid member of the declared domain' } })
		}
		expect(checkInputs({ x: m('1.50') }, { x: money(1) }))
			.toEqual({ inputs: { x: m('1.50') } })
		expect(checkInputs({ x: d('1.5') }, { x: decimal(1) }))
			.toEqual({ inputs: { x: d('1.5') } })
	})

	it('evaluates money and decimal comparisons exactly', () => {
		const definition = valid({
			inputs: { price: money(2), rate: decimal(3) },
			output: { type: 'enum', values: ['free', 'paid'] },
			entry: 'check',
			nodes: {
				check: { kind: 'branch', cases: [{ condition: { op: 'all', args: [compare('gte', input('price'), m('1000.00')), compare('lt', input('rate'), n('0.05'))] }, then: 'free' }], fallback: 'paid' },
				free: { kind: 'result', value: { type: 'enum', value: 'free' } },
				paid: { kind: 'result', value: { type: 'enum', value: 'paid' } },
			},
		})
		expect(evaluateDecision(definition, { price: m('1000'), rate: d('0.049') }))
			.toMatchObject({ success: true, output: { type: 'enum', value: 'free' } })
		expect(evaluateDecision(definition, { price: m('999.99'), rate: d('0.049') }))
			.toMatchObject({ success: true, output: { type: 'enum', value: 'paid' } })
		expect(evaluateDecision(definition, { price: m('999.999'), rate: d('0.049') }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_DOMAIN' }] })
	})
})

describe('currencies and lattices at definition time', () => {
	it('rejects comparisons and flows between different currencies', () => {
		const branch = (condition: DecisionPredicate, domain = money(0)): DecisionDefinition => ({
			inputs: { x: domain },
			output: { type: 'boolean' },
			entry: 'check',
			nodes: { check: { kind: 'branch', cases: [{ condition, then: 'yes' }], fallback: 'no' }, yes: { kind: 'result', value: { type: 'boolean', value: true } }, no: { kind: 'result', value: { type: 'boolean', value: false } } },
		})
		expect(codes(branch(compare('gte', input('x'), m('100', 'USD')))))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(codes(branch(compare('gte', input('x'), i('100')))))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(codes(branch(compare('eq', input('x'), d('100')))))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(codes(branch({ op: 'in', args: [input('x'), [m('1'), m('2', 'JPY')]] })))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(codes(branch(compare('gte', input('x'), m('100')))))
			.toEqual([])
		expect(codes(branch(compare('lt', input('x'), n('0.5')), decimal(2))))
			.toEqual([])
		expect(codes(branch(compare('lt', input('x'), { type: 'boolean', value: true }))))
			.toEqual(['PREDICATE_TYPE_INCOMPATIBLE'])
		expect(codes(identity(money(0), money(0, 'USD'))))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(codes(identity(money(0), decimal(0))))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(codes(identity(decimal(0), money(0))))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(codes(identity({ type: 'number' }, money(2))))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(codes(identity(money(2), { type: 'number' })))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(codes(identity(money(2), { type: 'boolean' })))
			.toEqual(['TYPE_INCOMPATIBLE'])
		expect(codes({ inputs: {}, output: money(0), entry: 'end', nodes: { end: { kind: 'result', value: i('0') } } }))
			.toEqual(['CURRENCY_MISMATCH'])
		expect(codes({
			inputs: { x: money(0) },
			output: { type: 'boolean' },
			defs: { child: identity(decimal(0), { type: 'boolean' }, { nodes: { end: { kind: 'result', value: { type: 'boolean', value: true } } } }) },
			entry: 'end',
			nodes: { end: { kind: 'result', value: { op: 'call', decision: 'child', args: { x: input('x') } } } },
		}))
			.toEqual(['CURRENCY_MISMATCH'])
	})

	it('records lattice narrowing obligations only when the value may fall between lattice points', () => {
		const obligations = (definition: DecisionDefinition) => {
			const result = inspectDecision(definition)
			return result.status === 'structurally-valid' ? result.obligations.map(item => item.kind) : result.diagnostics.map(item => item.code)
		}
		expect(obligations(identity(decimal(2), decimal(1))))
			.toEqual(['lattice'])
		expect(obligations(identity({ type: 'number' }, decimal(1))))
			.toEqual(['lattice'])
		expect(obligations(identity(money(2), money(0))))
			.toEqual(['lattice'])
		expect(obligations(identity(decimal(2), { type: 'integer' })))
			.toEqual(['integrality'])
		for (const [actual, expected] of [[decimal(1), decimal(2)], [decimal(2), decimal(2)], [{ type: 'integer' }, decimal(0)], [decimal(0), { type: 'integer' }], [decimal(3), { type: 'number' }], [{ type: 'integer' }, decimal(3)], [money(1), money(1)]] as const) {
			expect(obligations(identity(actual, expected)))
				.toEqual([])
		}
		expect(obligations({ inputs: {}, output: decimal(1), entry: 'end', nodes: { end: { kind: 'result', value: d('0.50') } } }))
			.toEqual([])
		expect(obligations({ inputs: {}, output: decimal(1), entry: 'end', nodes: { end: { kind: 'result', value: d('0.05') } } }))
			.toEqual(['lattice'])
		expect(obligations({ inputs: {}, output: money(1), entry: 'end', nodes: { end: { kind: 'result', value: m('0.05') } } }))
			.toEqual(['lattice'])
	})

	it('verifies lattice obligations with the solver and replays the witness', () => {
		const result = defineDecision(identity(decimal(2), decimal(1)))
		expect(result)
			.toMatchObject({ valid: false, status: 'invalid', diagnostics: [{ code: 'DECISION_NOT_TOTAL' }] })
		const witness = (result as unknown as { diagnostics: { details: { witness: { inputs: { x: DecisionLiteral } } } }[] }).diagnostics[0]!.details.witness.inputs.x
		expect(witness.type)
			.toBe('decimal')
		expect(belongs(witness, decimal(2)) && !belongs(witness, decimal(1)))
			.toBe(true)
		// 限制輸入在 0.1 的格點上時，輸出一定合法。
		expect(codes(identity(decimal(2), decimal(1), { constraints: [{ op: 'in', args: [input('x'), [d('0.10'), d('0.2')]] }] })))
			.toEqual([])
		expect(codes({ inputs: {}, output: money(1), entry: 'end', nodes: { end: { kind: 'result', value: m('0.05') } } }))
			.toEqual(['DECISION_NOT_TOTAL'])
		expect(codes({ inputs: {}, output: money(1), entry: 'end', nodes: { end: { kind: 'result', value: m('0.50') } } }))
			.toEqual([])
	})
})

describe('lattice reasoning', () => {
	it('finds no value between lattice points', () => {
		const between = (domain: DecisionScalarDomain, low: DecisionLiteral, high: DecisionLiteral) => codes(identity(domain, domain, { constraints: [compare('gt', input('x'), low), compare('lt', input('x'), high)] }))
		expect(between(decimal(2), n('0'), n('0.01')))
			.toEqual(['INPUT_DOMAIN_EMPTY'])
		expect(between(decimal(1), d('0.1'), d('0.2')))
			.toEqual(['INPUT_DOMAIN_EMPTY'])
		expect(between(money(0), m('999'), m('1000')))
			.toEqual(['INPUT_DOMAIN_EMPTY'])
		expect(between(decimal(3), n('0'), n('0.01')))
			.toEqual([])
		expect(between({ type: 'number' }, n('0'), n('0.01')))
			.toEqual([])
		expect(between(money(1), m('999'), m('1000')))
			.toEqual([])
	})

	it('reports the gap between lte 999 and gte 1000 only when the lattice has values there', () => {
		const definition = (domain: DecisionScalarDomain): DecisionDefinition => ({
			inputs: { x: domain },
			output: { type: 'enum', values: ['low', 'high', 'gap'] },
			entry: 'check',
			nodes: {
				check: { kind: 'branch', cases: [{ condition: compare('lte', input('x'), m('999')), then: 'low' }, { condition: compare('gte', input('x'), m('1000')), then: 'high' }], fallback: 'gap' },
				low: { kind: 'result', value: { type: 'enum', value: 'low' } },
				high: { kind: 'result', value: { type: 'enum', value: 'high' } },
				gap: { kind: 'result', value: { type: 'enum', value: 'gap' } },
			},
		})
		const fallback = { path: ['nodes', 'check', 'fallback'], invocationPath: [] }
		expect(analyzeDecision(valid(definition(money(0))), { kind: 'reachability', targets: [fallback] }).results[0])
			.toMatchObject({ verdict: 'unreachable' })
		const report = analyzeDecision(valid(definition(money(2))), { kind: 'reachability', targets: [fallback] })
		expect(report.results[0])
			.toMatchObject({ verdict: 'reachable', witness: { output: { type: 'enum', value: 'gap' } } })
		const witness = (report.results[0] as unknown as { witness: { inputs: { x: DecisionLiteral } } }).witness.inputs.x
		expect(witness)
			.toMatchObject({ type: 'money', currency: 'TWD' })
		expect(belongs(witness, money(2)))
			.toBe(true)
	})
})

// BigInt 整數單位的 oracle（D326 第 5 點）：值都換成 scale 2 的整數單位（值 × 100），在有界的視窗裡暴力列舉每個變數
// 自己格點上的值。令 S 是公式裡最粗的格點步長（變數的值域和 integral 原子都算）：整除只看值除以 S 的餘數，所以在所有常數
// 之外，n 個變數只要 n 個 S 的空間就能排出任何順序和餘數。視窗因此是常數的範圍往外各加 (n + 1) × S。
const COMMON = 2
function unitsOf(literal: DecisionLiteral): bigint {
	const [whole = '', fraction = ''] = (literal.value as string).replace('-', '')
		.split('.')
	const magnitude = BigInt(whole + fraction.padEnd(COMMON, '0'))
	return (literal.value as string).startsWith('-') ? -magnitude : magnitude
}
function holds(formula: Formula, values: readonly bigint[]): boolean {
	if (typeof formula === 'boolean')
		return formula
	const term = (value: Term): bigint => 'variable' in value ? values[value.variable]! : unitsOf(value)
	switch (formula.op) {
		case 'and': return formula.args.every(arg => holds(arg, values))
		case 'or': return formula.args.some(arg => holds(arg, values))
		case 'not': return !holds(formula.arg, values)
		case 'integral': return term(formula.term) % 10n ** BigInt(COMMON - (formula.scale ?? 0)) === 0n
		case 'member': throw new Error('not generated')
		default: {
			const delta = term(formula.left) - term(formula.right)
			return formula.op === 'eq' ? delta === 0n : formula.op === 'lt' ? delta < 0n : delta <= 0n
		}
	}
}
function latticeScales(formula: Formula): number[] {
	if (typeof formula === 'boolean')
		return []
	switch (formula.op) {
		case 'and':
		case 'or': return formula.args.flatMap(latticeScales)
		case 'not': return latticeScales(formula.arg)
		case 'integral': return [formula.scale ?? 0]
		default: return []
	}
}
function bruteForce(scales: readonly number[], constants: readonly bigint[], formula: Formula): boolean {
	const steps = scales.map(scale => 10n ** BigInt(COMMON - scale))
	const coarsest = 10n ** BigInt(COMMON - Math.min(...scales, ...latticeScales(formula)))
	const slack = BigInt(scales.length + 1) * coarsest
	const low = constants.reduce((min, value) => value < min ? value : min, 0n) - slack
	const high = constants.reduce((max, value) => value > max ? value : max, 0n) + slack
	const values: bigint[] = []
	const visit = (index: number): boolean => {
		if (index === scales.length)
			return holds(formula, values)
		const step = steps[index]!
		// 從視窗裡第一個格點開始。
		for (let value = low - (((low % step) + step) % step); value <= high; value += step) {
			values[index] = value
			if (visit(index + 1))
				return true
		}
		return false
	}
	return visit(0)
}

describe('solver on decimal and money lattices against a BigInt integer-unit oracle', () => {
	it('agrees on satisfiability and every witness lies on its lattice and satisfies the formula', () => {
		// scale 0（步長 1）會讓視窗大到列舉不完；scale 0 的格點由下面固定的例子和其他測試涵蓋。常數都在 ±0.2 以內。
		const scale = fc.constantFrom(1, 2)
		const problem = fc.record({
			scales: fc.array(scale, { minLength: 1, maxLength: 2 }),
			constants: fc.array(fc.oneof(fc.record({ units: fc.integer({ min: -20, max: 20 }), scale: fc.constant(2) }), fc.record({ units: fc.integer({ min: -2, max: 2 }), scale: fc.constant(1) })), { minLength: 1, maxLength: 3 }),
			atoms: fc.array(fc.record({ kind: fc.constantFrom('eq', 'lt', 'lte', 'lattice'), left: fc.nat(), right: fc.nat(), scale, positive: fc.boolean() }), { minLength: 1, maxLength: 6 }),
		})
		fc.assert(fc.property(problem, ({ scales, constants, atoms }) => {
			const variables: DecisionScalarDomain[] = scales.map((value, index) => index % 2 ? money(value) : decimal(value))
			const literals: DecisionLiteral[] = constants.map(({ units, scale }, index) => index % 2 ? d(fromUnits(BigInt(units), scale)) : m(fromUnits(BigInt(units), scale)))
			const terms: Term[] = [...variables.map((_, variable) => ({ variable })), ...literals]
			const formula: Formula = {
				op: 'and',
				args: atoms.map(({ kind, left, right, scale, positive }) => {
					const atom: Formula = kind === 'lattice'
						? { op: 'integral', term: terms[left % terms.length]!, scale }
						: { op: kind, left: terms[left % terms.length]!, right: terms[right % terms.length]! }
					return positive ? atom : { op: 'not', arg: atom }
				}),
			}
			const query: SolverQuery = { variables, formula }
			const result = solve(query)
			const expected = bruteForce(scales, literals.map(unitsOf), formula)
			expect(result.status)
				.toBe(expected ? 'sat' : 'unsat')
			if (result.status === 'sat') {
				result.witness.forEach((value, index) => expect(belongs(value, variables[index]!))
					.toBe(true))
				expect(holds(formula, result.witness.map(unitsOf)))
					.toBe(true)
			}
		}), { numRuns: 300, seed: 20261209 })
	})

	it('sizes the oracle window by the coarsest lattice in the formula, not only by the variables', () => {
		// review 找到的反例：x 是 decimal(2)，又要求 x 是整數而且 x > 0.2；最小的解 1 離常數 0.2 有 0.8。
		const formula: Formula = { op: 'and', args: [{ op: 'integral', term: { variable: 0 }, scale: 0 }, { op: 'lt', left: d('0.2'), right: { variable: 0 } }] }
		expect(solve({ variables: [decimal(2)], formula }))
			.toEqual({ status: 'sat', witness: [d('1')] })
		expect(bruteForce([2], [20n], formula))
			.toBe(true)
		expect(bruteForce([2], [20n], { op: 'and', args: [formula, { op: 'lt', left: { variable: 0 }, right: d('1') }] }))
			.toBe(false)
	})
})

/** 把 decimal 的定義改寫成整數單位：值域換成 integer，字面值乘上 10^scale。 */
function toIntegerUnits(definition: DecisionDefinition, scale: number): DecisionDefinition {
	const literal = (value: DecisionLiteral): DecisionLiteral => 'value' in value && typeof value.value === 'string' ? i(String(unitsOf(value) / 10n ** BigInt(COMMON - scale))) : value
	const map = (value: unknown): unknown => {
		if (Array.isArray(value))
			return value.map(map)
		if (typeof value !== 'object' || value === null)
			return value
		const record = value as Record<string, unknown>
		if (record.type === 'decimal' && typeof record.value === 'string')
			return literal(record as DecisionLiteral)
		if (record.type === 'decimal')
			return { type: 'integer' }
		return Object.fromEntries(Object.entries(record)
			.map(([key, item]) => [key, map(item)]))
	}
	return map(definition) as DecisionDefinition
}

describe('decimal definitions against their integer-unit rewrite', () => {
	it('gives the same reachability verdicts and evaluations', () => {
		const threshold = fc.integer({ min: -30, max: 30 })
		const operator = fc.constantFrom('eq', 'neq', 'gt', 'gte', 'lt', 'lte')
		fc.assert(fc.property(fc.constantFrom(0, 1, 2), fc.array(fc.record({ op: operator, units: threshold, variable: fc.constantFrom('x', 'y') }), { minLength: 1, maxLength: 4 }), fc.array(fc.record({ op: operator, units: threshold }), { maxLength: 2 }), fc.array(fc.tuple(fc.integer({ min: -40, max: 40 }), fc.integer({ min: -40, max: 40 })), { maxLength: 5 }), (scale, cases, constraints, samples) => {
			const value = (units: number): DecisionLiteral => d(fromUnits(BigInt(units), scale))
			const definition: DecisionDefinition = {
				inputs: { x: decimal(scale), y: decimal(scale) },
				constraints: constraints.map(({ op, units }) => compare(op, input('x'), value(units))),
				output: { type: 'integer' },
				entry: 'check',
				nodes: {
					check: { kind: 'branch', cases: cases.map(({ op, units, variable }, index) => ({ condition: compare(op, input(variable), value(units)), then: `r${index}` })), fallback: 'otherwise' },
					otherwise: { kind: 'result', value: i('-1') },
					...Object.fromEntries(cases.map((_, index) => [`r${index}`, { kind: 'result', value: i(String(index)) }])),
				},
			}
			const decimalResult = defineDecision(definition)
			const integerResult = defineDecision(toIntegerUnits(definition, scale))
			expect(decimalResult.valid ? 'valid' : decimalResult.diagnostics.map(item => item.code))
				.toEqual(integerResult.valid ? 'valid' : integerResult.diagnostics.map(item => item.code))
			if (!decimalResult.valid || !integerResult.valid)
				return
			const targets = [...cases.map((_, index) => ({ path: ['nodes', 'check', 'cases', index, 'then'], invocationPath: [] })), { path: ['nodes', 'check', 'fallback'], invocationPath: [] }]
			const left = analyzeDecision(decimalResult.data, { kind: 'reachability', targets })
			const right = analyzeDecision(integerResult.data, { kind: 'reachability', targets })
			expect(left.results.map(item => item.verdict))
				.toEqual(right.results.map(item => item.verdict))
			for (const item of left.results) {
				if (item.verdict !== 'reachable')
					continue
				const witness = (item as { witness: { inputs: Record<string, DecisionLiteral> } }).witness.inputs
				expect(belongs(witness.x!, decimal(scale)) && belongs(witness.y!, decimal(scale)))
					.toBe(true)
			}
			for (const [x, y] of samples) {
				const a = evaluateDecision(decimalResult.data, { x: value(x), y: value(y) })
				const b = evaluateDecision(integerResult.data, { x: i(String(x)), y: i(String(y)) })
				expect(a.success ? a.output : a.diagnostics.map(item => item.code))
					.toEqual(b.success ? b.output : b.diagnostics.map(item => item.code))
			}
		}), { numRuns: 120, seed: 20261209 })
	})
})

describe('comparison and verification with decimal and money domains', () => {
	it('compares definitions only when their decimal and money domains match exactly', () => {
		const threshold = (domain: DecisionScalarDomain, value: DecisionLiteral): DecisionDefinition => ({
			inputs: { x: domain },
			output: domain,
			entry: 'check',
			nodes: { check: { kind: 'branch', cases: [{ condition: compare('gte', input('x'), value), then: 'same' }], fallback: 'same' }, same: { kind: 'result', value: input('x') } },
		})
		const status = (a: DecisionDefinition, b: DecisionDefinition) => compareDecisions(valid(a), valid(b)).status
		expect(status(threshold(decimal(2), d('1')), threshold(decimal(2), d('2'))))
			.toBe('equivalent')
		expect(status(threshold(money(0), m('1')), threshold(money(0), m('5'))))
			.toBe('equivalent')
		expect(status(threshold(decimal(2), d('1')), threshold(decimal(1), d('1'))))
			.toBe('incompatible')
		expect(status(threshold(money(0), m('1')), threshold(money(1), m('1'))))
			.toBe('incompatible')
		expect(status(threshold(money(0), m('1')), threshold(money(0, 'USD'), m('1', 'USD'))))
			.toBe('incompatible')
		expect(status(threshold(decimal(0), d('1')), threshold({ type: 'integer' }, i('1'))))
			.toBe('incompatible')
		// 同一個值域、不同的輸出：找到格點上的見證。
		expect(compareDecisions(valid(identity(money(2))), valid({ ...identity(money(2)), nodes: { end: { kind: 'result', value: m('0') } } })))
			.toMatchObject({ status: 'different' })
	})

	it('finds money outputs that fall between the output lattice points', () => {
		expect(codes(identity(money(2), money(0))))
			.toEqual(['DECISION_NOT_TOTAL'])
		expect(codes(identity(money(0), money(2))))
			.toEqual([])
	})

	it('merges lattice requirements of equal values: the coarser lattice wins, the finer exclusion wins', () => {
		const x = { variable: 0 }
		const y = { variable: 1 }
		const sat = (formula: Formula) => solve({ variables: [decimal(1), decimal(2)], formula })
		// x = y 而且 y > 0.05：兩個都要在 0.1 的格點上，最小是 0.1。
		expect(sat({ op: 'and', args: [{ op: 'eq', left: x, right: y }, { op: 'lt', left: d('0.05'), right: y }] }))
			.toEqual({ status: 'sat', witness: [d('0.1'), d('0.1')] })
		// y 不在 0.1 的格點上、也不在整數上，而且 y ≥ 0：最小是 0.01。
		expect(sat({ op: 'and', args: [{ op: 'not', arg: { op: 'integral', term: y, scale: 1 } }, { op: 'not', arg: { op: 'integral', term: y, scale: 0 } }, { op: 'lte', left: d('0'), right: y }] }))
			.toMatchObject({ status: 'sat', witness: [{}, d('0.01')] })
		// y 從 0.1 開始、不在 0.1 的格點上：下一格是 0.11，不會退回 0.09。
		expect(sat({ op: 'and', args: [{ op: 'not', arg: { op: 'integral', term: y, scale: 1 } }, { op: 'lte', left: d('0.1'), right: y }] }))
			.toMatchObject({ status: 'sat', witness: [{}, d('0.11')] })
		expect(sat({ op: 'and', args: [{ op: 'eq', left: x, right: y }, { op: 'not', arg: { op: 'integral', term: y, scale: 1 } }] }))
			.toEqual({ status: 'unsat' })
	})
})

describe('compatibility of pre-existing definitions (D310)', () => {
	it('spends exactly the same schema budget on definitions that use only pre-existing types', () => {
		// main（17e047c9）在 52,627 個 integer 字面值時還是 structurally-valid，52,628 個時用完預算。decimal、money 的變體不能
		// 讓這個門檻變小（review 量到加上變體之後是 45,451）。
		const definition = (count: number): DecisionDefinition => ({ inputs: { x: { type: 'integer' } }, output: { type: 'boolean' }, entry: 'a', constraints: [{ op: 'in', args: [input('x'), Array.from({ length: count }, (_, index) => i(String(index)))] }], nodes: { a: { kind: 'result', value: { type: 'boolean', value: true } } } })
		expect(inspectDecision(definition(52_627)).status)
			.toBe('structurally-valid')
		expect(inspectDecision(definition(52_628)))
			.toMatchObject({ status: 'incomplete', diagnostics: [{ code: 'INSPECTION_LIMIT' }] })
	}, 30_000)

	it('keeps the type of the decimal domain on outputs and leaves pre-existing domains untouched (D369)', () => {
		const constant = (output: DecisionDefinition['output'], value: DecisionExpression) => evaluateDecision(valid({ inputs: {}, output, entry: 'end', nodes: { end: { kind: 'result', value } } }), {})
		expect(constant(decimal(2), i('1')))
			.toMatchObject({ success: true, output: { type: 'decimal', value: '1' } })
		expect(constant(decimal(2), n('1.50')))
			.toMatchObject({ success: true, output: { type: 'decimal', value: '1.50' } })
		expect(constant(decimal(2), d('0.5')))
			.toMatchObject({ success: true, output: { type: 'decimal', value: '0.5' } })
		expect(constant({ type: 'record', fields: { a: decimal(1), b: { type: 'number' } } }, { record: { a: i('2'), b: i('3') } }))
			.toMatchObject({ success: true, output: { type: 'record', fields: { a: { type: 'decimal', value: '2' }, b: { type: 'integer', value: '3' } } } })
		expect(constant({ type: 'number' }, i('1')))
			.toMatchObject({ success: true, output: { type: 'integer', value: '1' } })
		expect(constant({ type: 'integer' }, n('2.0')))
			.toMatchObject({ success: true, output: { type: 'number', value: '2.0' } })
		expect(constant({ type: 'record', fields: { a: { type: 'number' } } }, { record: { a: i('3') } }))
			.toMatchObject({ success: true, output: { type: 'record', fields: { a: { type: 'integer', value: '3' } } } })
	})
})
