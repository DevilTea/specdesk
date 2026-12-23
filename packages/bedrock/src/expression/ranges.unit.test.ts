// 區間分析（W-03b2 驗收 1）的逐項測試：每一種運算的端點、沒有界的一邊、求值會不會失敗，以及 `raw` 和 `refined` 的差別。
// 「隨機定義上抽樣的值都落在值域裡」在 proof-properties.unit.test.ts。
import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { defineExpression, getCompiled } from './definition'
import { analyzeExpressionRanges } from './proof'
import { analyzeRanges, typeRange } from './ranges'

const int = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const dec = (value: string): ExpressionNode => ({ literal: { type: 'decimal', value } })
const noun = (name: string): ExpressionNode => ({ noun: name })
const ref = (name: string): ExpressionNode => ({ formula: name })
const field = (name: string): ExpressionNode => ({ field: name })
const yes: ExpressionNode = { literal: { type: 'boolean', value: true } }
const no: ExpressionNode = { literal: { type: 'boolean', value: false } }
const tag = (value: string): ExpressionNode => ({ literal: { type: 'enum', value } })
const is = (op: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })

const nouns: ExpressionDefinition['nouns'] = {
	a: { type: { type: 'integer', min: '-2', max: '3' } },
	b: { type: { type: 'integer', min: '1', max: '4' } },
	c: { type: { type: 'integer', min: '-5', max: '-1' } },
	u: { type: { type: 'integer', min: '0' } },
	w: { type: { type: 'integer' } },
	flag: { type: { type: 'boolean' } },
	mode: { type: { type: 'enum', values: ['x', 'y', 'z'] } },
	items: { type: { type: 'list', maxItems: 3, fields: { price: { type: 'decimal', scale: 1, min: '0', max: '2.5' }, delta: { type: 'integer', min: '-2', max: '1' }, gift: { type: 'boolean' } } } },
	open: { type: { type: 'list', fields: { amount: { type: 'integer', min: '0', max: '5' }, loss: { type: 'integer', min: '-3', max: '0' } } } },
	none: { type: { type: 'list', maxItems: 0, fields: { amount: { type: 'integer', min: '1', max: '5' } } } },
}

function analyze(definition: ExpressionDefinition) {
	const defined = defineExpression(definition)
	if (!defined.valid)
		throw new Error(JSON.stringify(defined.diagnostics))
	const shown = analyzeExpressionRanges(defined.data)
	if (!shown.success)
		throw new Error(JSON.stringify(shown.diagnostics))
	const compiled = getCompiled(defined.data)!
	return { shown, refined: analyzeRanges(compiled, 'refined'), raw: analyzeRanges(compiled, 'raw') }
}

/** 每個運算式各放進一個沒有宣告範圍的公式，回傳公開 API 顯示的值域。 */
function numberRanges(expressions: Record<string, ExpressionNode>, scale = 4) {
	const { shown } = analyze({ nouns, formulas: Object.fromEntries(Object.entries(expressions)
		.map(([name, expression]) => [name, { type: { type: 'decimal', scale }, expression }])) })
	return shown.formulas
}

function truthRanges(predicates: Record<string, ExpressionPredicate>, formulas: ExpressionDefinition['formulas'] = {}) {
	const { shown } = analyze({ nouns, formulas, predicates: Object.fromEntries(Object.entries(predicates)
		.map(([name, predicate]) => [name, { predicate }])) })
	return Object.fromEntries(Object.entries(shown.predicates)
		.map(([name, range]) => [name, range.mayBeTrue && range.mayBeFalse ? 'either' : range.mayBeTrue ? 'true' : range.mayBeFalse ? 'false' : 'none']))
}

describe('number ranges', () => {
	it('adds and subtracts endpoints, and keeps an open side open', () => {
		expect(numberRanges({
			sum: { op: 'add', args: [noun('a'), noun('b')] },
			difference: { op: 'sub', args: [noun('a'), noun('b')] },
			sumOpen: { op: 'add', args: [noun('u'), noun('a')] },
			differenceOpen: { op: 'sub', args: [noun('a'), noun('u')] },
			differenceFromOpen: { op: 'sub', args: [noun('u'), noun('a')] },
			literal: dec('1.50'),
		}))
			.toEqual({
				sum: { type: 'number', min: '-1', max: '7' },
				difference: { type: 'number', min: '-6', max: '2' },
				sumOpen: { type: 'number', min: '-2' },
				differenceOpen: { type: 'number', max: '3' },
				differenceFromOpen: { type: 'number', min: '-3' },
				literal: { type: 'number', min: '1.5', max: '1.5' },
			})
	})

	it('multiplies the four corners, with signs, open sides and rounding', () => {
		expect(numberRanges({
			product: { op: 'mul', args: [noun('a'), noun('c')] },
			productOpen: { op: 'mul', args: [noun('u'), noun('c')] },
			productOpenPositive: { op: 'mul', args: [noun('u'), noun('b')] },
			productByZero: { op: 'mul', args: [noun('u'), int('0')] },
			productUnbounded: { op: 'mul', args: [noun('w'), noun('w')] },
			productRounded: { op: 'mul', args: [noun('a'), dec('0.25')], scale: 0, rounding: 'half-up' },
			productRoundedDown: { op: 'mul', args: [noun('a'), dec('0.25')], scale: 1, rounding: 'floor' },
		}))
			.toEqual({
				product: { type: 'number', min: '-15', max: '10' },
				productOpen: { type: 'number', max: '0' },
				productOpenPositive: { type: 'number', min: '0' },
				productByZero: { type: 'number', min: '0', max: '0' },
				productUnbounded: { type: 'number' },
				// −0.5 四捨五入是 −1，0.75 是 1。
				productRounded: { type: 'number', min: '-1', max: '1' },
				// −0.5 往下取到一位小數還是 −0.5，0.75 是 0.7。
				productRoundedDown: { type: 'number', min: '-0.5', max: '0.7' },
			})
	})

	it('divides the four corners when the divisor cannot be zero', () => {
		expect(numberRanges({
			quotient: { op: 'div', args: [noun('a'), noun('b')], scale: 1, rounding: 'floor' },
			quotientNegative: { op: 'div', args: [noun('b'), noun('c')], scale: 0, rounding: 'down' },
			quotientUp: { op: 'div', args: [noun('b'), noun('c')], scale: 0, rounding: 'up' },
			quotientOpenDivisor: { op: 'div', args: [noun('a'), { op: 'add', args: [noun('u'), int('1')] }], scale: 0, rounding: 'floor' },
			quotientOpenDividend: { op: 'div', args: [noun('u'), noun('b')], scale: 0, rounding: 'floor' },
			quotientOpenNegative: { op: 'div', args: [noun('u'), noun('c')], scale: 0, rounding: 'floor' },
			quotientBothOpen: { op: 'div', args: [noun('w'), { op: 'add', args: [noun('u'), int('1')] }], scale: 0, rounding: 'floor' },
		}))
			.toEqual({
				quotient: { type: 'number', min: '-2', max: '3' },
				quotientNegative: { type: 'number', min: '-4', max: '0' },
				quotientUp: { type: 'number', min: '-4', max: '-1' },
				// 除數沒有上限時商趨近 0。
				quotientOpenDivisor: { type: 'number', min: '-2', max: '3' },
				quotientOpenDividend: { type: 'number', min: '0' },
				quotientOpenNegative: { type: 'number', max: '0' },
				quotientBothOpen: { type: 'number' },
			})
	})

	it('gives up on the range and reports a possible failure when the divisor may be zero', () => {
		const { refined } = analyze({ nouns, formulas: {
			zeroInside: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('b'), noun('a')], scale: 0, rounding: 'floor' } },
			zeroAtLower: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('b'), noun('u')], scale: 0, rounding: 'floor' } },
			zeroAtUpper: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('b'), { op: 'add', args: [noun('c'), int('1')] }], scale: 0, rounding: 'floor' } },
			zeroLiteral: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('b'), int('0')], scale: 0, rounding: 'floor' } },
			positive: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('a'), noun('b')], scale: 0, rounding: 'floor' } },
			negative: { type: { type: 'integer' }, expression: { op: 'div', args: [noun('a'), noun('c')], scale: 0, rounding: 'floor' } },
		} })
		const summary = Object.fromEntries([...refined.formulas].map(([name, formula]) => [name, [formula.mayFail, formula.body]]))
		expect(summary)
			.toEqual({
				zeroInside: [true, { kind: 'number' }],
				zeroAtLower: [true, { kind: 'number' }],
				zeroAtUpper: [true, { kind: 'number' }],
				zeroLiteral: [true, { kind: 'number' }],
				positive: [false, { kind: 'number', lower: { n: -2n, scale: 0 }, upper: { n: 3n, scale: 0 } }],
				negative: [false, { kind: 'number', lower: { n: -3n, scale: 0 }, upper: { n: 2n, scale: 0 } }],
			})
	})

	it('rounds endpoints, and takes min and max of endpoints', () => {
		expect(numberRanges({
			rounded: { op: 'round', arg: { op: 'mul', args: [noun('a'), dec('0.5')] }, scale: 0, rounding: 'half-even' },
			roundedOpen: { op: 'round', arg: { op: 'mul', args: [noun('u'), dec('0.5')] }, scale: 0, rounding: 'up' },
			widened: { op: 'round', arg: noun('a'), scale: 2, rounding: 'down' },
			least: { op: 'min', args: [noun('a'), noun('b'), noun('c')] },
			most: { op: 'max', args: [noun('a'), noun('b'), noun('c')] },
			leastOpen: { op: 'min', args: [noun('u'), noun('b')] },
			mostOpen: { op: 'max', args: [noun('u'), noun('c')] },
			leastUnbounded: { op: 'min', args: [noun('w'), noun('b')] },
			single: { op: 'max', args: [noun('c')] },
		}))
			.toEqual({
				// −1 到 1.5；剛好一半時取偶數，1.5 是 2。
				rounded: { type: 'number', min: '-1', max: '2' },
				roundedOpen: { type: 'number', min: '0' },
				widened: { type: 'number', min: '-2', max: '3' },
				least: { type: 'number', min: '-5', max: '-1' },
				most: { type: 'number', min: '1', max: '4' },
				leastOpen: { type: 'number', min: '0', max: '4' },
				mostOpen: { type: 'number', min: '0' },
				leastUnbounded: { type: 'number', max: '4' },
				single: { type: 'number', min: '-5', max: '-1' },
			})
	})

	it('takes only the branch of an if that can be chosen', () => {
		expect(numberRanges({
			always: { op: 'if', condition: is('gte', noun('b'), int('1')), then: noun('a'), else: noun('c') },
			never: { op: 'if', condition: is('gt', noun('b'), int('4')), then: noun('a'), else: noun('c') },
			either: { op: 'if', condition: is('eq', noun('flag'), yes), then: noun('a'), else: noun('c') },
			eitherOpen: { op: 'if', condition: is('eq', noun('flag'), yes), then: noun('u'), else: noun('c') },
		}))
			.toEqual({
				always: { type: 'number', min: '-2', max: '3' },
				never: { type: 'number', min: '-5', max: '-1' },
				either: { type: 'number', min: '-5', max: '3' },
				eitherOpen: { type: 'number', min: '-5' },
			})
	})

	it('multiplies the range of one item by maxItems for a sum, and treats a missing item as 0', () => {
		expect(numberRanges({
			total: { op: 'sum', list: 'items', of: field('price') },
			totalMixed: { op: 'sum', list: 'items', of: field('delta') },
			totalWhere: { op: 'sum', list: 'items', of: field('price'), where: is('eq', field('gift'), yes) },
			count: { op: 'sum', list: 'items', of: int('1') },
			shifted: { op: 'sum', list: 'items', of: { op: 'add', args: [field('price'), int('1')] } },
			lowered: { op: 'sum', list: 'items', of: { op: 'sub', args: [field('price'), int('4')] } },
			totalOpen: { op: 'sum', list: 'open', of: field('amount') },
			lossOpen: { op: 'sum', list: 'open', of: field('loss') },
			unboundedItem: { op: 'sum', list: 'items', of: noun('u') },
			empty: { op: 'sum', list: 'none', of: field('amount') },
		}))
			.toEqual({
				total: { type: 'number', min: '0', max: '7.5' },
				totalMixed: { type: 'number', min: '-6', max: '3' },
				totalWhere: { type: 'number', min: '0', max: '7.5' },
				count: { type: 'number', min: '0', max: '3' },
				// 每一筆至少是 1，但 list 可以是空的，所以下界是 0。
				shifted: { type: 'number', min: '0', max: '10.5' },
				lowered: { type: 'number', min: '-12', max: '0' },
				totalOpen: { type: 'number', min: '0' },
				lossOpen: { type: 'number', max: '0' },
				unboundedItem: { type: 'number', min: '0' },
				empty: { type: 'number', min: '0', max: '0' },
			})
	})
})

describe('boolean and enum ranges', () => {
	it('lists the values an enum formula can take and whether a boolean formula can be true or false', () => {
		const { shown } = analyze({ nouns, formulas: {
			label: { type: { type: 'enum', values: ['x', 'y', 'z'] }, expression: { op: 'if', condition: is('eq', noun('flag'), yes), then: tag('x'), else: tag('y') } },
			labelMerged: { type: { type: 'enum', values: ['x', 'y', 'z'] }, expression: { op: 'if', condition: is('eq', noun('flag'), yes), then: tag('x'), else: noun('mode') } },
			labelDefinite: { type: { type: 'enum', values: ['x', 'y', 'z'] }, expression: { op: 'if', condition: is('gte', noun('b'), int('1')), then: tag('x'), else: noun('mode') } },
			flagged: { type: { type: 'boolean' }, expression: { op: 'if', condition: is('gt', noun('a'), int('0')), then: noun('flag'), else: yes } },
			on: { type: { type: 'boolean' }, expression: { op: 'if', condition: is('gt', noun('a'), int('0')), then: yes, else: yes } },
			off: { type: { type: 'boolean' }, expression: no },
		} })
		expect(shown.formulas)
			.toEqual({
				label: { type: 'enum', values: ['x', 'y'] },
				labelMerged: { type: 'enum', values: ['x', 'y', 'z'] },
				labelDefinite: { type: 'enum', values: ['x'] },
				flagged: { type: 'boolean', mayBeTrue: true, mayBeFalse: true },
				on: { type: 'boolean', mayBeTrue: true, mayBeFalse: false },
				off: { type: 'boolean', mayBeTrue: false, mayBeFalse: true },
			})
	})

	it('decides each comparison of numbers from the endpoints', () => {
		// a 在 −2..3、b 在 1..4、c 在 −5..−1。
		expect(truthRanges({
			ltEither: is('lt', noun('a'), noun('b')),
			ltTrue: is('lt', noun('c'), noun('b')),
			ltFalse: is('lt', noun('b'), noun('c')),
			ltTouching: is('lt', noun('a'), int('3')),
			ltEqualOnly: is('lt', int('3'), noun('a')),
			lteTrue: is('lte', noun('a'), int('3')),
			lteEither: is('lte', noun('a'), int('2')),
			lteFalse: is('lte', noun('b'), noun('c')),
			gtFalse: is('gt', noun('a'), int('3')),
			gtEither: is('gt', noun('a'), int('2')),
			gtTrue: is('gt', noun('b'), noun('c')),
			gteTrue: is('gte', noun('a'), int('-2')),
			gteEither: is('gte', noun('a'), int('-1')),
			gteFalse: is('gte', noun('c'), noun('b')),
			eqFalse: is('eq', noun('a'), int('5')),
			eqEither: is('eq', noun('a'), int('3')),
			eqTrue: is('eq', int('2'), dec('2.0')),
			eqBelow: is('eq', noun('a'), int('-3')),
			neqTrue: is('neq', noun('a'), int('5')),
			neqEither: is('neq', noun('a'), noun('b')),
			neqFalse: is('neq', int('2'), int('2')),
			openTrue: is('gte', noun('u'), int('0')),
			openEither: is('lte', noun('u'), int('100')),
			unbounded: is('lt', noun('w'), noun('w')),
		}))
			.toEqual({
				ltEither: 'either',
				ltTrue: 'true',
				ltFalse: 'false',
				ltTouching: 'either',
				ltEqualOnly: 'false',
				lteTrue: 'true',
				lteEither: 'either',
				lteFalse: 'false',
				gtFalse: 'false',
				gtEither: 'either',
				gtTrue: 'true',
				gteTrue: 'true',
				gteEither: 'either',
				gteFalse: 'false',
				eqFalse: 'false',
				eqEither: 'either',
				eqTrue: 'true',
				eqBelow: 'false',
				neqTrue: 'true',
				neqEither: 'either',
				neqFalse: 'false',
				openTrue: 'true',
				openEither: 'either',
				unbounded: 'either',
			})
	})

	it('compares booleans and enums by the values they can take', () => {
		const formulas: ExpressionDefinition['formulas'] = {
			label: { type: { type: 'enum', values: ['x', 'y', 'z'] }, expression: { op: 'if', condition: is('eq', noun('flag'), yes), then: tag('x'), else: tag('y') } },
			only: { type: { type: 'enum', values: ['x', 'y', 'z'] }, expression: tag('x') },
			on: { type: { type: 'boolean' }, expression: yes },
			off: { type: { type: 'boolean' }, expression: no },
		}
		expect(truthRanges({
			flagEither: is('eq', noun('flag'), yes),
			flagNeqEither: is('neq', noun('flag'), no),
			sameTrue: is('eq', ref('on'), yes),
			sameFalse: is('eq', ref('on'), ref('off')),
			bothFalseTrue: is('eq', ref('off'), no),
			differentTrue: is('neq', ref('on'), ref('off')),
			differentFalse: is('neq', ref('off'), no),
			flags: is('eq', noun('flag'), noun('flag')),
			enumEither: is('eq', noun('mode'), tag('x')),
			enumFalse: is('eq', ref('label'), tag('z')),
			enumTrue: is('eq', ref('only'), tag('x')),
			enumNeqTrue: is('neq', ref('label'), tag('z')),
			enumNeqFalse: is('neq', ref('only'), tag('x')),
			enumNeqEither: is('neq', ref('label'), tag('x')),
		}, formulas))
			.toEqual({
				flagEither: 'either',
				flagNeqEither: 'either',
				sameTrue: 'true',
				sameFalse: 'false',
				bothFalseTrue: 'true',
				differentTrue: 'true',
				differentFalse: 'false',
				flags: 'either',
				enumEither: 'either',
				enumFalse: 'false',
				enumTrue: 'true',
				enumNeqTrue: 'true',
				enumNeqFalse: 'false',
				enumNeqEither: 'either',
			})
	})

	it('combines all, any, not, in and named predicates', () => {
		const always = is('lt', noun('c'), noun('b'))
		const never = is('gt', noun('c'), noun('b'))
		const either = is('lt', noun('a'), noun('b'))
		expect(truthRanges({
			allTrue: { op: 'all', args: [always, always] },
			allEither: { op: 'all', args: [always, either] },
			allFalse: { op: 'all', args: [either, never] },
			allEmptyish: { op: 'all', args: [always] },
			anyTrue: { op: 'any', args: [either, always] },
			anyEither: { op: 'any', args: [never, either] },
			anyFalse: { op: 'any', args: [never, never] },
			notTrue: { op: 'not', args: [never] },
			notFalse: { op: 'not', args: [always] },
			notEither: { op: 'not', args: [either] },
			inFalse: { op: 'in', args: [noun('a'), [int('5'), int('6')]] },
			inEither: { op: 'in', args: [noun('a'), [int('5'), noun('b')]] },
			inTrue: { op: 'in', args: [int('2'), [noun('a'), int('2')]] },
			inEnum: { op: 'in', args: [noun('mode'), [tag('x'), tag('y')]] },
			named: { predicate: 'allFalse' },
			notNamed: { op: 'not', args: [{ predicate: 'named' }] },
		}))
			.toEqual({
				allTrue: 'true',
				allEither: 'either',
				allFalse: 'false',
				allEmptyish: 'true',
				anyTrue: 'true',
				anyEither: 'either',
				anyFalse: 'false',
				notTrue: 'true',
				notFalse: 'false',
				notEither: 'either',
				inFalse: 'false',
				inEither: 'either',
				inTrue: 'true',
				inEnum: 'either',
				named: 'false',
				notNamed: 'true',
			})
	})
})

describe('failures and declared ranges', () => {
	const risky: ExpressionNode = { op: 'div', args: [noun('b'), noun('a')], scale: 0, rounding: 'floor' }
	const riskyTruth = is('gt', risky, int('0'))
	const always = is('lt', noun('c'), noun('b'))
	const never = is('gt', noun('c'), noun('b'))
	const either = is('lt', noun('a'), noun('b'))

	it('follows the evaluation order: untaken branches and short-circuited operands cannot fail', () => {
		const { refined } = analyze({ nouns, formulas: {
			untaken: { type: { type: 'integer' }, expression: { op: 'if', condition: always, then: noun('b'), else: risky } },
			untakenThen: { type: { type: 'integer' }, expression: { op: 'if', condition: never, then: risky, else: noun('b') } },
			taken: { type: { type: 'integer' }, expression: { op: 'if', condition: always, then: risky, else: noun('b') } },
			possible: { type: { type: 'integer' }, expression: { op: 'if', condition: either, then: noun('b'), else: risky } },
			condition: { type: { type: 'integer' }, expression: { op: 'if', condition: riskyTruth, then: noun('b'), else: noun('b') } },
			operands: { type: { type: 'integer' }, expression: { op: 'add', args: [noun('b'), risky] } },
			least: { type: { type: 'integer' }, expression: { op: 'min', args: [noun('b'), risky] } },
			rounded: { type: { type: 'integer' }, expression: { op: 'round', arg: risky, scale: 0, rounding: 'floor' } },
			product: { type: { type: 'integer' }, expression: { op: 'mul', args: [risky, noun('b')] } },
			quotient: { type: { type: 'integer' }, expression: { op: 'div', args: [risky, noun('b')], scale: 0, rounding: 'floor' } },
			summed: { type: { type: 'integer' }, expression: { op: 'sum', list: 'items', of: risky } },
			filtered: { type: { type: 'integer' }, expression: { op: 'sum', list: 'items', of: field('delta'), where: riskyTruth } },
			plain: { type: { type: 'integer' }, expression: { op: 'sum', list: 'items', of: field('delta'), where: is('eq', field('gift'), yes) } },
			reference: { type: { type: 'integer' }, expression: ref('operands') },
		}, predicates: {
			compared: { predicate: riskyTruth },
			allStops: { predicate: { op: 'all', args: [never, riskyTruth] } },
			allGoesOn: { predicate: { op: 'all', args: [either, riskyTruth] } },
			allFirst: { predicate: { op: 'all', args: [riskyTruth, never] } },
			anyStops: { predicate: { op: 'any', args: [always, riskyTruth] } },
			anyGoesOn: { predicate: { op: 'any', args: [either, riskyTruth] } },
			negated: { predicate: { op: 'not', args: [riskyTruth] } },
			member: { predicate: { op: 'in', args: [noun('b'), [int('9'), risky]] } },
			memberLeft: { predicate: { op: 'in', args: [risky, [int('9')]] } },
			named: { predicate: { predicate: 'compared' } },
			onFormula: { predicate: is('gt', ref('operands'), int('0')) },
			safe: { predicate: { op: 'in', args: [noun('b'), [int('9'), noun('a')]] } },
		} })
		expect(Object.fromEntries([...refined.formulas].map(([name, formula]) => [name, formula.mayFail])))
			.toEqual({ untaken: false, untakenThen: false, taken: true, possible: true, condition: true, operands: true, least: true, rounded: true, product: true, quotient: true, summed: true, filtered: true, plain: false, reference: true })
		expect(Object.fromEntries([...refined.predicates].map(([name, predicate]) => [name, predicate.mayFail])))
			.toEqual({ compared: true, allStops: false, allGoesOn: true, allFirst: true, anyStops: false, anyGoesOn: true, negated: true, member: true, memberLeft: true, named: true, onFormula: true, safe: false })
	})

	it('compares the range of the expression with the declared range', () => {
		const double: ExpressionNode = { op: 'mul', args: [noun('a'), int('2')] }
		const { shown, refined, raw } = analyze({ nouns, formulas: {
			fits: { type: { type: 'integer', min: '-4', max: '6' }, expression: double },
			tooLow: { type: { type: 'integer', min: '-3', max: '6' }, expression: double },
			tooHigh: { type: { type: 'integer', min: '-4', max: '5' }, expression: double },
			lowerOnly: { type: { type: 'integer', min: '0' }, expression: double },
			upperOnly: { type: { type: 'integer', max: '0' }, expression: double },
			openBody: { type: { type: 'integer', min: '0', max: '9' }, expression: noun('u') },
			openBelow: { type: { type: 'integer', max: '9' }, expression: noun('w') },
			impossible: { type: { type: 'integer', min: '100', max: '200' }, expression: double },
			onFits: { type: { type: 'integer' }, expression: { op: 'add', args: [ref('fits'), int('1')] } },
			onLowerOnly: { type: { type: 'integer' }, expression: { op: 'add', args: [ref('lowerOnly'), int('1')] } },
			onImpossible: { type: { type: 'integer' }, expression: { op: 'add', args: [ref('impossible'), int('1')] } },
		} })
		expect(Object.fromEntries([...refined.formulas].map(([name, formula]) => [name, [formula.within, formula.mayFail]])))
			.toEqual({
				fits: [true, false],
				tooLow: [false, true],
				tooHigh: [false, true],
				lowerOnly: [false, true],
				upperOnly: [false, true],
				openBody: [false, true],
				// 運算式沒有上界，宣告的上界就可能超過。
				openBelow: [false, true],
				impossible: [false, true],
				onFits: [true, false],
				onLowerOnly: [true, true],
				onImpossible: [true, true],
			})
		// 求值成功時的值域：運算式的值域和宣告的範圍的交集；交集是空的時候給宣告的範圍。
		expect(shown.formulas)
			.toEqual({
				fits: { type: 'number', min: '-4', max: '6' },
				tooLow: { type: 'number', min: '-3', max: '6' },
				tooHigh: { type: 'number', min: '-4', max: '5' },
				lowerOnly: { type: 'number', min: '0', max: '6' },
				upperOnly: { type: 'number', min: '-4', max: '0' },
				openBody: { type: 'number', min: '0', max: '9' },
				openBelow: { type: 'number', max: '9' },
				impossible: { type: 'number', min: '100', max: '200' },
				onFits: { type: 'number', min: '-3', max: '7' },
				onLowerOnly: { type: 'number', min: '1', max: '7' },
				onImpossible: { type: 'number', min: '101', max: '201' },
			})
		// `raw` 不看宣告的範圍：引用公式的地方用運算式的值域。
		const bodies = Object.fromEntries([...raw.formulas].map(([name, formula]) => [name, [formula.value, formula.body]]))
		const range = (lower: bigint, upper: bigint) => ({ kind: 'number', lower: { n: lower, scale: 0 }, upper: { n: upper, scale: 0 } })
		expect(bodies.lowerOnly)
			.toEqual([range(-4n, 6n), range(-4n, 6n)])
		expect(bodies.onLowerOnly)
			.toEqual([range(-3n, 7n), range(-3n, 7n)])
		expect(bodies.onImpossible)
			.toEqual([range(-3n, 7n), range(-3n, 7n)])
		expect(refined.formulas.get('lowerOnly'))
			.toMatchObject({ body: range(-4n, 6n), value: range(0n, 6n) })
		expect(raw.formulas.get('tooLow'))
			.toMatchObject({ within: false, mayFail: true })
	})

	it('analyzes a single expression, with the fields of a list when it is inside a sum', () => {
		const { raw } = analyze({ nouns: { ...nouns, cart: { type: { type: 'list', fields: { price: { type: 'decimal', scale: 1, min: '0', max: '2.5' }, gift: { type: 'boolean' } } } } } })
		expect(raw.node({ op: 'add', args: [noun('a'), int('1')] }))
			.toEqual({ kind: 'number', lower: { n: -1n, scale: 0 }, upper: { n: 4n, scale: 0 } })
		expect(raw.node({ op: 'mul', args: [field('price'), int('2')] }, { item: 'cart' }))
			.toEqual({ kind: 'number', lower: { n: 0n, scale: 0 }, upper: { n: 50n, scale: 1 } })
		expect(raw.node(field('gift'), { item: 'cart' }))
			.toEqual({ kind: 'boolean', mayBeTrue: true, mayBeFalse: true })
	})

	it('reads the declared range of a type', () => {
		expect(typeRange({ type: 'boolean' }))
			.toEqual({ kind: 'boolean', mayBeTrue: true, mayBeFalse: true })
		expect(typeRange({ type: 'enum', values: ['x', 'y'] }))
			.toEqual({ kind: 'enum', values: ['x', 'y'] })
		expect(typeRange({ type: 'money', currency: 'TWD', scale: 2, min: '0.50' }))
			.toEqual({ kind: 'number', lower: { n: 5n, scale: 1 } })
		expect(typeRange({ type: 'integer', max: '7' }))
			.toEqual({ kind: 'number', upper: { n: 7n, scale: 0 } })
		expect(typeRange({ type: 'decimal', scale: 2 }))
			.toEqual({ kind: 'number' })
	})

	it('rejects a handle that was not validated', () => {
		expect(analyzeExpressionRanges({ definition: { nouns } } as never))
			.toEqual({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Range analysis requires a validated definition' }] })
	})
})
