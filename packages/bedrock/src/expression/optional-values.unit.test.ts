import type { PlainInputs } from '../../tests/expression/oracles/optional-values'
import type { ExpressionClaim, ExpressionDefinition, ExpressionNode, ExpressionPredicate } from './index'
import Ajv from 'ajv/dist/2020'
import { describe, expect, it } from 'vitest'
import { attempt, evaluator, Failed, fromInputs, legal, outcomeOf, propertyOutcome, randomDefinition, randomInputs, randomOf, toInputs } from '../../tests/expression/oracles/optional-values'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, analyzeExpressionRanges, assessExpressionMutants, checkExpression, checkExpressionShape, defineExpression, evaluateExpression, evaluateExpressionProperty, expressionValueSchema, findExpressionBoundaryInputs, generateExpressionMutants, getExpressionComparisons, proveExpression, sampleExpression } from './index'

// 沒有的值（D498 (1)；設計 research/logic-extension.md §2.3、§17.2）：直接拿來算是求不出值（`VALUE_ABSENT`），不默默當成不成立或通過；`isPresent` 問有沒有，
// `coalesce` 給替代的值；逐筆的運算每一筆都求，結果不隨清單的順序改變。

const noun = (name: string): ExpressionNode => ({ noun: name })
const field = (name: string): ExpressionNode => ({ field: name })
const integer = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const ABSENT: ExpressionNode = { absent: true }
const present = (node: ExpressionNode): ExpressionPredicate => ({ op: 'isPresent', args: [node] })
const compared = (op: 'eq' | 'neq' | 'lt' | 'gt' | 'gte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const not = (predicate: ExpressionPredicate): ExpressionPredicate => ({ op: 'not', args: [predicate] })
const any = (...args: ExpressionPredicate[]): ExpressionPredicate => ({ op: 'any', args })
const all = (...args: ExpressionPredicate[]): ExpressionPredicate => ({ op: 'all', args })

function define(definition: unknown) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
const codes = (definition: unknown): readonly (readonly [string, string])[] => defineExpression(definition).diagnostics.map(item => [item.code, item.path.join('/')] as const)
/** 只求一個 Predicate：成立與否，或求不出值的原因。 */
function truth(nouns: ExpressionDefinition['nouns'], predicate: ExpressionPredicate, inputs: Record<string, unknown>): unknown {
	const result = evaluateExpression(define({ nouns, predicates: { p: { predicate } } }), inputs)
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	const item = result.predicates.p!
	return item.status === 'value' ? item.value : item.diagnostic.code
}

/** 折價券：到期日可以不填（D498 (1) 的例子）。 */
const COUPON: ExpressionDefinition['nouns'] = { expiresAt: { type: { type: 'instant', optional: true } }, now: { type: { type: 'instant' } } }
const unexpired = compared('lt', noun('now'), noun('expiresAt'))

describe('optional types and absent values: definition (D498 (1))', () => {
	it('takes optional on scalar nouns, list fields and formulas only, and never on the identity', () => {
		for (const type of [{ type: 'integer', optional: true }, { type: 'text', maxLength: 5, optional: true }, { type: 'set', values: ['a'], optional: true }]) {
			expect(checkExpressionShape(type, 'type').valid)
				.toBe(true)
		}
		const list = (fields: unknown, rest: object = {}) => ({ nouns: { rows: { type: { type: 'list', fields, ...rest } } } })
		expect(codes(list({ id: { type: 'text' }, up: { type: 'ref', list: 'rows', optional: true }, n: { type: 'integer', optional: true } }, { identity: 'id' })))
			.toEqual([])
		expect(codes(list({ id: { type: 'text', optional: true } }, { identity: 'id' })))
			.toEqual([['SHAPE_INVALID', 'nouns/rows/type/fields/id/optional']])
		expect(codes(list({ id: { type: 'text' } }, { optional: true })))
			.toEqual([['SHAPE_INVALID', 'nouns/rows/type']])
		expect(codes({ nouns: { x: { type: { type: 'integer', optional: false } } } }))
			.toEqual([['SHAPE_INVALID', 'nouns/x/type/optional']])
		expect(codes({ nouns: { x: { type: { type: 'integer' } } }, predicates: { p: { predicate: present({ absent: false } as never) } } }))
			.toEqual([['SHAPE_INVALID', 'predicates/p/predicate/args/0']])
		expect(codes({ nouns: { x: { type: { type: 'integer' } } }, formulas: { f: { type: { type: 'integer' }, expression: { op: 'coalesce', args: [noun('x')] } } } }))
			.toEqual([['SHAPE_INVALID', 'formulas/f/expression']])
	})

	it('refuses to compare or compute with { absent: true }, and to give a required formula nothing', () => {
		const x = { x: { type: { type: 'integer', optional: true } } }
		expect(codes({ nouns: x, predicates: { p: { predicate: compared('eq', noun('x'), ABSENT) } } }))
			.toEqual([['TYPE_MISMATCH', 'predicates/p/predicate']])
		expect(defineExpression({ nouns: x, predicates: { p: { predicate: compared('eq', noun('x'), ABSENT) } } }).diagnostics[0]!.message)
			.toContain('isPresent')
		expect(codes({ nouns: x, formulas: { f: { type: { type: 'integer' }, expression: { op: 'add', args: [noun('x'), ABSENT] } } } }))
			.toEqual([['TYPE_MISMATCH', 'formulas/f/expression/args/1']])
		const formula = (type: object, expression: ExpressionNode) => ({ nouns: x, formulas: { f: { type: { type: 'integer', ...type }, expression } } })
		expect(codes(formula({}, ABSENT)))
			.toEqual([['TYPE_MISMATCH', 'formulas/f']])
		expect(codes(formula({ optional: true }, ABSENT)))
			.toEqual([])
		// 替代的值不必和比較的另一邊有交集；拿別的 enum 的值來替代照樣是型別錯誤（D375）。
		const status = { status: { type: { type: 'enum', values: ['open', 'closed'], optional: true } } }
		const word = (value: string): ExpressionNode => ({ literal: { type: 'enum', value } })
		const isOpen = (fallback: ExpressionNode) => codes({ nouns: status, predicates: { p: { predicate: compared('eq', { op: 'coalesce', args: [noun('status'), fallback] }, word('open')) } } })
		expect(isOpen(word('closed')))
			.toEqual([])
		expect(isOpen(word('red')))
			.toEqual([['TYPE_MISMATCH', 'predicates/p/predicate']])
		expect(codes({ nouns: status, predicates: { p: { predicate: compared('eq', { op: 'coalesce', args: [noun('status'), word('closed')] }, word('red')) } } }))
			.toEqual([['TYPE_MISMATCH', 'predicates/p/predicate']])
		// 可能沒有值的放進必填的公式不是型別錯誤，是要查的主張。
		expect(codes(formula({}, noun('x'))))
			.toEqual([])
		expect(codes(formula({}, { op: 'if', condition: present(noun('x')), then: noun('x'), else: ABSENT })))
			.toEqual([])
		expect(codes({ nouns: { x: { type: { type: 'integer' } } }, formulas: {}, properties: { r: { followUp: { x: ABSENT }, holds: present({ noun: 'x', run: 'followUp' }) } } }))
			.toEqual([['TYPE_MISMATCH', 'properties/r/followUp/x']])
		// 兩邊的型別照舊要合得起來。
		expect(codes(formula({ optional: true }, { op: 'coalesce', args: [noun('x'), { literal: { type: 'text', value: 'a' } }] })))
			.toEqual([['TYPE_MISMATCH', 'formulas/f/expression']])
	})
})

describe('optional types and absent values: evaluation (D498 (1))', () => {
	it('gives no answer for a coupon without an expiry, and an answer once the author says what that means', () => {
		const now = '2026-01-01T00:00:00Z'
		expect(truth(COUPON, unexpired, { now, expiresAt: null }))
			.toBe('VALUE_ABSENT')
		// 反過來寫也一樣求不出值：不會一邊當成過期、一邊當成有效。
		expect(truth(COUPON, not(unexpired), { now, expiresAt: null }))
			.toBe('VALUE_ABSENT')
		expect(truth(COUPON, any(not(present(noun('expiresAt'))), unexpired), { now, expiresAt: null }))
			.toBe(true)
		expect(truth(COUPON, any(unexpired, not(present(noun('expiresAt')))), { now, expiresAt: null }))
			.toBe('VALUE_ABSENT')
		expect(truth(COUPON, compared('lt', noun('now'), { op: 'coalesce', args: [noun('expiresAt'), { literal: { type: 'instant', value: '9999-12-31T00:00:00Z' } }] }), { now, expiresAt: null }))
			.toBe(true)
	})

	it('keeps no value apart from an empty text, zero, false and an empty set', () => {
		const nouns: ExpressionDefinition['nouns'] = { t: { type: { type: 'text', optional: true } }, n: { type: { type: 'integer', optional: true } }, b: { type: { type: 'boolean', optional: true } }, s: { type: { type: 'set', values: ['a', 'b'], optional: true } } }
		const none = { t: null, n: null, b: null, s: null }
		const empty = { t: '', n: '0', b: false, s: [] }
		for (const name of Object.keys(nouns)) {
			expect(truth(nouns, present(noun(name)), none), name)
				.toBe(false)
			expect(truth(nouns, present(noun(name)), empty), name)
				.toBe(true)
		}
		const uses: readonly ExpressionPredicate[] = [
			compared('eq', noun('t'), { literal: { type: 'text', value: '' } }),
			compared('eq', noun('n'), integer(0)),
			compared('eq', noun('b'), { literal: { type: 'boolean', value: false } }),
			{ op: 'isEmpty', args: [noun('s')] },
			{ op: 'subset', args: [noun('s'), noun('s')] },
			{ op: 'matches', args: [noun('t')], pattern: '.*' },
			{ op: 'in', args: [integer(0), [noun('n')]] },
			compared('eq', { op: 'count', arg: noun('s') }, integer(0)),
			compared('eq', { op: 'foldCase', arg: noun('t'), letters: 'ascii' }, { literal: { type: 'text', value: '' } }),
			compared('gte', { op: 'min', args: [noun('n'), integer(1)] }, integer(0)),
		]
		for (const predicate of uses) {
			expect([truth(nouns, predicate, none), truth(nouns, predicate, empty)], JSON.stringify(predicate))
				.toEqual(['VALUE_ABSENT', true])
		}
		// 兩邊都沒有值也不算相同：`eq` 是拿來算。
		expect(truth(nouns, compared('eq', noun('n'), noun('n')), none))
			.toBe('VALUE_ABSENT')
	})

	it('writes no value as null for a noun and by leaving a field out, and nothing else', () => {
		const handle = define({ nouns: { x: { type: { type: 'integer', optional: true } }, y: { type: { type: 'integer' } }, rows: { type: { type: 'list', fields: { a: { type: 'integer', optional: true }, b: { type: 'integer' } } } } }, formulas: { f: { type: { type: 'integer', optional: true }, expression: noun('x') }, g: { type: { type: 'integer' }, expression: noun('x') } } })
		const failure = (inputs: unknown) => {
			const result = evaluateExpression(handle, inputs, { formulas: [] })
			return result.success ? [] : result.diagnostics.map(item => [item.code, item.path.join('/')])
		}
		const result = evaluateExpression(handle, { x: null, y: '1', rows: [{ b: '1' }] })
		expect(result)
			.toMatchObject({ success: true, formulas: { f: { status: 'value', value: { type: 'absent' } }, g: { status: 'failed', diagnostic: { code: 'VALUE_ABSENT', path: ['formulas', 'g'] } } } })
		expect(failure({ y: null }))
			.toEqual([['INPUT_INVALID', 'y']])
		expect(failure({ rows: [{ a: null, b: '1' }] }))
			.toEqual([['INPUT_INVALID', 'rows/0/a']])
		expect(failure({ rows: [{ a: '1' }] }))
			.toEqual([['INPUT_MISSING', 'rows/0/b']])
		// 漏寫的名詞仍然是漏寫。
		expect(evaluateExpression(handle, { y: '1' }, { formulas: ['f'] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_MISSING', path: ['x'] }] })
	})

	it('evaluates every item, so the order of the list never changes the answer (17.2)', () => {
		const nouns: ExpressionDefinition['nouns'] = { rows: { type: { type: 'list', maxItems: 3, fields: { a: { type: 'integer', min: '0', max: '9', optional: true } } } } }
		const orders = [[{ a: '9' }, {}], [{}, { a: '9' }]]
		const big = compared('gt', field('a'), integer(5))
		for (const [predicate, expected] of [
			[{ op: 'exists', list: 'rows', holds: big }, 'VALUE_ABSENT'],
			[{ op: 'forall', list: 'rows', holds: not(big) }, 'VALUE_ABSENT'],
			[{ op: 'exists', list: 'rows', holds: all(present(field('a')), big) }, true],
			[compared('eq', { op: 'sum', list: 'rows', of: field('a') }, integer(9)), 'VALUE_ABSENT'],
			[compared('eq', { op: 'sum', list: 'rows', of: field('a'), where: present(field('a')) }, integer(9)), true],
			[compared('eq', { op: 'count', list: 'rows', where: big }, integer(1)), 'VALUE_ABSENT'],
			[compared('eq', { op: 'sum', list: 'rows', of: { op: 'coalesce', args: [field('a'), integer(1)] } }, integer(10)), true],
		] as const) {
			expect(orders.map(rows => truth(nouns, predicate as ExpressionPredicate, { rows })), JSON.stringify(predicate))
				.toEqual([expected, expected])
		}
	})

	it('reads nothing along a ref without a value', () => {
		const nouns: ExpressionDefinition['nouns'] = { folders: { type: { type: 'list', identity: 'id', fields: { id: { type: 'text' }, open: { type: 'boolean', optional: true }, parent: { type: 'ref', list: 'folders', optional: true } } } } }
		const holds = (predicate: ExpressionPredicate) => truth(nouns, { op: 'forall', list: 'folders', holds: predicate }, { folders: [{ id: 'root' }, { id: 'a', parent: 'root' }] })
		const above: ExpressionNode = { field: 'parent', follow: ['open'] }
		// 沒有值的 ref 不指到任何一筆，不是參照錯誤；沿著它讀求不出值。
		expect(holds(present(field('id'))))
			.toBe(true)
		expect(holds(not(present(above))))
			.toBe('VALUE_ABSENT')
		expect(holds(any(not(present(field('parent'))), not(present(above)))))
			.toBe(true)
	})

	it('treats a follow-up that leaves out a required value as no answer, not as a passed property', () => {
		const handle = define({ nouns: { x: { type: { type: 'integer', min: '0', max: '3', optional: true } }, y: { type: { type: 'integer', min: '0', max: '3' } } }, properties: {
			required: { followUp: { y: noun('x') }, holds: compared('gte', { noun: 'y', run: 'followUp' }, integer(0)) },
			optional: { followUp: { x: ABSENT }, holds: not(present({ noun: 'x', run: 'followUp' })) },
		} })
		expect(evaluateExpressionProperty(handle, 'required', { x: null, y: '1' }))
			.toMatchObject({ success: true, outcome: 'failed', diagnostic: { code: 'VALUE_ABSENT', path: ['properties', 'required', 'followUp', 'y'] } })
		expect(evaluateExpressionProperty(handle, 'optional', { x: '2', y: '1' }))
			.toMatchObject({ success: true, outcome: 'holds', followUp: { x: null } })
		expect(checkExpression(handle, { kind: 'given', property: 'required' }))
			.toMatchObject({ status: 'counterexample', inputs: { x: null } })
		expect(checkExpression(handle, { kind: 'given', property: 'optional' }))
			.toMatchObject({ status: 'proved' })
		expect(checkExpression(handle, { kind: 'property', property: 'optional' }))
			.toMatchObject({ status: 'proved' })
	})
})

describe('optional types and absent values: whether a value may be missing (D498 (1), D360)', () => {
	const claim: ExpressionClaim = { kind: 'given', predicate: 'p' }
	const checked = (predicate: ExpressionPredicate) => checkExpression(define({ nouns: COUPON, predicates: { p: { predicate } } }), claim)

	it('finds the input that reads nothing, and stays quiet once the author asked or gave a default', () => {
		expect(checked(unexpired))
			.toMatchObject({ status: 'counterexample', inputs: { expiresAt: null }, minimal: true })
		expect(checked(any(not(present(noun('expiresAt'))), unexpired)))
			.toMatchObject({ status: 'proved' })
		expect(checked({ op: 'any', args: [compared('lt', noun('now'), { op: 'coalesce', args: [noun('expiresAt'), noun('now')] })] }))
			.toMatchObject({ status: 'proved' })
		// 先比再問：短路救不了前面的比較。
		expect(checked(any(unexpired, not(present(noun('expiresAt'))))))
			.toMatchObject({ status: 'counterexample' })
		// `where` 篩過的讀得到。
		const rows = define({ nouns: { rows: { type: { type: 'list', maxItems: 3, fields: { a: { type: 'integer', min: '0', max: '9', optional: true } } } } }, formulas: {
			filtered: { type: { type: 'integer' }, expression: { op: 'sum', list: 'rows', of: field('a'), where: present(field('a')) } },
			raw: { type: { type: 'integer' }, expression: { op: 'sum', list: 'rows', of: field('a') } },
		} })
		expect(proveExpression(rows, { kind: 'given', formula: 'filtered' }))
			.toMatchObject({ status: 'proved' })
		expect(checkExpression(rows, { kind: 'given', formula: 'raw' }))
			.toMatchObject({ status: 'counterexample', inputs: { rows: [{}] } })
		expect(checkExpression(rows, { kind: 'defined', formula: 'raw' }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('tells reading nothing apart from the other failures', () => {
		const handle = define({ nouns: { x: { type: { type: 'integer', min: '0', max: '3' } }, y: { type: { type: 'integer', min: '0', max: '3', optional: true } } }, formulas: {
			divided: { type: { type: 'decimal', scale: 2 }, expression: { op: 'div', args: [integer(1), noun('x')], scale: 2, rounding: 'half-up' } },
			both: { type: { type: 'decimal', scale: 2 }, expression: { op: 'div', args: [noun('y'), noun('x')], scale: 2, rounding: 'half-up' } },
			small: { type: { type: 'integer', max: '1', optional: true }, expression: noun('y') },
		} })
		// 只會除以 0 的公式不會讀到沒有的值；證不出來時由抽樣說沒有找到，不誤報。
		expect(checkExpression(handle, { kind: 'given', formula: 'divided' }).status)
			.toBe('sampled')
		expect(checkExpression(handle, { kind: 'given', formula: 'both' }))
			.toMatchObject({ status: 'counterexample', inputs: { y: null } })
		// 沒有值不是超出範圍。
		expect(checkExpression(handle, { kind: 'range', formula: 'small' }))
			.toMatchObject({ status: 'counterexample', inputs: { y: '2' } })
		expect(analyzeExpressionRanges(handle))
			.toMatchObject({ success: true, formulas: { small: { type: 'number', min: '0', max: '1', mayBeAbsent: true } } })
	})

	it('proves what a missing value cannot break', () => {
		const nouns: ExpressionDefinition['nouns'] = { a: { type: { type: 'integer', min: '0', max: '9', optional: true } }, b: { type: { type: 'integer', min: '0', max: '9', optional: true } } }
		const left: ExpressionDefinition = { nouns, formulas: {
			// 沒有值不算超出範圍：只有兩個都有、而且 a 不小於 b 時才有值。
			left: { type: { type: 'integer', min: '0', optional: true }, expression: { op: 'if', condition: all(present(noun('a')), present(noun('b')), compared('gte', noun('a'), noun('b'))), then: { op: 'sub', args: [noun('a'), noun('b')] }, else: ABSENT } },
			// 前面有值時後面的不求值：後面的會讀到沒有的值也沒關係。
			either: { type: { type: 'integer' }, expression: { op: 'coalesce', args: [noun('a'), { op: 'add', args: [noun('b'), integer(1)] }] } },
		}, predicates: { hasA: { predicate: present(noun('a')) } } }
		expect(proveExpression(define(left), { kind: 'range', formula: 'left' }).status)
			.toBe('proved')
		expect(proveExpression(define(left), { kind: 'defined', formula: 'either', assume: 'hasA' }).status)
			.toBe('proved')
		expect(proveExpression(define(left), { kind: 'defined', formula: 'either' }).status)
			.toBe('counterexample')
	})

	it('does not prove away a ref without a value, a missing field along a ref, or a missing mapped field', () => {
		const nouns: ExpressionDefinition['nouns'] = {
			widgets: { type: { type: 'list', maxItems: 1, fields: { view: { type: 'ref', list: 'views', optional: true } } } },
			views: { type: { type: 'list', maxItems: 1, identity: 'id', fields: { id: { type: 'integer', min: '0', max: '3' }, weight: { type: 'integer', min: '1', max: '9', optional: true } } } },
		}
		const along = (name: string): ExpressionNode => ({ field: 'view', follow: [name] })
		const definition = define({ nouns, predicates: {
			// 沒有值的 ref 不必指得到任何一筆：這個 list 有一筆時，對方可以是空的。
			reaches: { predicate: any(compared('eq', { op: 'count', list: 'widgets' }, integer(0)), compared('gt', { op: 'count', list: 'views' }, integer(0)), { op: 'exists', list: 'widgets', holds: all(present(field('view')), compared('lt', along('id'), integer(0))) }) },
			full: { predicate: { op: 'forall', list: 'views', holds: present(field('weight')) } },
			// 指到的那一筆也可能沒有這個欄位。
			weighs: { predicate: { op: 'forall', list: 'widgets', holds: any(not(present(field('view'))), compared('gt', along('weight'), integer(0))) } },
		}, properties: {
			// `map` 之後的欄位沒有值是合法的，這樣的輸入也要檢查。
			keeps: { followUp: { views: { op: 'map', set: { weight: field('weight') } } }, holds: { predicate: 'full', run: 'followUp' } },
		} })
		expect(checkExpression(definition, { kind: 'always', predicate: 'reaches' }))
			.toMatchObject({ status: 'counterexample', inputs: { widgets: [{}], views: [] } })
		expect(checkExpression(definition, { kind: 'defined', predicate: 'weighs' }))
			.toMatchObject({ status: 'counterexample', inputs: { widgets: [{ view: expect.any(String) }], views: [{ id: expect.any(String) }] } })
		expect(checkExpression(definition, { kind: 'property', property: 'keeps' }))
			.toMatchObject({ status: 'counterexample', inputs: { views: [{ id: expect.any(String) }] } })
	})

	it('assesses mutants of optional and set formulas without failing', () => {
		const same: ExpressionNode = { literal: { type: 'set', values: ['a'] } }
		const handle = define({ nouns: { x: { type: { type: 'integer', min: '0', max: '3', optional: true } } }, formulas: {
			// 改了門檻也沒有差別：兩支相同。集合不能用 `eq` 比。
			picked: { type: { type: 'set', values: ['a', 'b'] }, expression: { op: 'if', condition: compared('gt', { op: 'coalesce', args: [noun('x'), integer(0)] }, integer(1)), then: same, else: same } },
			kept: { type: { type: 'integer', optional: true }, expression: { op: 'if', condition: compared('gt', { op: 'coalesce', args: [noun('x'), integer(0)] }, integer(2)), then: noun('x'), else: ABSENT } },
		} })
		const assessed = assessExpressionMutants(handle, [{ inputs: { x: null }, formulas: { kept: null } }, { inputs: { x: '3' }, formulas: { kept: '3' } }])
		if (!assessed.success)
			throw new Error(JSON.stringify(assessed))
		const verdicts = (name: string) => assessed.results.filter(item => item.mutant.path[1] === name)
			.map(item => item.verdict)
		expect(new Set(verdicts('picked')))
			.toEqual(new Set(['equivalent']))
		// 沒有值時當成 0 改成 1、−1 都不到門檻；門檻往上改會讓 3 沒有值，往下改會讓 2 有值。
		expect(verdicts('kept'))
			.toEqual(['equivalent', 'equivalent', 'survived', 'killed'])
	})

	it('reaches branches and boundaries that need a missing value', () => {
		const handle = define({ nouns: { x: { type: { type: 'integer', min: '0', max: '3', optional: true } }, y: { type: { type: 'integer', min: '0', max: '3' } } }, formulas: {
			f: { type: { type: 'integer' }, expression: { op: 'coalesce', args: [noun('x'), { op: 'if', condition: all(compared('gt', noun('y'), integer(1)), present(noun('x'))), then: integer(1), else: integer(2) }] } },
		} })
		expect(analyzeExpressionBranches(handle))
			.toMatchObject({ success: true, branches: [{ branch: 'then', status: 'unreachable' }, { branch: 'else', status: 'reached', inputs: { x: null } }] })
		const [site] = getExpressionComparisons(handle)!
		expect(findExpressionBoundaryInputs(handle, [{ path: site!.path, step: 0 }]))
			.toMatchObject({ success: true, points: [{ status: 'found', inputs: { x: null, y: '1' } }] })
	})

	it('lists monotonic inputs only where being present does not depend on them', () => {
		const handle = define({ nouns: { x: { type: { type: 'integer', min: '0', max: '9', optional: true } }, y: { type: { type: 'integer', min: '0', max: '9' } } }, formulas: {
			sum: { type: { type: 'integer' }, expression: { op: 'coalesce', args: [noun('x'), noun('y')] } },
			late: { type: { type: 'integer', optional: true }, expression: { op: 'if', condition: compared('gt', noun('y'), integer(5)), then: integer(0), else: ABSENT } },
			// y 變大時 `late` 才有值，結果反而從 9 掉到 0。
			drops: { type: { type: 'integer' }, expression: { op: 'coalesce', args: [{ formula: 'late' }, integer(9)] } },
		} })
		const result = analyzeExpressionMonotonicity(handle)
		expect(result.success && result.monotonic)
			.toEqual([{ formula: 'sum', noun: 'x', direction: 'nondecreasing' }, { formula: 'sum', noun: 'y', direction: 'nondecreasing' }])
	})

	it('samples both cases, and changes nothing for definitions without optional types', () => {
		const handle = (optional: boolean) => define({ nouns: { x: { type: { type: 'integer', min: '0', max: '9', ...(optional ? { optional: true } : {}) } } }, predicates: { p: { predicate: compared('gte', noun('x'), integer(0)) } } })
		expect(sampleExpression(handle(true), 'p'))
			.toMatchObject({ status: 'passed', counts: { samples: 200, failed: expect.any(Number) as number } })
		const optional = sampleExpression(handle(true), 'p')
		expect(optional.status === 'passed' && optional.counts.failed)
			.toBeGreaterThan(50)
		expect(sampleExpression(handle(false), 'p'))
			.toMatchObject({ status: 'passed', counts: { samples: 200, checked: 200, failed: 0 } })
	})

	it('exports a JSON Schema that accepts the same values', () => {
		const ajv = new Ajv({ strict: false })
		const type = { type: 'list', fields: { a: { type: 'integer', min: '0', optional: true }, b: { type: 'text' } } } as const
		const cases = [
			[type, [[{ b: '' }], [{ a: '1', b: '' }], [{ a: null, b: '' }], [{ a: '1' }], []]],
			[{ type: 'integer', min: '0', optional: true }, [null, '1', '-1', '', undefined]],
			[{ type: 'integer', min: '0' }, [null, '1']],
		] as const
		for (const [declared, values] of cases) {
			const schema = expressionValueSchema(declared)
			if (!schema.valid)
				throw new Error(JSON.stringify(schema.diagnostics))
			const validate = ajv.compile(schema.schema)
			const handle = define({ nouns: { x: { type: declared } } })
			for (const value of values) {
				expect(validate(value), JSON.stringify([declared, value]))
					.toBe(evaluateExpression(handle, { x: value }).success && value !== undefined)
			}
		}
	})
})

describe('optional values against an independent evaluator', () => {
	it.each([[1, 4_096], [2, 2], [3, 12]])('evaluates, proves, samples and bounds random definitions the same way (seed %i, %i cases)', (seed, maxCases) => {
		const seen = new Map<string, number>()
		const count = (key: string): void => void seen.set(key, (seen.get(key) ?? 0) + 1)
		const limits = { maxCases, maxWork: 2_000_000 }
		for (let index = 0; index < 90; index++) {
			const random = randomOf(seed * 1_000_000 + index)
			const definition = randomDefinition(random)
			const defined = defineExpression(definition)
			if (!defined.valid) {
				// 產生器只會寫出沒有交集的 enum（D375）；其他的都要通過。
				expect(defined.diagnostics.map(item => item.message)
					.every(message => message.startsWith('No value of enum')), JSON.stringify(defined.diagnostics))
					.toBe(true)
				continue
			}
			const handle = defined.data
			const context = JSON.stringify({ seed, index, definition })
			const inputs: PlainInputs[] = Array.from({ length: 40 }, () => randomInputs(definition, random))
			const ranges = analyzeExpressionRanges(handle)
			if (!ranges.success)
				throw new Error(context)
			for (const item of inputs) {
				const own = evaluator(definition, item)
				const result = evaluateExpression(handle, toInputs(definition, item))
				if (!result.success)
					throw new Error(`${JSON.stringify(result.diagnostics)} ${context}`)
				for (const [name, found] of [...Object.entries(result.formulas), ...Object.entries(result.predicates)]) {
					const expected = attempt(() => name in result.formulas ? own.formula(name) : own.predicate(name))
					const actual = found.status === 'failed' ? found.diagnostic.code : typeof found.value === 'boolean' ? found.value : found.value.type === 'absent' ? null : found.value.type === 'integer' ? Number(found.value.value) : (found.value as { value: string | boolean }).value
					expect(actual, `${name} ${JSON.stringify(item)} ${context}`)
						.toBe(expected instanceof Failed ? expected.code : expected)
					if (!(expected instanceof Failed) && name in ranges.predicates) {
						expect(expected ? ranges.predicates[name]!.mayBeTrue : ranges.predicates[name]!.mayBeFalse, context)
							.toBe(true)
					}
					if (expected === null) {
						expect(ranges.formulas[name]!.mayBeAbsent, context)
							.toBe(true)
					}
				}
				if (definition.properties) {
					expect(evaluateExpressionProperty(handle, 'r', toInputs(definition, item)), `${JSON.stringify(item)} ${context}`)
						.toMatchObject({ success: true, outcome: outcomeOf(propertyOutcome(definition, 'r', item)) })
				}
			}
			const predicates = Object.keys(definition.predicates!)
			const claims: Exclude<ExpressionClaim, string>[] = [
				...predicates.flatMap((predicate): Exclude<ExpressionClaim, string>[] => [{ kind: 'always', predicate }, { kind: 'never', predicate, assume: random.pick(predicates) }, { kind: 'defined', predicate }, { kind: 'given', predicate }]),
				...Object.keys(definition.formulas!)
					.flatMap((formula): Exclude<ExpressionClaim, string>[] => [{ kind: 'range', formula }, { kind: 'given', formula, assume: random.pick(predicates) }]),
				...(definition.properties ? [{ kind: 'property', property: 'r' }, { kind: 'vacuous', property: 'r' }, { kind: 'given', property: 'r' }] as const : []),
			]
			for (const claim of claims) {
				const refuted = (item: PlainInputs): boolean => {
					if ('property' in claim) {
						const outcome = propertyOutcome(definition, 'r', item)
						return claim.kind === 'property' ? outcome === 'violated' : claim.kind === 'vacuous' ? outcome === 'holds' || outcome === 'violated' : outcome instanceof Failed && outcome.code === 'VALUE_ABSENT'
					}
					const own = evaluator(definition, item)
					if (claim.assume !== undefined && attempt(() => own.predicate(claim.assume!)) !== true)
						return false
					const value = attempt(() => 'predicate' in claim ? own.predicate(claim.predicate) : own.formula(claim.formula))
					if (value instanceof Failed)
						return claim.kind === 'defined' || (claim.kind === 'given' && value.code === 'VALUE_ABSENT') || (claim.kind === 'range' && value.code === 'RESULT_OUT_OF_RANGE' && value.formula === claim.formula)
					return claim.kind === 'always' ? value === false : claim.kind === 'never' && value === true
				}
				const result = checkExpression(handle, claim, { limits, samples: 40 })
				count(`${claim.kind} ${result.status}`)
				if (result.status === 'proved') {
					expect(inputs.find(refuted), `${JSON.stringify(claim)} ${context}`)
						.toBeUndefined()
				}
				if (result.status === 'counterexample') {
					// 主張沒用到的名詞補上任意合法的值。
					const item: PlainInputs = { ...randomInputs(definition, random), ...fromInputs(definition, result.inputs) }
					expect([legal(definition, item), refuted(item)], `${JSON.stringify([claim, result.inputs])} ${context}`)
						.toEqual([true, true])
				}
			}
			if (index % 5 === 0) {
				const generated = generateExpressionMutants(handle, { limit: 6 })
				const assessed = assessExpressionMutants(handle, [], { limits, samples: 40, limit: 6 })
				if (!generated.success || !assessed.success)
					throw new Error(context)
				for (const [position, { verdict }] of assessed.results.entries()) {
					count(`mutant ${verdict}`)
					if (verdict !== 'equivalent')
						continue
					const { definition: changed, path: [kind, name] } = generated.mutants[position]!
					for (const item of inputs) {
						const value = (source: ExpressionDefinition) => attempt(() => kind === 'formulas'
							? evaluator(source, item)
									.formula(name as string)
							: evaluator(source, item)
									.predicate(name as string))
						const before = value(definition)
						if (!(before instanceof Failed)) {
							expect(value(changed), context)
								.toBe(before)
						}
					}
				}
			}
		}
		for (const key of ['always proved', 'always counterexample', 'given proved', 'given counterexample', 'range counterexample', 'property counterexample', 'mutant equivalent', 'mutant survived']) {
			expect(seen.get(key) ?? 0, `${key} ${JSON.stringify([...seen])}`)
				.toBeGreaterThan(0)
		}
	}, 120_000)
})
