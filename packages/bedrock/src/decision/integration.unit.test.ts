import type { DecisionDefinition, DecisionExpression, DecisionLiteral, DecisionPredicate } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { analyzeDecision, defineDecision, evaluateDecision, getDecisionPaths, traceDecision } from './index'

const number = (value: number): DecisionLiteral => ({ type: 'number', value: String(value) })
const integer = (value: number): DecisionLiteral => ({ type: 'integer', value: String(value) })
const tag = (value: string): DecisionLiteral => ({ type: 'enum', value })
const input = (name: string): DecisionExpression => ({ input: name })
const eq = (left: DecisionExpression, right: DecisionExpression): DecisionPredicate => ({ op: 'eq', args: [left, right] })
const xs = [-1, 0, 0.5, 1]
const tags = ['a', 'b']
const narrow: DecisionDefinition = {
	inputs: { x: { type: 'integer' } },
	output: { type: 'integer' },
	entry: 'value',
	nodes: { value: { kind: 'result', value: input('x') } },
}

describe('mixed-domain end-to-end differential verification', () => {
	it('agrees with a finite independent numeric/enum oracle through composition and assertions', () => {
		fc.assert(fc.property(fc.constantFrom('lt', 'lte', 'gt', 'gte'), fc.constantFrom(...xs), fc.constantFrom(...tags), fc.constantFrom(-1, 0, 1), (op, threshold, wanted, fallback) => {
			const definition: DecisionDefinition = {
				inputs: { x: { type: 'number' }, tag: { type: 'enum', values: tags } },
				constraints: [{ op: 'in', args: [input('x'), xs.map(number)] }],
				output: { type: 'integer' },
				defs: { narrow },
				entry: 'select',
				nodes: {
					select: {
						kind: 'branch',
						cases: [{ condition: { op: 'all', args: [
							eq(input('tag'), tag(wanted)),
							{ op, args: [input('x'), number(threshold)] },
						] }, then: 'selected' }],
						fallback: 'fallback',
					},
					selected: { kind: 'result', value: { op: 'call', decision: 'narrow', args: { x: input('x') } } },
					fallback: { kind: 'result', value: integer(fallback) },
				},
				assertions: {
					nonnegative: { kind: 'forall', assert: { op: 'gte', args: [{ result: true }, integer(0)] } },
					hasOne: { kind: 'exists', assert: eq({ result: true }, integer(1)) },
				},
			}
			const rows = xs.flatMap(x => tags.map((tag) => {
				const comparison = op === 'lt' ? x < threshold : op === 'lte' ? x <= threshold : op === 'gt' ? x > threshold : x >= threshold
				const selected = tag === wanted && comparison
				return { x, tag, selected, output: selected ? x : fallback }
			}))
			const invalid = rows.some(row => !Number.isInteger(row.output))
			const validated = defineDecision(definition)
			expect(validated.status)
				.toBe(invalid ? 'invalid' : 'valid')
			if (!validated.valid) {
				expect(validated.diagnostics)
					.toContainEqual(expect.objectContaining({ code: 'DECISION_NOT_TOTAL', details: expect.objectContaining({ witness: { inputs: { x: number(0.5), tag: tag(wanted) } } }) }))
				return
			}
			const handle = validated.data
			expect(getDecisionPaths(handle).paths)
				.toHaveLength(2)
			for (const row of rows) {
				const inputs = { x: number(row.x), tag: tag(row.tag) }
				const result = evaluateDecision(handle, inputs)
				expect(result.success)
					.toBe(true)
				if (result.success && result.output.type !== 'record') {
					expect(Number(result.output.value))
						.toBe(row.output)
					expect(result.terminal.path)
						.toEqual(['nodes', row.selected ? 'selected' : 'fallback'])
				}
				expect(traceDecision(handle, inputs).result)
					.toEqual(result)
			}
			const report = analyzeDecision(handle, { kind: 'assertion', targets: [
				{ path: ['assertions', 'nonnegative'], invocationPath: [] },
				{ path: ['assertions', 'hasOne'], invocationPath: [] },
			] })
			expect(report.status, JSON.stringify(report))
				.toBe('complete')
			expect(report.results.map(result => result.verdict))
				.toEqual([
					rows.every(row => row.output >= 0) ? 'satisfied' : 'violated',
					rows.some(row => row.output === 1) ? 'satisfied' : 'violated',
				])
		}), { numRuns: 64, seed: 20261206 })
	})
})
