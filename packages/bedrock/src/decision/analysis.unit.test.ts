import type { DecisionAnalysisQuery, DecisionAnalysisTarget, ValidatedDecisionDefinition } from './index'
import type { DecisionDefinition, DecisionDiagnosticCode, DecisionExpression, DecisionLiteral, DecisionPredicate } from './types'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { analyzeFiniteTarget, analyzeInternal } from './analysis'
import { getStructure } from './definition'
import * as evaluation from './evaluation'
import { analyzeDecision, defineDecision, evaluateDecision, traceDecision } from './index'
import * as solver from './solver'

const bool = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const eq = (a: DecisionExpression, b: DecisionExpression): DecisionPredicate => ({ op: 'eq', args: [a, b] })
const input = (name: string): DecisionExpression => ({ input: name })
const call = (decision: string, args: Record<string, DecisionExpression>): DecisionExpression => ({ op: 'call', decision, args })
const target = (path: DecisionAnalysisTarget['path'], invocationPath: DecisionAnalysisTarget['invocationPath'] = []): DecisionAnalysisTarget => ({ path, invocationPath })
function decision(value: DecisionExpression, extras: Partial<DecisionDefinition> = {}): DecisionDefinition {
	return { inputs: {}, output: { type: 'boolean' }, entry: 'result', nodes: { result: { kind: 'result', value } }, ...extras }
}
function handle(definition: DecisionDefinition) {
	const result = defineDecision(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result))
	return result.data
}
function query(definition: DecisionDefinition, kind: DecisionAnalysisQuery['kind'], targets: DecisionAnalysisTarget[]) {
	return analyzeDecision(handle(definition), { kind, targets })
}
const child = decision(input('x'), {
	inputs: { x: { type: 'boolean' } },
	entry: 'check',
	nodes: {
		check: { kind: 'branch', cases: [{ condition: eq(input('x'), bool(true)), then: 'yes' }], fallback: 'no' },
		yes: { kind: 'result', value: bool(true) },
		no: { kind: 'result', value: bool(false) },
	},
	assertions: { yes: { kind: 'forall', assert: eq({ result: true }, bool(true)) } },
})
const branch = (index: number) => target(['nodes', 'check', 'cases', index, 'then'])
const tested = (index: number) => target(['nodes', 'check', 'cases', index, 'condition'])
const xTrue = eq(input('x'), bool(true))
const xFalse = eq(input('x'), bool(false))
const root = decision(bool(true), {
	inputs: child.inputs,
	entry: 'check',
	nodes: {
		check: { kind: 'branch', cases: [
			{ condition: xTrue, then: 'yes' },
			{ condition: xTrue, then: 'never' },
			{ condition: { op: 'all', args: [xTrue, xFalse] }, then: 'never' },
		], fallback: 'no' },
		yes: { kind: 'result', value: bool(true) },
		no: { kind: 'result', value: bool(false) },
		never: { kind: 'result', value: bool(false) },
	},
})
describe('analysis', () => {
	it('distinguishes tested conditions from chosen branches and shadowing from intrinsic infeasibility', () => {
		const report = query(root, 'reachability', [branch(0), branch(1), tested(1), branch(2), target(['nodes', 'never']), target([])])
		expect(report.status)
			.toBe('complete')
		expect(report.results.map(result => result.verdict))
			.toEqual(['reachable', 'unreachable', 'reachable', 'unreachable', 'unreachable', 'reachable'])
		expect(report.results[0])
			.toMatchObject({ witness: { inputs: { x: bool(true) }, output: bool(true) } })
		expect(report.results[2])
			.toMatchObject({ witness: { inputs: { x: bool(false) } } })
		const shadow = query(root, 'shadowing', [branch(0), branch(1), branch(2)])
		expect(shadow.status)
			.toBe('complete')
		expect(shadow.results.map(result => result.verdict))
			.toEqual(['not-shadowed', 'shadowed', 'not-shadowed'])
		expect(shadow.results[1])
			.toMatchObject({ witness: { inputs: { x: bool(true) }, output: bool(true) } })
	})
	it('tracks invocation identity and lazy binding union of demand guards', () => {
		const definition = decision({ record: { first: call('child', { x: bool(true) }), second: call('child', { x: bool(false) }), third: { binding: 'cached' } } }, {
			inputs: child.inputs,
			output: { type: 'record', fields: { first: { type: 'boolean' }, second: { type: 'boolean' }, third: { type: 'boolean' } } },
			defs: { child },
			bindings: { cached: call('child', { x: input('x') }), unused: call('child', { x: bool(true) }) },
			entry: 'check',
			nodes: {
				check: { kind: 'branch', cases: [{ condition: { op: 'all', args: [xTrue, eq({ binding: 'cached' }, bool(true))] }, then: 'result' }], fallback: 'result' },
				result: { kind: 'result', value: { record: { first: call('child', { x: bool(true) }), second: call('child', { x: bool(false) }), third: { binding: 'cached' } } } },
			},
		})
		const first = [['nodes', 'result', 'value', 'record', 'first']] as const
		const second = [['nodes', 'result', 'value', 'record', 'second']] as const
		const cached = [['bindings', 'cached']] as const
		const unused = [['bindings', 'unused']] as const
		const yes = ['defs', 'child', 'nodes', 'yes'] as const
		const no = ['defs', 'child', 'nodes', 'no'] as const
		const targets = [target(yes, first), target(no, first), target(yes, second), target(no, second), target(yes, cached), target(no, cached), target(yes, unused), target(['bindings', 'cached']), target(['bindings', 'unused'])]
		const report = query(definition, 'reachability', targets)
		expect(report.status)
			.toBe('complete')
		expect(report.results.map(result => result.verdict))
			.toEqual(['reachable', 'unreachable', 'unreachable', 'reachable', 'reachable', 'reachable', 'unreachable', 'reachable', 'unreachable'])
		expect(report.results[5])
			.toMatchObject({ witness: { inputs: { x: bool(false) } } })
		const assertion = ['defs', 'child', 'assertions', 'yes'] as const
		const checked = query(definition, 'assertion', [target(assertion, first), target(assertion, second), target(assertion, unused)])
		expect(checked.status)
			.toBe('complete')
		expect(checked.results.map(result => result.verdict))
			.toEqual(['satisfied', 'violated', 'satisfied'])
		expect(checked.results[2])
			.toMatchObject({ vacuous: true })
	})
	it('keeps nested short-circuit tests and calls untested', () => {
		const definition = decision(bool(true), {
			defs: { child },
			entry: 'check',
			nodes: {
				check: { kind: 'branch', cases: [{ condition: { op: 'any', args: [{ op: 'all', args: [] }, eq(call('child', { x: bool(true) }), bool(true))] }, then: 'result' }], fallback: 'result' },
				result: { kind: 'result', value: bool(true) },
			},
		})
		const path = ['nodes', 'check', 'cases', 0, 'condition', 'args', 1] as const
		const report = query(definition, 'reachability', [tested(0), target(path), target(['defs', 'child'], [[...path, 'args', 0]])])
		expect(report.results.map(result => result.verdict))
			.toEqual(['reachable', 'unreachable', 'unreachable'])
	})
	it('checks quantifier truth, result projections, and vacuity independently', () => {
		const definition = decision({ record: { value: input('x') } }, {
			inputs: child.inputs,
			output: { type: 'record', fields: { value: { type: 'boolean' } } },
			assertions: {
				all: { kind: 'forall', assert: eq({ field: 'value', of: { result: true } }, input('x')) },
				fail: { kind: 'forall', assert: xTrue },
				exists: { kind: 'exists', assert: xTrue },
				impossible: { kind: 'exists', assert: { op: 'all', args: [xTrue, xFalse] } },
				vacuous: { kind: 'forall', when: { op: 'any', args: [] }, assert: xTrue },
				empty: { kind: 'exists', when: { op: 'any', args: [] }, assert: xTrue },
			},
		})
		const report = query(definition, 'assertion', Object.keys(definition.assertions!)
			.map(name => target(['assertions', name])))
		expect(report.status)
			.toBe('complete')
		expect(report.results.map(result => result.verdict))
			.toEqual(['satisfied', 'violated', 'satisfied', 'violated', 'satisfied', 'violated'])
		expect(report.results[1])
			.toMatchObject({ counterexample: { inputs: { x: bool(false) } }, vacuous: false })
		expect(report.results[2])
			.toMatchObject({ witness: { inputs: { x: bool(true) } }, vacuous: false })
		expect(report.results[3]).not.toHaveProperty('counterexample')
		expect(report.results[4])
			.toMatchObject({ vacuous: true })
		expect(report.results[5])
			.toMatchObject({ vacuous: true })
	})
	it('reports assertion contract faults without invalidating ordinary execution', () => {
		const failing = decision(bool(true), { inputs: child.inputs, constraints: [xTrue] })
		const definition = decision(bool(true), {
			inputs: child.inputs,
			defs: { failing },
			bindings: { lazy: call('failing', { x: input('x') }) },
			assertions: {
				bad: { kind: 'forall', assert: eq({ binding: 'lazy' }, bool(true)) },
				guard: { kind: 'forall', when: eq({ binding: 'lazy' }, bool(true)), assert: xTrue },
				safe: { kind: 'forall', when: xTrue, assert: eq({ binding: 'lazy' }, bool(true)) },
				skipped: { kind: 'forall', when: { op: 'any', args: [] }, assert: eq({ binding: 'lazy' }, bool(true)) },
			},
		})
		const validated = handle(definition)
		const report = analyzeDecision(validated, { kind: 'assertion', targets: Object.keys(definition.assertions!)
			.map(name => target(['assertions', name])) })
		expect(report.results.map(result => result.verdict))
			.toEqual(['invalid', 'invalid', 'satisfied', 'satisfied'])
		expect(report.results[0])
			.toMatchObject({ diagnostic: { code: 'INPUT_CONSTRAINT' }, witness: { inputs: { x: bool(false) }, output: bool(true) } })
		expect(evaluateDecision(validated, { x: bool(false) }).success)
			.toBe(true)
	})
	it('rejects selectors that are not canonical, preserves other results and fails closed on budget', () => {
		const validated = handle(root)
		const report = analyzeDecision(validated, { kind: 'reachability', targets: [branch(0), target(['nodes', 'check', 'cases', '0', 'condition']), target(['nodes', 'missing']), target(['defs', 'child'], [['missing']])] })
		expect(report.status)
			.toBe('invalid')
		expect(report.results.map(result => result.verdict))
			.toEqual(['reachable', 'query-error', 'query-error', 'query-error'])
		expect(analyzeDecision({} as ValidatedDecisionDefinition, { kind: 'reachability', targets: [] }).status)
			.toBe('invalid')
		expect(analyzeDecision(validated, { kind: 'bad', targets: [] } as never).status)
			.toBe('invalid')
		const limited = analyzeInternal(validated, { kind: 'reachability', targets: [branch(0)] }, 0)
		expect(limited)
			.toMatchObject({ status: 'incomplete', results: [{ verdict: 'unknown' }] })
		expect(analyzeInternal(validated, { kind: 'reachability', targets: [branch(0)] }, 1000, 0).status)
			.toBe('incomplete')
	})
	it('agrees with exhaustive trace reachability across generated case sequences', () => {
		fc.assert(fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), (cases) => {
			const definition = decision(bool(true), {
				inputs: child.inputs,
				entry: 'check',
				nodes: {
					check: { kind: 'branch', cases: cases.map(value => ({ condition: eq(input('x'), bool(value)), then: 'result' })), fallback: 'result' },
					result: { kind: 'result', value: bool(true) },
				},
			})
			const validated = handle(definition)
			const targets = cases.flatMap((_, index) => [branch(index), tested(index)])
			const traces = [true, false].flatMap(x => traceDecision(validated, { x: bool(x) }).events)
			const expected = targets.map(target => traces.some(event => JSON.stringify(event.path) === JSON.stringify(target.path)) ? 'reachable' : 'unreachable')
			expect(analyzeDecision(validated, { kind: 'reachability', targets }).results.map(result => result.verdict))
				.toEqual(expected)
		}), { numRuns: 100 })
	})
})

describe('analysis differential and counterfactual regressions', () => {
	it('agrees with exhaustive composed traces across generated lazy binding demands and result assertions', () => {
		fc.assert(fc.property(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), (guard, argument, when, expectedOutput) => {
			const definition = decision({ binding: 'cached' }, {
				inputs: child.inputs,
				defs: { child },
				bindings: { cached: call('child', { x: argument ? input('x') : bool(false) }) },
				entry: 'check',
				nodes: {
					check: { kind: 'branch', cases: [{ condition: { op: 'all', args: [eq(input('x'), bool(guard)), eq({ binding: 'cached' }, bool(true))] }, then: 'cached' }], fallback: 'constant' },
					cached: { kind: 'result', value: { binding: 'cached' } },
					constant: { kind: 'result', value: bool(expectedOutput) },
				},
				assertions: { property: { kind: 'forall', when: eq(input('x'), bool(when)), assert: eq({ result: true }, bool(expectedOutput)) } },
			})
			const validated = handle(definition)
			const targets = [target(['bindings', 'cached']), target(['defs', 'child'], [['bindings', 'cached']]), target(['defs', 'child', 'nodes', 'yes'], [['bindings', 'cached']]), target(['defs', 'child', 'nodes', 'no'], [['bindings', 'cached']])]
			const traces = [true, false].flatMap(x => traceDecision(validated, { x: bool(x) }).events)
			const expected = targets.map(target => traces.some(event => JSON.stringify({ path: event.kind === 'binding-evaluated' || event.kind === 'binding-reused' ? event.binding : event.path, invocationPath: event.invocationPath }) === JSON.stringify(target)) ? 'reachable' : 'unreachable')
			expect(analyzeDecision(validated, { kind: 'reachability', targets }).results.map(result => result.verdict))
				.toEqual(expected)
			const output = evaluateDecision(validated, { x: bool(when) })
			const verdict = output.success && output.output.type === 'boolean' && output.output.value === expectedOutput ? 'satisfied' : 'violated'
			expect(analyzeDecision(validated, { kind: 'assertion', targets: [target(['assertions', 'property'])] }).results[0])
				.toMatchObject({ verdict, vacuous: false })
		}), { numRuns: 100 })
	})
	it('does not mistake a counterfactual contract fault for shadowing', () => {
		const failing = decision(bool(true), { constraints: [{ op: 'any', args: [] }] })
		const definition = decision(bool(true), {
			defs: { failing },
			entry: 'check',
			nodes: {
				check: { kind: 'branch', cases: [{ condition: { op: 'all', args: [] }, then: 'result' }, { condition: eq(call('failing', {}), bool(true)), then: 'result' }], fallback: 'result' },
				result: { kind: 'result', value: bool(true) },
			},
		})
		expect(query(definition, 'shadowing', [branch(1)]))
			.toMatchObject({ status: 'complete', results: [{ verdict: 'not-shadowed' }] })
	})
	it('proves exact decimal assertions and preserves finite counterexamples', () => {
		const decimal = (value: string): DecisionLiteral => ({ type: 'number', value })
		const definition = decision(input('x'), {
			inputs: { x: { type: 'number' } },
			constraints: [{ op: 'gt', args: [input('x'), decimal('0')] }, { op: 'lt', args: [input('x'), decimal('0.000000000000000000000001')] }],
			output: { type: 'number' },
			assertions: {
				positive: { kind: 'forall', assert: { op: 'gt', args: [{ result: true }, decimal('0')] } },
				zero: { kind: 'exists', assert: eq({ result: true }, decimal('0')) },
				nonzero: { kind: 'exists', assert: { op: 'neq', args: [{ result: true }, decimal('0')] } },
			},
		})
		const report = query(definition, 'assertion', Object.keys(definition.assertions!)
			.map(name => target(['assertions', name])))
		expect(report.status)
			.toBe('complete')
		expect(report.results.map(result => result.verdict))
			.toEqual(['satisfied', 'violated', 'satisfied'])
	})
	it('preserves conclusively unreachable items when other items exhaust the budget', () => {
		const definition = { ...root, nodes: { ...root.nodes, unused: { kind: 'result', value: bool(true) } as const } }
		expect(analyzeInternal(handle(definition), { kind: 'reachability', targets: [branch(0), target(['nodes', 'unused'])] }, 0))
			.toMatchObject({
				status: 'incomplete',
				results: [{ verdict: 'unknown' }, { verdict: 'unreachable' }],
			})
	})
})

describe('analysis query boundary contracts', () => {
	it('rejects malformed top-level queries and noncanonical target shapes without throwing', () => {
		const validated = handle(root)
		for (const bad of [null, undefined, {}, { kind: 'reachability', targets: null }, { kind: 'reachability', targets: {} }]) {
			expect(analyzeDecision(validated, bad as never))
				.toMatchObject({ status: 'invalid', results: [], diagnostics: [{ code: 'QUERY_INVALID', path: [], severity: 'error' }] })
		}
		const targets = [
			null,
			{},
			{ path: [], invocationPath: null },
			{ path: [], invocationPath: [[]] },
			{ path: [], invocationPath: ['bad'] },
			{ path: 'nodes', invocationPath: [] },
			target(['nodes', 'check', 'cases', '0', 'then']),
			target(['nodes', 'check', 'cases', 0, 'condition', 'args', 0]),
			target(['nodes', 'check', 'cases', 0]),
			target(['nodes', 'check', 'kind']),
			target(['entry']),
			target(['nodes', 'check', 'cases', 0, 'then', 'extra']),
		]
		const report = analyzeDecision(validated, { kind: 'reachability', targets: targets as never })
		expect(report.status)
			.toBe('invalid')
		expect(report.results)
			.toHaveLength(targets.length)
		for (const [index, item] of report.results.entries()) {
			expect(item)
				.toMatchObject({ target: targets[index], kind: 'reachability', verdict: 'query-error', diagnostic: { code: 'QUERY_INVALID', severity: 'error', path: [] } })
			expect(item).not.toHaveProperty('vacuous')
		}
		expect(report.diagnostics)
			.toEqual(report.results.map(item => 'diagnostic' in item ? item.diagnostic : null))
	})
	it('distinguishes fallback, predicates, branch edges and assertion declarations', () => {
		const validated = handle({ ...root, assertions: { checked: { kind: 'forall', assert: xTrue } } })
		const fallback = target(['nodes', 'check', 'fallback'])
		const condition = tested(0)
		const assertion = target(['assertions', 'checked'])
		expect(analyzeDecision(validated, { kind: 'reachability', targets: [fallback, condition, assertion] }).results)
			.toMatchObject([
				{ target: fallback, kind: 'reachability', verdict: 'reachable', witness: { inputs: { x: bool(false) }, output: bool(false) } },
				{ verdict: 'reachable' },
				{ verdict: 'query-error' },
			])
		expect(analyzeDecision(validated, { kind: 'shadowing', targets: [fallback, condition, assertion] }).results.map(item => item.verdict))
			.toEqual(['query-error', 'query-error', 'query-error'])
		const report = analyzeDecision(validated, { kind: 'assertion', targets: [assertion, branch(0), target(['assertions', 'checked', 'assert'])] })
		expect(report.status)
			.toBe('invalid')
		expect(report.results)
			.toMatchObject([
				{ target: assertion, kind: 'assertion', verdict: 'violated', vacuous: false, counterexample: { inputs: { x: bool(false) } } },
				{ target: branch(0), kind: 'assertion', verdict: 'query-error', vacuous: 'unknown' },
				{ verdict: 'query-error', vacuous: 'unknown' },
			])
		expect(report.diagnostics)
			.toHaveLength(2)
	})
	it('preserves unknown assertion evidence and distinguishes invalid query priority', () => {
		const validated = handle({ ...root, assertions: { checked: { kind: 'forall', assert: xTrue } } })
		const assertion = target(['assertions', 'checked'])
		const report = analyzeInternal(validated, { kind: 'assertion', targets: [assertion, branch(0)] }, 0, 0)
		expect(report)
			.toMatchObject({
				status: 'invalid',
				results: [
					{ target: assertion, kind: 'assertion', verdict: 'unknown', vacuous: 'unknown', diagnostic: { code: 'ANALYSIS_INCOMPLETE', path: assertion.path } },
					{ target: branch(0), kind: 'assertion', verdict: 'query-error', vacuous: 'unknown', diagnostic: { code: 'QUERY_INVALID' } },
				],
				diagnostics: [{ code: 'ANALYSIS_INCOMPLETE' }, { code: 'QUERY_INVALID' }],
			})
	})
})

describe('analysis evidence replay safety', () => {
	it('rejects a claimed reachable branch when the returned witness selects a different branch', () => {
		const validated = handle(root)
		const solve = vi.spyOn(solver, 'solve')
			.mockReturnValue({ status: 'sat', witness: [bool(false)] })
		try {
			const report = analyzeDecision(validated, { kind: 'reachability', targets: [branch(0)] })
			expect(report)
				.toMatchObject({ status: 'incomplete', results: [{ verdict: 'unknown', diagnostic: { code: 'ANALYSIS_INCOMPLETE', path: branch(0).path, message: 'Reachability witness could not be replayed' } }] })
			expect(report.results[0]).not.toHaveProperty('witness')
		}
		finally {
			solve.mockRestore()
		}
	})
	it('rejects counterfactual witnesses that do not satisfy the shadowed condition', () => {
		const validated = handle(root)
		const solve = vi.spyOn(solver, 'solve')
		try {
			// x=true 時 branch 1 被 branch 0 遮蔽。x=false 不是有效的反事實 witness。
			solve.mockReturnValueOnce({ status: 'unsat' })
				.mockReturnValue({ status: 'sat', witness: [bool(false)] })
			const report = analyzeDecision(validated, { kind: 'shadowing', targets: [branch(1)] })
			expect(report)
				.toMatchObject({ status: 'incomplete', results: [{ verdict: 'unknown', diagnostic: { code: 'ANALYSIS_INCOMPLETE', message: 'Shadowing witness could not be replayed' } }] })
		}
		finally {
			solve.mockRestore()
		}
	})
	it('does not report assertion counterexamples without independent reproduction', () => {
		const validated = handle(decision(input('x'), { inputs: child.inputs, assertions: { a: { kind: 'forall', assert: eq(input('x'), bool(true)) } } }))
		const solve = vi.spyOn(solver, 'solve')
			.mockReturnValue({ status: 'sat', witness: [bool(true)] })
		try {
			const report = analyzeDecision(validated, { kind: 'assertion', targets: [target(['assertions', 'a'])] })
			expect(report)
				.toMatchObject({ status: 'incomplete', results: [{ verdict: 'unknown', vacuous: false, diagnostic: { code: 'ANALYSIS_INCOMPLETE', message: 'Assertion witness could not be replayed' } }] })
			expect(report.results[0]).not.toHaveProperty('counterexample')
		}
		finally {
			solve.mockRestore()
		}
	})
})

describe('sparse JavaScript query paths', () => {
	it('rejects holes in invocation paths without throwing or losing neighboring results', () => {
		const validated = handle(root)
		const sparse = Array.from({ length: 1 }, () => [] as string[])
		delete sparse[0]
		const report = analyzeDecision(validated, { kind: 'reachability', targets: [branch(0), target([], sparse), branch(1)] })
		expect(report.status)
			.toBe('invalid')
		expect(report.results.map(item => item.verdict))
			.toEqual(['reachable', 'query-error', 'unreachable'])
	})
	it('rejects holes in a source path', () => {
		const path = ['nodes', 'check']
		delete path[0]
		expect(analyzeDecision(handle(root), { kind: 'reachability', targets: [target(path)] }))
			.toMatchObject({ status: 'invalid', results: [{ verdict: 'query-error' }] })
	})
})

describe('selector occurrence and evidence boundaries', () => {
	it('rejects incorrect nested scope prefixes and non-call invocation paths', () => {
		const inner = decision(call('leaf', { x: input('x') }), { inputs: child.inputs, defs: { leaf: child } })
		const validated = handle(decision(call('inner', { x: input('x') }), { inputs: child.inputs, defs: { inner } }))
		const outer = ['nodes', 'result', 'value']
		const nested = ['defs', 'inner', 'nodes', 'result', 'value']
		const leaf = ['defs', 'inner', 'defs', 'leaf']
		const valid = target([...leaf, 'nodes', 'yes'], [outer, nested])
		const invalid = [
			target(['nodes', 'result'], [outer]),
			target(leaf, [outer, ['nodes', 'result', 'value']]),
			target(leaf, [outer, ['defs', 'inner', 'entry']]),
			target(leaf, [outer, ['defs', 'inner', 'nodes', 'result', 'value', 'op', 'nested']]),
			target(leaf, [outer, ['defs', 'inner', 'nodes', 'result', 'value', 'args', 'missing']]),
			target(leaf, [outer, ['defs', 'inner', 'nodes', 'result', 'value', 'args', 'x']]),
			target(leaf, [outer, ['defs', 'inner', 'nodes', 'result', 'value', 'args', 0]]),
			target(leaf, [['defs', 'inner', 'nodes', 'result', 'value']]),
		]
		const report = analyzeDecision(validated, { kind: 'reachability', targets: [valid, ...invalid] })
		expect(report.results.map(item => item.verdict))
			.toEqual(['reachable', ...invalid.map(() => 'query-error')])
		expect(report.results[0])
			.toMatchObject({ witness: { inputs: { x: bool(true) }, terminal: { path: ['nodes', 'result'], invocationPath: [] } } })
	})
	it('accepts every predicate operator as an execution target, not its enclosing array or operands', () => {
		const n = (value: string): DecisionLiteral => ({ type: 'integer', value })
		const numeric = input('n')
		const predicates: DecisionPredicate[] = [
			{ op: 'eq', args: [numeric, n('0')] },
			{ op: 'neq', args: [numeric, n('1')] },
			{ op: 'gt', args: [numeric, n('-1')] },
			{ op: 'gte', args: [numeric, n('0')] },
			{ op: 'lt', args: [numeric, n('1')] },
			{ op: 'lte', args: [numeric, n('0')] },
			{ op: 'in', args: [numeric, [n('0')]] },
			{ op: 'all', args: [] },
			{ op: 'any', args: [{ op: 'all', args: [] }] },
			{ op: 'not', args: [{ op: 'any', args: [] }] },
		]
		const validated = handle(decision(bool(true), { inputs: { n: { type: 'integer' } }, constraints: predicates }))
		const targets = predicates.map((_, index) => target(['constraints', index]))
		expect(analyzeDecision(validated, { kind: 'reachability', targets }).results.map(item => item.verdict))
			.toEqual(predicates.map(() => 'reachable'))
		const invalid = [target(['constraints']), target(['constraints', 0, 'args']), target(['constraints', 0, 'args', 0]), target(['constraints', 0, 'op'])]
		expect(analyzeDecision(validated, { kind: 'reachability', targets: invalid }).results.map(item => item.verdict))
			.toEqual(invalid.map(() => 'query-error'))
	})
	it('preserves unknown counterfactual feasibility rather than reporting not-shadowed', () => {
		const validated = handle(root)
		const solve = vi.spyOn(solver, 'solve')
		try {
			solve.mockReturnValueOnce({ status: 'unsat' })
				.mockReturnValue({ status: 'unknown', reason: 'budget' })
			const report = analyzeInternal(validated, { kind: 'shadowing', targets: [branch(1)] })
			expect(report)
				.toMatchObject({ status: 'incomplete', results: [{ verdict: 'unknown', diagnostic: { code: 'ANALYSIS_INCOMPLETE', path: branch(1).path } }] })
		}
		finally {
			solve.mockRestore()
		}
	})
	it('distinguishes unproved assertion feasibility from unproved truth and rejects a false fault witness', () => {
		const failing = decision(bool(true), { inputs: child.inputs, constraints: [xTrue] })
		const validated = handle(decision(input('x'), {
			inputs: child.inputs,
			defs: { failing },
			assertions: {
				fault: { kind: 'forall', assert: eq(call('failing', { x: input('x') }), bool(true)) },
				plain: { kind: 'forall', assert: xTrue },
			},
		}))
		const fault = target(['assertions', 'fault'])
		const plain = target(['assertions', 'plain'])
		const solve = vi.spyOn(solver, 'solve')
		try {
			const sat = { status: 'sat', witness: [bool(true)] } as const
			const unknown = { status: 'unknown', reason: 'budget' } as const
			solve.mockReturnValueOnce(sat)
				.mockReturnValue(unknown)
			expect(analyzeInternal(validated, { kind: 'assertion', targets: [fault] }))
				.toMatchObject({ status: 'incomplete', results: [{ verdict: 'unknown', vacuous: false }] })
			solve.mockReset()
			solve.mockReturnValueOnce(sat)
				.mockReturnValue(unknown)
			expect(analyzeInternal(validated, { kind: 'assertion', targets: [plain] }))
				.toMatchObject({ status: 'incomplete', results: [{ verdict: 'unknown', vacuous: false }] })
			solve.mockReset()
			solve.mockReturnValue(sat)
			expect(analyzeInternal(validated, { kind: 'assertion', targets: [fault] }))
				.toMatchObject({ status: 'incomplete', results: [{ verdict: 'unknown', vacuous: false, diagnostic: { message: 'Assertion fault witness could not be replayed' } }] })
		}
		finally {
			solve.mockRestore()
		}
	})
})

describe('analysis public failure containment', () => {
	it('returns exact diagnostics for invalid handles and malformed queries', () => {
		const validated = handle(root)
		expect(analyzeDecision({ ...validated } as ValidatedDecisionDefinition, { kind: 'reachability', targets: [branch(0)] }))
			.toEqual({ status: 'invalid', results: [], diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', message: 'Analysis requires a validated definition', severity: 'error', path: [] }] })
		expect(analyzeDecision(validated, { kind: 'invalid', targets: [] } as never))
			.toEqual({ status: 'invalid', results: [], diagnostics: [{ code: 'QUERY_INVALID', message: 'Invalid analysis query', severity: 'error', path: [] }] })
		expect(analyzeDecision(validated, { kind: 'shadowing', targets: [target(['nodes', 'check', 'cases', 0, 'condition'])] }).diagnostics)
			.toEqual([{ code: 'QUERY_INVALID', message: 'Invalid analysis target', severity: 'error', path: [] }])
	})
	it('never masks a replay mismatch with finite fallback, even alongside a valid result', () => {
		const validated = handle(root)
		const solve = vi.spyOn(solver, 'solve')
		try {
			solve.mockReturnValue({ status: 'sat', witness: [bool(false)] })
			const report = analyzeDecision(validated, { kind: 'reachability', targets: [branch(0), target(['nodes', 'no'])] })
			expect(report)
				.toMatchObject({ status: 'incomplete', results: [
					{ verdict: 'unknown', diagnostic: { code: 'ANALYSIS_INCOMPLETE', message: 'Reachability witness could not be replayed' } },
					{ verdict: 'reachable', witness: { inputs: { x: bool(false) } } },
				] })
			expect(report.diagnostics)
				.toHaveLength(1)
		}
		finally {
			solve.mockRestore()
		}
	})
	it('does not treat applicability as proved when independent replay fails or reports an undefined guard', () => {
		const failing = decision(bool(true), { inputs: child.inputs, constraints: [xTrue] })
		const validated = handle(decision(input('x'), {
			inputs: child.inputs,
			defs: { failing },
			assertions: { a: { kind: 'forall', when: eq(call('failing', { x: input('x') }), bool(true)), assert: xTrue } },
		}))
		const t = target(['assertions', 'a'])
		const result = { success: true as const, output: bool(true), terminal: target(['nodes', 'result']) }
		const diagnostic = { code: 'FAULT' as DecisionDiagnosticCode, severity: 'error' as const, message: 'fixture', path: [] }
		const replay = vi.spyOn(evaluation, 'replayAssertion')
		const solve = vi.spyOn(solver, 'solve')
		try {
			const sat = { status: 'sat', witness: [bool(true)] } as const
			const unknown = { status: 'unknown', reason: 'budget' } as const
			for (const assertion of [undefined, { status: 'not-applicable' } as const, { status: 'invalid', diagnostic, applicable: false } as const]) {
				solve.mockReset()
				solve.mockReturnValueOnce(sat)
					.mockReturnValue(unknown)
				replay.mockReturnValue({ result, ...(assertion ? { assertion } : {}) })
				expect(analyzeInternal(validated, { kind: 'assertion', targets: [t] }))
					.toMatchObject({ status: 'incomplete', results: [{ verdict: 'unknown', vacuous: 'unknown', diagnostic: { message: 'Analysis exceeded its resource limit' } }] })
			}
			solve.mockReset()
			solve.mockReturnValueOnce(sat)
				.mockReturnValue(unknown)
			replay.mockReturnValue({ result, assertion: { status: 'invalid', diagnostic, applicable: true } })
			expect(analyzeInternal(validated, { kind: 'assertion', targets: [t] }))
				.toMatchObject({ status: 'incomplete', results: [{ verdict: 'unknown', vacuous: false }] })
			solve.mockReset()
			solve.mockReturnValueOnce(sat)
				.mockReturnValue(unknown)
			replay.mockReturnValue({ result: { success: false, diagnostics: [diagnostic] }, assertion: { status: 'satisfied' } })
			expect(analyzeInternal(validated, { kind: 'assertion', targets: [t] }))
				.toMatchObject({ status: 'incomplete', results: [{ verdict: 'unknown', vacuous: 'unknown' }] })
		}
		finally {
			replay.mockRestore()
			solve.mockRestore()
		}
	})
})

it('rejects existing but ineligible authored paths for each query kind', () => {
	const source = handle({
		...root,
		bindings: { a: input('x') },
		assertions: { rule: { kind: 'forall', assert: eq({ result: true }, bool(true)) } },
	})
	const cases: { kind: DecisionAnalysisQuery['kind'], good: DecisionAnalysisTarget, invalid: DecisionAnalysisTarget[] }[] = [
		{
			kind: 'shadowing',
			good: branch(1),
			invalid: [tested(1), target(['nodes', 'check', 'fallback']), target(['nodes', 'check', 'cases', 0]), target(['nodes', 'check', 'cases', '0', 'then']), target(['bindings', 'a']), target([])],
		},
		{
			kind: 'assertion',
			good: target(['assertions', 'rule']),
			invalid: [target(['assertions']), target(['assertions', 'rule', 'assert']), target(['assertions', 'rule', 'kind']), target(['nodes', 'yes']), target(['bindings', 'a']), target([])],
		},
		{
			kind: 'reachability',
			good: tested(0),
			invalid: [target(['nodes', 'check', 'cases', 0]), target(['nodes', 'check', 'cases', 0, 'condition', 'args', 0]), target(['assertions', 'rule']), target(['assertions', 'rule', 'assert']), target(['inputs', 'x']), target(['output']), target(['bindings', 'a', 'input'])],
		},
	]
	for (const { kind, good, invalid } of cases) {
		const report = analyzeDecision(source, { kind, targets: [...invalid, good] })
		expect(report.status)
			.toBe('invalid')
		expect(report.results.slice(0, -1))
			.toEqual(invalid.map(target => ({
				target,
				kind,
				verdict: 'query-error',
				diagnostic: { code: 'QUERY_INVALID', severity: 'error', message: 'Invalid analysis target', path: [] },
				...(kind === 'assertion' ? { vacuous: 'unknown' } : {}),
			})))
		expect(report.results.at(-1)?.verdict)
			.toBe(kind === 'shadowing' ? 'shadowed' : kind === 'assertion' ? 'violated' : 'reachable')
	}
})

describe('analysis target occurrences', () => {
	const identity = decision(input('x'), { inputs: { x: { type: 'boolean' } } })
	const composed = handle(decision(bool(true), {
		inputs: { x: { type: 'boolean' } },
		defs: { identity },
		bindings: { cached: call('identity', { x: input('x') }) },
		entry: 'check',
		nodes: {
			check: { kind: 'branch', cases: [{ condition: xTrue, then: 'viaBinding' }], fallback: 'direct' },
			viaBinding: { kind: 'result', value: { binding: 'cached' } },
			direct: { kind: 'result', value: call('identity', { x: input('x') }) },
			0: { kind: 'result', value: bool(true) },
		},
	}))
	const reached = (inputs: Record<string, DecisionLiteral>, output: DecisionLiteral, terminal: DecisionAnalysisTarget) => ({ verdict: 'reachable', witness: { inputs, output, terminal } })
	it('follows call occurrences through result nodes and bindings and replays first binding evaluations', () => {
		const viaNode = target(['defs', 'identity', 'nodes', 'result'], [['nodes', 'direct', 'value']])
		const viaBinding = target(['defs', 'identity', 'nodes', 'result'], [['bindings', 'cached']])
		const report = analyzeDecision(composed, { kind: 'reachability', targets: [viaNode, viaBinding, target(['bindings', 'cached'])] })
		expect(report.status)
			.toBe('complete')
		expect(report.results)
			.toMatchObject([
				reached({ x: bool(false) }, bool(false), target(['nodes', 'direct'])),
				reached({ x: bool(true) }, bool(true), target(['nodes', 'viaBinding'])),
				reached({ x: bool(true) }, bool(true), target(['nodes', 'viaBinding'])),
			])
	})
	it('rejects mistyped path parts, malformed invocation entries, non-call occurrences and nested result values', () => {
		const invalid = [
			// 節點名稱是字串 '0'，數字 0 不是同一個 key。
			target(['nodes', 0]),
			target(['defs', 'identity', 'nodes', 'result'], [42 as never]),
			target(['defs', 'identity', 'nodes', 'result'], [['nodes', '0', 'value']]),
			// 第一項就不是 call；不能帶著不存在的範圍繼續解析第二項。
			target(['defs', 'identity', 'nodes', 'result'], [['nodes', '0', 'value'], ['nodes', 'direct', 'value']]),
			target(['nodes', '0', 'value']),
		]
		const report = analyzeDecision(composed, { kind: 'reachability', targets: [...invalid, target(['nodes', '0'])] })
		expect(report.results)
			.toEqual([
				...invalid.map(item => ({ target: item, kind: 'reachability', verdict: 'query-error', diagnostic: { code: 'QUERY_INVALID', severity: 'error', message: 'Invalid analysis target', path: [] } })),
				{ target: target(['nodes', '0']), kind: 'reachability', verdict: 'unreachable' },
			])
	})
	it('follows call occurrences in root constraints', () => {
		const constrained = handle(decision(input('x'), {
			inputs: { x: { type: 'boolean' } },
			defs: { identity },
			constraints: [eq(call('identity', { x: input('x') }), input('x'))],
		}))
		const callee = target(['defs', 'identity', 'nodes', 'result'], [['constraints', 0, 'args', 0]])
		expect(analyzeDecision(constrained, { kind: 'reachability', targets: [callee] }))
			.toMatchObject({ status: 'complete', results: [{ target: callee, verdict: 'reachable' }] })
	})
})

describe('analysis fallback and summary status', () => {
	it('falls back to finite analysis when the shadowing feasibility query is inconclusive', () => {
		const validated = handle(root)
		const solve = vi.spyOn(solver, 'solve')
		try {
			// 第一次是「目標實際被走到」的查詢，第二次是「條件本身可行」的查詢。
			solve.mockReturnValueOnce({ status: 'unsat' })
				.mockReturnValueOnce({ status: 'unknown', reason: 'budget' })
			expect(analyzeDecision(validated, { kind: 'shadowing', targets: [branch(1)] }))
				.toMatchObject({ status: 'complete', results: [{ verdict: 'shadowed', witness: { inputs: { x: bool(true) } } }] })
		}
		finally {
			solve.mockRestore()
		}
	})
	it('reports a proved assertion with unknown vacuity as incomplete', () => {
		const validated = handle(decision(input('x'), {
			inputs: { x: { type: 'boolean' } },
			assertions: { a: { kind: 'forall', when: xTrue, assert: eq({ result: true }, bool(true)) } },
		}))
		const solve = vi.spyOn(solver, 'solve')
		try {
			// applicable 的查詢沒有結論，invalid 和 violated 都證明不可能。
			solve.mockReturnValueOnce({ status: 'unknown', reason: 'budget' })
				.mockReturnValue({ status: 'unsat' })
			expect(analyzeDecision(validated, { kind: 'assertion', targets: [target(['assertions', 'a'])] }))
				.toEqual({ status: 'incomplete', results: [{ target: target(['assertions', 'a']), kind: 'assertion', verdict: 'satisfied', vacuous: 'unknown' }], diagnostics: [] })
		}
		finally {
			solve.mockRestore()
		}
	})
})

describe('assertion faults without applicability', () => {
	// guarded 只接受 x = true，而且永遠回傳 false，所以 when 永遠不成立，但 x = false 時 when 的求值失敗。
	const guarded = decision(bool(false), { inputs: { x: { type: 'boolean' } }, constraints: [xTrue] })
	const definition = handle(decision(bool(true), {
		inputs: { x: { type: 'boolean' } },
		defs: { guarded },
		assertions: { a: { kind: 'forall', when: eq(call('guarded', { x: input('x') }), bool(true)), assert: { op: 'all', args: [] } } },
	}))
	const assertion = target(['assertions', 'a'])
	const expected = {
		target: assertion,
		kind: 'assertion',
		verdict: 'invalid',
		vacuous: 'unknown',
		witness: { inputs: { x: bool(false) }, output: bool(true), terminal: target(['nodes', 'result']) },
		diagnostic: { code: 'INPUT_CONSTRAINT', path: ['defs', 'guarded', 'constraints', 0] },
	}
	it('keeps vacuity unknown when the only feasible evaluation faults, and still reports a complete analysis', () => {
		const report = analyzeDecision(definition, { kind: 'assertion', targets: [assertion] })
		expect(report.status)
			.toBe('complete')
		expect(report.results)
			.toMatchObject([expected])
	})
	it('agrees with the exhaustive finite analysis', () => {
		expect(analyzeFiniteTarget(getStructure(definition)!, 'assertion', assertion))
			.toMatchObject(expected)
	})
})

describe('shadowing counterfactuals', () => {
	const integer = (value: string): DecisionLiteral => ({ type: 'integer', value })
	it('evaluates the counterfactual only at the targeted branch node', () => {
		// 第二個 branch 節點只有一個 case；如果在它身上也套用目標的 case 編號，就會讀到不存在的 case。
		const definition = handle(decision(bool(true), {
			inputs: { x: { type: 'integer' } },
			entry: 'first',
			nodes: {
				first: { kind: 'branch', cases: [
					{ condition: { op: 'gte', args: [input('x'), integer('0')] }, then: 'second' },
					{ condition: { op: 'gte', args: [input('x'), integer('1')] }, then: 'second' },
				], fallback: 'second' },
				second: { kind: 'branch', cases: [{ condition: eq(input('x'), integer('5')), then: 'result' }], fallback: 'result' },
				result: { kind: 'result', value: bool(true) },
			},
		}))
		const shadowed = target(['nodes', 'first', 'cases', 1, 'then'])
		const report = analyzeDecision(definition, { kind: 'shadowing', targets: [shadowed] })
		expect(report)
			.toMatchObject({ status: 'complete', results: [{ verdict: 'shadowed', witness: { output: bool(true) } }] })
	})
	it('contains a counterfactual fault without failing the actual evaluation', () => {
		const guarded = decision(bool(true), { inputs: { x: { type: 'boolean' } }, constraints: [xTrue] })
		const definition = handle(decision(bool(true), {
			inputs: { x: { type: 'boolean' } },
			defs: { guarded },
			entry: 'check',
			nodes: {
				check: { kind: 'branch', cases: [
					{ condition: xFalse, then: 'result' },
					{ condition: eq(call('guarded', { x: input('x') }), bool(true)), then: 'result' },
				], fallback: 'result' },
				result: { kind: 'result', value: bool(true) },
			},
		}))
		const replay = evaluation.replayCounterfactual(getStructure(definition)!, { x: bool(false) }, target(['nodes', 'check', 'cases', 1, 'then']))
		expect(replay.result)
			.toEqual({ success: true, output: bool(true), terminal: target(['nodes', 'result']) })
		expect(evaluation.replayCounterfactual(getStructure(definition)!, { x: bool(true) }, target(['nodes', 'check', 'cases', 1, 'then'])))
			.toEqual({ result: { success: true, output: bool(true), terminal: target(['nodes', 'result']) }, matches: true })
	})
})
