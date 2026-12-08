import type { EffectiveCondition, ValidatedDecisionDefinition } from './index'
import type { DecisionDefinition, DecisionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { orderDiscount } from '../../fixtures/decision/order-discount'
import { validPath } from './graph'
import { defineDecision, getDecisionGraph, getDecisionPaths, inspectDecision } from './index'

const condition: DecisionPredicate = { op: 'eq', args: [{ input: 'x' }, { type: 'boolean', value: true }] }
const definition: DecisionDefinition = {
	inputs: { x: { type: 'boolean' } },
	output: { type: 'boolean' },
	entry: 'branch',
	nodes: {
		branch: { kind: 'branch', cases: [{ condition, then: 'join' }, { condition, then: 'join' }], fallback: 'join' },
		join: { kind: 'result', value: { input: 'x' } },
		unused: { kind: 'result', value: { type: 'boolean', value: false } },
	},
}
function handle(source: DecisionDefinition = definition) {
	const result = defineDecision(source)
	if (!result.valid)
		throw new Error(JSON.stringify(result))
	return result.data
}
function evaluateCondition(conditions: readonly EffectiveCondition[], id: number, value: boolean): boolean {
	const condition = conditions[id]!
	switch (condition.kind) {
		case 'always': return true
		case 'predicate': return value
		case 'not': return !evaluateCondition(conditions, condition.operand, value)
		case 'all': return condition.operands.every(id => evaluateCondition(conditions, id, value))
	}
}

describe('graph and structural paths', () => {
	it('projects all declared structures and does not expose mutable resolved graphs', () => {
		const validated = handle()
		const inspected = inspectDecision(definition)
		if (inspected.status !== 'structurally-valid')
			throw new Error('Fixture invalid')
		const graph = getDecisionGraph(validated, 'control-flow')
		expect(graph)
			.toEqual({ success: true, graph: inspected.graphs.controlFlow })
		expect(getDecisionGraph(validated, 'data-dependency'))
			.toEqual({ success: true, graph: inspected.graphs.dataDependency })
		expect(getDecisionGraph(validated, 'decision-dependency'))
			.toEqual({ success: true, graph: inspected.graphs.decisionDependency })
		if (graph.success)
			(graph.graph.vertices as unknown[]).pop()
		expect(getDecisionGraph(validated, 'control-flow'))
			.toEqual({ success: true, graph: inspected.graphs.controlFlow })
	})
	it('preserves parallel edges and first-match effective conditions even when infeasible', () => {
		const report = getDecisionPaths(handle())
		expect(report.status)
			.toBe('complete')
		expect(report.paths.map(path => path.edges))
			.toEqual([
				[['entry'], ['nodes', 'branch', 'cases', 0, 'then']],
				[['entry'], ['nodes', 'branch', 'cases', 1, 'then']],
				[['entry'], ['nodes', 'branch', 'fallback']],
			])
		expect(report.paths.every(path => JSON.stringify(path.nodes) === JSON.stringify([['nodes', 'branch'], ['nodes', 'join']])))
			.toBe(true)
		expect(report.paths.map(path => evaluateCondition(report.conditions, path.condition, true)))
			.toEqual([true, false, false])
		expect(report.paths.map(path => evaluateCondition(report.conditions, path.condition, false)))
			.toEqual([false, false, true])
		expect(report.paths[0]!.result)
			.toEqual({ input: 'x' })
	})
	it('enumerates a declaration independently, never flattens calls', () => {
		const validated = handle(orderDiscount)
		const nested = getDecisionPaths(validated, { scope: ['defs', 'eligible'] })
		expect(nested)
			.toMatchObject({ status: 'complete', scope: ['defs', 'eligible'], paths: [{ nodes: [['defs', 'eligible', 'nodes', 'return']], edges: [['defs', 'eligible', 'entry']] }] })
		expect(getDecisionPaths(validated).paths)
			.toHaveLength(2)
	})
	it('distinguishes incomplete from exact limit and malformed queries', () => {
		const validated = handle()
		expect(getDecisionPaths(validated, { maxPaths: 3 }).status)
			.toBe('complete')
		expect(getDecisionPaths(validated, { maxPaths: 2 }))
			.toMatchObject({ status: 'incomplete', paths: [{}, {}], diagnostics: [{ code: 'PATH_LIMIT' }] })
		expect(getDecisionPaths(validated, { maxPaths: 0 }).paths)
			.toEqual([])
		expect(getDecisionPaths(validated, { maxPaths: -1 }).status)
			.toBe('invalid')
		expect(getDecisionPaths(validated, { scope: ['missing'] }).status)
			.toBe('invalid')
		expect(getDecisionGraph(validated, 'bad' as never))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID' }] })
		expect(getDecisionPaths({} as ValidatedDecisionDefinition).status)
			.toBe('invalid')
		expect(getDecisionGraph({} as ValidatedDecisionDefinition, 'control-flow').success)
			.toBe(false)
	})
})

describe('effective condition table', () => {
	it('shares the always condition and does not wrap it in conjunctions', () => {
		const report = getDecisionPaths(handle())
		expect(report.conditions)
			.toEqual([
				{ kind: 'always' },
				{ kind: 'predicate', path: ['nodes', 'branch', 'cases', 0, 'condition'] },
				{ kind: 'not', operand: 1 },
				{ kind: 'predicate', path: ['nodes', 'branch', 'cases', 1, 'condition'] },
				{ kind: 'all', operands: [2, 3] },
				{ kind: 'not', operand: 3 },
				{ kind: 'all', operands: [2, 5] },
			])
		expect(report.paths.map(path => path.condition))
			.toEqual([1, 4, 6])
	})
	it('names malformed option records separately from malformed fields', () => {
		const validated = handle()
		expect(getDecisionPaths(validated, null as never).diagnostics)
			.toEqual([{ code: 'QUERY_INVALID', severity: 'error', path: [], message: 'Invalid path options' }])
		expect(getDecisionPaths(validated, { maxPaths: -1 }).diagnostics)
			.toEqual([{ code: 'QUERY_INVALID', severity: 'error', path: [], message: 'Invalid scope or path limit' }])
	})
})

describe('public path option validation', () => {
	it('rejects null, non-record options and runtime-invalid fields instead of treating them as defaults', () => {
		const validated = handle()
		for (const options of [null, false, [], { scope: null }, { maxPaths: null }, { maxPaths: 1.5 }, { maxPaths: Number.NaN }, { scope: ['defs', -1] }]) {
			expect(getDecisionPaths(validated, options as never))
				.toMatchObject({ status: 'invalid', paths: [], diagnostics: [{ code: 'QUERY_INVALID' }] })
		}
	})
})

describe('path query diagnostics and work limits', () => {
	it('reports complete, nonempty diagnostics for invalid scope and budget values', () => {
		const validated = handle()
		for (const options of [{ scope: 'bad' }, { scope: [0.5] }, { scope: [Infinity] }, { scope: [null] }, { maxPaths: -1 }, { scope: ['defs', 'none'] }]) {
			const report = getDecisionPaths(validated, options as never)
			expect(report)
				.toMatchObject({ status: 'invalid', paths: [], conditions: [], scope: [], diagnostics: [{ severity: 'error', code: 'QUERY_INVALID', path: [] }] })
			expect(report.diagnostics[0]!.message.length)
				.toBeGreaterThan(0)
		}
		const limited = getDecisionPaths(validated, { maxPaths: 0 })
		expect(limited)
			.toMatchObject({ status: 'incomplete', paths: [], diagnostics: [{ code: 'PATH_LIMIT', severity: 'error', path: [] }] })
		expect(limited.diagnostics[0]!.message.length)
			.toBeGreaterThan(0)
	})
	it('bounds exponential structural path enumeration even with a large requested path count', () => {
		const nodes: Record<string, DecisionDefinition['nodes'][string]> = {}
		for (let index = 0; index < 150; index++)
			nodes[String(index)] = { kind: 'branch', cases: [{ condition, then: String(index + 1) }], fallback: String(index + 1) }
		nodes['150'] = { kind: 'result', value: { input: 'x' } }
		const report = getDecisionPaths(handle({ ...definition, entry: '0', nodes }), { maxPaths: 100_000 })
		expect(report.status)
			.toBe('incomplete')
		expect(report.paths.length)
			.toBeGreaterThan(0)
		expect(report.paths.length)
			.toBeLessThan(100_000)
		expect(report.diagnostics)
			.toMatchObject([{ code: 'PATH_LIMIT' }])
		expect(report.paths[0]!.nodes)
			.toHaveLength(151)
	})
})

describe('source path and projection contracts', () => {
	it('accepts only dense paths of strings and nonnegative safe integer indices', () => {
		for (const path of [[], [''], ['defs', 'child', 'cases', 0], [Number.MAX_SAFE_INTEGER]]) {
			expect(validPath(path))
				.toBe(true)
		}
		const sparse: unknown[] = []
		sparse.length = 1
		const inherited = Array.from({ length: 1 })
		delete inherited[0]
		Object.setPrototypeOf(inherited, { 0: 'inherited' })
		for (const path of [null, {}, 'path', [false], [null], [undefined], [-1], [0.5], [Number.MAX_SAFE_INTEGER + 1], [Infinity], Array.from({ length: 1 })
			.fill(undefined), sparse, inherited]) {
			expect(validPath(path))
				.toBe(false)
		}
	})
	it('reports each distinct predicate at its declaration path across sequential decisions', () => {
		const source: DecisionDefinition = {
			inputs: { x: { type: 'boolean' }, y: { type: 'boolean' } },
			output: { type: 'boolean' },
			entry: 'first',
			nodes: {
				first: { kind: 'branch', cases: [{ condition, then: 'second' }], fallback: 'second' },
				second: { kind: 'branch', cases: [{ condition: { op: 'eq', args: [{ input: 'y' }, { type: 'boolean', value: true }] }, then: 'yes' }], fallback: 'no' },
				yes: { kind: 'result', value: { type: 'boolean', value: true } },
				no: { kind: 'result', value: { type: 'boolean', value: false } },
			},
		}
		const report = getDecisionPaths(handle(source))
		expect(report.diagnostics)
			.toEqual([])
		expect(report.conditions.filter(item => item.kind === 'predicate'))
			.toEqual([
				{ kind: 'predicate', path: ['nodes', 'first', 'cases', 0, 'condition'] },
				{ kind: 'predicate', path: ['nodes', 'second', 'cases', 0, 'condition'] },
			])
		for (const x of [true, false]) {
			for (const y of [true, false]) {
				const truth = (id: number): boolean => {
					const item = report.conditions[id]!
					switch (item.kind) {
						case 'always': return true
						case 'predicate': return item.path[1] === 'first' ? x : y
						case 'not': return !truth(item.operand)
						case 'all': return item.operands.every(truth)
					}
				}
				const matching = report.paths.filter(path => truth(path.condition))
				expect(matching.map(path => path.edges))
					.toEqual([[['entry'], x ? ['nodes', 'first', 'cases', 0, 'then'] : ['nodes', 'first', 'fallback'], y ? ['nodes', 'second', 'cases', 0, 'then'] : ['nodes', 'second', 'fallback']]])
				expect(matching[0]!.terminal)
					.toEqual(['nodes', y ? 'yes' : 'no'])
			}
		}
	})
	it('distinguishes unknown queries from unvalidated handles', () => {
		const forged = {} as ValidatedDecisionDefinition
		expect(getDecisionGraph(forged, 'control-flow'))
			.toEqual({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Graph inspection requires a validated definition' }] })
		expect(getDecisionPaths(forged).diagnostics)
			.toEqual([{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Path inspection requires a validated definition' }])
		expect(getDecisionGraph(handle(), 'invalid' as never))
			.toEqual({ success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: [], message: 'Unknown graph projection' }] })
	})
})
