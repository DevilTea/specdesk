// 限定大小（D496 (2)、設計 logic-extension §1.3）：從 0 筆往上證明，記下做完的最大筆數；沒有 `maxItems` 的 list 也查得到。
import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate, ExpressionProperty } from './types'
import { describe, expect, it } from 'vitest'
import { MAX_BOUNDED_SIZE, proveWithinSize } from './bounded-proof'
import { defineExpression } from './definition'
import { evaluateExpression } from './evaluation'
import { checkExpression } from './index'
import { proveExpression } from './proof'

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const ref = (name: string): ExpressionNode => ({ formula: name })
const is = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const over = (limit: string): ExpressionNode => ({ op: 'count', list: 'rows', where: is('gt', { field: 'v' }, int(limit)) })

function rows(predicate: ExpressionPredicate, maxItems?: number, properties?: Record<string, ExpressionProperty>) {
	const definition: ExpressionDefinition = {
		nouns: { rows: { type: { type: 'list', ...(maxItems === undefined ? {} : { maxItems }), fields: { v: { type: 'integer', min: '0', max: '100' } } } }, x: { type: { type: 'integer', min: '0', max: '9' } } },
		formulas: { high: { type: { type: 'integer', min: '0' }, expression: over('50') }, low: { type: { type: 'integer', min: '0' }, expression: over('20') } },
		predicates: { p: { predicate }, small: { predicate: is('lte', { noun: 'x' }, int('9')) } },
		...(properties ? { properties } : {}),
	}
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
const fewer = is('lte', ref('high'), ref('low'))

describe('proveWithinSize', () => {
	it('checks a list without maxItems up to the largest size that fits the budget', () => {
		const handle = rows(fewer)
		expect(proveExpression(handle, 'p'))
			.toMatchObject({ status: 'incomplete', reason: 'unbounded-list' })
		const small = proveWithinSize(handle, 'p', { limits: { maxCases: 60 } })
		const large = proveWithinSize(handle, 'p')
		if (small.status !== 'bounded' || large.status !== 'bounded')
			throw new Error(JSON.stringify([small, large]))
		expect(small.bounded.size)
			.toBeGreaterThan(0)
		expect(large.bounded.size)
			.toBeGreaterThan(small.bounded.size)
		expect(proveWithinSize(handle, 'p'))
			.toEqual(large)
	})

	it('never claims a size that has a counterexample, and finds the one with the fewest items', () => {
		// 大於 50 的不到 3 筆：2 筆以內成立，反例剛好 3 筆。
		const handle = rows(is('lt', ref('high'), int('3')))
		const found = proveWithinSize(handle, 'p')
		if (found.status !== 'counterexample')
			throw new Error(JSON.stringify(found))
		expect(found.inputs.rows)
			.toHaveLength(3)
		expect(evaluateExpression(handle, found.inputs, { predicates: ['p'] }))
			.toMatchObject({ success: true, predicates: { p: { value: false } } })
		// 預算只夠做到 2 筆以內時，說的就是做完的那個大小，不會多。
		for (let maxCases = 0; maxCases < 40; maxCases++) {
			const result = proveWithinSize(handle, 'p', { limits: { maxCases } })
			if (result.status === 'bounded') {
				expect(result.bounded.size)
					.toBeLessThan(3)
			}
			expect(result.status)
				.not
				.toBe('proved')
		}
	})

	it('is a proof only when it covers the maxItems of every list', () => {
		expect(proveWithinSize(rows(fewer, 2), 'p'))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveWithinSize(rows(is('lt', ref('high'), int('3')), 2), 'p'))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('says nothing when not even one item was finished, or no list is read', () => {
		expect(proveWithinSize(rows(fewer), 'p', { limits: { maxVariables: 0 } }))
			.toEqual({ status: 'none' })
		expect(proveWithinSize(rows(fewer), 'small'))
			.toEqual({ status: 'none' })
	})

	it('stops at a fixed size when every size is easy', () => {
		expect(proveWithinSize(rows(is('gte', { op: 'sum', list: 'rows', of: { field: 'v' } }, int('0'))), 'p').status)
			.toMatch(/bounded|proved/u)
		expect(MAX_BOUNDED_SIZE)
			.toBeGreaterThanOrEqual(20)
	})

	it('limits the input, not what the follow-up changes', () => {
		const grows: ExpressionProperty = { followUp: { rows: { op: 'map', set: { v: { op: 'max', args: [{ field: 'v' }, int('60')] } } } }, holds: is('gte', { formula: 'high', run: 'followUp' }, ref('high')) }
		const result = proveWithinSize(rows(fewer, undefined, { grows }), { kind: 'property', property: 'grows' })
		expect(result)
			.toMatchObject({ status: 'bounded' })
	})

	// 設計 logic-extension §1.3 的例子：名額至少 60 個，50 筆以內怎樣都不會超收，查到的什麼都不是。
	it('does not count a size that cannot touch the threshold', () => {
		const seats = (min: string, assume?: ExpressionPredicate) => {
			const result = defineExpression({
				nouns: { rows: { type: { type: 'list', fields: { on: { type: 'boolean' }, was: { type: 'boolean' } } } }, limit: { type: { type: 'integer', min, max: '100' } } },
				formulas: {
					taken: { type: { type: 'integer', min: '0' }, expression: { op: 'count', list: 'rows', where: { op: 'eq', args: [{ field: 'on' }, { literal: { type: 'boolean', value: true } }] } } },
					all: { type: { type: 'integer', min: '0' }, expression: { op: 'count', list: 'rows' } },
				},
				predicates: {
					fits: { predicate: { op: 'any', args: [is('lte', ref('taken'), { noun: 'limit' }), is('gt', ref('all'), { noun: 'limit' })] } },
					below: { predicate: { op: 'any', args: [is('lt', ref('taken'), { noun: 'limit' }), is('gte', ref('all'), { noun: 'limit' })] } },
					...(assume ? { assume: { predicate: assume } } : {}),
				},
			} as ExpressionDefinition)
			if (!result.valid)
				throw new Error(JSON.stringify(result.diagnostics))
			return result.data
		}
		const limits = { maxCases: 200 }
		expect(proveWithinSize(seats('60'), 'fits', { limits }))
			.toMatchObject({ status: 'bounded', bounded: { unreached: 'threshold' } })
		const near = proveWithinSize(seats('0'), 'fits', { limits })
		expect(near)
			.toEqual({ status: 'bounded', bounded: { size: expect.any(Number) } })
		// 嚴格的比較：成立時兩邊不會相等，差一格就算碰到。
		expect(proveWithinSize(seats('0'), 'below', { limits }))
			.toEqual({ status: 'bounded', bounded: { size: expect.any(Number) } })
		// 前提要很多筆才會成立時，什麼都沒有查到。
		expect(proveWithinSize(seats('0', is('gte', ref('all'), int('60'))), { kind: 'always', predicate: 'fits', assume: 'assume' }, { limits }))
			.toMatchObject({ status: 'bounded', bounded: { unreached: 'premise' } })
	})

	it('asks whether min and declared ranges can be touched', () => {
		const make = (type: object, expression: ExpressionNode) => {
			const result = defineExpression({
				nouns: { rows: { type: { type: 'list', fields: { v: { type: 'integer', min: '0', max: '9' } } } } },
				formulas: { all: { type: { type: 'integer', min: '0' }, expression: { op: 'count', list: 'rows' } }, f: { type, expression } },
				predicates: { p: { predicate: is('lte', ref('f'), { op: 'add', args: [{ op: 'sum', list: 'rows', of: int('1') }, int('1')] }) } },
			} as ExpressionDefinition)
			if (!result.valid)
				throw new Error(JSON.stringify(result.diagnostics))
			return result.data
		}
		const limits = { maxCases: 60, maxNodes: 200 }
		const unreached = (handle: ReturnType<typeof make>, claim: Parameters<typeof proveWithinSize>[1]) => {
			const result = proveWithinSize(handle, claim, { limits })
			if (result.status !== 'bounded')
				throw new Error(JSON.stringify(result))
			return [result.bounded.unreached, result.bounded.size > 0]
		}
		// 上限 1,000,000 沒有碰到，不能說範圍查過了；這個主張超過上限要 1,000,001 筆。
		expect(unreached(make({ type: 'integer', min: '0', max: '1000000' }, ref('all')), { kind: 'range', formula: 'f' }))
			.toEqual(['threshold', true])
		expect(unreached(make({ type: 'integer', min: '0' }, { op: 'min', args: [ref('all'), int('1000000')] }), 'p'))
			.toEqual(['threshold', true])
	})

	it('asks each kind of threshold on its own', () => {
		const limits = { maxCases: 60, maxNodes: 200 }
		const one: ExpressionNode = { op: 'sum', list: 'rows', of: int('1') }
		const all: ExpressionNode = { op: 'count', list: 'rows' }
		const make = (type: object, expression: ExpressionNode, predicate: ExpressionPredicate) => {
			const result = defineExpression({ nouns: { rows: { type: { type: 'list', fields: { v: { type: 'integer', min: '0', max: '100' } } } } }, formulas: { high: { type: { type: 'integer', min: '0' }, expression: over('50') }, low: { type: { type: 'integer', min: '0' }, expression: over('20') }, f: { type, expression } }, predicates: { p: { predicate } } } as ExpressionDefinition)
			if (!result.valid)
				throw new Error(JSON.stringify(result.diagnostics))
			return result.data
		}
		const reach = (handle: ReturnType<typeof make>, claim: Parameters<typeof proveWithinSize>[1] = 'p') => {
			const result = proveWithinSize(handle, claim, { limits })
			if (result.status !== 'bounded')
				throw new Error(JSON.stringify(result))
			return result.bounded.unreached
		}
		const plain = { type: 'integer', min: '0' }
		// 嚴格的比較一直成立，兩邊永遠不相等；差一格就是門檻。
		expect(reach(make(plain, all, is('lt', ref('high'), { op: 'add', args: [ref('low'), int('1')] }))))
			.toBeUndefined()
		// 比較本身碰得到（兩邊一直相等），`min` 換成 1,000,000 的地方碰不到。
		expect(reach(make(plain, { op: 'min', args: [all, int('1000000')] }, is('lte', ref('f'), one))))
			.toBe('threshold')
		// 「求值不失敗」：公式宣告的上限碰不到。
		expect(reach(make({ type: 'integer', min: '0', max: '1000000' }, all, fewer), { kind: 'defined', formula: 'f' }))
			.toBe('threshold')
		// 值域已經說怎樣都碰不到的門檻（筆數不會是 -1）和大小無關，不影響結果。
		expect(reach(make(plain, all, { op: 'all', args: [fewer, is('gte', all, int('-1'))] })))
			.toBeUndefined()
	})

	it('goes up from no items for a list with maxItems too', () => {
		expect(proveWithinSize(rows(fewer, 100), 'p', { limits: { maxCases: 60 } }))
			.toEqual({ status: 'bounded', bounded: { size: expect.any(Number) } })
	})

	it('is reported by checkExpression next to the sampling, and only when it was needed', () => {
		const checked = checkExpression(rows(fewer), 'p')
		expect(checked)
			.toMatchObject({ status: 'sampled', proof: { reason: 'unbounded-list' }, bounded: { size: expect.any(Number) } })
		// 整個範圍證得出來時是證明；沒有讀 list 的主張沒有大小。
		expect(checkExpression(rows(fewer, 3), 'p'))
			.toEqual({ status: 'proved', method: 'linear' })
		// 反例要 3 筆，由限定大小找到。
		expect(checkExpression(rows(is('lt', ref('high'), int('3'))), 'p'))
			.toMatchObject({ status: 'counterexample', found: 'proof', minimal: true })
	})

	it('takes the smallest size when a record claim is asked per field', () => {
		const total = (value: string, more: number): ExpressionNode => {
			let node: ExpressionNode = { op: 'count', list: 'rows', where: is('gt', { field: 'v' }, int(value)) }
			for (let step = 0; step < more; step++)
				node = { op: 'min', args: [node, { op: 'count', list: 'rows', where: is('gt', { field: 'v' }, int(String(step))) }] }
			return { op: 'if', condition: is('lte', node, { op: 'count', list: 'rows' }), then: int('0'), else: int('1') }
		}
		const result = defineExpression({
			nouns: { rows: { type: { type: 'list', fields: { v: { type: 'integer', min: '0', max: '100' } } } } },
			formulas: { f: { type: { type: 'record', fields: { easy: { type: 'integer', min: '0', max: '0' }, hard: { type: 'integer', min: '0', max: '0' } } }, expression: { record: { easy: total('50', 0), hard: total('50', 4) } } } },
		} as ExpressionDefinition)
		if (!result.valid)
			throw new Error(JSON.stringify(result.diagnostics))
		const limits = { maxCases: 200 }
		const both = checkExpression(result.data, { kind: 'range', formula: 'f' }, { limits })
		if (both.status !== 'sampled' || !both.bounded)
			throw new Error(JSON.stringify(both))
		const sizes = ['easy', 'hard'].map((name) => {
			const single = defineExpression({ nouns: { rows: { type: { type: 'list', fields: { v: { type: 'integer', min: '0', max: '100' } } } } }, formulas: { f: { type: { type: 'integer', min: '0', max: '0' }, expression: total('50', name === 'easy' ? 0 : 4) } } } as ExpressionDefinition)
			const found = single.valid ? proveWithinSize(single.data, { kind: 'range', formula: 'f' }, { limits }) : undefined
			return found?.status === 'bounded' ? found.bounded.size : Number.NaN
		})
		expect(sizes[0])
			.toBeGreaterThan(sizes[1]!)
		expect(both.bounded.size)
			.toBe(sizes[1])
	})
})
