import type { ExpressionNode } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression, getExpressionComparisons } from './definition'
import { evaluateExpression } from './evaluation'

// 比較的位置和比較兩邊的值（邊界覆蓋用，D328；見 docs/expression/README.md 的「比較的位置和比較兩邊的值」）。
const money = (value: string): ExpressionNode => ({ literal: { type: 'money', currency: 'TWD', value } })
const definition = {
	nouns: {
		items: { type: { type: 'list', fields: { unitPrice: { type: 'money', currency: 'TWD', scale: 2 }, status: { type: 'enum', values: ['IN_PROGRESS', 'PAID'] } } } },
		subtotal: { type: { type: 'money', currency: 'TWD', scale: 2 } },
		rate: { type: { type: 'decimal', scale: 3 } },
		member: { type: { type: 'boolean' } },
	},
	formulas: {
		shipping: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'if', condition: { op: 'gte', args: [{ noun: 'subtotal' }, money('1000')] }, then: money('0'), else: money('80') } },
		paid: { type: { type: 'money', currency: 'TWD', scale: 2 }, expression: { op: 'sum', list: 'items', of: { field: 'unitPrice' }, where: { op: 'eq', args: [{ field: 'status' }, { literal: { type: 'enum', value: 'PAID' } }] } } },
	},
	predicates: {
		discounted: { predicate: { op: 'any', args: [{ op: 'eq', args: [{ noun: 'member' }, { literal: { type: 'boolean', value: true } }] }, { op: 'lt', args: [{ noun: 'rate' }, { literal: { type: 'decimal', value: '0.5' } }] }] } },
		cheap: { predicate: { op: 'neq', args: [{ formula: 'shipping' }, money('0')] } },
	},
}
function valid() {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

describe('comparison positions', () => {
	it('lists every comparison with its operand kind, lattice scale and whether it runs per list item', () => {
		expect(getExpressionComparisons(valid()))
			.toEqual([
				{ path: ['formulas', 'paid', 'expression', 'where'], operator: 'eq', operand: 'enum', perItem: true },
				{ path: ['formulas', 'shipping', 'expression', 'condition'], operator: 'gte', operand: 'number', scale: 2, perItem: false },
				{ path: ['predicates', 'cheap', 'predicate'], operator: 'neq', operand: 'number', scale: 0, perItem: false },
				{ path: ['predicates', 'discounted', 'predicate', 'args', 0], operator: 'eq', operand: 'boolean', perItem: false },
				{ path: ['predicates', 'discounted', 'predicate', 'args', 1], operator: 'lt', operand: 'number', scale: 3, perItem: false },
			])
		expect(Object.isFrozen(getExpressionComparisons(valid())))
			.toBe(true)
		expect(getExpressionComparisons({ definition } as never))
			.toBeUndefined()
	})

	it('returns both sides of every comparison it evaluates, in evaluation order', () => {
		const result = evaluateExpression(valid(), { items: [{ unitPrice: '10.50', status: 'PAID' }, { unitPrice: '3', status: 'IN_PROGRESS' }], subtotal: '1000.00', rate: '0.500', member: true }, { comparisons: true })
		expect(result)
			.toMatchObject({ success: true, formulas: { shipping: { status: 'value', value: { value: '0' } }, paid: { status: 'value', value: { value: '10.50' } } } })
		// any 在第一個成立時停下，第二個比較沒有算到，不列出。
		expect(result.success && result.comparisons)
			.toEqual([
				{ path: ['formulas', 'shipping', 'expression', 'condition'], operator: 'gte', left: '1000', right: '1000', result: true },
				{ path: ['formulas', 'paid', 'expression', 'where'], operator: 'eq', left: 'PAID', right: 'PAID', result: true, item: 0 },
				{ path: ['formulas', 'paid', 'expression', 'where'], operator: 'eq', left: 'IN_PROGRESS', right: 'PAID', result: false, item: 1 },
				{ path: ['predicates', 'discounted', 'predicate', 'args', 0], operator: 'eq', left: true, right: true, result: true },
				{ path: ['predicates', 'cheap', 'predicate'], operator: 'neq', left: '0', right: '0', result: false },
			])
		const other = evaluateExpression(valid(), { items: [], subtotal: '999.99', rate: '0.49', member: false }, { predicates: ['discounted'], formulas: [], comparisons: true })
		expect(other.success && other.comparisons)
			.toEqual([
				{ path: ['predicates', 'discounted', 'predicate', 'args', 0], operator: 'eq', left: false, right: true, result: false },
				{ path: ['predicates', 'discounted', 'predicate', 'args', 1], operator: 'lt', left: '0.49', right: '0.5', result: true },
			])
	})

	it('leaves comparisons out unless they are requested', () => {
		const inputs = { items: [], subtotal: '1', rate: '0', member: true }
		expect(evaluateExpression(valid(), inputs))
			.not.toHaveProperty('comparisons')
		expect(evaluateExpression(valid(), inputs, { comparisons: false }))
			.not.toHaveProperty('comparisons')
	})

	it('lists comparisons in document order, with indices compared as numbers', () => {
		// 12 個比較：字串排序會變成 0、1、10、11、2……，文件順序是 0 到 11；包在 if 條件裡的比較排在外層的比較之後。
		const comparisons = Array.from({ length: 12 }, (_, index) => ({ op: 'gt', args: [{ noun: 'rate' }, { literal: { type: 'decimal', value: String(index) } }] }))
		const nested = { op: 'eq', args: [{ op: 'if', condition: { op: 'lt', args: [{ noun: 'rate' }, { literal: { type: 'decimal', value: '1' } }] }, then: { noun: 'rate' }, else: { noun: 'rate' } }, { noun: 'rate' }] }
		const result = defineExpression({ nouns: { rate: { type: { type: 'decimal', scale: 3 } } }, predicates: { all: { predicate: { op: 'all', args: [...comparisons, nested] } } } })
		if (!result.valid)
			throw new Error(JSON.stringify(result.diagnostics))
		expect(getExpressionComparisons(result.data)!.map(site => site.path.slice(4)
			.join('.')))
			.toEqual([...Array.from({ length: 12 }, (_, index) => String(index)), '12', '12.args.0.condition'])
	})
})
