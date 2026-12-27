// 性質求不求得出值的主張（`{ kind: 'defined', property }`）：`property` 證明的是「求得出時成立」，這裡問是不是每一組都求得出。預期值由求值的規則手算。
import type { ExpressionDefinition, ExpressionNode, ExpressionNoun, ExpressionPredicate, ExpressionProperty } from './types'
import { describe, expect, it } from 'vitest'
import { checkExpression, defineExpression, proveExpression, sampleExpression } from './index'

type Written = any
const integer = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const small: ExpressionNoun['type'] = { type: 'integer', min: '0', max: '2' }
const noun = (name: string): ExpressionNode => ({ noun: name })
/** `share` 是 6 除以 `count`，`gap` 是 `other` 減 `count`，都有宣告範圍。 */
const formulas: ExpressionDefinition['formulas'] = {
	share: { type: { type: 'integer', min: '0', max: '6' }, expression: { op: 'div', args: [integer(6), noun('count')], scale: 0, rounding: 'floor' } },
	gap: { type: { type: 'integer', min: '0', max: '3' }, expression: { op: 'sub', args: [noun('other'), noun('count')] } },
}
const atMost = (formula: string, value: number): ExpressionPredicate => ({ op: 'lte', args: [{ formula }, integer(value)] })
const predicates: ExpressionDefinition['predicates'] = { shared: { predicate: atMost('share', 6) }, near: { predicate: atMost('gap', 3) } }

function handleOf(property: ExpressionProperty, more: Partial<ExpressionDefinition> = {}): Written {
	const result = defineExpression({ nouns: { count: { type: small }, other: { type: small } }, formulas, predicates, ...more, properties: { p: property } }) as Written
	expect(result.diagnostics)
		.toEqual([])
	return result.data
}
const defined = { kind: 'defined', property: 'p' } as const
const after = (predicate: string): ExpressionPredicate => ({ predicate, run: 'followUp' })

describe('defined: the followUp and holds of a property have a value', () => {
	it('is refuted where the property itself is proved, because nothing is false', () => {
		const handle = handleOf({ assume: { predicate: 'shared' }, followUp: { count: integer(0) }, holds: after('shared') })
		expect(proveExpression(handle, { kind: 'property', property: 'p' }))
			.toMatchObject({ status: 'proved' })
		expect(checkExpression(handle, defined))
			.toMatchObject({ status: 'counterexample', inputs: { count: '1' }, diagnostic: { code: 'DIVISION_BY_ZERO', path: ['formulas', 'share', 'expression'] } })
		expect(sampleExpression(handle, defined))
			.toMatchObject({ status: 'counterexample', diagnostic: { code: 'DIVISION_BY_ZERO' } })
	})

	it('finds a formula that leaves its declared range, and proves that it does not where the premise rules it out', () => {
		expect(checkExpression(handleOf({ followUp: { count: integer(2) }, holds: after('near') }), defined))
			.toMatchObject({ status: 'counterexample', diagnostic: { code: 'RESULT_OUT_OF_RANGE' } })
		expect(checkExpression(handleOf({ assume: { op: 'gte', args: [noun('other'), integer(1)] }, followUp: { count: integer(1) }, holds: after('near') }), defined))
			.toMatchObject({ status: 'proved' })
	})

	it('leaves out the inputs for which the premise has no value, unlike given', () => {
		// `count` 是 0 時前提就除以 0；第二組輸入的 1 求得出。
		expect(checkExpression(handleOf({ assume: { predicate: 'shared' }, followUp: { count: integer(1) }, holds: after('shared') }), defined))
			.toMatchObject({ status: 'proved' })
		const absent = handleOf({ assume: { op: 'lte', args: [noun('limit'), integer(2)] }, followUp: { count: integer(1) }, holds: after('shared') }, { nouns: { count: { type: small }, other: { type: small }, limit: { type: { type: 'integer', min: '0', max: '2', optional: true } } } })
		expect(checkExpression(absent, defined))
			.toMatchObject({ status: 'proved' })
		expect(checkExpression(absent, { kind: 'given', property: 'p' }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('finds a followUp without a value, and leaves out second inputs that are not valid', () => {
		expect(checkExpression(handleOf({ followUp: { count: { op: 'div', args: [integer(2), noun('other')], scale: 0, rounding: 'floor' } }, holds: { op: 'lte', args: [{ noun: 'count', run: 'followUp' }, integer(2)] } }), defined))
			.toMatchObject({ status: 'counterexample', inputs: { other: '0' }, diagnostic: { code: 'DIVISION_BY_ZERO', path: ['properties', 'p', 'followUp', 'count'] } })
		// `count` 是 2 時第二組輸入是 3，不合法；其他的都求得出。區間分析不知道第二組輸入一定合法，除以輸入又不是線性的，所以只到抽樣通過。
		expect(checkExpression(handleOf({ followUp: { count: { op: 'add', args: [noun('count'), integer(1)] } }, holds: after('shared') }), defined))
			.toMatchObject({ status: 'sampled' })
	})

	it('reports a followUp without a value although another one is not valid, in either order', () => {
		const tooLarge: ExpressionNode = { op: 'add', args: [noun('count'), integer(3)] }
		for (const followUp of [{ count: tooLarge, other: { formula: 'share' } }, { other: { formula: 'share' }, count: tooLarge }] as ExpressionProperty['followUp'][]) {
			expect(checkExpression(handleOf({ assume: { op: 'eq', args: [noun('count'), integer(0)] }, followUp, holds: { op: 'lte', args: [{ noun: 'other', run: 'followUp' }, integer(2)] } }), defined))
				.toMatchObject({ status: 'counterexample', inputs: { count: '0' }, diagnostic: { code: 'DIVISION_BY_ZERO' } })
		}
	})

	it('is proved under a premise the proof cannot follow when the Predicate has a value for every valid input', () => {
		const product: ExpressionPredicate = { op: 'lte', args: [{ op: 'mul', args: [noun('count'), noun('other')] }, integer(3)] }
		const less: ExpressionNode = { op: 'if', condition: { op: 'gt', args: [noun('count'), integer(0)] }, then: { op: 'sub', args: [noun('count'), integer(1)] }, else: integer(0) }
		expect(checkExpression(handleOf({ assume: product, followUp: { count: less }, holds: after('low') }, { predicates: { low: { predicate: { op: 'lte', args: [noun('count'), integer(2)] } } } }), defined))
			.toMatchObject({ status: 'proved' })
	})

	it('works without a followUp, and refuses an unknown property', () => {
		expect(checkExpression(handleOf({ holds: { predicate: 'shared' } }), defined))
			.toMatchObject({ status: 'counterexample', inputs: { count: '0' } })
		expect(checkExpression(handleOf({ holds: { predicate: 'shared' } }), { kind: 'defined', property: 'missing' }))
			.toMatchObject({ status: 'incomplete' })
	})
})
