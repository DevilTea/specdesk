import type { DecisionDefinition, DecisionLiteral, ValidatedDecisionDefinition } from './index'
import { describe, expect, it } from 'vitest'
import { defineDecision, evaluateDecision, flattenDecision } from './index'

function valid(d: DecisionDefinition) {
	const result = defineDecision(d)
	if (!result.valid)
		throw new Error(JSON.stringify(result))
	return result.data
}
const b = (value: boolean): DecisionLiteral => ({ type: 'boolean', value })
const n = (value: string): DecisionLiteral => ({ type: 'number', value })
describe('flattenDefinition public contract', () => {
	it('dispatches finite inputs and rejects forged snapshots', () => {
		const graph = valid({ inputs: { x: { type: 'boolean' } }, output: { type: 'boolean' }, entry: 'end', nodes: { end: { kind: 'result', value: { input: 'x' } } } })
		const flat = flattenDecision(graph)
		expect(flat)
			.toMatchObject({ status: 'complete', method: 'finite' })
		if (flat.status === 'complete') {
			expect(flat.data).not.toBe(graph)
			expect(evaluateDecision(flat.data, { x: b(false) }))
				.toMatchObject({ success: true, output: b(false) })
		}
		expect(flattenDecision({ ...graph } as ValidatedDecisionDefinition))
			.toMatchObject({ status: 'invalid' })
	})
	it('explains a forged snapshot', () => {
		const graph = valid({ inputs: {}, output: { type: 'boolean' }, entry: 'end', nodes: { end: { kind: 'result', value: b(true) } } })
		expect(flattenDecision({ ...graph } as ValidatedDecisionDefinition))
			.toEqual({ status: 'invalid', reason: 'Flattening requires a validated definition' })
	})
	it('uses symbolic specialization for numeric inputs and preserves lexical shadowing, projections and root constraints', () => {
		const domain = { type: 'number' } as const
		const identity: DecisionDefinition = { inputs: { x: domain }, output: domain, entry: 'end', nodes: { end: { kind: 'result', value: { input: 'x' } } } }
		const inner: DecisionDefinition = { ...identity, output: { type: 'record', fields: { x: domain } }, defs: { leaf: identity }, nodes: { end: { kind: 'result', value: { record: { x: { op: 'call', decision: 'leaf', args: { x: { input: 'x' } } } } } } } }
		const root: DecisionDefinition = { ...identity, defs: { leaf: { ...identity, nodes: { end: { kind: 'result', value: n('99') } } }, inner }, bindings: { r: { op: 'call', decision: 'inner', args: { x: { input: 'x' } } } }, constraints: [{ op: 'not', args: [{ op: 'in', args: [{ field: 'x', of: { binding: 'r' } }, [n('0'), n('1')]] }] }], nodes: { end: { kind: 'result', value: { field: 'x', of: { binding: 'r' } } } } }
		const original = valid(root)
		const flat = flattenDecision(original)
		if (flat.status !== 'complete')
			throw new Error(JSON.stringify(flat))
		expect(flat.method)
			.toBe('symbolic')
		expect(flat.data.definition.defs)
			.toBeUndefined()
		expect(flat.data.definition.bindings)
			.toBeUndefined()
		for (const value of ['0.0', '1.00', '2.00', '-0.001', '99999999999999999999999.001']) {
			const before = evaluateDecision(original, { x: n(value) })
			const after = evaluateDecision(flat.data, { x: n(value) })
			expect(after.success)
				.toBe(before.success)
			if (after.success && before.success) {
				expect(after.output)
					.toEqual(before.output)
			}
		}
	})
})
