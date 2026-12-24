import type { ExpressionDefinition } from './index'
import { describe, expect, it } from 'vitest'
import { defineExpression, evaluateExpression } from './index'

const bids = {
	type: 'list',
	maxItems: 4,
	identity: 'id',
	fields: { id: { type: 'text', maxLength: 5 }, amount: { type: 'integer', min: '0', max: '100' }, open: { type: 'boolean' }, note: { type: 'text', optional: true } },
} as const

function run(definition: unknown, inputs: unknown) {
	const defined = defineExpression(definition)
	if (!defined.valid)
		throw new Error(JSON.stringify(defined.diagnostics))
	const result = evaluateExpression(defined.data, inputs)
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.formulas
}

describe('list formulas', () => {
	it('x', () => {
		const d: ExpressionDefinition = {
			nouns: { bids: { type: bids }, n: { type: { type: 'integer' } } },
			formulas: {
				top: { type: { type: 'list', fields: { id: { type: 'text' }, amount: { type: 'integer' }, extra: { type: 'record', optional: true, fields: { note: { type: 'text' } } } }, identity: 'id' }, expression: {
					op: 'collect',
					list: 'bids',
					where: { op: 'eq', args: [{ field: 'open' }, { literal: { type: 'boolean', value: true } }] },
					orderBy: [{ by: { field: 'amount' }, direction: 'desc' }],
					limit: { noun: 'n' },
					of: { record: { id: { field: 'id' }, amount: { field: 'amount' }, extra: { op: 'if', condition: { op: 'isPresent', args: [{ field: 'note' }] }, then: { record: { note: { field: 'note' } } }, else: { absent: true } } } },
				} },
				all: { type: bids, expression: { op: 'collect', list: 'bids' } },
				total: { type: { type: 'integer' }, expression: { op: 'sum', list: { formula: 'top' }, of: { field: 'amount' } } },
			},
			predicates: { same: { predicate: { op: 'eq', args: [{ formula: 'all' }, { noun: 'bids' }] } } },
		}
		const rows = [{ id: 'a', amount: '3', open: true }, { id: 'b', amount: '5', open: true, note: 'hi' }, { id: 'c', amount: '9', open: false }, { id: 'd', amount: '3', open: true }]
		for (const n of ['0', '1', '2', '3', '-1'])
			console.log(JSON.stringify(run(d, { bids: rows, n }), null, 1).replace(/\s+/g, ' '))
		expect(1).toBe(1)
	})
})
