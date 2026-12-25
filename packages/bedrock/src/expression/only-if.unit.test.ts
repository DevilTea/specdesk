import type { ExpressionClaim, ExpressionNode } from './index'
import Ajv from 'ajv/dist/2020'
import { describe, expect, it } from 'vitest'
import { getCompiled } from './definition'
import { analyzeExpressionRanges, checkExpression, compareExpressionValue, defineExpression, evaluateExpression, evaluateExpressionProperty, expressionValueSchema } from './index'
import { completed } from './proof'

const enumOf = (value: string): ExpressionNode => ({ literal: { type: 'enum', value } })
const number = (value: string): ExpressionNode => ({ literal: { type: 'integer', value } })
const kind = { type: 'enum', values: ['PERCENT', 'FIXED', 'NONE'] }
const percent = { type: 'integer', min: '0', max: '100', onlyIf: { kind: ['PERCENT'] } }
const amount = { type: 'integer', min: '0', max: '9', onlyIf: { kind: ['FIXED'] } }
const fields = { kind, percent, amount }
const discount = { type: 'record', fields }
/** `kind` 可以不給（D509）。 */
const loose = { type: 'record', fields: { ...fields, kind: { ...kind, optional: true } } }
const discounts = { type: 'list', maxItems: 3, fields }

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
/** 一個值合不合型別；不合時是每個問題的代碼和位置。 */
function issues(type: object, value: unknown): string[] {
	const result = evaluateExpression(define({ nouns: { x: { type } } }), { x: value })
	return result.success ? [] : result.diagnostics.map(item => `${item.code} ${item.path.join('/')}`)
}
function check(definition: object, claim: Exclude<ExpressionClaim, string>) {
	return checkExpression(define(definition), claim)
}

describe('the shape of onlyIf', () => {
	const at = (field: object, others: object = {}) => problems({ nouns: { r: { type: { type: 'record', fields: { kind, ...others, a: { type: 'integer', ...field } } } } } })
	it.each([
		['no field', { onlyIf: {} }, 'a/onlyIf'],
		['a list of fields', { onlyIf: ['kind'] }, 'a/onlyIf'],
		['two fields', { onlyIf: { kind: ['PERCENT'], other: ['x'] } }, 'a/onlyIf'],
		['optional as well', { onlyIf: { kind: ['PERCENT'] }, optional: true }, 'a/onlyIf'],
		['a field that does not exist', { onlyIf: { size: ['PERCENT'] } }, 'a/onlyIf/size'],
		['a field that is not an enum', { onlyIf: { other: ['PERCENT'] } }, 'a/onlyIf/other'],
		['itself', { onlyIf: { a: ['PERCENT'] } }, 'a/onlyIf/a'],
		['no value', { onlyIf: { kind: [] } }, 'a/onlyIf/kind'],
		['the same value twice', { onlyIf: { kind: ['FIXED', 'FIXED'] } }, 'a/onlyIf/kind'],
		['a value the field does not have', { onlyIf: { kind: ['FIXED', 'fixed'] } }, 'a/onlyIf/kind'],
		['one value instead of a list', { onlyIf: { kind: 'FIXED' } }, 'a/onlyIf/kind'],
	])('rejects %s', (_, field, path) => {
		expect(at(field, { other: { type: 'text' } }))
			.toEqual([expect.stringMatching(new RegExp(`^SHAPE_INVALID nouns/r/type/fields/${path}: `))])
	})

	it('rejects fields that decide each other', () => {
		const one = (key: string) => ({ type: 'enum', values: ['x'], onlyIf: { [key]: ['x'] } })
		expect(problems({ nouns: { r: { type: { type: 'record', fields: { a: one('b'), b: one('c'), c: one('a') } } } } }))
			.toEqual(['a', 'b', 'c'].map(key => `SHAPE_INVALID nouns/r/type/fields/${key}/onlyIf: onlyIf of ${key} depends on itself`))
	})

	it('belongs to the fields of a record or list, never to an identity, a noun or a formula', () => {
		expect(problems({ nouns: { rows: { type: { type: 'list', identity: 'id', fields: { kind, id: { type: 'text', onlyIf: { kind: ['FIXED'] } } } } } } }))
			.toEqual([expect.stringMatching(/^SHAPE_INVALID nouns\/rows\/type\/fields\/id\/onlyIf/)])
		expect(problems({ nouns: { kind: { type: kind }, x: { type: { type: 'integer', onlyIf: { kind: ['FIXED'] } } } } }))
			.toEqual([expect.stringMatching(/^SHAPE_INVALID nouns\/x\/type/)])
		expect(problems({ nouns: { kind: { type: kind } }, formulas: { f: { type: { ...discount, onlyIf: { kind: ['FIXED'] } }, expression: { absent: true } } } }))
			.toEqual([expect.stringMatching(/^SHAPE_INVALID formulas\/f\/type/)])
	})
})

describe('the values of fields with onlyIf', () => {
	it('requires the field when the condition holds, and takes no value otherwise', () => {
		expect(issues(discount, { kind: 'PERCENT', percent: '20' }))
			.toEqual([])
		expect(issues(discount, { kind: 'NONE' }))
			.toEqual([])
		expect(issues(discount, { kind: 'PERCENT' }))
			.toEqual(['INPUT_MISSING x/percent'])
		expect(issues(discount, { kind: 'PERCENT', percent: '20', amount: '5' }))
			.toEqual(['INPUT_UNEXPECTED x/amount'])
		expect(issues(discount, { kind: 'FIXED', percent: '20' }))
			.toEqual(['INPUT_UNEXPECTED x/percent', 'INPUT_MISSING x/amount'])
	})

	it('takes no value when the field it depends on has none (D509)', () => {
		expect([issues(loose, {}), issues(loose, { percent: '20' })])
			.toEqual([[], ['INPUT_UNEXPECTED x/percent']])
	})

	it('reports only the other field when that one is wrong itself', () => {
		expect([issues(discount, { percent: '20' }), issues(discount, { kind: 'percent', percent: '20' })])
			.toEqual([['INPUT_MISSING x/kind'], ['INPUT_INVALID x/kind']])
	})

	it('checks the items of a list the same way, also when nothing else needs records', () => {
		expect(issues(discounts, [{ kind: 'NONE' }, { kind: 'FIXED' }, { kind: 'NONE', amount: '1' }]))
			.toEqual(['INPUT_MISSING x/1/amount', 'INPUT_UNEXPECTED x/2/amount'])
	})

	it('decides whether a record or a list inside is given, one after another', () => {
		const type = { type: 'record', fields: { kind, mode: { type: 'enum', values: ['a', 'b'], onlyIf: { kind: ['FIXED'] } }, box: { type: 'record', fields: { n: { type: 'integer' } }, onlyIf: { mode: ['a'] } }, lines: { type: 'list', fields: { n: { type: 'integer' } }, onlyIf: { mode: ['b'] } } } }
		expect([{ kind: 'NONE' }, { kind: 'FIXED', mode: 'a', box: { n: '1' } }, { kind: 'FIXED', mode: 'b', lines: [] }].flatMap(value => issues(type, value)))
			.toEqual([])
		expect([{ kind: 'NONE', box: { n: '1' } }, { kind: 'FIXED', mode: 'a', box: {} }, { kind: 'FIXED', mode: 'a', lines: [] }].map(value => issues(type, value)))
			.toEqual([['INPUT_UNEXPECTED x/box'], ['INPUT_MISSING x/box/n'], ['INPUT_MISSING x/box', 'INPUT_UNEXPECTED x/lines']])
	})

	it('says in the message which value decides', () => {
		const result = evaluateExpression(define({ nouns: { x: { type: discount } } }), { x: { kind: 'FIXED', percent: '20' } })
		expect(result.success ? [] : result.diagnostics.map(item => item.message))
			.toEqual(['percent is given only when kind is PERCENT', 'Missing field amount: it is required when kind is FIXED'])
	})

	it('has a value that does not fit when an expected record breaks the condition', () => {
		const definition = { nouns: {}, formulas: { f: { type: discount, expression: { record: { kind: enumOf('NONE') } } } } }
		const result = evaluateExpression(define(definition), {})
		const value = result.success && result.formulas.f!.status === 'value' ? result.formulas.f!.value : undefined
		expect([{ kind: 'NONE' }, { kind: 'NONE', percent: '1' }].map(expected => compareExpressionValue(define(definition), 'f', value as never, expected as never)))
			.toEqual(['same', 'different'])
	})

	it('accepts the same values in the JSON Schema', () => {
		const ajv = new Ajv({ strict: false })
		const values = [{}, ...kind.values.flatMap(value => [{ kind: value }, { kind: value, percent: '1' }, { kind: value, amount: '1' }, { kind: value, percent: '1', amount: '1' }]), { percent: '1' }]
		for (const type of [discount, loose]) {
			const schema = expressionValueSchema(type)
			const accepts = ajv.compile(schema.valid ? schema.schema as object : {})
			expect(values.map(value => accepts(value)))
				.toEqual(values.map(value => issues(type, value).length === 0))
		}
		expect(expressionValueSchema(discount))
			.toMatchObject({ schema: { required: ['kind'], allOf: [{ if: { properties: { kind: { enum: ['PERCENT'] } }, required: ['kind'] }, then: { required: ['percent'] } }, { then: { required: ['amount'] } }] } })
	})
})

describe('reading fields with onlyIf', () => {
	const total = (where?: object) => ({ nouns: { d: { type: discounts } }, formulas: { f: { type: { type: 'integer' }, expression: { op: 'sum', list: 'd', of: { field: 'percent' }, ...(where ? { where } : {}) } } } })
	const isKind = (value: string) => ({ op: 'eq', args: [{ field: 'kind' }, enumOf(value)] })

	it('always has a value where the condition holds, and says so with a proof', () => {
		expect(check(total(isKind('PERCENT')), { kind: 'given', formula: 'f' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(check(total({ op: 'not', args: [{ op: 'in', args: [{ field: 'kind' }, [enumOf('FIXED'), enumOf('NONE')]] }] }), { kind: 'given', formula: 'f' }))
			.toMatchObject({ status: 'proved' })
	})

	it('finds an item without a value otherwise', () => {
		expect(check(total(), { kind: 'given', formula: 'f' }))
			.toMatchObject({ status: 'counterexample', inputs: { d: [{ kind: 'FIXED', amount: '0' }] } })
		expect(check(total(isKind('FIXED')), { kind: 'given', formula: 'f' }))
			.toMatchObject({ status: 'counterexample', inputs: { d: [{ kind: 'FIXED', amount: '0' }] } })
	})

	it('has no value when the field it depends on has none', () => {
		const nouns = { r: { type: loose } }
		const both = { op: 'all', args: [{ op: 'isPresent', args: [{ noun: 'r', follow: ['percent'] }] }, { op: 'not', args: [{ op: 'isPresent', args: [{ noun: 'r', follow: ['kind'] }] }] }] }
		expect(check({ nouns, predicates: { p: { predicate: both } } }, { kind: 'never', predicate: 'p' }))
			.toMatchObject({ status: 'proved' })
	})

	it('completes a counterexample with what the condition asks for', () => {
		const definition = { nouns: { r: { type: { type: 'record', fields: { ...fields, size: { type: 'integer', min: '0', max: '3' } } } } }, predicates: { p: { predicate: { op: 'lt', args: [{ noun: 'r', follow: ['size'] }, number('2')] } } } }
		const result = check(definition, { kind: 'always', predicate: 'p' })
		expect(result)
			.toMatchObject({ status: 'counterexample', inputs: { r: { kind: 'PERCENT', percent: '0', size: '2' } } })
		expect(evaluateExpression(define(definition), result.status === 'counterexample' ? result.inputs : {}))
			.toMatchObject({ success: true })
	})
})

describe('writing records with onlyIf', () => {
	const f = (expression: object, type: object = discount) => ({ nouns: { k: { type: kind }, r: { type: loose } }, formulas: { f: { type, expression } } })
	const result = (expression: object, inputs: object, type?: object) => {
		const found = evaluateExpression(define(f(expression, type)), inputs)
		const item = found.success ? found.formulas.f! : undefined
		return item?.status === 'failed' ? [item.diagnostic.code, item.diagnostic.path.join('/'), item.diagnostic.message] : item?.value
	}
	const r = { kind: 'NONE' }

	it('leaves out the field, or gives it, as the condition says', () => {
		const chosen = { op: 'if', condition: { op: 'eq', args: [{ noun: 'k' }, enumOf('PERCENT')] }, then: { record: { kind: { noun: 'k' }, percent: number('5') } }, else: { record: { kind: enumOf('NONE') } } }
		expect(['PERCENT', 'FIXED'].map(k => result(chosen, { k, r })))
			.toMatchObject([{ fields: { percent: { value: '5' } } }, { fields: { kind: { value: 'NONE' } } }])
		expect([check(f(chosen), { kind: 'range', formula: 'f' }), check(f(chosen), { kind: 'defined', formula: 'f' })])
			.toMatchObject([{ status: 'proved' }, { status: 'proved' }])
	})

	it('fails without a value where the condition holds', () => {
		expect(result({ record: { kind: { noun: 'k' } } }, { k: 'FIXED', r }))
			.toMatchObject(['VALUE_ABSENT', 'formulas/f/expression', expect.stringContaining('f.amount has no value; say what it is then, with coalesce only if there is a stated default; declare in its type that it may have none (optional, onlyIf) only if that is what it means')])
		expect(check(f({ record: { kind: { noun: 'k' } } }), { kind: 'given', formula: 'f' }))
			.toMatchObject({ status: 'counterexample' })
	})

	it('is outside its type with a value where the condition does not hold', () => {
		const expression = { record: { kind: { noun: 'k' }, percent: number('5') } }
		expect(result(expression, { k: 'NONE', r }))
			.toEqual(['RESULT_OUT_OF_RANGE', 'formulas/f', 'f.percent has a value, but it is given only when f.kind is PERCENT'])
		expect(check(f(expression), { kind: 'range', formula: 'f' }))
			.toMatchObject({ status: 'counterexample', inputs: { k: expect.stringMatching(/FIXED|NONE/) } })
	})

	it('takes the condition as not holding when the other field has no value', () => {
		expect(result({ record: { percent: number('5') } }, { k: 'NONE', r }, loose))
			.toMatchObject(['RESULT_OUT_OF_RANGE', 'formulas/f', expect.any(String)])
		expect(result({ record: {} }, { k: 'NONE', r }, loose))
			.toEqual({ type: 'record', fields: {} })
	})

	it('is outside its type where the other field may have no value, even though every value it has allows the field', () => {
		const maybe = { op: 'if', condition: { op: 'eq', args: [{ noun: 'k' }, enumOf('NONE')] }, then: { absent: true }, else: enumOf('PERCENT') }
		expect(check(f({ record: { kind: maybe, percent: number('5') } }, loose), { kind: 'range', formula: 'f' }))
			.toMatchObject({ status: 'counterexample', inputs: { k: 'NONE' } })
	})

	it('fills the inputs a proof does not need so that they are legal', () => {
		const { lowered } = getCompiled(define({ nouns: { r: { type: { type: 'record', fields: { ...fields, box: { type: 'record', fields: { n: { type: 'integer' } }, onlyIf: { kind: ['FIXED'] } } } } } } }))!
		const nouns = ['r.amount', 'r.box#record', 'r.box.n', 'r.kind', 'r.percent']
		expect(completed(lowered!.compiled, nouns, {}))
			.toEqual({ 'r.kind': 'PERCENT', 'r.percent': '0', 'r.amount': null, 'r.box#record': null, 'r.box.n': null })
		expect(completed(lowered!.compiled, nouns, { 'r.kind': 'FIXED' }))
			.toEqual({ 'r.kind': 'FIXED', 'r.percent': null, 'r.amount': '0', 'r.box#record': 'given', 'r.box.n': '0' })
	})

	it('blames a formula for what it reads itself, whatever the record it reads first lacks', () => {
		const definition = {
			nouns: { k: { type: { ...kind, optional: true } }, m: { type: { type: 'integer', min: '0', max: '3', optional: true } } },
			formulas: { f: { type: discount, expression: { record: { kind: { noun: 'k' }, percent: number('5') } } }, g: { type: { type: 'integer' }, expression: { op: 'add', args: [{ op: 'coalesce', args: [{ formula: 'f', follow: ['percent'] }, number('0')] }, { noun: 'm' }] } } },
			predicates: { p: { predicate: { op: 'not', args: [{ op: 'isPresent', args: [{ noun: 'k' }] }] } } },
		}
		expect(check(definition, { kind: 'given', formula: 'g', own: true, assume: 'p' }))
			.toMatchObject({ status: 'counterexample', inputs: { m: null } })
	})

	it('copies a record of the same condition as it is', () => {
		expect([check(f({ noun: 'r' }, loose), { kind: 'range', formula: 'f' }), check(f({ noun: 'r' }, loose), { kind: 'defined', formula: 'f' })])
			.toMatchObject([{ status: 'proved' }, { status: 'proved' }])
	})

	it('reports that the field may have no value', () => {
		const ranges = analyzeExpressionRanges(define(f({ noun: 'r' }, loose)))
		expect(ranges.success && ranges.formulas.f)
			.toMatchObject({ fields: { percent: { mayBeAbsent: true } } })
	})

	it('takes a list with onlyIf as the same type as the list itself', () => {
		const lines = { type: 'list', maxItems: 2, fields: { n: { type: 'integer' } } }
		expect(problems({ nouns: { lines: { type: lines } }, formulas: { f: { type: { type: 'record', fields: { kind, lines: { ...lines, onlyIf: { kind: ['FIXED'] } } } }, expression: { record: { kind: enumOf('FIXED'), lines: { noun: 'lines' } } } } } }))
			.toEqual([])
	})
})

describe('changing fields with onlyIf in a followUp', () => {
	const outcome = (set: object, inputs: object) => {
		const result = evaluateExpressionProperty(define({ nouns: { d: { type: discounts } }, properties: { p: { followUp: { d: { op: 'map', set } }, holds: { op: 'gte', args: [{ op: 'count', list: 'd' }, number('0')] } } } }), 'p', inputs)
		return result.success && [result.outcome, ...('diagnostic' in result ? [result.diagnostic.code, result.diagnostic.path.join('/')] : [])]
	}
	const d = [{ kind: 'NONE' }, { kind: 'PERCENT', percent: '3' }]

	it('discards an item that keeps a value the changed field does not allow', () => {
		expect(outcome({ kind: enumOf('NONE') }, { d }))
			.toEqual(['discarded', 'INPUT_OUT_OF_RANGE', 'properties/p/followUp/d/1/percent'].map((item, index) => index < 2 ? item : expect.stringContaining('properties/p')))
		expect(outcome({ kind: enumOf('NONE') }, { d: [{ kind: 'NONE' }] }))
			.toEqual(['holds'])
	})

	it('fails on an item that then lacks a required value', () => {
		expect(outcome({ kind: enumOf('PERCENT') }, { d }))
			.toEqual(['failed', 'VALUE_ABSENT', 'properties/p/followUp/d/set/kind'])
		expect(outcome({ kind: enumOf('PERCENT'), percent: number('1') }, { d }))
			.toEqual(['holds'])
		expect(outcome({ percent: { absent: true } }, { d }))
			.toEqual(['failed', 'VALUE_ABSENT', 'properties/p/followUp/d/set/percent'])
	})

	it('leaves the discarded items out of a proof', () => {
		const wrong = { op: 'exists', list: 'd', holds: { op: 'all', args: [{ op: 'eq', args: [{ field: 'kind' }, enumOf('NONE')] }, { op: 'isPresent', args: [{ field: 'percent' }] }] } }
		expect(check({ nouns: { d: { type: discounts } }, predicates: { wrong: { predicate: wrong } }, properties: { p: { followUp: { d: { op: 'map', set: { kind: enumOf('NONE') } } }, holds: { op: 'not', args: [{ predicate: 'wrong', run: 'followUp' }] } } } }, { kind: 'property', property: 'p' }))
			.toMatchObject({ status: 'proved' })
	})

	it('decides by the second value of the other field when a formula runs again', () => {
		const definition = {
			nouns: { k: { type: kind } },
			formulas: { f: { type: discount, expression: { record: { kind: { noun: 'k' }, percent: { op: 'if', condition: { op: 'eq', args: [{ noun: 'k' }, enumOf('PERCENT')] }, then: number('5'), else: { absent: true } }, amount: { op: 'if', condition: { op: 'eq', args: [{ noun: 'k' }, enumOf('FIXED')] }, then: number('5'), else: { absent: true } } } } } },
			properties: { p: { assume: { op: 'eq', args: [{ noun: 'k' }, enumOf('NONE')] }, followUp: { k: enumOf('PERCENT') }, holds: { op: 'not', args: [{ op: 'isPresent', args: [{ formula: 'f', follow: ['percent'], run: 'followUp' }] }] } } },
		}
		expect(check(definition, { kind: 'property', property: 'p' }))
			.toMatchObject({ status: 'counterexample', inputs: { k: 'NONE' } })
	})

	it('changes both together, and proves over the second input', () => {
		const set = { kind: enumOf('NONE'), percent: { absent: true }, amount: { absent: true } }
		const definition = (holds: object) => ({ nouns: { d: { type: discounts } }, predicates: { none: { predicate: { op: 'forall', list: 'd', holds: { op: 'not', args: [{ op: 'isPresent', args: [{ field: 'percent' }] }] } } } }, properties: { p: { followUp: { d: { op: 'map', set } }, holds } } })
		expect(outcome(set, { d }))
			.toEqual(['holds'])
		expect(check(definition({ predicate: 'none', run: 'followUp' }), { kind: 'property', property: 'p' }))
			.toMatchObject({ status: 'proved' })
		expect(check(definition({ predicate: 'none' }), { kind: 'property', property: 'p' }))
			.toMatchObject({ status: 'counterexample' })
	})
})
