// `proveExpression` 的結果（W-03b2 驗收 3、4）：證明、反例、沒有完成和原因，以及用的方法。和「把每一組輸入都求值」
// 的比對在 proof-properties.unit.test.ts。
import type { ExpressionClaim, ExpressionProofLimits } from './proof'
import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression } from './definition'
import { evaluateExpression } from './evaluation'
import { DEFAULT_EXPRESSION_PROOF_LIMITS, proveExpression } from './proof'

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const money = (value: string): ExpressionNode => ({ literal: { type: 'money', currency: 'TWD', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const ref = (name: string): ExpressionNode => ({ formula: name })
const field = (name: string): ExpressionNode => ({ field: name })
const is = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const twd = (range: { min?: string, max?: string } = {}) => ({ type: 'money' as const, currency: 'TWD', scale: 2, ...range })

function valid(definition: unknown, limits?: Parameters<typeof defineExpression>[1]) {
	const result = defineExpression(definition, limits)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

/** 一張訂單：明細的小計已經算好（lineTotal），所以整份定義在線性片段裡。 */
const order: ExpressionDefinition = {
	nouns: {
		items: { type: { type: 'list', maxItems: 3, fields: { lineTotal: twd({ min: '0', max: '1000' }), gift: { type: 'boolean' } } } },
		coupon: { type: twd({ min: '0', max: '500' }) },
		member: { type: { type: 'boolean' } },
	},
	formulas: {
		subtotal: { type: twd({ min: '0' }), expression: { op: 'sum', list: 'items', of: field('lineTotal') } },
		payable: { type: twd({ min: '0' }), expression: { op: 'sum', list: 'items', of: field('lineTotal'), where: is('eq', field('gift'), { literal: { type: 'boolean', value: false } }) } },
		rate: { type: { type: 'decimal', scale: 2 }, expression: { op: 'if', condition: is('eq', noun('member'), { literal: { type: 'boolean', value: true } }), then: { literal: { type: 'decimal', value: '0.05' } }, else: { literal: { type: 'decimal', value: '0' } } } },
		memberDiscount: { type: twd({ min: '0' }), expression: { op: 'if', condition: is('eq', noun('member'), { literal: { type: 'boolean', value: true } }), then: { op: 'mul', args: [ref('payable'), { literal: { type: 'decimal', value: '0.05' } }], scale: 2, rounding: 'half-up' }, else: money('0') } },
		total: { type: twd({ min: '0' }), expression: { op: 'sub', args: [{ op: 'sub', args: [ref('payable'), ref('memberDiscount')] }, noun('coupon')] } },
	},
	predicates: {
		payableWithinSubtotal: { predicate: is('lte', ref('payable'), ref('subtotal')) },
		subtotalBounded: { predicate: is('lte', ref('subtotal'), money('3000')) },
		discountSmall: { predicate: is('lte', { op: 'mul', args: [ref('memberDiscount'), int('20')] }, { op: 'add', args: [ref('payable'), money('1')] }) },
		couponCovered: { predicate: is('lte', noun('coupon'), { op: 'sub', args: [ref('payable'), ref('memberDiscount')] }) },
		totalBelowSubtotal: { predicate: is('lte', ref('total'), ref('subtotal')) },
		free: { predicate: is('eq', ref('total'), money('0')) },
		subtotalHuge: { predicate: is('gt', ref('subtotal'), money('3000')) },
	},
}

describe('proveExpression results', () => {
	const handle = () => valid(order)

	it('proves by range analysis when the ranges alone decide the claim', () => {
		expect(proveExpression(handle(), 'subtotalBounded'))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(handle(), { kind: 'always', predicate: 'subtotalBounded' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(handle(), { kind: 'never', predicate: 'subtotalHuge' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(handle(), { kind: 'range', formula: 'subtotal' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(handle(), { kind: 'defined', formula: 'payable' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(handle(), { kind: 'defined', predicate: 'subtotalBounded' }))
			.toEqual({ status: 'proved', method: 'interval' })
		// 區間分析不看前提：沒有前提都成立，有前提也成立。
		expect(proveExpression(handle(), { kind: 'always', predicate: 'subtotalBounded', assume: 'free' }))
			.toEqual({ status: 'proved', method: 'interval' })
	})

	it('proves by linear integer arithmetic when the claim relates two values', () => {
		// 兩個公式的值域都是 0..3000，區間分析比不出大小；逐筆展開之後每一筆的 payable 都不超過 subtotal。
		expect(proveExpression(handle(), 'payableWithinSubtotal'))
			.toEqual({ status: 'proved', method: 'linear' })
		// 5% 四捨五入到分：折扣的 20 倍不超過 payable 加 1 元（捨入最多差半分）。
		expect(proveExpression(handle(), 'discountSmall'))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(handle(), { kind: 'range', formula: 'memberDiscount' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(handle(), { kind: 'range', formula: 'total', assume: 'couponCovered' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(handle(), { kind: 'defined', formula: 'total', assume: 'couponCovered' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(handle(), { kind: 'always', predicate: 'totalBelowSubtotal' }))
			.toEqual({ status: 'proved', method: 'linear' })
		// 前提永遠不成立時，主張對「前提成立的輸入」空洞地成立；區間分析不看前提，所以是線性整數算術證的。
		expect(proveExpression(handle(), { kind: 'never', predicate: 'free', assume: 'subtotalHuge' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(handle(), { kind: 'always', predicate: 'free', assume: 'subtotalHuge' }))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('returns a counterexample that evaluation confirms', () => {
		const cases: [ExpressionClaim, (result: Extract<ReturnType<typeof evaluateExpression>, { success: true }>) => boolean][] = [
			['couponCovered', result => result.predicates.couponCovered!.status === 'value' && result.predicates.couponCovered!.value === false],
			[{ kind: 'never', predicate: 'free' }, result => result.predicates.free!.status === 'value' && result.predicates.free!.value === true],
			[{ kind: 'range', formula: 'total' }, result => result.formulas.total!.status === 'failed' && result.formulas.total!.diagnostic.code === 'RESULT_OUT_OF_RANGE'],
			[{ kind: 'defined', formula: 'total' }, result => result.formulas.total!.status === 'failed'],
			[{ kind: 'defined', predicate: 'free' }, result => result.predicates.free!.status === 'failed'],
			[{ kind: 'always', predicate: 'free', assume: 'couponCovered' }, result => result.predicates.couponCovered!.status === 'value' && result.predicates.couponCovered!.value && result.predicates.free!.status === 'value' && !result.predicates.free!.value],
		]
		for (const [claim, violated] of cases) {
			const result = proveExpression(handle(), claim)
			if (result.status !== 'counterexample')
				throw new Error(`${JSON.stringify(claim)}: ${JSON.stringify(result)}`)
			expect(result.method)
				.toBe('linear')
			const evaluated = evaluateExpression(handle(), result.inputs)
			if (!evaluated.success)
				throw new Error(JSON.stringify(evaluated.diagnostics))
			expect(violated(evaluated), JSON.stringify([claim, result.inputs]))
				.toBe(true)
		}
	})

	it('writes counterexample numbers as canonical decimals and lists only the nouns the claim uses', () => {
		const single = valid({
			nouns: {
				amount: { type: twd({ min: '0', max: '10.50' }) },
				quantity: { type: { type: 'integer', min: '1', max: '3' } },
				tier: { type: { type: 'enum', values: ['basic', 'plus'] } },
				express: { type: { type: 'boolean' } },
				unused: { type: { type: 'integer' } },
				lines: { type: { type: 'list', maxItems: 2, fields: { weight: { type: 'decimal', scale: 1, min: '0.5', max: '0.5' }, fragile: { type: 'boolean' } } } },
			},
			predicates: {
				belowMax: { predicate: is('lt', noun('amount'), money('10.50')) },
				notTopQuantity: { predicate: is('lt', noun('quantity'), int('3')) },
				basic: { predicate: is('eq', noun('tier'), { literal: { type: 'enum', value: 'basic' } }) },
				slow: { predicate: is('eq', noun('express'), { literal: { type: 'boolean', value: false } }) },
				light: { predicate: is('lt', { op: 'sum', list: 'lines', of: field('weight'), where: is('eq', field('fragile'), { literal: { type: 'boolean', value: true } }) }, { literal: { type: 'decimal', value: '1' } }) },
			},
		})
		// 每個主張只有一個反例。
		expect(proveExpression(single, 'belowMax'))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { amount: '10.5' } })
		expect(proveExpression(single, 'notTopQuantity'))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { quantity: '3' } })
		expect(proveExpression(single, 'basic'))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { tier: 'plus' } })
		expect(proveExpression(single, 'slow'))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { express: true } })
		expect(proveExpression(single, 'light'))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { lines: [{ weight: '0.5', fragile: true }, { weight: '0.5', fragile: true }] } })
		expect(proveExpression(single, { kind: 'never', predicate: 'belowMax', assume: 'notTopQuantity' }))
			.toMatchObject({ status: 'counterexample', inputs: { amount: expect.any(String), quantity: expect.any(String) } })
	})

	it('returns the same result every time', () => {
		for (const claim of ['couponCovered', 'payableWithinSubtotal', { kind: 'range', formula: 'total' }, { kind: 'defined', formula: 'total' }] as ExpressionClaim[]) {
			expect(proveExpression(valid(order), claim))
				.toEqual(proveExpression(handle(), claim))
		}
	})

	it('treats inputs whose evaluation fails as outside the claim', () => {
		const partial = valid({
			nouns: { n: { type: { type: 'integer', min: '-1', max: '2' } } },
			formulas: {
				narrow: { type: { type: 'integer', min: '0', max: '2' }, expression: noun('n') },
				broken: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('n'), int('0')], scale: 0, rounding: 'floor' } },
			},
			predicates: {
				nonNegative: { predicate: is('gte', ref('narrow'), int('0')) },
				negative: { predicate: is('lt', ref('narrow'), int('0')) },
				onBroken: { predicate: is('gt', ref('broken'), int('0')) },
				onN: { predicate: is('gte', noun('n'), int('0')) },
			},
		})
		// narrow 在 n 是 −1 時求不出值：那一組輸入不算反例，但 `defined` 和 `range` 會找到它。
		expect(proveExpression(partial, 'nonNegative'))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(partial, { kind: 'never', predicate: 'negative' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(partial, { kind: 'defined', predicate: 'nonNegative' }))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { n: '-1' } })
		expect(proveExpression(partial, { kind: 'range', formula: 'narrow' }))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { n: '-1' } })
		expect(proveExpression(partial, { kind: 'range', formula: 'narrow', assume: 'onN' }))
			.toEqual({ status: 'proved', method: 'linear' })
		// 前提求不出值的輸入也不算：nonNegative 求得出值時 n 不是 −1。
		expect(proveExpression(partial, { kind: 'always', predicate: 'onN', assume: 'nonNegative' }))
			.toEqual({ status: 'proved', method: 'linear' })
		// 一定失敗的公式：值的主張沒有反例，`defined` 的反例是任何一組輸入。
		expect(proveExpression(partial, 'onBroken'))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(partial, { kind: 'never', predicate: 'onBroken' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(partial, { kind: 'range', formula: 'broken' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(partial, { kind: 'defined', formula: 'broken' }))
			.toMatchObject({ status: 'counterexample', method: 'linear' })
	})

	it('sums terms that have no bound on one side or on both sides', () => {
		const sumOf = (name: string, where?: ExpressionPredicate): ExpressionNode => ({ op: 'sum', list: 'entries', of: field(name), ...(where ? { where } : {}) })
		const marked = is('eq', field('marked'), { literal: { type: 'boolean', value: true } })
		const unmarked = is('eq', field('marked'), { literal: { type: 'boolean', value: false } })
		const handle = valid({
			nouns: {
				entries: { type: { type: 'list', maxItems: 2, fields: { gain: { type: 'integer', min: '0' }, loss: { type: 'integer', max: '0' }, change: { type: 'integer' }, marked: { type: 'boolean' } } } },
			},
			predicates: {
				// 每一筆的值沒有上界：被計入的項只能寫成「計入時等於值，否則是 0」兩種情況。
				markedGainWithinGain: { predicate: is('lte', sumOf('gain', marked), sumOf('gain')) },
				// 只有上界。
				lossWithinMarkedLoss: { predicate: is('lte', sumOf('loss'), sumOf('loss', marked)) },
				gainWithinMarkedGain: { predicate: is('lte', sumOf('gain'), sumOf('gain', marked)) },
				// 兩邊都沒有界。
				markedChangeIsChange: { predicate: is('eq', sumOf('change', marked), sumOf('change')) },
				noUnmarkedChange: { predicate: is('eq', sumOf('change', unmarked), int('0')) },
			},
		})
		expect(proveExpression(handle, 'markedGainWithinGain'))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(handle, 'lossWithinMarkedLoss'))
			.toEqual({ status: 'proved', method: 'linear' })
		for (const name of ['gainWithinMarkedGain', 'markedChangeIsChange']) {
			const result = proveExpression(handle, name)
			if (result.status !== 'counterexample')
				throw new Error(`${name}: ${JSON.stringify(result)}`)
			const evaluated = evaluateExpression(handle, result.inputs)
			expect(evaluated.success && evaluated.predicates[name], JSON.stringify(result.inputs))
				.toEqual({ status: 'value', value: false })
		}
		expect(proveExpression(handle, { kind: 'always', predicate: 'markedChangeIsChange', assume: 'noUnmarkedChange' }))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('handles a long chain of formulas without recursion along the references', () => {
		const length = 400
		const chain = valid({
			nouns: { start: { type: { type: 'integer', min: '0', max: '5' } } },
			formulas: Object.fromEntries(Array.from({ length }, (_, index) => [`f${index}`, {
				type: { type: 'integer', min: '0' },
				expression: { op: 'add', args: [index === 0 ? noun('start') : ref(`f${index - 1}`), int('1')] },
			}])),
			predicates: {
				bounded: { predicate: is('lte', ref(`f${length - 1}`), int(String(length + 5))) },
				exact: { predicate: is('eq', { op: 'sub', args: [ref(`f${length - 1}`), noun('start')] }, int(String(length))) },
				tooSmall: { predicate: is('lt', ref(`f${length - 1}`), int(String(length + 5))) },
			},
		})
		expect(proveExpression(chain, 'bounded'))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(chain, 'exact'))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(chain, 'tooSmall'))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { start: '5' } })
	})
})

describe('proveExpression: not completed', () => {
	const nouns: ExpressionDefinition['nouns'] = {
		price: { type: { type: 'integer', min: '0', max: '100' } },
		quantity: { type: { type: 'integer', min: '1', max: '10' } },
		items: { type: { type: 'list', fields: { amount: { type: 'integer', min: '0', max: '9' } } } },
		lines: { type: { type: 'list', maxItems: 4, fields: { amount: { type: 'integer', min: '0', max: '9' } } } },
	}
	const handle = () => valid({
		nouns,
		formulas: {
			cost: { type: { type: 'integer' }, expression: { op: 'mul', args: [noun('price'), noun('quantity')] } },
			each: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('price'), noun('quantity')], scale: 0, rounding: 'floor' } },
			total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'items', of: field('amount') } },
			lineTotal: { type: { type: 'integer' }, expression: { op: 'sum', list: 'lines', of: field('amount') } },
		},
		predicates: {
			costCoversPrice: { predicate: is('gte', ref('cost'), noun('price')) },
			costBounded: { predicate: is('lte', ref('cost'), int('1000')) },
			eachWithinPrice: { predicate: is('lte', ref('each'), noun('price')) },
			nested: { predicate: { op: 'all', args: [is('gte', noun('price'), int('0')), is('lte', { op: 'add', args: [int('1'), { op: 'mul', args: [noun('quantity'), noun('price')] }] }, noun('price'))] } },
			totalNonNegative: { predicate: is('gte', ref('total'), int('0')) },
			totalSmall: { predicate: is('lte', ref('total'), int('5')) },
			lineSmall: { predicate: is('lte', ref('lineTotal'), int('35')) },
			lineExact: { predicate: is('eq', { op: 'sub', args: [ref('lineTotal'), ref('lineTotal')] }, int('0')) },
			priceSmall: { predicate: is('lt', noun('price'), int('100')) },
		},
	})

	it('proves defined without looking at the evaluation limits', () => {
		const scaled = valid({
			nouns: { x: { type: { type: 'integer' } } },
			formulas: { tenfold: { type: { type: 'integer' }, expression: { op: 'mul', args: [noun('x'), int('10')] } } },
		})
		expect(proveExpression(scaled, { kind: 'defined', formula: 'tenfold' }))
			.toEqual({ status: 'proved', method: 'interval' })
		// 1,000 位數的輸入乘以 10 之後超過 `maxDigits`：那是求值的上限，不是定義的毛病，不在主張的範圍裡。
		const result = evaluateExpression(scaled, { x: '9'.repeat(1000) }, { formulas: ['tenfold'], predicates: [] })
		expect(result.success && result.formulas.tenfold)
			.toMatchObject({ status: 'failed', diagnostic: { code: 'EVALUATION_LIMIT' } })
	})

	it('computes min and max of constants, so that multiplying or dividing by them stays in the fragment', () => {
		const half: ExpressionNode = { literal: { type: 'decimal', value: '2.5' } }
		const folded = valid({
			nouns: { x: { type: { type: 'integer', min: '-10', max: '10' } } },
			formulas: {
				// max(2, 3) = 3、min(2.5, 3, 2) = 2：兩個都是常數。
				tripled: { type: { type: 'integer' }, expression: { op: 'mul', args: [{ op: 'max', args: [int('2'), int('3')] }, noun('x')] } },
				halved: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('x'), { op: 'min', args: [half, int('3'), int('2')] }], scale: 0, rounding: 'floor' } },
			},
			predicates: {
				tripledIsSix: { predicate: is('eq', ref('tripled'), int('6')) },
				tripledIsFour: { predicate: is('eq', ref('tripled'), int('4')) },
				halvedIsFive: { predicate: is('eq', ref('halved'), int('5')) },
				halvedIsFour: { predicate: is('eq', ref('halved'), int('4')) },
				xIsTen: { predicate: is('eq', noun('x'), int('10')) },
			},
		})
		expect(proveExpression(folded, { kind: 'never', predicate: 'tripledIsSix' }))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { x: '2' } })
		expect(proveExpression(folded, { kind: 'never', predicate: 'tripledIsFour' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(folded, { kind: 'always', predicate: 'halvedIsFive', assume: 'xIsTen' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(folded, { kind: 'never', predicate: 'halvedIsFour', assume: 'xIsTen' }))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('rounds half-even quotients of values that have no bounds', () => {
		const halves = valid({
			nouns: { x: { type: { type: 'integer' } }, y: { type: { type: 'integer', min: '0' } } },
			formulas: {
				half: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('x'), int('2')], scale: 0, rounding: 'half-even' } },
				halfOfY: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('y'), int('2')], scale: 0, rounding: 'half-even' } },
			},
			predicates: {
				halfIsThree: { predicate: is('eq', ref('half'), int('3')) },
				halfIsTwo: { predicate: is('eq', ref('half'), int('2')) },
				halfIsFour: { predicate: is('eq', ref('half'), int('4')) },
				xIsFive: { predicate: is('eq', noun('x'), int('5')) },
				xIsSeven: { predicate: is('eq', noun('x'), int('7')) },
				// 捨入後的兩倍和原值最多差 1。
				close: { predicate: { op: 'all', args: [
					is('lte', { op: 'sub', args: [{ op: 'mul', args: [ref('half'), int('2')] }, noun('x')] }, int('1')),
					is('gte', { op: 'sub', args: [{ op: 'mul', args: [ref('half'), int('2')] }, noun('x')] }, int('-1')),
				] } },
				halfOfYNegative: { predicate: is('lt', ref('halfOfY'), int('0')) },
				halfOfYIsOne: { predicate: is('eq', ref('halfOfY'), int('1')) },
			},
		})
		// 2.5 和 3.5 剛好一半：取偶數的 2 和 4，所以只有 6 會得到 3。
		expect(proveExpression(halves, { kind: 'never', predicate: 'halfIsThree' }))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { x: '6' } })
		expect(proveExpression(halves, { kind: 'always', predicate: 'halfIsTwo', assume: 'xIsFive' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(halves, { kind: 'always', predicate: 'halfIsFour', assume: 'xIsSeven' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(halves, 'close'))
			.toEqual({ status: 'proved', method: 'linear' })
		// 只有下界時：1.5 取偶數是 2，所以只有 2 會得到 1。
		expect(proveExpression(halves, { kind: 'never', predicate: 'halfOfYNegative' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(halves, { kind: 'never', predicate: 'halfOfYIsOne' }))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { y: '2' } })
	})

	it('reports multiplication and division of two inputs as nonlinear, at the operation', () => {
		expect(proveExpression(handle(), 'costCoversPrice'))
			.toEqual({ status: 'incomplete', reason: 'nonlinear', method: 'linear', diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['formulas', 'cost', 'expression'], message: 'Multiplying two operands that both depend on inputs is outside the linear fragment' }] })
		expect(proveExpression(handle(), 'eachWithinPrice'))
			.toEqual({ status: 'incomplete', reason: 'nonlinear', method: 'linear', diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['formulas', 'each', 'expression'], message: 'Dividing by an operand that depends on inputs is outside the linear fragment' }] })
		expect(proveExpression(handle(), { kind: 'never', predicate: 'nested' }))
			.toEqual({ status: 'incomplete', reason: 'nonlinear', method: 'linear', diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['predicates', 'nested', 'predicate', 'args', 1, 'args', 0, 'args', 1], message: 'Multiplying two operands that both depend on inputs is outside the linear fragment' }] })
		// 區間分析不受限：值域就能決定的主張照樣證得出來。
		expect(proveExpression(handle(), 'costBounded'))
			.toEqual({ status: 'proved', method: 'interval' })
	})

	it('points at the nonlinear operation wherever it is nested', () => {
		const product: ExpressionNode = { op: 'mul', args: [noun('a'), noun('b')] }
		const positive = (node: ExpressionNode): ExpressionPredicate => is('gt', node, int('0'))
		const perItem: ExpressionNode = { op: 'mul', args: [field('value'), noun('a')] }
		const formulas: [ExpressionNode, (string | number)[]][] = [
			[{ op: 'add', args: [product, noun('a')] }, ['args', 0]],
			[{ op: 'sub', args: [noun('a'), product] }, ['args', 1]],
			[{ op: 'mul', args: [product, int('2')] }, ['args', 0]],
			[{ op: 'mul', args: [int('2'), product] }, ['args', 1]],
			[{ op: 'div', args: [product, int('2')], scale: 0, rounding: 'floor' }, ['args', 0]],
			[{ op: 'div', args: [int('2'), product], scale: 0, rounding: 'floor' }, ['args', 1]],
			[{ op: 'round', arg: product, scale: 0, rounding: 'floor' }, ['arg']],
			[{ op: 'min', args: [noun('a'), product] }, ['args', 1]],
			[{ op: 'max', args: [product, noun('a')] }, ['args', 0]],
			[{ op: 'if', condition: positive(product), then: noun('a'), else: noun('b') }, ['condition', 'args', 0]],
			[{ op: 'if', condition: positive(noun('a')), then: product, else: noun('b') }, ['then']],
			[{ op: 'if', condition: positive(noun('a')), then: noun('b'), else: product }, ['else']],
			[{ op: 'sum', list: 'rows', of: perItem }, ['of']],
			[{ op: 'sum', list: 'rows', of: field('value'), where: positive(perItem) }, ['where', 'args', 0]],
		]
		const predicates: [ExpressionPredicate, (string | number)[]][] = [
			[{ op: 'not', args: [positive(product)] }, ['args', 0, 'args', 0]],
			[{ op: 'all', args: [positive(noun('a')), positive(product)] }, ['args', 1, 'args', 0]],
			[{ op: 'any', args: [positive(product), positive(noun('a'))] }, ['args', 0, 'args', 0]],
			[{ op: 'in', args: [product, [int('1'), int('2')]] }, ['args', 0]],
			[{ op: 'in', args: [noun('a'), [int('1'), product]] }, ['args', 1, 1]],
			[is('eq', noun('a'), product), ['args', 1]],
			[is('lte', product, noun('a')), ['args', 0]],
		]
		const nouns: ExpressionDefinition['nouns'] = {
			a: { type: { type: 'integer', min: '0', max: '9' } },
			b: { type: { type: 'integer', min: '0', max: '9' } },
			rows: { type: { type: 'list', maxItems: 1, fields: { value: { type: 'integer', min: '0', max: '9' } } } },
		}
		const unsupported = (path: (string | number)[]) => ({ status: 'incomplete', reason: 'nonlinear', method: 'linear', diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path, message: 'Multiplying two operands that both depend on inputs is outside the linear fragment' }] })
		for (const [expression, path] of formulas) {
			// 宣告的範圍比運算式的值域小，區間分析證不出來，才會走到線性整數算術。
			const handle = valid({ nouns, formulas: { target: { type: { type: 'integer', min: '0', max: '1' }, expression } } })
			expect(proveExpression(handle, { kind: 'range', formula: 'target' }), JSON.stringify(expression))
				.toEqual(unsupported(['formulas', 'target', 'expression', ...path]))
		}
		for (const [predicate, path] of predicates) {
			const handle = valid({ nouns, predicates: { target: { predicate } } })
			expect(proveExpression(handle, 'target'), JSON.stringify(predicate))
				.toEqual(unsupported(['predicates', 'target', 'predicate', ...path]))
		}
	})

	it('reports a sum over a list without maxItems as unbounded-list, at the noun', () => {
		expect(proveExpression(handle(), 'totalSmall'))
			.toEqual({ status: 'incomplete', reason: 'unbounded-list', method: 'linear', diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['nouns', 'items'], message: 'The list items has no maxItems, so sums over it cannot be expanded' }] })
		expect(proveExpression(handle(), 'totalNonNegative'))
			.toEqual({ status: 'proved', method: 'interval' })
		// 有 maxItems 的 list 會展開。
		expect(proveExpression(handle(), 'lineSmall'))
			.toMatchObject({ status: 'counterexample', inputs: { lines: [{ amount: '9' }, { amount: '9' }, { amount: '9' }, { amount: '9' }] } })
		expect(proveExpression(handle(), 'lineExact'))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('reports each exhausted budget as budget, with the limit that ran out', () => {
		const limit = (limits: Partial<ExpressionProofLimits>, claim: ExpressionClaim = 'lineSmall') => proveExpression(handle(), claim, { limits })
		const search = { status: 'incomplete', reason: 'budget', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['predicates', 'lineSmall'], message: 'The proof search ran out of budget' }] }
		// 4 筆明細各有「存在」和 amount 兩個變數，sum 的每一筆再用一個輔助變數，一共 12 個。
		expect(limit({ maxVariables: 7 }))
			.toEqual({ status: 'incomplete', reason: 'budget', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['nouns', 'lines'], message: 'The proof needs more than 7 variables' }] })
		expect(limit({ maxVariables: 0 }))
			.toEqual({ status: 'incomplete', reason: 'budget', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['nouns', 'lines'], message: 'The proof needs more than 0 variables' }] })
		expect(limit({ maxVariables: 8 }))
			.toEqual({ status: 'incomplete', reason: 'budget', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['formulas', 'lineTotal', 'expression'], message: 'The proof needs more than 8 variables' }] })
		expect(limit({ maxVariables: 11 }))
			.toEqual({ status: 'incomplete', reason: 'budget', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['formulas', 'lineTotal', 'expression'], message: 'The proof needs more than 11 variables' }] })
		expect(limit({ maxVariables: 12 }).status)
			.toBe('counterexample')
		expect(limit({ maxVariables: 0 }, 'priceSmall'))
			.toEqual({ status: 'incomplete', reason: 'budget', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['nouns', 'price'], message: 'The proof needs more than 0 variables' }] })
		expect(limit({ maxSize: 3 }))
			.toEqual({ status: 'incomplete', reason: 'budget', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['predicates', 'lineSmall'], message: 'The proof needs a formula with more than 3 nodes' }] })
		expect(limit({ maxNodes: 0 }))
			.toEqual(search)
		expect(limit({ maxWork: 0 }))
			.toEqual(search)
		expect(limit({ maxNodes: 1, maxWork: 1 }))
			.toEqual(search)
		// 區間分析不用預算。
		expect(limit({ maxNodes: 0, maxCases: 0, maxWork: 0, maxVariables: 0, maxSize: 0 }, 'totalNonNegative'))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(limit(DEFAULT_EXPRESSION_PROOF_LIMITS).status)
			.toBe('counterexample')
	})

	it('reports a claim on a formula at the formula when the budget runs out', () => {
		expect(proveExpression(handle(), { kind: 'range', formula: 'lineTotal', assume: 'lineSmall' }, { limits: { maxNodes: 0 } }))
			.toEqual({ status: 'proved', method: 'interval' })
		const narrow = valid({ nouns, formulas: { bounded: { type: { type: 'integer', max: '35' }, expression: { op: 'sum', list: 'lines', of: field('amount') } } } })
		expect(proveExpression(narrow, { kind: 'range', formula: 'bounded' }, { limits: { maxNodes: 0 } }))
			.toEqual({ status: 'incomplete', reason: 'budget', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['formulas', 'bounded'], message: 'The proof search ran out of budget' }] })
		expect(proveExpression(narrow, { kind: 'defined', formula: 'bounded' }, { limits: { maxSize: 1 } }))
			.toEqual({ status: 'incomplete', reason: 'budget', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['formulas', 'bounded'], message: 'The proof needs a formula with more than 1 nodes' }] })
	})

	it('runs out of case splits on a claim with many independent choices', () => {
		// 12 個各自是 0 或 9，和是 50：9 的倍數湊不出來，但界和放鬆問題都看不出來，要把組合拆完。
		const count = 12
		const choices = valid({
			nouns: Object.fromEntries(Array.from({ length: count }, (_, index) => [`n${index}`, { type: { type: 'integer', min: '0', max: '9' } }])),
			predicates: {
				allEdges: { predicate: { op: 'all', args: Array.from({ length: count }, (_, index): ExpressionPredicate => ({ op: 'any', args: [is('lte', noun(`n${index}`), int('0')), is('gte', noun(`n${index}`), int('9'))] })) } },
				oddSum: { predicate: is('eq', Array.from({ length: count }, (_, index) => noun(`n${index}`))
					.reduce((sum, item) => ({ op: 'add', args: [sum, item] })), int('50')) },
				clash: { predicate: { op: 'all', args: [{ predicate: 'allEdges' }, { predicate: 'oddSum' }] } },
			},
		})
		expect(proveExpression(choices, { kind: 'never', predicate: 'clash' }, { limits: { maxCases: 20 } }))
			.toEqual({ status: 'incomplete', reason: 'budget', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['predicates', 'clash'], message: 'The proof search ran out of budget' }] })
		expect(proveExpression(choices, { kind: 'never', predicate: 'clash' }, { limits: { maxCases: 100_000, maxNodes: 100_000 } }))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('reports a candidate counterexample that evaluation rejects as unconfirmed', () => {
		// 求值一次最多 2 筆明細，但型別允許 4 筆：超過 35 的反例要 4 筆，求值器跑不了。
		const limited = valid({ nouns, predicates: { lineSmall: { predicate: is('lte', { op: 'sum', list: 'lines', of: field('amount') }, int('27')) } } }, { limits: { maxListItems: 2 } })
		expect(proveExpression(limited, 'lineSmall'))
			.toEqual({ status: 'incomplete', reason: 'unconfirmed', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path: ['predicates', 'lineSmall'], message: 'A candidate counterexample could not be confirmed by evaluation' }] })
	})

	it('reports every kind of claim as unconfirmed when evaluation of the candidate hits its own limit', () => {
		// 求值的數值最多 3 位數：count 不是 0 時 count × 100 × 100 就超過，求值器算不出 scaled，證明層找到的反例都確認不了。
		const scaled: ExpressionNode = { op: 'mul', args: [{ op: 'mul', args: [noun('count'), int('100')] }, int('100')] }
		const limited = valid({
			nouns: { count: { type: { type: 'integer', min: '0', max: '9' } } },
			formulas: {
				scaled: { type: { type: 'integer' }, expression: scaled },
				capped: { type: { type: 'integer', max: '500' }, expression: scaled },
			},
			predicates: {
				small: { predicate: is('lt', ref('scaled'), int('500')) },
				large: { predicate: is('gte', ref('scaled'), int('500')) },
				none: { predicate: is('lt', noun('count'), int('1')) },
			},
		}, { limits: { maxDigits: 3 } })
		const unconfirmed = (path: string[]) => ({ status: 'incomplete', reason: 'unconfirmed', method: 'linear', diagnostics: [{ code: 'PROOF_LIMIT', severity: 'incomplete', path, message: 'A candidate counterexample could not be confirmed by evaluation' }] })
		expect(proveExpression(limited, 'small'))
			.toEqual(unconfirmed(['predicates', 'small']))
		expect(proveExpression(limited, { kind: 'never', predicate: 'large' }))
			.toEqual(unconfirmed(['predicates', 'large']))
		expect(proveExpression(limited, { kind: 'range', formula: 'capped' }))
			.toEqual(unconfirmed(['formulas', 'capped']))
		expect(proveExpression(limited, { kind: 'defined', formula: 'capped' }))
			.toEqual(unconfirmed(['formulas', 'capped']))
		// 前提在求值器裡算不出來時，也不算確認。
		expect(proveExpression(limited, { kind: 'always', predicate: 'none', assume: 'large' }))
			.toEqual(unconfirmed(['predicates', 'none']))
		// 沒有碰到上限的主張照常回答。
		expect(proveExpression(limited, 'none'))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { count: '1' } })
	})

	it('counts the nodes of the translated claim exactly against maxSize', () => {
		const sizeLimited = (maxSize: number) => {
			const result = proveExpression(handle(), 'priceSmall', { limits: { maxSize } })
			return result.status === 'incomplete' && result.diagnostics[0]!.message === `The proof needs a formula with more than ${maxSize} nodes`
		}
		const smallest = Array.from({ length: 50 }, (_, index) => index)
			.find(maxSize => !sizeLimited(maxSize))
		// priceSmall 是 price < 100：否定是一個不等式，沒有別的限制，一共 1 個節點。
		expect(smallest)
			.toBe(1)
		expect(proveExpression(handle(), 'priceSmall', { limits: { maxSize: 1 } }))
			.toEqual({ status: 'counterexample', method: 'linear', inputs: { price: '100' } })
	})

	it('reports handles, claims and limits that it cannot use', () => {
		const invalid = (claim: unknown) => proveExpression(handle(), claim as never)
		const unknown = (path: (string | number)[], message: string) => ({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path, message }] })
		expect(proveExpression({ definition: { nouns } } as never, 'costBounded'))
			.toEqual({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Proof requires a validated definition' }] })
		expect(invalid('nope'))
			.toEqual(unknown(['predicates', 'nope'], 'Unknown predicate "nope"'))
		expect(invalid('cost'))
			.toEqual(unknown(['predicates', 'cost'], 'Unknown predicate "cost"'))
		expect(invalid(3))
			.toEqual(unknown(['predicates', '3'], 'Unknown predicate 3'))
		// 名稱要是字串：轉成字串之後剛好是已知名稱的值也不收。
		expect(invalid({ kind: 'always', predicate: ['costBounded'] }))
			.toEqual(unknown(['predicates', 'costBounded'], 'Unknown predicate ["costBounded"]'))
		expect(invalid({ kind: 'range', formula: ['cost'] }))
			.toEqual(unknown(['formulas', 'cost'], 'Unknown formula ["cost"]'))
		expect(invalid(null))
			.toEqual(unknown(['predicates', 'null'], 'Unknown predicate null'))
		expect(invalid({ kind: 'always', predicate: 'toString' }))
			.toEqual(unknown(['predicates', 'toString'], 'Unknown predicate "toString"'))
		expect(invalid({ kind: 'never', predicate: 'cost' }))
			.toEqual(unknown(['predicates', 'cost'], 'Unknown predicate "cost"'))
		expect(invalid({ kind: 'always', formula: 'cost' }))
			.toEqual(unknown(['predicates', 'undefined'], 'Unknown predicate undefined'))
		expect(invalid({ kind: 'range', formula: 'costBounded' }))
			.toEqual(unknown(['formulas', 'costBounded'], 'Unknown formula "costBounded"'))
		expect(invalid({ kind: 'range', predicate: 'costBounded' }))
			.toEqual(unknown(['formulas', 'undefined'], 'Unknown formula undefined'))
		expect(invalid({ kind: 'defined', formula: 'nope' }))
			.toEqual(unknown(['formulas', 'nope'], 'Unknown formula "nope"'))
		expect(invalid({ kind: 'defined', predicate: 7 }))
			.toEqual(unknown(['predicates', '7'], 'Unknown predicate 7'))
		expect(invalid({ kind: 'defined' }))
			.toEqual(unknown(['predicates', 'undefined'], 'Unknown predicate undefined'))
		expect(invalid({ kind: 'always', predicate: 'costBounded', assume: 'cost' }))
			.toEqual(unknown(['predicates', 'cost'], 'Unknown predicate "cost"'))
		expect(invalid({ kind: 'range', formula: 'cost', assume: 5 }))
			.toEqual(unknown(['predicates', '5'], 'Unknown predicate 5'))
		expect(invalid({ kind: 'sometimes', predicate: 'costBounded' }))
			.toEqual(unknown([], 'Unknown claim kind "sometimes"'))
		expect(invalid({ predicate: 'costBounded' }))
			.toEqual(unknown([], 'Unknown claim kind undefined'))
		for (const key of Object.keys(DEFAULT_EXPRESSION_PROOF_LIMITS)) {
			for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5']) {
				expect(() => proveExpression(handle(), 'costBounded', { limits: { [key]: value } }))
					.toThrow(new RangeError(`Invalid expression proof limit: ${key}.`))
			}
		}
		// 不合法的上限先回報，即使 handle 也不合法。
		expect(() => proveExpression({} as never, 'costBounded', { limits: { maxNodes: -1 } }))
			.toThrow(RangeError)
	})

	it('has the documented default limits', () => {
		expect(DEFAULT_EXPRESSION_PROOF_LIMITS)
			.toEqual({ maxNodes: 10_000, maxCases: 1_024, maxWork: 2_000_000, maxVariables: 2_000, maxSize: 100_000 })
		expect(Object.isFrozen(DEFAULT_EXPRESSION_PROOF_LIMITS))
			.toBe(true)
	})
})
