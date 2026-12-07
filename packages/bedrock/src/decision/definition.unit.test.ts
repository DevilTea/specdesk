import type { ValidatedDecisionDefinition } from './index'
import type { DecisionDefinition, DecisionExpression, DecisionLiteral, DecisionPredicate } from './types'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { orderDiscount } from '../../fixtures/decision/order-discount'
import { verify } from './definition'
import { evaluateInternal } from './evaluation'
import { defineDecision, evaluateDecision, traceDecision } from './index'
import * as solver from './solver'
import { resolveStructure } from './structure'

const bool = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const num = (value: string): DecisionLiteral => ({ type: 'number', value })
const tag = (value: string): DecisionLiteral => ({ type: 'enum', value })
const eq = (a: DecisionExpression, b: DecisionExpression): DecisionPredicate => ({ op: 'eq', args: [a, b] })
const input = (name: string): DecisionExpression => ({ input: name })
const call = (decision: string, args: Record<string, DecisionExpression> = {}): DecisionExpression => ({ op: 'call', decision, args })
function decision(value: DecisionExpression = bool(true), extras: Partial<DecisionDefinition> = {}): DecisionDefinition {
	return { inputs: {}, output: { type: 'boolean' }, entry: 'return', nodes: { return: { kind: 'result', value } }, ...extras }
}
function resolved(definition: DecisionDefinition) {
	const result = resolveStructure(definition)
	if ('diagnostic' in result || result.structure.diagnostics.length)
		throw new Error('Fixture is structurally invalid')
	return result.structure
}
function validated(definition: DecisionDefinition): ValidatedDecisionDefinition {
	const result = defineDecision(definition)
	expect(result)
		.toMatchObject({ valid: true, status: 'valid' })
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
const sub = decision(bool(true), {
	inputs: { x: { type: 'boolean' } },
	constraints: [eq(input('x'), bool(true))],
})
const check = call('check', { x: input('x') })
function root(value: DecisionExpression, extras: Partial<DecisionDefinition> = {}): DecisionDefinition {
	return decision(value, {
		inputs: { x: { type: 'boolean' } },
		defs: { check: sub },
		...extras,
	})
}

describe('mandatory verification and trusted execution', () => {
	it('validates and executes the composed canonical fixture', () => {
		const handle = validated(orderDiscount)
		const inputs = { total: num('1000'), member: bool(true) }
		expect(evaluateDecision(handle, inputs))
			.toMatchObject({ success: true, output: { type: 'record', fields: { rate: num('0.1'), eligible: bool(true) } } })
		expect(traceDecision(handle, inputs).result)
			.toEqual(evaluateDecision(handle, inputs))
		expect(traceDecision(handle, inputs, 0).status)
			.toBe('incomplete')
		expect(evaluateDecision(handle, { ...inputs, total: num('-1') }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_CONSTRAINT' }] })
	})
	it('rejects malformed and structurally invalid definitions', () => {
		expect(defineDecision(null))
			.toMatchObject({ valid: false, status: 'invalid' })
		expect(defineDecision(decision(input('missing'))))
			.toMatchObject({ valid: false, status: 'invalid' })
	})
	it('rejects an empty legal domain', () => {
		expect(defineDecision(root(bool(true), { constraints: [eq(input('x'), bool(true)), eq(input('x'), bool(false))] })))
			.toMatchObject({ valid: false, status: 'invalid', diagnostics: [{ code: 'INPUT_DOMAIN_EMPTY' }] })
	})
	it('replays a demanded failing call in the raw input contract', () => {
		const definition = root(bool(true), { constraints: [eq(check, bool(true))] })
		const result = defineDecision(definition)
		expect(result)
			.toMatchObject({ valid: false, status: 'invalid', diagnostics: [{ code: 'INPUT_CONTRACT_UNDEFINED', details: { witness: { inputs: { x: bool(false) } }, runtimeDiagnostic: { code: 'INPUT_CONSTRAINT' } } }] })
	})
	it('replays a failing call on legal input, but accepts a guarding assumption', () => {
		expect(defineDecision(root(check)))
			.toMatchObject({ valid: false, status: 'invalid', diagnostics: [{ code: 'DECISION_NOT_TOTAL', details: { witness: { inputs: { x: bool(false) } } } }] })
		validated(root(check, { constraints: [eq(input('x'), bool(true))] }))
	})
	it('does not demand unused definitions, bindings, nodes, or skipped branches', () => {
		const definition = root(bool(true), {
			bindings: { unused: check },
			entry: 'branch',
			nodes: {
				branch: { kind: 'branch', cases: [{ condition: { op: 'all', args: [] }, then: 'safe' }], fallback: 'unsafe' },
				safe: { kind: 'result', value: bool(true) },
				unsafe: { kind: 'result', value: { binding: 'unused' } },
			},
		})
		validated(definition)
	})
	it('preserves all, any, not and in short circuit, including the subject of an empty in', () => {
		for (const condition of [
			{ op: 'any', args: [eq(input('x'), bool(false)), eq(check, bool(true))] },
			{ op: 'not', args: [{ op: 'all', args: [eq(input('x'), bool(true)), eq(check, bool(false))] }] },
			{ op: 'in', args: [input('x'), [bool(false), check]] },
		] satisfies DecisionPredicate[]) {
			validated(root(bool(true), { constraints: [condition] }))
		}
		expect(defineDecision(root(bool(true), { constraints: [{ op: 'in', args: [check, []] }] })))
			.toMatchObject({ valid: false, status: 'invalid', diagnostics: [{ code: 'INPUT_CONTRACT_UNDEFINED' }, { code: 'INPUT_DOMAIN_EMPTY' }] })
	})
	it('validates numeric return and call argument narrowing over exact mathematical values', () => {
		const narrow = decision(input('x'), { inputs: { x: { type: 'integer' } }, output: { type: 'integer' } })
		const definition = decision(call('narrow', { x: input('x') }), { inputs: { x: { type: 'number' } }, output: { type: 'integer' }, defs: { narrow } })
		expect(defineDecision(definition))
			.toMatchObject({ valid: false, status: 'invalid', diagnostics: [{ code: 'DECISION_NOT_TOTAL', details: { runtimeDiagnostic: { code: 'INPUT_DOMAIN' } } }] })
		validated({ ...definition, constraints: [eq(input('x'), num('9999999999999999999999999.000'))] })
		expect(defineDecision(decision(input('x'), { inputs: { x: { type: 'number' } }, output: { type: 'integer' } })))
			.toMatchObject({ valid: false, status: 'invalid', diagnostics: [{ code: 'DECISION_NOT_TOTAL', details: { runtimeDiagnostic: { code: 'OUTPUT_DOMAIN' } } }] })
	})
	it('validates enum narrowing through record call projection', () => {
		const child = decision({ record: { tag: input('x') } }, {
			inputs: { x: { type: 'enum', values: ['a', 'b'] } },
			output: { type: 'record', fields: { tag: { type: 'enum', values: ['a', 'b'] } } },
		})
		const definition = decision({ field: 'tag', of: call('child', { x: input('x') }) }, {
			inputs: child.inputs,
			output: { type: 'enum', values: ['a'] },
			defs: { child },
		})
		expect(defineDecision(definition))
			.toMatchObject({ valid: false, status: 'invalid', diagnostics: [{ code: 'DECISION_NOT_TOTAL', details: { witness: { inputs: { x: tag('b') } } } }] })
		validated({ ...definition, constraints: [eq(input('x'), tag('a'))] })
	})
	it('does not evaluate ordinary assertions while creating definitions', () => {
		validated(decision(bool(true), { assertions: { false: { kind: 'forall', assert: eq({ result: true }, bool(false)) } } }))
	})
	it('fails closed for exhausted work budgets', () => {
		for (const budgets of [[0, 1000], [1000, 0]] as const) {
			expect(verify(resolved(root(check)), ...budgets))
				.toMatchObject({ valid: false, status: 'unverified', diagnostics: [{ code: 'VERIFICATION_LIMIT' }] })
		}
	})
	it('owns a frozen snapshot and rejects forged or cloned handles', () => {
		const definition = decision()
		const handle = validated(definition)
		definition.nodes = {}
		expect(Object.isFrozen(handle.definition.nodes))
			.toBe(true)
		expect(evaluateDecision(handle, {}))
			.toMatchObject({ success: true })
		for (const forged of [{ ...handle }, JSON.parse(JSON.stringify(handle)), null]) {
			expect(evaluateDecision(forged as ValidatedDecisionDefinition, {}))
				.toMatchObject({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED' }] })
			expect(traceDecision(forged as ValidatedDecisionDefinition, {}).result)
				.toMatchObject({ success: false })
		}
	})
	it('agrees with exhaustive execution on generated bounded boolean graphs', () => {
		fc.assert(fc.property(fc.array(fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()), { minLength: 1, maxLength: 5 }), fc.boolean(), fc.boolean(), (cases, fallback, constrain) => {
			const definition = root(bool(true), {
				entry: 'branch',
				constraints: constrain ? [eq(input('x'), bool(true))] : [],
				nodes: {
					branch: { kind: 'branch', cases: cases.map(([x, negate, demand], index) => ({
						condition: negate ? { op: 'not', args: [eq(input('x'), bool(x))] } : eq(input('x'), bool(x)),
						then: demand ? 'unsafe' : `safe${index}`,
					})), fallback: fallback ? 'unsafe' : 'safe' },
					unsafe: { kind: 'result', value: check },
					safe: { kind: 'result', value: bool(true) },
					...Object.fromEntries(cases.map((_, index) => [`safe${index}`, { kind: 'result', value: bool(true) }])),
				},
			})
			const structure = resolved(definition)
			const legal = constrain ? [true] : [true, false]
			const expected = legal.every(x => evaluateInternal(structure, { x: bool(x) }).success)
			expect(defineDecision(definition).status)
				.toBe(expected ? 'valid' : 'invalid')
		}), { numRuns: 150 })
	})
})

describe('public resource and immutable-handle regressions', () => {
	it('fails closed at the public snapshot depth boundary without treating exhaustion as a structural defect', () => {
		let nested: unknown = {}
		for (let index = 0; index < 260; index++)
			nested = { next: nested }
		expect(defineDecision(nested))
			.toEqual({ valid: false, status: 'unverified', diagnostics: [{ code: 'VERIFICATION_LIMIT', severity: 'error', path: [], message: 'Mandatory verification exceeded its resource limit' }] })
	})
	it('returns unverified rather than admitting unsupported precision work', () => {
		const definition = decision(input('x'), {
			inputs: { x: { type: 'number' } },
			output: { type: 'number' },
			constraints: [
				{ op: 'gt', args: [input('x'), num('0')] },
				{ op: 'lt', args: [input('x'), num(`0.${'0'.repeat(499999)}1`)] },
			],
		})
		expect(defineDecision(definition))
			.toMatchObject({ valid: false, status: 'unverified', diagnostics: [{ code: 'VERIFICATION_LIMIT' }] })
	})
	it('retains a confirmed violation even if other proof obligations exceed their budgets', () => {
		const definition = root(bool(true), { constraints: [eq(check, bool(true)), { op: 'any', args: [] }] })
		const structure = resolved(definition)
		expect(verify(structure, 2))
			.toMatchObject({ valid: false, status: 'invalid', diagnostics: [{ code: 'INPUT_DOMAIN_EMPTY' }] })
		expect(verify(structure))
			.toMatchObject({ valid: false, status: 'invalid', diagnostics: [{ code: 'INPUT_CONTRACT_UNDEFINED' }, { code: 'INPUT_DOMAIN_EMPTY' }] })
	})
})

describe('independent verification replay safety', () => {
	it('fails closed when a solver claims a violation that ordinary execution does not reproduce', () => {
		const definition = resolved(decision())
		const solve = vi.spyOn(solver, 'solve')
		try {
			for (const violationIndex of [0, 2]) {
				solve.mockReset()
				for (let index = 0; index < 3; index++) {
					solve.mockReturnValueOnce(index === 1 || index === violationIndex
						? { status: 'sat', witness: [] }
						: { status: 'unsat' })
				}
				expect(verify(definition))
					.toMatchObject({ valid: false, status: 'unverified', diagnostics: [{ code: 'VERIFICATION_MISMATCH', severity: 'error', path: [] }] })
			}
		}
		finally {
			solve.mockRestore()
		}
	})
	it('rejects an inadmissible witness as evidence of nonemptiness or a runtime violation', () => {
		const structure = resolved(root(bool(true), { constraints: [eq(input('x'), bool(true))] }))
		const solve = vi.spyOn(solver, 'solve')
		try {
			for (const invalidIndex of [0, 1, 2]) {
				solve.mockReset()
				for (let index = 0; index < 3; index++) {
					if (index === invalidIndex)
						solve.mockReturnValueOnce({ status: 'sat', witness: [bool(false)] })
					else if (index === 1)
						solve.mockReturnValueOnce({ status: 'sat', witness: [bool(true)] })
					else
						solve.mockReturnValueOnce({ status: 'unsat' })
				}
				expect(verify(structure))
					.toMatchObject({ valid: false, status: 'unverified', diagnostics: [{ code: 'VERIFICATION_MISMATCH' }] })
			}
		}
		finally {
			solve.mockRestore()
		}
	})
})

describe('verification admission and diagnostic contracts', () => {
	it('reports the exact origin of an empty domain and of replayed obligations', () => {
		expect(defineDecision(root(bool(true), { constraints: [{ op: 'any', args: [] }] })))
			.toEqual({ valid: false, status: 'invalid', diagnostics: [{ code: 'INPUT_DOMAIN_EMPTY', severity: 'error', path: ['constraints'], message: 'No raw input satisfies the input contract' }] })
		for (const [source, code, message] of [
			[root(bool(true), { constraints: [eq(check, bool(true))] }), 'INPUT_CONTRACT_UNDEFINED', 'Input contract evaluation fails for a raw input'],
			[root(check), 'DECISION_NOT_TOTAL', 'Execution fails for a legal input'],
		] as const) {
			const result = defineDecision(source)
			expect(result.diagnostics[0])
				.toMatchObject({ code, message, severity: 'error', path: ['defs', 'check', 'constraints', 0] })
		}
		expect(defineDecision(decision()).diagnostics)
			.toEqual([])
	})
	it('does not confuse a body failure with an empty legal domain', () => {
		const structure = resolved(root(check))
		const solve = vi.spyOn(solver, 'solve')
		try {
			solve.mockReturnValueOnce({ status: 'unsat' })
				.mockReturnValueOnce({ status: 'sat', witness: [bool(false)] })
				.mockReturnValueOnce({ status: 'unknown', reason: 'budget' })
			expect(verify(structure))
				.toMatchObject({ valid: false, status: 'unverified', diagnostics: [{ code: 'VERIFICATION_LIMIT' }] })
			solve.mockReturnValueOnce({ status: 'sat', witness: [bool(false)] })
				.mockReturnValueOnce({ status: 'sat', witness: [bool(true)] })
				.mockReturnValueOnce({ status: 'unsat' })
			expect(verify(structure))
				.toMatchObject({ valid: false, status: 'unverified', diagnostics: [{ code: 'VERIFICATION_MISMATCH', message: 'Solver witness could not be independently replayed' }] })
		}
		finally {
			solve.mockRestore()
		}
	})
	it('rejects malformed and out-of-domain solver witnesses rather than diagnosing execution', () => {
		const structure = resolved(root(bool(true)))
		let deep: unknown = {}
		for (let index = 0; index < 300; index++)
			deep = { child: deep }
		const solve = vi.spyOn(solver, 'solve')
		try {
			for (const witness of [[], [num('1')], [deep as DecisionLiteral]]) {
				solve.mockReturnValueOnce({ status: 'sat', witness })
					.mockReturnValueOnce({ status: 'sat', witness: [bool(true)] })
					.mockReturnValueOnce({ status: 'unsat' })
				expect(verify(structure))
					.toMatchObject({ valid: false, status: 'unverified', diagnostics: [{ code: 'VERIFICATION_MISMATCH' }] })
			}
		}
		finally {
			solve.mockRestore()
		}
	})
	it('does not disguise programming errors as exhausted proof budgets', () => {
		const error = new TypeError('unexpected solver fault')
		const solve = vi.spyOn(solver, 'solve')
			.mockImplementation(() => { throw error })
		try {
			expect(() => verify(resolved(decision())))
				.toThrow(error)
			expect(() => defineDecision(decision()))
				.toThrow(error)
		}
		finally {
			solve.mockRestore()
		}
	})
	it('returns no execution events for untrusted handles', () => {
		const forged = {} as ValidatedDecisionDefinition
		const result = { success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Execution requires a trusted validated definition' }] }
		expect(evaluateDecision(forged, {}))
			.toEqual(result)
		expect(traceDecision(forged, {}))
			.toEqual({ result, status: 'complete', events: [] })
		expect(defineDecision(null).diagnostics)
			.toHaveLength(1)
	})
})
