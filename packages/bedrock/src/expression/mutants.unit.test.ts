// 運算式的 mutant（W-03b3 驗收 6；D345 第 4 點、D360）：產生的順序和格點、向量抓到的、區間分析和證明層排除的等價
// mutant、存活的 mutant 附的見證，以及答不出來的。
import type { ExpressionMutant, ExpressionMutantAssessment, ExpressionMutantVector } from './mutants'
import type { ExpressionDefinition, ExpressionLimits, ExpressionNode, ExpressionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression } from './definition'
import { assessExpressionMutants, DEFAULT_EXPRESSION_MUTANT_LIMIT, generateExpressionMutants } from './mutants'

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const dec = (value: string): ExpressionNode => ({ literal: { type: 'decimal', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const ref = (name: string): ExpressionNode => ({ formula: name })
const field = (name: string): ExpressionNode => ({ field: name })
const is = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const when = (condition: ExpressionPredicate, then: ExpressionNode, otherwise: ExpressionNode): ExpressionNode => ({ op: 'if', condition, then, else: otherwise })
const add = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => ({ op: 'add', args: [a, b] })
const times = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => ({ op: 'mul', args: [a, b] })
const integer = (range: { min?: string, max?: string } = {}) => ({ type: 'integer' as const, ...range })
const whole = { type: 'integer' as const }

function valid(definition: unknown, limits?: Partial<ExpressionLimits>) {
	const result = defineExpression(definition, limits === undefined ? {} : { limits })
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

function mutantsOf(definition: ExpressionDefinition, options: Parameters<typeof generateExpressionMutants>[1] = {}, limits?: Partial<ExpressionLimits>): { mutants: readonly ExpressionMutant[], truncated: boolean } {
	const result = generateExpressionMutants(valid(definition, limits), options)
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	return result
}

/** 一個 mutant 寫成好比對的一行：位置、改法、改之前和改之後。 */
function shown(mutant: Pick<ExpressionMutant, 'path' | 'change' | 'before' | 'after'>): string {
	const text = (value: ExpressionMutant['before']): string => typeof value === 'string' ? value : `${(value as { value: string }).value}${value.type === 'integer' ? '' : `:${value.type}`}`
	return `${mutant.path.join('/')} ${mutant.change} ${text(mutant.before)} -> ${text(mutant.after)}`
}

type Results = Extract<ExpressionMutantAssessment, { success: true }>

function assess(definition: ExpressionDefinition, vectors: readonly ExpressionMutantVector[] = [], options: Parameters<typeof assessExpressionMutants>[2] = {}, limits?: Partial<ExpressionLimits>): Results {
	const result = assessExpressionMutants(valid(definition, limits), vectors, options)
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	return result
}

/** 每個 mutant 的結果寫成一行：改法和結果，存活的附上見證。 */
function lines(result: Results): string[] {
	return result.results.map((item) => {
		const head = `${shown(item.mutant)}:`
		switch (item.verdict) {
			case 'killed': return `${head} killed by ${item.vector}`
			case 'equivalent': return `${head} equivalent ${item.method}`
			case 'unknown': return `${head} unknown ${item.reason}`
			default: return `${head} survived ${item.found} ${JSON.stringify(item.witness.inputs)} ${JSON.stringify(item.witness.before)} -> ${JSON.stringify(item.witness.after)}`
		}
	})
}

const shop: ExpressionDefinition = {
	nouns: {
		amount: { type: integer({ min: '0', max: '1000' }) },
		qty: { type: integer({ min: '0', max: '10' }) },
		price: { type: { type: 'decimal', scale: 2, min: '0', max: '100' } },
		cost: { type: { type: 'money', currency: 'TWD', scale: 0, min: '0', max: '1000' } },
		vip: { type: { type: 'boolean' } },
		lines: { type: { type: 'list', maxItems: 2, fields: { price: integer({ min: '0', max: '50' }) } } },
	},
	formulas: {
		fee: { type: whole, expression: when(is('gte', noun('amount'), int('500')), int('0'), int('60')) },
		discounted: { type: { type: 'decimal', scale: 2 }, expression: { op: 'round', arg: times(noun('price'), dec('0.9')), scale: 2, rounding: 'half-up' } },
		total: { type: whole, expression: add(noun('amount'), ref('fee')) },
	},
	predicates: {
		cheap: { predicate: is('lt', noun('price'), int('5')) },
		outnumbered: { predicate: is('gt', noun('amount'), noun('qty')) },
		same: { predicate: is('eq', noun('amount'), noun('qty')) },
		pricey: { predicate: is('gte', noun('cost'), { literal: { type: 'money', currency: 'TWD', value: '300' } }) },
		listed: { predicate: { op: 'in', args: [noun('qty'), [int('3'), int('7')]] } },
	},
	properties: {
		moreAmount: { followUp: { amount: add(noun('amount'), int('1')) }, holds: is('gte', { formula: 'total', run: 'followUp' }, add(ref('total'), int('-59'))) },
	},
}

describe('generating mutants', () => {
	it('changes one literal or one comparison at a time, in the order of the definition', () => {
		const { mutants, truncated } = mutantsOf(shop)
		expect(mutants.map(shown))
			.toEqual([
				'formulas/fee/expression/condition/args/1 decrease 500 -> 499',
				'formulas/fee/expression/condition/args/1 increase 500 -> 501',
				'formulas/fee/expression/then decrease 0 -> -1',
				'formulas/fee/expression/then increase 0 -> 1',
				'formulas/fee/expression/else decrease 60 -> 59',
				'formulas/fee/expression/else increase 60 -> 61',
				// 不在比較裡的字面值用它自己寫的小數位數。
				'formulas/discounted/expression/arg/args/1 decrease 0.9:decimal -> 0.8:decimal',
				'formulas/discounted/expression/arg/args/1 increase 0.9:decimal -> 1.0:decimal',
				// 比較的另一邊有兩位小數：格點是 0.01，整數字面值改成 decimal。
				'predicates/cheap/predicate/args/1 decrease 5 -> 4.99:decimal',
				'predicates/cheap/predicate/args/1 increase 5 -> 5.01:decimal',
				// 兩邊都不是字面值的大小比較互換比較子；`eq` 不換。
				'predicates/outnumbered/predicate toggle gt -> gte',
				'predicates/pricey/predicate/args/1 decrease 300:money -> 299:money',
				'predicates/pricey/predicate/args/1 increase 300:money -> 301:money',
				'predicates/listed/predicate/args/1/0 decrease 3 -> 2',
				'predicates/listed/predicate/args/1/0 increase 3 -> 4',
				'predicates/listed/predicate/args/1/1 decrease 7 -> 6',
				'predicates/listed/predicate/args/1/1 increase 7 -> 8',
			])
		expect(truncated)
			.toBe(false)
	})

	it('returns the changed definition and leaves the rest, including properties, alone', () => {
		const { mutants } = mutantsOf(shop)
		expect(mutants[0]!.definition)
			.toEqual({ ...shop, formulas: { ...shop.formulas, fee: { type: whole, expression: when(is('gte', noun('amount'), int('499')), int('0'), int('60')) } } })
		expect(mutants[10]!.definition)
			.toEqual({ ...shop, predicates: { ...shop.predicates, outnumbered: { predicate: is('gte', noun('amount'), noun('qty')) } } })
		// 幣別留著。
		expect(mutants[11])
			.toMatchObject({ before: { type: 'money', currency: 'TWD', value: '300' }, after: { type: 'money', currency: 'TWD', value: '299' } })
		expect(shop.formulas!.fee!.expression)
			.toEqual(when(is('gte', noun('amount'), int('500')), int('0'), int('60')))
		for (const mutant of mutants) {
			expect(valid(mutant.definition))
				.toBeDefined()
		}
	})

	it('toggles every ordering comparison without a literal side, and moves a literal beside a finer side by that side\'s step', () => {
		const definition: ExpressionDefinition = {
			nouns: { a: { type: { type: 'decimal', scale: 2, min: '0', max: '9' } }, b: { type: { type: 'decimal', scale: 2, min: '0', max: '9' } } },
			predicates: {
				ordered: { predicate: { op: 'all', args: [is('gte', noun('a'), noun('b')), is('lt', noun('a'), noun('b')), is('lte', noun('a'), noun('b')), is('neq', noun('a'), noun('b'))] } },
				round: { predicate: is('lte', dec('5.00'), noun('a')) },
				fine: { predicate: is('eq', noun('a'), dec('0.995')) },
			},
		}
		expect(mutantsOf(definition).mutants.map(shown))
			.toEqual([
				'predicates/ordered/predicate/args/0 toggle gte -> gt',
				'predicates/ordered/predicate/args/1 toggle lt -> lte',
				'predicates/ordered/predicate/args/2 toggle lte -> lt',
				'predicates/round/predicate/args/0 decrease 5.00:decimal -> 4.99:decimal',
				'predicates/round/predicate/args/0 increase 5.00:decimal -> 5.01:decimal',
				// 字面值比另一邊細：格點還是另一邊的（0.01），字面值自己的位數照舊。
				'predicates/fine/predicate/args/1 decrease 0.995:decimal -> 0.985:decimal',
				'predicates/fine/predicate/args/1 increase 0.995:decimal -> 1.005:decimal',
			])
	})

	it('moves a literal by the step of the side it is compared with, so a finer literal still changes the comparison', () => {
		// x 是整數：`x >= 1.5` 就是 `x >= 2`。移 0.1 的 1.4 和 1.6 都和原本的等價，量不出例子夠不夠；移一個整數才分得出來。
		const definition: ExpressionDefinition = {
			nouns: { x: { type: integer({ min: '0', max: '10' }) } },
			predicates: { half: { predicate: is('gte', noun('x'), dec('1.5')) }, even: { predicate: is('lt', dec('2.0'), noun('x')) } },
		}
		// `in` 的選項照被測的那一邊：scale 2 的 a 和 2 比，移 0.01。
		const listed: ExpressionDefinition = {
			nouns: { a: { type: { type: 'decimal', scale: 2, min: '0', max: '9' } } },
			predicates: { listed: { predicate: { op: 'in', args: [noun('a'), [int('2'), dec('3.5')]] } } },
		}
		expect(mutantsOf(listed).mutants.map(shown))
			.toEqual([
				'predicates/listed/predicate/args/1/0 decrease 2 -> 1.99:decimal',
				'predicates/listed/predicate/args/1/0 increase 2 -> 2.01:decimal',
				'predicates/listed/predicate/args/1/1 decrease 3.5:decimal -> 3.49:decimal',
				'predicates/listed/predicate/args/1/1 increase 3.5:decimal -> 3.51:decimal',
			])
		expect(lines(assess(definition)))
			.toEqual([
				'predicates/half/predicate/args/1 decrease 1.5:decimal -> 0.5:decimal: survived sample {"x":"1"} false -> {"status":"value","value":true}',
				'predicates/half/predicate/args/1 increase 1.5:decimal -> 2.5:decimal: survived sample {"x":"2"} true -> {"status":"value","value":false}',
				'predicates/even/predicate/args/0 decrease 2.0:decimal -> 1:decimal: survived sample {"x":"2"} false -> {"status":"value","value":true}',
				'predicates/even/predicate/args/0 increase 2.0:decimal -> 3:decimal: survived sample {"x":"3"} true -> {"status":"value","value":false}',
			])
	})

	it('leaves out a mutant that is not a valid definition', () => {
		const definition: ExpressionDefinition = { nouns: { n: { type: integer({ min: '0', max: '9' }) } }, predicates: { top: { predicate: is('gte', noun('n'), int('9')) } } }
		// 字面值最多一位數：10 不是合法的定義。
		expect(mutantsOf(definition, {}, { maxDigits: 1 }).mutants.map(shown))
			.toEqual(['predicates/top/predicate/args/1 decrease 9 -> 8'])
		expect(mutantsOf(definition).mutants.map(shown))
			.toEqual(['predicates/top/predicate/args/1 decrease 9 -> 8', 'predicates/top/predicate/args/1 increase 9 -> 10'])
	})

	it('stops at the limit and says whether there are more', () => {
		expect(DEFAULT_EXPRESSION_MUTANT_LIMIT)
			.toBe(200)
		const five = mutantsOf(shop, { limit: 5 })
		expect([five.mutants.length, five.truncated])
			.toEqual([5, true])
		expect(five.mutants.map(shown))
			.toEqual(mutantsOf(shop).mutants.slice(0, 5)
				.map(shown))
		const exact = mutantsOf(shop, { limit: 17 })
		expect([exact.mutants.length, exact.truncated])
			.toEqual([17, false])
		expect(mutantsOf(shop, { limit: 0 }))
			.toEqual({ success: true, mutants: [], truncated: true })
		expect(mutantsOf({ nouns: shop.nouns, predicates: { same: shop.predicates!.same! } }, { limit: 0 }))
			.toEqual({ success: true, mutants: [], truncated: false })
		expect(assess(shop, [], { limit: 3 }))
			.toMatchObject({ truncated: true, results: [{}, {}, {}] })
	})

	it('changes only the formulas and predicates named in within, and counts the limit on those', () => {
		expect(mutantsOf(shop, { within: { formulas: ['total', 'fee'], predicates: ['outnumbered'] } }).mutants.map(shown))
			.toEqual([
				'formulas/fee/expression/condition/args/1 decrease 500 -> 499',
				'formulas/fee/expression/condition/args/1 increase 500 -> 501',
				'formulas/fee/expression/then decrease 0 -> -1',
				'formulas/fee/expression/then increase 0 -> 1',
				'formulas/fee/expression/else decrease 60 -> 59',
				'formulas/fee/expression/else increase 60 -> 61',
				'predicates/outnumbered/predicate toggle gt -> gte',
			])
		// 沒列的那一種一個都不改；`limit` 只算列出的。
		expect(mutantsOf(shop, { within: { predicates: ['pricey'] }, limit: 2 }))
			.toMatchObject({ mutants: [{ path: ['predicates', 'pricey', 'predicate', 'args', 1], change: 'decrease' }, { change: 'increase' }], truncated: false })
		expect(mutantsOf(shop, { within: { predicates: ['pricey'] }, limit: 1 }))
			.toMatchObject({ mutants: [{ change: 'decrease' }], truncated: true })
		expect(mutantsOf(shop, { within: {} }))
			.toEqual({ success: true, mutants: [], truncated: false })
		// 判斷用同一個範圍：向量照樣看整份定義，`total` 的預期抓得到 `fee` 的 mutant。
		const assessed = assess(shop, [{ inputs: { amount: '499' }, formulas: { total: '559' } }, { inputs: { amount: '500' }, formulas: { total: '500' } }], { within: { formulas: ['fee'] } })
		expect(assessed.results.map(item => item.mutant.path.slice(0, 2)
			.join('/')))
			.toEqual(Array.from({ length: 6 })
				.fill('formulas/fee'))
		expect(assessed.results.map(item => item.verdict))
			.toEqual(Array.from({ length: 6 })
				.fill('killed'))
	})

	it('rejects a within that is not lists of names of the definition', () => {
		const cases: [unknown, (string | number)[], string][] = [
			[[], [], 'Expected an object with formulas and predicates'],
			[{ nouns: ['amount'] }, [], 'Expected an object with formulas and predicates'],
			[{ formulas: 'fee' }, ['formulas'], 'Expected an array of names'],
			[{ predicates: { cheap: true } }, ['predicates'], 'Expected an array of names'],
			[{ formulas: ['fee', 'cheap'] }, ['formulas', 1], 'Unknown formula "cheap"'],
			[{ predicates: ['fee'] }, ['predicates', 0], 'Unknown predicate "fee"'],
			[{ formulas: [3] }, ['formulas', 0], 'Unknown formula 3'],
			[{ formulas: ['toString'] }, ['formulas', 0], 'Unknown formula "toString"'],
		]
		for (const [within, path, message] of cases) {
			const rejected = { success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['within', ...path], message }] }
			expect(generateExpressionMutants(valid(shop), { within: within as never }))
				.toEqual(rejected)
			expect(assessExpressionMutants(valid(shop), [], { within: within as never }))
				.toEqual(rejected)
		}
		// 定義沒有那一種時也是不認得的名稱。
		expect(generateExpressionMutants(valid({ nouns: shop.nouns, formulas: { fee: shop.formulas!.fee! } }), { within: { predicates: ['cheap'] } }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID', path: ['within', 'predicates', 0] }] })
	})

	it('rejects an invalid limit and a definition that was not validated', () => {
		for (const limit of [-1, 1.5, '3', Number.NaN]) {
			expect(() => generateExpressionMutants(valid(shop), { limit: limit as number }))
				.toThrow(new RangeError('Invalid expression mutant option: limit.'))
			expect(() => assessExpressionMutants(valid(shop), [], { limit: limit as number }))
				.toThrow(new RangeError('Invalid expression mutant option: limit.'))
		}
		expect(() => assessExpressionMutants(valid(shop), [], { samples: -1 }))
			.toThrow(new RangeError('Invalid expression sampling option: samples.'))
		expect(() => assessExpressionMutants(valid(shop), [], { limits: { maxNodes: -1 } }))
			.toThrow(new RangeError('Invalid expression proof limit: maxNodes.'))
		const rejected = { success: false, diagnostics: [expect.objectContaining({ code: 'DEFINITION_NOT_VALIDATED' })] }
		expect(generateExpressionMutants({} as never))
			.toEqual(rejected)
		expect(assessExpressionMutants({} as never, []))
			.toEqual(rejected)
	})
})

describe('mutants caught by test vectors', () => {
	const vectors: ExpressionMutantVector[] = [
		{ inputs: { amount: '499' }, formulas: { fee: '60' } },
		// `total` 引用 `fee`：改 `fee` 的 mutant 也抓得到；預期值依數學上的值比較。
		{ inputs: { amount: '500' }, formulas: { total: '500.0' } },
		{ inputs: { price: '4.99', amount: '3', qty: '3' }, predicates: { cheap: true, same: true } },
	]

	it('reports the first vector that is consistent on the original and not on the mutant', () => {
		const result = assess(shop, vectors, { limit: 10 })
		expect(lines(result))
			.toEqual([
				'formulas/fee/expression/condition/args/1 decrease 500 -> 499: killed by 0',
				'formulas/fee/expression/condition/args/1 increase 500 -> 501: killed by 1',
				'formulas/fee/expression/then decrease 0 -> -1: killed by 1',
				'formulas/fee/expression/then increase 0 -> 1: killed by 1',
				'formulas/fee/expression/else decrease 60 -> 59: killed by 0',
				'formulas/fee/expression/else increase 60 -> 61: killed by 0',
				'formulas/discounted/expression/arg/args/1 decrease 0.9:decimal -> 0.8:decimal: survived sample {"price":"0.03"} {"type":"decimal","value":"0.03"} -> {"status":"value","value":{"type":"decimal","value":"0.02"}}',
				'formulas/discounted/expression/arg/args/1 increase 0.9:decimal -> 1.0:decimal: survived sample {"price":"0.06"} {"type":"decimal","value":"0.05"} -> {"status":"value","value":{"type":"decimal","value":"0.06"}}',
				'predicates/cheap/predicate/args/1 decrease 5 -> 4.99:decimal: killed by 2',
				'predicates/cheap/predicate/args/1 increase 5 -> 5.01:decimal: survived sample {"price":"5"} false -> {"status":"value","value":true}',
			])
		expect([result.status, result.truncated])
			.toEqual(['complete', true])
		// 結果裡的 mutant 不帶改過的定義。
		expect(result.results[0]!.mutant)
			.toEqual({ path: ['formulas', 'fee', 'expression', 'condition', 'args', 1], change: 'decrease', before: { type: 'integer', value: '500' }, after: { type: 'integer', value: '499' } })
	})

	it('ignores vectors that are not consistent on the original', () => {
		const useless: ExpressionMutantVector[] = [
			// 預期值本來就不對。
			{ inputs: { amount: '499' }, formulas: { fee: '0' } },
			// 輸入超出範圍、少了名詞。
			{ inputs: { amount: '5000' }, formulas: { fee: '0' } },
			{ inputs: {}, formulas: { fee: '60' } },
			// 預期值和型別對不上。
			{ inputs: { amount: '499' }, formulas: { fee: true } },
			{ inputs: { amount: '499' }, formulas: { fee: 'sixty' } },
			{ inputs: { amount: '499', qty: '1' }, predicates: { outnumbered: false } },
			// 什麼都沒寫的向量在哪一份定義上都一致。
			{ inputs: {} },
		]
		expect(lines(assess(shop, useless)))
			.toEqual(lines(assess(shop)))
		// 抓得到的有兩個時，回報前面那個。
		expect(lines(assess(shop, [...useless, vectors[0]!, vectors[0]!], { limit: 1 })))
			.toEqual(['formulas/fee/expression/condition/args/1 decrease 500 -> 499: killed by 7'])
	})

	it('catches a mutant on which an expected value can no longer be computed', () => {
		const definition: ExpressionDefinition = {
			nouns: { qty: { type: integer({ min: '0', max: '10' }) } },
			formulas: { share: { type: whole, expression: { op: 'div', args: [int('100'), add(noun('qty'), int('1'))], scale: 0, rounding: 'down' } } },
		}
		expect(lines(assess(definition, [{ inputs: { qty: '0' }, formulas: { share: '100' } }])))
			.toEqual([
				'formulas/share/expression/args/0 decrease 100 -> 99: killed by 0',
				'formulas/share/expression/args/0 increase 100 -> 101: killed by 0',
				// 除數變成 qty + 0：qty 是 0 時除以 0。
				'formulas/share/expression/args/1/args/1 decrease 1 -> 0: killed by 0',
				'formulas/share/expression/args/1/args/1 increase 1 -> 2: killed by 0',
			])
		expect(assess(definition).results[2])
			.toMatchObject({ verdict: 'survived', found: 'sample', minimal: true, witness: { inputs: { qty: '0' }, formula: 'share', before: { type: 'integer', value: '100' }, after: { status: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO' } } } })
	})

	it('rejects vectors that are not written as vectors', () => {
		const rejected = (vectors: unknown, path: (string | number)[]): void => {
			const result = assessExpressionMutants(valid(shop), vectors as ExpressionMutantVector[])
			expect(result, JSON.stringify(vectors))
				.toEqual({ success: false, diagnostics: [expect.objectContaining({ code: 'QUERY_INVALID', path: ['vectors', ...path] })] })
		}
		rejected({}, [])
		rejected([null], [0])
		rejected([[]], [0])
		rejected([{ inputs: {}, outputs: {} }], [0])
		rejected([{ formulas: {} }], [0, 'inputs'])
		rejected([{ inputs: [] }], [0, 'inputs'])
		rejected([{ inputs: {} }, { inputs: {}, formulas: [] }], [1, 'formulas'])
		rejected([{ inputs: {}, predicates: 'cheap' }], [0, 'predicates'])
		rejected([{ inputs: {}, formulas: { cheap: true } }], [0, 'formulas', 'cheap'])
		rejected([{ inputs: {}, predicates: { fee: true } }], [0, 'predicates', 'fee'])
		rejected([{ inputs: {}, formulas: { fee: 60 } }], [0, 'formulas', 'fee'])
		rejected([{ inputs: {}, predicates: { cheap: 'true' } }], [0, 'predicates', 'cheap'])
		rejected([{ inputs: {}, formulas: { toString: '1' } }], [0, 'formulas', 'toString'])
	})
})

const never = is('lt', noun('amount'), int('0'))
const guarded: ExpressionDefinition = {
	nouns: {
		amount: { type: integer({ min: '0', max: '1000' }) },
		qty: { type: integer({ min: '0', max: '10' }) },
		lines: { type: { type: 'list', maxItems: 2, fields: { price: integer({ min: '0', max: '50' }) } } },
	},
	formulas: {
		capped: { type: whole, expression: { op: 'min', args: [noun('amount'), int('2000')] } },
		tier: { type: whole, expression: when(is('gte', noun('amount'), int('2000')), int('1'), int('0')) },
		nothing: { type: whole, expression: { op: 'sum', list: 'lines', of: add(field('price'), int('1')), where: is('lt', field('price'), int('0')) } },
	},
	predicates: {
		both: { predicate: { op: 'all', args: [never, is('gte', noun('qty'), int('5'))] } },
		either: { predicate: { op: 'any', args: [is('gte', noun('amount'), int('0')), is('gte', noun('qty'), int('5'))] } },
		covered: { predicate: { op: 'any', args: [is('gte', noun('amount'), int('400')), is('gte', noun('amount'), int('500'))] } },
	},
}

describe('mutants no vector could catch', () => {
	it('excludes what range analysis shows cannot matter, and what the proof layer proves equal', () => {
		expect(lines(assess(guarded)))
			.toEqual([
				// amount 最多 1000：`min` 永遠取 amount。區間分析只知道兩邊的範圍相同，線性整數算術才證得出值相同。
				'formulas/capped/expression/args/1 decrease 2000 -> 1999: equivalent linear',
				'formulas/capped/expression/args/1 increase 2000 -> 2001: equivalent linear',
				// 門檻在範圍外：比較的結果在兩邊都確定是不成立。
				'formulas/tier/expression/condition/args/1 decrease 2000 -> 1999: equivalent interval',
				'formulas/tier/expression/condition/args/1 increase 2000 -> 2001: equivalent interval',
				// `then` 永遠走不到。
				'formulas/tier/expression/then decrease 1 -> 0: equivalent interval',
				'formulas/tier/expression/then increase 1 -> 2: equivalent interval',
				'formulas/tier/expression/else decrease 0 -> -1: survived sample {"amount":"0"} {"type":"integer","value":"0"} -> {"status":"value","value":{"type":"integer","value":"-1"}}',
				'formulas/tier/expression/else increase 0 -> 1: survived sample {"amount":"0"} {"type":"integer","value":"0"} -> {"status":"value","value":{"type":"integer","value":"1"}}',
				// 篩選條件永遠不成立：`of` 不會求值。
				'formulas/nothing/expression/where/args/1 decrease 0 -> -1: equivalent interval',
				'formulas/nothing/expression/where/args/1 increase 0 -> 1: survived sample {"lines":[{"price":"0"}]} {"type":"integer","value":"0"} -> {"status":"value","value":{"type":"integer","value":"1"}}',
				'formulas/nothing/expression/of/args/1 decrease 1 -> 0: equivalent interval',
				'formulas/nothing/expression/of/args/1 increase 1 -> 2: equivalent interval',
				// `all` 在第一個條件就確定不成立，後面的不會求值。
				'predicates/both/predicate/args/0/args/1 decrease 0 -> -1: equivalent interval',
				'predicates/both/predicate/args/0/args/1 increase 0 -> 1: survived sample {"amount":"0","qty":"5"} false -> {"status":"value","value":true}',
				'predicates/both/predicate/args/1/args/1 decrease 5 -> 4: equivalent interval',
				'predicates/both/predicate/args/1/args/1 increase 5 -> 6: equivalent interval',
				// `any` 在第一個條件就確定成立。
				'predicates/either/predicate/args/0/args/1 decrease 0 -> -1: equivalent interval',
				'predicates/either/predicate/args/0/args/1 increase 0 -> 1: survived sample {"amount":"0","qty":"0"} true -> {"status":"value","value":false}',
				'predicates/either/predicate/args/1/args/1 decrease 5 -> 4: equivalent interval',
				'predicates/either/predicate/args/1/args/1 increase 5 -> 6: equivalent interval',
				'predicates/covered/predicate/args/0/args/1 decrease 400 -> 399: survived sample {"amount":"399"} false -> {"status":"value","value":true}',
				'predicates/covered/predicate/args/0/args/1 increase 400 -> 401: survived sample {"amount":"400"} true -> {"status":"value","value":false}',
				// 過了 500 一定也過了 400：第二個條件改了也沒差，但它不是走不到，要靠證明。
				'predicates/covered/predicate/args/1/args/1 decrease 500 -> 499: equivalent linear',
				'predicates/covered/predicate/args/1/args/1 increase 500 -> 501: equivalent linear',
			])
	})

	it('finds the same examples through the proof layer when sampling is off', () => {
		const sampled = assess(guarded)
		const proved = assess(guarded, [], { samples: 0 })
		expect(lines(proved))
			.toEqual(lines(sampled)
				.map(line => line.replace('survived sample', 'survived proof')))
		expect(proved.results.filter(result => result.verdict === 'survived')
			.map(result => result.verdict === 'survived' && [result.found, result.minimal]))
			.toEqual(Array.from({ length: 7 }, () => ['proof', true]))
		expect(proved.status)
			.toBe('complete')
	})

	it('gives a witness that is a locally minimal input, unless shrinking runs out of steps', () => {
		const definition: ExpressionDefinition = {
			nouns: { amount: { type: integer({ min: '0', max: '1000' }) }, qty: { type: integer({ min: '0', max: '10' }) } },
			formulas: { bonus: { type: whole, expression: when({ op: 'all', args: [is('gte', noun('amount'), int('500')), is('gte', noun('qty'), int('3'))] }, int('7'), int('0')) } },
		}
		const [, , , , then] = assess(definition).results
		expect(then)
			.toMatchObject({ mutant: { path: ['formulas', 'bonus', 'expression', 'then'] }, verdict: 'survived', minimal: true, witness: { inputs: { amount: '500', qty: '3' }, formula: 'bonus', before: { type: 'integer', value: '7' }, after: { status: 'value', value: { type: 'integer', value: '6' } } } })
		const [, , , , rough] = assess(definition, [], { shrinkSteps: 0 }).results
		expect(rough)
			.toMatchObject({ verdict: 'survived', minimal: false })
	})

	it('answers unknown when neither sampling nor the proof layer can tell', () => {
		// amount × qty 最大是 10000，而且湊不出 9998 和 9999：兩個 mutant 其實都等價，但乘法不是線性的，證不出來。
		const definition: ExpressionDefinition = {
			nouns: { amount: { type: integer({ min: '0', max: '1000' }) }, qty: { type: integer({ min: '0', max: '10' }) } },
			formulas: { area: { type: whole, expression: when(is('gte', times(noun('amount'), noun('qty')), int('9999')), int('1'), int('0')) } },
		}
		const result = assess(definition)
		expect(lines(result))
			.toEqual([
				'formulas/area/expression/condition/args/1 decrease 9999 -> 9998: unknown nonlinear',
				'formulas/area/expression/condition/args/1 increase 9999 -> 10000: unknown nonlinear',
				'formulas/area/expression/then decrease 1 -> 0: survived sample {"amount":"1000","qty":"10"} {"type":"integer","value":"1"} -> {"status":"value","value":{"type":"integer","value":"0"}}',
				'formulas/area/expression/then increase 1 -> 2: survived sample {"amount":"1000","qty":"10"} {"type":"integer","value":"1"} -> {"status":"value","value":{"type":"integer","value":"2"}}',
				'formulas/area/expression/else decrease 0 -> -1: survived sample {"amount":"0","qty":"0"} {"type":"integer","value":"0"} -> {"status":"value","value":{"type":"integer","value":"-1"}}',
				'formulas/area/expression/else increase 0 -> 1: survived sample {"amount":"0","qty":"0"} {"type":"integer","value":"0"} -> {"status":"value","value":{"type":"integer","value":"1"}}',
			])
		expect(result.status)
			.toBe('incomplete')
		expect(result.results[0])
			.toMatchObject({ verdict: 'unknown', reason: 'nonlinear', diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['formulas', 'area', 'expression', 'condition', 'args', 0] }] })
		// 預算是 0：線性的也證不出來。
		expect(lines(assess(guarded, [], { limit: 2, limits: { maxNodes: 0 } })))
			.toEqual([
				'formulas/capped/expression/args/1 decrease 2000 -> 1999: unknown budget',
				'formulas/capped/expression/args/1 increase 2000 -> 2001: unknown budget',
			])
	})

	it('answers unknown over a list without maxItems', () => {
		const definition: ExpressionDefinition = {
			nouns: { lines: { type: { type: 'list', fields: { price: integer({ min: '0', max: '50' }) } } } },
			formulas: { capped: { type: whole, expression: { op: 'min', args: [{ op: 'sum', list: 'lines', of: field('price'), where: is('lte', field('price'), int('50')) }, int('100000')] } } },
		}
		expect(lines(assess(definition)))
			.toEqual([
				// 每一筆都通過篩選，但 50 → 49 分得出來。
				'formulas/capped/expression/args/0/where/args/1 decrease 50 -> 49: survived sample {"lines":[{"price":"50"}]} {"type":"integer","value":"50"} -> {"status":"value","value":{"type":"integer","value":"0"}}',
				'formulas/capped/expression/args/0/where/args/1 increase 50 -> 51: equivalent interval',
				'formulas/capped/expression/args/1 decrease 100000 -> 99999: unknown unbounded-list',
				'formulas/capped/expression/args/1 increase 100000 -> 100001: unknown unbounded-list',
			])
	})

	it('gives the same result every time', () => {
		expect(assess(guarded))
			.toEqual(assess(guarded))
		expect(assess(shop, [], { seed: 'a', samples: 20 }))
			.toEqual(assess(shop, [], { seed: 'a', samples: 20 }))
	})
})

const quotient = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => ({ op: 'div', args: [a, b], scale: 0, rounding: 'down' })
// `small` 在 qty 是 10 的時候超出宣告的範圍，引用它的公式和 Predicate 在那裡求不出值。
const fragile: ExpressionDefinition = {
	nouns: { amount: { type: integer({ min: '0', max: '1000' }) }, qty: { type: integer({ min: '0', max: '10' }) } },
	formulas: {
		small: { type: integer({ max: '9' }), expression: noun('qty') },
		padded: { type: whole, expression: add(when(is('eq', noun('qty'), int('10')), int('7'), int('0')), ref('small')) },
		gate: { type: whole, expression: when(is('gte', quotient(int('10'), add(noun('qty'), int('1'))), int('-100')), int('1'), int('0')) },
		spare: { type: whole, expression: when(is('gte', noun('amount'), int('2000')), quotient(int('10'), add(noun('qty'), int('1'))), int('0')) },
		flat: { type: whole, expression: when(is('gte', quotient(int('10'), add(noun('qty'), int('1'))), int('5')), int('3'), int('3')) },
		shaky: { type: whole, expression: when(is('gte', quotient(int('10'), add(noun('qty'), int('0'))), int('5')), int('3'), int('3')) },
	},
	predicates: {
		enough: { predicate: { op: 'any', args: [is('gte', ref('small'), int('3')), { op: 'all', args: [is('eq', noun('qty'), int('10')), is('gte', noun('amount'), int('7'))] }] } },
		skipped: { predicate: { op: 'all', args: [is('lt', noun('amount'), int('0')), is('gte', quotient(int('10'), add(noun('qty'), int('1'))), int('5'))] } },
		stopped: { predicate: { op: 'all', args: [is('lt', ref('small'), int('0')), is('gte', noun('amount'), int('7'))] } },
	},
}

describe('mutants and evaluations that fail', () => {
	const failing = (owner: string, part: string, ...rest: string[]): string[] => lines(assess(fragile))
		.filter(line => line.startsWith(`${owner}/${part}`) && rest.every(text => line.includes(text)))

	it('does not count inputs on which the original cannot be evaluated', () => {
		expect(failing('formulas/padded', 'expression'))
			.toEqual([
				'formulas/padded/expression/args/0/condition/args/1 decrease 10 -> 9: survived sample {"qty":"9"} {"type":"integer","value":"9"} -> {"status":"value","value":{"type":"integer","value":"16"}}',
				// 只有 qty 是 10 的時候分得出來，而那裡原本就求不出值。
				'formulas/padded/expression/args/0/condition/args/1 increase 10 -> 11: equivalent linear',
				'formulas/padded/expression/args/0/then decrease 7 -> 6: equivalent linear',
				'formulas/padded/expression/args/0/then increase 7 -> 8: equivalent linear',
				'formulas/padded/expression/args/0/else decrease 0 -> -1: survived sample {"qty":"0"} {"type":"integer","value":"0"} -> {"status":"value","value":{"type":"integer","value":"-1"}}',
				'formulas/padded/expression/args/0/else increase 0 -> 1: survived sample {"qty":"0"} {"type":"integer","value":"0"} -> {"status":"value","value":{"type":"integer","value":"1"}}',
			])
		expect(failing('predicates/enough', 'predicate/args/1'))
			.toEqual([
				'predicates/enough/predicate/args/1/args/0/args/1 decrease 10 -> 9: equivalent linear',
				'predicates/enough/predicate/args/1/args/0/args/1 increase 10 -> 11: equivalent linear',
				'predicates/enough/predicate/args/1/args/1/args/1 decrease 7 -> 6: equivalent linear',
				'predicates/enough/predicate/args/1/args/1/args/1 increase 7 -> 8: equivalent linear',
			])
	})

	it('does not exclude a mutant that fails where the original has a value, even when the value around it is fixed', () => {
		// 比較的結果在兩邊都確定成立，但除數改成 qty + 0 之後，qty 是 0 時求不出值。
		const [broken, wider] = assess(fragile).results.filter(result => result.mutant.path.join('/') === 'formulas/gate/expression/condition/args/0/args/1/args/1')
		expect(broken)
			.toMatchObject({ verdict: 'survived', found: 'sample', minimal: true, witness: { inputs: { qty: '0' }, formula: 'gate', before: { type: 'integer', value: '1' }, after: { status: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO', path: ['formulas', 'gate', 'expression', 'condition', 'args', 0] } } } })
		expect(wider)
			.toMatchObject({ verdict: 'equivalent', method: 'interval' })
		expect(failing('formulas/gate', 'expression/condition/args/1'))
			.toEqual([
				'formulas/gate/expression/condition/args/1 decrease -100 -> -101: equivalent interval',
				'formulas/gate/expression/condition/args/1 increase -100 -> -99: equivalent interval',
			])
	})

	it('looks only at whether the mutated side can fail when the value around the change is fixed', () => {
		// 兩支的值相同，`if` 的值是確定的；條件裡的除法改了之後會不會失敗才是重點。
		expect(failing('formulas/flat', 'expression/condition'))
			.toEqual([
				'formulas/flat/expression/condition/args/0/args/0 decrease 10 -> 9: equivalent interval',
				'formulas/flat/expression/condition/args/0/args/0 increase 10 -> 11: equivalent interval',
				expect.stringMatching(/^formulas\/flat\/expression\/condition\/args\/0\/args\/1\/args\/1 decrease 1 -> 0: survived sample \{"qty":"0"\} \{"type":"integer","value":"3"\} -> \{"status":"failed","diagnostic":\{"code":"DIVISION_BY_ZERO"/),
				'formulas/flat/expression/condition/args/0/args/1/args/1 increase 1 -> 2: equivalent interval',
				'formulas/flat/expression/condition/args/1 decrease 5 -> 4: equivalent interval',
				'formulas/flat/expression/condition/args/1 increase 5 -> 6: equivalent interval',
			])
		// 原本除以 qty + 0，qty 是 0 時求不出值。改成 qty + 1 之後不會失敗，原本求得出值的地方值都是 3：等價。
		// 其他位置改了之後還是可能失敗，區間分析不敢說，除法又不是線性的：答不出來。
		expect(failing('formulas/shaky', 'expression/condition'))
			.toEqual([
				'formulas/shaky/expression/condition/args/0/args/0 decrease 10 -> 9: unknown nonlinear',
				'formulas/shaky/expression/condition/args/0/args/0 increase 10 -> 11: unknown nonlinear',
				expect.stringMatching(/^formulas\/shaky\/expression\/condition\/args\/0\/args\/1\/args\/1 decrease 0 -> -1: survived sample \{"qty":"1"\} \{"type":"integer","value":"3"\} -> \{"status":"failed","diagnostic":\{"code":"DIVISION_BY_ZERO"/),
				'formulas/shaky/expression/condition/args/0/args/1/args/1 increase 0 -> 1: equivalent interval',
				'formulas/shaky/expression/condition/args/1 decrease 5 -> 4: unknown nonlinear',
				'formulas/shaky/expression/condition/args/1 increase 5 -> 6: unknown nonlinear',
			])
		expect(assess(fragile).status)
			.toBe('incomplete')
	})

	it('excludes a change in a place that is never evaluated, even one that would fail there', () => {
		expect(failing('formulas/spare', 'expression/then'))
			.toEqual([
				'formulas/spare/expression/then/args/0 decrease 10 -> 9: equivalent interval',
				'formulas/spare/expression/then/args/0 increase 10 -> 11: equivalent interval',
				'formulas/spare/expression/then/args/1/args/1 decrease 1 -> 0: equivalent interval',
				'formulas/spare/expression/then/args/1/args/1 increase 1 -> 2: equivalent interval',
			])
		expect(failing('predicates/skipped', 'predicate/args/1'))
			.toEqual([
				'predicates/skipped/predicate/args/1/args/0/args/0 decrease 10 -> 9: equivalent interval',
				'predicates/skipped/predicate/args/1/args/0/args/0 increase 10 -> 11: equivalent interval',
				'predicates/skipped/predicate/args/1/args/0/args/1/args/1 decrease 1 -> 0: equivalent interval',
				'predicates/skipped/predicate/args/1/args/0/args/1/args/1 increase 1 -> 2: equivalent interval',
				'predicates/skipped/predicate/args/1/args/1 decrease 5 -> 4: equivalent interval',
				'predicates/skipped/predicate/args/1/args/1 increase 5 -> 6: equivalent interval',
			])
		// 第一個條件可能求不出值，但求得出來時一定不成立：後面的照樣走不到。
		expect(failing('predicates/stopped', 'predicate'))
			.toEqual([
				'predicates/stopped/predicate/args/0/args/1 decrease 0 -> -1: equivalent linear',
				'predicates/stopped/predicate/args/0/args/1 increase 0 -> 1: survived sample {"amount":"7","qty":"0"} false -> {"status":"value","value":true}',
				'predicates/stopped/predicate/args/1/args/1 decrease 7 -> 6: equivalent interval',
				'predicates/stopped/predicate/args/1/args/1 increase 7 -> 8: equivalent interval',
			])
		// 抽樣關掉時，除法不是線性的，證明層答不出來的照實說。
		const proved = assess(fragile, [], { samples: 0 })
		expect(lines(proved)
			.filter(line => line.includes('unknown') && /gate|spare|skipped/.test(line)))
			.toEqual([
				'formulas/gate/expression/condition/args/0/args/1/args/1 decrease 1 -> 0: unknown nonlinear',
				'formulas/gate/expression/then decrease 1 -> 0: unknown nonlinear',
				'formulas/gate/expression/then increase 1 -> 2: unknown nonlinear',
				'formulas/spare/expression/else decrease 0 -> -1: unknown nonlinear',
				'formulas/spare/expression/else increase 0 -> 1: unknown nonlinear',
				'predicates/skipped/predicate/args/0/args/1 increase 0 -> 1: unknown nonlinear',
			])
		expect(lines(proved)
			.filter(line => line.includes('equivalent')))
			.toEqual(lines(assess(fragile))
				.filter(line => line.includes('equivalent')))
	})
})
