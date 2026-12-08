import type { DecisionDefinition, DecisionLiteral, DecisionNode, DecisionPredicate, ValidatedDecisionDefinition } from './index'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { EvaluationLimit } from './finite-inputs'
import { analyzeDecision, defineDecision, evaluateDecision, optimizeDecision } from './index'
import * as transformation from './transformation-common'

const b = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const n = (value: string): DecisionLiteral => ({ type: 'number', value })
const eq = (input: string, value: boolean): DecisionPredicate => ({ op: 'eq', args: [{ input }, b(value)] })
const bool = { type: 'boolean' } as const
function valid(d: DecisionDefinition) {
	const result = defineDecision(d)
	if (!result.valid)
		throw new Error(JSON.stringify(result))
	return result.data
}
describe('conservative optimization', () => {
	it('prunes unreachable and constant branches, merges exact results and keeps ordered shadowing', () => {
		const source: DecisionDefinition = {
			inputs: { x: bool, y: bool },
			output: { type: 'number' },
			entry: 'start',
			nodes: {
				start: { kind: 'branch', cases: [
					{ condition: { op: 'eq', args: [n('99999999999999999999'), n('99999999999999999998')] }, then: 'dead' },
					{ condition: eq('x', true), then: 'same' },
					{ condition: eq('y', true), then: 'different' },
					{ condition: { op: 'not', args: [{ op: 'any', args: [] }] }, then: 'alias' },
					{ condition: eq('y', false), then: 'dead' },
				], fallback: 'dead' },
				same: { kind: 'result', value: n('1.00') },
				alias: { kind: 'result', value: n('1.00') },
				different: { kind: 'result', value: { type: 'integer', value: '1' } },
				dead: { kind: 'result', value: n('99') },
				unreachable: { kind: 'result', value: n('2') },
			},
			assertions: { a: { kind: 'forall', assert: { op: 'eq', args: [{ result: true }, n('1')] } } },
		}
		const original = valid(source)
		const optimized = optimizeDecision(original)
		if (optimized.status !== 'complete')
			throw new Error(JSON.stringify(optimized))
		expect(optimized.stats)
			.toEqual({ beforeNodes: 6, afterNodes: 3 })
		expect(optimized.data.definition.assertions)
			.toEqual(source.assertions)
		expect(optimized.data.definition.nodes).not.toHaveProperty('dead')
		expect(optimized.data.definition.nodes).not.toHaveProperty('unreachable')
		for (const x of [true, false]) {
			for (const y of [true, false]) {
				const actual = evaluateDecision(optimized.data, { x: b(x), y: b(y) })
				expect(actual)
					.toMatchObject({ success: true, output: !x && y ? { type: 'integer', value: '1' } : n('1.00') })
			}
		}
		expect(optimized.provenance.sources)
			.toContainEqual({ path: ['nodes', 'alias'], invocationPath: [] })
		expect(optimized.provenance.sources)
			.toContainEqual({ path: ['nodes', 'same'], invocationPath: [] })
		expect(analyzeDecision(optimized.data, { kind: 'assertion', targets: [{ path: ['assertions', 'a'], invocationPath: [] }] }).results[0])
			.toMatchObject({ verdict: 'satisfied' })
	})
	it('collapses redundant branches and merges equivalent subgraphs without destroying shared DAG edges', () => {
		const source: DecisionDefinition = { inputs: { x: bool }, output: bool, entry: 'start', nodes: {
			start: { kind: 'branch', cases: [{ condition: eq('x', true), then: 'a' }], fallback: 'b' },
			a: { kind: 'branch', cases: [{ condition: eq('x', false), then: 'yes' }], fallback: 'no' },
			b: { kind: 'branch', cases: [{ condition: eq('x', false), then: 'yes' }], fallback: 'no' },
			yes: { kind: 'result', value: b(true) },
			no: { kind: 'result', value: b(false) },
		} }
		const result = optimizeDecision(valid(source))
		if (result.status !== 'complete')
			throw new Error(JSON.stringify(result))
		expect(result.stats)
			.toEqual({ beforeNodes: 5, afterNodes: 3 })
		expect(result.provenance.nodes[result.data.definition.entry]!.map(index => result.provenance.sources[index]!.path.at(-1))
			.sort())
			.toEqual(['a', 'b', 'start'])
		expect(evaluateDecision(result.data, { x: b(false) }))
			.toMatchObject({ success: true, output: b(true) })
	})
	it('rejects composition and forged handles', () => {
		const d: DecisionDefinition = { inputs: {}, output: bool, entry: 'end', nodes: { end: { kind: 'result', value: b(true) } } }
		const composed = valid({ ...d, defs: { child: d } })
		expect(optimizeDecision(composed))
			.toMatchObject({ status: 'unsupported' })
		expect(optimizeDecision({ ...composed } as ValidatedDecisionDefinition))
			.toMatchObject({ status: 'invalid' })
	})
	it('explains why composition and forged handles are not optimized', () => {
		const d: DecisionDefinition = { inputs: {}, output: bool, entry: 'end', nodes: { end: { kind: 'result', value: b(true) } } }
		const composed = valid({ ...d, defs: { child: d } })
		expect(optimizeDecision(composed))
			.toEqual({ status: 'unsupported', reason: 'Optimize a call-free definition; flatten composition first' })
		expect(optimizeDecision({ ...composed } as ValidatedDecisionDefinition))
			.toEqual({ status: 'invalid', reason: 'Optimization requires a validated definition' })
	})
	it('preserves independent truth tables on generated DAGs and never increases node count', () => {
		const rule = fc.record({ condition: fc.constantFrom('x', 'y', 'true', 'false'), then: fc.nat(7), fallback: fc.nat(7) })
		fc.assert(fc.property(fc.array(rule, { minLength: 5, maxLength: 5 }), (rules) => {
			const nodes: Record<string, DecisionNode> = { yes: { kind: 'result', value: b(true) }, no: { kind: 'result', value: b(false) } }
			for (let j = 4; j >= 0; j--) {
				const r = rules[j]!
				const targets = ['yes', 'no', ...Array.from({ length: 4 - j }, (_, index) => `n${j + index + 1}`)]
				const predicate: DecisionPredicate = r.condition === 'true' || r.condition === 'false' ? { op: r.condition === 'true' ? 'all' : 'any', args: [] } : eq(r.condition, true)
				nodes[`n${j}`] = { kind: 'branch', cases: [{ condition: predicate, then: targets[r.then % targets.length]! }], fallback: targets[r.fallback % targets.length]! }
			}
			const original = valid({ inputs: { x: bool, y: bool }, output: bool, entry: 'n0', nodes })
			const result = optimizeDecision(original)
			if (result.status !== 'complete')
				throw new Error(JSON.stringify(result))
			expect(result.stats.afterNodes)
				.toBeLessThanOrEqual(result.stats.beforeNodes)
			for (const x of [false, true]) {
				for (const y of [false, true]) {
					let index = 0
					let outcome: boolean | undefined
					while (outcome === undefined) {
						const r = rules[index]!
						const matches = r.condition === 'true' || (r.condition === 'x' ? x : r.condition === 'y' && y)
						const target = (matches ? r.then : r.fallback) % (6 - index)
						if (target < 2)
							outcome = target === 0
						else
							index += target - 1
					}
					expect(evaluateDecision(result.data, { x: b(x), y: b(y) }))
						.toMatchObject({ success: true, output: b(outcome) })
				}
			}
		}), { numRuns: 100 })
	}, 30000)
})

describe('constant-folding boundaries', () => {
	it('preserves unknown membership and negation while folding only decisive junctions', () => {
		const membership: DecisionPredicate = { op: 'in', args: [{ input: 'x' }, [b(true)]] }
		const unknownNegation: DecisionPredicate = { op: 'not', args: [membership] }
		const unknownAll: DecisionPredicate = { op: 'all', args: [eq('y', true), { op: 'all', args: [] }] }
		const unknownAny: DecisionPredicate = { op: 'any', args: [eq('y', false), { op: 'any', args: [] }] }
		const d: DecisionDefinition = {
			inputs: { x: bool, y: bool },
			output: { type: 'number' },
			entry: 'check',
			nodes: {
				check: {
					kind: 'branch',
					cases: [
						{ condition: { op: 'all', args: [membership, { op: 'any', args: [] }] }, then: 'dead' },
						{ condition: { op: 'in', args: [n('1.000'), [n('1.001'), n('2')]] }, then: 'dead' },
						{ condition: unknownNegation, then: 'negative' },
						{ condition: unknownAll, then: 'positive' },
						{ condition: unknownAny, then: 'fallback' },
						{ condition: { op: 'any', args: [membership, { op: 'in', args: [n('1.000'), [n('1')]] }] }, then: 'fallback' },
						{ condition: { op: 'all', args: [] }, then: 'dead' },
					],
					fallback: 'dead',
				},
				dead: { kind: 'result', value: n('99') },
				negative: { kind: 'result', value: n('-1') },
				positive: { kind: 'result', value: n('1.00') },
				fallback: { kind: 'result', value: n('1.0') },
			},
		}
		const original = valid(d)
		const optimized = optimizeDecision(original)
		if (optimized.status !== 'complete')
			throw new Error(JSON.stringify(optimized))
		expect(optimized.data.definition.nodes)
			.toEqual({
				check: { kind: 'branch', cases: [{ condition: unknownNegation, then: 'negative' }, { condition: unknownAll, then: 'positive' }], fallback: 'fallback' },
				negative: d.nodes.negative,
				positive: d.nodes.positive,
				fallback: d.nodes.fallback,
			})
		for (const x of [false, true]) {
			for (const y of [false, true]) {
				const output = !x ? n('-1') : y ? n('1.00') : n('1.0')
				for (const data of [original, optimized.data]) {
					expect(evaluateDecision(data, { x: b(x), y: b(y) }))
						.toMatchObject({ success: true, output })
				}
			}
		}
	})
})

it('does not fold membership with a literal subject and input-dependent choices', () => {
	const membership: DecisionPredicate = { op: 'in', args: [b(true), [b(false), { input: 'x' }]] }
	const original = valid({
		inputs: { x: bool },
		output: bool,
		entry: 'start',
		nodes: {
			start: { kind: 'branch', cases: [{ condition: membership, then: 'yes' }], fallback: 'no' },
			yes: { kind: 'result', value: b(true) },
			no: { kind: 'result', value: b(false) },
		},
	})
	const optimized = optimizeDecision(original)
	if (optimized.status !== 'complete')
		throw new Error(JSON.stringify(optimized))
	expect(optimized.data.definition.nodes.start)
		.toEqual(original.definition.nodes.start)
	for (const x of [true, false]) {
		expect(evaluateDecision(optimized.data, { x: b(x) }))
			.toMatchObject({ success: true, output: b(x) })
	}
})

it('handles resource exhaustion without masking unexpected invariant failures', () => {
	const original = valid({ inputs: {}, output: bool, entry: 'end', nodes: { end: { kind: 'result', value: b(true) } } })
	const proof = vi.spyOn(transformation, 'verifyTransformationCandidate')
	try {
		for (const error of [new EvaluationLimit('budget exhausted'), new RangeError('stack limit')]) {
			proof.mockImplementation(() => {
				throw error
			})
			expect(optimizeDecision(original))
				.toEqual({ status: 'incomplete', reason: error.message })
		}
		const fault = new Error('unexpected proof fault')
		proof.mockImplementation(() => {
			throw fault
		})
		expect(() => optimizeDecision(original))
			.toThrow(fault)
	}
	finally {
		proof.mockRestore()
	}
})
