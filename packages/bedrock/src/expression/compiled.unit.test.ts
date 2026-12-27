// 編譯過的求值器（compiled.ts）的介面和三值的規則，逐條手寫；大量的對照在 compiled-comparison.unit.test.ts。預期值來自 docs/packages 的說明、docs/rfc 17 章 §1.5 和手算。
import type { ExpressionDefinition } from './index'
import { describe, expect, it } from 'vitest'
import { compileExpressionEvaluation, compileExpressionProperty, compileUncertainExpressionEvaluation, compileUncertainExpressionProperty, defineExpression, evaluateExpression, evaluateExpressionProperty, UNKNOWN_VALUE } from './index'
import { addUnits, divideUnits, factorOf, fixedText, multiplyUnits, plainText, scaleUnits, subtractUnits, unitsOf } from './scaled'

type Written = any
const op = (name: string, ...args: Written[]): Written => ({ op: name, args })
const noun = (name: string): Written => ({ noun: name })
const integer = (value: number | string): Written => ({ literal: { type: 'integer', value: String(value) } })
const YES = { literal: { type: 'boolean', value: true } }
const isTrue = (value: Written): Written => op('eq', value, YES)

function handleOf(definition: Written, options?: Written): Written {
	const result = defineExpression(definition as ExpressionDefinition, options)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

const int = (value: string): Written => ({ status: 'value', value: { type: 'integer', value } })
const NOUNS = {
	a: { type: { type: 'integer', min: '0', max: '9' } },
	b: { type: { type: 'integer', min: '0', max: '9', optional: true } },
	p: { type: { type: 'boolean' } },
	q: { type: { type: 'boolean', optional: true } },
	rows: { type: { type: 'list', maxItems: 4, fields: { n: { type: 'integer', min: '0', max: '9' }, m: { type: 'integer', min: '0', max: '9', optional: true } } } },
}
const RESULT = { type: 'integer', min: '-100', max: '100' }
const YES_PREDICATE = op('gte', noun('a'), integer(0))
const HALF = { op: 'div', args: [integer(4), noun('a')], scale: 0, rounding: 'down' }

describe('compileExpressionEvaluation', () => {
	const handle = handleOf({
		nouns: NOUNS,
		formulas: { total: { type: RESULT, expression: op('add', noun('a'), op('coalesce', noun('b'), integer(1))) }, half: { type: RESULT, expression: HALF } },
		predicates: { big: { predicate: op('gt', { formula: 'total' }, integer(5)) } },
	})

	it('evaluates one compiled function for many inputs', () => {
		const run = compileExpressionEvaluation(handle, { formulas: ['total'], predicates: ['big'] })
		expect(run({ a: '3', b: '4' }))
			.toEqual({ success: true, formulas: { total: int('7') }, predicates: { big: { status: 'value', value: true } } })
		expect(run({ a: '3', b: null }))
			.toEqual({ success: true, formulas: { total: int('4') }, predicates: { big: { status: 'value', value: false } } })
	})

	it('evaluates everything when no names are given', () => {
		const inputs = { a: '0', b: '4' }
		expect(compileExpressionEvaluation(handle)(inputs))
			.toEqual(evaluateExpression(handle, inputs))
		expect(compileExpressionEvaluation(handle)(inputs))
			.toMatchObject({ formulas: { half: { status: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO', path: ['formulas', 'half', 'expression'] } } } })
	})

	it('shares frozen diagnostics between results', () => {
		const run = compileExpressionEvaluation(handle, { formulas: ['half'], predicates: [] })
		const [first, second] = [run({ a: '0' }), run({ a: '0' })] as Written[]
		expect(Object.isFrozen(first.formulas.half.diagnostic))
			.toBe(true)
		expect(second.formulas.half.diagnostic)
			.toEqual(first.formulas.half.diagnostic)
	})

	it.each([
		['a missing noun', { b: '1' }],
		['a value outside its type', { a: '10', b: '1' }],
		['a number that is not written as text', { a: 1, b: '1' }],
		['a noun nobody declared', { a: '1', b: '1', other: '1' }],
		['no object', null],
	])('reports %s like the interpreter', (_, inputs) => {
		const result = compileExpressionEvaluation(handle)(inputs)
		expect(result)
			.toEqual(evaluateExpression(handle, inputs))
		expect(result.success)
			.toBe(false)
		expect(compileUncertainExpressionEvaluation(handle)(inputs))
			.toEqual(result)
	})

	it.each([
		['a formula', { formulas: ['none'] }],
		['a predicate', { predicates: ['none'] }],
		['a sourceOnly noun', { sourceOnly: ['none'] }],
	])('reports %s that does not exist on every evaluation', (_, request) => {
		const run = compileExpressionEvaluation(handle, request)
		expect(run({ a: '1', b: '1' }))
			.toEqual(evaluateExpression(handle, { a: '1', b: '1' }, request))
		expect(run({ a: '1', b: '1' }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID' }] })
	})

	it('refuses a handle that defineExpression did not make', () => {
		expect(compileExpressionEvaluation({} as Written)({}))
			.toEqual(evaluateExpression({} as Written, {}))
		expect(compileExpressionProperty({} as Written, 'x')({}))
			.toEqual(evaluateExpressionProperty({} as Written, 'x', {}))
	})

	it.each(['comparisons', 'branches', 'reads'])('refuses to record %s', (key) => {
		expect(() => compileExpressionEvaluation(handle, { [key]: true }))
			.toThrow(new TypeError(`A compiled evaluation does not record ${key}; use evaluateExpression`))
	})

	it('keeps the request it was compiled with', () => {
		const formulas = ['total']
		const run = compileExpressionEvaluation(handle, { formulas, predicates: [] })
		formulas.push('half')
		expect(run({ a: '1', b: '1' }))
			.toEqual({ success: true, formulas: { total: int('2') }, predicates: {} })
	})

	it('is exact beyond the safe integers', () => {
		const wide = { type: 'integer', min: '-99999999999999999999999999', max: '99999999999999999999999999' }
		const big = handleOf({
			nouns: { x: { type: wide }, y: { type: wide } },
			formulas: { product: { type: { type: 'integer', min: `-${'9'.repeat(60)}`, max: '9'.repeat(60) }, expression: op('mul', noun('x'), noun('y')) }, sum: { type: wide, expression: op('add', noun('x'), noun('y')) } },
		})
		const run = compileExpressionEvaluation(big)
		expect(run({ x: '9007199254740991', y: '3' }))
			.toMatchObject({ formulas: { product: int('27021597764222973'), sum: int('9007199254740994') } })
		expect(run({ x: '12345678901234567890', y: '-98765432109876543210' }))
			.toMatchObject({ formulas: { product: int('-1219326311370217952237463801111263526900'), sum: int('-86419753208641975320') } })
	})

	it('orders text by code points, not by UTF-16 units', () => {
		// 「～」是 U+FF5E，「😀」是 U+1F600；照 UTF-16 的單位比會反過來。
		const words = handleOf({
			nouns: { words: { type: { type: 'list', maxItems: 3, fields: { word: { type: 'text' } } } } },
			formulas: { first: { type: { type: 'text', optional: true }, expression: { op: 'collect', list: 'words', first: true, orderBy: [{ by: { field: 'word' } }], of: { field: 'word' } } } },
		})
		expect(compileExpressionEvaluation(words)({ words: [{ word: '😀' }, { word: '～' }] }))
			.toEqual({ success: true, formulas: { first: { status: 'value', value: { type: 'text', value: '～' } } }, predicates: {} })
	})

	it('stops at the same limits', () => {
		const definition = { nouns: NOUNS, formulas: { total: { type: RESULT, expression: { op: 'sum', list: 'rows', of: { field: 'n' } } } } }
		const rows = Array.from({ length: 4 }, () => ({ n: '1' }))
		for (const limits of [{ maxWork: 4 }, { maxDigits: 3 }]) {
			const limited = handleOf(definition, { limits })
			expect(compileExpressionEvaluation(limited)({ rows }))
				.toEqual(evaluateExpression(limited, { rows }))
		}
		expect(compileExpressionEvaluation(handleOf(definition, { limits: { maxWork: 4 } }))({ rows }))
			.toMatchObject({ formulas: { total: { status: 'failed', diagnostic: { code: 'EVALUATION_LIMIT' } } } })
	})
})

describe('compileExpressionProperty', () => {
	const property = (followUp: Written, holds: Written, when?: Written): Written => ({ nouns: NOUNS, properties: { step: { followUp, holds, ...(when ? { assume: when } : {}) } } })
	it('gives the same outcome and second inputs', () => {
		const handle = handleOf(property({ a: op('add', noun('a'), integer(1)) }, op('gt', { noun: 'a', run: 'followUp' }, noun('a')), op('neq', noun('a'), integer(3))))
		const run = compileExpressionProperty(handle, 'step')
		expect(run({ a: '4' }))
			.toEqual({ success: true, outcome: 'holds', followUp: { a: '5' } })
		expect(run({ a: '3' }))
			.toEqual({ success: true, outcome: 'unmet' })
		expect(run({ a: '9' }))
			.toMatchObject({ success: true, outcome: 'discarded', diagnostic: { code: 'INPUT_OUT_OF_RANGE' } })
		for (const a of ['4', '3', '9']) {
			expect(run({ a }))
				.toEqual(evaluateExpressionProperty(handle, 'step', { a }))
		}
	})

	it('reads a formula and a predicate over the second inputs', () => {
		const handle = handleOf({
			nouns: NOUNS,
			formulas: { twice: { type: RESULT, expression: op('mul', noun('a'), integer(2)) } },
			predicates: { even: { predicate: op('eq', { formula: 'twice' }, integer(4)) } },
			properties: { step: { followUp: { a: op('add', noun('a'), integer(1)) }, holds: op('all', op('eq', { formula: 'twice', run: 'followUp' }, integer(4)), op('eq', { formula: 'twice' }, integer(2)), { predicate: 'even', run: 'followUp' }, op('not', { predicate: 'even' })) } },
		})
		expect(compileExpressionProperty(handle, 'step')({ a: '1' }))
			.toEqual({ success: true, outcome: 'holds', followUp: { a: '2' } })
	})

	it('reports a property that does not exist', () => {
		const handle = handleOf(property({ a: noun('a') }, YES_PREDICATE))
		expect(compileExpressionProperty(handle, 'none')({ a: '1' }))
			.toEqual(evaluateExpressionProperty(handle, 'none', { a: '1' }))
	})

	it('writes an unknown result where it is, and does not know what depends on it', () => {
		const handle = handleOf(property({ a: noun('b'), b: integer(2) }, op('gt', { noun: 'a', run: 'followUp' }, integer(1))))
		const run = compileUncertainExpressionProperty(handle, 'step')
		expect(run({ a: '1', b: '3' }))
			.toEqual({ success: true, outcome: 'holds', followUp: { a: '3', b: '2' } })
		// b 可以沒有值，a 不行：不知道第二組輸入合不合法。
		expect(run({ a: '1', b: UNKNOWN_VALUE }))
			.toMatchObject({ success: true, outcome: 'unknown' })
	})

	it('does not trust a computed unknown to fit its type, even when nothing reads it', () => {
		// a 加一可能超出 9：第二組輸入可能不合法，holds 沒有讀到它也不知道。照抄的不會。
		const holds = op('gte', { noun: 'b', run: 'followUp' }, integer(0))
		const run = (followUp: Written): unknown => compileUncertainExpressionProperty(handleOf(property({ a: followUp, b: integer(2) }, holds)), 'step')({ a: UNKNOWN_VALUE, b: '3' })
		expect(run(op('add', noun('a'), integer(1))))
			.toEqual({ success: true, outcome: 'unknown', followUp: { a: UNKNOWN_VALUE, b: '2' } })
		expect(run(noun('a')))
			.toEqual({ success: true, outcome: 'holds', followUp: { a: UNKNOWN_VALUE, b: '2' } })
	})

	it('keeps the rows that a change does not touch', () => {
		const handle = handleOf(property({ rows: { op: 'map', set: { m: noun('a') } } }, YES_PREDICATE))
		const result = compileUncertainExpressionProperty(handle, 'step')({ a: '2', rows: [{ n: UNKNOWN_VALUE, m: '1' }, { n: '5' }] }) as Written
		expect(result.followUp.rows[0].n)
			.toBe(UNKNOWN_VALUE)
		expect(result.followUp.rows)
			.toEqual([{ n: UNKNOWN_VALUE, m: '2' }, { n: '5', m: '2' }])
	})
})

describe('three values', () => {
	const U = UNKNOWN_VALUE
	const FAILS = op('gt', HALF, integer(0))
	const [P, Q] = [isTrue(noun('p')), isTrue(noun('q'))]
	function ask(predicate: Written, inputs: Written): unknown {
		const handle = handleOf({ nouns: NOUNS, predicates: { ask: { predicate } } })
		const result = compileUncertainExpressionEvaluation(handle)(inputs) as Written
		if (!result.success)
			throw new Error(JSON.stringify(result.diagnostics))
		const item = result.predicates.ask
		return item.status === 'value' ? item.value : item.status === 'failed' ? item.diagnostic.code : item.status
	}
	const each = (name: string, holds: Written): Written => ({ op: name, list: 'rows', holds })
	const small = op('lt', { field: 'n' }, integer(5))

	it.each<[string, Written, Written, unknown]>([
		['all: decided before the unknown', op('all', P, Q), { p: false, q: U }, false],
		['all: unknown first, although the rest is false', op('all', P, Q), { p: U, q: false }, 'unknown'],
		['all: needs the unknown', op('all', P, Q), { p: true, q: U }, 'unknown'],
		['any: decided before the unknown', op('any', P, Q), { p: true, q: U }, true],
		['any: unknown first, although the rest is true', op('any', P, Q), { p: U, q: true }, 'unknown'],
		['any: needs the unknown', op('any', P, Q), { p: false, q: U }, 'unknown'],
		['not', op('not', P), { p: U }, 'unknown'],
		['the same unknown on both sides', op('eq', noun('a'), noun('a')), { a: U }, 'unknown'],
		['a value every item of the type satisfies', op('gte', noun('a'), integer(0)), { a: U }, 'unknown'],
		['isPresent of an unknown', op('isPresent', noun('b')), { b: U }, 'unknown'],
		['isPresent of a known value', op('isPresent', noun('b')), { b: null }, false],
		['if: only the branch that is taken', op('eq', { op: 'if', condition: P, then: integer(1), else: noun('a') }, integer(1)), { p: true, a: U }, true],
		['if: the other branch', op('eq', { op: 'if', condition: P, then: integer(1), else: noun('a') }, integer(1)), { p: false, a: U }, 'unknown'],
		['if: unknown condition, equal branches', op('eq', { op: 'if', condition: P, then: integer(1), else: integer(1) }, integer(1)), { p: U }, 'unknown'],
		['coalesce: the first is known', op('eq', op('coalesce', noun('b'), noun('a')), integer(1)), { b: '1', a: U }, true],
		['coalesce: the first is unknown', op('eq', op('coalesce', noun('b'), integer(1)), integer(1)), { b: U }, 'unknown'],
		['in: found before the unknown', op('in', integer(1), [integer(1), noun('a')]), { a: U }, true],
		['in: unknown before the match', op('in', integer(1), [noun('a'), integer(1)]), { a: U }, 'unknown'],
		['an unknown before a failure', op('all', P, FAILS), { p: U, a: '0' }, 'unknown'],
		['a failure before an unknown', op('all', FAILS, P), { p: U, a: '0' }, 'DIVISION_BY_ZERO'],
		['a failure that is never reached', op('any', P, FAILS), { p: true, a: '0' }, true],
		['exists: another item is already enough', each('exists', small), { rows: [{ n: '1' }, { n: U }] }, 'unknown'],
		['forall: another item already fails', each('forall', small), { rows: [{ n: '9' }, { n: U }] }, 'unknown'],
		['a quantifier that never reads the unknown', each('forall', small), { rows: [{ n: '1', m: U }] }, true],
		['a quantifier over an unknown list', each('exists', small), { rows: U }, 'unknown'],
		['a quantifier over no items', each('exists', small), { rows: [] }, false],
		['count with an unknown condition', op('gte', { op: 'count', list: 'rows', where: small }, integer(1)), { rows: [{ n: '1' }, { n: U }] }, 'unknown'],
		['count of the items, whatever they are', op('eq', { op: 'count', list: 'rows' }, integer(1)), { rows: [{ n: U }] }, true],
		['sum: unknown only where it is not kept', op('eq', { op: 'sum', list: 'rows', of: op('coalesce', { field: 'm' }, integer(0)), where: small }, integer(2)), { rows: [{ n: '1', m: '2' }, { n: '9', m: U }] }, true],
	])('%s', (_, predicate, inputs, want) => {
		expect(ask(predicate, inputs))
			.toBe(want)
	})

	it('does not know where a ref leads when an identity over there is unknown', () => {
		const handle = handleOf({
			nouns: {
				teams: { type: { type: 'list', identity: 'id', maxItems: 3, fields: { id: { type: 'text' }, size: { type: 'integer', min: '0', max: '9' } } } },
				people: { type: { type: 'list', maxItems: 3, fields: { team: { type: 'ref', list: 'teams' } } } },
			},
			predicates: { ask: { predicate: { ...each('exists', op('gt', { field: 'team', follow: ['size'] }, integer(1))), list: 'people' } } },
		})
		const run = compileUncertainExpressionEvaluation(handle)
		expect(run({ teams: [{ id: 'A', size: '5' }, { id: U, size: '5' }], people: [{ team: 'B' }] }))
			.toEqual({ success: true, formulas: {}, predicates: { ask: { status: 'unknown' } } })
		expect(run({ teams: [{ id: 'A', size: '5' }, { id: U, size: '5' }], people: [{ team: 'A' }] }))
			.toEqual({ success: true, formulas: {}, predicates: { ask: { status: 'value', value: true } } })
		expect(run({ teams: [{ id: 'A', size: '5' }], people: [{ team: U }] }))
			.toEqual({ success: true, formulas: {}, predicates: { ask: { status: 'unknown' } } })
	})

	it('leaves the items that do not read the unknown alone', () => {
		const handle = handleOf({
			nouns: NOUNS,
			formulas: { next: { type: RESULT, expression: op('add', noun('a'), integer(1)) }, half: { type: RESULT, expression: { ...HALF, args: [integer(4), noun('b')] } }, other: { type: RESULT, expression: integer(7) } },
		})
		expect(compileUncertainExpressionEvaluation(handle)({ a: U, b: '0' }))
			.toMatchObject({ success: true, formulas: { next: { status: 'unknown' }, half: { status: 'failed', diagnostic: { code: 'DIVISION_BY_ZERO' } }, other: int('7') } })
	})

	it('compares the unknown value by identity, and the exact evaluation does not know it', () => {
		const handle = handleOf({ nouns: NOUNS, predicates: { ask: { predicate: op('gt', noun('a'), integer(1)) } } })
		for (const run of [compileExpressionEvaluation(handle), (inputs: unknown) => evaluateExpression(handle, inputs)]) {
			expect(run({ a: U }))
				.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INVALID', path: ['a'] }] })
		}
		expect(compileUncertainExpressionEvaluation(handle)({ a: { unknown: true } }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_INVALID', path: ['a'] }] })
	})

	it('still checks the inputs it does know', () => {
		const handle = handleOf({ nouns: NOUNS, predicates: { ask: { predicate: op('gt', noun('a'), op('coalesce', noun('b'), integer(1))) } } })
		const run = compileUncertainExpressionEvaluation(handle)
		expect(run({ a: '99', b: U }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_OUT_OF_RANGE', path: ['a'] }] })
		expect(run({ b: U }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_MISSING', path: ['a'] }] })
	})

	it('says so when unknown values and a limit meet', () => {
		const handle = handleOf({ nouns: NOUNS, predicates: { ask: { predicate: each('exists', small) } } }, { limits: { maxWork: 4 } })
		expect(compileUncertainExpressionEvaluation(handle)({ rows: [{ n: U }, { n: '1' }, { n: '1' }, { n: '1' }] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'EVALUATION_LIMIT', severity: 'incomplete' }] })
	})

	it('does not know a record or a list with one unknown computed value', () => {
		const handle = handleOf({
			nouns: { home: { type: { type: 'record', fields: { city: { type: 'integer', min: '0', max: '9' }, zip: { type: 'integer', min: '0', max: '9' } } } } },
			formulas: { copy: { type: { type: 'record', fields: { city: { type: 'integer', min: '0', max: '9' }, zip: { type: 'integer', min: '0', max: '9' } } }, expression: noun('home') } },
			predicates: { ask: { predicate: op('gt', { noun: 'home', follow: ['zip'] }, integer(1)) } },
		})
		const run = compileUncertainExpressionEvaluation(handle)
		expect(run({ home: { city: U, zip: '3' } }))
			.toEqual({ success: true, formulas: { copy: { status: 'unknown' } }, predicates: { ask: { status: 'value', value: true } } })
		expect(run({ home: U }))
			.toMatchObject({ success: true, predicates: { ask: { status: 'unknown' } } })
	})
})

describe('scaled arithmetic', () => {
	const MOST = Number.MAX_SAFE_INTEGER
	it('keeps one way to write a value: numbers while they are safe, bigints beyond', () => {
		expect([unitsOf(BigInt(MOST)), unitsOf(BigInt(MOST) + 1n), unitsOf(-BigInt(MOST) - 1n)])
			.toEqual([MOST, 9007199254740992n, -9007199254740992n])
		expect([addUnits(MOST, 1), addUnits(9007199254740992n, -1), subtractUnits(-MOST, 2), subtractUnits(9007199254740992n, 1)])
			.toEqual([9007199254740992n, MOST, -9007199254740993n, MOST])
		expect([multiplyUnits(MOST, 3), multiplyUnits(3, -4), scaleUnits(MOST, factorOf(1)), scaleUnits(-12, factorOf(2)), scaleUnits(1, factorOf(17))])
			.toEqual([27021597764222973n, -12, 90071992547409910n, -1200, 100000000000000000n])
		// -0 會讓 `===` 以外的比法和寫出來的字不同。
		expect([multiplyUnits(0, -5), divideUnits(-1, 5, 'down'), divideUnits(0, -5, 'half-up')].map(value => Object.is(value, 0)))
			.toEqual([true, true, true])
	})

	// 每一欄手算：商是 -2.5、-1.5、1.5、2.5、2.25、-2.75。
	it.each([
		['down', [-2, -1, 1, 2, 2, -2]],
		['up', [-3, -2, 2, 3, 3, -3]],
		['floor', [-3, -2, 1, 2, 2, -3]],
		['ceiling', [-2, -1, 2, 3, 3, -2]],
		['half-up', [-3, -2, 2, 3, 2, -3]],
		['half-even', [-2, -2, 2, 2, 2, -3]],
	] as const)('rounds %s the same for numbers and bigints', (mode, want) => {
		const quotients = [[-5, 2], [3, -2], [3, 2], [5, 2], [9, 4], [11, -4]] as const
		expect(quotients.map(([a, b]) => divideUnits(a, b, mode)))
			.toEqual(want)
		const many = 10n ** 20n
		expect(quotients.map(([a, b]) => divideUnits(BigInt(a) * many, BigInt(b) * many, mode)))
			.toEqual(want)
	})

	it('writes decimals', () => {
		expect([fixedText(1250, 2), fixedText(-5, 2), fixedText(100, 0), plainText(1250, 2), plainText(1200, 2), plainText(100, 0), plainText(0, 2)])
			.toEqual(['12.50', '-0.05', '100', '12.5', '12', '100', '0'])
	})
})
