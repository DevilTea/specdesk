// 接起幾份清單（格式版本 14）：清單公式的運算式是 `concat`，每一份是沒有 `first` 的 `collect`。隨機的對照在 list-formulas-comparison.unit.test.ts。
import type { ExpressionClaim, ExpressionMutantVector } from './index'
import type { ExpressionDefinition, ExpressionInputs, ExpressionOutputValue } from './types'
import { describe, expect, it } from 'vitest'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, assessExpressionMutants, checkExpression, checkExpressionShape, compareExpressionValue, defineExpression, evaluateExpression, evaluateExpressionProperty, expressionValueSchema, findExpressionBoundaryInputs, generateExpressionMutants, getExpressionDependencies, proveExpression, sampleExpression } from './index'

type Written = any
const field = (name: string, of?: string): Written => ({ field: name, ...(of === undefined ? {} : { of }) })
const noun = (name: string): Written => ({ noun: name })
const formula = (name: string): Written => ({ formula: name })
const int = (value: number): Written => ({ literal: { type: 'integer', value: String(value) } })
const is = (op: string, ...args: Written[]): Written => ({ op, args })
const collect = (list: unknown, more: object = {}): Written => ({ op: 'collect', list, ...more })
const concat = (...args: Written[]): Written => ({ op: 'concat', args })
const desc = (by: Written): Written => ({ by, direction: 'desc' })
const count = (list: unknown, where?: Written): Written => ({ op: 'count', list, ...(where ? { where } : {}) })
const sum = (list: unknown, of: Written): Written => ({ op: 'sum', list, of })

function defined(definition: Written) {
	const result = defineExpression(definition as ExpressionDefinition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
function problems(definition: Written): readonly string[] {
	return defineExpression(definition as ExpressionDefinition).diagnostics
		.map(({ code, path, message }) => `${code} ${path.join('/')}: ${message}`)
}
function plain(value: ExpressionOutputValue): Written {
	if (value.type === 'list')
		return value.items.map(plain)
	return value.type === 'record'
		? Object.fromEntries(Object.entries(value.fields)
				.map(([key, item]) => [key, plain(item)]))
		: 'value' in value ? value.value : null
}
/** 公式的值；求不出值時是診斷碼和位置。 */
function valueOf(definition: Written, inputs: Written, name = 'top'): Written {
	const result = evaluateExpression(defined(definition), inputs as ExpressionInputs)
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	const item = result.formulas[name]!
	return item.status === 'value' ? plain(item.value) : `${item.diagnostic.code} ${item.diagnostic.path.join('/')}`
}
const prove = (definition: Written, claim: Written) => proveExpression(defined(definition), claim as ExpressionClaim)

const digit = { type: 'integer', min: '0', max: '3' }
const fields = { id: digit, p: digit, t: { ...digit, optional: true } }
const nouns = {
	rows: { type: { type: 'list', maxItems: 3, identity: 'id', fields } },
	steps: { type: { type: 'list', maxItems: 3, ordered: true, fields } },
	n: { type: { type: 'integer', min: '-1', max: '5' } },
}
const row = (id: number, p: number, t?: number): Written => ({ id: String(id), p: String(p), ...(t === undefined ? {} : { t: String(t) }) })
const scores = { type: 'list', fields: { p: digit } }
const P = { record: { p: field('p') } }
const ps = (...values: number[]): Written => values.map(p => ({ p: String(p) }))
const integer = { type: 'integer' }
/** 一個清單公式 `top`；`more` 是其他的公式和 Predicate。 */
const top = (type: object, expression: Written, more: { formulas?: object, predicates?: object, properties?: object } = {}): Written => ({ nouns, formulas: { top: { type, expression }, ...more.formulas }, ...(more.predicates ? { predicates: more.predicates } : {}), ...(more.properties ? { properties: more.properties } : {}) })
const inputs = (more: object = {}): Written => ({ rows: [row(0, 1), row(1, 2)], steps: [row(3, 3), row(3, 0)], n: '1', ...more })

describe('the format', () => {
	const NOT_COLLECT = 'Each of the args of concat is one collect without first'
	const KEYS = 'Expected { op: "concat", args: [<collect without first>, ...] } with at least one of them'

	it('takes one or more collects without first', () => {
		const at = (...args: Written[]): readonly string[] => problems(top(scores, concat(...args)))
		const part = collect('rows', { of: P })
		expect(at(part))
			.toEqual([])
		expect(at(part, part, collect('steps', { of: P })))
			.toEqual([])
		expect(at())
			.toEqual([`SHAPE_INVALID formulas/top/expression: ${KEYS}`])
		expect(at(part, collect('rows', { first: true, orderBy: [{ by: field('id') }], of: P })))
			.toEqual([`SHAPE_INVALID formulas/top/expression/args/1: ${NOT_COLLECT}`])
		// 清單和另一個 `concat` 都要先寫成 `collect`。
		expect(at(formula('top'), concat(part), part))
			.toEqual([0, 1].map(index => `SHAPE_INVALID formulas/top/expression/args/${index}: ${NOT_COLLECT}`))
		expect(problems(top(scores, { ...concat(part), limit: int(1) })))
			.toEqual([`SHAPE_INVALID formulas/top/expression: ${KEYS}`])
		expect(problems(top(scores, { op: 'concat', args: part })))
			.toEqual([`SHAPE_INVALID formulas/top/expression: ${KEYS}`])
	})

	it('follows the rules of collect in every part', () => {
		expect(problems(top(scores, concat(collect('rows', { of: P, orderBy: [] }), collect('rows', { of: P, first: false }))))
			.map(problem => problem.split(':')[0]))
			.toEqual(['SHAPE_INVALID formulas/top/expression/args/0/orderBy', 'SHAPE_INVALID formulas/top/expression/args/1'])
	})

	it('is only the whole expression of a list formula', () => {
		const list = concat(collect('rows', { of: P }))
		for (const expression of [list, { op: 'coalesce', args: [list, int(1)] }, { op: 'count', arg: list }]) {
			expect(problems(top(integer, expression))[0])
				.toMatch(/^SHAPE_INVALID formulas\/top\/expression[^:]*: concat gives a list; it is only allowed as the whole expression of a formula whose type is a list$/)
		}
		expect(checkExpressionShape(list, 'expression').valid)
			.toBe(true)
		expect(checkExpressionShape(concat(int(1)), 'expression'))
			.toMatchObject({ valid: false, diagnostics: [{ code: 'SHAPE_INVALID', path: ['args', 0] }] })
	})
})

describe('the types', () => {
	it('fits every part in the declared fields, and says which part does not', () => {
		expect(problems(top(scores, concat(collect('rows', { of: P }), collect('rows', { of: { record: {} } }), collect('rows', { of: field('p') }))))
			.map(problem => problem.split(':')[0]))
			.toEqual(['TYPE_MISMATCH formulas/top/expression/args/1', 'TYPE_MISMATCH formulas/top/expression/args/2/of'])
		expect(problems(top(scores, concat(collect('rows', { of: P }), collect('rows', { of: P, limit: int(1) }))))
			.map(problem => problem.split(':')[0]))
			.toEqual(['TYPE_MISMATCH formulas/top/expression/args/1/limit'])
	})

	it('declares an order only when every part has one', () => {
		const ordered = { ...scores, ordered: true }
		expect(problems(top(ordered, concat(collect('steps', { of: P }), collect('rows', { of: P, orderBy: [{ by: field('p') }] })))))
			.toEqual([])
		expect(problems(top(ordered, concat(collect('steps', { of: P }), collect('rows', { of: P })))))
			.toEqual([expect.stringMatching(/^TYPE_MISMATCH formulas\/top\/expression\/args\/1: The type declares "ordered": true, but the order of the items of rows/)])
	})

	it('takes a ref in every part only from where it is known to point at an item', () => {
		const teams = { type: { type: 'list', maxItems: 2, identity: 'code', fields: { code: digit } } }
		const type = { type: 'list', fields: { team: { type: 'ref', list: 'teams' } } }
		const part = (list: string, of: string): Written => collect(list, { of: { record: { team: field(of) } } })
		expect(problems({ nouns: { ...nouns, teams }, formulas: { top: { type, expression: concat(part('teams', 'code'), part('rows', 'p')) } } })
			.map(problem => problem.split(':')[0]))
			.toEqual(['TYPE_MISMATCH formulas/top/type/fields/team'])
	})

	it('cannot read itself', () => {
		expect(problems(top(scores, concat(collect('rows', { of: P }), collect(formula('top')))))[0])
			.toMatch(/^REFERENCE_CYCLE/)
	})
})

describe('the value', () => {
	const ordered = { ...scores, ordered: true }

	it('is every part after the one before it, each in its own order', () => {
		const part = collect('rows', { of: P, orderBy: [desc(field('p'))] })
		expect(valueOf(top(ordered, concat(part, collect('steps', { of: P }))), inputs()))
			.toEqual(ps(2, 1, 3, 0))
		expect(valueOf(top(ordered, concat(collect('steps', { of: P }), part)), inputs()))
			.toEqual(ps(3, 0, 2, 1))
		// 同樣的一筆出現兩次就是兩筆。
		expect(valueOf(top(ordered, concat(part, part)), inputs()))
			.toEqual(ps(2, 1, 2, 1))
		expect(valueOf(top(ordered, concat(part, { ...part, limit: int(1) }, collect('steps', { of: P, where: is('eq', field('p'), int(0)) }))), inputs()))
			.toEqual(ps(2, 1, 2, 0))
	})

	it('ties only inside one part', () => {
		const by = (list: string, more: object = {}): Written => collect(list, { orderBy: [{ by: int(0) }], of: P, ...more })
		// 兩份之間先後是固定的。
		expect(valueOf(top(ordered, concat(by('rows', { where: is('eq', field('id'), int(0)) }), by('rows', { where: is('eq', field('id'), int(1)) }))), inputs()))
			.toEqual(ps(1, 2))
		expect(valueOf(top(ordered, concat(by('steps'), by('rows'))), inputs()))
			.toBe('ORDER_TIED formulas/top/expression/args/1')
		expect(valueOf(top(scores, concat(by('steps'), by('rows', { limit: int(1) }))), inputs()))
			.toBe('ORDER_TIED formulas/top/expression/args/1')
	})

	it('cannot be found when one part cannot, whatever the other parts are', () => {
		const t = { record: { p: field('t') } }
		const definition = top(scores, concat(collect('steps', { of: P, limit: noun('n') }), collect('rows', { of: { record: { p: is('add', field('t'), int(0)) } } })))
		expect(valueOf(definition, inputs()))
			.toBe('VALUE_ABSENT formulas/top/expression/args/1/of/record/p/args/0')
		expect(valueOf(definition, inputs({ rows: [], n: '-1' })))
			.toBe('RESULT_OUT_OF_RANGE formulas/top/expression/args/0/limit')
		// 好幾份求不出值時，原因照固定的順序。
		expect(valueOf(definition, inputs({ n: '-1' })))
			.toBe('VALUE_ABSENT formulas/top/expression/args/1/of/record/p/args/0')
		expect(valueOf(top(scores, concat(collect('rows', { of: P }), collect('rows', { of: t }))), inputs()))
			.toMatch(/^VALUE_ABSENT/)
	})

	it('has to fit its own type as a whole: the identity and maxItems', () => {
		const ids = (list: string, more: object = {}): Written => collect(list, { of: { record: { id: field('id') } }, ...more })
		const type = { type: 'list', identity: 'id', fields: { id: digit } }
		expect(valueOf(top(type, concat(ids('rows'), ids('rows'))), inputs()))
			.toBe('RESULT_OUT_OF_RANGE formulas/top')
		expect(valueOf(top(type, concat(ids('rows'), ids('steps'))), inputs()))
			.toBe('RESULT_OUT_OF_RANGE formulas/top')
		expect(valueOf(top(type, concat(ids('rows'), ids('steps', { limit: int(1) }))), inputs()))
			.toEqual([{ id: '0' }, { id: '1' }, { id: '3' }])
		const size = (maxItems: number): Written => valueOf(top({ ...scores, maxItems }, concat(collect('rows', { of: P }), collect('steps', { of: P }))), inputs())
		expect(size(3))
			.toBe('RESULT_OUT_OF_RANGE formulas/top')
		expect(size(4))
			.toHaveLength(4)
	})

	it('reads lists inside a record, and says which part had none', () => {
		const order = { type: { type: 'record', fields: { a: { ...scores, maxItems: 2 }, b: { ...scores, maxItems: 2, optional: true } } } }
		const definition = { nouns: { order }, formulas: { top: { type: scores, expression: concat(...['a', 'b'].map(key => collect({ noun: 'order', follow: [key] }, { of: P }))) } } }
		expect(valueOf(definition, { order: { a: ps(1), b: ps(2) } }))
			.toEqual(ps(1, 2))
		expect(valueOf(definition, { order: { a: ps(1) } }))
			.toMatch(/^VALUE_ABSENT formulas\/top\/expression\/args\/1/)
		expect(prove(definition, { kind: 'given', formula: 'top' }))
			.toMatchObject({ status: 'counterexample', inputs: { order: { a: [] } } })
	})

	it('is read like any other list formula', () => {
		const definition = top(ordered, concat(collect('rows', { of: P, orderBy: [desc(field('p'))] }), collect('steps', { of: P })), {
			formulas: {
				size: { type: integer, expression: count(formula('top')) },
				total: { type: integer, expression: sum(formula('top'), field('p')) },
				places: { type: integer, expression: { op: 'sum', list: formula('top'), as: 'i', of: { position: 'i' }, where: is('gte', field('p', 'i'), int(2)) } },
				head: { type: { ...integer, optional: true }, expression: collect(formula('top'), { first: true, of: field('p') }) },
				next: { type: ordered, expression: concat(collect(formula('top'), { as: 'i', where: is('gt', { position: 'i' }, int(2)) }), collect(formula('top'), { limit: int(1) })) },
			},
		})
		expect(['size', 'total', 'places', 'head', 'next'].map(name => valueOf(definition, inputs(), name)))
			.toEqual(['4', '6', '4', '2', ps(3, 0, 2)])
		expect(getExpressionDependencies(defined(definition))!.formulas.next)
			.toMatchObject({ nouns: [], formulas: ['top'], transitiveNouns: ['rows', 'steps'], transitiveFormulas: ['top'] })
	})

	it('has the JSON schema of its type, and is compared with the values that were expected', () => {
		const type = { ...scores, maxItems: 4 }
		expect(expressionValueSchema(type as Written))
			.toMatchObject({ valid: true, schema: { type: 'array', maxItems: 4 } })
		const compare = (more: object, ...values: number[]) => {
			const handle = defined(top({ ...type, ...more }, concat(collect('steps', { of: P }), collect('steps', { of: P, limit: int(1) }))))
			return compareExpressionValue(handle, 'top', (evaluateExpression(handle, inputs()) as Written).formulas.top.value, ps(...values))
		}
		expect([compare({}, 3, 0, 3), compare({}, 3, 3, 0), compare({}, 3, 0), compare({ ordered: true }, 3, 3, 0)])
			.toEqual(['same', 'unordered', 'different', 'different'])
	})
})

describe('the proofs', () => {
	const ids = { type: 'list', identity: 'id', fields: { id: digit, p: digit } }
	const high = is('gte', field('p'), int(2))
	const split = concat(collect('rows', { where: high, of: { record: { id: field('id'), p: field('p') } } }), collect('rows', { where: is('not', high), of: { record: { id: field('id'), p: field('p') } } }))

	it('keep identities apart across the parts, with three items in each', () => {
		expect(prove(top(ids, split), { kind: 'defined', formula: 'top' }))
			.toEqual({ status: 'proved', method: 'linear' })
		const overlapping = concat(split.args[0], { ...split.args[1], where: is('lte', field('p'), int(2)) })
		expect(prove(top(ids, overlapping), { kind: 'range', formula: 'top' }).status)
			.toBe('counterexample')
		// 沒有識別欄位時，同樣的一筆可以出現兩次。
		expect(prove(top(scores, concat(collect('rows', { of: P }), collect('rows', { of: P }))), { kind: 'defined', formula: 'top' }))
			.toEqual({ status: 'proved', method: 'interval' })
	})

	it('count the items of every part against maxItems', () => {
		const at = (maxItems: number, ...limits: number[]) => prove(top({ ...scores, maxItems }, concat(...limits.map(limit => collect('steps', { of: P, limit: int(limit) })))), { kind: 'range', formula: 'top' })
		expect(at(3, 1, 2))
			.toEqual({ status: 'proved', method: 'interval' })
		expect(at(2, 1, 2).status)
			.toBe('counterexample')
	})

	it('do not call certain what goes wrong in one part only', () => {
		const fine = collect('rows', { of: P })
		const both = (type: object, other: Written, claim: Written, more: object = {}): readonly string[] => [concat(fine, other), concat(other, fine)].map(expression => prove(top(type, expression, more), claim).status)
		// 只有一份超出範圍。
		expect(both(scores, collect('rows', { of: { record: { p: is('add', field('p'), int(1)) } } }), { kind: 'range', formula: 'top' }))
			.toEqual(['counterexample', 'counterexample'])
		// 只有一份的欄位可能沒有值，或只有一份的 `onlyIf` 可能不成立。
		const kinds = { type: 'enum', values: ['a', 'b'] }
		const kind = (value: string): Written => ({ literal: { type: 'enum', value } })
		const tagged = (kinded: Written, t: Written): Written => collect('rows', { of: { record: { kind: kinded, t } } })
		const only = { type: 'list', fields: { kind: kinds, t: { ...digit, onlyIf: { kind: ['a'] } } } }
		const either = { op: 'if', condition: is('eq', field('p'), int(0)), then: kind('a'), else: kind('b') }
		const [kept, broken] = [tagged(kind('a'), field('p')), tagged(either, field('p'))]
		expect([concat(kept, kept), concat(kept, broken), concat(broken, kept)].map(expression => prove(top(only, expression), { kind: 'range', formula: 'top' }).status))
			.toEqual(['proved', 'counterexample', 'counterexample'])
		const loose = { type: 'list', fields: { kind: kinds, t: { ...digit, optional: true } } }
		const total = { formulas: { total: { type: integer, expression: sum(formula('top'), field('t')) } } }
		const [always, sometimes] = [tagged(kind('a'), field('p')), tagged(kind('a'), field('t'))]
		expect([concat(always, always), concat(always, sometimes), concat(sometimes, always)].map(expression => prove(top(loose, expression, total), { kind: 'given', formula: 'total' }).status))
			.toEqual(['proved', 'counterexample', 'counterexample'])
	})

	it('do not take the whole list for sorted because its first part is', () => {
		const ends = (direction: string, op: string) => prove(top(ids, split, {
			formulas: { end: { type: ids, expression: collect(formula('top'), { orderBy: [{ by: field('id'), direction }], limit: int(1) }) } },
			predicates: { ends: { predicate: { op: 'forall', list: formula('end'), as: 'k', holds: { op: 'forall', list: 'rows', as: 'r', holds: is(op, field('id', 'k'), field('id', 'r')) } } } },
		}), { kind: 'always', predicate: 'ends' }).status
		expect([ends('asc', 'lte'), ends('asc', 'gte'), ends('desc', 'gte'), ends('desc', 'lte')])
			.toEqual(['proved', 'counterexample', 'proved', 'counterexample'])
	})

	it('read the order of a list that only one part cuts', () => {
		const queue = { type: { type: 'list', maxItems: 2, identity: 'id', ordered: true, fields: { id: digit } } }
		const tagged = (tag: number, more: object = {}): Written => collect('queue', { of: { record: { id: field('id'), tag: int(tag) } }, ...more })
		const first = { op: 'forall', list: formula('top'), as: 'k', holds: is('any', is('eq', field('tag', 'k'), int(0)), { op: 'forall', list: 'queue', as: 'q', holds: is('lte', field('id', 'k'), field('id', 'q')) }) }
		const least = (more: object) => prove({ nouns: { queue }, formulas: { top: { type: { type: 'list', fields: { id: digit, tag: digit } }, expression: concat(tagged(0), tagged(1, { limit: int(1), ...more })) } }, predicates: { least: { predicate: first } } }, { kind: 'always', predicate: 'least' }).status
		// 排在最前面的不一定是編號最小的，除非照編號排。
		expect([least({}), least({ orderBy: [{ by: field('id') }] })])
			.toEqual(['counterexample', 'proved'])
	})

	it('know the order and the positions in the whole list', () => {
		const definition = top({ ...scores, ordered: true }, concat(collect('rows', { of: P, orderBy: [desc(field('p'))], where: high }), collect('rows', { of: P, orderBy: [desc(field('p'))], where: is('not', high) })), { predicates: Object.fromEntries((['gte', 'lte'] as const).map(op => [op, { predicate: { op: 'forall', list: formula('top'), as: 'a', holds: { op: 'forall', list: formula('top'), as: 'b', holds: is('any', is('gte', { position: 'a' }, { position: 'b' }), is(op, field('p', 'a'), field('p', 'b'))) } } }])) })
		expect(['gte', 'lte'].map(predicate => prove(definition, { kind: 'always', predicate }).status))
			.toEqual(['proved', 'counterexample'])
	})

	it('add up the items of parts that have different scales', () => {
		const money = (scale: number): Written => ({ type: 'money', currency: 'TWD', scale, min: '0', max: '9' })
		const list = (name: string, scale: number): Written => ({ [name]: { type: { type: 'list', maxItems: 2, fields: { v: money(scale) } } } })
		const total = { nouns: { ...list('whole', 0), ...list('cents', 2) }, formulas: {
			top: { type: { type: 'list', fields: { v: money(2) } }, expression: concat(collect('cents'), collect('whole')) },
			total: { type: { ...money(2), max: '99' }, expression: sum(formula('top'), field('v')) },
			apart: { type: { ...money(2), max: '99' }, expression: is('add', sum('whole', field('v')), sum('cents', field('v'))) },
		}, predicates: { same: { predicate: is('eq', formula('total'), formula('apart')) } } }
		expect(prove(total, { kind: 'always', predicate: 'same' }).status)
			.toBe('proved')
		const reversed = { ...total, formulas: { ...total.formulas, top: { ...total.formulas.top, expression: concat(...[...total.formulas.top.expression.args].reverse()) } } }
		expect(prove(reversed, { kind: 'always', predicate: 'same' }).status)
			.toBe('proved')
	})

	it('do not take inputs that repeat an identity across the parts for impossible', () => {
		// 兩份有同樣的識別值時求不出值；照識別欄位取第一筆會選到兩筆，限制不能因此無解。
		const first = { type: { ...integer, optional: true }, expression: collect(formula('top'), { orderBy: [{ by: field('id') }], first: true, of: field('p') }) }
		const again = { type: ids, expression: collect(formula('top')) }
		const twice = top(ids, concat(collect('rows', { of: { record: { id: field('id'), p: field('p') } } }), collect('steps', { of: { record: { id: field('id'), p: field('p') } } })), { formulas: { first, again, chained: { ...first, expression: { ...first.expression, list: formula('again') } } } })
		for (const name of ['first', 'chained']) {
			expect(prove(twice, { kind: 'defined', formula: name }).status, name)
				.toBe('counterexample')
			expect(prove({ ...twice, predicates: { never: { predicate: is('gte', is('coalesce', formula(name), int(0)), int(0)) } } }, { kind: 'defined', predicate: 'never' }).status, name)
				.toBe('counterexample')
		}
		expect(prove(top(ids, split, { formulas: { first } }), { kind: 'defined', formula: 'first' }).status)
			.toBe('proved')
	})

	it('ask what a definition reads by itself with own', () => {
		const total = { type: integer, expression: sum(formula('top'), field('p')) }
		const absent = top(scores, concat(collect('rows', { of: P }), collect('rows', { of: { record: { p: field('t') } } })), { formulas: { total } })
		expect([{ formula: 'total' }, { formula: 'total', own: true }, { formula: 'top', own: true }].map(claim => prove(absent, { kind: 'given', ...claim }).status))
			.toEqual(['counterexample', 'proved', 'counterexample'])
		const tied = top(scores, concat(collect('rows', { of: P }), collect('rows', { of: P, orderBy: [{ by: int(0) }], limit: int(1) })), { formulas: { total } })
		expect([{ formula: 'total' }, { formula: 'total', own: true }, { formula: 'top', own: true }].map(claim => prove(tied, { kind: 'settled', ...claim }).status))
			.toEqual(['counterexample', 'proved', 'counterexample'])
	})

	it('read the changed inputs of every part with run', () => {
		const property = (list: string): Written => top({ ...scores, ordered: true }, concat(collect('rows', { of: P, orderBy: [{ by: field('id') }] }), collect('steps', { of: P })), { properties: { same: { followUp: { [list]: { op: 'map', set: { t: int(0) } } }, holds: is('eq', formula('top'), { formula: 'top', run: 'followUp' }) }, changed: { followUp: { [list]: { op: 'map', set: { p: int(0) } } }, holds: is('eq', formula('top'), { formula: 'top', run: 'followUp' }) } } })
		for (const list of ['rows', 'steps']) {
			expect(prove(property(list), { kind: 'property', property: 'same' }).status, list)
				.toBe('proved')
			expect(prove(property(list), { kind: 'property', property: 'changed' }).status, list)
				.toBe('counterexample')
			expect(evaluateExpressionProperty(defined(property(list)), 'changed', inputs()))
				.toMatchObject({ outcome: 'violated' })
		}
	})
})

describe('the analyses', () => {
	const part = (literal: number): Written => collect('rows', { where: is('gte', field('p'), int(literal)), orderBy: [desc(field('p')), { by: field('id') }], limit: int(2), of: { record: { p: { op: 'if', condition: is('gt', field('p'), int(2)), then: int(3), else: field('p') } } } })
	const definition = top(scores, concat(part(1), part(2)))

	it('reach the branches and boundaries of every part', () => {
		const branches = analyzeExpressionBranches(defined(definition))
		expect(branches.success && branches.branches.map(({ path, branch, status }) => `${path.slice(3)
			.join('/')} ${branch} ${status}`))
			.toEqual([0, 1].flatMap(index => ['then', 'else'].map(branch => `args/${index}/of/record/p ${branch} reached`)))
		const path = ['formulas', 'top', 'expression', 'args', 1, 'where']
		const found = findExpressionBoundaryInputs(defined(definition), ([-1, 0] as const).map(step => ({ path, step })))
		expect(found.success && found.points.map(({ status }) => status))
			.toEqual(['found', 'found'])
	})

	it('change every part the way a single collect is changed, and nothing else', () => {
		const changes = (expression: Written): readonly string[] => {
			const result = generateExpressionMutants(defined(top(scores, expression)))
			return result.success
				? result.mutants.map(({ change, path }) => `${path.slice(3)
						.join('/')} ${change}`)
				: []
		}
		expect(changes(concat(part(1), part(2))))
			.toEqual([0, 1].flatMap(index => changes(part(index + 1))
				.map(change => `args/${index}/${change}`)))
	})

	it('tell mutants apart, and prove the ones that are the same', () => {
		const small = { ...definition, nouns: { ...nouns, rows: { type: { ...nouns.rows.type, maxItems: 2 } } } }
		const verdicts = (vectors: readonly ExpressionMutantVector[]) => {
			const result = assessExpressionMutants(defined(small), vectors)
			return new Map((result as Extract<typeof result, { success: true }>).results.map(({ mutant, verdict }) => [`${mutant.path.slice(4)
				.join('/')} ${mutant.change}`, verdict]))
		}
		const items = { rows: [row(0, 1), row(1, 2)] } as ExpressionInputs
		// 第一份的 `where` 只差在 `p` 是 0 的那一筆，第二份的差在 `p` 是 1 的那一筆。
		const known = verdicts([{ inputs: items, formulas: { top: ps(2, 1, 2) } }])
		expect(['0/where where', '1/where where', '0/limit decrease', '1/limit decrease'].map(key => known.get(key)))
			.toEqual(['survived', 'killed', 'killed', 'survived'])
		// 清單最多兩筆，`limit` 切不到；拿掉平手時的那一層沒有差別。
		expect(known.get('0/orderBy/1 orderKey'))
			.toBe('equivalent')
	})

	it('sample ties in what every part reads', () => {
		// 六層排序都相同才並列，不特別抄前一筆的話抽不到。
		const wide = { type: 'integer', min: '0', max: '1000000' }
		const keys = ['a', 'b', 'c', 'd', 'e', 'f']
		const all = Object.fromEntries(['id', ...keys].map(key => [key, wide]))
		const list = { type: { type: 'list', maxItems: 4, fields: all } }
		const none = collect('empty', { limit: int(0), orderBy: [{ by: field('id') }] })
		for (const parts of [[none, collect('full')], [collect('full'), none]]) {
			const definition = defined({ nouns: { empty: list, full: list }, formulas: { top: { type: { type: 'list', fields: all }, expression: concat(...parts) }, best: { type: { ...wide, optional: true }, expression: collect(formula('top'), { orderBy: keys.map(key => ({ by: field(key) })), first: true, of: field('id') }) } } })
			expect(sampleExpression(definition, { kind: 'settled', formula: 'best' }, { samples: 40 }).status)
				.toBe('counterexample')
		}
	})

	it('do not promise a direction for what any part reads', () => {
		const limited = concat(collect('rows', { of: P }), collect('steps', { of: P, limit: noun('n') }))
		const definition = top(scores, limited, { formulas: { both: { type: integer, expression: is('add', sum(formula('top'), field('p')), noun('n')) } } })
		expect(analyzeExpressionMonotonicity(defined(definition)))
			.toEqual({ success: true, monotonic: [] })
	})
})

describe('what a batch leaves behind', () => {
	// 移除被取代的，再加上這一批裡有寫鍵的；寫入之後鍵不分大小寫都不同才成立。
	const text = { type: 'text' }
	const batch = (cap?: number): Written => {
		const list = (key: object): Written => ({ type: { type: 'list', identity: 'id', ...(cap === undefined ? {} : { maxItems: cap }), fields: { id: text, key } } })
		const folded = (of: string): Written => ({ op: 'foldCase', arg: field('key', of), letters: 'ascii' })
		const once = (same: Written): Written => ({ predicate: { op: 'forall', list: formula('after'), as: 'a', holds: is('eq', { op: 'count', list: formula('after'), as: 'b', where: same }, int(1)) } })
		return {
			nouns: { definitions: list(text), writes: list({ ...text, optional: true }) },
			formulas: { after: { type: { type: 'list', identity: 'id', fields: { id: text, key: text } }, expression: concat(
				collect('definitions', { as: 'd', where: is('not', { op: 'exists', list: 'writes', as: 'w', holds: is('eq', field('id', 'w'), field('id', 'd')) }) }),
				collect('writes', { as: 'w', where: is('isPresent', field('key', 'w')) }),
			) } },
			predicates: { names: once(is('eq', folded('b'), folded('a'))), ids: once(is('eq', field('id', 'b'), field('id', 'a'))) },
		}
	}

	it('is evaluated', () => {
		const at = (definitions: Written, writes: Written) => {
			const result = evaluateExpression(defined(batch()), { definitions, writes }) as Written
			return [plain(result.formulas.after.value), result.predicates.names.value]
		}
		const old = [{ id: 'd1', key: 'orderId' }]
		expect(at(old, [{ id: 'd1' }, { id: 'd2', key: 'orderID' }]))
			.toEqual([[{ id: 'd2', key: 'orderID' }], true])
		expect(at(old, [{ id: 'd1', key: 'legacyId' }, { id: 'd2', key: 'orderID' }]))
			.toEqual([[{ id: 'd1', key: 'legacyId' }, { id: 'd2', key: 'orderID' }], true])
		expect(at([], [{ id: 'd1', key: 'orderId' }, { id: 'd2', key: 'orderID' }])[1])
			.toBe(false)
	})

	it('never repeats an identity: proved with three items in each list, and checked up to three without a limit', () => {
		expect(prove(batch(3), { kind: 'defined', formula: 'after' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(prove(batch(3), { kind: 'always', predicate: 'ids' }))
			.toEqual({ status: 'proved', method: 'linear' })
		expect(prove(batch(3), { kind: 'always', predicate: 'names' }).status)
			.toBe('counterexample')
		const checked = checkExpression(defined(batch()), { kind: 'defined', formula: 'after' }) as Written
		expect(checked.bounded.size)
			.toBeGreaterThanOrEqual(3)
	})
})
