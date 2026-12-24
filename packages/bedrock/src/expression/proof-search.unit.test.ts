// 證明做得完多大的清單（0b）：可以不給的欄位、同一個運算式寫在好幾個公式裡，都不該讓證明在一兩筆就用完預算。
// 用 bedrock 的預設上限；同樣的主張寫錯時要找得到反例，不能因為翻法變了就證出假的結論。
import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression } from './definition'
import { proveExpression } from './proof'

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const ref = (name: string): ExpressionNode => ({ formula: name })
const is = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const add = (first: ExpressionNode, ...rest: readonly ExpressionNode[]): ExpressionNode => rest.reduce((sum, item): ExpressionNode => ({ op: 'add', args: [sum, item] }), first)
const given = (name: string, otherwise = '0'): ExpressionNode => ({ op: 'coalesce', args: [{ field: name }, int(otherwise)] })
const total = (of: ExpressionNode): ExpressionNode => ({ op: 'sum', list: 'ls', of })
const names = ['q0', 'q1', 'q2', 'q3']
const natural = { type: 'integer' as const, min: '0' }

function valid(definition: ExpressionDefinition) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

/** 一份清單，每一筆四個可以不給的欄位。 */
function rows(size: number, rest: Omit<ExpressionDefinition, 'nouns'>): ExpressionDefinition {
	return { nouns: { ls: { type: { type: 'list', maxItems: size, fields: Object.fromEntries(names.map(name => [name, { ...natural, max: '1000', optional: true as const }])) } } }, ...rest }
}

describe('how far a proof gets', () => {
	it('answers for a predicate nested as deep as a definition allows', () => {
		// 一個引用前一個，每個自己再套 12 層：接近定義大小的上限。
		const predicates: Record<string, { predicate: ExpressionPredicate }> = { p0: { predicate: is('lte', noun('x'), int('3')) } }
		for (let index = 1, count = 0; index <= 200; index++) {
			let inner: ExpressionPredicate = { predicate: `p${index - 1}` }
			for (let level = 0; level < 12; level++, count++)
				inner = count % 2 === 0 ? { op: 'all', args: [inner, is('lte', noun('x'), int(String(5 + count % 3)))] } : { op: 'any', args: [inner, is('gte', noun('y'), int(String(count % 7)))] }
			predicates[`p${index}`] = { predicate: inner }
		}
		predicates.whole = { predicate: { op: 'any', args: [{ predicate: 'p200' }, is('gte', add(noun('x'), noun('y')), int('12'))] } }
		const digit = { type: { type: 'integer' as const, min: '0', max: '9' } }
		const handle = valid({ nouns: { x: digit, y: digit }, predicates })
		expect(proveExpression(handle, { kind: 'always', predicate: 'whole' }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('proves that adding to one optional field of every row never lowers the total', () => {
		const claim = (step: string) => valid(rows(4, {
			formulas: { tot: { type: natural, expression: total(add(given('q0'), ...names.slice(1)
				.map(name => given(name)))) } },
			properties: { grows: { followUp: { ls: { op: 'map', set: { q0: add(given('q0'), int(step)) } } }, holds: is('gte', { formula: 'tot', run: 'followUp' }, ref('tot')) } },
		}))
		expect(proveExpression(claim('1'), { kind: 'property', property: 'grows' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(claim('-1'), { kind: 'property', property: 'grows' }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('knows that the same expression in two formulas has the same value', () => {
		const claim = (otherwise: string) => valid(rows(10, {
			formulas: { part: { type: natural, expression: total(given('q0', otherwise)) }, all: { type: natural, expression: total(add(given('q0'), given('q1'))) } },
			predicates: { within: { predicate: is('lte', ref('part'), ref('all')) } },
		}))
		expect(proveExpression(claim('0'), 'within'))
			.toEqual({ status: 'proved', method: 'linear' })
		// 沒給時補 1 就不一樣了：剛好一筆、兩個欄位都沒給就是反例。
		expect(proveExpression(claim('1'), 'within'))
			.toMatchObject({ status: 'counterexample' })
	})

	it('shares an expression only inside the same row', () => {
		// 兩筆的同一個欄位是兩個值：不能因為寫法一樣就當成相等。
		const picky = valid(rows(2, {
			formulas: { big: { type: natural, expression: { op: 'count', list: 'ls', where: is('gt', given('q0'), int('500')) } }, rowCount: { type: natural, expression: { op: 'count', list: 'ls' } } },
			predicates: { allOrNone: { predicate: { op: 'any', args: [is('eq', ref('big'), int('0')), is('eq', ref('big'), ref('rowCount'))] } } },
		}))
		expect(proveExpression(picky, 'allOrNone'))
			.toMatchObject({ status: 'counterexample' })
	})

	it('keeps both branches apart when the value given is negative or has no upper bound', () => {
		// 有沒有值寫成不等式時，兩邊的範圍不同；有一邊沒有界時改拆情況。
		for (const range of [{ min: '-50', max: '-10' }, { min: '-50' }, { max: '-10' }, {}]) {
			const definition = (limit: string) => valid({
				nouns: { x: { type: { type: 'integer', ...range, optional: true } } },
				formulas: { value: { type: { type: 'integer' }, expression: { op: 'coalesce', args: [noun('x'), int('7')] } } },
				predicates: { fits: { predicate: { op: 'any', args: [is('eq', ref('value'), int('7')), is('lte', ref('value'), int(limit))] } } },
			})
			expect(proveExpression(definition('-10'), 'fits').status)
				.toBe('max' in range ? 'proved' : 'counterexample')
			expect(proveExpression(definition('-11'), 'fits').status)
				.toBe('counterexample')
			expect(proveExpression(definition('-10'), { kind: 'never', predicate: 'fits' }).status)
				.toBe('counterexample')
		}
	})

	it('does not split what the contradiction does not need: conditions over every row of long lists', () => {
		const list = (maxItems: number, fields: Record<string, unknown>) => ({ type: { type: 'list', identity: 'id', maxItems, fields: { id: { type: 'integer' }, ...fields } } })
		const every = (holds: ExpressionPredicate): ExpressionPredicate => ({ op: 'forall', list: 'ls', holds })
		const implies = (a: ExpressionPredicate, b: ExpressionPredicate): ExpressionPredicate => ({ op: 'any', args: [{ op: 'not', args: [a] }, b] })
		const state = (value: string): ExpressionPredicate => is('eq', { field: 'box', follow: ['state'] } as unknown as ExpressionNode, { literal: { type: 'enum', value } })
		const nouns = {
			ls: list(20, { q0: natural, box: { type: 'ref', list: 'boxes' } }),
			boxes: list(10, { state: { type: 'enum', values: ['open', 'closed'] } }),
		}
		const some: ExpressionPredicate = { op: 'exists', list: 'ls', holds: is('gt', { field: 'q0' }, int('3')) }
		const counted: ExpressionNode = { op: 'count', list: 'ls', where: is('gt', { field: 'q0' }, int('3')) }
		const pairs: readonly (readonly [ExpressionPredicate, ExpressionPredicate])[] = [
			[implies(every(is('gte', { field: 'q0' }, int('10'))), every(is('gte', { field: 'q0' }, int('5')))), implies(every(is('gte', { field: 'q0' }, int('5'))), every(is('gte', { field: 'q0' }, int('10'))))],
			[implies(some, is('gte', counted, int('1'))), implies(some, is('gte', counted, int('2')))],
			[implies(every(state('open')), every({ op: 'not', args: [state('closed')] })), implies(every(state('open')), every(state('closed')))],
		]
		for (const [right, wrong] of pairs) {
			const handle = valid({ nouns, predicates: { right: { predicate: right }, wrong: { predicate: wrong } } } as unknown as ExpressionDefinition)
			expect(proveExpression(handle, 'right'))
				.toEqual({ status: 'proved', method: 'linear' })
			expect(proveExpression(handle, 'wrong'))
				.toMatchObject({ status: 'counterexample' })
		}
	})
})

describe('a claim that restates its premise', () => {
	const text = { type: 'text' }
	const list = (fields: Record<string, unknown>, more = {}) => ({ type: { type: 'list', fields, ...more } })
	const nouns = {
		files: list({ path: text }, { maxItems: 8 }),
		owners: list({ path: text, level: { type: 'integer' } }),
		other: { type: { type: 'integer' } },
	}
	const field = (name: string, of: string) => ({ field: name, of })
	/** 每個檔案都有一位 owner；`file`、`owner` 是代號。 */
	const owned = (file: string, owner: string, level = '3') => ({ op: 'forall', list: 'files', as: file, holds: { op: 'exists', list: 'owners', as: owner, holds: { op: 'all', args: [
		{ op: 'eq', args: [field('path', owner), field('path', file)] },
		{ op: 'gte', args: [field('level', owner), int(level)] },
	] } } })
	const property = (item: Record<string, unknown>, predicates: Record<string, unknown> = {}) => proveExpression(
		valid({ nouns, predicates: Object.fromEntries(Object.entries(predicates)
			.map(([name, predicate]) => [name, { predicate }])), properties: { kept: item } } as unknown as ExpressionDefinition),
		{ kind: 'property', property: 'kept' },
	)
	const small = is('lte', noun('other'), int('5'))

	it('is proved whatever the condition costs, even over a list without a limit', () => {
		// 兩層的量詞、沒有上限的清單：解的話做不完。
		expect(property({ assume: owned('f', 'o'), holds: owned('f', 'o') }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(property({ assume: { op: 'all', args: [small, owned('f', 'o')] }, holds: owned('x', 'y') }))
			.toEqual({ status: 'proved', method: 'linear' })
		// 寫成引用、只要其中幾個部分也一樣。
		expect(property({ assume: { predicate: 'both' }, holds: { op: 'all', args: [{ predicate: 'inner' }, small] } }, { inner: owned('f', 'o'), both: { op: 'all', args: [{ predicate: 'inner' }, small] } }))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('holds again in the second run when the operation changes nothing it reads', () => {
		const again = { inner: owned('f', 'o') }
		expect(property({ assume: { predicate: 'inner' }, followUp: { other: { op: 'add', args: [noun('other'), int('1')] } }, holds: { predicate: 'inner', run: 'followUp' } }, again))
			.toEqual({ status: 'proved', method: 'linear' })
		// 改到讀的欄位時不是同一個條件。
		expect(property({ assume: { predicate: 'inner' }, followUp: { owners: { op: 'map', set: { level: { op: 'sub', args: [{ field: 'level' }, int('1')] } } } }, holds: { predicate: 'inner', run: 'followUp' } }, again).status)
			.not
			.toBe('proved')
		expect(property({ assume: { predicate: 'low' }, followUp: { other: { op: 'add', args: [noun('other'), int('1')] } }, holds: { predicate: 'low', run: 'followUp' } }, { low: small }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('is not confused by conditions that only look alike', () => {
		const status = (assume: unknown, holds: unknown) => property({ assume, holds }).status
		// 值、清單的順序和代號指到哪一筆不同，都不是同一個條件。
		expect(status(owned('f', 'o', '3'), owned('f', 'o', '4')))
			.not
			.toBe('proved')
		const nested = (first: string, second: string) => ({ op: 'forall', list: 'files', as: 'a', holds: { op: 'exists', list: 'files', as: 'b', holds: { op: 'neq', args: [field('path', first), field('path', second)] } } })
		expect(status(nested('a', 'b'), nested('a', 'a')))
			.toBe('counterexample')
		expect(status(nested('a', 'a'), nested('a', 'b')))
			.toBe('proved')
		// 前提只有一部分成立、或不是「全部成立」時不能拿來用。
		expect(status({ op: 'any', args: [small, is('gte', noun('other'), int('9'))] }, small))
			.toBe('counterexample')
		expect(status({ op: 'not', args: [small] }, small))
			.toBe('counterexample')
		expect(status(small, { op: 'all', args: [small, is('lte', noun('other'), int('4'))] }))
			.toBe('counterexample')
		// 前提說成立，不能證出它不成立。
		const handle = valid({ nouns, predicates: { small: { predicate: small } } } as unknown as ExpressionDefinition)
		expect(proveExpression(handle, { kind: 'never', predicate: 'small', assume: 'small' }).status)
			.toBe('counterexample')
	})
})
