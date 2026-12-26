// 限定大小的說法對照列舉：隨機的定義，把 n 筆以內的輸入全部用求值器算一遍。說「全部成立」就不能有反例，反例要是真的而且筆數最少，說碰得到前提就要真的有這種輸入。
import type { ExpressionDefinition, ExpressionInputs, ExpressionNode, ExpressionPredicate } from './types'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { proveWithinSize } from './bounded-proof'
import { defineExpression } from './definition'
import { evaluateExpression } from './evaluation'

const RUNS = 150
const ENUMERATED = 3
const int = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const COMPARE = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'] as const

const field: fc.Arbitrary<ExpressionNode> = fc.constantFrom<ExpressionNode>({ field: 'v' }, { op: 'coalesce', args: [{ field: 'o' }, int(0)] })
const perItem: fc.Arbitrary<ExpressionPredicate> = fc.oneof(
	fc.tuple(fc.constantFrom(...COMPARE), field, fc.oneof(field, fc.integer({ min: 0, max: 2 })
		.map(int), fc.constant<ExpressionNode>({ noun: 'x' })))
		.map(([op, a, b]): ExpressionPredicate => ({ op, args: [a, b] })),
	fc.constant<ExpressionPredicate>({ op: 'isPresent', args: [{ field: 'o' }] }),
)
const value: fc.Arbitrary<ExpressionNode> = fc.letrec<{ value: ExpressionNode }>(tie => ({
	value: fc.oneof(
		{ maxDepth: 2, withCrossShrink: true },
		fc.integer({ min: 0, max: 4 })
			.map(int),
		fc.constant<ExpressionNode>({ noun: 'x' }),
		perItem.map((where): ExpressionNode => ({ op: 'count', list: 'rows', where })),
		fc.tuple(field, perItem)
			.map(([of, where]): ExpressionNode => ({ op: 'sum', list: 'rows', of, where })),
		fc.constant<ExpressionNode>({ op: 'count', list: 'rows' }),
		fc.tuple(fc.constantFrom('add' as const, 'sub' as const), tie('value'), tie('value'))
			.map(([op, a, b]): ExpressionNode => ({ op, args: [a, b] })),
		fc.tuple(fc.constantFrom('min' as const, 'max' as const), tie('value'), tie('value'))
			.map(([op, a, b]): ExpressionNode => ({ op, args: [a, b] })),
	),
})).value
const predicate: fc.Arbitrary<ExpressionPredicate> = fc.letrec<{ predicate: ExpressionPredicate }>(tie => ({
	predicate: fc.oneof(
		{ maxDepth: 2, withCrossShrink: true },
		fc.tuple(fc.constantFrom(...COMPARE), value, value)
			.map(([op, a, b]): ExpressionPredicate => ({ op, args: [a, b] })),
		fc.tuple(fc.constantFrom('forall' as const, 'exists' as const), perItem)
			.map(([op, holds]): ExpressionPredicate => ({ op, list: 'rows', holds })),
		fc.tuple(fc.constantFrom('all' as const, 'any' as const), tie('predicate'), tie('predicate'))
			.map(([op, a, b]): ExpressionPredicate => ({ op, args: [a, b] })),
	),
})).predicate

/** 剛好 `size` 筆的全部輸入；證明不看筆的順序，求值也不看，但這裡全部列。 */
function inputsOf(size: number): ExpressionInputs[] {
	const items = ['0', '1'].flatMap(v => [{ v }, { v, o: '0' }, { v, o: '1' }])
	let lists: { v: string, o?: string }[][] = [[]]
	for (let at = 0; at < size; at++)
		lists = lists.flatMap(list => items.map(item => [...list, item]))
	return lists.flatMap(rows => ['0', '1', '2'].map(x => ({ rows, x })))
}
const INPUTS = Array.from({ length: ENUMERATED + 1 }, (_, size) => inputsOf(size))

describe('proveWithinSize against enumeration', () => {
	it('never says more than what holds for every input up to the size', () => {
		const seen = { bounded: 0, reached: 0, counterexample: 0 }
		fc.assert(fc.property(predicate, fc.option(predicate, { nil: undefined }), fc.constantFrom(20, 400), (holds, assume, maxCases) => {
			const definition: ExpressionDefinition = {
				nouns: { rows: { type: { type: 'list', fields: { v: { type: 'integer', min: '0', max: '1' }, o: { type: 'integer', min: '0', max: '1', optional: true } } } }, x: { type: { type: 'integer', min: '0', max: '2' } } },
				predicates: { p: { predicate: holds }, a: { predicate: assume ?? { op: 'eq', args: [int(0), int(0)] } } },
			}
			const defined = defineExpression(definition)
			if (!defined.valid)
				throw new Error(JSON.stringify(defined.diagnostics))
			const handle = defined.data
			const truth = (inputs: ExpressionInputs, name: 'p' | 'a'): boolean => {
				const result = evaluateExpression(handle, inputs, { predicates: [name] })
				const item = result.success ? result.predicates[name]! : undefined
				if (item?.status !== 'value')
					throw new Error(JSON.stringify(result))
				return item.value
			}
			const refutes = (inputs: ExpressionInputs): boolean => (assume === undefined || truth(inputs, 'a')) && !truth(inputs, 'p')
			const result = proveWithinSize(handle, { kind: 'always', predicate: 'p', ...(assume ? { assume: 'a' } : {}) }, { limits: { maxCases, maxNodes: 300, maxWork: 200_000 } })
			if (result.status === 'bounded') {
				seen.bounded++
				const upTo = INPUTS.slice(0, result.bounded.size + 1)
					.flat()
				expect(upTo.filter(refutes))
					.toEqual([])
				if (result.bounded.unreached === undefined)
					seen.reached++
				if (result.bounded.unreached === undefined && assume && result.bounded.size <= ENUMERATED) {
					expect(upTo.some(inputs => truth(inputs, 'a')))
						.toBe(true)
				}
			}
			else if (result.status === 'counterexample') {
				seen.counterexample++
				const inputs = { x: '0', rows: [], ...result.inputs } as ExpressionInputs
				expect(refutes(inputs))
					.toBe(true)
				const { length } = inputs.rows as readonly unknown[]
				expect(INPUTS.slice(0, length)
					.flat()
					.filter(refutes))
					.toEqual([])
			}
			// 沒有 `maxItems` 的清單不會是證明。
			expect(result.status)
				.not
				.toBe('proved')
		}), { numRuns: RUNS, seed: 20261223 })
		expect(seen.bounded)
			.toBeGreaterThan(10)
		expect(seen.reached)
			.toBeGreaterThan(5)
		expect(seen.counterexample)
			.toBeGreaterThan(20)
	}, 60_000)
})
