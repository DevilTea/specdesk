import type { DecisionDefinition, DecisionDiagnosticCode, DecisionExpression, DecisionLiteral, DecisionPredicate, DecisionScalarDomain } from './types'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { analyzeFiniteTarget, analyzeInternal } from './analysis'
import { getStructure, verify, verifyFinite } from './definition'
import * as evaluation from './evaluation'
import { EvaluationBudget, EvaluationLimit, finiteInputs } from './finite-inputs'
import { analyzeDecision, defineDecision, evaluateDecision } from './index'
import * as solver from './solver'
import { resolveStructure } from './structure'

const b = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const e = (value: string): DecisionLiteral => ({ type: 'enum', value })
const x: DecisionExpression = { input: 'x' }
const eq = (left: DecisionExpression, right: DecisionExpression): DecisionPredicate => ({ op: 'eq', args: [left, right] })
const not = (arg: DecisionPredicate): DecisionPredicate => ({ op: 'not', args: [arg] })
const bool = { type: 'boolean' } as const
function decision(value: DecisionExpression, extra: Partial<DecisionDefinition> = {}): DecisionDefinition {
	return {
		inputs: { x: bool },
		output: bool,
		entry: 'end',
		nodes: { end: { kind: 'result', value } },
		...extra,
	}
}
const child = decision(b(true), { constraints: [eq(x, b(true))] })
const call: DecisionExpression = { op: 'call', decision: 'child', args: { x } }
function resolved(d: DecisionDefinition) {
	const result = resolveStructure(d)
	if ('diagnostic' in result || result.structure.diagnostics.length)
		throw new Error('Invalid fixture')
	return result.structure
}
function handle(d: DecisionDefinition) {
	const result = defineDecision(d)
	if (!result.valid)
		throw new Error(JSON.stringify(result))
	return result.data
}
const target = (path: readonly (string | number)[]) => ({ path, invocationPath: [] })

describe('bounded exact finite product', () => {
	it('enumerates booleans, enums, the empty product and unusual names without duplicates', () => {
		const domains = Object.fromEntries([['x', bool], ['__proto__', { type: 'enum', values: ['a', 'b'] }]]) as Record<string, DecisionScalarDomain>
		const product = finiteInputs(domains, 4)!
		const rows = [...product]
		expect(rows)
			.toEqual([
				Object.fromEntries([['x', b(false)], ['__proto__', e('a')]]),
				Object.fromEntries([['x', b(false)], ['__proto__', e('b')]]),
				Object.fromEntries([['x', b(true)], ['__proto__', e('a')]]),
				Object.fromEntries([['x', b(true)], ['__proto__', e('b')]]),
			])
		expect([...product])
			.toEqual(rows)
		expect([...finiteInputs({})!])
			.toEqual([{}])
		expect([...finiteInputs({ x: bool }, 2)!])
			.toEqual([{ x: b(false) }, { x: b(true) }])
		expect([...finiteInputs({ x: { type: 'enum', values: ['a'] } }, 1)!])
			.toEqual([{ x: e('a') }])
		expect(finiteInputs({ x: { type: 'enum', values: ['a', 'b', 'c'] } }, 2))
			.toBeUndefined()
		expect(finiteInputs(domains, 3))
			.toBeUndefined()
		expect(finiteInputs({}, 0))
			.toBeUndefined()
		expect(finiteInputs({ x: { type: 'number' } }))
			.toBeUndefined()
		expect(finiteInputs({ x: { type: 'integer' } }))
			.toBeUndefined()
		expect(finiteInputs(Object.fromEntries(Array.from({ length: 14 }, (_, i) => [String(i), bool]))))
			.toBeUndefined()
	})
	it('charges cumulative work and allows exactly the limit', () => {
		const budget = new EvaluationBudget(3)
		budget.tick(2)
		budget.tick()
		expect(() => budget.tick())
			.toThrow(new EvaluationLimit('Finite evaluation work limit exceeded'))
	})
})

describe('finite proof admission', () => {
	it('distinguishes root rejection, input contract faults, body faults and empty domains', () => {
		const fault = decision(call, { defs: { child } })
		const cases: [DecisionDefinition, string[]][] = [
			[decision(x), []],
			[{ ...fault, constraints: [eq(x, b(true))] }, []],
			[{ ...fault, constraints: [{ op: 'any', args: [] }] }, ['INPUT_DOMAIN_EMPTY']],
			[fault, ['DECISION_NOT_TOTAL']],
			[decision(b(true), { defs: { child }, constraints: [eq(call, b(true))] }), ['INPUT_CONTRACT_UNDEFINED']],
			[decision(b(true), { defs: { child }, constraints: [eq(call, b(true)), { op: 'any', args: [] }] }), ['INPUT_CONTRACT_UNDEFINED', 'INPUT_DOMAIN_EMPTY']],
		]
		for (const [definition, codes] of cases) {
			const structure = resolved(definition)
			const finite = verifyFinite(structure)
			const symbolic = verify(structure)
			expect(finite.diagnostics.map(d => d.code))
				.toEqual(codes)
			expect(finite.status)
				.toBe(symbolic.status)
			expect(finite.diagnostics.map(d => d.code))
				.toEqual(symbolic.diagnostics.map(d => d.code))
			if (finite.valid) {
				expect(evaluateDecision(finite.data, { x: b(true) }).success)
					.toBe(true)
			}
			else if (codes.includes('DECISION_NOT_TOTAL')) {
				expect(finite.diagnostics[0]?.details?.witness)
					.toEqual({ inputs: { x: b(false) } })
			}
		}
	})
	it('never admits a prefix proof on exhaustion, oversize or infinite domains', () => {
		expect(verifyFinite(resolved(decision(x)), new EvaluationBudget(0)).status)
			.toBe('unverified')
		expect(verifyFinite(resolved(decision(x)), undefined, 1).status)
			.toBe('unverified')
		expect(verifyFinite(resolved(decision(b(true), { inputs: { n: { type: 'number' } } }))).status)
			.toBe('unverified')
		const expensive = decision(b(true), { inputs: {}, constraints: [{ op: 'all', args: Array.from({ length: 100 }, () => ({ op: 'all', args: [] })) }] })
		expect(verifyFinite(resolved(expensive), new EvaluationBudget(20)).status)
			.toBe('unverified')
		expect(verifyFinite(resolved(expensive), new EvaluationBudget(1000)).status)
			.toBe('valid')
	})
	it('fails closed on malformed replay outcomes and retains definite violations on exhaustion', () => {
		const structure = resolved(decision(x))
		const mock = vi.spyOn(evaluation, 'evaluateInternal')
		const fail = (code: string, rootPhase?: string, invocationPath: string[][] = []) => ({
			success: false as const,
			diagnostics: [{ code: code as DecisionDiagnosticCode, severity: 'error' as const, message: 'fixture', path: ['nodes', 'end'], details: { rootPhase, invocationPath } }],
		})
		try {
			for (const code of ['INPUT_INSPECTION_LIMIT', 'INPUT_INVALID', 'INPUT_DOMAIN']) {
				mock.mockReturnValue(fail(code, 'body'))
				expect(verifyFinite(structure).status)
					.toBe('unverified')
			}
			mock.mockReturnValue(fail('UNEXPECTED'))
			expect(verifyFinite(structure).status)
				.toBe('unverified')
			mock.mockReturnValue(fail('INPUT_DOMAIN', 'body', [['defs', 'child']]))
			const child = verifyFinite(structure)
			expect(child.diagnostics)
				.toEqual([{
					code: 'DECISION_NOT_TOTAL',
					severity: 'error',
					message: 'Execution fails for a legal input',
					path: ['nodes', 'end'],
					details: { witness: { inputs: { x: b(false) } }, runtimeDiagnostic: fail('INPUT_DOMAIN', 'body', [['defs', 'child']]).diagnostics[0] },
				}])
			mock.mockReturnValueOnce(fail('CALL_FAILURE', 'input'))
				.mockReturnValueOnce(fail('CALL_FAILURE', 'body'))
			expect(verifyFinite(structure).diagnostics.map(d => d.code))
				.toEqual(['INPUT_CONTRACT_UNDEFINED', 'DECISION_NOT_TOTAL'])
			mock.mockReturnValueOnce(fail('CALL_FAILURE', 'input'))
				.mockImplementationOnce(() => { throw new EvaluationLimit('fixture') })
			expect(verifyFinite(structure).diagnostics.map(d => d.code))
				.toEqual(['INPUT_CONTRACT_UNDEFINED'])
			mock.mockImplementation(() => {
				throw new RangeError('fixture')
			})
			expect(verifyFinite(structure).status)
				.toBe('unverified')
			mock.mockImplementation(() => {
				throw new Error('unexpected fixture')
			})
			expect(() => verifyFinite(structure))
				.toThrow('unexpected fixture')
		}
		finally {
			mock.mockRestore()
		}
	})
	it('uses exact finite fallback only for a resource limit and never for a replay mismatch', () => {
		const solve = vi.spyOn(solver, 'solve')
		try {
			solve.mockReturnValue({ status: 'unknown', reason: 'budget' })
			expect(defineDecision(decision(x)).status)
				.toBe('valid')
			expect(defineDecision(decision(call, { defs: { child } })).diagnostics[0]?.code)
				.toBe('DECISION_NOT_TOTAL')
			expect(defineDecision(decision(b(true), { inputs: { n: { type: 'number' } } })).status)
				.toBe('unverified')
			solve.mockReturnValue({ status: 'sat', witness: [b(true)] })
			expect(defineDecision(decision(x)).diagnostics[0]?.code)
				.toBe('VERIFICATION_MISMATCH')
		}
		finally {
			solve.mockRestore()
		}
	})
})

describe('finite and symbolic analysis differential', () => {
	it('matches symbolic verdicts, assertion quantifiers, and shadowing with generated branch orders', () => {
		fc.assert(fc.property(fc.array(fc.tuple(fc.boolean(), fc.boolean()), { minLength: 1, maxLength: 6 }), fc.boolean(), fc.boolean(), (cases, useConstraint, fallback) => {
			const d = decision(x, {
				...(useConstraint ? { constraints: [eq(x, b(true))] } : {}),
				entry: 'branch',
				nodes: {
					branch: { kind: 'branch', cases: cases.map(([condition, output]) => ({ condition: eq(x, b(condition)), then: output ? 'yes' : 'no' })), fallback: fallback ? 'yes' : 'no' },
					yes: { kind: 'result', value: b(true) },
					no: { kind: 'result', value: b(false) },
				},
				assertions: {
					all: { kind: 'forall', assert: eq({ result: true }, b(true)) },
					some: { kind: 'exists', assert: eq({ result: true }, b(false)) },
					empty: { kind: 'forall', when: { op: 'any', args: [] }, assert: eq(x, b(false)) },
				},
			})
			const structure = resolved(d)
			const finite = verifyFinite(structure)
			const symbolic = verify(structure)
			expect(finite.status)
				.toBe(symbolic.status)
			if (!finite.valid || !symbolic.valid)
				throw new Error('Invalid generated graph')
			const branchTargets = cases.map((_, index) => target(['nodes', 'branch', 'cases', index, 'then']))
			for (const [kind, targets] of [
				['reachability', [...branchTargets, target(['nodes', 'branch', 'fallback']), target(['nodes', 'yes'])]],
				['shadowing', branchTargets],
				['assertion', ['all', 'some', 'empty'].map(name => target(['assertions', name]))],
			] as const) {
				const symbolicReport = analyzeInternal(symbolic.data, { kind, targets })
				for (const [index, t] of targets.entries()) {
					const actual = analyzeFiniteTarget(structure, kind, t)!
					const expected = symbolicReport.results[index]!
					expect(actual.verdict)
						.toBe(expected.verdict)
					if ('vacuous' in expected) {
						expect(actual)
							.toMatchObject({ vacuous: expected.vacuous })
					}
					if ('witness' in actual && actual.witness) {
						expect(evaluateDecision(finite.data, actual.witness.inputs))
							.toMatchObject({ success: true, output: actual.witness.output, terminal: actual.witness.terminal })
					}
				}
			}
		}), { numRuns: 100 })
	})
	it('does not hide assertion faults, even after a quantifier witness, and distinguishes an undefined guard', () => {
		const structure = resolved(decision(x, {
			defs: { child },
			assertions: {
				fault: { kind: 'exists', assert: eq(call, b(true)) },
				guard: { kind: 'forall', when: eq(call, b(false)), assert: eq(x, b(true)) },
				skip: { kind: 'forall', when: not(eq(x, x)), assert: eq(call, b(true)) },
			},
		}))
		expect(analyzeFiniteTarget(structure, 'assertion', target(['assertions', 'fault'])))
			.toMatchObject({ verdict: 'invalid', vacuous: false, witness: { inputs: { x: b(false) } } })
		expect(analyzeFiniteTarget(structure, 'assertion', target(['assertions', 'guard'])))
			.toMatchObject({ verdict: 'invalid', vacuous: 'unknown' })
		expect(analyzeFiniteTarget(structure, 'assertion', target(['assertions', 'skip'])))
			.toMatchObject({ verdict: 'satisfied', vacuous: true })
	})
	it('distinguishes root exclusion, failed replay, incomplete trace and counterfactual failure', () => {
		const structure = resolved(decision(x, {
			entry: 'branch',
			nodes: {
				branch: { kind: 'branch', cases: [{ condition: eq(x, b(true)), then: 'yes' }], fallback: 'no' },
				yes: { kind: 'result', value: b(true) },
				no: { kind: 'result', value: b(false) },
			},
		}))
		const t = target(['nodes', 'branch', 'cases', 0, 'then'])
		const successful = { success: true as const, output: b(false), terminal: target(['nodes', 'no']) }
		const fail = (code: string, invocationPath?: string[][]) => ({
			success: false as const,
			diagnostics: [{ code: code as DecisionDiagnosticCode, severity: 'error' as const, message: 'fixture', path: [], ...(invocationPath ? { details: { invocationPath } } : {}) }],
		})
		const trace = vi.spyOn(evaluation, 'traceInternal')
		const replay = vi.spyOn(evaluation, 'replayCounterfactual')
		try {
			trace.mockReturnValue({ status: 'complete', events: [], result: fail('INPUT_CONSTRAINT', []) })
			expect(analyzeFiniteTarget(structure, 'reachability', t))
				.toMatchObject({ verdict: 'unreachable' })
			for (const failure of [fail('INPUT_CONSTRAINT', [['defs', 'child']]), fail('INPUT_CONSTRAINT'), fail('OTHER', []), { success: false as const, diagnostics: [] }]) {
				trace.mockReturnValue({ status: 'complete', events: [], result: failure })
				expect(analyzeFiniteTarget(structure, 'reachability', t))
					.toBeUndefined()
			}
			trace.mockReturnValue({ status: 'incomplete', events: [], result: successful })
			expect(analyzeFiniteTarget(structure, 'reachability', t))
				.toBeUndefined()
			trace.mockReturnValue({ status: 'complete', events: [], result: successful })
			replay.mockReturnValue({ result: fail('OTHER') })
			expect(analyzeFiniteTarget(structure, 'shadowing', t))
				.toBeUndefined()
			expect(analyzeFiniteTarget(structure, 'reachability', t))
				.toMatchObject({ verdict: 'unreachable' })
			replay.mockReturnValue({ result: successful, matches: true })
			expect(analyzeFiniteTarget(structure, 'shadowing', t))
				.toMatchObject({ verdict: 'shadowed', witness: { inputs: { x: b(false) } } })
			replay.mockReturnValue({ result: successful, matches: false })
			expect(analyzeFiniteTarget(structure, 'shadowing', t))
				.toMatchObject({ verdict: 'not-shadowed' })
			trace.mockImplementation(() => {
				throw new RangeError('fixture')
			})
			expect(analyzeFiniteTarget(structure, 'reachability', t))
				.toBeUndefined()
			trace.mockImplementation(() => {
				throw new Error('unexpected fixture')
			})
			expect(() => analyzeFiniteTarget(structure, 'reachability', t))
				.toThrow('unexpected fixture')
		}
		finally {
			trace.mockRestore()
			replay.mockRestore()
		}
	})
	it('tracks applicability separately for absent and faulting assertion replays', () => {
		const structure = resolved(decision(x, { assertions: { a: { kind: 'forall', assert: eq(x, b(true)) } } }))
		const t = target(['assertions', 'a'])
		const result = { success: true as const, output: b(false), terminal: target(['nodes', 'end']) }
		const diagnostic = { code: 'FAULT' as DecisionDiagnosticCode, severity: 'error' as const, path: t.path, message: 'fixture' }
		const replay = vi.spyOn(evaluation, 'replayAssertion')
		try {
			replay.mockReturnValue({ result })
			expect(analyzeFiniteTarget(structure, 'assertion', t))
				.toMatchObject({ verdict: 'satisfied', vacuous: true })
			replay.mockReturnValue({ result, assertion: { status: 'invalid', applicable: true, diagnostic } })
			expect(analyzeFiniteTarget(structure, 'assertion', t))
				.toMatchObject({ verdict: 'invalid', vacuous: false, diagnostic, witness: { inputs: { x: b(false) } } })
			replay.mockReturnValueOnce({ result, assertion: { status: 'invalid', diagnostic } })
				.mockReturnValueOnce({ result, assertion: { status: 'violated' } })
			expect(analyzeFiniteTarget(structure, 'assertion', t))
				.toMatchObject({ verdict: 'invalid', vacuous: false, diagnostic })
			replay.mockReturnValueOnce({ result, assertion: { status: 'violated' } })
				.mockReturnValueOnce({ result, assertion: { status: 'invalid', diagnostic } })
			expect(analyzeFiniteTarget(structure, 'assertion', t))
				.toMatchObject({ verdict: 'invalid', vacuous: false, diagnostic, witness: { inputs: { x: b(true) } } })
		}
		finally {
			replay.mockRestore()
		}
	})
	it('preserves unknown on incomplete fallback and retains invalid selectors in public reports', () => {
		const d = decision(x, { assertions: { a: { kind: 'forall', assert: eq(x, b(true)) } } })
		const validated = handle(d)
		const structure = getStructure(validated)!
		const a = target(['assertions', 'a'])
		expect(analyzeFiniteTarget(structure, 'assertion', a, new EvaluationBudget(0)))
			.toBeUndefined()
		expect(analyzeFiniteTarget(structure, 'assertion', a, undefined, 1))
			.toBeUndefined()
		expect(analyzeFiniteTarget(structure, 'assertion', target(['missing'])))
			.toBeUndefined()
		const solve = vi.spyOn(solver, 'solve')
			.mockReturnValue({ status: 'unknown', reason: 'budget' })
		try {
			const report = analyzeDecision(validated, { kind: 'assertion', targets: [a, target(['missing'])] })
			expect(report.status)
				.toBe('invalid')
			expect(report.results)
				.toMatchObject([{ verdict: 'violated', vacuous: false }, { verdict: 'query-error' }])
		}
		finally {
			solve.mockRestore()
		}
	})
})

describe('finite and symbolic admission diagnostics', () => {
	it('report identical diagnostics, including messages, paths and witnesses', () => {
		// 這些例子的失敗輸入都只有 x = false，兩種證明找到的 witness 必定相同。
		const fault = decision(call, { defs: { child } })
		const definitions = [
			{ ...fault, constraints: [{ op: 'any', args: [] }] },
			fault,
			decision(b(true), { defs: { child }, constraints: [eq(call, b(true))] }),
			decision(b(true), { defs: { child }, constraints: [eq(call, b(true)), { op: 'any', args: [] }] }),
		] satisfies DecisionDefinition[]
		for (const definition of definitions) {
			const structure = resolved(definition)
			const symbolic = verify(structure)
			expect(symbolic.valid)
				.toBe(false)
			expect(verifyFinite(structure))
				.toEqual(symbolic)
		}
		expect(verifyFinite(resolved(definitions[0]!)).diagnostics)
			.toEqual([{ code: 'INPUT_DOMAIN_EMPTY', severity: 'error', path: ['constraints'], message: 'No raw input satisfies the input contract' }])
	})
})
