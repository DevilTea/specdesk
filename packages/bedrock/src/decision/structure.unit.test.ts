import type { DecisionDefinition, DecisionExpression, DecisionOutputDomain, DecisionPredicate } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { orderDiscount } from '../../fixtures/decision/order-discount'
import { decisionSchema, inspectDecision } from './index'
import { resolveStructure } from './structure'

const integer = (value: string): DecisionExpression => ({ type: 'integer', value })
const bool = (value: boolean): DecisionExpression => ({ type: 'boolean', value })
const call = (decision: string, args: Record<string, DecisionExpression> = {}): DecisionExpression => ({ op: 'call', decision, args })
const eq = (left: DecisionExpression, right: DecisionExpression): DecisionPredicate => ({ op: 'eq', args: [left, right] })
function decision(value: DecisionExpression = bool(true), extras: Partial<DecisionDefinition> = {}): DecisionDefinition {
	return {
		inputs: {},
		output: { type: 'boolean' },
		entry: 'return',
		nodes: { return: { kind: 'result', value } },
		...extras,
	}
}
function codes(definition: unknown): string[] {
	const result = inspectDecision(definition)
	for (const diagnostic of result.diagnostics) {
		expect(diagnostic.severity)
			.toBe('error')
		expect(diagnostic.message.length)
			.toBeGreaterThan(0)
	}
	return result.diagnostics.map(diagnostic => diagnostic.code)
}

describe('inspectDefinition structural validation', () => {
	it('returns structural information but never a validated runtime handle', () => {
		const result = inspectDecision(orderDiscount)
		expect(result.status)
			.toBe('structurally-valid')
		expect(result.diagnostics)
			.toEqual([])
		expect(result).not.toHaveProperty('data')
		if (result.status !== 'structurally-valid')
			throw new Error('fixture failed')
		expect(result.obligations)
			.toEqual([])
		expect(result.graphs.decisionDependency.edges)
			.toContainEqual({ from: [], to: ['defs', 'eligible'], path: ['bindings', 'eligible'], kind: 'call' })
		expect(result.graphs.controlFlow.edges)
			.toContainEqual({ from: ['nodes', 'discount'], to: ['nodes', 'preferred'], path: ['nodes', 'discount', 'cases', 0, 'then'], kind: 'branch' })
		expect(result.graphs.dataDependency.edges)
			.toContainEqual({ from: ['assertions', 'nonNegative'], to: ['output'], path: ['assertions', 'nonNegative', 'assert', 'args', 0, 'of'], kind: 'result' })
	})
	it('retains unused declared nodes and distinct parallel edges', () => {
		const result = inspectDecision(decision(bool(true), { entry: 'start', nodes: {
			start: { kind: 'branch', cases: [
				{ condition: eq(bool(true), bool(true)), then: 'return' },
				{ condition: eq(bool(false), bool(true)), then: 'return' },
			], fallback: 'return' },
			return: { kind: 'result', value: bool(true) },
			unused: { kind: 'result', value: bool(false) },
		} }))
		if (result.status !== 'structurally-valid')
			throw new Error('fixture failed')
		expect(result.graphs.controlFlow.vertices)
			.toContainEqual({ path: ['nodes', 'unused'], kind: 'node' })
		expect(result.graphs.controlFlow.edges.filter(edge => edge.from[1] === 'start')
			.map(edge => edge.path))
			.toEqual([
				['nodes', 'start', 'cases', 0, 'then'],
				['nodes', 'start', 'cases', 1, 'then'],
				['nodes', 'start', 'fallback'],
			])
	})
	it('keeps graph information when schema is valid but references are broken', () => {
		const result = inspectDecision(decision(bool(true), { entry: 'not-there' }))
		expect(result.status)
			.toBe('invalid')
		expect(result.diagnostics)
			.toMatchObject([{ code: 'NODE_NOT_FOUND', path: ['entry'] }])
		expect(result)
			.toHaveProperty('graphs.controlFlow.vertices')
		expect(result).not.toHaveProperty('data')
	})
	it('rejects bad references in every unused declaration', () => {
		const result = inspectDecision(decision(bool(true), {
			bindings: { unused: { binding: 'missing' } },
			defs: { unused: decision({ input: 'missing' }) },
			nodes: { return: { kind: 'result', value: bool(true) }, unused: { kind: 'result', value: call('missing') } },
		}))
		expect(result.diagnostics.map(d => d.code)
			.sort())
			.toEqual(['BINDING_NOT_FOUND', 'DECISION_NOT_FOUND', 'INPUT_NOT_FOUND'])
	})
	it('resolves declarations lexically and supports forward references', () => {
		const root = decision(call('parent'), {
			defs: {
				parent: decision(call('target'), { defs: { target: decision(call('helper')) } }),
				target: decision(bool(false)),
				helper: decision(bool(true)),
			},
		})
		const result = inspectDecision(root)
		if (result.status !== 'structurally-valid')
			throw new Error('fixture failed')
		expect(result.graphs.decisionDependency.edges.map(edge => [edge.from, edge.to]))
			.toEqual([
				[[], ['defs', 'parent']],
				[['defs', 'parent'], ['defs', 'parent', 'defs', 'target']],
				[['defs', 'parent', 'defs', 'target'], ['defs', 'helper']],
			])
	})
	it('resolves callee at declaration site, not call site', () => {
		const root = decision(call('caller'), {
			defs: {
				caller: decision(call('shared'), { defs: { target: decision(bool(false)) } }),
				shared: decision(call('target')),
				target: decision(bool(true)),
			},
		})
		const result = inspectDecision(root)
		if (result.status !== 'structurally-valid')
			throw new Error('fixture failed')
		expect(result.graphs.decisionDependency.edges)
			.toContainEqual({ from: ['defs', 'shared'], to: ['defs', 'target'], path: ['defs', 'shared', 'nodes', 'return', 'value'], kind: 'call' })
	})
	it('rejects sibling internals and implicit parent capture', () => {
		const root = decision(bool(true), {
			inputs: { x: { type: 'boolean' } },
			bindings: { x: bool(true) },
			defs: {
				a: decision(call('hidden'), { bindings: { parent: { binding: 'x' } }, constraints: [eq({ input: 'x' }, bool(true))] }),
				b: decision(bool(true), { defs: { hidden: decision() } }),
			},
		})
		expect(codes(root)
			.sort())
			.toEqual(['BINDING_NOT_FOUND', 'DECISION_NOT_FOUND', 'INPUT_NOT_FOUND'])
	})
	it('detects disconnected control, call and binding cycles', () => {
		const source = decision(bool(true), {
			bindings: { a: { binding: 'b' }, b: { binding: 'a' } },
			defs: { a: decision(call('b')), b: decision(call('a')) },
			nodes: { return: { kind: 'result', value: bool(true) }, unused: { kind: 'branch', cases: [{ condition: eq(bool(true), bool(true)), then: 'unused' }], fallback: 'return' } },
		})
		const result = inspectDecision(source)
		expect(result.diagnostics.map(d => d.code)
			.sort())
			.toEqual(['BINDING_CYCLE', 'CONTROL_FLOW_CYCLE', 'DECISION_CYCLE'])
		expect(result.diagnostics.every(d => (d.related?.length ?? 0) >= 2))
			.toBe(true)
	})
	it('detects call cycles through constraints, bindings and assertions', () => {
		const root = decision(bool(true), {
			defs: {
				a: decision(bool(true), { constraints: [eq(call('b'), bool(true))] }),
				b: decision(bool(true), { bindings: { unused: call('c') } }),
				c: decision(bool(true), { assertions: { check: { kind: 'forall', assert: eq(call('a'), bool(true)) } } }),
			},
		})
		expect(codes(root))
			.toEqual(['DECISION_CYCLE'])
	})
	it('supports acyclic bindings declared in reverse order', () => {
		const root = decision({ binding: 'a' }, { bindings: { a: { binding: 'b' }, b: { binding: 'c' }, c: bool(true) } })
		expect(inspectDecision(root).status)
			.toBe('structurally-valid')
	})
	it('rejects missing and unexpected call arguments and incompatible types', () => {
		const callee = decision(bool(true), { inputs: { a: { type: 'boolean' }, b: { type: 'boolean' } } })
		const result = inspectDecision(decision(call('callee', { a: integer('1'), extra: bool(true) }), { defs: { callee } }))
		expect(result.diagnostics.map(d => d.code))
			.toEqual(['ARGUMENT_MISSING', 'ARGUMENT_UNEXPECTED', 'TYPE_INCOMPATIBLE'])
	})
	it('records narrowing obligations rather than rejecting compatible broader domains', () => {
		const target = decision({ input: 'x' }, { inputs: { x: { type: 'integer' } }, output: { type: 'integer' } })
		const root = decision({ record: { count: call('target', { x: { input: 'n' } }), category: { input: 'category' } } }, {
			inputs: { n: { type: 'number' }, category: { type: 'enum', values: ['a', 'b'] } },
			output: { type: 'record', fields: { count: { type: 'number' }, category: { type: 'enum', values: ['a'] } } },
			defs: { target },
		})
		const result = inspectDecision(root)
		if (result.status !== 'structurally-valid')
			throw new Error('fixture failed')
		expect(result.obligations)
			.toEqual([
				{ path: ['nodes', 'return', 'value', 'record', 'count', 'args', 'x'], actual: { type: 'number' }, expected: { type: 'integer' }, kind: 'integrality' },
				{ path: ['nodes', 'return', 'value'], field: 'category', actual: { type: 'enum', values: ['a', 'b'] }, expected: { type: 'enum', values: ['a'] }, kind: 'enum-membership' },
			])
	})
	it('allows proof-dependent narrowing even in unreachable nodes', () => {
		const root = decision(integer('0'), {
			output: { type: 'integer' },
			nodes: { return: { kind: 'result', value: integer('0') }, unused: { kind: 'result', value: { type: 'number', value: '1.5' } } },
		})
		expect(inspectDecision(root))
			.toMatchObject({ status: 'structurally-valid', obligations: [{ path: ['nodes', 'unused', 'value'], kind: 'integrality' }] })
	})
	it('allows equal enum kinds even with disjoint sets; narrowing remains a semantic obligation', () => {
		const root = decision({ type: 'enum', value: 'b' }, {
			output: { type: 'enum', values: ['a'] },
			constraints: [eq({ type: 'enum', value: 'a' }, { type: 'enum', value: 'b' })],
		})
		expect(inspectDecision(root))
			.toMatchObject({ status: 'structurally-valid', obligations: [{ kind: 'enum-membership' }] })
	})
	it('rejects incorrect record shapes, nested records, missing fields and scalar projections', () => {
		expect(codes(decision({ record: { wrong: bool(true) } }, { output: { type: 'record', fields: { required: { type: 'boolean' } } } })))
			.toEqual(['RECORD_FIELD_MISSING', 'RECORD_FIELD_UNEXPECTED'])
		expect(codes(decision({ record: { nested: { record: {} } } })))
			.toEqual(['RECORD_NESTED'])
		expect(codes(decision({ field: 'x', of: { record: {} } })))
			.toEqual(['FIELD_NOT_FOUND'])
		expect(codes(decision({ field: 'x', of: bool(true) })))
			.toEqual(['FIELD_OF_SCALAR'])
		expect(codes(decision({ record: {} })))
			.toEqual(['TYPE_INCOMPATIBLE'])
		expect(codes(decision(bool(true), { output: { type: 'record', fields: {} } })))
			.toEqual(['TYPE_INCOMPATIBLE'])
	})
	it('checks predicate types, including skipped operands and assertion guards', () => {
		const root = decision(bool(true), {
			constraints: [{ op: 'all', args: [eq(bool(true), bool(false)), { op: 'gt', args: [bool(false), integer('0')] }] }],
			assertions: { check: { kind: 'forall', when: eq({ record: {} }, { record: {} }), assert: { op: 'in', args: [integer('1'), [bool(true)]] } } },
		})
		expect(codes(root))
			.toEqual(['PREDICATE_TYPE_INCOMPATIBLE', 'PREDICATE_TYPE_INCOMPATIBLE', 'PREDICATE_TYPE_INCOMPATIBLE'])
		expect(codes(decision(bool(true), { constraints: [{ op: 'in', args: [{ record: {} }, []] }] })))
			.toEqual(['PREDICATE_TYPE_INCOMPATIBLE'])
	})
	it('restricts result references to assertion scope and permits assertion result guards', () => {
		expect(codes(decision({ result: true })))
			.toEqual(['RESULT_OUTSIDE_ASSERTION'])
		expect(inspectDecision(decision(bool(true), { assertions: { a: { kind: 'forall', when: eq({ result: true }, bool(true)), assert: eq({ result: true }, bool(false)) } } })).status)
			.toBe('structurally-valid')
	})
	it('uses own keys only and handles prototype-named identifiers', () => {
		const malformed = decision({ input: 'toString' })
		expect(codes(malformed))
			.toEqual(['INPUT_NOT_FOUND'])
		const valid = JSON.parse('{"inputs":{"__proto__":{"type":"boolean"}},"output":{"type":"boolean"},"entry":"constructor","nodes":{"constructor":{"kind":"result","value":{"input":"__proto__"}}}}')
		expect(inspectDecision(valid).status)
			.toBe('structurally-valid')
	})
	it('builds an immutable internal snapshot and does not expose it through inspection', () => {
		const original = decision()
		const resolved = resolveStructure(original)
		if ('diagnostic' in resolved)
			throw new Error('fixture failed')
		expect(Object.isFrozen(resolved.structure.definition))
			.toBe(true)
		expect(Object.isFrozen(resolved.structure.definition.nodes.return))
			.toBe(true)
		expect(resolved.structure.definition).not.toBe(original)
		expect(Object.isFrozen(decisionSchema))
			.toBe(true)
		expect(Object.isFrozen(decisionSchema.$defs))
			.toBe(true)
	})
})

describe('cycle detection differential checks', () => {
	it('agrees with independently computed transitive reachability on generated graphs', () => {
		fc.assert(fc.property(fc.integer({ min: 1, max: 12 })
			.chain(size => fc.array(fc.array(fc.integer({ min: 0, max: size - 1 }), { maxLength: 5 }), { minLength: size, maxLength: size })), (adjacency) => {
			const size = adjacency.length
			const reach = Array.from({ length: size }, (_, i) => Array.from({ length: size }, (_, j) => adjacency[i]!.includes(j)))
			for (let k = 0; k < size; k++) {
				for (let i = 0; i < size; i++) {
					for (let j = 0; j < size; j++)
						reach[i]![j] = reach[i]![j]! || (reach[i]![k]! && reach[k]![j]!)
				}
			}
			const expected = reach.some((row, i) => row[i])
			const nodes: Record<string, DecisionDefinition['nodes'][string]> = { result: { kind: 'result', value: bool(true) } }
			for (const [index, targets] of adjacency.entries()) {
				nodes[String(index)] = targets.length
					? { kind: 'branch', cases: targets.map(target => ({ condition: eq(bool(true), bool(true)), then: String(target) })), fallback: 'result' }
					: { kind: 'result', value: bool(true) }
			}
			const root = decision(bool(true), { entry: '0', nodes })
			expect(codes(root)
				.includes('CONTROL_FLOW_CYCLE'))
				.toBe(expected)
		}), { numRuns: 1000, seed: 20261206 })
	})
	it('handles long forward binding chains without recursive graph traversal', () => {
		const bindings: Record<string, DecisionExpression> = {}
		for (let i = 0; i < 3000; i++)
			bindings[String(i)] = { binding: String(i + 1) }
		bindings['3000'] = bool(true)
		expect(inspectDecision(decision({ binding: '0' }, { bindings })).status)
			.toBe('structurally-valid')
	})
})

describe('structural projection contracts', () => {
	it('reports every declaration and reference with exact qualified paths', () => {
		const root = decision({ binding: 'b' }, {
			inputs: { x: { type: 'boolean' } },
			bindings: { a: { input: 'x' }, b: call('child', { y: { binding: 'a' } }) },
			constraints: [{ op: 'in', args: [{ input: 'x' }, [{ binding: 'a' }]] }],
			entry: 'start',
			nodes: {
				start: { kind: 'branch', cases: [{ condition: { op: 'not', args: [eq({ binding: 'b' }, bool(false))] }, then: 'return' }], fallback: 'other' },
				return: { kind: 'result', value: { binding: 'b' } },
				other: { kind: 'result', value: bool(false) },
			},
			assertions: { check: { kind: 'forall', when: eq({ input: 'x' }, bool(true)), assert: eq({ result: true }, { binding: 'b' }) } },
			defs: { child: decision({ input: 'y' }, { inputs: { y: { type: 'boolean' } } }) },
		})
		const result = inspectDecision(root)
		expect(result.status)
			.toBe('structurally-valid')
		if (result.status !== 'structurally-valid')
			throw new Error('fixture failed')
		const vertex = (kind: string, ...path: (string | number)[]) => ({ kind, path })
		const edge = (kind: string, from: (string | number)[], to: (string | number)[], path: (string | number)[]) => ({ kind, from, to, path })
		const start = ['nodes', 'start']
		const ret = ['nodes', 'return']
		const other = ['nodes', 'other']
		const a = ['bindings', 'a']
		const b = ['bindings', 'b']
		const x = ['inputs', 'x']
		const child = ['defs', 'child']
		const childInput = [...child, 'inputs', 'y']
		const childOutput = [...child, 'output']
		const childResult = [...child, 'nodes', 'return']
		const constraint = ['constraints', 0]
		const assertion = ['assertions', 'check']
		expect(result.graphs)
			.toEqual({
				controlFlow: {
					vertices: [vertex('definition'), vertex('node', ...start), vertex('node', ...ret), vertex('node', ...other), vertex('definition', ...child), vertex('node', ...childResult)],
					edges: [
						edge('entry', [], start, ['entry']),
						edge('branch', start, ret, [...start, 'cases', 0, 'then']),
						edge('fallback', start, other, [...start, 'fallback']),
						edge('entry', child, childResult, [...child, 'entry']),
					],
				},
				decisionDependency: {
					vertices: [vertex('definition'), vertex('definition', ...child)],
					edges: [edge('call', [], child, b)],
				},
				dataDependency: {
					vertices: [
						vertex('output', 'output'),
						vertex('input', ...x),
						vertex('binding', ...a),
						vertex('binding', ...b),
						vertex('node', ...start),
						vertex('node', ...ret),
						vertex('node', ...other),
						vertex('constraint', ...constraint),
						vertex('assertion', ...assertion),
						vertex('output', ...childOutput),
						vertex('input', ...childInput),
						vertex('node', ...childResult),
					],
					edges: [
						edge('input', a, x, a),
						edge('call', b, childOutput, b),
						edge('binding', b, a, [...b, 'args', 'y']),
						edge('input', constraint, x, [...constraint, 'args', 0]),
						edge('binding', constraint, a, [...constraint, 'args', 1, 0]),
						edge('binding', start, b, [...start, 'cases', 0, 'condition', 'args', 0, 'args', 0]),
						edge('binding', ret, b, [...ret, 'value']),
						edge('result', ['output'], ret, [...ret, 'value']),
						edge('result', ['output'], other, [...other, 'value']),
						edge('input', assertion, x, [...assertion, 'when', 'args', 0]),
						edge('result', assertion, ['output'], [...assertion, 'assert', 'args', 0]),
						edge('binding', assertion, b, [...assertion, 'assert', 'args', 1]),
						edge('input', childResult, childInput, [...childResult, 'value']),
						edge('result', childOutput, childResult, [...childResult, 'value']),
					],
				},
			})
	})
	it('locates invalid call arguments and result references precisely', () => {
		const source = decision(call('child', { wrong: { result: true } }), {
			bindings: { forbidden: { result: true } },
			constraints: [eq({ result: true }, bool(true))],
			defs: { child: decision(bool(true), { inputs: { required: { type: 'boolean' } } }) },
		})
		const result = inspectDecision(source)
		expect(result.status)
			.toBe('invalid')
		expect(result.diagnostics)
			.toMatchObject([
				{ code: 'RESULT_OUTSIDE_ASSERTION', severity: 'error', path: ['bindings', 'forbidden'] },
				{ code: 'RESULT_OUTSIDE_ASSERTION', severity: 'error', path: ['constraints', 0, 'args', 0] },
				{ code: 'ARGUMENT_MISSING', severity: 'error', path: ['nodes', 'return', 'value', 'args', 'required'], related: [['defs', 'child', 'inputs', 'required']] },
				{ code: 'ARGUMENT_UNEXPECTED', severity: 'error', path: ['nodes', 'return', 'value', 'args', 'wrong'] },
				{ code: 'RESULT_OUTSIDE_ASSERTION', severity: 'error', path: ['nodes', 'return', 'value', 'args', 'wrong'] },
			])
		expect(result.diagnostics.every(diagnostic => diagnostic.message.length > 0))
			.toBe(true)
	})
})

describe('type and cycle diagnostic contracts', () => {
	it('checks domain compatibility in both operand directions and all ordered comparisons', () => {
		const domains = [
			{ type: 'boolean' } as const,
			{ type: 'integer' } as const,
			{ type: 'number' } as const,
			{ type: 'enum', values: ['a'] } as const,
		]
		for (const left of domains) {
			for (const right of domains) {
				const numeric = (type: string) => type === 'integer' || type === 'number'
				for (const op of ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'] as const) {
					const ordered = op !== 'eq' && op !== 'neq'
					const compatible = ordered ? numeric(left.type) && numeric(right.type) : left.type === right.type || (numeric(left.type) && numeric(right.type))
					const root = decision(bool(true), { inputs: { a: left, b: right }, constraints: [{ op, args: [{ input: 'a' }, { input: 'b' }] }] })
					const result = inspectDecision(root)
					expect(result.status)
						.toBe(compatible ? 'structurally-valid' : 'invalid')
					if (!compatible) {
						expect(result.diagnostics)
							.toMatchObject([{ code: 'PREDICATE_TYPE_INCOMPATIBLE', path: ['constraints', 0], severity: 'error' }])
					}
				}
				const result = inspectDecision(decision({ input: 'x' }, { inputs: { x: left }, output: right }))
				const compatible = left.type === right.type || (numeric(left.type) && numeric(right.type))
				expect(result.status)
					.toBe(compatible ? 'structurally-valid' : 'invalid')
				if (compatible && result.status === 'structurally-valid') {
					expect(result.obligations)
						.toEqual(left.type === 'number' && right.type === 'integer' ? [{ kind: 'integrality', actual: left, expected: right, path: ['nodes', 'return', 'value'] }] : [])
				}
			}
		}
	})
	it('reports the closing edge and exact cycle rather than the acyclic prefix', () => {
		const result = inspectDecision(decision(bool(true), {
			bindings: { prefix: { binding: 'a' }, a: { binding: 'b' }, b: { binding: 'a' } },
		}))
		expect(result.status)
			.toBe('invalid')
		expect(result.diagnostics)
			.toMatchObject([{
				code: 'BINDING_CYCLE',
				severity: 'error',
				path: ['bindings', 'b'],
				related: [['bindings', 'a'], ['bindings', 'b'], ['bindings', 'a']],
			}])
		expect(result.diagnostics[0]!.message.length)
			.toBeGreaterThan(0)
	})
	it('reports precise nested expression paths for incompatible branch and assertion predicates', () => {
		const result = inspectDecision(decision(bool(true), {
			entry: 'check',
			nodes: {
				check: { kind: 'branch', cases: [{ condition: { op: 'all', args: [eq(bool(true), integer('1'))] }, then: 'return' }], fallback: 'return' },
				return: { kind: 'result', value: bool(true) },
			},
			assertions: { a: { kind: 'forall', when: eq({ result: true }, integer('1')), assert: { op: 'in', args: [bool(true), [integer('1')]] } } },
		}))
		expect(result.diagnostics)
			.toMatchObject([
				{ code: 'PREDICATE_TYPE_INCOMPATIBLE', path: ['nodes', 'check', 'cases', 0, 'condition', 'args', 0] },
				{ code: 'PREDICATE_TYPE_INCOMPATIBLE', path: ['assertions', 'a', 'when'] },
				{ code: 'PREDICATE_TYPE_INCOMPATIBLE', path: ['assertions', 'a', 'assert', 'args', 1, 0] },
			])
	})
})

describe('record type diagnostics and incomplete inspection', () => {
	it('distinguishes record shape incompatibilities from missing references', () => {
		const path = ['nodes', 'return', 'value']
		const fixtures = [
			[decision({ record: {} }), 'TYPE_INCOMPATIBLE', path, 'Scalar and record domains are incompatible'],
			[decision(bool(true), { output: { type: 'record', fields: {} } }), 'TYPE_INCOMPATIBLE', path, 'Scalar and record domains are incompatible'],
			[decision({ record: { nested: { record: {} } } }), 'RECORD_NESTED', [...path, 'record', 'nested'], 'Record fields must be scalar'],
			[decision({ field: 'x', of: { record: {} } }), 'FIELD_NOT_FOUND', path, 'Record field does not exist'],
			[decision({ field: 'x', of: bool(true) }), 'FIELD_OF_SCALAR', path, 'Field projection requires a record'],
			[decision(bool(true), { constraints: [{ op: 'in', args: [{ record: {} }, []] }] }), 'PREDICATE_TYPE_INCOMPATIBLE', ['constraints', 0], 'Membership requires a scalar subject'],
			[decision(bool(true), { constraints: [eq(bool(true), { record: {} })] }), 'PREDICATE_TYPE_INCOMPATIBLE', ['constraints', 0], 'Predicate operand domains are incompatible'],
			[decision(bool(true), { constraints: [eq({ record: {} }, bool(true))] }), 'PREDICATE_TYPE_INCOMPATIBLE', ['constraints', 0], 'Predicate operand domains are incompatible'],
		] as const
		for (const [source, code, path, message] of fixtures) {
			expect(inspectDecision(source))
				.toMatchObject({ status: 'invalid', diagnostics: [{ code, severity: 'error', path, message }] })
		}
	})
	it('does not infer a partial record type when a field is unresolved', () => {
		const result = inspectDecision(decision({ record: { missing: { input: 'missing' } } }, { output: { type: 'record', fields: { missing: { type: 'boolean' } } } }))
		expect(result.diagnostics.map(diagnostic => diagnostic.code))
			.toEqual(['INPUT_NOT_FOUND'])
	})
	it('reports inspection limits without pretending a structural error was proven', () => {
		let source: unknown = {}
		for (let index = 0; index < 300; index++)
			source = { child: source }
		expect(inspectDecision(source))
			.toEqual({ status: 'incomplete', diagnostics: [{ code: 'INSPECTION_LIMIT', severity: 'error', path: [], message: 'Structural inspection exceeded its resource limit' }] })
	})
})

describe('resolved expression domains', () => {
	it('retains transitive binding, lexical call, record field and assertion result domains for lowering', () => {
		const tag = { type: 'enum', values: ['a', 'b'] } as const
		const num = { type: 'number' } as const
		const record = { type: 'record', fields: { tag, amount: num } } as const
		const child = decision({ record: { tag: { input: 'tag' }, amount: { input: 'amount' } } }, {
			inputs: { tag, amount: num },
			output: record,
		})
		const result = resolveStructure(decision({ binding: 'projected' }, {
			inputs: { amount: num },
			output: tag,
			defs: { child },
			bindings: {
				projected: { field: 'tag', of: { binding: 'result' } },
				result: call('child', { tag: { binding: 'literal' }, amount: { input: 'amount' } }),
				literal: { type: 'enum', value: 'a' },
			},
			assertions: { a: { kind: 'forall', assert: eq({ result: true }, { binding: 'literal' }) } },
		}))
		if ('diagnostic' in result)
			throw new Error(JSON.stringify(result))
		const { structure } = result
		expect(structure.diagnostics)
			.toEqual([])
		expect(structure.root.bindingTypes)
			.toEqual(new Map<string, DecisionOutputDomain>([['literal', { type: 'enum', values: ['a'] }], ['result', record], ['projected', tag]]))
		const bindings = structure.definition.bindings!
		expect(structure.callTargets.get(bindings.result!)?.path)
			.toEqual(['defs', 'child'])
		expect(structure.expressionTypes.get(bindings.literal!))
			.toEqual({ type: 'enum', values: ['a'] })
		expect(structure.expressionTypes.get(bindings.projected!))
			.toEqual(tag)
		expect(structure.expressionTypes.get(bindings.result!))
			.toEqual(record)
		const assertion = structure.definition.assertions!.a!.assert
		if (assertion.op !== 'eq')
			throw new Error('Expected equality')
		expect(structure.expressionTypes.get(assertion.args[0]))
			.toEqual(tag)
		expect(structure.expressionTypes.get(assertion.args[1]))
			.toEqual({ type: 'enum', values: ['a'] })
	})
	it('does not resolve prototype names as missing declarations', () => {
		const cases = [
			[decision({ input: 'constructor' }), 'INPUT_NOT_FOUND'],
			[decision({ binding: 'toString' }), 'BINDING_NOT_FOUND'],
			[decision(call('__proto__')), 'DECISION_NOT_FOUND'],
			[decision(bool(true), { entry: 'constructor' }), 'NODE_NOT_FOUND'],
			[decision({ field: 'toString', of: { record: {} } }), 'FIELD_NOT_FOUND'],
		] as const
		for (const [source, code] of cases) {
			expect(codes(source))
				.toEqual([code])
		}
	})
})

describe('nested type diagnostic locations', () => {
	const located = (definition: unknown): [string, readonly (string | number)[]][] => inspectDecision(definition)
		.diagnostics
		.map(diagnostic => [diagnostic.code, diagnostic.path])
	const scalarField = (of: DecisionExpression = { input: 'x' }): DecisionExpression => ({ field: 'a', of })
	it('locates projections on scalars inside predicate operands, membership subjects and nested projections', () => {
		const root = decision(bool(true), {
			inputs: { x: { type: 'integer' } },
			nodes: {
				check: {
					kind: 'branch',
					cases: [
						{ condition: { op: 'gt', args: [scalarField(), integer('1')] }, then: 'return' },
						{ condition: { op: 'lt', args: [integer('1'), scalarField()] }, then: 'return' },
						{ condition: { op: 'in', args: [scalarField(), [integer('1')]] }, then: 'return' },
						{ condition: eq({ field: 'b', of: scalarField() }, integer('1')), then: 'return' },
					],
					fallback: 'return',
				},
				return: { kind: 'result', value: bool(true) },
			},
			entry: 'check',
		})
		const condition = (index: number) => ['nodes', 'check', 'cases', index, 'condition']
		// 外層的投影沒有可推論的基底型別，所以不另外回報。
		expect(located(root))
			.toEqual([
				['FIELD_OF_SCALAR', [...condition(0), 'args', 0]],
				['FIELD_OF_SCALAR', [...condition(1), 'args', 1]],
				['FIELD_OF_SCALAR', [...condition(2), 'args', 0]],
				['FIELD_OF_SCALAR', [...condition(3), 'args', 0, 'of']],
			])
	})
	it('reports each binding diagnostic once at the binding declaration, even when reached through another binding first', () => {
		const root = decision({ binding: 'outer' }, {
			inputs: { x: { type: 'integer' } },
			// outer 宣告在前面，深度優先走訪時會先經過 inner。
			bindings: { outer: { binding: 'inner' }, inner: { field: 'a', of: { input: 'x' } } },
		})
		expect(located(root))
			.toEqual([['FIELD_OF_SCALAR', ['bindings', 'inner']]])
	})
	it('locates unresolved record fields and does not add projection errors for an unresolved base', () => {
		const record = decision({ record: { f: { input: 'missing' } } }, { output: { type: 'record', fields: { f: { type: 'integer' } } } })
		expect(located(record))
			.toEqual([['INPUT_NOT_FOUND', ['nodes', 'return', 'value', 'record', 'f']]])
		expect(located(decision(scalarField({ input: 'missing' }))))
			.toEqual([['INPUT_NOT_FOUND', ['nodes', 'return', 'value', 'of']]])
	})
	it('does not type result references outside assertions in bindings, constraints or branch conditions', () => {
		const output: DecisionOutputDomain = { type: 'record', fields: { f: { type: 'integer' } } }
		const root = decision({ record: { f: integer('1') } }, {
			output,
			bindings: { escaped: { result: true } },
			constraints: [eq({ result: true }, integer('1')), eq({ binding: 'escaped' }, integer('1'))],
			nodes: {
				check: { kind: 'branch', cases: [{ condition: eq({ result: true }, integer('1')), then: 'return' }], fallback: 'return' },
				return: { kind: 'result', value: { record: { f: integer('1') } } },
			},
			entry: 'check',
		})
		// 如果 result 在這些位置被推論成 output 的 record 型別，還會多出和整數比較的型別錯誤。
		expect(located(root))
			.toEqual([
				['RESULT_OUTSIDE_ASSERTION', ['bindings', 'escaped']],
				['RESULT_OUTSIDE_ASSERTION', ['constraints', 0, 'args', 0]],
				['RESULT_OUTSIDE_ASSERTION', ['nodes', 'check', 'cases', 0, 'condition', 'args', 0]],
			])
	})
	it('distinguishes scalar kind mismatches from scalar/record mismatches and omits absent obligation fields', () => {
		expect(inspectDecision(decision(integer('1'))).diagnostics)
			.toEqual([{ code: 'TYPE_INCOMPATIBLE', severity: 'error', path: ['nodes', 'return', 'value'], message: 'Value domain is incompatible with the required domain' }])
		expect(inspectDecision(decision({ record: {} })).diagnostics)
			.toEqual([{ code: 'TYPE_INCOMPATIBLE', severity: 'error', path: ['nodes', 'return', 'value'], message: 'Scalar and record domains are incompatible' }])
		const narrowing = inspectDecision(decision({ input: 'n' }, { inputs: { n: { type: 'number' } }, output: { type: 'integer' } }))
		if (narrowing.status !== 'structurally-valid')
			throw new Error('fixture failed')
		// 純量的義務沒有 field；不能出現值是 undefined 的 field。
		expect(narrowing.obligations)
			.toEqual([{ path: ['nodes', 'return', 'value'], actual: { type: 'number' }, expected: { type: 'integer' }, kind: 'integrality' }])
		expect(Object.keys(narrowing.obligations[0]!)
			.sort())
			.toEqual(['actual', 'expected', 'kind', 'path'])
	})
})
