import type { Inputs, Row, Value } from '../../tests/expression/oracles/records'
import type { ExpressionClaim, ExpressionDefinition, ExpressionNode } from './index'
import Ajv from 'ajv/dist/2020'
import { describe, expect, it } from 'vitest'
import { randomOf } from '../../tests/expression/oracles/optional-values'
import { attempt, evaluator, Failed, fromInputs, fromOutput, legal, propertyOutcome, randomDefinition, randomInputs, reversed, same, toInputs } from '../../tests/expression/oracles/records'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, analyzeExpressionRanges, assessExpressionMutants, checkExpression, defineExpression, evaluateExpression, evaluateExpressionProperty, expressionValueSchema, findExpressionBoundaryInputs, generateExpressionMutants, getExpressionComparisons, proveExpression, sampleExpression } from './index'
import { AUDIT_FAILED } from './proof-audit'

const integer = (value: number | string): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const response = { type: 'record', fields: { status: { type: 'integer', min: '100', max: '599' }, body: { type: 'record', fields: { code: { type: 'enum', values: ['a', 'b'] }, note: { type: 'text', optional: true } }, optional: true } } } as const
function define(definition: unknown) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
function problems(definition: unknown): string[] {
	const result = defineExpression(definition)
	return result.valid ? [] : result.diagnostics.map(item => `${item.code} ${item.path.join('/')}: ${item.message}`)
}
function formula(definition: object, type: object, expression: unknown, inputs: object): unknown {
	const result = evaluateExpression(define({ ...definition, formulas: { f: { type, expression } } }), inputs)
	if (!result.success)
		return result.diagnostics.map(item => `${item.code} ${item.path.join('/')}`)
	const found = result.formulas.f!
	return found.status === 'value' ? found.value : `${found.diagnostic.code} ${JSON.stringify(found.diagnostic.absent ?? found.diagnostic.message)}`
}

describe('the shape of records', () => {
	it.each([
		['no fields', { type: 'record', fields: {} }],
		['fields that are not an object', { type: 'record', fields: [] }],
		['an unknown key', { type: 'record', fields: { a: { type: 'boolean' } }, maxItems: 1 }],
		['optional: false', { type: 'record', fields: { a: { type: 'boolean' } }, optional: false }],
		['a list inside', { type: 'record', fields: { a: { type: 'list', fields: { b: { type: 'boolean' } } } } }],
		['a ref outside a list', { type: 'record', fields: { a: { type: 'ref', list: 'rows' } } }],
		['a nested ref outside a list', { type: 'record', fields: { a: { type: 'record', fields: { b: { type: 'ref', list: 'rows' } } } } }],
	])('rejects %s', (_, type) => {
		expect(problems({ nouns: { rows: { type: { type: 'list', identity: 'id', fields: { id: { type: 'text' } } } }, r: { type } } }))
			.toEqual([expect.stringMatching(/^SHAPE_INVALID nouns\/r\/type/)])
	})

	it('names fields in camelCase and limits the nesting', () => {
		expect(problems({ nouns: { r: { type: { type: 'record', fields: { 'a.b': { type: 'boolean' }, 'c#record': { type: 'boolean' } } } } } })
			.map(item => item.split(' ')[0]))
			.toEqual(['NAME_INVALID', 'NAME_INVALID'])
		const nested = (depth: number): object => depth === 0 ? { type: 'boolean' } : { type: 'record', fields: { a: nested(depth - 1) } }
		expect(problems({ nouns: { r: { type: nested(60) } } }))
			.toEqual([])
		expect(problems({ nouns: { r: { type: nested(70) } } }))
			.toEqual([expect.stringMatching(/^DEFINITION_LIMIT/)])
	})

	it('rejects expressions of the wrong shape', () => {
		const nouns = { r: { type: response } }
		for (const expression of [{ record: [] }, { record: { status: integer(1) }, extra: 1 }, { noun: 'r', follow: [] }, { noun: 'r', follow: ['a.b'] }, { noun: 'r', follow: 'status' }]) {
			expect(problems({ nouns, formulas: { f: { type: response, expression } } }), JSON.stringify(expression))
				.toEqual([expect.stringMatching(/^SHAPE_INVALID formulas\/f\/expression/)])
		}
	})

	it('keeps a list identity and the ordering keys scalar', () => {
		expect(problems({ nouns: { rows: { type: { type: 'list', identity: 'v', fields: { v: response } } } } }))
			.toEqual([expect.stringMatching(/^SHAPE_INVALID nouns\/rows\/type\/identity/)])
	})
})

describe('the types of records', () => {
	const nouns = { r: { type: response }, s: { type: { type: 'record', fields: { status: { type: 'text' }, body: { type: 'record', fields: { code: { type: 'integer' } } } } } }, n: { type: { type: 'integer' } }, rows: { type: { type: 'list', fields: { v: response } } } } as const
	it.each([
		['a missing required field', { record: { body: { absent: true } } }, 'TYPE_MISMATCH formulas/f: The record has no status, which the formula requires'],
		['a missing nested field', { record: { status: integer(200), body: { record: {} } } }, 'TYPE_MISMATCH formulas/f: The record has no code, which the field body requires'],
		['an unknown field', { record: { status: integer(200), size: integer(1) } }, 'UNKNOWN_FIELD formulas/f: Unknown field "size": the formula has status, body'],
		['a nested field of another type', { record: { status: integer(200), body: { record: { code: integer(1) } } } }, 'TYPE_MISMATCH formulas/f: The expression is integer but the field body.code declares enum'],
		['a scalar', integer(200), 'TYPE_MISMATCH formulas/f: The expression is integer but the formula declares a record'],
		['a field that does not exist', { noun: 'r', follow: ['body', 'size'] }, 'UNKNOWN_FIELD formulas/f/expression/follow/1: Unknown field "size" of r.body'],
		['a field of a scalar', { noun: 'r', follow: ['status', 'size'] }, 'TYPE_MISMATCH formulas/f/expression/follow/1: r.status is not a record; follow reads into a record'],
		['a field of a scalar noun', { noun: 'n', follow: ['size'] }, 'TYPE_MISMATCH formulas/f/expression/follow/0: n is not a record; follow reads into a record'],
	])('rejects %s', (_, expression, message) => {
		expect(problems({ nouns, formulas: { f: { type: response, expression } } }))
			.toEqual([message])
	})

	it.each([
		['ordering', { op: 'lt', args: [{ noun: 'r' }, { noun: 'r' }] }, 'TYPE_MISMATCH predicates/p/predicate: Cannot order a record and a record'],
		['in', { op: 'in', args: [{ noun: 'r' }, [{ noun: 'r' }]] }, 'TYPE_MISMATCH predicates/p/predicate/args/0: Records are compared with eq and neq'],
		['a record and a scalar', { op: 'eq', args: [{ noun: 'r' }, { noun: 'n' }] }, 'TYPE_MISMATCH predicates/p/predicate: Cannot compare a record with integer'],
		['different fields', { op: 'eq', args: [{ noun: 'r' }, { record: { status: integer(1), size: integer(1) } }] }, expect.stringMatching(/^TYPE_MISMATCH predicates\/p\/predicate: Cannot compare records/)],
	])('rejects %s in predicates', (_, predicate, message) => {
		expect(problems({ nouns, predicates: { p: { predicate } } }))
			.toEqual([message])
	})

	it('writes the full path of the fields that do not compare', () => {
		expect(problems({ nouns, predicates: { p: { predicate: { op: 'eq', args: [{ noun: 'r' }, { noun: 's' }] } } } }))
			.toEqual([
				'TYPE_MISMATCH predicates/p/predicate: Field status: Cannot compare integer with text',
				'TYPE_MISMATCH predicates/p/predicate: Field body: Cannot compare records with different fields: only one of them has note',
			])
		expect(problems({ nouns, predicates: { p: { predicate: { op: 'eq', args: [{ record: { body: { record: { code: { noun: 's', follow: ['body', 'code'] } } } } }, { record: { body: { record: { code: { noun: 's', follow: ['status'] } } } } }] } } } }))
			.toEqual(['TYPE_MISMATCH predicates/p/predicate: Field body.code: Cannot compare integer with text'])
	})

	it('reads records in the items of a list, and refs inside them', () => {
		const rows = { type: { type: 'list', identity: 'id', maxItems: 3, fields: { id: { type: 'text' }, link: { type: 'record', fields: { to: { type: 'ref', list: 'rows' }, size: { type: 'integer' } }, optional: true } } } }
		const holds = (follow: string[]) => problems({ nouns: { rows }, predicates: { p: { predicate: { op: 'forall', list: 'rows', holds: { op: 'isPresent', args: [{ field: 'link', follow }] } } } } })
		expect([holds(['size']), holds(['to', 'link', 'to', 'id'])])
			.toEqual([[], []])
		expect(holds(['size', 'x']))
			.toEqual([expect.stringMatching(/neither a ref nor a record/)])
		expect(holds(['to', 'x']))
			.toEqual([expect.stringMatching(/^UNKNOWN_FIELD/)])
	})
})

describe('the values of records', () => {
	const nouns = { r: { type: { ...response, optional: true } } } as const
	const body = { type: 'enum', values: ['a', 'b'], optional: true } as const

	it('reads inside a record, and fails when a record on the way has no value', () => {
		const read = (follow: string[], r: unknown) => formula({ nouns }, body, { noun: 'r', follow }, { r })
		expect(read(['body', 'code'], { status: '200', body: { code: 'b' } }))
			.toEqual({ type: 'enum', value: 'b' })
		expect(read(['body', 'code'], { status: '200' }))
			.toBe('VALUE_ABSENT {"noun":"r","follow":["body"]}')
		expect(read(['body', 'code'], null))
			.toBe('VALUE_ABSENT {"noun":"r"}')
	})

	it('writes a record without the fields that have no value', () => {
		const expression = { record: { status: integer(200), body: { record: { code: { literal: { type: 'enum', value: 'a' } } } } } }
		expect(formula({ nouns }, response, expression, { r: null }))
			.toEqual({ type: 'record', fields: { status: { type: 'integer', value: '200' }, body: { type: 'record', fields: { code: { type: 'enum', value: 'a' } } } } })
		expect(formula({ nouns }, response, { record: { status: integer(200) } }, { r: null }))
			.toEqual({ type: 'record', fields: { status: { type: 'integer', value: '200' } } })
		expect(formula({ nouns }, { ...response, optional: true }, { noun: 'r' }, { r: null }))
			.toEqual({ type: 'absent' })
		expect(formula({ nouns }, response, { noun: 'r' }, { r: null }))
			.toBe('VALUE_ABSENT {"noun":"r"}')
	})

	it('has no nested record while the record around it has no value', () => {
		const inner = { type: 'record', fields: { code: { type: 'integer' } } } as const
		const outer = define({
			nouns: { r: { type: { type: 'record', fields: { body: inner }, optional: true } }, s: { type: { type: 'record', fields: { body: { type: 'record', fields: { code: { type: 'integer', optional: true } }, optional: true } }, optional: true } } },
			formulas: { f: { type: { type: 'record', fields: { body: { ...inner, optional: true } }, optional: true }, expression: { op: 'coalesce', args: [{ noun: 's' }, { noun: 'r' }] } } },
			predicates: { given: { predicate: { op: 'isPresent', args: [{ formula: 'f' }] } } },
		})
		const result = evaluateExpression(outer, { r: null, s: null })
		expect(result.success && [result.formulas.f, result.predicates.given])
			.toEqual([{ status: 'value', value: { type: 'absent' } }, { status: 'value', value: false }])
	})

	it('evaluates records that are only written in an operand', () => {
		const handle = define({ nouns: { x: { type: { type: 'integer', optional: true } } }, predicates: { p: { predicate: { op: 'eq', args: [{ record: { a: { noun: 'x' } } }, { record: { a: integer(1) } }] } } } })
		const value = (x: string | null) => {
			const result = evaluateExpression(handle, { x })
			return result.success && result.predicates.p
		}
		expect([value('1'), value('2'), value(null)])
			.toEqual([true, false, false].map(item => ({ status: 'value', value: item })))
	})

	it('fails as a whole when one field fails, and names that field', () => {
		const definition = (expression: unknown) => define({ nouns: { x: { type: { type: 'integer' } } }, formulas: { f: { type: response, expression }, g: { type: { type: 'integer' }, expression: { formula: 'f', follow: ['status'] } } } })
		const result = evaluateExpression(definition({ record: { status: { noun: 'x' }, body: { record: { code: { op: 'if', condition: { op: 'gt', args: [{ op: 'div', args: [integer(1), { op: 'sub', args: [{ noun: 'x' }, integer(200)] }], scale: 0, rounding: 'down' }, integer(0)] }, then: { literal: { type: 'enum', value: 'a' } }, else: { literal: { type: 'enum', value: 'b' } } } } } } }), { x: '200' })
		expect(result.success && [result.formulas.f, result.formulas.g].map(item => item!.status === 'failed' && item!.diagnostic.code))
			.toEqual(['DIVISION_BY_ZERO', 'DIVISION_BY_ZERO'])
		const outside = evaluateExpression(definition({ record: { status: { noun: 'x' } } }), { x: '7' })
		expect(outside.success && outside.formulas.f)
			.toEqual({ status: 'failed', diagnostic: { code: 'RESULT_OUT_OF_RANGE', severity: 'error', path: ['formulas', 'f'], message: 'f.status is outside 100..599' } })
	})

	it('compares two records field by field', () => {
		const handle = define({ nouns: { a: { type: { ...response, optional: true } }, b: { type: { ...response, optional: true } } }, predicates: { same: { predicate: { op: 'eq', args: [{ noun: 'a' }, { noun: 'b' }] } }, differ: { predicate: { op: 'neq', args: [{ noun: 'a' }, { noun: 'b' }] } } } })
		const compared = (a: unknown, b: unknown) => {
			const result = evaluateExpression(handle, { a, b })
			return result.success && Object.values(result.predicates)
				.map(item => item.status === 'value' ? item.value : item.diagnostic.code)
		}
		expect(compared({ status: '200' }, { status: '200' }))
			.toEqual([true, false])
		expect(compared({ status: '200' }, { status: '200', body: { code: 'a' } }))
			.toEqual([false, true])
		expect(compared({ status: '200', body: { code: 'a' } }, { status: '200', body: { code: 'a', note: '' } }))
			.toEqual([false, true])
		expect(compared(null, null))
			.toEqual(['VALUE_ABSENT', 'VALUE_ABSENT'])
	})

	it.each([
		['a missing field', { body: { code: 'a' } }, ['INPUT_MISSING r/status']],
		['a missing nested field', { status: '200', body: {} }, ['INPUT_MISSING r/body/code']],
		['an unknown field', { status: '200', size: '1' }, ['INPUT_UNEXPECTED r/size']],
		['the name of the lowered field', { 'status': '200', 'body#record': 'given' }, ['INPUT_UNEXPECTED r/body#record']],
		['a scalar', '200', ['INPUT_INVALID r']],
		['a list', [], ['INPUT_INVALID r']],
		['null in place of a required field', { status: null }, ['INPUT_INVALID r/status']],
		['null in place of an optional field', { status: '200', body: null }, ['INPUT_INVALID r/body']],
		['a nested value outside its type', { status: '200', body: { code: 'z' } }, ['INPUT_INVALID r/body/code']],
		['two problems', { status: '1', body: { code: 'z' } }, ['INPUT_OUT_OF_RANGE r/status', 'INPUT_INVALID r/body/code']],
	])('rejects %s in an input at its own path', (_, r, expected) => {
		expect(formula({ nouns }, body, { noun: 'r', follow: ['body', 'code'] }, { r }))
			.toEqual(expected)
	})
})

describe('claims about records', () => {
	const nouns = { r: { type: { type: 'record', fields: { low: { type: 'integer', min: '0', max: '9' }, high: { type: 'integer', min: '0', max: '9' } }, optional: true } } } as const
	const span = { type: 'record', fields: { size: { type: 'integer', min: '0', max: '9' }, low: { type: 'integer', min: '0', max: '9' } } } as const
	const handle = (assume: boolean) => define({
		nouns,
		formulas: { span: { type: span, expression: { record: { size: { op: 'sub', args: [{ noun: 'r', follow: ['high'] }, { noun: 'r', follow: ['low'] }] }, low: { noun: 'r', follow: ['low'] } } } } },
		predicates: { ordered: { predicate: { op: 'all', args: [{ op: 'isPresent', args: [{ noun: 'r' }] }, { op: 'lte', args: [{ noun: 'r', follow: ['low'] }, { noun: 'r', follow: ['high'] }] }] } } },
		...(assume ? { properties: { p: { assume: { predicate: 'ordered' }, holds: { op: 'gte', args: [{ formula: 'span', follow: ['size'] }, integer(0)] } } } } : {}),
	})

	it('proves over every field and names inputs as they are written', () => {
		expect(proveExpression(handle(false), { kind: 'range', formula: 'span', assume: 'ordered' }))
			.toMatchObject({ status: 'proved' })
		const found = checkExpression(handle(false), { kind: 'range', formula: 'span' })
		expect(found.status === 'counterexample' && found.inputs)
			.toEqual({ r: { low: '1', high: '0' } })
		expect(proveExpression(handle(false), { kind: 'given', formula: 'span' }))
			.toMatchObject({ status: 'counterexample', inputs: { r: null } })
		expect(proveExpression(handle(false), { kind: 'given', formula: 'span', assume: 'ordered' }))
			.toMatchObject({ status: 'proved' })
		expect(proveExpression(handle(true), { kind: 'property', property: 'p' }))
			.toMatchObject({ status: 'proved' })
		expect(sampleExpression(handle(false), { kind: 'range', formula: 'span', assume: 'ordered' }))
			.toMatchObject({ status: 'passed' })
	})

	it('asks for every field, whatever its place', () => {
		const pair = (first: string, second: string) => define({ nouns: { x: { type: { type: 'integer', min: '0', max: '9' } } }, formulas: { f: { type: { type: 'record', fields: { a: { type: 'integer', max: first }, b: { type: 'integer', max: second } } }, expression: { record: { a: { noun: 'x' }, b: { noun: 'x' } } } } } })
		for (const [first, second] of [['5', '9'], ['9', '5']] as const) {
			for (const check of [proveExpression, sampleExpression, checkExpression]) {
				expect(check(pair(first, second), { kind: 'range', formula: 'f' }), `${check.name} ${first} ${second}`)
					.toMatchObject({ status: 'counterexample' })
			}
		}
		expect(checkExpression(pair('9', '9'), { kind: 'range', formula: 'f' }))
			.toMatchObject({ status: 'proved' })
	})

	it('counts what the fields of a record read as its own reads', () => {
		const handle = define({ nouns: { x: { type: { type: 'integer', optional: true } } }, formulas: { f: { type: { type: 'record', fields: { a: { type: 'integer' }, b: { type: 'integer' } } }, expression: { record: { a: integer(1), b: { op: 'add', args: [{ noun: 'x' }, integer(1)] } } } }, g: { type: { type: 'integer' }, expression: { formula: 'f', follow: ['b'] } } } })
		expect(checkExpression(handle, { kind: 'given', formula: 'f', own: true }))
			.toMatchObject({ status: 'counterexample', inputs: { x: null }, diagnostic: { path: ['formulas', 'f', 'expression', 'record', 'b', 'args', 0], absent: { noun: 'x' } } })
		// g 自己沒有讀到沒有的值，是 f 讀的。
		expect(checkExpression(handle, { kind: 'given', formula: 'g', own: true }))
			.toMatchObject({ status: 'proved' })
		expect(checkExpression(handle, { kind: 'given', formula: 'g' }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('completes the inputs of a counterexample inside a record without a value', () => {
		// 反例在前提裡，編碼沒有 high：補上它時要看 r 有沒有給。
		const handle = define({ nouns, properties: { p: { assume: { op: 'gte', args: [{ noun: 'r', follow: ['low'] }, integer(0)] }, holds: { op: 'gte', args: [{ noun: 'r', follow: ['high'] }, integer(0)] } } } })
		expect(proveExpression(handle, { kind: 'given', property: 'p' }))
			.toMatchObject({ status: 'counterexample', inputs: { r: null } })
	})

	it('does not cover a property that reads along a ref its followUp changes', () => {
		const link = { type: 'record', fields: { to: { type: 'ref', list: 'rows', optional: true } } } as const
		const handle = define({
			nouns: { rows: { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: { type: 'enum', values: ['p', 'q'] }, size: { type: 'integer', min: '0', max: '3' }, link } } } },
			formulas: { total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'rows', of: { field: 'link', follow: ['to', 'size'] }, where: { op: 'isPresent', args: [{ field: 'link', follow: ['to'] }] } } } },
			properties: { p: { followUp: { rows: { op: 'map', set: { link: { record: { to: { field: 'id' } } } } } }, holds: { op: 'gte', args: [{ formula: 'total', run: 'followUp' }, integer(0)] } } },
		})
		expect(checkExpression(handle, { kind: 'property', property: 'p' }))
			.toMatchObject({ status: 'sampled', proof: { diagnostics: [{ message: 'The property reads along a ref that its followUp changes, which the proof does not cover' }] } })
	})

	it('reports the ranges of every field', () => {
		const ranges = analyzeExpressionRanges(handle(false))
		expect(ranges.success && ranges.formulas.span)
			.toMatchObject({ type: 'record', fields: { size: { type: 'number', min: '0', max: '9' }, low: { type: 'number', min: '0', max: '9' } } })
	})

	it('leaves records out of the monotonicity', () => {
		const result = analyzeExpressionMonotonicity(define({ nouns: { ...nouns, x: { type: { type: 'integer' } } }, formulas: { span: { type: { type: 'record', fields: { size: { type: 'integer' } } }, expression: { record: { size: { noun: 'x' } } } }, twice: { type: { type: 'integer' }, expression: { op: 'add', args: [{ formula: 'span', follow: ['size'] }, { noun: 'x' }] } } } }))
		expect(result.success && result.monotonic)
			.toEqual([{ formula: 'twice', noun: 'x', direction: 'nondecreasing' }])
	})

	it('finds inputs on the switching points inside records', () => {
		const handle = define({ nouns, predicates: { small: { predicate: { op: 'all', args: [{ op: 'isPresent', args: [{ noun: 'r' }] }, { op: 'lt', args: [{ noun: 'r', follow: ['low'] }, integer(5)] }] } } } })
		const [site] = getExpressionComparisons(handle)!
		expect(site!.path)
			.toEqual(['predicates', 'small', 'predicate', 'args', 1])
		const found = findExpressionBoundaryInputs(handle, [{ path: site!.path, step: 0 }, { path: site!.path, step: -1 }])
		expect(found)
			.toMatchObject({ success: true, points: [{ inputs: { r: { low: '5' } } }, { inputs: { r: { low: '4' } } }] })
		expect(leaked(found))
			.toEqual([])
	})

	it('kills mutants with example rows that expect a record', () => {
		const handle = define({ nouns: { x: { type: { type: 'integer', min: '0', max: '9' } } }, formulas: { f: { type: { type: 'record', fields: { next: { type: 'integer' }, note: { type: 'text', optional: true } } }, expression: { record: { next: { op: 'add', args: [{ noun: 'x' }, integer(1)] } } } } } })
		const assess = (expected: unknown) => assessExpressionMutants(handle, [{ inputs: { x: '3' }, formulas: { f: expected } }] as never)
		const killed = assess({ next: '4' })
		expect(killed.success && killed.results.map(item => item.verdict))
			.toEqual(expect.arrayContaining(['killed']))
		expect(killed.success && killed.results.some(item => item.verdict === 'survived'))
			.toBe(false)
		// 預期值和原本的定義不一致的列（值不同、多寫一個沒有值的欄位，或寫了不存在的欄位），什麼 mutant 都不算它抓到的。
		for (const wrong of [{ next: '5' }, { next: '4', note: '' }, { next: '4', size: '1' }, {}]) {
			const result = assess(wrong)
			expect(result.success && result.results.some(item => item.verdict === 'killed'), JSON.stringify(wrong))
				.toBe(false)
		}
	})
})

describe('records found wrong by review', () => {
	const small = { type: 'integer', min: '0', max: '9' }
	const optional = { ...small, optional: true }
	const failure = (handle: ReturnType<typeof define>, inputs: object, name: string): unknown => {
		const result = evaluateExpression(handle, inputs)
		if (!result.success)
			throw new Error(JSON.stringify(result.diagnostics))
		const found = result.predicates[name]!
		return found.status === 'value' ? found.value : [found.diagnostic.code, found.diagnostic.absent]
	}

	it('does not read a required record along a ref that has no value', () => {
		const nouns = {
			apps: { type: { type: 'list', maxItems: 1, identity: 'id', fields: { id: { type: 'text' }, limits: { type: 'record', fields: { seats: small } } } } },
			views: { type: { type: 'list', maxItems: 1, fields: { n: small, app: { type: 'ref', list: 'apps', optional: true } } } },
		}
		const limits = { field: 'app', follow: ['limits'] }
		const pair = (n: unknown, l: unknown, turned: boolean): object => ({ record: turned ? { l, n } : { n, l } })
		const same = (turned: boolean): object => ({ op: 'eq', args: [pair({ field: 'n' }, limits, turned), pair(integer(2), { record: { seats: integer(1) } }, turned)] })
		const predicates = Object.fromEntries(Object.entries({ whole: { op: 'isPresent', args: [limits] }, inside: { op: 'isPresent', args: [{ record: { l: limits } }] }, same: same(false), turned: same(true) })
			.map(([name, holds]) => [name, { predicate: { op: 'exists', list: 'views', holds } }]))
		const handle = define({ nouns, predicates })
		for (const predicate of Object.keys(predicates)) {
			expect(failure(handle, { apps: [], views: [{ n: '0' }] }, predicate), predicate)
				.toEqual(['VALUE_ABSENT', { list: 'views', field: 'app' }])
			for (const claim of [{ kind: 'given', predicate }, { kind: 'defined', predicate }] as const) {
				expect(proveExpression(handle, claim).status, `${claim.kind} ${predicate}`)
					.toBe('counterexample')
			}
		}
		expect(failure(handle, { apps: [{ id: 'a', limits: { seats: '1' } }], views: [{ n: '2', app: 'a' }] }, 'same'))
			.toBe(true)
	})

	it('takes a coalesce whose first record leaves out a required field as a value that is never given', () => {
		const address = { type: 'record', fields: { zip: small, city: small } }
		const body = { op: 'coalesce', args: [{ record: { zip: { noun: 'x' } } }, { noun: 'home' }] }
		const handle = define({
			nouns: { home: { type: address }, x: { type: small } },
			formulas: { f: { type: address, expression: body } },
			properties: { p: { followUp: { home: body }, holds: { op: 'isPresent', args: [{ noun: 'home', run: 'followUp' }] } } },
		})
		expect(evaluateExpression(handle, { home: { zip: '1', city: '2' }, x: '3' }))
			.toMatchObject({ formulas: { f: { status: 'failed', diagnostic: { code: 'VALUE_ABSENT', message: expect.stringContaining('f.city has no value') } } } })
		for (const claim of [{ kind: 'given', formula: 'f' }, { kind: 'given', property: 'p' }] as const) {
			expect(checkExpression(handle, claim).status)
				.toBe('counterexample')
		}
	})

	it.each([
		['the record', { type: 'record', fields: { a: small }, optional: true }, { record: { a: { noun: 'n' } } }, ['a']],
		['a record inside', { type: 'record', fields: { c: { type: 'record', fields: { a: small }, optional: true } } }, { record: { c: { record: { a: { noun: 'n' } } } } }, ['c', 'a']],
	])('blames the formula that reads a missing value, not its reader, when %s is optional', (_, type, expression, follow) => {
		const outer = { formula: 'f', ...(follow.length > 1 ? { follow: follow.slice(0, -1) } : {}) }
		const least = { op: 'gte', args: [{ formula: 'f', follow }, integer(0)] }
		const handle = define({ nouns: { n: { type: optional } }, formulas: { f: { type, expression } }, predicates: { asked: { predicate: { op: 'all', args: [{ op: 'isPresent', args: [outer] }, least] } }, direct: { predicate: least } } })
		expect(checkExpression(handle, { kind: 'given', formula: 'f', own: true }).status)
			.toBe('counterexample')
		expect(checkExpression(handle, { kind: 'given', predicate: 'asked', own: true }).status)
			.toBe('proved')
	})

	it('still blames a reader that does not ask whether the optional record is there', () => {
		const handle = define({ nouns: { r: { type: { type: 'record', fields: { a: small }, optional: true } } }, formulas: { f: { type: { type: 'record', fields: { a: small }, optional: true }, expression: { noun: 'r' } } }, predicates: { p: { predicate: { op: 'gte', args: [{ formula: 'f', follow: ['a'] }, integer(0)] } } } })
		expect(checkExpression(handle, { kind: 'given', predicate: 'p', own: true }).status)
			.toBe('counterexample')
	})

	it('names the same missing field whatever the order they are written in', () => {
		const found = [['a', 'b'], ['b', 'a']].map((keys) => {
			const fields = (values: Readonly<Record<string, unknown>>): object => Object.fromEntries(keys.map(key => [key, values[key]]))
			const plus = (noun: string): object => ({ op: 'add', args: [{ noun }, integer(1)] })
			const handle = define({
				nouns: { n: { type: optional }, m: { type: optional } },
				formulas: { f: { type: { type: 'record', fields: fields({ a: small, b: small }), optional: true }, expression: { record: fields({ a: { noun: 'n' }, b: { noun: 'm' } }) } } },
				predicates: { p: { predicate: { op: 'isPresent', args: [{ record: fields({ a: plus('n'), b: plus('m') }) }] } } },
			})
			return evaluateExpression(handle, { n: null, m: null })
		})
		expect(found[1])
			.toEqual(found[0])
		expect(found[0])
			.toMatchObject({ formulas: { f: { diagnostic: { absent: { noun: 'n' }, message: expect.stringMatching(/^f\.a has no value/) } } } })
	})

	it('reports the range of a field even where another field fails', () => {
		const handle = define({ nouns: { x: { type: { type: 'integer', min: '0', max: '1' } } }, formulas: { f: { type: { type: 'record', fields: { a: small, b: { type: 'integer', min: '1', max: '9' } } }, expression: { record: { a: { op: 'div', args: [integer(1), { noun: 'x' }], scale: 0, rounding: 'down' }, b: { noun: 'x' } } } } } })
		for (const claim of [{ kind: 'range', formula: 'f' }, { kind: 'defined', formula: 'f' }] as const) {
			expect(checkExpression(handle, claim))
				.toMatchObject({ status: 'counterexample', inputs: { x: '0' } })
		}
	})
})

describe('the limits of records', () => {
	it('proves over formulas that build a record out of one another, without multiplying the conditions at every step', () => {
		// 修正前每多一層條件就乘上欄位數，十幾層就用完記憶體；可以不給的一層層問有沒有給，預算會先用完。
		const chain = (fields: number, steps: number, value: (read: (index: number) => ExpressionNode) => ExpressionNode, optional = false): ReturnType<typeof define> => {
			const keys = Array.from({ length: fields }, (_, index) => `f${index}`)
			const type = { type: 'record', fields: Object.fromEntries(keys.map(key => [key, { type: 'integer', min: '0', max: '9' }])), ...(optional ? { optional } : {}) }
			const formulas = Object.fromEntries(Array.from({ length: steps }, (_, step) => {
				const source = step === 0 ? { noun: 'q' } : { formula: `g${step - 1}` }
				const record = { record: Object.fromEntries(keys.map((key, index) => [key, value(offset => ({ ...source, follow: [keys[(index + offset) % fields]!] }))])) }
				return [`g${step}`, { type, expression: optional ? { op: 'if', condition: { op: 'isPresent', args: [source] }, then: record, else: { absent: true } } : record }]
			}))
			const last = `g${steps - 1}`
			return define({ nouns: { q: { type } }, formulas, predicates: { p: { predicate: { op: 'any', args: [...(optional ? [{ op: 'not', args: [{ op: 'isPresent', args: [{ formula: last }] }] }] : []), { op: 'gte', args: [{ formula: last, follow: ['f0'] }, integer(3)] }] } } }, properties: { s: { holds: { predicate: 'p' } } } })
		}
		expect(proveExpression(chain(3, 14, read => read(0)), { kind: 'always', predicate: 'p' }).status)
			.toBe('counterexample')
		// 區間分析看不出放得進範圍的。
		const moved = chain(4, 12, read => ({ op: 'sub', args: [{ op: 'add', args: [read(0), read(1)] }, read(2)] }))
		expect(proveExpression(moved, { kind: 'defined', formula: 'g11' }).status)
			.toBe('counterexample')
		// 性質和 `own` 在改寫出來的定義上問，照樣要有上限。
		const given = chain(3, 8, read => read(0), true)
		for (const claim of [{ kind: 'always', predicate: 'p' }, { kind: 'property', property: 's' }] as const) {
			expect(proveExpression(given, claim).status, claim.kind)
				.toBe('counterexample')
		}
		expect(proveExpression(given, { kind: 'given', predicate: 'p', own: true }).status)
			.toBe('proved')
	})

	it('does not write out the fields that are not read, however often a wide record is named', () => {
		const wide = (type: string): number => {
			const fields = Object.fromEntries(Array.from({ length: 1_000 }, (_, index) => [`f${index}`, { type: 'boolean' }]))
			const started = performance.now()
			define({ nouns: { r: { type: type === 'record' ? { type, fields, optional: true } : { type, optional: true } } }, predicates: { p: { predicate: { op: 'all', args: Array.from({ length: 4_000 }, () => ({ op: 'isPresent', args: [{ noun: 'r' }] })) } } } })
			return performance.now() - started
		}
		wide('boolean')
		// 修正前是 5 秒以上，純量約 0.03 秒。
		expect(wide('record'))
			.toBeLessThan(1_500)
	})

	it('stops a definition that grows too much when it is written out field by field', () => {
		const wide = { type: 'record', fields: Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`a${index}`, { type: 'integer' }])) }
		const chain = (depth: number): ExpressionNode => depth === 0 ? { noun: 'r' } : { op: 'if', condition: { op: 'eq', args: [{ noun: 'r' }, { noun: 's' }] }, then: chain(depth - 1), else: { noun: 's' } }
		const definition = (depth: number) => ({ nouns: { r: { type: wide }, s: { type: wide } }, formulas: { f: { type: wide, expression: chain(depth) } } })
		expect(problems(definition(1)))
			.toEqual([])
		const started = performance.now()
		expect(problems(definition(40)))
			.toEqual(['DEFINITION_LIMIT : The definition exceeds its node or depth limit once its records are written out field by field'])
		expect(performance.now() - started)
			.toBeLessThan(2_000)
	})
})

describe('the JSON Schema of records', () => {
	const ajv = new Ajv({ strict: false })
	it('accepts the same values as the evaluator', () => {
		const cases = [
			[response, [{ status: '200' }, { status: '99' }, { status: '200', body: {} }, { status: '200', body: { code: 'a', note: '' } }, { status: '200', body: null }, { status: '200', extra: 1 }, null, [], '1']],
			[{ ...response, optional: true }, [null, { status: '200' }, {}]],
			[{ type: 'list', fields: { v: response, w: { ...response, optional: true } } }, [[], [{ v: { status: '200' } }], [{ w: { status: '200' } }], [{ v: { status: '200' }, w: null }]]],
		] as const
		for (const [declared, values] of cases) {
			const schema = expressionValueSchema(declared)
			if (!schema.valid)
				throw new Error(JSON.stringify(schema.diagnostics))
			const validate = ajv.compile(schema.schema)
			const handle = define({ nouns: { x: { type: declared } } })
			for (const value of values) {
				expect(validate(value), JSON.stringify([declared, value]))
					.toBe(evaluateExpression(handle, { x: value }).success)
			}
		}
	})

	it('asks for the identity of refs inside records', () => {
		const type = { type: 'list', fields: { v: { type: 'record', fields: { up: { type: 'ref', list: 'rows', optional: true } } } } }
		expect(expressionValueSchema(type))
			.toMatchObject({ valid: false, diagnostics: [{ code: 'UNKNOWN_NOUN', path: ['fields', 'v', 'fields', 'up', 'list'] }] })
		expect(expressionValueSchema(type, { refs: { rows: { type: 'text' } } }))
			.toMatchObject({ valid: true, schema: { items: { properties: { v: { required: [], properties: { up: { 'x-bedrock-ref': 'rows' } } } } } } })
	})
})

describe('records against an independent evaluator', () => {
	// 平常跑三個種子；`RECORDS_SEED` 是第一個種子，`RECORDS_CASES` 是每個種子幾份定義。
	const first = Number(process.env.RECORDS_SEED ?? 1)
	const cases = Number(process.env.RECORDS_CASES ?? 60)
	it.each([[first, 4_096], [first + 1, 2], [first + 2, 64]])('evaluates, proves, samples and bounds random definitions the same way (seed %i, %i cases)', (seed, maxCases) => {
		const seen = new Map<string, number>()
		const count = (key: string): void => void seen.set(key, (seen.get(key) ?? 0) + 1)
		const limits = { maxCases, maxWork: 1_000_000 }
		for (let index = 0; index < cases; index++) {
			const random = randomOf(seed * 1_000_000 + index)
			const definition = randomDefinition(random)
			const defined = defineExpression(definition)
			if (!defined.valid) {
				// 產生器不看 enum 有沒有交集（D375）；其他的都要通過。
				expect(defined.diagnostics.map(item => item.message)
					.filter(message => !/^No value of (?:enum|set)|^Values not in the declared enum/.test(message)), JSON.stringify(definition))
					.toEqual([])
				count('rejected')
				continue
			}
			count('defined')
			const handle = defined.data
			const context = JSON.stringify({ seed, index, definition })
			const inputs: Inputs[] = Array.from({ length: 30 }, () => randomInputs(definition, random))
			const ranges = analyzeExpressionRanges(handle)
			const flipped = defineExpression(reversed(definition))
			if (!ranges.success || !flipped.valid)
				throw new Error(context)
			const names = [...Object.keys(definition.formulas!), ...Object.keys(definition.predicates!)]
			const valueOf = (item: Inputs, name: string): Value | string => {
				const result = evaluateExpression(handle, toInputs(definition, item))
				if (!result.success)
					throw new Error(`${JSON.stringify(result.diagnostics)} ${context}`)
				const found = result.formulas[name] ?? result.predicates[name]!
				return found.status === 'failed' ? found.diagnostic.code : typeof found.value === 'boolean' ? found.value : fromOutput(found.value)
			}
			for (const item of inputs) {
				const own = evaluator(definition, item)
				const given = toInputs(definition, item)
				const result = evaluateExpression(handle, given)
				if (!result.success)
					throw new Error(`${JSON.stringify(result.diagnostics)} ${context}`)
				for (const name of names) {
					const expected = attempt(() => name in result.formulas ? own.formula(name) : own.predicate(name))
					const found = result.formulas[name] ?? result.predicates[name]!
					const where = `${name} ${JSON.stringify([item, found, expected instanceof Failed ? [...expected.codes] : expected])} ${context}`
					if (expected instanceof Failed) {
						count(`failed ${[...expected.codes].sort()
							.join(' ')}`)
						expect(found.status === 'failed' && expected.codes.has(found.diagnostic.code as never), where)
							.toBe(true)
						// 位置和來源都是作者寫的名稱。
						expect(leaked(found), where)
							.toEqual([])
						continue
					}
					expect(found.status, where)
						.toBe('value')
					const value = (found as { value: unknown }).value
					expect(same(typeof value === 'boolean' ? value : fromOutput(value as never), expected), where)
						.toBe(true)
					if (name in ranges.predicates) {
						expect(expected ? ranges.predicates[name]!.mayBeTrue : ranges.predicates[name]!.mayBeFalse, where)
							.toBe(true)
					}
					else {
						expect(bounded(ranges.formulas[name]!, expected), where)
							.toBe(true)
					}
				}
				// 欄位倒過來寫，值和求不出值的原因都一樣。
				const other = evaluateExpression(flipped.data, reversed(given))
				expect(other.success && names.map(name => shown(other.formulas[name] ?? other.predicates[name]!)), `${JSON.stringify(item)} ${context}`)
					.toEqual(names.map(name => shown(result.formulas[name] ?? result.predicates[name]!)))
				if (definition.properties) {
					const expected = propertyOutcome(definition, 'r', item)
					const found = evaluateExpressionProperty(handle, 'r', given)
					const outcome = found.success && found.outcome
					const where = `${JSON.stringify([item, found, expected instanceof Failed ? [...expected.codes] : expected])} ${context}`
					expect(outcome, where)
						.toBe(expected instanceof Failed ? (expected.codes.has('DISCARDED') ? 'discarded' : 'failed') : expected)
					if (found.success && found.followUp) {
						expect(legal(definition, fromInputs(definition, { ...given, ...found.followUp })), where)
							.toBe(true)
					}
				}
			}
			const predicates = Object.keys(definition.predicates!)
			const claims: Exclude<ExpressionClaim, string>[] = [
				...predicates.flatMap((predicate): Exclude<ExpressionClaim, string>[] => [{ kind: 'always', predicate }, { kind: 'never', predicate }, { kind: 'defined', predicate }, { kind: 'given', predicate }, { kind: 'given', predicate, own: true }]),
				...Object.keys(definition.formulas!)
					.flatMap((formula): Exclude<ExpressionClaim, string>[] => [{ kind: 'range', formula }, { kind: 'defined', formula }, { kind: 'given', formula, assume: random.pick(predicates) }, { kind: 'given', formula, own: true }]),
				...(definition.properties ? [{ kind: 'property', property: 'r' }, { kind: 'vacuous', property: 'r' }, { kind: 'given', property: 'r' }] as const : []),
			]
			for (const claim of claims) {
				const own = 'own' in claim
				/** 反例：值照求值的結果看（上面已經和對照的求值器比過）。 */
				const refuted = (item: Inputs): boolean => {
					if ('property' in claim) {
						const found = evaluateExpressionProperty(handle, 'r', toInputs(definition, item))
						if (!found.success)
							throw new Error(context)
						return claim.kind === 'property' ? found.outcome === 'violated' : claim.kind === 'vacuous' ? found.outcome === 'holds' || found.outcome === 'violated' : found.outcome === 'failed' && found.diagnostic.code === 'VALUE_ABSENT'
					}
					if (claim.assume !== undefined && valueOf(item, claim.assume) !== true)
						return false
					const value = valueOf(item, 'predicate' in claim ? claim.predicate : claim.formula)
					if (claim.kind === 'defined' || claim.kind === 'given' || claim.kind === 'range')
						return claim.kind === 'defined' ? ['VALUE_ABSENT', 'DIVISION_BY_ZERO', 'RESULT_OUT_OF_RANGE'].includes(value as string) : value === (claim.kind === 'given' ? 'VALUE_ABSENT' : 'RESULT_OUT_OF_RANGE')
					return value === (claim.kind === 'never')
				}
				const result = checkExpression(handle, claim, { limits, samples: 30 })
				count(`${claim.kind}${own ? ' own' : ''} ${result.status}`)
				const where = `${JSON.stringify([claim, result])} ${context}`
				expect(JSON.stringify(result), where)
					.not.toContain(AUDIT_FAILED)
				expect(leaked(result), where)
					.toEqual([])
				// 只問自己讀到的、和一筆裡某一個欄位的範圍，求值時可能先遇到別的失敗，所以只看反例的方向。
				if (result.status === 'proved' && !own && claim.kind !== 'range') {
					expect(inputs.find(refuted), where)
						.toBeUndefined()
				}
				if (result.status === 'counterexample') {
					const item = { ...randomInputs(definition, random), ...fromInputs(definition, result.inputs) }
					// 補上的清單可能讓 ref 指不到。
					if (!legal(definition, item))
						continue
					count(`${claim.kind} confirmed`)
					expect(claim.kind === 'range' ? typeof valueOf(item, claim.formula) === 'string' : refuted(item), where)
						.toBe(true)
				}
			}
			if (index % 2 === 0) {
				const generated = generateExpressionMutants(handle, { limit: 6 })
				const assessed = assessExpressionMutants(handle, [], { limits, samples: 30, limit: 6 })
				const branches = analyzeExpressionBranches(handle, { limits, samples: 5 })
				if (!generated.success || !assessed.success || !branches.success)
					throw new Error(context)
				expect(JSON.stringify([assessed, branches]), context)
					.not.toContain(AUDIT_FAILED)
				expect(leaked([assessed.results, branches.branches]), context)
					.toEqual([])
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
						const after = value(changed)
						if (!(before instanceof Failed)) {
							expect(!(after instanceof Failed) && same(after, before), `${JSON.stringify(item)} ${context}`)
								.toBe(true)
						}
					}
				}
				const walked = new Set(inputs.flatMap((item) => {
					const result = evaluateExpression(handle, toInputs(definition, item), { branches: true })
					return result.success
						? result.branches!.filter(({ path }) => (path[0] === 'formulas' ? result.formulas : result.predicates)[path[1]!]!.status === 'value')
								.map(({ path, branch }) => JSON.stringify([path, branch]))
						: []
				}))
				for (const { path, branch, status } of branches.branches) {
					count(`branch ${status}`)
					expect(status === 'unreachable' && walked.has(JSON.stringify([path, branch])), `${JSON.stringify([path, branch])} ${context}`)
						.toBe(false)
				}
			}
		}
		if (process.env.RECORDS_SHOW)
			console.warn(JSON.stringify([...seen].sort()))
		for (const key of ['always proved', 'always counterexample', 'given proved', 'given counterexample', 'given own proved', 'given own counterexample', 'defined proved', 'range counterexample', 'property counterexample', 'mutant equivalent', 'mutant survived', 'branch reached', 'branch unreachable']) {
			expect(seen.get(key) ?? 0, `${key} ${JSON.stringify([...seen])}`)
				.toBeGreaterThan(0)
		}
		expect(seen.get('defined')!)
			.toBeGreaterThan(cases / 2)
	}, 120_000)
})

/** 展開之後的名稱漏到外面的地方：`#` 都不行；`r.a` 只有訊息裡可以寫（完整的路徑）。 */
function leaked(result: unknown): string[] {
	const text = (value: unknown, key?: string): string[] => typeof value === 'string'
		? (value.includes('#') || (key !== 'message' && /^[a-z]+\.[a-z]/.test(value)) ? [value] : [])
		: typeof value === 'object' && value !== null
			? Object.entries(value)
					.flatMap(([name, item]) => [...text(name), ...text(item, name)])
			: []
	return text(result)
}

/** 一個結果不看欄位的順序；求不出值時只看原因。 */
function shown(item: { status: string, value?: unknown, diagnostic?: { code: string } }): unknown {
	return item.status === 'failed' ? item.diagnostic!.code : item.value
}

type Range = Extract<ReturnType<typeof analyzeExpressionRanges>, { success: true }>['formulas'][string]
/** 值在回報的值域裡。 */
function bounded(range: Range, value: Value): boolean {
	if (value === null)
		return range.mayBeAbsent === true
	switch (range.type) {
		case 'record':
			return Object.entries(range.fields)
				.every(([key, field]) => bounded(field, ((value as Row)[key] ?? null)))
		case 'number':
			return (range.min === undefined || Number(range.min) <= (value as number)) && (range.max === undefined || Number(range.max) >= (value as number))
		case 'boolean':
			return value ? range.mayBeTrue : range.mayBeFalse
		case 'enum':
		case 'text':
			return range.values === undefined || range.values.includes(value as string)
		case 'set':
			return (value as readonly string[]).every(item => range.values.includes(item))
		default:
			return true
	}
}
