import type { ExpressionNode } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression } from './definition'
import { evaluateExpression } from './evaluation'
import { evaluateExpressionProperty } from './recorded'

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

describe('reads of the followUp of a property', () => {
	const integer = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
	const total = { type: 'integer', min: '0', max: '99' } as const
	/** `paid` 走 `if` 的一邊；`log` 用 `edit` 加一筆 record，值來自 `charge` 的一個欄位；`left` 不讀定義。 */
	const result = defineExpression({
		nouns: {
			member: { type: { type: 'boolean' } },
			count: { type: total },
			paid: { type: total },
			left: { type: total },
			log: { type: { type: 'list', fields: { amount: total, big: { type: 'boolean' } } } },
		},
		formulas: {
			price: { type: total, expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'count' }, integer('5')] }, then: integer('50'), else: { formula: 'small' } } },
			small: { type: total, expression: integer('10') },
			memberPrice: { type: total, expression: integer('1') },
			charge: { type: { type: 'record', fields: { amount: total } }, expression: { record: { amount: { formula: 'price' } } } },
		},
		predicates: { isMember: { predicate: { op: 'eq', args: [{ noun: 'member' }, { literal: { type: 'boolean', value: true } }] } } },
		properties: { buy: {
			followUp: {
				paid: { op: 'if', condition: { predicate: 'isMember' }, then: { formula: 'memberPrice' }, else: { formula: 'price' } },
				left: { op: 'add', args: [{ noun: 'left' }, integer('1')] },
				log: { edit: { add: [{ record: { amount: { formula: 'charge', follow: ['amount'] }, big: { literal: { type: 'boolean', value: false } } } }] } },
			},
			holds: { op: 'gte', args: [{ noun: 'paid', run: 'followUp' }, integer('0')] },
		} },
	})
	const handle = () => {
		if (!result.valid)
			throw new Error(JSON.stringify(result.diagnostics))
		return result.data
	}
	const names = (inputs: object) => {
		const found = evaluateExpressionProperty(handle(), 'buy', { count: '1', member: false, paid: '0', left: '0', log: [], ...inputs }, { comparisons: true, reads: true })
		if (!found.success)
			throw new Error(JSON.stringify(found.diagnostics))
		return { outcome: found.outcome, reads: Object.fromEntries(Object.entries(found.reads!)
			.map(([noun, refs]) => [noun, refs.map(ref => ref.name)
				.sort()])), comparisons: found.comparisons!.map(record => record.path[1])
			.sort() }
	}

	it('lists for each noun what its value actually read, also through other definitions, with the names the author wrote', () => {
		expect(names({}))
			.toEqual({ outcome: 'holds', reads: { paid: ['isMember', 'price', 'small'], left: [], log: ['charge', 'price', 'small'] }, comparisons: ['buy', 'isMember', 'price'] })
		// 沒走到的一邊不算；公式算過一次就記住，後面的名詞照樣列得出來。
		expect(names({ member: true, count: '6' }))
			.toEqual({ outcome: 'holds', reads: { paid: ['isMember', 'memberPrice'], left: [], log: ['charge', 'price'] }, comparisons: ['buy', 'isMember', 'price'] })
	})

	it('lists apart what holds read on the source inputs, with or without a followUp', () => {
		const same = defineExpression({
			nouns: { count: { type: total }, paid: { type: total } },
			formulas: {
				price: { type: total, expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'count' }, integer('5')] }, then: { formula: 'big' }, else: { formula: 'small' } } },
				big: { type: total, expression: integer('50') },
				small: { type: total, expression: integer('10') },
				other: { type: total, expression: integer('10') },
			},
			predicates: {},
			properties: {
				alone: { holds: { op: 'eq', args: [{ formula: 'price' }, { formula: 'other' }] } },
				after: { followUp: { paid: { formula: 'small' } }, holds: { op: 'eq', args: [{ formula: 'other' }, { formula: 'price', run: 'followUp' }] } },
			},
		})
		if (!same.valid)
			throw new Error(JSON.stringify(same.diagnostics))
		const read = (property: string) => {
			const { reads, holdsReads } = evaluateExpressionProperty(same.data, property, { count: '5', paid: '0' }, { reads: true }) as Extract<ReturnType<typeof evaluateExpressionProperty>, { success: true }>
			return { reads: { ...reads }, holds: holdsReads!.map(ref => ref.name)
				.sort() }
		}
		expect(read('alone'))
			.toEqual({ reads: {}, holds: ['other', 'price', 'small'] })
		expect(read('after'))
			.toEqual({ reads: { paid: [{ kind: 'formula', name: 'small' }] }, holds: ['other'] })
	})

	it('does not change the result, and leaves both out unless asked', () => {
		const inputs = { count: '1', member: false, paid: '0', left: '0', log: [] }
		const plain = evaluateExpressionProperty(handle(), 'buy', inputs)
		expect(plain)
			.toMatchObject({ success: true, outcome: 'holds' })
		expect(plain)
			.not
			.toHaveProperty('reads')
		const { reads: _, comparisons: __, holdsReads: ___, ...rest } = evaluateExpressionProperty(handle(), 'buy', inputs, { comparisons: true, reads: true }) as Extract<ReturnType<typeof evaluateExpressionProperty>, { success: true }>
		expect(rest)
			.toEqual(plain)
	})
})
