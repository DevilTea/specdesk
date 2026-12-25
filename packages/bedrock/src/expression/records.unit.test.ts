import type { Inputs, Row, Value } from '../../tests/expression/oracles/records'
import type { ExpressionClaim, ExpressionDefinition, ExpressionExpectedValue, ExpressionInputs, ExpressionNode, ExpressionOutputValue } from './index'
import Ajv from 'ajv/dist/2020'
import { describe, expect, it } from 'vitest'
import { randomOf } from '../../tests/expression/oracles/optional-values'
import { attempt, evaluator, Failed, fromInputs, fromOutput, Items, legal, propertyOutcome, randomDefinition, randomInputs, reversed, same, toInputs } from '../../tests/expression/oracles/records'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, analyzeExpressionRanges, assessExpressionMutants, checkExpression, compareExpressionValue, defineExpression, evaluateExpression, evaluateExpressionProperty, expressionValueSchema, findExpressionBoundaryInputs, generateExpressionMutants, getExpressionComparisons, proveExpression, sampleExpression } from './index'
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

describe('where a record is not valid after followUp', () => {
	it.each([['before', true], ['after', false]] as const)('names the field, also when it is declared %s the one its onlyIf reads', (_, first) => {
		const price = { type: 'integer', min: '0', max: '9', onlyIf: { kind: ['PAID'] } }
		const kind = { type: 'enum', values: ['FREE', 'PAID'] }
		const handle = define({ nouns: { bill: { type: { type: 'record', fields: first ? { price, kind } : { kind, price } } } }, properties: { p: {
			followUp: { bill: { record: { kind: { literal: { type: 'enum', value: 'FREE' } }, price: { noun: 'bill', follow: ['price'] } } } },
			holds: { op: 'gte', args: [{ noun: 'bill', follow: ['price'] }, integer(0)] },
		} } })
		expect(checkExpression(handle, { kind: 'fits', property: 'p' }))
			.toMatchObject({ status: 'counterexample', diagnostic: { path: ['properties', 'p', 'followUp', 'bill', 'record', 'price'] } })
	})
})

describe('the shape of records', () => {
	it.each([
		['no fields', { type: 'record', fields: {} }],
		['fields that are not an object', { type: 'record', fields: [] }],
		['an unknown key', { type: 'record', fields: { a: { type: 'boolean' } }, maxItems: 1 }],
		['optional: false', { type: 'record', fields: { a: { type: 'boolean' } }, optional: false }],
		['a list inside without fields', { type: 'record', fields: { a: { type: 'list', fields: {} } } }],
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

describe('lists inside records (D508)', () => {
	const line = { type: 'list', identity: 'sku', maxItems: 3, fields: { sku: { type: 'text' }, quantity: { type: 'integer', min: '0' }, price: { type: 'decimal', scale: 2, optional: true } } } as const
	const order = { type: 'record', fields: { customer: { type: 'text' }, lines: line, returned: { ...line, optional: true } } } as const
	const lines = [{ sku: 'a', quantity: '2', price: '1.5' }, { sku: 'b', quantity: '3' }]
	const from = (follow: string[], noun = 'order') => ({ noun, follow })
	const nouns = { order: { type: order } } as const
	const integerType = { type: 'integer' } as const
	const total = { op: 'sum', list: from(['lines']), of: { field: 'quantity' } }

	it('reads the items of a list inside a record noun', () => {
		expect(formula({ nouns }, integerType, total, { order: { customer: 'x', lines } }))
			.toEqual({ type: 'integer', value: '5' })
		expect(formula({ nouns }, integerType, { op: 'count', list: from(['lines']), where: { op: 'isPresent', args: [{ field: 'price' }] } }, { order: { customer: 'x', lines } }))
			.toEqual({ type: 'integer', value: '1' })
		const deep = { deep: { type: { type: 'record', optional: true, fields: { inner: { type: 'record', optional: true, fields: { lines: line } } } } } }
		const read = (value: unknown) => formula({ nouns: deep }, integerType, { op: 'count', list: from(['inner', 'lines'], 'deep') }, { deep: value })
		expect([read({ inner: { lines } }), read({}), read(null)])
			.toEqual([{ type: 'integer', value: '2' }, 'VALUE_ABSENT {"noun":"deep","follow":["inner"]}', 'VALUE_ABSENT {"noun":"deep"}'])
	})

	it('fails to read a list that has no value, which differs from an empty one', () => {
		const read = (returned: object) => ['count', 'forall'].map(op => op === 'count'
			? formula({ nouns }, integerType, { op, list: from(['returned']) }, { order: { customer: 'x', lines, ...returned } })
			: formula({ nouns }, { type: 'boolean' }, { op: 'if', condition: { op, list: from(['returned']), holds: { op: 'gt', args: [{ field: 'quantity' }, integer(0)] } }, then: { literal: { type: 'boolean', value: true } }, else: { literal: { type: 'boolean', value: false } } }, { order: { customer: 'x', lines, ...returned } }))
		expect(read({ returned: [] }))
			.toEqual([{ type: 'integer', value: '0' }, { type: 'boolean', value: true }])
		expect(read({}))
			.toEqual(['VALUE_ABSENT {"noun":"order","follow":["returned"]}', 'VALUE_ABSENT {"noun":"order","follow":["returned"]}'])
	})

	it('names the field of an item without a value the way the list is written', () => {
		expect(formula({ nouns }, { type: 'decimal', scale: 2 }, { op: 'sum', list: from(['lines']), of: { field: 'price' } }, { order: { customer: 'x', lines } }))
			.toBe('VALUE_ABSENT {"list":{"noun":"order","follow":["lines"]},"field":"price"}')
	})

	it('passes a whole list on, with the content it has', () => {
		const definition = { nouns: { ...nouns, stock: { type: line } } }
		const make = (list: unknown, more: object = {}) => formula(definition, order, { record: { customer: from(['customer']), lines: list, ...more } }, { order: { customer: 'x', lines, returned: [] }, stock: [{ sku: 'z', quantity: '1.0', price: '2' }] })
		const items = [{ type: 'record', fields: { sku: { type: 'text', value: 'a' }, quantity: { type: 'integer', value: '2' }, price: { type: 'decimal', value: '1.50' } } }, { type: 'record', fields: { sku: { type: 'text', value: 'b' }, quantity: { type: 'integer', value: '3' } } }]
		expect(make(from(['lines'])))
			.toEqual({ type: 'record', fields: { customer: { type: 'text', value: 'x' }, lines: { type: 'list', items } } })
		expect(make({ noun: 'stock' }, { returned: from(['returned']) }))
			.toEqual({ type: 'record', fields: { customer: { type: 'text', value: 'x' }, lines: { type: 'list', items: [{ type: 'record', fields: { sku: { type: 'text', value: 'z' }, quantity: { type: 'integer', value: '1' }, price: { type: 'decimal', value: '2.00' } } }] }, returned: { type: 'list', items: [] } } })
		expect(make({ op: 'coalesce', args: [{ op: 'if', condition: { op: 'isPresent', args: [from(['returned'])] }, then: { absent: true }, else: { noun: 'stock' } }, from(['lines'])] }))
			.toMatchObject({ fields: { lines: { items } } })
	})

	it.each([
		['a list by itself', { nouns, formulas: { f: { type: integerType, expression: from(['lines']) } } }, 'TYPE_MISMATCH formulas/f/expression: order.lines is a list; read its items with sum, count, forall, exists, unionOver and intersectOver'],
		['a field of a list', { nouns, formulas: { f: { type: integerType, expression: from(['lines', 'quantity']) } } }, 'TYPE_MISMATCH formulas/f/expression/follow/1: order.lines is a list; read its items with sum, count, forall, exists, unionOver and intersectOver'],
		['the items of something else', { nouns, formulas: { f: { type: integerType, expression: { op: 'count', list: from(['customer']) } } } }, 'TYPE_MISMATCH formulas/f/expression/list: order.customer is not a list'],
		['the items of a field that does not exist', { nouns, formulas: { f: { type: integerType, expression: { op: 'count', list: from(['items']) } } } }, 'UNKNOWN_FIELD formulas/f/expression/list/follow/0: Unknown field "items" of order'],
		['an unknown noun', { nouns, formulas: { f: { type: integerType, expression: { op: 'count', list: from(['items'], 'cart') } } } }, 'UNKNOWN_NOUN formulas/f/expression/list: Unknown noun "cart"'],
		['the list inside an item outside the items', { nouns, formulas: { f: { type: integerType, expression: { op: 'count', list: { field: 'lines' } } } } }, expect.stringMatching(/^FIELD_OUTSIDE_LIST formulas\/f\/expression\/list: A list inside an item is only read inside/)],
		['the list of a formula', { nouns, formulas: { f: { type: integerType, expression: { op: 'count', list: { formula: 'g', follow: ['lines'] } } } } }, expect.stringMatching(/^SHAPE_INVALID formulas\/f\/expression\/list/)],
		['a list of a noun as a formula', { nouns, formulas: { f: { type: line, expression: from(['lines']) } } }, 'SHAPE_INVALID formulas/f/expression: The expression of a list formula is one collect without first, or a concat of them'],
		['an order between lists', { nouns, predicates: { p: { predicate: { op: 'gt', args: [from(['lines']), from(['lines'])] } } } }, expect.stringMatching(/^TYPE_MISMATCH predicates\/p\/predicate/)],
		['an equality of lists of different types', { nouns: { ...nouns, spare: { type: { ...line, maxItems: 9 } } }, predicates: { p: { predicate: { op: 'neq', args: [from(['lines']), { noun: 'spare' }] } } } }, 'TYPE_MISMATCH predicates/p/predicate: Cannot compare two lists of different types; two lists have the same type only when both take it from the same list'],
	])('rejects %s', (_, definition, message) => {
		expect(problems(definition)[0])
			.toEqual(message)
	})

	it('takes two lists as the same type only when every field is the same, optional or not', () => {
		const pass = (type: object) => problems({ nouns: { ...nouns, other: { type } }, formulas: { f: { type: order, expression: { record: { customer: from(['customer']), lines: { noun: 'other' } } } } } })
		expect(pass({ ...line, fields: Object.fromEntries(Object.entries(line.fields)
			.reverse()) }))
			.toEqual([])
		for (const other of [{ ...line, maxItems: 4 }, { type: 'list', maxItems: 3, fields: line.fields }, { ...line, fields: { ...line.fields, price: { type: 'decimal', scale: 2 } } }]) {
			expect(pass(other))
				.toEqual(['TYPE_MISMATCH formulas/f: The expression is a list of a different type than the field lines declares; two lists have the same type only when both take it from the same list'])
		}
	})

	it('checks the lists inside each item although no expression reads them', () => {
		const definition = { nouns: { parts: { type: { type: 'list', identity: 'id', fields: { id: { type: 'text' } } } }, orders: { type: { type: 'list', fields: { size: integerType, detail: { type: 'record', fields: { lines: { ...line, fields: { ...line.fields, part: { type: 'ref', list: 'parts', optional: true } } } }, optional: true } } } } }, formulas: { size: { type: integerType, expression: { op: 'sum', list: 'orders', of: { field: 'size' } } } } }
		const check = (inside: unknown, parts?: unknown) => {
			const result = evaluateExpression(define(definition), { orders: [{ size: '1' }, { size: '2', detail: { lines: inside } }], ...(parts ? { parts } : {}) })
			return result.success ? result.formulas.size : result.diagnostics.map(item => `${item.code} ${item.path.join('/')}: ${item.message}`)
		}
		expect(check(lines))
			.toEqual({ status: 'value', value: { type: 'integer', value: '3' } })
		expect(check([{ sku: 'a', quantity: '-1' }, { sku: 'b' }, { sku: 'c', quantity: '1', size: '1' }]))
			.toEqual(['INPUT_MISSING orders/1/detail/lines/1/quantity: Missing field quantity', 'INPUT_UNEXPECTED orders/1/detail/lines/2/size: Unknown field "size"', 'INPUT_OUT_OF_RANGE orders/1/detail/lines/0/quantity: Expected a value from 0 to ∞'])
		expect(check([...lines, ...lines]))
			.toEqual(['INPUT_OUT_OF_RANGE orders/1/detail/lines: Expected at most 3 items'])
		expect(check([lines[0], lines[0]]))
			.toEqual([expect.stringMatching(/^INPUT_INVALID orders\/1\/detail\/lines\/1\/sku: The identity sku a is also the identity of item 0/)])
		expect(check('none'))
			.toEqual(['INPUT_INVALID orders/1/detail/lines: Expected a list'])
		expect(check(['a']))
			.toEqual(['INPUT_INVALID orders/1/detail/lines/0: Expected an object'])
		expect(check([{ ...lines[0], part: 'p' }], [{ id: 'q' }]))
			.toEqual([expect.stringMatching(/^INPUT_INVALID orders\/1\/detail\/lines\/0\/part: No item of parts has the identity p/)])
		expect(check([{ ...lines[0], part: 'p' }], [{ id: 'p' }]))
			.toMatchObject({ status: 'value' })
	})

	it('lets the same identity appear in the lists of two items, and asks whether the list is given', () => {
		const definition = { nouns: { orders: { type: { type: 'list', fields: { lines: { ...line, optional: true } } } } }, formulas: { given: { type: integerType, expression: { op: 'count', list: 'orders', where: { op: 'isPresent', args: [{ field: 'lines' }] } } } } }
		expect(evaluateExpression(define(definition), { orders: [{ lines }, {}, { lines }, { lines: [] }] }))
			.toMatchObject({ success: true, formulas: { given: { value: { value: '3' } } } })
		expect(problems({ ...definition, formulas: { f: { type: order, expression: { record: { customer: { literal: { type: 'text', value: '' } } } } }, g: { type: integerType, expression: { op: 'count', list: 'orders', where: { op: 'eq', args: [{ field: 'lines' }, { field: 'lines' }] } } } } }))
			.toEqual(['TYPE_MISMATCH formulas/f: The record has no lines, which the formula requires'])
	})

	it('stops when the lists inside the items hold too many items together', () => {
		const handle = defineExpression({ nouns: { orders: { type: { type: 'list', fields: { lines: { type: 'list', fields: { n: integerType } } } } } }, formulas: { size: { type: integerType, expression: { op: 'count', list: 'orders' } } } }, { limits: { maxListItems: 5 } })
		if (!handle.valid)
			throw new Error('invalid')
		const inputs = (size: number) => ({ orders: Array.from({ length: 2 }, () => ({ lines: Array.from({ length: size }, () => ({ n: '1' })) })) })
		expect(evaluateExpression(handle.data, inputs(2)))
			.toMatchObject({ success: true })
		expect(evaluateExpression(handle.data, inputs(3)))
			.toEqual({ success: false, diagnostics: [expect.objectContaining({ code: 'EVALUATION_LIMIT', severity: 'incomplete', path: ['orders', 1, 'lines'], message: 'The lists of this field hold more than 5 items in total' })] })
	})

	it('proves over the lists inside a record and writes counterexamples the same way', () => {
		const definition = define({ nouns, formulas: { total: { type: integerType, expression: total } }, predicates: { positive: { predicate: { op: 'gte', args: [{ formula: 'total' }, integer(0)] } }, small: { predicate: { op: 'lt', args: [{ formula: 'total' }, integer(5)] } }, none: { predicate: { op: 'forall', list: from(['returned']), holds: { op: 'eq', args: [{ field: 'quantity' }, integer(0)] } } } } })
		expect(proveExpression(definition, { kind: 'always', predicate: 'positive' }))
			.toMatchObject({ status: 'proved' })
		const found = checkExpression(definition, { kind: 'always', predicate: 'small' })
		expect(found)
			.toMatchObject({ status: 'counterexample', inputs: { order: { customer: '', lines: [{ quantity: '5' }] } } })
		expect(checkExpression(definition, { kind: 'given', predicate: 'none' }))
			.toMatchObject({ status: 'counterexample', inputs: { order: { customer: '', lines: [] } } })
		expect(analyzeExpressionRanges(define({ nouns, formulas: { f: { type: order, expression: { noun: 'order' } } } })))
			.toMatchObject({ formulas: { f: { fields: { lines: { type: 'list' }, returned: { type: 'list', mayBeAbsent: true } } } } })
	})

	it('keeps the lists of a record in a followUp, and reports the ref they break', () => {
		const definition = { nouns: { ...nouns, parts: { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: { type: 'integer' }, uses: { type: 'list', fields: { part: { type: 'ref', list: 'parts' } } } } } } } }
		const property = (followUp: object, holds: object = { op: 'gte', args: [{ ...total }, integer(0)] }) => ({ ...definition, properties: { r: { followUp, holds } } })
		expect(problems(property({ order: { noun: 'order' } })))
			.toEqual([])
		expect(problems(property({ order: { record: { customer: from(['customer']), lines: from(['returned']) } } })))
			.toEqual(['TYPE_MISMATCH properties/r/followUp/order: Field lines: followUp keeps the lists inside a record as they are; write {"noun":"order","follow":["lines"]} for this list'])
		const handle = define(property({ order: { record: { customer: { literal: { type: 'text', value: 'y' } }, lines: from(['lines']) } }, parts: { op: 'map', set: { id: { op: 'add', args: [{ field: 'id' }, integer(1)] } } } }))
		const inputs = { order: { customer: 'x', lines, returned: lines }, parts: [{ id: '1', uses: [] }, { id: '2', uses: [{ part: '2' }] }] }
		expect(evaluateExpressionProperty(handle, 'r', inputs))
			.toEqual({ success: true, outcome: 'holds', followUp: { order: { customer: 'y', lines }, parts: [{ id: '2', uses: [] }, { id: '3', uses: [{ part: '2' }] }] } })
		expect(evaluateExpressionProperty(handle, 'r', { ...inputs, parts: [{ id: '1', uses: [{ part: '1' }] }] }))
			.toMatchObject({ outcome: 'discarded', diagnostic: { path: ['properties', 'r', 'followUp', 'parts', 0, 'uses', 0, 'part'] } })
	})

	it('keeps a list only when every value it can take is that same list', () => {
		const kept = (value: unknown, extra: object = {}) => problems({ nouns: { ...nouns, cart: { type: line } }, ...extra, properties: { r: { followUp: { order: { record: { customer: from(['customer']), lines: value } } }, holds: { op: 'gte', args: [{ ...total }, integer(0)] } } } })
		const some = { op: 'gt', args: [total, integer(1)] }
		const [own, other] = [from(['lines']), from(['returned'])]
		expect(kept({ op: 'if', condition: some, then: own, else: own }))
			.toEqual([])
		const chosen = [[own, other], [other, own], [own, { noun: 'cart' }], [{ noun: 'cart' }, own]]
		for (const value of [...chosen.map(([then, otherwise]) => ({ op: 'if', condition: some, then, else: otherwise })), { op: 'coalesce', args: [other, own] }]) {
			expect(kept(value), JSON.stringify(value))
				.toEqual([expect.stringMatching(/^TYPE_MISMATCH properties\/r\/followUp\/order: Field lines: followUp keeps the lists/)])
		}
		expect(kept({ formula: 'f', follow: ['lines'] }, { formulas: { f: { type: order, expression: { noun: 'order' } } } }))
			.toEqual([expect.stringMatching(/followUp keeps the lists/)])
	})

	// 沒有 `record`、也沒有裡面的清單時，整份清單的 `isPresent` 照樣要算得出來、證得出來。
	it('asks whether a list noun is given in a definition without any record', () => {
		const orders = { type: { type: 'list', maxItems: 2, fields: { n: { type: 'integer', min: '0', max: '3' } } } }
		const asked = { op: 'isPresent', args: [{ noun: 'orders' }] }
		const x = { type: { type: 'integer', min: '0', max: '3' } }
		const handle = define({ nouns: { orders, x }, formulas: { f: { type: integerType, expression: { op: 'if', condition: asked, then: { noun: 'x' }, else: integer(9) } } }, predicates: { asked: { predicate: asked }, small: { predicate: { op: 'lt', args: [{ formula: 'f' }, integer(4)] } } }, properties: {
			other: { followUp: { x: integer(1) }, holds: { op: 'isPresent', args: [{ noun: 'orders', run: 'followUp' }] } },
			mapped: { followUp: { orders: { op: 'map', set: { n: integer(1) } } }, holds: { op: 'isPresent', args: [{ noun: 'orders', run: 'followUp' }] } },
		} })
		expect(evaluateExpression(handle, { orders: [], x: '2' }))
			.toMatchObject({ success: true, formulas: { f: { value: { value: '2' } } }, predicates: { asked: { value: true } } })
		for (const claim of [{ kind: 'always', predicate: 'asked' }, { kind: 'always', predicate: 'small' }, { kind: 'property', property: 'other' }, { kind: 'property', property: 'mapped' }] as const) {
			expect(checkExpression(handle, claim), JSON.stringify(claim))
				.toMatchObject({ status: 'proved' })
		}
		expect(checkExpression(handle, { kind: 'never', predicate: 'asked' }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('lets a followUp take away the optional list inside each item, and nothing else', () => {
		const orders = { type: { type: 'list', maxItems: 2, fields: { n: { type: 'integer', min: '0', max: '3' }, lines: { ...line, optional: true }, always: line } } }
		const given = (run: object) => ({ op: 'count', list: 'orders', where: { op: 'isPresent', args: [{ field: 'lines' }] }, ...run })
		const property = (set: object) => ({ nouns: { orders }, formulas: { given: { type: integerType, expression: given({}) } }, properties: { r: { followUp: { orders: { op: 'map', set } }, holds: { op: 'eq', args: [{ formula: 'given', run: 'followUp' }, integer(0)] } } } })
		const handle = define(property({ lines: { absent: true } }))
		expect(evaluateExpressionProperty(handle, 'r', { orders: [{ n: '1', lines, always: [] }, { n: '2', always: lines }] }))
			.toEqual({ success: true, outcome: 'holds', followUp: { orders: [{ n: '1', always: [] }, { n: '2', always: lines }] } })
		expect(checkExpression(handle, { kind: 'property', property: 'r' }))
			.toMatchObject({ status: 'proved' })
		expect(checkExpression(define(property({ n: integer(1) })), { kind: 'property', property: 'r' }))
			.toMatchObject({ status: 'counterexample' })
		expect(problems(property({ always: { absent: true } })))
			.toEqual([expect.stringMatching(/^TYPE_MISMATCH properties\/r\/followUp\/orders\/set\/always/)])
		expect(problems(property({ lines: { field: 'lines' }, always: { field: 'always' } })))
			.toEqual([])
		expect(problems(property({ lines: { field: 'always' } })))
			.toEqual(['TYPE_MISMATCH properties/r/followUp/orders/set/lines: followUp keeps the lists inside each item as they are; write {"field":"lines"} for this list'])
	})

	it('changes a record field of an item around the required list inside it', () => {
		const box = { type: 'record', fields: { k: { type: 'integer', min: '0', max: '3' }, deep: line } }
		const items = { type: 'list', identity: 'id', maxItems: 2, fields: { id: { type: 'text' }, up: { type: 'ref', list: 'items' }, box, other: box } }
		const property = (value: unknown) => ({ nouns: { items: { type: items } }, properties: { r: { followUp: { items: { op: 'map', set: { box: value } } }, holds: { predicate: 'ones', run: 'followUp' } } }, predicates: { ones: { predicate: { op: 'forall', list: 'items', holds: { op: 'eq', args: [{ field: 'box', follow: ['k'] }, integer(1)] } } } } })
		const kept = { field: 'box', follow: ['deep'] }
		const handle = define(property({ record: { k: integer(1), deep: kept } }))
		const inputs = { items: [{ id: 'a', up: 'b', box: { k: '0', deep: lines }, other: { k: '0', deep: [] } }, { id: 'b', up: 'b', box: { k: '2', deep: [] }, other: { k: '0', deep: [] } }] }
		expect(evaluateExpressionProperty(handle, 'r', inputs))
			.toEqual({ success: true, outcome: 'holds', followUp: { items: inputs.items.map(item => ({ ...item, box: { ...item.box, k: '1' } })) } })
		expect(checkExpression(handle, { kind: 'property', property: 'r' }))
			.toMatchObject({ status: 'proved' })
		const some = { op: 'gt', args: [{ field: 'box', follow: ['k'] }, integer(1)] }
		expect(problems(property({ op: 'if', condition: some, then: { field: 'box' }, else: { record: { k: integer(1), deep: kept } } })))
			.toEqual([])
		// 別的欄位的、沿 ref 讀到的別的那一筆的，都不是自己那一份。
		for (const value of [{ field: 'other', follow: ['deep'] }, { field: 'up', follow: ['box', 'deep'] }]) {
			expect(problems(property({ record: { k: integer(1), deep: value } })))
				.toEqual(['TYPE_MISMATCH properties/r/followUp/items/set/box: Field deep: followUp keeps the lists inside each item as they are; write {"field":"box","follow":["deep"]} for this list'])
		}
		// 照抄之外可以問內容相不相同。
		expect(problems(property({ record: { k: { op: 'if', condition: { op: 'eq', args: [kept, { field: 'other', follow: ['deep'] }] }, then: integer(1), else: integer(0) }, deep: kept } })))
			.toEqual([])
	})

	// 清單被拿掉之後，裡面原本指到誰都不重要。
	it('does not check the refs of a list the followUp takes away', () => {
		const parts = { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: { type: 'integer', min: '0', max: '30' } } } }
		const uses = { type: 'list', maxItems: 2, optional: true, fields: { part: { type: 'ref', list: 'parts' }, sub: { type: 'list', fields: { again: { type: 'ref', list: 'parts' } } } } }
		const moved = { parts: { op: 'map', set: { id: { op: 'add', args: [{ field: 'id' }, integer(10)] } } } }
		const never = { op: 'lt', args: [integer(1), integer(0)] }
		const used = [{ part: '1', sub: [{ again: '1' }] }]
		const outcome = (type: object, followUp: object, value: unknown, assume?: object) => {
			const handle = define({ nouns: { parts, o: { type } }, properties: { r: { ...(assume ? { assume } : {}), followUp: { ...moved, ...followUp }, holds: never } } })
			const result = evaluateExpressionProperty(handle, 'r', { parts: [{ id: '1' }], o: value })
			return [result.success && result.outcome, checkExpression(handle, { kind: 'property', property: 'r' }).status]
		}
		const record = { type: 'record', fields: { k: integerType, uses } }
		const list = (field: object) => ({ type: 'list', maxItems: 2, fields: { k: integerType, ...field } })
		const kept = { noun: 'o', follow: ['uses'] }
		const some = { op: 'all', args: [{ op: 'isPresent', args: [kept] }, { op: 'gt', args: [{ op: 'count', list: kept }, integer(0)] }] }
		expect(outcome(record, { o: { record: { k: { noun: 'o', follow: ['k'] }, uses: { absent: true } } } }, { k: '1', uses: used }, some))
			.toEqual(['violated', 'counterexample'])
		expect(outcome(list({ uses }), { o: { op: 'map', set: { uses: { absent: true } } } }, [{ k: '1', uses: used }]))
			.toEqual(['violated', 'counterexample'])
		expect(outcome(list({ box: { type: 'record', optional: true, fields: { uses } } }), { o: { op: 'map', set: { box: { absent: true } } } }, [{ k: '1' }, { k: '2', box: { uses: used } }]))
			.toEqual(['violated', 'counterexample'])
		// 只拿掉一筆的，另一筆的照樣檢查；沒有拿掉的也是。
		const first = { op: 'if', condition: { op: 'eq', args: [{ field: 'k' }, integer(1)] }, then: { absent: true }, else: { field: 'uses' } }
		expect(outcome(list({ uses }), { o: { op: 'map', set: { uses: first } } }, [{ k: '1', uses: used }, { k: '2', uses: used }])[0])
			.toBe('discarded')
		expect(outcome(list({ uses }), { o: { op: 'map', set: { uses: first } } }, [{ k: '1', uses: used }, { k: '2' }])[0])
			.toBe('violated')
		expect(outcome(record, {}, { k: '1', uses: used }, some)[0])
			.toBe('discarded')
	})

	it('does not take a noun for the field of the same name', () => {
		const orders = { type: { type: 'list', maxItems: 2, fields: { lines: line, box: { type: 'record', fields: { lines: line } } } } }
		const map = (set: object) => problems({ nouns: { orders, lines: { type: line }, box: { type: { type: 'record', fields: { lines: line } } } }, properties: { r: { followUp: { orders: { op: 'map', set } }, holds: { op: 'gte', args: [integer(1), integer(0)] } } } })
		expect(map({ lines: { noun: 'lines' } }))
			.toEqual([expect.stringMatching(/followUp keeps the lists inside each item as they are; write \{"field":"lines"\}/)])
		expect(map({ box: { noun: 'box' } }))
			.toEqual([expect.stringMatching(/Field lines: followUp keeps the lists inside each item as they are; write \{"field":"box","follow":\["lines"\]\}/)])
		expect(map({ lines: { field: 'lines' }, box: { field: 'box' } }))
			.toEqual([])
	})

	it('compares the identities inside an item as their type does', () => {
		const check = (type: object, ...ids: string[]) => {
			const list = { type: 'list', identity: 'v', fields: { v: type } }
			const run = (noun: object, value: unknown) => {
				const result = evaluateExpression(define({ nouns: { apps: { type: noun }, x: { type: integerType } }, predicates: { p: { predicate: { op: 'isPresent', args: [{ noun: 'apps' }] } } } }), { apps: value })
				return result.success
					? 'ok'
					: result.diagnostics.map(item => item.code)
							.join()
			}
			const rows = ids.map(v => ({ v }))
			return [run(list, rows), run({ type: 'record', fields: { versions: list } }, { versions: rows }), run({ type: 'list', fields: { versions: list } }, [{ versions: rows }])]
		}
		expect(check({ type: 'text' }, '1.1', '1.10'))
			.toEqual(['ok', 'ok', 'ok'])
		expect(check({ type: 'enum', values: ['1', '1.0'] }, '1', '1.0'))
			.toEqual(['ok', 'ok', 'ok'])
		expect(check(integerType, '1', '1.0'))
			.toEqual(['INPUT_INVALID', 'INPUT_INVALID', 'INPUT_INVALID'])
	})

	it('asks whether a value built around the list of an item is given', () => {
		const items = { type: { type: 'list', maxItems: 3, fields: { k: { ...integerType, optional: true }, l: { ...line, optional: true } } } }
		const count = (value: unknown, rows: object[]) => formula({ nouns: { items, x: { type: { type: 'record', fields: { customer: { type: 'text' } } } } } }, integerType, { op: 'count', list: 'items', where: { op: 'isPresent', args: [value] } }, { items: rows, x: { customer: 'c' } })
		const rows = [{ k: '1', l: lines }, { k: '2' }, {}]
		const own = { field: 'l' }
		const given = (args: unknown) => ({ op: 'isPresent', args: [args] })
		expect(count({ op: 'if', condition: given({ field: 'k' }), then: own, else: { absent: true } }, rows))
			.toEqual({ type: 'integer', value: '1' })
		expect(count({ record: { a: integer(1), l: own } }, rows))
			.toEqual({ type: 'integer', value: '3' })
		// 放在條件裡的不算。
		expect(problems({ nouns: { items }, predicates: { p: { predicate: { op: 'exists', list: 'items', holds: given({ op: 'if', condition: { op: 'gt', args: [own, integer(1)] }, then: own, else: own }) } } } }))
			.toEqual([expect.stringMatching(/condition\/args\/0: l is a list inside each item of items\. Read its items with/)])
	})

	it('says how to read a list inside each item when it is read as a value', () => {
		const read = (node: object) => problems({ nouns: { orders: { type: { type: 'list', fields: { box: { type: 'record', fields: { lines: line } } } } } }, predicates: { p: { predicate: { op: 'exists', list: 'orders', holds: { op: 'gt', args: [node, integer(1)] } } } } })
		expect(read({ field: 'box', follow: ['lines', 'quantity'] }))
			.toEqual([expect.stringMatching(/args\/0\/follow\/0: box\.lines is a list inside each item of orders\. Read its items with/)])
		expect(read({ field: 'box', follow: ['lines'] }))
			.toEqual([expect.stringMatching(/box\.lines is a list inside each item of orders\. Read its items with/)])
	})

	it('compares an expected list without its order, and tells when only the order differs', () => {
		const handle = define({ nouns: { ...nouns, spare: { type: line } }, formulas: { f: { type: order, expression: { record: { customer: from(['customer']), lines: { op: 'if', condition: { op: 'gt', args: [total, integer(4)] }, then: from(['lines']), else: { noun: 'spare' } } } } } } })
		const inputs = (spare: readonly object[]) => ({ order: { customer: 'x', lines }, spare }) as unknown as ExpressionInputs
		const result = evaluateExpression(handle, inputs([]))
		if (!result.success || result.formulas.f!.status !== 'value')
			throw new Error('no value')
		const relation = (expected: readonly object[], customer = 'x') => compareExpressionValue(handle, 'f', (result.formulas.f as { value: ExpressionOutputValue }).value, { customer, lines: expected } as unknown as ExpressionExpectedValue)
		expect([relation(lines), relation([{ sku: 'a', quantity: '2.0', price: '1.50' }, lines[1]!]), relation([...lines].reverse()), relation([...lines].reverse(), 'y'), relation([lines[0]!]), relation([lines[0]!, lines[0]!]), relation([{ sku: 'a' }, lines[1]!])])
			.toEqual(['same', 'same', 'unordered', 'different', 'different', 'different', 'different'])
		const assess = (spare: readonly object[]) => {
			const assessed = assessExpressionMutants(handle, [{ inputs: inputs(spare), formulas: { f: { customer: 'x', lines } as unknown as ExpressionExpectedValue } }])
			return assessed.success && assessed.results.map(item => `${item.mutant.change} ${item.verdict}`)
		}
		// 門檻改成 5 時換成另一份清單；兩份只差順序時是相同的，沒有抓到。
		expect([assess([]), assess([...lines].reverse())])
			.toEqual([['decrease survived', 'increase killed'], ['decrease survived', 'increase survived']])
	})

	it('publishes nested arrays in the JSON Schema', () => {
		expect(expressionValueSchema(order))
			.toMatchObject({ valid: true, schema: { required: ['customer', 'lines'], properties: { lines: { 'type': 'array', 'maxItems': 3, 'x-bedrock-identity': 'sku', 'items': { type: 'object', required: ['sku', 'quantity'], additionalProperties: false } } } } })
		const result = expressionValueSchema(order)
		const accepts = new Ajv({ strict: false })
			.compile(result.valid ? result.schema as object : {})
		expect([accepts({ customer: 'x', lines }), accepts({ customer: 'x', lines: [{ sku: 'a' }] }), accepts({ customer: 'x' }), accepts({ customer: 'x', lines, returned: [] })])
			.toEqual([true, false, false, true])
	})

	it('limits how deep lists and records nest together', () => {
		const nested = (depth: number): object => depth === 0 ? { type: 'boolean' } : { type: depth % 2 ? 'list' : 'record', fields: { a: nested(depth - 1) } }
		expect([problems({ nouns: { r: { type: nested(60) } } }), problems({ nouns: { r: { type: nested(70) } } })])
			.toEqual([[], [expect.stringMatching(/^DEFINITION_LIMIT/)]])
	})
})

describe('records against an independent evaluator', () => {
	// 平常跑三個種子；`RECORDS_SEED` 是第一個種子，`RECORDS_CASES` 是每個種子幾份定義。
	const first = Number(process.env.RECORDS_SEED ?? 1)
	const cases = Number(process.env.RECORDS_CASES ?? 60)
	it.each([[first, 4_096, false, false], [first + 1, 2, false, false], [first + 2, 64, false, false], [first + 3, 4_096, true, false], [first + 4, 64, true, false], [first + 5, 4_096, false, true], [first + 6, 64, true, true]] as const)('evaluates, proves, samples and bounds random definitions the same way (seed %i, %i cases, lists inside: %s, onlyIf: %s)', (seed, maxCases, lists, conditional) => {
		const seen = new Map<string, number>()
		const count = (key: string): void => void seen.set(key, (seen.get(key) ?? 0) + 1)
		const limits = { maxCases, maxWork: 1_000_000 }
		for (let index = 0; index < cases; index++) {
			const random = randomOf(seed * 1_000_000 + index)
			const definition = randomDefinition(random, lists, conditional)
			const defined = defineExpression(definition)
			if (!defined.valid) {
				// 產生器不看 enum 有沒有交集（D375）；其他的都要通過。
				expect(defined.diagnostics.map(item => item.message)
					.filter(message => !/^(?:Field [\w.]+: )?(?:No value of (?:enum|set)|Values not in the declared enum)/.test(message)), JSON.stringify(definition))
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
					let second: Inputs | undefined
					const expected = propertyOutcome(definition, 'r', item, found => void (second = found))
					const found = evaluateExpressionProperty(handle, 'r', given)
					const outcome = found.success && found.outcome
					const where = `${JSON.stringify([item, found, expected instanceof Failed ? [...expected.codes] : expected])} ${context}`
					expect(outcome, where)
						.toBe(expected instanceof Failed ? (expected.codes.has('DISCARDED') ? 'discarded' : 'failed') : expected)
					if (found.success && found.followUp) {
						const shownInputs = fromInputs(definition, { ...given, ...found.followUp })
						expect(legal(definition, shownInputs), where)
							.toBe(true)
						// 裡面的清單照原本的內容列出來。
						if (second) {
							const whole = (inputs: Inputs): Value => Object.fromEntries(Object.entries(inputs)
								.map(([noun, value]) => [noun, definition.nouns[noun]!.type.type === 'list' ? new Items(value as readonly Row[]) : value as Value]))
							expect(same(whole(shownInputs), whole(second)), where)
								.toBe(true)
						}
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
			return (value as readonly string[]).every(item => 'values' in range && range.values.includes(item))
		default:
			return true
	}
}
