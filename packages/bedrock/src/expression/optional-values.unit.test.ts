import type { ExpressionDefinition as PlainDefinition, PlainInputs, PlainRow } from '../../tests/expression/oracles/optional-values'
import type { ExpressionClaim, ExpressionDefinition, ExpressionNode, ExpressionPredicate } from './index'
import Ajv from 'ajv/dist/2020'
import { describe, expect, it } from 'vitest'
import { attempt, evaluator, Failed, fromInputs, legal, outcomeOf, propertyOutcome, randomDefinition, randomInputs, randomOf, toInputs } from '../../tests/expression/oracles/optional-values'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, analyzeExpressionRanges, assessExpressionMutants, checkExpression, checkExpressionShape, defineExpression, evaluateExpression, evaluateExpressionProperty, expressionValueSchema, findExpressionBoundaryInputs, generateExpressionMutants, getExpressionComparisons, proveExpression, sampleExpression } from './index'
import { AUDIT_FAILED } from './proof-audit'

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

	it('reports the same reason in every order when items fail for different reasons (17.2)', () => {
		const quotient: ExpressionNode = { op: 'div', args: [integer(6), field('m')], scale: 0, rounding: 'down' }
		const handle = define({
			nouns: { rows: { type: { type: 'list', fields: { n: { type: 'integer', min: '0', max: '3', optional: true }, m: { type: 'integer', min: '0', max: '3' } } } } },
			formulas: { total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'rows', of: { op: 'add', args: [field('n'), quotient] } } } },
			predicates: { every: { predicate: { op: 'forall', list: 'rows', holds: compared('gt', field('n'), quotient) } } },
			properties: {
				raised: { followUp: { rows: { op: 'map', set: { m: { op: 'add', args: [field('n'), integer(1)] } } } }, holds: compared('eq', integer(1), integer(1)) },
				divided: { followUp: { rows: { op: 'map', set: { m: { op: 'add', args: [field('n'), quotient] } } } }, holds: compared('eq', integer(1), integer(1)) },
			},
		})
		// 一筆沒有 `n`；一筆的 `m` 是 0；一筆加一之後超過 3。
		const rows = [{ m: '1' }, { n: '3', m: '0' }, { n: '3', m: '3' }]
		for (const order of [[0, 1], [1, 0], [0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
			const inputs = { rows: order.map(index => rows[index]) }
			expect(evaluateExpression(handle, inputs), String(order))
				.toMatchObject({ formulas: { total: { diagnostic: { code: 'VALUE_ABSENT' } } }, predicates: { every: { diagnostic: { code: 'VALUE_ABSENT' } } } })
			// 有一筆求不出值就是求不出值，不管別筆超出範圍的先不先遇到。
			for (const property of ['raised', 'divided']) {
				expect(evaluateExpressionProperty(handle, property, inputs), `${property} ${order}`)
					.toMatchObject({ success: true, outcome: 'failed', diagnostic: { code: 'VALUE_ABSENT' } })
			}
		}
		for (const order of [[1, 2], [2, 1]]) {
			expect(evaluateExpressionProperty(handle, 'divided', { rows: order.map(index => rows[index]) }), String(order))
				.toMatchObject({ outcome: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO' } })
			expect(evaluateExpressionProperty(handle, 'raised', { rows: order.map(index => rows[index]) }), String(order))
				.toMatchObject({ outcome: 'discarded' })
		}
		// 超過求值的上限不能再往下求：不管先後都是超過上限。
		const limited = defineExpression({ nouns: { rows: { type: { type: 'list', fields: { n: { type: 'integer', optional: true } } } } }, formulas: { s: { type: { type: 'integer' }, expression: { op: 'sum', list: 'rows', of: { op: 'mul', args: [field('n'), field('n')] } } } } }, { limits: { maxDigits: 4 } })
		for (const list of [[{}, { n: '1000' }], [{ n: '1000' }, {}]]) {
			expect(limited.valid && evaluateExpression(limited.data, { rows: list }))
				.toMatchObject({ formulas: { s: { diagnostic: { code: 'EVALUATION_LIMIT' } } } })
		}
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

	it('asks what a definition itself reads when a set is asked for one of its values', () => {
		const chosen: ExpressionNode = { op: 'if', condition: compared('eq', noun('z'), integer(0)), then: ABSENT, else: noun('e') }
		const handle = define({ nouns: { s: { type: { type: 'set', values: ['p', 'q'] } }, e: { type: { type: 'enum', values: ['p', 'q'] } }, z: { type: { type: 'integer', min: '0', max: '9' } } }, predicates: { inner: { predicate: { op: 'contains', args: [noun('s'), chosen] } }, outer: { predicate: { predicate: 'inner' } } } })
		// 讀到沒有的值的是 `inner`，不是只引用它的 `outer`。
		for (const ask of [proveExpression, checkExpression]) {
			expect(ask(handle, { kind: 'given', predicate: 'outer', own: true }))
				.toMatchObject({ status: 'proved' })
			expect(ask(handle, { kind: 'given', predicate: 'inner', own: true }))
				.toMatchObject({ status: 'counterexample', inputs: { z: '0' } })
		}
	})

	it('finds what a definition itself reads behind a reference that reads nothing, in every order', () => {
		const nouns: ExpressionDefinition['nouns'] = Object.fromEntries((['a', 'c'] as const).map(name => [name, { type: { type: 'integer', min: '0', max: '9', optional: true } }]))
		const one: ExpressionPredicate = { predicate: 'one' }
		const own = compared('gt', noun('c'), integer(0))
		const asked = (first: ExpressionPredicate, two: ExpressionPredicate, options = { own: true }) => checkExpression(define({ nouns, predicates: { one: { predicate: first }, two: { predicate: two } } }), { kind: 'given', predicate: 'two', ...options })
		const reads = compared('lt', noun('a'), integer(5))
		for (const two of [all(one, own), all(own, one), any(not(one), own)]) {
			expect(asked(reads, two), JSON.stringify(two))
				.toMatchObject({ status: 'counterexample', inputs: { c: null }, diagnostic: { code: 'VALUE_ABSENT', path: ['predicates', 'two', 'predicate', expect.anything(), expect.anything(), expect.anything(), expect.anything()], absent: { noun: 'c' } } })
		}
		// 不寫 `own` 時停在引用的那一個。
		expect(asked(reads, all(one, own), {} as never))
			.toMatchObject({ status: 'counterexample', diagnostic: { path: ['predicates', 'one', 'predicate', 'args', 0], absent: { noun: 'a' } } })
		// 自己沒有讀到沒有的值，或引用的先問過有沒有：不報，不管引用的那一個還有沒有別的地方會讀到。
		for (const [first, two] of [[reads, any(one, not(one))], [reads, all(one, present(noun('c')), own)], [all(reads, present(noun('c'))), all(one, own)], [present(noun('c')), all(one, own)]] as const) {
			expect(asked(first, two).status, JSON.stringify([first, two]))
				.toBe('proved')
		}
		// 自己和引用的讀同一個名詞，也不看順序。
		for (const two of [all(one, compared('gt', noun('a'), integer(0))), all(compared('gt', noun('a'), integer(0)), one)]) {
			expect(asked(reads, two), JSON.stringify(two))
				.toMatchObject({ status: 'counterexample', diagnostic: { path: expect.arrayContaining(['two']), absent: { noun: 'a' } } })
		}
		// 抽樣和證明各自也收得下。
		const handle = define({ nouns, predicates: { one: { predicate: reads }, two: { predicate: all(one, own) }, free: { predicate: one } } })
		for (const result of [proveExpression(handle, { kind: 'given', predicate: 'two', own: true }), sampleExpression(handle, { kind: 'given', predicate: 'two', own: true })]) {
			expect(result)
				.toMatchObject({ status: 'counterexample', inputs: { c: null } })
			expect(Object.keys((result as { inputs: object }).inputs))
				.toEqual(['a', 'c'])
		}
		// 前提照原本的：前提求不出值的輸入不算。
		expect(checkExpression(handle, { kind: 'given', predicate: 'two', assume: 'free', own: true }))
			.toMatchObject({ status: 'counterexample', inputs: { a: '0', c: null } })
		expect(checkExpression(handle, { kind: 'given', predicate: 'free', own: true }).status)
			.toBe('proved')
		expect(checkExpression(handle, { kind: 'given', predicate: 'missing', own: true }))
			.toMatchObject({ status: 'incomplete', reason: 'invalid' })
	})

	it('gives every kind of operand in a reference a value when it asks for own reads', () => {
		// 引用的每一種寫法讀到沒有的值時都當成有值：自己沒有讀到任何沒有的值的引用一律證得出來或抽樣沒有反例，不會有反例。
		const literal = (type: string, value: string | string[], rest: object = {}): ExpressionNode => ({ literal: { type, ...(type === 'set' ? { values: value } : { value }), ...rest } } as never)
		const type = (rest: object) => ({ type: { optional: true, ...rest } as never })
		const nouns: ExpressionDefinition['nouns'] = {
			n: type({ type: 'integer', min: '0', max: '9' }),
			d: type({ type: 'decimal', scale: 2, unit: { kg: 1 }, min: '0', max: '9' }),
			m: type({ type: 'money', currency: 'TWD', scale: 0, min: '0', max: '9' }),
			t: type({ type: 'text' }),
			e: type({ type: 'enum', values: ['a', 'b'] }),
			b: type({ type: 'boolean' }),
			s: type({ type: 'set', values: ['a', 'b'] }),
			at: type({ type: 'instant' }),
			span: type({ type: 'duration', scale: 0 }),
			go: { type: { type: 'boolean' } },
			rows: { type: { type: 'list', maxItems: 2, identity: 'id', fields: { id: { type: 'enum', values: ['p', 'q'] }, up: { type: 'ref', list: 'rows', optional: true }, k: { type: 'integer', min: '0', max: '9', optional: true }, tags: { type: 'set', values: ['a', 'b'], optional: true } } } },
		}
		const go = compared('eq', noun('go'), literal('boolean', true as never))
		const maybe = (then: ExpressionNode): ExpressionNode => ({ op: 'if', condition: go, then, else: ABSENT })
		const up: ExpressionNode = { field: 'up', follow: ['up', 'k'] }
		const parts: Record<string, ExpressionPredicate> = {
			integer: compared('lt', { op: 'add', args: [noun('n'), integer(1)] }, { op: 'mul', args: [noun('n'), integer(2)] }),
			arithmetic: compared('lt', maybe({ op: 'add', args: [noun('n'), integer(1)] }), { op: 'max', args: [maybe(noun('n')), { op: 'count', list: 'rows' }] }),
			onlyArithmetic: compared('lt', maybe({ op: 'count', arg: noun('s') }), { op: 'round', arg: { op: 'sub', args: [noun('n'), integer(1)] }, scale: 0, rounding: 'down' }),
			timeArithmetic: all(compared('lt', maybe({ op: 'sub', args: [noun('at'), noun('at')] }), noun('span')), compared('lt', maybe({ op: 'add', args: [noun('at'), noun('span')] }), noun('at'))),
			folded: compared('eq', maybe({ op: 'foldCase', arg: noun('t'), letters: 'ascii' }), literal('text', 'a')),
			sets: { op: 'isEmpty', args: [maybe({ op: 'union', args: [noun('s'), { op: 'unionOver', list: 'rows', of: field('tags') }] })] },
			summed: compared('lt', maybe({ op: 'sum', list: 'rows', of: field('k') }), integer(3)),
			absentLeaf: compared('lt', maybe(integer(1)), integer(2)),
			nested: compared('lt', { op: 'coalesce', args: [noun('n'), maybe(noun('n'))] }, integer(2)),
			round: compared('lt', { op: 'round', arg: noun('d'), scale: 0, rounding: 'floor' }, literal('decimal', '1.5', { unit: { kg: 1 } })),
			decimalLeaf: compared('lt', maybe(literal('decimal', '1.25', { unit: { kg: 1 } })), noun('d')),
			money: compared('lt', maybe(literal('money', '3', { currency: 'TWD' })), noun('m')),
			text: { op: 'matches', args: [{ op: 'foldCase', arg: noun('t'), letters: 'ascii' }], pattern: 'a*' },
			textLeaf: compared('eq', maybe(literal('text', 'x')), noun('t')),
			enum: { op: 'in', args: [noun('n'), [maybe(integer(1)), noun('n')]] },
			enumLeaf: compared('eq', noun('e'), maybe(literal('enum', 'a'))),
			boolean: compared('eq', noun('b'), maybe(literal('boolean', false as never))),
			set: { op: 'subset', args: [{ op: 'union', args: [noun('s'), maybe(literal('set', ['a']))] }, noun('s')] },
			contains: { op: 'contains', args: [noun('s'), noun('e')] },
			empty: { op: 'isEmpty', args: [noun('s')] },
			time: compared('lt', noun('at'), maybe(literal('instant', '2026-01-01T00:00:00Z'))),
			duration: compared('lt', noun('span'), maybe(literal('duration', 'PT1H'))),
			counted: compared('lt', { op: 'count', arg: noun('s') }, integer(2)),
			formula: compared('lt', { formula: 'sum' }, { formula: 'may' }),
			follow: { op: 'forall', list: 'rows', holds: compared('gte', up, field('k')) },
			followPresent: { op: 'exists', list: 'rows', holds: present(up) },
			overs: { op: 'subset', args: [{ op: 'intersectOver', list: 'rows', of: field('tags') }, { op: 'unionOver', list: 'rows', of: field('tags') }] },
			rowCount: compared('gt', { op: 'count', list: 'rows', where: compared('gt', field('k'), integer(1)) }, { op: 'count', list: 'rows' }),
		}
		const names = Object.keys(parts)
		const handle = define({
			nouns,
			formulas: { sum: { type: { type: 'integer' }, expression: { op: 'sum', list: 'rows', of: field('k'), where: compared('gt', field('k'), integer(0)) } }, may: { type: { type: 'integer', optional: true }, expression: maybe(noun('n')) }, required: { type: { type: 'integer' }, expression: maybe(noun('n')) } },
			predicates: { ...Object.fromEntries(names.map(name => [name, { predicate: parts[name]! }])), must: { predicate: compared('gt', { formula: 'required' }, integer(1)) }, ...Object.fromEntries([...names, 'must'].map(name => [`${name}Used`, { predicate: { predicate: name } }])) },
			properties: { p: { followUp: { go: literal('boolean', true as never) }, holds: any({ predicate: 'nested', run: 'followUp' }, not({ predicate: 'nested' })) } },
		})
		for (const name of [...names, 'must']) {
			// 它自己真的會讀到沒有的值；引用它的只有它有問題。
			expect(checkExpression(handle, { kind: 'given', predicate: name === 'must' ? 'mustUsed' : name }).status, name)
				.toBe('counterexample')
			expect(['proved', 'sampled'], name)
				.toContain(checkExpression(handle, { kind: 'given', predicate: `${name}Used`, own: true }).status)
			expect(sampleExpression(handle, { kind: 'given', predicate: `${name}Used`, own: true }), name)
				.toMatchObject({ status: 'passed', counts: { failed: 0 } })
		}
		expect(checkExpression(handle, { kind: 'given', property: 'p' }))
			.toMatchObject({ status: 'counterexample', diagnostic: { absent: { noun: 'n' } } })
		expect(checkExpression(handle, { kind: 'given', property: 'p', own: true }).status)
			.toBe('proved')
	})

	it('names the noun, field or formula without a value', () => {
		const source = (definition: ExpressionDefinition, inputs: Record<string, unknown>, name = 'p') => {
			const result = evaluateExpression(define(definition), inputs)
			const item = result.success ? result.predicates[name]! : undefined
			return item?.status === 'failed' ? item.diagnostic.absent : item
		}
		const nouns: ExpressionDefinition['nouns'] = { a: { type: { type: 'integer', optional: true } }, b: { type: { type: 'integer', optional: true } }, rows: { type: { type: 'list', identity: 'id', fields: { id: { type: 'integer' }, up: { type: 'ref', list: 'rows', optional: true }, k: { type: 'integer', optional: true } } } } }
		const inputs = { a: null, b: null, rows: [{ id: '1' }] }
		const p = (predicate: ExpressionPredicate, formulas: ExpressionDefinition['formulas'] = {}): ExpressionDefinition => ({ nouns, formulas, predicates: { p: { predicate } } })
		const zero = integer(0)
		expect(source(p(compared('gt', { op: 'coalesce', args: [ABSENT, noun('b'), noun('a')] }, zero)), inputs))
			.toEqual({ noun: 'b' })
		expect(source(p({ op: 'forall', list: 'rows', holds: compared('gt', field('k'), zero) }), inputs))
			.toEqual({ list: 'rows', field: 'k' })
		expect(source(p({ op: 'forall', list: 'rows', holds: compared('gt', { field: 'up', follow: ['k'] }, zero) }), inputs))
			.toEqual({ list: 'rows', field: 'up' })
		// 公式沒有值時是它讀的那個名詞；自己寫了沒有值時是公式。
		const formula = (expression: ExpressionNode) => p(compared('gt', { formula: 'f' }, zero), { f: { type: { type: 'integer', optional: true }, expression } })
		expect(source(formula(noun('a')), inputs))
			.toEqual({ noun: 'a' })
		expect(source(formula(ABSENT), inputs))
			.toEqual({ formula: 'f' })
		// 第二組輸入沒有值的名詞和欄位。
		const next = define({ ...p(compared('gt', noun('a'), zero)), properties: {
			noun: { followUp: { a: ABSENT }, holds: { predicate: 'p', run: 'followUp' } },
			field: { followUp: { rows: { op: 'map', set: { k: noun('a') } } }, holds: compared('gt', { formula: 'total', run: 'followUp' }, zero) },
		}, formulas: { total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'rows', of: field('k') } } } })
		expect(evaluateExpressionProperty(next, 'noun', { a: '1' }))
			.toMatchObject({ outcome: 'failed', diagnostic: { absent: { noun: 'a' } } })
		expect(evaluateExpressionProperty(next, 'field', { a: null, rows: [{ id: '1', k: '2' }] }))
			.toMatchObject({ outcome: 'failed', diagnostic: { absent: { list: 'rows', field: 'k' } } })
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

	it('does not prove a claim because the encoding leaves no input to look at', () => {
		// 每一個都有合法的輸入讓主張不成立；從前輔助變數或佔位的值放不進給它的範圍，限制無解，兩個相反的主張都「證得出來」。
		const amount = (min: number, max: number, optional = false) => ({ type: { type: 'integer', min: String(min), max: String(max), ...(optional ? { optional } : {}) } as const })
		const both = (definition: ExpressionDefinition, predicate = 'p') => (['always', 'never'] as const).map(kind => proveExpression(define(definition), { kind, predicate }).status)
		const undecided = ['counterexample', 'counterexample']
		// 必填的放第一個：後面的會員價和 0 不在 100–200 裡。
		const nouns = { base: amount(100, 200), member: amount(1, 50, true), coupon: amount(1, 50, true), total: amount(0, 1000), x: amount(0, 9) }
		const price: ExpressionDefinition = { nouns, formulas: { price: { type: { type: 'integer' }, expression: { op: 'coalesce', args: [noun('base'), noun('member'), integer(0)] } } }, predicates: {
			p: { predicate: compared('gt', noun('total'), { formula: 'price' }) },
			reads: { predicate: compared('gt', noun('coupon'), { formula: 'price' }) },
		} }
		expect(both(price))
			.toEqual(undecided)
		expect(proveExpression(define(price), { kind: 'given', predicate: 'reads' }))
			.toMatchObject({ status: 'counterexample', inputs: { coupon: null } })
		// 一定沒有值、宣告的範圍不包括 0 的公式。
		const f: ExpressionNode = { formula: 'f' }
		const small = compared('lt', noun('x'), integer(3))
		for (const [min, max] of [[5, 9], [-9, -5]] as const) {
			for (const expression of [ABSENT, { op: 'coalesce', args: [ABSENT, ABSENT] }] satisfies ExpressionNode[]) {
				for (const used of [
					{ op: 'max', args: [f, noun('x')] },
					{ op: 'min', args: [f, noun('x')] },
					{ op: 'div', args: [{ op: 'add', args: [f, noun('x')] }, integer(3)], scale: 0, rounding: 'down' },
					{ op: 'coalesce', args: [f, noun('member'), noun('x')] },
					{ op: 'if', condition: small, then: f, else: { op: 'add', args: [f, integer(1)] } },
				] satisfies ExpressionNode[]) {
					// 用到它的那一邊只在 x 不小於 3 時求值，那裡求不出值或不成立。
					const definition: ExpressionDefinition = { nouns, formulas: { f: { ...amount(min, max, true), expression } }, predicates: { p: { predicate: any(small, all(present(f), compared('lt', used, integer(6)))) } } }
					expect(both(definition), JSON.stringify([min, expression, used]))
						.toEqual(undecided)
				}
			}
		}
		// 一定沒有值的文字：定義裡沒有任何文字、宣告的樣式不符合佔位的文字。
		const text = (type: object, predicate: ExpressionPredicate, extra: ExpressionDefinition['nouns'] = {}): ExpressionDefinition => ({ nouns: { ...nouns, ...extra }, formulas: { f: { type: { type: 'text', optional: true, ...type }, expression: ABSENT } }, predicates: { p: { predicate } } })
		for (const letters of ['ascii', 'unicode'] as const) {
			const folded: ExpressionPredicate = { op: 'matches', args: [{ op: 'foldCase', arg: f, letters }], pattern: 'a|A' }
			expect(both(text({}, any(small, all(present(f), folded)))), letters)
				.toEqual(undecided)
			expect(proveExpression(define(text({}, folded)), { kind: 'given', predicate: 'p' }).status, letters)
				.toBe('counterexample')
		}
		const matching: ExpressionNode = { op: 'if', condition: { op: 'matches', args: [f], pattern: '[ab]+' }, then: integer(1), else: noun('x') }
		const guarded: ExpressionNode = { op: 'if', condition: present(f), then: { op: 'max', args: [matching, noun('x')] }, else: noun('x') }
		// x 是 0、`t` 不是 `zz` 時不成立。
		expect(proveExpression(define(text({ pattern: '[ab]+' }, any(compared('gte', guarded, integer(1)), compared('eq', noun('t'), { literal: { type: 'text', value: 'zz' } })), { t: { type: { type: 'text' } } })), 'p').status)
			.toBe('counterexample')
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

	it('tells a mutant apart by the inputs where only one side has a value', () => {
		const amount = (max: string) => ({ type: { type: 'integer', min: '0', max } as const })
		const handle = define({ nouns: { x: amount('9'), a: amount('1000000'), b: amount('1000000') }, formulas: {
			// 有值時一定是 5，改了門檻之後有沒有值不同：看值域不能說沒有差別。
			five: { type: { type: 'integer', optional: true }, expression: { op: 'if', condition: compared('gt', noun('x'), integer(4)), then: integer(5), else: ABSENT } },
			// 只有加起來剛好是 1234567 時不同，抽樣抽不到，由證明層找：原本沒有值，改過之後有值。
			rare: { type: { type: 'integer', optional: true }, expression: { op: 'if', condition: compared('gt', { op: 'add', args: [noun('a'), noun('b')] }, integer(1_234_567)), then: noun('a'), else: ABSENT } },
		} })
		const assessed = assessExpressionMutants(handle, [])
		if (!assessed.success)
			throw new Error(JSON.stringify(assessed))
		const found = (name: string) => assessed.results.filter(item => item.mutant.path[1] === name && JSON.stringify(item.mutant.path)
			.includes('condition'))
		expect(found('five')
			.map(item => item.verdict))
			.toEqual(['survived', 'survived'])
		expect(found('rare'))
			.toMatchObject([
				{ verdict: 'survived', found: 'proof', witness: { before: { type: 'absent' }, after: { status: 'value', value: { type: 'integer' } } } },
				{ verdict: 'survived', found: 'proof', witness: { before: { type: 'integer' }, after: { status: 'value', value: { type: 'absent' } } } },
			])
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
	// 平常跑三個種子；`OPTIONAL_VALUES_SEED` 是第一個種子，`OPTIONAL_VALUES_CASES` 是每個種子幾份定義。
	const first = Number(process.env.OPTIONAL_VALUES_SEED ?? 1)
	const cases = Number(process.env.OPTIONAL_VALUES_CASES ?? 90)
	it.each([[first, 4_096], [first + 1, 2], [first + 2, 12]])('evaluates, proves, samples and bounds random definitions the same way (seed %i, %i cases)', (seed, maxCases) => {
		const seen = new Map<string, number>()
		const count = (key: string): void => void seen.set(key, (seen.get(key) ?? 0) + 1)
		const limits = { maxCases, maxWork: 2_000_000 }
		for (let index = 0; index < cases; index++) {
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
				if (Array.isArray(item.rows) && item.rows.length > 1) {
					// 清單倒過來，每個值、每個求不出值的原因都一樣（§17.2）。
					const reversed = toInputs(definition, { ...item, rows: [...item.rows as readonly PlainRow[]].reverse() })
					expect(evaluateExpression(handle, reversed), `${JSON.stringify(item)} ${context}`)
						.toEqual(result)
					if (definition.properties) {
						const outcome = (from: unknown) => {
							const found = evaluateExpressionProperty(handle, 'r', from)
							return found.success && [found.outcome, found.outcome === 'failed' && found.diagnostic]
						}
						expect(outcome(reversed), `${JSON.stringify(item)} ${context}`)
							.toEqual(outcome(toInputs(definition, item)))
					}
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
				expect(JSON.stringify(result), `${JSON.stringify(claim)} ${context}`)
					.not.toContain(AUDIT_FAILED)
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
			// 只問自己直接讀到的（`own`）：反例一定是自己讀到的，原本的定義在那裡也求不出值；證得出來時沒有一組輸入是自己讀到的。
			for (const name of [...predicates, ...Object.keys(definition.formulas!)]) {
				const claim: ExpressionClaim = name in definition.predicates! ? { kind: 'given', predicate: name, own: true } : { kind: 'given', formula: name, own: true }
				const result = checkExpression(handle, claim, { limits, samples: 40 })
				count(`own ${result.status}`)
				expect(JSON.stringify(result), `${JSON.stringify(claim)} ${context}`)
					.not.toContain(AUDIT_FAILED)
				const failed = (inputs: unknown): readonly [string, unknown] | undefined => {
					const evaluated = evaluateExpression(handle, inputs)
					const item = evaluated.success ? evaluated.predicates[name] ?? evaluated.formulas[name] : undefined
					return item?.status === 'failed' ? [item.diagnostic.code, item.diagnostic.path[1]] : undefined
				}
				if (result.status === 'proved') {
					expect(inputs.find(item => failed(toInputs(definition, item))
						?.join(' ') === `VALUE_ABSENT ${name}`), `${JSON.stringify(claim)} ${context}`)
						.toBeUndefined()
				}
				if (result.status === 'counterexample') {
					expect([result.diagnostic?.code, result.diagnostic?.path[1]], `${JSON.stringify(claim)} ${context}`)
						.toEqual(['VALUE_ABSENT', name])
					expect(Object.keys(result.inputs)
						.every(noun => noun in definition.nouns))
						.toBe(true)
					const item: PlainInputs = { ...randomInputs(definition, random), ...fromInputs(definition, result.inputs) }
					expect(failed(toInputs(definition, item))?.[0], `${JSON.stringify([claim, result])} ${context}`)
						.toBe('VALUE_ABSENT')
				}
			}
			if (index % 5 === 0) {
				const generated = generateExpressionMutants(handle, { limit: 6 })
				const assessed = assessExpressionMutants(handle, [], { limits, samples: 40, limit: 6 })
				if (!generated.success || !assessed.success)
					throw new Error(context)
				expect(JSON.stringify([assessed, analyzeExpressionBranches(handle, { limits, samples: 5 })]), context)
					.not.toContain(AUDIT_FAILED)
				for (const [position, { verdict }] of assessed.results.entries()) {
					count(`mutant ${verdict}`)
					if (verdict !== 'equivalent')
						continue
					const { definition: changed, path: [kind, name] } = generated.mutants[position]!
					for (const item of inputs) {
						const value = (source: PlainDefinition) => attempt(() => kind === 'formulas'
							? evaluator(source, item)
									.formula(name as string)
							: evaluator(source, item)
									.predicate(name as string))
						const before = value(definition)
						if (!(before instanceof Failed)) {
							expect(value(changed as PlainDefinition), context)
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
