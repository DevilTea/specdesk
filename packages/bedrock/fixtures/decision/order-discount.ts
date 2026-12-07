import type { DecisionDefinition } from '../../src/decision/types'

export const orderDiscount = {
	inputs: {
		total: { type: 'number' },
		member: { type: 'boolean' },
	},
	constraints: [
		{ op: 'gte', args: [{ input: 'total' }, { type: 'integer', value: '0' }] },
	],
	output: { type: 'record', fields: { rate: { type: 'number' }, eligible: { type: 'boolean' } } },
	defs: {
		eligible: {
			inputs: { member: { type: 'boolean' } },
			output: { type: 'boolean' },
			entry: 'return',
			nodes: { return: { kind: 'result', value: { input: 'member' } } },
		},
	},
	bindings: { eligible: { op: 'call', decision: 'eligible', args: { member: { input: 'member' } } } },
	entry: 'discount',
	nodes: {
		discount: {
			kind: 'branch',
			cases: [
				{ condition: { op: 'all', args: [
					{ op: 'eq', args: [{ binding: 'eligible' }, { type: 'boolean', value: true }] },
					{ op: 'gte', args: [{ input: 'total' }, { type: 'integer', value: '1000' }] },
				] }, then: 'preferred' },
			],
			fallback: 'regular',
		},
		preferred: { kind: 'result', value: { record: { rate: { type: 'number', value: '0.1' }, eligible: { binding: 'eligible' } } } },
		regular: { kind: 'result', value: { record: { rate: { type: 'integer', value: '0' }, eligible: { binding: 'eligible' } } } },
	},
	assertions: {
		nonNegative: { kind: 'forall', assert: { op: 'gte', args: [
			{ field: 'rate', of: { result: true } },
			{ type: 'integer', value: '0' },
		] } },
	},
} as const satisfies DecisionDefinition
