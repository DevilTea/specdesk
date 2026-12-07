import type { Definition, Literal, ValidatedDefinition } from './index'
import { describe, expect, it } from 'vitest'
import { createDefinition, evaluate, flattenDefinition } from './index'

function valid(d: Definition) {
	const result = createDefinition(d)
	if (!result.valid)
		throw new Error(JSON.stringify(result))
	return result.data
}
const b = (value: boolean): Literal => ({ type: 'boolean', value })
const n = (value: string): Literal => ({ type: 'number', value })
describe('flattenDefinition public contract', () => {
	it('dispatches finite inputs and rejects forged snapshots', () => {
		const graph = valid({ inputs: { x: { type: 'boolean' } }, output: { type: 'boolean' }, entry: 'end', nodes: { end: { kind: 'result', value: { input: 'x' } } } })
		const flat = flattenDefinition(graph)
		expect(flat)
			.toMatchObject({ status: 'complete', method: 'finite' })
		if (flat.status === 'complete') {
			expect(flat.data).not.toBe(graph)
			expect(evaluate(flat.data, { x: b(false) }))
				.toMatchObject({ success: true, output: b(false) })
		}
		expect(flattenDefinition({ ...graph } as ValidatedDefinition))
			.toMatchObject({ status: 'invalid' })
	})
	it('uses symbolic specialization for numeric inputs and preserves lexical shadowing, projections and root constraints', () => {
		const domain = { type: 'number' } as const
		const identity: Definition = { inputs: { x: domain }, output: domain, entry: 'end', nodes: { end: { kind: 'result', value: { input: 'x' } } } }
		const inner: Definition = { ...identity, output: { type: 'record', fields: { x: domain } }, defs: { leaf: identity }, nodes: { end: { kind: 'result', value: { record: { x: { op: 'call', decision: 'leaf', args: { x: { input: 'x' } } } } } } } }
		const root: Definition = { ...identity, defs: { leaf: { ...identity, nodes: { end: { kind: 'result', value: n('99') } } }, inner }, bindings: { r: { op: 'call', decision: 'inner', args: { x: { input: 'x' } } } }, constraints: [{ op: 'not', args: [{ op: 'in', args: [{ field: 'x', of: { binding: 'r' } }, [n('0'), n('1')]] }] }], nodes: { end: { kind: 'result', value: { field: 'x', of: { binding: 'r' } } } } }
		const original = valid(root)
		const flat = flattenDefinition(original)
		if (flat.status !== 'complete')
			throw new Error(JSON.stringify(flat))
		expect(flat.method)
			.toBe('symbolic')
		expect(flat.data.definition.defs)
			.toBeUndefined()
		expect(flat.data.definition.bindings)
			.toBeUndefined()
		for (const value of ['0.0', '1.00', '2.00', '-0.001', '99999999999999999999999.001']) {
			const before = evaluate(original, { x: n(value) })
			const after = evaluate(flat.data, { x: n(value) })
			expect(after.success)
				.toBe(before.success)
			if (after.success && before.success) {
				expect(after.output)
					.toEqual(before.output)
			}
		}
	})
})
