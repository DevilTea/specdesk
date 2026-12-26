// 限定大小（D496 (2)、設計 logic-extension §1.3）：從 0 筆往上證明，記下做完的最大筆數；沒有 `maxItems` 的 list 也查得到。
import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate, ExpressionProperty } from './types'
import { describe, expect, it, vi } from 'vitest'
import { MAX_BOUNDED_SIZE, noProgress, proveWithinSize } from './bounded-proof'
import { defineExpression } from './definition'
import { evaluateExpression } from './evaluation'
import { checkExpression } from './index'
import { encodeExpression } from './linear'
import { proveExpression } from './proof'

/** 只看呼叫：問了哪些大小（最後一個參數）。 */
vi.mock('./linear', async (importOriginal) => {
	const original = await importOriginal<typeof import('./linear')>()
	return { ...original, encodeExpression: vi.fn(original.encodeExpression) }
})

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

	// 先用一部分的預算試，再用完整的預算：第二次接著第一次做完的大小，結論和從 0 筆重來相同。每次都用新編譯的定義：同一份定義上做過的會沿用（proof.ts 的 `Known`），比不出來。
	it('continues from what a smaller budget finished, with the same result as starting over', () => {
		const cases = [
			{ fresh: () => rows(fewer), seen: new Set<string>() },
			{ fresh: () => rows(is('lt', ref('high'), int('3'))), seen: new Set<string>() },
			{ fresh: () => rows(fewer, 3), seen: new Set<string>() },
			{ fresh: () => rows(is('lte', ref('high'), int('60'))), seen: new Set<string>() },
		]
		for (const { fresh, seen } of cases) {
			const finished = noProgress()
			const whole = proveWithinSize(fresh(), 'p', { limits: { maxCases: 400 } }, finished)
			for (const maxCases of [0, 1, 2, 5, 10, 20, 40, 80, 160]) {
				const progress = noProgress()
				const small = proveWithinSize(fresh(), 'p', { limits: { maxCases } }, progress)
				expect(small)
					.toEqual(proveWithinSize(fresh(), 'p', { limits: { maxCases } }))
				seen.add(small.status === 'bounded' ? `bounded ${small.bounded.unreached ?? 'reached'}` : small.status)
				if (small.status === 'bounded') {
					expect(progress.done)
						.toBeLessThanOrEqual(small.bounded.size)
					expect(progress.reached)
						.toBe(small.bounded.unreached === undefined ? small.bounded.size : Number.POSITIVE_INFINITY)
					// 碰到過上限的大小不接著做。
					seen.add(progress.done === small.bounded.size ? 'continues' : 'asks some again')
				}
				const { done } = progress
				vi.mocked(encodeExpression)
					.mockClear()
				const continued = proveWithinSize(fresh(), 'p', { limits: { maxCases: 400 } }, progress)
				// 證明的問題從下一個大小開始問；問門檻的（公式裡沒有主張）不看。
				const asked = vi.mocked(encodeExpression).mock.calls.flatMap(([, , { predicates }, , , size]) => predicates!.includes('p') ? [size] : [])
				if (small.status === 'bounded') {
					expect(asked[0])
						.toBe(done === MAX_BOUNDED_SIZE ? undefined : done + 1)
				}
				expect(continued)
					.toEqual(whole)
				// 用掉的預算也相同；查到反例時不記。
				if (whole.status === 'bounded') {
					expect({ done: progress.done, used: progress.used })
						.toEqual({ done: finished.done, used: finished.used })
				}
			}
		}
		expect(new Set(cases.flatMap(({ seen }) => [...seen])))
			.toEqual(new Set(['bounded reached', 'bounded threshold', 'counterexample', 'proved', 'continues', 'asks some again']))
	}, 30_000)

	it('does not continue from a budget that the check of a proof overspent', () => {
		// 核對用到 `collect` 的證明有自己的上限，預算少時會用得比剩下的多。
		const first = (direction: 'asc' | 'desc'): ExpressionNode => ({ op: 'coalesce', args: [{ op: 'collect', list: 'rows', as: 'r', first: true, orderBy: [{ by: { field: 'v', of: 'r' }, direction }], of: { field: 'v', of: 'r' } }, int('0')] })
		const claims: ExpressionPredicate[] = [
			is('gte', first('desc'), first('asc')),
			{ op: 'forall', list: 'rows', as: 'a', holds: is('gte', first('desc'), { field: 'v', of: 'a' }) },
		]
		for (const predicate of claims) {
			const fresh = () => {
				const result = defineExpression({ nouns: { rows: { type: { type: 'list', fields: { v: { type: 'integer', min: '0', max: '9' } } } } }, predicates: { p: { predicate } } })
				if (!result.valid)
					throw new Error(JSON.stringify(result.diagnostics))
				return result.data
			}
			for (const [maxCases, more] of [[2, 8], [2, 16], [8, 64], [16, 64]] as const) {
				const progress = noProgress()
				proveWithinSize(fresh(), 'p', { limits: { maxCases } }, progress)
				expect(proveWithinSize(fresh(), 'p', { limits: { maxCases: more } }, progress), `${maxCases} then ${more}`)
					.toEqual(proveWithinSize(fresh(), 'p', { limits: { maxCases: more } }))
			}
		}
	}, 60_000)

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
		// 最多 0 筆的清單，連 0 筆都沒有做完：不能當成做到了最大的大小。
		const empty = defineExpression({
			nouns: { rows: { type: { type: 'list', maxItems: 0, fields: { v: { type: 'integer' } } } }, a: { type: { type: 'integer', min: '0', max: '9' } }, b: { type: { type: 'integer', min: '0', max: '9' } } },
			predicates: { p: { predicate: { op: 'any', args: [is('lte', { noun: 'a' }, { noun: 'b' }), is('gte', { noun: 'a' }, { noun: 'b' }), is('gte', { op: 'count', list: 'rows' }, { noun: 'a' })] } } },
		})
		if (!empty.valid)
			throw new Error(JSON.stringify(empty.diagnostics))
		expect(proveWithinSize(empty.data, 'p'))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveWithinSize(empty.data, 'p', { limits: { maxVariables: 0 } }))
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

	describe('thresholds that a single item is compared with', () => {
		const field = (name: string): ExpressionNode => ({ field: name })
		const count: ExpressionNode = { op: 'count', list: 'rows' }
		const reach = (predicate: ExpressionPredicate, formula: ExpressionNode = count) => {
			const result = defineExpression({
				nouns: {
					rows: { type: { type: 'list', fields: { v: { type: 'integer', min: '60', max: '100' } } } },
					rooms: { type: { type: 'list', fields: { cap: { type: 'integer', min: '60', max: '100' }, low: { type: 'integer', min: '0', max: '9' } } } },
				},
				formulas: { n: { type: { type: 'integer', min: '0' }, expression: formula } },
				predicates: { p: { predicate } },
			} as ExpressionDefinition)
			if (!result.valid)
				throw new Error(JSON.stringify(result.diagnostics))
			const found = proveWithinSize(result.data, 'p')
			if (found.status !== 'bounded')
				throw new Error(JSON.stringify(found))
			return found.bounded.unreached
		}

		// 名額放在清單的欄位裡：61 筆報名、容量 60 的教室就不成立，50 筆以內碰不到。
		it('asks for an item that reaches it when the other side reads a list', () => {
			expect(reach({ op: 'forall', list: 'rooms', holds: is('gte', field('cap'), ref('n')) }))
				.toBe('threshold')
			expect(reach(is('eq', { op: 'count', list: 'rows', where: is('lte', field('v'), ref('n')) }, int('0'))))
				.toBe('threshold')
			expect(reach(is('eq', { op: 'sum', list: 'rows', of: { op: 'if', condition: is('gt', ref('n'), int('60')), then: int('5'), else: int('0') } }, int('0'))))
				.toBe('threshold')
			// 每一間都有一筆碰得到。
			expect(reach({ op: 'forall', list: 'rooms', holds: { op: 'any', args: [is('gte', field('low'), ref('n')), is('lt', field('low'), ref('n'))] } }))
				.toBeUndefined()
			// 只讀欄位的和筆數無關：欄位永遠到不了 200 也不算碰不到。
			expect(reach(is('lte', { op: 'count', list: 'rows', where: is('gt', field('v'), int('99')) }, { op: 'count', list: 'rows', where: is('gt', field('v'), int('70')) })))
				.toBeUndefined()
		})

		it('counts crossing it as reaching it, and still sees one that is out of reach', () => {
			const times = (factor: string): ExpressionNode => ({ op: 'mul', args: [ref('n'), int(factor)] })
			// 一箱 6 瓶、上限 100 瓶：96 之後是 102，永遠不會剛好相等。
			expect(reach({ op: 'any', args: [is('lte', times('6'), int('100')), is('gt', ref('n'), int('16'))] }))
				.toBeUndefined()
			expect(reach({ op: 'any', args: [is('lte', times('6'), int('600')), is('gt', ref('n'), int('60'))] }))
				.toBe('threshold')
		})

		it('includes the items of in, and rounding that has not left zero', () => {
			expect(reach({ op: 'not', args: [{ op: 'in', args: [ref('n'), [int('60')]] }] }))
				.toBe('threshold')
			// 100 筆時四捨五入成 1，乘回去是 200；50 筆以內一直是 0。
			expect(reach(is('lte', { op: 'mul', args: [ref('n'), int('200')] }, count), { op: 'div', args: [count, int('200')], scale: 0, rounding: 'half-up' }))
				.toBe('threshold')
		})
	})

	it('asks every question of a claim at each size, not only the first', () => {
		// 性質的 `holds` 不讀可以不給的欄位；前提讀，1 筆沒有值就求不出來。
		const result = defineExpression({
			nouns: { rows: { type: { type: 'list', fields: { v: { type: 'integer', min: '0', max: '100', optional: true } } } } },
			formulas: { all: { type: { type: 'integer', min: '0' }, expression: { op: 'count', list: 'rows' } } },
			predicates: { read: { predicate: { op: 'forall', list: 'rows', holds: is('gte', { field: 'v' }, int('0')) } } },
			properties: { r: { assume: { predicate: 'read' }, holds: is('gte', ref('all'), int('0')) } },
		} as unknown as ExpressionDefinition)
		if (!result.valid)
			throw new Error(JSON.stringify(result.diagnostics))
		const found = proveWithinSize(result.data, { kind: 'given', property: 'r' })
		if (found.status !== 'counterexample')
			throw new Error(JSON.stringify(found))
		expect(found.inputs.rows)
			.toEqual([{}])
	})

	it('says nothing about a record when one of its fields was not finished at any size', () => {
		const square: ExpressionNode = { op: 'sum', list: 'rows', of: { op: 'mul', args: [{ field: 'v' }, { field: 'v' }] } }
		const zeroIf = (condition: ExpressionPredicate): ExpressionNode => ({ op: 'if', condition, then: int('0'), else: int('1') })
		const result = defineExpression({
			nouns: { rows: { type: { type: 'list', fields: { v: { type: 'integer', min: '0', max: '100' } } } } },
			formulas: { f: { type: { type: 'record', fields: { easy: { type: 'integer', min: '0', max: '0' }, hard: { type: 'integer', min: '0', max: '0' } } }, expression: { record: {
				easy: zeroIf(is('lte', over('50'), over('20'))),
				hard: zeroIf(is('gte', square, { op: 'sum', list: 'rows', of: { field: 'v' } })),
			} } } },
		} as ExpressionDefinition)
		if (!result.valid)
			throw new Error(JSON.stringify(result.diagnostics))
		const checked = checkExpression(result.data, { kind: 'range', formula: 'f' }, { limits: { maxCases: 200 } })
		expect(checked.status)
			.toBe('sampled')
		expect(checked)
			.not
			.toHaveProperty('bounded')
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

	it('counts the work of every size, also for a claim about the followUp that one item at a time would prove', () => {
		// 一筆一筆問證得出來，但是那和大小無關，由 `proveExpression` 先試；這裡每個大小都要從共用的預算裡扣。
		const field = (name: string): ExpressionNode => ({ field: name })
		const made = defineExpression({
			nouns: { items: { type: { type: 'list', fields: { a: { type: 'integer', min: '0', max: '9' }, b: { type: 'integer', min: '0', max: '9' } } } } },
			properties: { p: {
				assume: { op: 'forall', list: 'items', holds: { op: 'lte', args: [{ op: 'add', args: [field('a'), field('b')] }, int('9')] } },
				followUp: { items: { op: 'map', set: { a: { op: 'add', args: [field('a'), field('b')] } } } },
				holds: { op: 'eq', args: [int('1'), int('1')] },
			} },
		})
		if (!made.valid)
			throw new Error(JSON.stringify(made.diagnostics))
		const claim = { kind: 'fits', property: 'p' } as const
		const limits = { maxWork: 20_000 }
		const { bounded } = proveWithinSize(made.data, claim, { limits }) as { bounded: { size: number } }
		expect(bounded.size)
			.toBeGreaterThan(0)
		expect(bounded.size)
			.toBeLessThan(MAX_BOUNDED_SIZE)
		expect(proveExpression(made.data, claim, { limits }))
			.toMatchObject({ status: 'proved' })
		// 已經證出來的直接用。
		expect(proveWithinSize(made.data, claim, { limits }))
			.toMatchObject({ status: 'bounded', bounded: { size: MAX_BOUNDED_SIZE } })
	})
})
