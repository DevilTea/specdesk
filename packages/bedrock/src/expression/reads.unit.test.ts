import type { ExpressionNode } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression } from './definition'
import { evaluateExpression } from './evaluation'

// 每個公式、Predicate 的本體實際讀到的公式和 Predicate（見 docs/expression/README.md 的 `reads`）：只記錄，不改變求值的結果。
const money = (value: string): ExpressionNode => ({ literal: { type: 'money', currency: 'TWD', value } })
const definition = {
	nouns: {
		coupon: { type: { type: 'money', currency: 'TWD', scale: 0 } },
		member: { type: { type: 'boolean' } },
	},
	formulas: {
		codFee: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'add', args: [{ noun: 'coupon' }, money('999')] } },
		fee: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'coupon' }, money('100')] }, then: money('0'), else: { formula: 'codFee' } } },
		doubled: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'add', args: [{ formula: 'fee' }, { formula: 'fee' }] } },
	},
	predicates: {
		free: { predicate: { op: 'eq', args: [{ formula: 'fee' }, money('0')] } },
		either: { predicate: { op: 'any', args: [{ op: 'eq', args: [{ noun: 'member' }, { literal: { type: 'boolean', value: true } }] }, { predicate: 'free' }] } },
	},
}
function valid() {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

describe('reads of an evaluation', () => {
	it('lists only the references an evaluation actually reads: not the branch an if does not take, nor what any short-circuits', () => {
		// coupon 200：fee 走 then，沒有讀 codFee（codFee 照樣先算好，但不算 fee 讀到）；member 成立，either 沒有讀 free。free 是 either 的依賴，照樣先算好，
		// 它的本體讀到 fee 照樣列出：某一項實際經過哪些定義，要從它沿著 from → to 走（either 走不到 free）。
		const taken = evaluateExpression(valid(), { coupon: '200', member: true }, { formulas: ['doubled'], predicates: ['either'], reads: true })
		expect(taken)
			.toMatchObject({ success: true, formulas: { doubled: { status: 'value', value: { value: '0' } } }, predicates: { either: { status: 'value', value: true } } })
		expect(taken.success && taken.reads)
			.toEqual([{ from: { kind: 'formula', name: 'doubled' }, to: { kind: 'formula', name: 'fee' } }, { from: { kind: 'predicate', name: 'free' }, to: { kind: 'formula', name: 'fee' } }])
		// coupon 50：fee 走 else，讀 codFee；member 不成立，either 讀 free，free 讀 fee。同一組只列一次。
		const other = evaluateExpression(valid(), { coupon: '50', member: false }, { formulas: ['doubled'], predicates: ['either'], reads: true })
		expect(other.success && other.reads)
			.toEqual(expect.arrayContaining([
				{ from: { kind: 'formula', name: 'fee' }, to: { kind: 'formula', name: 'codFee' } },
				{ from: { kind: 'formula', name: 'doubled' }, to: { kind: 'formula', name: 'fee' } },
				{ from: { kind: 'predicate', name: 'either' }, to: { kind: 'predicate', name: 'free' } },
				{ from: { kind: 'predicate', name: 'free' }, to: { kind: 'formula', name: 'fee' } },
			]))
		expect(other.success && other.reads)
			.toHaveLength(4)
	})

	it('does not change the results, and leaves reads out unless asked', () => {
		const inputs = { coupon: '50', member: false }
		const plain = evaluateExpression(valid(), inputs)
		const recorded = evaluateExpression(valid(), inputs, { reads: true })
		expect(plain)
			.not
			.toHaveProperty('reads')
		const { reads, ...rest } = recorded as Extract<typeof recorded, { success: true }>
		expect(reads!.length)
			.toBeGreaterThan(0)
		expect(rest)
			.toEqual(plain)
	})
})
