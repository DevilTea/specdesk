import type { ExpressionDefinition, ExpressionNode, ExpressionPredicate, ValidatedExpressionDefinition } from './index'
import Ajv from 'ajv/dist/2020'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, analyzeExpressionRanges, assessExpressionMutants, checkExpression, checkExpressionShape, defineExpression, evaluateExpression, evaluateExpressionProperty, EXPRESSION_UNICODE_VERSION, expressionValueSchema, findExpressionBoundaryInputs, generateExpressionMutants, proveExpression, sampleExpression } from './index'
import { spend } from './pattern'
import { AUDIT_FAILED } from './proof-audit'
import { sampleInputs } from './sampling'
import { compareText, foldText } from './text'

const noun = (name: string): ExpressionNode => ({ noun: name })
const text = (value: string): ExpressionNode => ({ literal: { type: 'text', value } })
const matches = (arg: ExpressionNode, pattern: string): ExpressionPredicate => ({ op: 'matches', args: [arg], pattern })
const fold = (arg: ExpressionNode, letters: 'ascii' | 'unicode' = 'ascii'): ExpressionNode => ({ op: 'foldCase', arg, letters })
const compared = (op: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const not = (predicate: ExpressionPredicate): ExpressionPredicate => ({ op: 'not', args: [predicate] })
const all = (...args: ExpressionPredicate[]): ExpressionPredicate => ({ op: 'all', args })
const any = (...args: ExpressionPredicate[]): ExpressionPredicate => ({ op: 'any', args })
const implies = (a: ExpressionPredicate, b: ExpressionPredicate): ExpressionPredicate => any(not(a), b)

const KEY = '[a-z][A-Za-z0-9]*'

function define(definition: unknown): ValidatedExpressionDefinition {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
function codes(definition: unknown): readonly (readonly [string, string])[] {
	return defineExpression(definition).diagnostics.map(item => [item.code, item.path.join('/')] as const)
}
const TEXTS: ExpressionDefinition['nouns'] = { x: { type: { type: 'text' } }, y: { type: { type: 'text' } }, z: { type: { type: 'text' } } }
function truth(predicate: ExpressionPredicate, inputs: Record<string, unknown>): unknown {
	const result = evaluateExpression(define({ nouns: TEXTS, predicates: { p: { predicate } } }), { x: '', y: '', z: '', ...inputs })
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	const item = result.predicates.p!
	return item.status === 'value' ? item.value : item.diagnostic.code
}
/** 呼叫端常用的預算（比預設大）。 */
const limits = { maxCases: 4_096, maxWork: 8_000_000 }
const proof = (predicate: ExpressionPredicate, nouns: ExpressionDefinition['nouns'] = TEXTS) => proveExpression(define({ nouns, predicates: { p: { predicate } } }), 'p', { limits })

describe('text patterns, case folding and order: definition (D497)', () => {
	it('accepts a pattern on a text type and in matches, and refuses what it does not support at its place', () => {
		expect(checkExpressionShape({ type: 'text', pattern: KEY, maxLength: 40 }, 'type').valid)
			.toBe(true)
		expect(codes({ nouns: { x: { type: { type: 'text', pattern: 'a$' } } } }))
			.toEqual([['PATTERN_INVALID', 'nouns/x/type/pattern']])
		expect(codes({ nouns: { x: { type: { type: 'text', pattern: 3 } } } }))
			.toEqual([['SHAPE_INVALID', 'nouns/x/type/pattern']])
		expect(codes({ nouns: TEXTS, predicates: { p: { predicate: matches(noun('x'), '(?=a)') } } }))
			.toEqual([['PATTERN_INVALID', 'predicates/p/predicate/pattern']])
		expect(codes({ nouns: TEXTS, predicates: { p: { predicate: { op: 'matches', args: [noun('x')] } } } }))
			.toEqual([['SHAPE_INVALID', 'predicates/p/predicate']])
		expect(codes({ nouns: TEXTS, predicates: { p: { predicate: compared('eq', { op: 'foldCase', arg: noun('x') } as never, noun('y')) } } }))
			.toEqual([['SHAPE_INVALID', 'predicates/p/predicate/args/0']])
		expect(codes({ nouns: TEXTS, predicates: { p: { predicate: compared('eq', { op: 'foldCase', arg: noun('x'), letters: 'turkish' } as never, noun('y')) } } }))
			.toEqual([['SHAPE_INVALID', 'predicates/p/predicate/args/0']])
	})

	it('reports a text type that no text fits as contradicting itself, like min greater than max', () => {
		expect(codes({ nouns: { x: { type: { type: 'text', pattern: 'a{3}', maxLength: 2 } } } }))
			.toEqual([['RANGE_INVALID', 'nouns/x/type']])
		expect(codes({ nouns: { x: { type: { type: 'text', pattern: 'a{3}', maxLength: 3 } } } }))
			.toEqual([])
		expect(codes({ nouns: { x: { type: { type: 'text', pattern: '[^\\s\\S]' } } } }))
			.toEqual([['RANGE_INVALID', 'nouns/x/type']])
	})

	it('takes text only, and still has no in for text', () => {
		const nouns = { ...TEXTS, n: { type: { type: 'integer' } } }
		const at = (predicate: unknown): unknown => codes({ nouns, predicates: { p: { predicate } } })
		expect(at(matches(noun('n'), 'a')))
			.toEqual([['TYPE_MISMATCH', 'predicates/p/predicate/args/0']])
		expect(at(compared('eq', fold(noun('n')), noun('x'))))
			.toEqual([['TYPE_MISMATCH', 'predicates/p/predicate/args/0/arg']])
		expect(at(compared('lt', noun('x'), noun('n'))))
			.toEqual([['TYPE_MISMATCH', 'predicates/p/predicate']])
		expect(at(compared('lt', noun('x'), noun('y'))))
			.toEqual([])
		expect(at({ op: 'in', args: [noun('x'), [text('a')]] }))
			.toEqual([['TYPE_MISMATCH', 'predicates/p/predicate/args/0']])
		expect(at(compared('lt', { literal: { type: 'boolean', value: true } }, { literal: { type: 'boolean', value: false } })))
			.toEqual([['TYPE_MISMATCH', 'predicates/p/predicate']])
	})
})

describe('text patterns, case folding and order: evaluation (D497)', () => {
	it('matches the whole text', () => {
		expect(truth(matches(noun('x'), KEY), { x: 'orderId' }))
			.toBe(true)
		expect(truth(matches(noun('x'), KEY), { x: 'order-id' }))
			.toBe(false)
	})

	it('folds case with ASCII letters only, or with the full Unicode case folding', () => {
		const same = (x: string, y: string, letters: 'ascii' | 'unicode'): unknown => truth(compared('eq', fold(noun('x'), letters), fold(noun('y'), letters)), { x, y })
		expect(same('Order', 'ORDER', 'ascii'))
			.toBe(true)
		expect(same('É', 'é', 'ascii'))
			.toBe(false)
		expect(same('É', 'é', 'unicode'))
			.toBe(true)
		expect(same('ΟΔΟΣ', 'οδοσ', 'unicode'))
			.toBe(true)
		expect(same('οδος', 'ΟΔΟΣ', 'unicode'))
			.toBe(true)
		expect(same('STRASSE', 'straße', 'unicode'))
			.toBe(true)
		// 土耳其文的 İ 照通用的規則，不看語系。
		expect(foldText('İ', 'unicode'))
			.toBe('i̇')
		expect(foldText('𐐀', 'unicode'))
			.toBe('𐐨')
		expect(EXPRESSION_UNICODE_VERSION)
			.toBe('17.0.0')
	})

	it('folds every letter to a fixed point, whatever its case', () => {
		for (let code = 0; code <= 0x1FFFF; code++) {
			if (code >= 0xD800 && code <= 0xDFFF)
				continue
			const char = String.fromCodePoint(code)
			const folded = foldText(char, 'unicode')
			if (foldText(folded, 'unicode') !== folded || /[A-Z]/.test(folded) || foldText(foldText(char, 'ascii'), 'unicode') !== folded)
				throw new Error(`U+${code.toString(16)} folds to ${folded}`)
		}
	})

	it('orders text by code points, not by UTF-16 units', () => {
		expect(truth(compared('lt', noun('x'), noun('y')), { x: 'Z', y: 'a' }))
			.toBe(true)
		expect(truth(compared('lte', noun('x'), noun('y')), { x: 'ab', y: 'ab' }))
			.toBe(true)
		expect(truth(compared('gt', noun('x'), noun('y')), { x: 'ab', y: 'a' }))
			.toBe(true)
		// U+FF21 在 U+1F600 前面；UTF-16 的單位排反。
		expect(truth(compared('lt', noun('x'), noun('y')), { x: 'Ａ', y: '😀' }))
			.toBe(true)
		expect('Ａ' < '😀')
			.toBe(false)
		expect(compareText('', 'a'))
			.toBeLessThan(0)
	})

	it('checks the pattern of an input, of a formula and of a second input', () => {
		const handle = define({
			nouns: { key: { type: { type: 'text', pattern: KEY } }, rows: { type: { type: 'list', maxItems: 2, fields: { key: { type: 'text', pattern: KEY } } } }, x: { type: { type: 'text' } } },
			formulas: { copy: { type: { type: 'text', pattern: KEY, maxLength: 4 }, expression: noun('x') } },
			predicates: { short: { predicate: matches(noun('key'), '.{1,3}') }, every: { predicate: { op: 'forall', list: 'rows', holds: matches({ field: 'key' }, '.{1,3}') } } },
			properties: {
				next: { followUp: { key: noun('x') }, holds: { op: 'eq', args: [{ noun: 'key', run: 'followUp' }, { noun: 'x' }] } },
				mapped: { followUp: { rows: { op: 'map', set: { key: noun('x') } } }, holds: { predicate: 'every', run: 'followUp' } },
			},
		})
		const bad = evaluateExpression(handle, { key: 'Key', rows: [{ key: 'a' }, { key: '9' }] }, { formulas: [], predicates: ['every', 'short'] })
		expect(bad.success ? [] : bad.diagnostics.map(item => [item.code, item.path.join('/')]))
			.toEqual([['INPUT_OUT_OF_RANGE', 'key'], ['INPUT_OUT_OF_RANGE', 'rows/1/key']])
		const copy = (x: string): unknown => {
			const result = evaluateExpression(handle, { x }, { formulas: ['copy'], predicates: [] })
			const item = result.success ? result.formulas.copy! : undefined
			return item?.status === 'failed' ? [item.diagnostic.code, item.diagnostic.message] : item?.value
		}
		expect(copy('abc'))
			.toEqual({ type: 'text', value: 'abc' })
		expect(copy('Abc'))
			.toEqual(['RESULT_OUT_OF_RANGE', `copy does not match ${KEY}`])
		expect(copy('abcde'))
			.toEqual(['RESULT_OUT_OF_RANGE', 'copy is longer than 4 characters'])
		expect(evaluateExpressionProperty(handle, 'next', { key: 'a', x: 'B' }))
			.toMatchObject({ outcome: 'discarded' })
		expect(evaluateExpressionProperty(handle, 'next', { key: 'a', x: 'b' }))
			.toMatchObject({ outcome: 'holds' })
		expect(evaluateExpressionProperty(handle, 'mapped', { rows: [{ key: 'a' }], x: 'B' }))
			.toMatchObject({ outcome: 'discarded' })
	})

	it('stops when matching costs more than the limits, for inputs and for predicates', () => {
		const definition = { nouns: { x: { type: { type: 'text', pattern: '(?:a?){50}.*' } }, y: { type: { type: 'text' } } }, predicates: { p: { predicate: matches(noun('x'), 'a*') }, q: { predicate: matches(noun('y'), '(?:a?){50}.*') } } }
		const handle = defineExpression(definition, { limits: { maxWork: 100 } })
		if (!handle.valid)
			throw new Error('invalid')
		const input = evaluateExpression(handle.data, { x: 'a'.repeat(1_000) }, { predicates: ['p'] })
		expect(input.success ? undefined : input.diagnostics.map(item => [item.code, item.severity]))
			.toEqual([['EVALUATION_LIMIT', 'incomplete']])
		expect(evaluateExpression(handle.data, { y: 'a'.repeat(1_000) }, { predicates: ['q'] }))
			.toMatchObject({ predicates: { q: { status: 'failed', diagnostic: { code: 'EVALUATION_LIMIT' } } } })
	})

	it('exports a JSON Schema that accepts the same values', () => {
		const ajv = new Ajv({ strict: false })
		for (const type of [{ type: 'text', pattern: 'a|b' }, { type: 'text', pattern: '.*\\S.*' }, { type: 'text', pattern: '[^x]*', maxLength: 3 }, { type: 'text', pattern: '(?<name>[(?<a>]+)' }]) {
			const schema = expressionValueSchema(type)
			if (!schema.valid)
				throw new Error('invalid')
			const validate = ajv.compile(schema.schema)
			const handle = define({ nouns: { x: { type } } })
			for (const value of ['', 'a', 'b', 'ab', 'xa', ' ', ' a ', 'a\nb', '\n', '😀😀😀', '😀😀😀😀', '(?<a>', '(?:']) {
				expect(validate(value), `${type.pattern} on ${JSON.stringify(value)}`)
					.toBe(evaluateExpression(handle, { x: value }).success)
			}
		}
		expect(expressionValueSchema({ type: 'text', pattern: 'a|b' }))
			.toMatchObject({ schema: { type: 'string', pattern: '^(?:a|b)$' } })
	})
})

describe('text patterns, case folding and order: proof (D497)', () => {
	const x = noun('x')
	const y = noun('y')
	const z = noun('z')

	it.each<[string, ExpressionPredicate]>([
		['the same text and pattern give the same result', implies(all(compared('eq', x, y), matches(x, KEY)), matches(y, KEY))],
		['a literal is matched exactly', implies(compared('eq', x, text('abc')), matches(x, KEY))],
		['equal texts fold to the same text', implies(compared('eq', x, y), compared('eq', fold(x), fold(y)))],
		['folding twice changes nothing', compared('eq', fold(fold(x, 'unicode'), 'unicode'), fold(x, 'unicode'))],
		['folding ASCII first does not change the Unicode folding', compared('eq', fold(fold(x, 'ascii'), 'unicode'), fold(x, 'unicode'))],
		['the Unicode folding has no ASCII capitals left', compared('eq', fold(fold(x, 'unicode'), 'ascii'), fold(x, 'unicode'))],
		['a literal folds to its value', implies(compared('eq', x, text('AbC')), compared('eq', fold(x), text('abc')))],
		['order is transitive', implies(all(compared('lt', x, y), compared('lt', y, z)), compared('lt', x, z))],
		['order is total', any(compared('lt', x, y), compared('eq', x, y), compared('gt', x, y))],
		['neither before nor after is equal', implies(all(compared('lte', x, y), compared('gte', x, y)), compared('eq', x, y))],
		['literals are in code point order', implies(all(compared('lt', x, text('B')), compared('gt', y, text('a'))), compared('lt', x, y))],
		// `Ａ`（U+FF21）的碼位比 `😀`（U+1F600）小，但 UTF-16 的第一個單元比較大。
		['literals outside the BMP come after the ones inside', implies(compared('gt', x, text('😀')), compared('gt', x, text('Ａ')))],
	])('proves: %s', (_, predicate) => {
		expect(proof(predicate))
			.toMatchObject({ status: 'proved' })
	})

	it.each<[string, ExpressionPredicate]>([
		['two patterns are not related', implies(matches(x, '[a-z]+'), matches(x, '[a-m]+'))],
		['folding is not the identity', compared('eq', fold(x), x)],
		['texts that fold the same can differ', implies(compared('eq', fold(x), fold(y)), compared('eq', x, y))],
		['case can change a match', implies(matches(fold(x), '[a-z]+'), matches(x, '[a-z]+'))],
		['folding changes the order', implies(compared('lt', x, y), compared('lte', fold(x), fold(y)))],
		['a text can be empty or before a literal', compared('gte', x, text('B'))],
		['a text fits between two literals', any(compared('lte', x, text('a')), compared('gte', x, text('b')))],
	])('finds a counterexample: %s', (_, predicate) => {
		expect(checkExpression(define({ nouns: TEXTS, predicates: { p: { predicate } } }), 'p'))
			.toMatchObject({ status: 'counterexample' })
	})

	it('uses the pattern of the type, and proves or refutes the range of a formula', () => {
		const nouns = { key: { type: { type: 'text', pattern: KEY, maxLength: 5 } }, x: { type: { type: 'text' } } } as const
		const handle = define({
			nouns,
			formulas: {
				kept: { type: { type: 'text', pattern: KEY, maxLength: 5 }, expression: { op: 'if', condition: compared('eq', noun('x'), text('q')), then: text('ab'), else: noun('key') } },
				longer: { type: { type: 'text', maxLength: 5 }, expression: noun('x') },
				other: { type: { type: 'text', pattern: '[a-z]+' }, expression: noun('key') },
				guarded: { type: { type: 'text', pattern: KEY }, expression: { op: 'if', condition: matches(noun('x'), KEY), then: noun('x'), else: text('none') } },
			},
			predicates: { typed: { predicate: matches(noun('key'), KEY) }, linked: { predicate: implies(compared('eq', noun('x'), noun('key')), matches(noun('x'), KEY)) } },
		})
		expect(proveExpression(handle, 'typed'))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(handle, 'linked'))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(proveExpression(handle, { kind: 'range', formula: 'kept' }, { limits }))
			.toMatchObject({ status: 'proved' })
		expect(proveExpression(handle, { kind: 'range', formula: 'guarded' }))
			.toMatchObject({ status: 'proved' })
		// 長度和樣式都會被問到：不能把沒有限制的文字證成放得進。
		for (const formula of ['longer', 'other']) {
			expect(checkExpression(handle, { kind: 'range', formula }), formula)
				.toMatchObject({ status: 'counterexample' })
		}
		expect(analyzeExpressionRanges(handle))
			.toMatchObject({ success: true, predicates: { typed: { mayBeTrue: true, mayBeFalse: false } } })
	})

	it('forgets the pattern of a text after folding its case', () => {
		const handle = define({
			nouns: { code: { type: { type: 'text', pattern: '[A-Z]+' } } },
			formulas: { folded: { type: { type: 'text', pattern: '[A-Z]+' }, expression: fold(noun('code')) } },
			predicates: { p: { predicate: matches(fold(noun('code')), '[A-Z]+') } },
		})
		expect(analyzeExpressionRanges(handle))
			.toMatchObject({ success: true, predicates: { p: { mayBeTrue: true, mayBeFalse: true } } })
		for (const claim of ['p', { kind: 'range', formula: 'folded' }] as const) {
			expect(checkExpression(handle, claim), JSON.stringify(claim))
				.toMatchObject({ status: 'counterexample' })
		}
	})

	it('knows that the Unicode folding can make a text longer', () => {
		const handle = (name: number, formula: number, letters: 'ascii' | 'unicode' = 'unicode') => define({
			nouns: { name: { type: { type: 'text', maxLength: name } } },
			formulas: { folded: { type: { type: 'text', maxLength: formula }, expression: fold(noun('name'), letters) } },
		})
		const claim = { kind: 'range', formula: 'folded' } as const
		// `ß` 換成 `ss`；一個字元最多變成三個（`ΐ`）。證明和抽樣各自都找得到。
		for (const [name, formula] of [[10, 10], [10, 25], [4, 11], [1, 1]] as const) {
			for (const result of [proveExpression(handle(name, formula), claim), sampleExpression(handle(name, formula), claim)]) {
				expect(result, `${name} into ${formula}`)
					.toMatchObject({ status: 'counterexample' })
			}
		}
		expect(checkExpression(handle(10, 30), claim))
			.toMatchObject({ status: 'sampled' })
		expect(proveExpression(handle(10, 10, 'ascii'), claim))
			.toMatchObject({ status: 'proved' })
	})

	it('proves claims over a list and gives legal counterexamples', () => {
		const nouns = { rows: { type: { type: 'list', identity: 'key', maxItems: 3, fields: { key: { type: 'text', pattern: KEY } } } }, x: { type: { type: 'text' } } } as const
		const taken: ExpressionPredicate = { op: 'exists', list: 'rows', holds: compared('eq', { field: 'key' }, noun('x')) }
		const takenAnyCase: ExpressionPredicate = { op: 'exists', list: 'rows', holds: compared('eq', fold({ field: 'key' }), fold(noun('x'))) }
		expect(proof(implies(taken, matches(noun('x'), KEY)), nouns))
			.toMatchObject({ status: 'proved' })
		expect(checkExpression(define({ nouns, predicates: { p: { predicate: implies(takenAnyCase, taken) } } }), 'p'))
			.toMatchObject({ status: 'counterexample' })
		// 只有一筆才分得出來：識別值要很多個不同的，樣本才放得滿。
		const handle = define({ nouns, predicates: { p: { predicate: taken } } })
		expect(sampleInputs(handle, 'p', { samples: 60 })
			.some(inputs => (inputs.rows as unknown[]).length === 3))
			.toBe(true)
	})

	it('leaves a claim over many texts to sampling instead of writing out a proof far over the budget', () => {
		const nouns = { rows: { type: { type: 'list', maxItems: 200, fields: { key: { type: 'text' } } } } } as const
		const handle = define({ nouns, predicates: { p: { predicate: { op: 'forall', list: 'rows', holds: matches({ field: 'key' }, '.*') } }, q: { predicate: { op: 'forall', list: 'rows', holds: matches({ field: 'key' }, KEY) } } } })
		// 變數的上限再大也不寫：大小和筆數的平方成正比。
		expect(proveExpression(handle, 'p', { limits: { ...limits, maxVariables: 8_000 } }))
			.toMatchObject({ status: 'incomplete', reason: 'budget', diagnostics: [{ message: 'The proof relates the patterns, letter case or order of at most 100 texts; the nouns it reads have 200' }] })
		expect(checkExpression(handle, 'p'))
			.toMatchObject({ status: 'sampled', proof: { reason: 'budget' } })
		expect(sampleExpression(handle, 'q'))
			.toMatchObject({ status: 'counterexample' })
		// 整個範圍寫不出來，限定大小先找到筆數最少的反例。
		expect(checkExpression(handle, 'q'))
			.toMatchObject({ status: 'counterexample', found: 'proof', inputs: { rows: [{ key: expect.any(String) }] } })
	})

	it('never proves what an example refutes', () => {
		const values = ['', 'a', 'A', 'b', 'B', 'ab', 'Ab', 'aB', '0', 'é', 'É', 'ß', 'ss', 'SS', 'a b']
		const term = fc.letrec<{ node: ExpressionNode }>(tie => ({
			node: fc.oneof({ maxDepth: 2 }, fc.constantFrom(x, y), fc.constantFrom('a', 'A', 'ab', 'SS', '')
				.map(text), fc.tuple(tie('node'), fc.constantFrom('ascii' as const, 'unicode' as const))
				.map(([arg, letters]) => fold(arg, letters))),
		})).node
		const atom = fc.oneof(
			fc.tuple(term, fc.constantFrom('[a-z]*', '[A-Z]+', 'a|b', '.{2}'))
				.map(([arg, pattern]) => matches(arg, pattern)),
			fc.tuple(fc.constantFrom('eq' as const, 'neq' as const, 'lt' as const, 'lte' as const, 'gt' as const, 'gte' as const), term, term)
				.map(([op, a, b]) => compared(op, a, b)),
		)
		const claim = fc.array(fc.array(fc.tuple(atom, fc.boolean())
			.map(([item, negated]) => negated ? not(item) : item), { minLength: 1, maxLength: 2 })
			.map(items => all(...items)), { minLength: 1, maxLength: 3 })
			.map(items => any(...items))
		const seen = { proved: 0, counterexample: 0, incomplete: 0 }
		fc.assert(fc.property(claim, (predicate) => {
			const handle = define({ nouns: { x: { type: { type: 'text', maxLength: 3 } }, y: TEXTS.y! }, predicates: { p: { predicate } } })
			const result = proveExpression(handle, 'p')
			seen[result.status]++
			if (result.status !== 'proved')
				return
			for (const left of values) {
				for (const right of values) {
					expect(evaluateExpression(handle, { x: left, y: right }), JSON.stringify({ predicate, left, right }))
						.toMatchObject({ predicates: { p: { status: 'value', value: true } } })
				}
			}
		}), { numRuns: 150, seed: 498 })
		// 三種結果都有，而且大多有答案，比對才有意義。
		expect(seen.proved)
			.toBeGreaterThan(5)
		expect(seen.counterexample)
			.toBeGreaterThan(50)
		expect(seen.incomplete)
			.toBeLessThan(30)
	}, 60_000)

	it('proves and refutes properties whose second input changes a text', () => {
		const handle = define({
			nouns: { key: { type: { type: 'text', pattern: KEY } }, taken: { type: { type: 'text' } } },
			predicates: { free: { predicate: not(compared('eq', fold(noun('key')), fold(noun('taken')))) } },
			properties: {
				folded: { followUp: { taken: fold(noun('taken')) }, holds: any(all({ predicate: 'free' }, { predicate: 'free', run: 'followUp' }), all(not({ predicate: 'free' }), not({ predicate: 'free', run: 'followUp' }))) },
				wrong: { followUp: { key: fold(noun('key')) }, holds: compared('eq', { noun: 'key', run: 'followUp' }, noun('key')) },
			},
		})
		expect(proveExpression(handle, { kind: 'property', property: 'folded' }, { limits }))
			.toMatchObject({ status: 'proved' })
		expect(checkExpression(handle, { kind: 'property', property: 'wrong' }))
			.toMatchObject({ status: 'counterexample' })
	})
})

describe('text patterns, case folding and order: samples and mutants (D497)', () => {
	const nouns = { code: { type: { type: 'text', maxLength: 30 } }, taken: { type: { type: 'text' } } } as const

	// 每比對一段文字要走 10 萬步以上的樣式；步數的上限固定，結果和機器多快無關。
	const HEAVY = `${'.{0,100}'.repeat(5)}${'.{100}'.repeat(5)}`

	it('says that a check did not finish when matching its patterns takes too many steps', () => {
		const handle = define({
			nouns: { x: { type: { type: 'text' } }, y: { type: { type: 'text', pattern: HEAVY } } },
			formulas: { f: { type: { type: 'text', pattern: HEAVY }, expression: { op: 'if', condition: matches(fold(noun('x')), HEAVY), then: fold(noun('x')), else: noun('y') } } },
		})
		const claim = { kind: 'defined', formula: 'f' } as const
		const sampled = sampleExpression(handle, claim)
		expect(sampled)
			.toMatchObject({ status: 'incomplete', reason: 'budget', diagnostics: [{ code: 'SAMPLE_LIMIT', severity: 'incomplete', path: ['formulas', 'f'] }] })
		// 檢查了幾個就寫幾個，沒有算進沒做完的那一個。
		const { counts, diagnostics } = sampled as Extract<typeof sampled, { status: 'incomplete' }>
		expect(counts!.samples)
			.toBeGreaterThan(0)
		expect(counts!.samples)
			.toBeLessThan(200)
		expect(diagnostics[0]!.message)
			.toBe(`Matching the patterns took more than 10000000 steps, so only ${counts!.samples} of 200 samples were checked`)
		expect(sampleExpression(handle, claim))
			.toEqual(sampled)
		// 證明也用完預算時才輪到抽樣，所以給證明很小的預算。
		expect(checkExpression(handle, claim, { limits: { maxWork: 100 } }))
			.toMatchObject({ status: 'incomplete', reason: 'budget', proof: { reason: 'budget' } })
		// 用完之前找到的反例照樣回報；縮小有自己的一份，也會用完。
		expect(sampleExpression(handle, { kind: 'range', formula: 'f' }, { samples: 1 }))
			.toMatchObject({ status: 'passed' })
		expect(sampleExpression(define({ nouns: { y: { type: { type: 'text', pattern: HEAVY } } }, predicates: { p: { predicate: matches(noun('y'), 'a') } } }), 'p'))
			.toMatchObject({ status: 'counterexample' })
	}, 60_000)

	it('does not decide a literal it has no steps left to match', () => {
		const literal = (length: number): ExpressionNode => text('a'.repeat(length))
		const handle = define({ nouns: { x: TEXTS.x! }, predicates: {
			// 600 個字元符合 HEAVY，但比完要一百萬步以上：區間分析不知道，不能當成不符合。
			fits: { predicate: matches(literal(600), HEAVY) },
			many: { predicate: any(not(matches(noun('x'), HEAVY)), ...[600, 700, 800, 900].map(length => compared('eq', noun('x'), literal(length)))) },
		} })
		expect(analyzeExpressionRanges(handle))
			.toMatchObject({ success: true, predicates: { fits: { mayBeTrue: true, mayBeFalse: true } } })
		expect(proveExpression(handle, { kind: 'never', predicate: 'fits' }).status)
			.not
			.toBe('proved')
		expect(evaluateExpression(handle, { x: '' }, { predicates: ['fits'] }))
			.toMatchObject({ predicates: { fits: { status: 'value', value: true } } })
		expect(proveExpression(handle, 'many'))
			.toMatchObject({ status: 'incomplete', reason: 'budget', diagnostics: [{ code: 'PROOF_LIMIT', message: 'Matching the texts of the definition against its patterns took more than 2000000 steps' }] })
	}, 60_000)

	it('leaves what it has no steps left for unknown: mutants, branches and boundaries', () => {
		const wide = Array.from({ length: 60 })
			.fill('.{0,8}')
			.join('') + '.{100}'.repeat(9)
		const handle = define({
			nouns: { x: { type: { type: 'text', pattern: wide } }, n: { type: { type: 'integer' } } },
			formulas: { size: { type: { type: 'integer' }, expression: { op: 'if', condition: all(matches(noun('x'), wide), compared('gt', noun('n'), { op: 'mul', args: [noun('n'), noun('n')] })), then: noun('n'), else: { literal: { type: 'integer', value: '0' } } } } },
		})
		/** 做一件事，看比對樣式總共走了幾步。 */
		const measured = <T>(run: () => T): { result: T, steps: number } => {
			const budget = { left: Number.MAX_SAFE_INTEGER }
			const result = spend(budget, run)!
			return { result, steps: Number.MAX_SAFE_INTEGER - budget.left }
		}
		const { result: assessed, steps } = measured(() => assessExpressionMutants(handle, [{ inputs: { x: 'a'.repeat(900), n: '1' }, formulas: { size: '0' } }], { limit: 60 }))
		expect(steps)
			.toBeLessThan(120_000_000)
		expect(assessed)
			.toMatchObject({ success: true, status: 'incomplete' })
		const unknown = assessed.success ? assessed.results.filter(result => result.verdict === 'unknown') : []
		expect(unknown.at(-1))
			.toMatchObject({ reason: 'budget', diagnostics: [{ code: 'SAMPLE_LIMIT', message: 'Matching the patterns ran out of steps before this mutant was assessed' }] })
		const branches = measured(() => analyzeExpressionBranches(handle))
		expect(branches.result)
			.toMatchObject({ success: true, branches: [{ branch: 'then', status: 'unknown' }, { branch: 'else', status: 'reached' }] })
		expect(branches.steps)
			.toBeLessThan(30_000_000)
		const path = ['formulas', 'size', 'expression', 'condition', 'args', 1]
		const boundaries = measured(() => findExpressionBoundaryInputs(handle, [{ path, step: 1 }, { path, step: 0 }]))
		expect(boundaries.result)
			.toMatchObject({ success: true, points: [{ status: 'unknown' }, { status: 'found' }] })
		expect(boundaries.steps)
			.toBeLessThan(40_000_000)
	}, 60_000)

	it('samples texts that match and that miss by one, and only legal values of a typed noun', () => {
		const handle = define({ nouns: { ...nouns, key: { type: { type: 'text', pattern: KEY, maxLength: 4 } } }, predicates: { p: { predicate: all(matches(noun('code'), '[A-Z]{2,20}'), compared('neq', noun('key'), noun('code'))) } } })
		const samples = sampleInputs(handle, 'p')
		const lengths = new Set(samples.map(inputs => (inputs.code as string).length))
		for (const length of [1, 2, 20, 21]) {
			expect(lengths.has(length), String(length))
				.toBe(true)
		}
		for (const { key } of samples) {
			expect(key)
				.toMatch(/^[a-z][A-Za-z0-9]{0,3}$/)
		}
		expect(sampleExpression(handle, { kind: 'never', predicate: 'p' }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('changes the repeats of a pattern, drops foldCase and toggles an order, and finds the example that is missing', () => {
		const handle = define({ nouns, predicates: {
			valid: { predicate: matches(noun('code'), '[A-Z]{2,20}') },
			free: { predicate: compared('neq', fold(noun('code')), fold(noun('taken'))) },
			before: { predicate: compared('lt', noun('code'), noun('taken')) },
		} })
		const generated = generateExpressionMutants(handle)
		expect(generated.success && generated.mutants.map(({ change, before, after, path }) => [path[1], change, before, after]))
			.toEqual([
				['valid', 'pattern', '[A-Z]{2,20}', '[A-Z]{1,20}'],
				['valid', 'pattern', '[A-Z]{2,20}', '[A-Z]{3,20}'],
				['valid', 'pattern', '[A-Z]{2,20}', '[A-Z]{2,19}'],
				['valid', 'pattern', '[A-Z]{2,20}', '[A-Z]{2,21}'],
				['free', 'caseSensitive', 'ascii', 'none'],
				['free', 'caseSensitive', 'ascii', 'none'],
				['before', 'toggle', 'lt', 'lte'],
			])
		const assessed = assessExpressionMutants(handle, [
			{ inputs: { code: 'AB', taken: 'x' }, predicates: { valid: true } },
			{ inputs: { code: 'A', taken: 'x' }, predicates: { valid: false } },
		])
		expect(assessed.success && assessed.results.map(result => result.verdict))
			.toEqual(['killed', 'killed', 'survived', 'survived', 'survived', 'survived', 'survived'])
		const witness = (index: number): Record<string, unknown> => {
			const result = assessed.success ? assessed.results[index]! : undefined
			return result?.verdict === 'survived' ? result.witness.inputs : {}
		}
		expect((witness(2).code as string).length)
			.toBe(20)
		expect((witness(3).code as string).length)
			.toBe(21)
	})

	it('goes through the new operators in the other analyses', () => {
		const handle = define({
			nouns: { ...nouns, n: { type: { type: 'integer', min: '0', max: '9' } } },
			formulas: { pick: { type: { type: 'integer' }, expression: { op: 'if', condition: matches(fold(noun('code')), '[a-z]{4}'), then: noun('n'), else: { literal: { type: 'integer', value: '0' } } } } },
		})
		expect(analyzeExpressionBranches(handle))
			.toMatchObject({ success: true, branches: [{ branch: 'then', status: 'reached' }, { branch: 'else', status: 'reached' }] })
		expect(analyzeExpressionMonotonicity(handle))
			.toMatchObject({ success: true })
	})
})

// 公式宣告的 `maxLength` 比它讀的文字短時，求值會失敗（D484 (3)）；證明不能把「和字面值都不同的文字」一律當成放得進。
describe('text longer than a formula declares (D467, D484)', () => {
	const ONE: ExpressionNode = { literal: { type: 'integer', value: '1' } }
	const base = { note: { type: { type: 'text' } }, five: { type: { type: 'text', maxLength: 5 } }, three: { type: { type: 'text', maxLength: 3 } }, n: { type: { type: 'integer', min: '0', max: '3' } } } as const
	const positive = compared('gte', noun('n'), ONE)

	it.each<[string, ExpressionNode]>([
		['a text without a limit', noun('note')],
		['a text with a wider limit', noun('five')],
		['one side of an if', { op: 'if', condition: positive, then: noun('five'), else: noun('three') }],
		['a formula without a limit', { formula: 'copy' }],
	])('refutes that the value always fits: %s', (_, expression) => {
		const handle = define({ nouns: base, formulas: { copy: { type: { type: 'text' }, expression: noun('five') }, f: { type: { type: 'text', maxLength: 3 }, expression } }, predicates: { reads: { predicate: compared('eq', { formula: 'f' }, noun('three')) } } })
		for (const claim of [{ kind: 'range', formula: 'f' }, { kind: 'defined', formula: 'f' }, { kind: 'defined', predicate: 'reads' }] as const) {
			expect(proveExpression(handle, claim), JSON.stringify(claim))
				.toMatchObject({ status: 'counterexample' })
		}
	})

	it('still proves it when the text fits, counting characters and not UTF-16 units', () => {
		const handle = define({
			nouns: base,
			formulas: {
				same: { type: { type: 'text', maxLength: 3 }, expression: noun('three') },
				guarded: { type: { type: 'text', maxLength: 3 }, expression: { op: 'if', condition: compared('eq', noun('note'), noun('three')), then: noun('note'), else: text('😀😀😀') } },
				short: { type: { type: 'text', maxLength: 3 }, expression: noun('note') },
				after: { type: { type: 'text', maxLength: 4 }, expression: { formula: 'short' } },
			},
			predicates: { fits: { predicate: compared('eq', { formula: 'short' }, noun('note')) } },
		})
		for (const claim of [{ kind: 'range', formula: 'same' }, { kind: 'defined', formula: 'guarded' }, { kind: 'range', formula: 'after' }, { kind: 'range', formula: 'short', assume: 'fits' }, { kind: 'always', predicate: 'fits' }] as const) {
			expect(proveExpression(handle, claim), JSON.stringify(claim))
				.toMatchObject({ status: 'proved' })
		}
		// 自己讀的公式放不下時求不出值，是 `defined` 要回答的。
		expect(proveExpression(handle, { kind: 'defined', formula: 'after' }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('keeps the proof when a complicated premise uses up the budget', () => {
		const rows = { rows: { type: { type: 'list', maxItems: 2, fields: { t: { type: 'text' }, u: { type: 'text', maxLength: 2 } } } } } as const
		const handle = define({
			nouns: { ...base, ...rows },
			formulas: {
				one: { type: { type: 'text', maxLength: 1 }, expression: noun('note') },
				two: { type: { type: 'text', maxLength: 3 }, expression: { op: 'if', condition: compared('eq', noun('three'), noun('three')), then: noun('three'), else: noun('note') } },
				wide: { type: { type: 'text', maxLength: 2 }, expression: { formula: 'one' } },
			},
			predicates: { premise: { predicate: not({ op: 'forall', list: 'rows', holds: any(compared('eq', { formula: 'one' }, { field: 't' }), compared('neq', { field: 'u' }, { formula: 'two' }), compared('eq', { field: 't' }, noun('five'))) }) } },
		})
		// 求得出值的 `one` 最多 1 個字元，區間分析就看得出來。
		expect(proveExpression(handle, { kind: 'range', formula: 'wide', assume: 'premise' }))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(proveExpression(handle, { kind: 'range', formula: 'two', assume: 'premise' }, { limits: { maxCases: 60 } }))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('still asks whether the formula itself fits when the budget is small, and keeps the counterexample of the wider search', () => {
		const handle = define({
			nouns: { note: base.note, two: { type: { type: 'text', maxLength: 2 } } },
			formulas: { f: { type: { type: 'text', maxLength: 3 }, expression: noun('note') }, g: { type: { type: 'text', maxLength: 1 }, expression: noun('two') } },
			predicates: { p: { predicate: compared('eq', { formula: 'f' }, noun('two')) } },
		})
		for (const maxCases of [1, 2, 3, 5]) {
			for (const claim of [{ kind: 'range', formula: 'g' }, { kind: 'range', formula: 'g', assume: 'p' }] as const) {
				expect(proveExpression(handle, claim, { limits: { maxCases } }).status, JSON.stringify({ maxCases, claim }))
					.not
					.toBe('proved')
			}
		}
		// 第一次的寫法用完預算，比較寬的找到的輸入由求值器確認過，就是反例。
		expect(proveExpression(handle, { kind: 'never', predicate: 'p' }, { limits: { maxCases: 2 } }))
			.toMatchObject({ status: 'counterexample', method: 'linear' })
		expect(proveExpression(handle, { kind: 'always', predicate: 'p' }, { limits: { maxCases: 5 } }))
			.toMatchObject({ status: 'counterexample', method: 'linear' })
	})

	it('samples texts at the limit when the claim cannot be proved', () => {
		const handle = define({
			nouns: { ...base, rows: { type: { type: 'list', fields: { t: { type: 'text' } } } } },
			formulas: { f: { type: { type: 'text', maxLength: 40 }, expression: { op: 'if', condition: { op: 'exists', list: 'rows', holds: compared('eq', { field: 't' }, text('x')) }, then: text('y'), else: noun('note') } } },
		})
		expect(sampleExpression(handle, { kind: 'range', formula: 'f' }))
			.toMatchObject({ status: 'counterexample', inputs: { note: 'a'.repeat(41) } })
		expect(checkExpression(handle, { kind: 'range', formula: 'f' }))
			.toMatchObject({ status: 'counterexample', found: 'proof', inputs: { note: 'a'.repeat(41), rows: [] } })
	})

	it('does not write a text as long as an extreme maxLength', () => {
		const handle = define({ nouns: base, formulas: { f: { type: { type: 'text', maxLength: 4_000_000_000 }, expression: noun('note') }, g: { type: { type: 'text', maxLength: 4_000_000_000, pattern: '.*' }, expression: noun('note') } } })
		for (const formula of ['f', 'g']) {
			expect(checkExpression(handle, { kind: 'range', formula }), formula)
				.toMatchObject({ status: 'sampled', proof: { reason: 'unconfirmed' } })
		}
	})

	it('does not call a mutant equivalent when it fails on a text that is too long', () => {
		const handle = define({ nouns: base, formulas: { f: { type: { type: 'text', maxLength: 3 }, expression: noun('note') } }, predicates: { p: { predicate: any(positive, compared('eq', { formula: 'f' }, noun('note'))) } } })
		const assessed = assessExpressionMutants(handle, [], { within: { predicates: ['p'] } })
		// `n ≥ 1` 改成 `n ≥ 2`：n 是 1 時多求了 f，note 太長就求不出值。
		expect(assessed.success && assessed.results.map(result => [result.mutant.change, result.verdict]))
			.toEqual([['decrease', 'equivalent'], ['increase', 'survived']])
	})

	it('agrees with evaluating every text around the limits', () => {
		const values = ['', 'a', 'ab', '😀', '😀😀', '😀b', 'abc', '😀😀😀', 'abcd', 'zzzzzz']
		const limit = fc.constantFrom(undefined, 1, 2, 3)
		const typed = (maxLength: number | undefined) => ({ type: 'text', ...(maxLength === undefined ? {} : { maxLength }) }) as const
		const node = (names: readonly string[]): fc.Arbitrary<ExpressionNode> => fc.oneof(
			fc.constantFrom<ExpressionNode>(noun('x'), noun('y'), text('ab'), text('😀😀'), ...names.map(formula => ({ formula }))),
			fc.tuple(fc.constantFrom(noun('x'), text('ab')), fc.constantFrom<ExpressionNode>(noun('x'), noun('y'), ...names.map(formula => ({ formula }))), fc.constantFrom(noun('x'), noun('y')))
				.map(([a, b, c]): ExpressionNode => ({ op: 'if', condition: compared('eq', a, noun('y')), then: b, else: c })),
		)
		const seen = { proved: 0, counterexample: 0, incomplete: 0 }
		fc.assert(fc.property(limit, limit, limit, limit, node([]), node(['f']), node(['f', 'g']), (x, y, f, g, first, second, held) => {
			const handle = define({
				nouns: { x: { type: typed(x) }, y: { type: typed(y) } },
				formulas: { f: { type: typed(f), expression: first }, g: { type: typed(g), expression: second } },
				predicates: { p: { predicate: compared('eq', held, noun('y')) } },
				properties: { w: { followUp: { x: first }, holds: compared('neq', { noun: 'x', run: 'followUp' }, noun('y')) } },
			})
			const legal = (max: number | undefined): readonly string[] => values.filter(value => max === undefined || [...value].length <= max)
			const all = legal(x)
				.flatMap(a => legal(y)
					.map(b => ({ x: a, y: b })))
			const refuted = (claim: string): boolean => all.some((inputs) => {
				if (claim === 'property') {
					const result = evaluateExpressionProperty(handle, 'w', inputs)
					return result.success && result.outcome === 'violated'
				}
				const result = evaluateExpression(handle, inputs)
				if (!result.success)
					throw new Error(JSON.stringify(result.diagnostics))
				const p = result.predicates.p!
				if (claim === 'always' || claim === 'never')
					return p.status === 'value' && p.value === (claim === 'never')
				const item = claim === 'assumed' || claim === 'range' ? result.formulas.g! : p
				if (claim === 'assumed' && !(p.status === 'value' && p.value))
					return false
				return item.status === 'failed' && (claim === 'defined' || item.diagnostic.path[1] === 'g')
			})
			const claims = { always: { kind: 'always', predicate: 'p' }, never: { kind: 'never', predicate: 'p' }, defined: { kind: 'defined', predicate: 'p' }, range: { kind: 'range', formula: 'g' }, assumed: { kind: 'range', formula: 'g', assume: 'p' }, property: { kind: 'property', property: 'w' } } as const
			// 預算很小的那幾次會改用比較寬的寫法再找（見 `solveGoal`），那條路也不能證錯。
			for (const maxCases of [limits.maxCases, 2, 5]) {
				for (const [name, claim] of Object.entries(claims)) {
					const result = proveExpression(handle, claim, { limits: { ...limits, maxCases } })
					expect(JSON.stringify(result), JSON.stringify({ maxCases, name, x, y, f, g, first, second, held }))
						.not.toContain(AUDIT_FAILED)
					if (maxCases === limits.maxCases)
						seen[result.status]++
					if (result.status === 'proved') {
						expect(refuted(name), JSON.stringify({ maxCases, name, x, y, f, g, first, second, held }))
							.toBe(false)
					}
				}
			}
		}), { numRuns: 150, seed: 484 })
		expect(seen.proved)
			.toBeGreaterThan(100)
		expect(seen.counterexample)
			.toBeGreaterThan(100)
	}, 60_000)
})
