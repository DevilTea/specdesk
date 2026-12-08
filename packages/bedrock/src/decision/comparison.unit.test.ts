import type { DecisionComparisonKind, DecisionComparisonReport, DecisionDefinition, DecisionEvaluationResult, DecisionExpression, DecisionLiteral, DecisionPredicate, DecisionScalarDomain, ValidatedDecisionDefinition } from './index'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { compareFinite, compareSymbolic } from './comparison'
import { getStructure } from './definition'
import * as evaluation from './evaluation'
import { EvaluationBudget, EvaluationLimit } from './finite-inputs'
import { compareDecisions, defineDecision, evaluateDecision } from './index'
import * as solver from './solver'
import { SolverLimit } from './solver-types'

const b = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const e = (value: string): DecisionLiteral => ({ type: 'enum', value })
const n = (value: string): DecisionLiteral => ({ type: 'number', value })
const i = (value: string): DecisionLiteral => ({ type: 'integer', value })
const inp = (name: string): DecisionExpression => ({ input: name })
const eq = (left: DecisionExpression, right: DecisionExpression): DecisionPredicate => ({ op: 'eq', args: [left, right] })
function constant(value: DecisionExpression = b(true), extras: Partial<DecisionDefinition> = {}): DecisionDefinition {
	return {
		inputs: {},
		output: { type: 'boolean' },
		entry: 'end',
		nodes: { end: { kind: 'result', value } },
		...extras,
	}
}
function handle(d: DecisionDefinition): ValidatedDecisionDefinition {
	const r = defineDecision(d)
	if (!r.valid)
		throw new Error(JSON.stringify(r))
	return r.data
}
function compare(a: DecisionDefinition, z: DecisionDefinition) {
	const before = handle(a)
	const after = handle(z)
	const r = compareDecisions(before, after)
	for (const item of r.results) {
		if (item.verdict === 'present') {
			expect(evaluateDecision(before, item.witness.inputs))
				.toEqual(item.witness.before)
			expect(evaluateDecision(after, item.witness.inputs))
				.toEqual(item.witness.after)
		}
	}
	return r
}
function verdicts(report: DecisionComparisonReport) {
	return Object.fromEntries(report.results.map(item => [item.kind, item.verdict]))
}
const absent = { 'input-removed': 'absent', 'input-added': 'absent', 'output-changed': 'absent' }
const bool = { type: 'boolean' } as const
const number = { type: 'number' } as const
const threshold = (v: string): DecisionPredicate => ({ op: 'lte', args: [n(v), inp('x')] })
function numericDecision(v: string, constraint = '0', reverse = false): DecisionDefinition {
	return {
		inputs: reverse ? { flag: bool, x: number } : { x: number, flag: bool },
		constraints: [threshold(constraint)],
		output: bool,
		entry: 'start',
		nodes: {
			start: { kind: 'branch', cases: [{ condition: threshold(v), then: 'yes' }], fallback: 'no' },
			yes: { kind: 'result', value: b(true) },
			no: { kind: 'result', value: b(false) },
		},
	}
}

describe('behavior comparison public contract', () => {
	it('proves equivalent graphs with reorderings, exact decimal predicates and lexical composition', () => {
		const child = numericDecision('1')
		const composed = constant({ op: 'call', decision: 'child', args: { x: inp('x'), flag: inp('flag') } }, {
			inputs: child.inputs,
			constraints: child.constraints,
			defs: { child },
		})
		const r = compare(composed, numericDecision('1.00', '0.000', true))
		expect(r)
			.toMatchObject({ status: 'equivalent', complete: true, diagnostics: [] })
		expect(verdicts(r))
			.toEqual(absent)
		expect(compare(composed, numericDecision('1.01', '0', true)).results[2])
			.toMatchObject({ kind: 'output-changed', verdict: 'present' })
	})
	it('detects directional legal-domain changes independently from changed output', () => {
		const before = numericDecision('1', '0')
		const after = numericDecision('2', '0.5')
		expect(verdicts(compare(before, after)))
			.toEqual({ ...absent, 'input-removed': 'present', 'output-changed': 'present' })
		expect(verdicts(compare(after, before)))
			.toEqual({ ...absent, 'input-added': 'present', 'output-changed': 'present' })
		const domain = { type: 'enum', values: ['a', 'b', 'c'] } as const
		const base = { inputs: { x: domain } }
		const a = constant(b(true), { ...base, constraints: [{ op: 'in', args: [inp('x'), [e('a'), e('b')]] }] })
		const z = constant(b(false), { ...base, constraints: [{ op: 'in', args: [inp('x'), [e('b'), e('c')]] }] })
		const r = compare(a, z)
		expect(r)
			.toMatchObject({ status: 'different', complete: true, diagnostics: [] })
		expect(r.results.map(item => item.verdict))
			.toEqual(['present', 'present', 'present'])
		expect(r.results)
			.toMatchObject([
				{ witness: { inputs: { x: e('a') }, before: { success: true }, after: { success: false, diagnostics: [{ code: 'INPUT_CONSTRAINT' }] } } },
				{ witness: { inputs: { x: e('c') }, before: { success: false }, after: { success: true } } },
				{ witness: { inputs: { x: e('b') }, before: { output: b(true) }, after: { output: b(false) } } },
			])
	})
	it('compares record fields by name and enum values as sets, ignoring numeric spelling', () => {
		const domain = { type: 'enum', values: ['a', 'b'] } as const
		const reordered = { type: 'enum', values: ['b', 'a'] } as const
		const a = constant({ record: { tag: inp('tag'), amount: n('0.100') } }, {
			inputs: { tag: domain, flag: bool },
			output: { type: 'record', fields: { tag: domain, amount: number } },
		})
		const z = constant({ record: { amount: n('0.1'), tag: inp('tag') } }, {
			inputs: { flag: bool, tag: reordered },
			output: { type: 'record', fields: { amount: number, tag: reordered } },
		})
		expect(compare(a, z).status)
			.toBe('equivalent')
		expect(compare(a, { ...z, nodes: { end: { kind: 'result', value: { record: { amount: n('0.1'), tag: e('a') } } } } }).results[2])
			.toMatchObject({ verdict: 'present', witness: { inputs: { tag: e('b') } } })
		expect(compare(constant(i('1'), { output: number }), constant(n('1.00'), { output: number })).status)
			.toBe('equivalent')
		expect(compare(constant(n('1'), { output: number }), constant(n('1.0001'), { output: number })).status)
			.toBe('different')
	})
	it('does not equate mismatched domain interfaces or accept untrusted handles', () => {
		const before = handle(constant(b(true), { inputs: { x: bool } }))
		expect(compareDecisions(before, before))
			.toMatchObject({ status: 'equivalent', complete: true })
		expect(compareDecisions({ ...before }, before))
			.toMatchObject({ status: 'invalid', complete: false, results: [], diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED' }] })
		expect(compareDecisions(before, {} as ValidatedDecisionDefinition).status)
			.toBe('invalid')
		const mismatched = handle(constant(n('1'), { inputs: { x: number }, output: number }))
		expect(compareDecisions(before, mismatched))
			.toMatchObject({ status: 'incompatible', complete: false, results: [], diagnostics: [{ code: 'COMPARISON_INPUT_DOMAIN', path: ['inputs'] }, { code: 'COMPARISON_OUTPUT_DOMAIN', path: ['output'] }] })
		const enumCase = (values: string[]) => constant(e(values[0]!), { inputs: { x: { type: 'enum', values } }, output: { type: 'enum', values } })
		expect(compare(enumCase(['a', 'b']), enumCase(['a', 'c'])).status)
			.toBe('incompatible')
		expect(compare(constant(i('1'), { output: { type: 'integer' } }), constant(n('1'), { output: number })).status)
			.toBe('incompatible')
		expect(compare(constant({ record: { x: b(true) } }, { output: { type: 'record', fields: { x: bool } } }), constant({ record: { y: b(true) } }, { output: { type: 'record', fields: { y: bool } } })).status)
			.toBe('incompatible')
	})
	it('ignores assertion and source/terminal identity changes, not business value changes', () => {
		const a = constant()
		const z = { ...a, entry: 'other', nodes: { other: { kind: 'result', value: b(true) } }, assertions: { false: { kind: 'forall', assert: eq(b(false), b(true)) } } } satisfies DecisionDefinition
		expect(compare(a, z).status)
			.toBe('equivalent')
	})
})

describe('backend agreement and incomplete comparison', () => {
	it('cross-checks symbolic and finite results against independent enum decision oracle', () => {
		const domain: DecisionScalarDomain = { type: 'enum', values: ['a', 'b', 'c', 'd'] }
		const make = (mask: boolean[], values: boolean[]): DecisionDefinition => ({
			inputs: { x: domain },
			constraints: [{ op: 'in', args: [inp('x'), ['a', 'b', 'c', 'd'].filter((_, j) => mask[j])
				.map(e)] }],
			output: bool,
			entry: 'choose',
			nodes: {
				choose: { kind: 'branch', cases: ['a', 'b', 'c', 'd'].map((value, j) => ({ condition: eq(inp('x'), e(value)), then: values[j] ? 'yes' : 'no' })), fallback: 'no' },
				yes: { kind: 'result', value: b(true) },
				no: { kind: 'result', value: b(false) },
			},
		})
		const bools = fc.array(fc.boolean(), { minLength: 4, maxLength: 4 })
		fc.assert(fc.property(bools.filter(mask => mask.some(Boolean)), bools, bools.filter(mask => mask.some(Boolean)), bools, (am, av, zm, zv) => {
			const a = handle(make(am, av))
			const z = handle(make(zm, zv))
			const expected = [
				am.some((v, j) => v && !zm[j]),
				zm.some((v, j) => v && !am[j]),
				am.some((v, j) => v && zm[j] && av[j] !== zv[j]),
			].map(v => v ? 'present' : 'absent')
			// 有界的符號證明可能沒有結論，但絕對不能和 oracle 矛盾。
			// 精確的有限後端和公開的備援必須做出判定。
			for (const [index, check] of compareSymbolic(getStructure(a)!, getStructure(z)!)
				.entries()) {
				if (check.verdict === 'unknown') {
					expect(check.diagnostic.code)
						.toBe('COMPARISON_LIMIT')
				}
				else {
					expect(check.verdict)
						.toBe(expected[index])
				}
			}
			for (const checks of [compareFinite(getStructure(a)!, getStructure(z)!), compareDecisions(a, z).results]) {
				expect(checks.map(c => c.verdict))
					.toEqual(expected)
			}
		}), { numRuns: 100 })
	}, 30000)
	it('does not convert exhausted or mismatched proofs to equivalence', () => {
		const a = handle(numericDecision('1'))
		const z = handle(numericDecision('2'))
		expect(compareSymbolic(getStructure(a)!, getStructure(z)!, 0)
			.map(c => c.verdict))
			.toEqual(['unknown', 'unknown', 'unknown'])
		expect(compareSymbolic(getStructure(a)!, getStructure(z)!, undefined, 0)
			.map(c => c.verdict))
			.toEqual(['unknown', 'unknown', 'unknown'])
		expect(compareFinite(getStructure(a)!, getStructure(z)!)
			.map(c => c.verdict))
			.toEqual(['unknown', 'unknown', 'unknown'])
		const solve = vi.spyOn(solver, 'solve')
		try {
			solve.mockReturnValue({ status: 'unknown', reason: 'budget' })
			expect(compareDecisions(a, z))
				.toMatchObject({ status: 'unknown', complete: false })
			solve.mockReturnValue({ status: 'sat', witness: [n('0'), b(false)] })
			expect(compareDecisions(a, z))
				.toMatchObject({ status: 'unknown', complete: false, diagnostics: [{ code: 'COMPARISON_MISMATCH' }, { code: 'COMPARISON_MISMATCH' }, { code: 'COMPARISON_MISMATCH' }] })
		}
		finally {
			solve.mockRestore()
		}
	})
	it('falls back for finite budgets but never replaces a bad symbolic witness with a finite proof', () => {
		const a = handle(constant(b(true), { inputs: { x: bool } }))
		const z = handle(constant(b(false), { inputs: { x: bool } }))
		const solve = vi.spyOn(solver, 'solve')
		try {
			solve.mockReturnValue({ status: 'unknown', reason: 'budget' })
			expect(compareDecisions(a, z))
				.toMatchObject({ status: 'different', complete: true })
			solve.mockReturnValue({ status: 'sat', witness: [b(false)] })
			const mixed = compareDecisions(a, z)
			expect(mixed)
				.toMatchObject({ status: 'different', complete: false })
			expect(mixed.results.map(c => c.verdict))
				.toEqual(['unknown', 'unknown', 'present'])
			expect(mixed.diagnostics)
				.toHaveLength(2)
		}
		finally {
			solve.mockRestore()
		}
		for (const budget of [new EvaluationBudget(0), new EvaluationBudget(2)]) {
			expect(compareFinite(getStructure(a)!, getStructure(z)!, undefined, budget)
				.map(c => c.verdict))
				.toEqual(['unknown', 'unknown', 'unknown'])
		}
		const requested: DecisionComparisonKind[] = ['output-changed']
		expect(compareFinite(getStructure(a)!, getStructure(z)!, requested))
			.toMatchObject([{ kind: 'output-changed', verdict: 'present' }])
		expect(compareFinite(getStructure(a)!, getStructure(z)!, requested, undefined, 1))
			.toMatchObject([{ kind: 'output-changed', verdict: 'unknown' }])
	})
})

describe('comparison proof failure boundaries', () => {
	it('reports each incompatible interface independently, including missing names and unequal enum cardinality', () => {
		const a = constant(b(true), { inputs: { x: bool } })
		const z = constant(b(true), { inputs: { y: bool } })
		expect(compare(a, z))
			.toEqual({
				status: 'incompatible',
				complete: false,
				results: [],
				diagnostics: [{ code: 'COMPARISON_INPUT_DOMAIN', severity: 'error', path: ['inputs'], message: 'Declared input names and domains must match' }],
			})
		const record = constant({ record: { x: b(true) } }, { inputs: a.inputs, output: { type: 'record', fields: { x: bool } } })
		for (const [left, right] of [[a, record], [record, a]] as const) {
			expect(compare(left, right))
				.toEqual({
					status: 'incompatible',
					complete: false,
					results: [],
					diagnostics: [{ code: 'COMPARISON_OUTPUT_DOMAIN', severity: 'error', path: ['output'], message: 'Declared output fields and domains must match' }],
				})
		}
		const enums = (values: string[]) => constant(e('a'), { output: { type: 'enum', values } })
		expect(compare(enums(['a']), enums(['a', 'b'])).status)
			.toBe('incompatible')
		expect(compare(enums(['a', 'b']), enums(['a'])).status)
			.toBe('incompatible')
		expect(compareDecisions({} as ValidatedDecisionDefinition, handle(a)))
			.toEqual({
				status: 'invalid',
				complete: false,
				results: [],
				diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Comparison requires two validated definitions' }],
			})
	})
	it('retains earlier proof obligations on resource exhaustion within a later query', () => {
		const a = handle(numericDecision('1'))
		const z = handle(numericDecision('2'))
		const mock = vi.spyOn(solver, 'solve')
		try {
			for (const error of [new SolverLimit('limit'), new EvaluationLimit('limit'), new RangeError('limit')]) {
				mock.mockReset()
				mock.mockReturnValueOnce({ status: 'unsat' })
					.mockImplementationOnce(() => {
						throw error
					})
					.mockReturnValueOnce({ status: 'unsat' })
				const result = compareSymbolic(getStructure(a)!, getStructure(z)!)
				expect(result)
					.toEqual([
						{ kind: 'input-removed', verdict: 'absent' },
						{ kind: 'input-added', verdict: 'unknown', diagnostic: { code: 'COMPARISON_LIMIT', severity: 'error', path: [], message: 'Behavioral comparison exceeded its resource limit', details: { kind: 'input-added' } } },
						{ kind: 'output-changed', verdict: 'absent' },
					])
			}
			mock.mockImplementation(() => {
				throw new Error('internal bug')
			})
			expect(() => compareSymbolic(getStructure(a)!, getStructure(z)!))
				.toThrow('internal bug')
		}
		finally {
			mock.mockRestore()
		}
	})
	it('does not reinterpret internal replay faults as root rejection or as equality', () => {
		const a = handle(constant(b(true)))
		const z = handle(constant(b(false)))
		const good = evaluateDecision(a, {})
		const mock = vi.spyOn(evaluation, 'evaluateInternal')
		try {
			const failures: DecisionEvaluationResult[] = [
				{ success: false, diagnostics: [] },
				{ success: false, diagnostics: [{ code: 'INPUT_CONSTRAINT', severity: 'error', path: [], message: '' }] },
				{ success: false, diagnostics: [{ code: 'INPUT_CONSTRAINT', severity: 'error', path: [], message: '', details: { invocationPath: 'not-an-array' } }] },
				{ success: false, diagnostics: [{ code: 'INPUT_CONSTRAINT', severity: 'error', path: [], message: '', details: { invocationPath: [['nodes', 'end']] } }] },
				{ success: false, diagnostics: [{ code: 'INPUT_DOMAIN', severity: 'error', path: [], message: '', details: { invocationPath: [] } }] },
			]
			for (const failure of failures) {
				for (const [left, right] of [[failure, good], [good, failure], [failure, failure]]) {
					mock.mockReset()
					mock.mockReturnValueOnce(left!)
						.mockReturnValueOnce(right!)
					const result = compareFinite(getStructure(a)!, getStructure(z)!, ['output-changed'])
					expect(result)
						.toEqual([{ kind: 'output-changed', verdict: 'unknown', diagnostic: { code: 'COMPARISON_MISMATCH', severity: 'error', path: [], message: 'Comparison witness could not be independently replayed', details: { kind: 'output-changed' } } }])
				}
			}
			mock.mockReset()
			mock.mockImplementation(() => {
				throw new Error('unexpected evaluator fault')
			})
			expect(() => compareFinite(getStructure(a)!, getStructure(z)!))
				.toThrow('unexpected evaluator fault')
			mock.mockImplementation(() => {
				throw new RangeError('bounded recursion')
			})
			expect(compareFinite(getStructure(a)!, getStructure(z)!))
				.toEqual(['input-removed', 'input-added', 'output-changed'].map(kind => ({ kind, verdict: 'unknown', diagnostic: { code: 'COMPARISON_LIMIT', severity: 'error', path: [], message: 'Behavioral comparison exceeded its resource limit', details: { kind } } })))
		}
		finally {
			mock.mockRestore()
		}
	})
	it('checks exact record differences in finite fallback and does not report an unrequested witness', () => {
		const fields = { x: bool, y: bool }
		const a = handle(constant({ record: { x: b(true), y: b(false) } }, { output: { type: 'record', fields } }))
		const z = handle(constant({ record: { x: b(true), y: b(true) } }, { output: { type: 'record', fields } }))
		expect(compareFinite(getStructure(a)!, getStructure(z)!, ['output-changed']))
			.toMatchObject([{ kind: 'output-changed', verdict: 'present' }])
		expect(compareFinite(getStructure(a)!, getStructure(z)!, ['input-added']))
			.toEqual([{ kind: 'input-added', verdict: 'absent' }])
	})
})

describe('comparison interface and finite search contracts', () => {
	const x = eq(inp('x'), b(true))
	it('rejects an added input even when every original input still matches', () => {
		const before = handle(constant(b(true), { inputs: { x: bool } }))
		const after = handle(constant(b(true), { inputs: { x: bool, y: bool } }))
		expect(compareDecisions(before, after))
			.toEqual({ status: 'incompatible', complete: false, results: [], diagnostics: [{ code: 'COMPARISON_INPUT_DOMAIN', severity: 'error', path: ['inputs'], message: 'Declared input names and domains must match' }] })
	})
	it('reports every behavioral question as absent when comparing a handle with itself', () => {
		const same = handle(constant(inp('x'), { inputs: { x: bool } }))
		expect(compareDecisions(same, same))
			.toEqual({
				status: 'equivalent',
				complete: true,
				results: [{ kind: 'input-removed', verdict: 'absent' }, { kind: 'input-added', verdict: 'absent' }, { kind: 'output-changed', verdict: 'absent' }],
				diagnostics: [],
			})
	})
	it('treats inputs rejected by both root contracts as equal observations', () => {
		const a = handle(constant(b(true), { inputs: { x: bool }, constraints: [x] }))
		const z = handle(constant(inp('x'), { inputs: { x: bool }, constraints: [x] }))
		expect(compareFinite(getStructure(a)!, getStructure(z)!))
			.toEqual([{ kind: 'input-removed', verdict: 'absent' }, { kind: 'input-added', verdict: 'absent' }, { kind: 'output-changed', verdict: 'absent' }])
	})
	it('keeps searching for a requested difference after finding an unrequested one', () => {
		// x = false 先找到 input-removed（沒有要求），x = true 才是要求的 output-changed。
		const a = handle(constant(b(false), { inputs: { x: bool } }))
		const z = handle(constant(b(true), { inputs: { x: bool }, constraints: [x] }))
		expect(compareFinite(getStructure(a)!, getStructure(z)!, ['output-changed']))
			.toMatchObject([{ kind: 'output-changed', verdict: 'present', witness: { inputs: { x: b(true) } } }])
	})
})
