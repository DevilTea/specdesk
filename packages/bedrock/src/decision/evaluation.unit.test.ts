import type { DecisionEvaluationResult } from './evaluation-types'
import type { DecisionDefinition, DecisionExpression, DecisionLiteral, DecisionPredicate } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { orderDiscount } from '../../fixtures/decision/order-discount'
import { evaluateInternal, replayAssertion, replayCounterfactual, traceInternal } from './evaluation'
import { EvaluationBudget, EvaluationLimit } from './finite-inputs'
import { resolveStructure } from './structure'

const bool = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const integer = (value: string): DecisionLiteral => ({ type: 'integer', value })
const decimal = (value: string): DecisionLiteral => ({ type: 'number', value })
const enumeration = (value: string): DecisionLiteral => ({ type: 'enum', value })
const call = (decision: string, args: Record<string, DecisionExpression> = {}): DecisionExpression => ({ op: 'call', decision, args })
const eq = (a: DecisionExpression, b: DecisionExpression): DecisionPredicate => ({ op: 'eq', args: [a, b] })
function decision(value: DecisionExpression = bool(true), extras: Partial<DecisionDefinition> = {}): DecisionDefinition {
	return {
		inputs: {},
		output: { type: 'boolean' },
		entry: 'return',
		nodes: { return: { kind: 'result', value } },
		...extras,
	}
}
function resolved(definition: DecisionDefinition) {
	const result = resolveStructure(definition)
	if ('diagnostic' in result)
		throw new Error(JSON.stringify(result.diagnostic))
	expect(result.structure.diagnostics)
		.toEqual([])
	return result.structure
}
function output(result: DecisionEvaluationResult) {
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.output
}

describe('internal evaluation and trace', () => {
	it('evaluates composed order fixture with exact decimal results and shared lazy bindings', () => {
		const structure = resolved(orderDiscount)
		const inputs = { total: decimal('1000.000'), member: bool(true) }
		const trace = traceInternal(structure, inputs)
		expect(trace.result)
			.toEqual(evaluateInternal(structure, inputs))
		expect(trace.result)
			.toEqual({
				success: true,
				output: { type: 'record', fields: { rate: decimal('0.1'), eligible: bool(true) } },
				terminal: { path: ['nodes', 'preferred'], invocationPath: [] },
			})
		expect(trace.status)
			.toBe('complete')
		const bindings = trace.events.filter(event => event.kind.startsWith('binding-'))
		expect(bindings.map(event => event.kind))
			.toEqual(['binding-evaluated', 'binding-reused'])
		expect(trace.events.filter(event => event.kind === 'invocation-start')
			.map(event => event.invocationPath))
			.toEqual([[], [['bindings', 'eligible']]])
		expect(trace.events.filter(event => event.kind === 'invocation-end')
			.map(event => event.invocationPath))
			.toEqual([[['bindings', 'eligible']], []])
		expect(trace.events.some(event => event.path[0] === 'assertions'))
			.toBe(false)
		expect(output(evaluateInternal(structure, { total: decimal('999.99999999999999'), member: bool(true) })))
			.toEqual({ type: 'record', fields: { rate: integer('0'), eligible: bool(true) } })
	})
	it('returns legitimate business denial successfully', () => {
		const trace = traceInternal(resolved(decision(bool(false))), {})
		expect(trace.result)
			.toEqual({ success: true, output: bool(false), terminal: { path: ['nodes', 'return'], invocationPath: [] } })
		expect(trace.events.map(event => event.kind))
			.toEqual(['invocation-start', 'input-checked', 'node-entered', 'result-produced', 'invocation-end'])
	})
	it('selects the first matching case, skips later predicates and lazy bindings', () => {
		const root = decision(bool(true), {
			defs: { bad: decision(bool(true), { inputs: { x: { type: 'integer' } } }) },
			bindings: { bad: call('bad', { x: decimal('1.5') }) },
			entry: 'start',
			nodes: {
				start: { kind: 'branch', cases: [
					{ condition: eq(bool(true), bool(false)), then: 'no' },
					{ condition: eq(bool(true), bool(true)), then: 'yes' },
					{ condition: eq({ binding: 'bad' }, bool(true)), then: 'no' },
				], fallback: 'no' },
				yes: { kind: 'result', value: bool(true) },
				no: { kind: 'result', value: bool(false) },
			},
		})
		const trace = traceInternal(resolved(root), {})
		expect(output(trace.result))
			.toEqual(bool(true))
		expect(trace.events.filter(event => event.kind === 'predicate-evaluated')
			.map(event => event.path))
			.toEqual([
				['nodes', 'start', 'cases', 0, 'condition'],
				['nodes', 'start', 'cases', 1, 'condition'],
			])
		expect(trace.events.filter(event => event.kind === 'branch-selected'))
			.toEqual([
				{ kind: 'branch-selected', invocationPath: [], path: ['nodes', 'start', 'cases', 1, 'then'], target: ['nodes', 'yes'] },
			])
		expect(trace.events.some(event => event.kind.startsWith('binding-')))
			.toBe(false)
	})
	it('short circuits all/any/not/in without fabricating skipped predicate events', () => {
		const bad = eq({ binding: 'bad' }, bool(true))
		const conditions: DecisionPredicate[] = [
			{ op: 'any', args: [eq(bool(true), bool(true)), bad] },
			{ op: 'not', args: [{ op: 'all', args: [eq(bool(true), bool(false)), bad] }] },
			{ op: 'in', args: [bool(true), [bool(true), { binding: 'bad' }]] },
		]
		const root = decision(bool(true), {
			constraints: conditions,
			defs: { invalid: decision(bool(true), { constraints: [eq(bool(true), bool(false))] }) },
			bindings: { bad: call('invalid') },
		})
		const trace = traceInternal(resolved(root), {})
		expect(output(trace.result))
			.toEqual(bool(true))
		expect(trace.events.filter(event => event.kind === 'predicate-evaluated')
			.map(event => [event.operator, event.value]))
			.toEqual([
				['eq', true],
				['any', true],
				['eq', false],
				['all', false],
				['not', true],
				['in', true],
			])
		expect(trace.events.filter(event => event.kind === 'invocation-start'))
			.toHaveLength(1)
	})
	it('preserves definition-site resolution, projection and invocation-local caches', () => {
		const shared = decision({ binding: 'v' }, { inputs: { x: { type: 'boolean' } }, bindings: { v: { input: 'x' } } })
		const root = decision({ record: { first: { field: 'ans', of: call('wrapper', { x: bool(true) }) }, second: { field: 'ans', of: call('wrapper', { x: bool(false) }) } } }, {
			output: { type: 'record', fields: { first: { type: 'boolean' }, second: { type: 'boolean' } } },
			defs: {
				shared,
				wrapper: decision({ record: { ans: call('shared', { x: { input: 'x' } }) } }, {
					inputs: { x: { type: 'boolean' } },
					output: { type: 'record', fields: { ans: { type: 'boolean' } } },
				}),
			},
		})
		const trace = traceInternal(resolved(root), {})
		expect(output(trace.result))
			.toEqual({ type: 'record', fields: { first: bool(true), second: bool(false) } })
		const bindings = trace.events.filter(event => event.kind === 'binding-evaluated')
		expect(bindings.map(event => event.invocationPath))
			.toEqual([
				[['nodes', 'return', 'value', 'record', 'first', 'of'], ['defs', 'wrapper', 'nodes', 'return', 'value', 'record', 'ans']],
				[['nodes', 'return', 'value', 'record', 'second', 'of'], ['defs', 'wrapper', 'nodes', 'return', 'value', 'record', 'ans']],
			])
	})
	it('shares constraint-evaluated bindings with the body', () => {
		const root = decision({ binding: 'v' }, { bindings: { v: bool(true) }, constraints: [eq({ binding: 'v' }, bool(true))] })
		const trace = traceInternal(resolved(root), {})
		expect(trace.events.filter(event => event.kind.startsWith('binding-'))
			.map(event => event.kind))
			.toEqual(['binding-evaluated', 'binding-reused'])
	})
	it('rejects malformed, missing, extra and out-of-domain input without coercion', () => {
		const structure = resolved(decision(bool(true), { inputs: { x: { type: 'integer' }, tag: { type: 'enum', values: ['a'] }, flag: { type: 'boolean' } } }))
		const good = { x: integer('1'), tag: enumeration('a'), flag: bool(true) }
		for (const input of [null, [], {}, { ...good, extra: bool(true) }, { ...good, x: 1 }, { ...good, x: decimal('1.5') }, { ...good, x: integer('1.0') }, { ...good, x: integer('1\n') }, { ...good, x: { type: 'integer', value: '1', extra: true } }, { ...good, tag: enumeration('b') }, { ...good, flag: { type: 'boolean', value: 'true' } }]) {
			const trace = traceInternal(structure, input)
			expect(trace.result)
				.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_DOMAIN' }] })
			expect(trace.events.map(event => event.kind))
				.toEqual(['invocation-start', 'input-checked', 'invocation-end'])
		}
		expect(evaluateInternal(structure, good).success)
			.toBe(true)
		expect(evaluateInternal(structure, { ...good, x: decimal('1.00') }).success)
			.toBe(true)
	})
	it('rejects non-JSON input safely and distinguishes resource limits', () => {
		const structure = resolved(decision())
		let invoked = false
		const raw = {
			get x() {
				invoked = true
				return 1
			},
		}
		expect(evaluateInternal(structure, raw))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INVALID' }] })
		expect(invoked)
			.toBe(false)
		let nested: unknown = {}
		for (let i = 0; i < 300; i++)
			nested = { child: nested }
		expect(evaluateInternal(structure, nested))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INSPECTION_LIMIT' }] })
	})
	it('reports failed root constraints and demanded call contracts with precise occurrence', () => {
		const callee = decision(bool(true), { inputs: { x: { type: 'integer' } }, constraints: [eq({ input: 'x' }, integer('0'))] })
		const root = decision(call('check', { x: { input: 'x' } }), { inputs: { x: { type: 'number' } }, defs: { check: callee } })
		const structure = resolved(root)
		expect(evaluateInternal(structure, { x: integer('0') }).success)
			.toBe(true)
		const failed = traceInternal(structure, { x: integer('1') })
		expect(failed.result)
			.toMatchObject({ success: false, diagnostics: [{
				code: 'INPUT_CONSTRAINT',
				path: ['defs', 'check', 'constraints', 0],
				details: { invocationPath: [['nodes', 'return', 'value']], phase: 'input', callPath: ['nodes', 'return', 'value'] },
			}] })
		expect(failed.events.filter(event => event.kind === 'invocation-end')
			.map(event => [event.invocationPath, event.success]))
			.toEqual([
				[[['nodes', 'return', 'value']], false],
				[[], false],
			])
		expect(evaluateInternal(structure, { x: decimal('1.5') }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_DOMAIN', path: ['defs', 'check', 'inputs', 'x'] }] })
		expect(evaluateInternal(resolved(decision(bool(true), { constraints: [eq(bool(true), bool(false))] })), {}))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_CONSTRAINT', details: { invocationPath: [], phase: 'input' } }] })
	})
	it('does not mark the parent constraint false if a nested invocation fails during its evaluation', () => {
		const root = decision(bool(true), {
			defs: { child: decision(bool(true), { constraints: [eq(bool(true), bool(false))] }) },
			constraints: [eq(call('child'), bool(true))],
		})
		const trace = traceInternal(resolved(root), {})
		expect(trace.result.success)
			.toBe(false)
		expect(trace.events.filter(event => event.kind === 'predicate-evaluated')
			.map(event => event.path))
			.toEqual([['defs', 'child', 'constraints', 0]])
		expect(trace.events.filter(event => event.kind === 'input-checked')
			.map(event => event.invocationPath))
			.toEqual([[['constraints', 0, 'args', 0]]])
	})
	it('enforces demanded output narrowing and preserves exact representation', () => {
		const structure = resolved(decision({ input: 'x' }, { inputs: { x: { type: 'number' } }, output: { type: 'integer' } }))
		expect(output(evaluateInternal(structure, { x: decimal('-0.000') })))
			.toEqual(decimal('-0.000'))
		expect(evaluateInternal(structure, { x: decimal('0.0001') }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'OUTPUT_DOMAIN', path: ['nodes', 'return', 'value'], details: { phase: 'body' } }] })
		const records = resolved(decision({ record: { tag: { input: 'x' } } }, {
			inputs: { x: { type: 'enum', values: ['a', 'b'] } },
			output: { type: 'record', fields: { tag: { type: 'enum', values: ['a'] } } },
		}))
		expect(output(evaluateInternal(records, { x: enumeration('a') })))
			.toEqual({ type: 'record', fields: { tag: enumeration('a') } })
		expect(evaluateInternal(records, { x: enumeration('b') }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'OUTPUT_DOMAIN', details: { outputPath: ['tag'] } }] })
	})
	it('uses immutable value snapshots and supports prototype-named identifiers', () => {
		const structure = resolved(JSON.parse('{"inputs":{"__proto__":{"type":"number"}},"output":{"type":"record","fields":{"constructor":{"type":"number"}}},"entry":"return","nodes":{"return":{"kind":"result","value":{"record":{"constructor":{"input":"__proto__"}}}}}}'))
		const raw = JSON.parse('{"__proto__":{"type":"integer","value":"123"}}')
		const value = output(evaluateInternal(structure, raw))
		Object.getOwnPropertyDescriptor(raw, '__proto__')!.value.value = '999'
		expect(value)
			.toEqual({ type: 'record', fields: { constructor: integer('123') } })
		expect(Object.isFrozen(value))
			.toBe(true)
		if (value.type === 'record') {
			expect(Object.isFrozen(value.fields))
				.toBe(true)
			expect(Object.isFrozen(value.fields.constructor))
				.toBe(true)
		}
	})
	it('trace is deterministic and truncation cannot affect success or failure', () => {
		const structure = resolved(orderDiscount)
		for (const input of [{ total: integer('1000'), member: bool(true) }, { total: integer('-1'), member: bool(true) }]) {
			const full = traceInternal(structure, input)
			expect(traceInternal(structure, input))
				.toEqual(full)
			expect(full.result)
				.toEqual(evaluateInternal(structure, input))
			for (const limit of [0, 1, full.events.length - 1, full.events.length, full.events.length + 1]) {
				const limited = traceInternal(structure, input, limit)
				expect(limited.result)
					.toEqual(full.result)
				expect(limited.events)
					.toEqual(full.events.slice(0, limit))
				expect(limited.status)
					.toBe(limit < full.events.length ? 'incomplete' : 'complete')
			}
		}
		expect(() => traceInternal(structure, {}, -1))
			.toThrow(TypeError)
		expect(() => traceInternal(structure, {}, Number.POSITIVE_INFINITY))
			.toThrow(TypeError)
	})
	it('processes 3001 forward bindings and deep call chains without recursive execution', () => {
		const bindings: Record<string, DecisionExpression> = {}
		for (let i = 0; i < 3000; i++)
			bindings[String(i)] = { binding: String(i + 1) }
		bindings['3000'] = bool(true)
		expect(output(evaluateInternal(resolved(decision({ binding: '0' }, { bindings })), {})))
			.toEqual(bool(true))
		const defs: Record<string, DecisionDefinition> = {}
		for (let i = 0; i < 1000; i++)
			defs[String(i)] = decision(call(String(i + 1)))
		defs['1000'] = decision()
		expect(output(evaluateInternal(resolved(decision(call('0'), { defs })), {})))
			.toEqual(bool(true))
	})
	it('agrees with an independent priority/fallback reference over generated DAGs', () => {
		fc.assert(fc.property(fc.array(fc.tuple(fc.integer({ min: -20, max: 20 }), fc.boolean()), { maxLength: 12 }), fc.integer({ min: -30, max: 30 }), fc.boolean(), (rules, x, fallback) => {
			const cases = rules.map(([threshold], i) => ({ condition: { op: 'gte', args: [{ input: 'x' }, integer(String(threshold))] } as DecisionPredicate, then: String(i) }))
			const nodes: Record<string, DecisionDefinition['nodes'][string]> = { fallback: { kind: 'result', value: bool(fallback) } }
			for (const [i, [, outcome]] of rules.entries())
				nodes[String(i)] = { kind: 'result', value: bool(outcome) }
			if (cases.length)
				nodes.start = { kind: 'branch', cases, fallback: 'fallback' }
			const root = decision(bool(true), { inputs: { x: { type: 'integer' } }, entry: cases.length ? 'start' : 'fallback', nodes })
			const structure = resolved(root)
			const expected = rules.find(([threshold]) => x >= threshold)?.[1] ?? fallback
			const actual = evaluateInternal(structure, { x: integer(String(x)) })
			expect(output(actual))
				.toEqual(bool(expected))
			expect(traceInternal(structure, { x: integer(String(x)) }, 3).result)
				.toEqual(actual)
		}), { numRuns: 1000, seed: 20261206 })
	})
	it('rejects internally supplied structurally invalid definitions as invariant failures', () => {
		const invalid = resolveStructure(decision({ input: 'missing' }))
		if ('diagnostic' in invalid)
			throw new Error('unexpected shape failure')
		expect(() => evaluateInternal(invalid.structure, {}))
			.toThrow('invariant')
	})
})

describe('trace and isolated replay contracts', () => {
	it('records fallback and every event payload including invocation and predicate paths', () => {
		const structure = resolved(decision(bool(false), {
			entry: 'choose',
			nodes: {
				choose: { kind: 'branch', cases: [{ condition: eq(bool(true), bool(false)), then: 'yes' }], fallback: 'no' },
				yes: { kind: 'result', value: bool(true) },
				no: { kind: 'result', value: bool(false) },
			},
		}))
		expect(traceInternal(structure, {}))
			.toEqual({
				status: 'complete',
				result: { success: true, output: bool(false), terminal: { path: ['nodes', 'no'], invocationPath: [] } },
				events: [
					{ kind: 'invocation-start', path: [], invocationPath: [] },
					{ kind: 'input-checked', path: ['inputs'], invocationPath: [], success: true },
					{ kind: 'node-entered', path: ['nodes', 'choose'], invocationPath: [] },
					{ kind: 'predicate-evaluated', operator: 'eq', value: false, path: ['nodes', 'choose', 'cases', 0, 'condition'], invocationPath: [] },
					{ kind: 'branch-selected', path: ['nodes', 'choose', 'fallback'], target: ['nodes', 'no'], invocationPath: [] },
					{ kind: 'node-entered', path: ['nodes', 'no'], invocationPath: [] },
					{ kind: 'result-produced', value: bool(false), path: ['nodes', 'no'], invocationPath: [] },
					{ kind: 'invocation-end', path: [], invocationPath: [], success: true },
				],
			})
	})
	it('records exact input-domain and JSON rejection events with root phase', () => {
		const structure = resolved(decision(bool(true), { inputs: { x: { type: 'boolean' } } }))
		for (const [raw, code, inputPath] of [[{}, 'INPUT_DOMAIN', ['x']], [{ x: undefined }, 'INPUT_INVALID', ['x']], [{ x: bool(false), extra: bool(true) }, 'INPUT_DOMAIN', ['extra']]] as const) {
			const report = traceInternal(structure, raw)
			expect(report.result)
				.toMatchObject({
					success: false,
					diagnostics: [{ code, severity: 'error', details: { invocationPath: [], phase: 'input', rootPhase: 'input', inputPath } }],
				})
			expect(report.events)
				.toEqual([
					{ kind: 'invocation-start', invocationPath: [], path: [] },
					{ kind: 'input-checked', invocationPath: [], path: ['inputs'], success: false },
					{ kind: 'invocation-end', invocationPath: [], path: [], success: false },
				])
		}
	})
	it('distinguishes assertion guard faults from applicable assertion faults and skipped assertions', () => {
		const broken = decision(bool(true), { constraints: [{ op: 'any', args: [] }] })
		const bad = eq(call('broken'), bool(true))
		const structure = resolved(decision(bool(true), {
			defs: { broken },
			assertions: {
				guard: { kind: 'forall', when: bad, assert: eq(bool(true), bool(true)) },
				body: { kind: 'forall', assert: bad },
				skip: { kind: 'forall', when: { op: 'any', args: [] }, assert: bad },
				no: { kind: 'forall', assert: eq({ result: true }, bool(false)) },
			},
		}))
		const ordinary = evaluateInternal(structure, {})
		const replay = (name: string) => replayAssertion(structure, {}, { path: ['assertions', name], invocationPath: [] })
		const guard = replay('guard')
		expect(guard)
			.toMatchObject({ result: ordinary, assertion: { status: 'invalid', diagnostic: { code: 'INPUT_CONSTRAINT', details: { invocationPath: [['assertions', 'guard', 'when', 'args', 0]], rootPhase: 'body' } } } })
		expect(guard.assertion).not.toHaveProperty('applicable')
		expect(replay('body'))
			.toMatchObject({ result: ordinary, assertion: { status: 'invalid', applicable: true, diagnostic: { code: 'INPUT_CONSTRAINT', details: { invocationPath: [['assertions', 'body', 'assert', 'args', 0]] } } } })
		expect(replay('skip'))
			.toEqual({ result: ordinary, assertion: { status: 'not-applicable' } })
		expect(replay('no'))
			.toEqual({ result: ordinary, assertion: { status: 'violated' } })
		expect(replayAssertion(structure, {}, { path: ['assertions', 'no'], invocationPath: [['unreached']] }))
			.toEqual({ result: ordinary })
	})
	it('reports a false counterfactual distinctly from an unreachable occurrence', () => {
		const structure = resolved(decision(bool(true), {
			entry: 'choose',
			nodes: {
				choose: { kind: 'branch', cases: [{ condition: eq(bool(true), bool(false)), then: 'end' }], fallback: 'end' },
				end: { kind: 'result', value: bool(true) },
			},
		}))
		const result = evaluateInternal(structure, {})
		const path = ['nodes', 'choose', 'cases', 0, 'then']
		expect(replayCounterfactual(structure, {}, { path, invocationPath: [] }))
			.toEqual({ result, matches: false })
		expect(replayCounterfactual(structure, {}, { path, invocationPath: [['unreached']] }))
			.toEqual({ result })
		expect(() => traceInternal(structure, {}, 0.5))
			.toThrow(TypeError)
	})
})

describe('invocation-specific replay and rejection provenance', () => {
	it('selects the requested occurrence when a declaration is invoked twice', () => {
		const child = decision({ input: 'x' }, {
			inputs: { x: { type: 'boolean' } },
			entry: 'choose',
			nodes: {
				choose: { kind: 'branch', cases: [{ condition: eq({ input: 'x' }, bool(true)), then: 'return' }], fallback: 'return' },
				return: { kind: 'result', value: { input: 'x' } },
			},
			assertions: { yes: { kind: 'forall', assert: eq({ result: true }, bool(true)) } },
		})
		const structure = resolved(decision({ record: { first: call('child', { x: bool(true) }), second: call('child', { x: bool(false) }) } }, {
			output: { type: 'record', fields: { first: { type: 'boolean' }, second: { type: 'boolean' } } },
			defs: { child },
		}))
		const result = evaluateInternal(structure, {})
		for (const [name, expected] of [['first', true], ['second', false]] as const) {
			const invocationPath = [['nodes', 'return', 'value', 'record', name]]
			expect(replayAssertion(structure, {}, { path: ['defs', 'child', 'assertions', 'yes'], invocationPath }))
				.toEqual({ result, assertion: { status: expected ? 'satisfied' : 'violated' } })
			expect(replayCounterfactual(structure, {}, { path: ['defs', 'child', 'nodes', 'choose', 'cases', 0, 'then'], invocationPath }))
				.toEqual({ result, matches: expected })
		}
	})
	it('records root predicate rejection without entering any body node', () => {
		const structure = resolved(decision(bool(true), { constraints: [eq(bool(true), bool(false))] }))
		expect(traceInternal(structure, {}))
			.toEqual({
				status: 'complete',
				result: { success: false, diagnostics: [{ code: 'INPUT_CONSTRAINT', severity: 'error', path: ['constraints', 0], message: 'Input constraint is not satisfied', details: { invocationPath: [], phase: 'input', rootPhase: 'input' } }] },
				events: [
					{ kind: 'invocation-start', path: [], invocationPath: [] },
					{ kind: 'predicate-evaluated', operator: 'eq', value: false, path: ['constraints', 0], invocationPath: [] },
					{ kind: 'input-checked', path: ['inputs'], invocationPath: [], success: false },
					{ kind: 'invocation-end', path: [], invocationPath: [], success: false },
				],
			})
	})
	it('reports resource exhaustion separately from invalid JSON without blaming an input field', () => {
		let raw: unknown = {}
		for (let index = 0; index < 300; index++)
			raw = { child: raw }
		expect(traceInternal(resolved(decision()), raw))
			.toMatchObject({
				result: { success: false, diagnostics: [{ code: 'INPUT_INSPECTION_LIMIT', path: ['inputs'], details: { inputPath: [], rootPhase: 'input' } }] },
				events: [{ kind: 'invocation-start' }, { kind: 'input-checked', path: ['inputs'], success: false }, { kind: 'invocation-end', success: false }],
			})
	})
})

describe('bounded replay cost', () => {
	it('charges input and output enum cardinality independently of expression count', () => {
		const small = { type: 'enum', values: ['ok'] } as const
		const large = { type: 'enum', values: ['ok', ...Array.from({ length: 200 }, (_, index) => `tag-${index}`)] } as const
		const inputs = { x: enumeration('ok') }
		const makeInput = (domain: typeof small | typeof large) => resolved(decision(bool(true), { inputs: { x: domain } }))
		const makeOutput = (domain: typeof small | typeof large) => resolved(decision(enumeration('ok'), { output: domain }))
		expect(evaluateInternal(makeInput(small), inputs, new EvaluationBudget(100)))
			.toMatchObject({ success: true })
		expect(evaluateInternal(makeOutput(small), {}, new EvaluationBudget(100)))
			.toMatchObject({ success: true })
		expect(() => evaluateInternal(makeInput(large), inputs, new EvaluationBudget(100)))
			.toThrow(EvaluationLimit)
		expect(() => evaluateInternal(makeOutput(large), {}, new EvaluationBudget(100)))
			.toThrow(EvaluationLimit)
	})
	it('charges exact literal length and input operand length, not just node count', () => {
		const numeric = { type: 'number' } as const
		const long = decimal('1'.repeat(250))
		const literal = resolved(decision(long, { output: numeric }))
		const operand = resolved(decision(bool(true), { inputs: { x: numeric }, constraints: [eq({ input: 'x' }, { input: 'x' })] }))
		expect(() => evaluateInternal(literal, {}, new EvaluationBudget(100)))
			.toThrow(EvaluationLimit)
		expect(() => evaluateInternal(operand, { x: long }, new EvaluationBudget(100)))
			.toThrow(EvaluationLimit)
		expect(evaluateInternal(literal, {}, new EvaluationBudget(1000)))
			.toMatchObject({ success: true, output: long })
		expect(evaluateInternal(operand, { x: long }, new EvaluationBudget(1000)))
			.toMatchObject({ success: true, output: bool(true) })
	})
	it('charges every boolean literal and boolean operand', () => {
		const comparisons = Array.from({ length: 100 }, () => eq(bool(true), bool(true)))
		const structure = resolved(decision(bool(true), { constraints: comparisons }))
		// 100 個比較各有兩個 literal 和兩個運算元，每個至少計 1 單位。
		expect(() => evaluateInternal(structure, {}, new EvaluationBudget(200)))
			.toThrow(EvaluationLimit)
		expect(evaluateInternal(structure, {}, new EvaluationBudget(100_000)))
			.toMatchObject({ success: true, output: bool(true) })
	})
})

describe('evaluation contract details', () => {
	const flag = { x: { type: 'boolean' } } as const
	const xTrue = eq({ input: 'x' }, bool(true))
	it('reports the offending input path for root domain violations', () => {
		const structure = resolved(decision({ input: 'x' }, { inputs: flag }))
		expect(evaluateInternal(structure, { x: integer('1') }))
			.toEqual({ success: false, diagnostics: [{
				code: 'INPUT_DOMAIN',
				severity: 'error',
				path: ['inputs', 'x'],
				message: 'Input is not a valid member of the declared domain',
				details: { invocationPath: [], phase: 'input', rootPhase: 'input', inputPath: ['x'] },
			}] })
	})
	it('ends only the invocations that are still active when a later call fails', () => {
		const structure = resolved(decision(bool(true), {
			inputs: flag,
			defs: { done: decision(bool(true), { inputs: flag }), guarded: decision(bool(true), { inputs: flag, constraints: [xTrue] }) },
			entry: 'check',
			nodes: {
				check: { kind: 'branch', cases: [{ condition: eq(call('done', { x: { input: 'x' } }), bool(true)), then: 'finish' }], fallback: 'finish' },
				finish: { kind: 'result', value: call('guarded', { x: { input: 'x' } }) },
			},
		}))
		const trace = traceInternal(structure, { x: bool(false) })
		expect(trace.result.success)
			.toBe(false)
		expect(trace.events.filter(event => event.kind === 'invocation-end'))
			.toEqual([
				{ kind: 'invocation-end', path: ['defs', 'done'], invocationPath: [['nodes', 'check', 'cases', 0, 'condition', 'args', 0]], success: true },
				{ kind: 'invocation-end', path: ['defs', 'guarded'], invocationPath: [['nodes', 'finish', 'value']], success: false },
				{ kind: 'invocation-end', path: [], invocationPath: [], success: false },
			])
	})
	it('names the violated trace limit and structural invariant precisely', () => {
		const structure = resolved(decision())
		expect(() => traceInternal(structure, {}, -1))
			.toThrow('traceLimit must be a nonnegative safe integer')
		const invalid = resolveStructure(decision({ input: 'missing' }))
		if ('diagnostic' in invalid)
			throw new Error('unexpected shape failure')
		expect(() => evaluateInternal(invalid.structure, {}))
			.toThrow('Verdifold evaluation invariant: unchecked structurally invalid definition')
	})
})
