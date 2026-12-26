// 清單公式（補格式組 2c-2，logic-extension.md §3.2）：型別是 list 的公式，運算式是沒有 `first` 的 `collect`。隨機的對照在 list-formulas-comparison.unit.test.ts。
import type { ExpressionClaim, ExpressionMutantVector } from './index'
import type { ExpressionDefinition, ExpressionInputs, ExpressionOutputValue } from './types'
import { describe, expect, it } from 'vitest'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, analyzeExpressionRanges, assessExpressionMutants, checkExpression, compareExpressionValue, defineExpression, evaluateExpression, evaluateExpressionProperty, expressionValueSchema, findExpressionBoundaryInputs, generateExpressionMutants, getExpressionDependencies, proveExpression } from './index'

type Written = any
const field = (name: string, of?: string): Written => ({ field: name, ...(of === undefined ? {} : { of }) })
const noun = (name: string): Written => ({ noun: name })
const formula = (name: string): Written => ({ formula: name })
const int = (value: number): Written => ({ literal: { type: 'integer', value: String(value) } })
const is = (op: string, ...args: Written[]): Written => ({ op, args })
const collect = (list: unknown, more: object = {}): Written => ({ op: 'collect', list, ...more })
const desc = (by: Written): Written => ({ by, direction: 'desc' })
const count = (list: unknown, where?: Written): Written => ({ op: 'count', list, ...(where ? { where } : {}) })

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
const rows = { type: 'list', maxItems: 4, identity: 'id', fields }
const plainRows = { type: 'list', maxItems: 3, fields }
const steps = { ...plainRows, ordered: true }
const nouns = { rows: { type: rows }, plain: { type: plainRows }, steps: { type: steps }, n: { type: { type: 'integer', min: '-1', max: '5' } } }
const row = (id: number, p: number, t?: number): Written => ({ id: String(id), p: String(p), ...(t === undefined ? {} : { t: String(t) }) })
const scores = { type: 'list', fields: { p: digit } }
const P = { record: { p: field('p') } }
/** 一個清單公式 `top`；`more` 是其他的公式和 Predicate。 */
const top = (type: object, expression: Written, more: { formulas?: object, predicates?: object, properties?: object } = {}): Written => ({ nouns, formulas: { top: { type, expression }, ...more.formulas }, ...(more.predicates ? { predicates: more.predicates } : {}), ...(more.properties ? { properties: more.properties } : {}) })
const integer = { type: 'integer' }

describe('the format', () => {
	it('gives a list only as the whole expression of a formula with a list type', () => {
		expect(problems(top(scores, collect('rows', { of: P }))))
			.toEqual([])
		expect(problems(top(scores, { op: 'if', condition: is('eq', int(1), int(1)), then: collect('rows', { of: P }), else: collect('rows', { of: P }) })))
			.toEqual(['SHAPE_INVALID formulas/top/expression: The expression of a list formula is one collect without first, or a concat of them'])
		expect(problems(top(scores, collect('rows', { first: true, orderBy: [{ by: field('id') }], of: P }))))
			.toEqual(['SHAPE_INVALID formulas/top/expression: The expression of a list formula is one collect without first, or a concat of them'])
		for (const expression of [collect('rows'), { op: 'coalesce', args: [collect('rows'), int(1)] }, { op: 'count', arg: collect('rows') }]) {
			expect(problems(top(integer, expression))[0])
				.toMatch(/^SHAPE_INVALID formulas\/top\/expression[^:]*: collect without first gives a list; it is only allowed as the whole expression of a formula whose type is a list/)
		}
		expect(problems(top(scores, collect('rows', { first: true, limit: int(1), of: P })))[0])
			.toMatch(/^SHAPE_INVALID formulas\/top\/expression/)
	})

	it('has the shape of a list noun as its type', () => {
		const pass = (type: object): readonly string[] => problems(top(type, collect('steps')))
		expect(pass({ ...steps, identity: 'id', maxItems: 2 }))
			.toEqual([])
		expect(pass({ ...steps, optional: true })[0])
			.toMatch(/^SHAPE_INVALID formulas\/top\/type/)
		expect(pass({ ...steps, identity: 't' })[0])
			.toMatch(/formulas\/top\/type/)
	})

	it('reads a list formula as { formula }, and nothing else', () => {
		const read = (list: Written) => problems(top(scores, collect('rows', { of: P }), { formulas: { size: { type: integer, expression: count(list) } } }))
		expect(read(formula('top')))
			.toEqual([])
		expect(read('top')[0])
			.toMatch(/^UNKNOWN_NOUN formulas\/size\/expression\/list/)
		expect(read(formula('other')))
			.toEqual(['UNKNOWN_FORMULA formulas/size/expression/list: Unknown formula "other"'])
		expect(read({ formula: 'top', follow: ['p'] })[0])
			.toMatch(/^SHAPE_INVALID formulas\/size\/expression\/list/)
		expect(problems(top(integer, int(1), { formulas: { size: { type: integer, expression: count(formula('top')) } } })))
			.toEqual(['TYPE_MISMATCH formulas/size/expression/list: top is not a list'])
	})
})

describe('the types', () => {
	it('keeps a number of items only when there is an order', () => {
		const at = (list: Written, more: object) => problems(top(scores, collect(list, { of: P, ...more })))
		expect(at('steps', { limit: int(2) }))
			.toEqual([])
		expect(at('rows', { limit: int(2), orderBy: [{ by: field('p') }] }))
			.toEqual([])
		expect(at('rows', { limit: int(2) })[0])
			.toMatch(/^TYPE_MISMATCH formulas\/top\/expression\/limit: The order of the items of rows is not part of its value/)
		expect(at('steps', { limit: int(-1) }))
			.toEqual(['TYPE_MISMATCH formulas/top/expression/limit: limit is how many items to keep; it cannot be negative'])
		expect(at('steps', { limit: { literal: { type: 'decimal', value: '1.5' } } })[0])
			.toMatch(/^TYPE_MISMATCH formulas\/top\/expression\/limit: limit is how many items to keep, an integer without a unit/)
		// 在清單外面求，讀不到那一筆。
		expect(at('steps', { limit: field('p') })[0])
			.toMatch(/^FIELD_OUTSIDE_LIST formulas\/top\/expression\/limit/)
		expect(at('steps', { limit: count('rows') }))
			.toEqual([])
	})

	it('declares an order only when the result has one', () => {
		const ordered = { ...scores, ordered: true }
		expect(problems(top(ordered, collect('steps', { of: P }))))
			.toEqual([])
		expect(problems(top(ordered, collect('rows', { of: P, orderBy: [{ by: field('p') }] }))))
			.toEqual([])
		expect(problems(top(ordered, collect('rows', { of: P })))[0])
			.toMatch(/^TYPE_MISMATCH formulas\/top: The type declares "ordered": true/)
	})

	it('gives position only to a list formula with an order', () => {
		const read = (ordered: object) => problems(top({ ...scores, ...ordered }, collect('steps', { of: P }), { formulas: { last: { type: integer, expression: { op: 'sum', list: formula('top'), as: 'i', of: { position: 'i' } } } } }))
		expect(read({ ordered: true }))
			.toEqual([])
		expect(read({})[0])
			.toMatch(/^TYPE_MISMATCH formulas\/last\/expression\/of/)
	})

	it('fits every item in the declared fields', () => {
		expect(problems(top(scores, collect('rows', { of: field('p') })))[0])
			.toMatch(/^TYPE_MISMATCH formulas\/top\/expression\/of: Each item of a list is a record/)
		expect(problems(top(scores, collect('rows', { of: { record: { q: field('p') } } })))[0])
			.toMatch(/^UNKNOWN_FIELD formulas\/top/)
		expect(problems(top({ type: 'list', fields: { p: { type: 'text' } } }, collect('rows', { of: P })))[0])
			.toMatch(/^TYPE_MISMATCH formulas\/top/)
		const inside = { nouns: { groups: { type: { type: 'list', fields: { p: digit, members: { type: 'list', fields: { q: digit } } } } } } }
		expect(problems({ ...inside, formulas: { top: { type: inside.nouns.groups.type, expression: collect('groups') } } })[0])
			.toMatch(/^TYPE_MISMATCH formulas\/top/)
		// 裡面的清單還是讀得到。
		expect(problems({ ...inside, formulas: { top: { type: { type: 'list', fields: { p: integer } }, expression: collect('groups', { as: 'g', of: { record: { p: count(field('members', 'g')) } } }) } } }))
			.toEqual([])
	})

	it('takes a ref only from where it is known to point at an item', () => {
		const from = (type: Written, of: Written, list = 'people') => problems({ nouns: { teams: { type: { type: 'list', identity: 'code', fields: { code: digit, w: digit } } }, people: { type: { type: 'list', fields: { p: digit, team: { type: 'ref', list: 'teams' } } } } }, formulas: { top: { type: { type: 'list', fields: { team: type } }, expression: collect(list, { of: { record: { team: of } } }) } } })
		const ref = { type: 'ref', list: 'teams' }
		expect(from(ref, field('team')))
			.toEqual([])
		expect(from(ref, field('code'), 'teams'))
			.toEqual([])
		expect(from(digit, field('team')))
			.toEqual([])
		expect(from(ref, field('p'))[0])
			.toMatch(/^TYPE_MISMATCH formulas\/top/)
		expect(from(ref, field('w'), 'teams')[0])
			.toMatch(/^TYPE_MISMATCH formulas\/top/)
	})

	it('is compared as a whole only with eq and neq, with a list of the same type', () => {
		const read = (predicate: Written) => problems({ ...top(steps, collect('steps')), predicates: { q: { predicate } } })
		expect(read(is('eq', formula('top'), noun('steps'))))
			.toEqual([])
		expect(read(is('neq', formula('top'), noun('plain')))[0])
			.toMatch(/^TYPE_MISMATCH predicates\/q\/predicate: Cannot compare two lists of different types/)
		for (const predicate of [is('lt', formula('top'), noun('steps')), is('isPresent', formula('top')), is('eq', { op: 'coalesce', args: [formula('top'), noun('steps')] }, noun('steps'))]) {
			expect(read(predicate)[0])
				.toMatch(/^TYPE_MISMATCH predicates\/q\/predicate/)
		}
	})

	it('cannot depend on itself', () => {
		expect(problems({ nouns, formulas: { a: { type: scores, expression: collect(formula('b')) }, b: { type: scores, expression: collect(formula('a')) } } })
			.map(message => message.split(' ')[0]))
			.toContain('REFERENCE_CYCLE')
	})
})

describe('the value', () => {
	const sorted = (limit: Written, of: Written = P): Written => top({ type: 'list', fields: { p: digit, ...(of.record.id ? { id: digit } : {}) } }, collect('rows', { orderBy: [desc(field('p'))], limit, of }))
	const input = (n: number): Written => ({ rows: [row(0, 1), row(1, 3), row(2, 1), row(3, 0)], plain: [], steps: [], n: String(n) })

	it('is the items that pass where, in order, up to limit', () => {
		expect(valueOf(top(rows, collect('rows')), input(0)))
			.toMatchObject([{ id: '0' }, { id: '1' }, { id: '2' }, { id: '3' }])
		expect(valueOf(top(scores, collect('rows', { where: is('gte', field('p'), int(1)), orderBy: [desc(field('p'))], of: P })), input(0)))
			.toEqual([{ p: '3' }, { p: '1' }, { p: '1' }])
		expect([0, 1, 4, 5].map(n => valueOf(sorted(noun('n')), input(n))))
			.toEqual([[], [{ p: '3' }], [{ p: '3' }, { p: '1' }, { p: '1' }, { p: '0' }], [{ p: '3' }, { p: '1' }, { p: '1' }, { p: '0' }]])
	})

	it('cannot be found with a negative limit, or a limit without a value', () => {
		expect(valueOf(sorted(noun('n')), input(-1)))
			.toBe('RESULT_OUT_OF_RANGE formulas/top/expression/limit')
		// 一筆都沒有時也一樣。
		expect(valueOf(sorted(noun('n')), { ...input(-1), rows: [] }))
			.toBe('RESULT_OUT_OF_RANGE formulas/top/expression/limit')
		expect(valueOf(sorted(collect('steps', { first: true, of: field('p') })), input(0)))
			.toMatch(/^VALUE_ABSENT formulas\/top\/expression\/limit/)
	})

	it('cannot be found when limit cuts between tied items that give different results (D512)', () => {
		const ID = { record: { p: field('p'), id: field('id') } }
		// 2 切在 0 和 2 的中間：只看 `p` 時沒有差別。
		expect(valueOf(sorted(int(2)), input(0)))
			.toEqual([{ p: '3' }, { p: '1' }])
		expect(valueOf(sorted(int(2), ID), input(0)))
			.toBe('ORDER_TIED formulas/top/expression')
		// 切在別的地方時，並列的都留下來或都沒有。
		expect([1, 3].map(n => valueOf(sorted(int(n), ID), input(0)).length))
			.toEqual([1, 3])
	})

	it('keeps tied items in the order of an ordered list (D511)', () => {
		const list = { type: 'list', ordered: true, fields: { id: digit } }
		const definition = top(list, collect('steps', { orderBy: [{ by: field('p') }], limit: int(2), of: { record: { id: field('id') } } }))
		expect(valueOf(definition, { ...input(0), steps: [row(3, 1), row(2, 0), row(1, 1)] }))
			.toEqual([{ id: '2' }, { id: '3' }])
		expect(prove(definition, { kind: 'settled', formula: 'top' }).status)
			.toBe('proved')
	})

	it('has no order to declare when tied items give different results', () => {
		const definition = (type: object, of: Written) => top({ type: 'list', ...type, fields: { id: digit } }, collect('rows', { orderBy: [{ by: field('p') }], of: { record: { id: of } } }))
		expect(valueOf(definition({ ordered: true }, field('id')), input(0)))
			.toBe('ORDER_TIED formulas/top/expression')
		expect(valueOf(definition({ ordered: true }, field('p')), input(0)))
			.toEqual([{ id: '0' }, { id: '1' }, { id: '1' }, { id: '3' }])
		expect(valueOf(definition({}, field('id')), input(0)))
			.toHaveLength(4)
	})

	it('has to fit its own type: the identity, maxItems and the fields', () => {
		const of = { record: { id: field('p') } }
		expect(valueOf(top({ type: 'list', identity: 'id', fields: { id: digit } }, collect('rows', { of })), input(0)))
			.toBe('RESULT_OUT_OF_RANGE formulas/top')
		expect(valueOf(top({ type: 'list', maxItems: 3, fields: { id: digit } }, collect('rows', { of })), input(0)))
			.toBe('RESULT_OUT_OF_RANGE formulas/top')
		expect(valueOf(top({ type: 'list', fields: { id: { ...digit, max: '2' } } }, collect('rows', { of })), input(0)))
			.toBe('RESULT_OUT_OF_RANGE formulas/top')
		expect(valueOf(top({ type: 'list', fields: { t: digit } }, collect('rows', { of: { record: { t: field('t') } } })), input(0)))
			.toMatch(/^VALUE_ABSENT/)
	})

	it('is the source of other list formulas, which cannot be found when it cannot', () => {
		const definition = top({ ...scores, ordered: true }, collect('rows', { orderBy: [desc(field('p'))], limit: noun('n'), of: P }), { formulas: {
			next: { type: scores, expression: collect(formula('top'), { as: 'i', where: is('gt', { position: 'i' }, int(1)), of: { record: { p: field('p', 'i') } } }) },
			size: { type: integer, expression: count(formula('next')) },
		} })
		expect(valueOf(definition, input(3), 'next'))
			.toEqual([{ p: '1' }, { p: '1' }])
		expect(valueOf(definition, input(3), 'size'))
			.toBe('2')
		expect(valueOf(definition, input(-1), 'size'))
			.toBe('RESULT_OUT_OF_RANGE formulas/top/expression/limit')
		expect(getExpressionDependencies(defined(definition))!.formulas.size)
			.toMatchObject({ nouns: [], formulas: ['next'], transitiveNouns: ['n', 'rows'], transitiveFormulas: ['next', 'top'] })
	})

	it('reads a list inside a record, and is not found when that list is not given', () => {
		const definition = { nouns: { order: { type: { type: 'record', fields: { lines: { ...plainRows, optional: true } } } } }, formulas: { top: { type: scores, expression: collect({ noun: 'order', follow: ['lines'] }, { of: P }) } } }
		expect(valueOf(definition, { order: { lines: [row(0, 2)] } }))
			.toEqual([{ p: '2' }])
		expect(valueOf(definition, { order: { lines: [] } }))
			.toEqual([])
		expect(valueOf(definition, { order: {} }))
			.toMatch(/^VALUE_ABSENT formulas\/top\/expression/)
	})

	it('names the formula whose items had none to take', () => {
		const definition = top(scores, collect('rows', { of: P }), { formulas: { best: { type: integer, expression: collect(formula('top'), { first: true, orderBy: [{ by: field('p') }], of: field('p') }) } } })
		const result = evaluateExpression(defined(definition), { ...input(0), rows: [] })
		expect(result.success && result.formulas.best)
			.toMatchObject({ status: 'failed', diagnostic: { code: 'VALUE_ABSENT', path: ['formulas', 'best'], absent: { first: { formula: 'top' } } } })
	})

	it('has a JSON schema, and is compared with the values that were expected', () => {
		const type = { type: 'list', maxItems: 2, identity: 'id', fields: { id: digit } }
		expect(expressionValueSchema(type as Written))
			.toMatchObject({ valid: true, schema: { 'type': 'array', 'maxItems': 2, 'x-bedrock-identity': 'id' } })
		const compare = (ordered: object, ids: readonly number[]) => {
			const handle = defined(top({ ...type, ...ordered }, collect('rows', { orderBy: [desc(field('id'))], limit: int(2), of: { record: { id: field('id') } } })))
			const result = evaluateExpression(handle, input(0))
			const item = (result as Written).formulas.top
			return compareExpressionValue(handle, 'top', item.value, ids.map(id => ({ id: String(id) })))
		}
		expect([compare({}, [3, 2]), compare({}, [2, 3]), compare({}, [3])])
			.toEqual(['same', 'unordered', 'different'])
		expect(compare({ ordered: true }, [2, 3]))
			.toBe('different')
	})
})

describe('the analyses', () => {
	const best = (more: object = {}, type: object = { ...rows, maxItems: 2 }) => top(type, collect('rows', { orderBy: [desc(field('p')), { by: field('id') }], limit: int(2), ...more }))

	it('see without solving anything what cannot go wrong', () => {
		// 識別欄位直接取自來源的，`limit` 是字面值，又照識別欄位排：都不會失敗。
		expect(prove(best(), { kind: 'defined', formula: 'top' }))
			.toMatchObject({ status: 'proved', method: 'interval' })
		// 照不能分出先後的排：`limit` 不會切到，或一筆都不留時才一定求得出值。
		const loose = (limit: number) => prove(top({ type: 'list', fields: { id: digit } }, collect('rows', { orderBy: [{ by: field('p') }], limit: int(limit), of: { record: { id: field('id') } } })), { kind: 'defined', formula: 'top' })
		expect([0, 4].map(limit => loose(limit)))
			.toMatchObject([{ status: 'proved', method: 'interval' }, { status: 'proved', method: 'interval' }])
		expect(loose(3).status)
			.toBe('counterexample')
		expect(prove(best({ limit: noun('n') }), { kind: 'defined', formula: 'top' }).status)
			.toBe('counterexample')
		expect(prove(best({ limit: int(3) }), { kind: 'range', formula: 'top' }).status)
			.toBe('counterexample')
		expect(analyzeExpressionRanges(defined(best())))
			.toMatchObject({ success: true, formulas: { top: { type: 'list' } } })
	})

	it('do not call certain what can still go wrong', () => {
		const open = (type: object, more: object, name = 'top') => prove(top(type, collect('rows', more), { formulas: { next: { type: scores, expression: collect(formula('top'), { of: P }) } } }), { kind: 'defined', formula: name }).status
		// 只有 `limit` 可能是負的。
		expect(open(rows, { orderBy: [{ by: field('id') }], limit: noun('n') }))
			.toBe('counterexample')
		// 只有並列的順序。
		expect(open({ ...rows, ordered: true }, { orderBy: [{ by: field('p') }] }))
			.toBe('counterexample')
		// 只有來源的清單公式。
		expect(open(rows, { orderBy: [{ by: field('id') }], limit: noun('n') }, 'next'))
			.toBe('counterexample')
	})

	it('read the position in the result, not in the source', () => {
		const pair = { ...rows, maxItems: 2, ordered: true }
		const definition = (limit: object) => ({ ...top({ ...rows, ordered: true }, collect('rows', { orderBy: [desc(field('p')), { by: field('id') }], ...limit }), { formulas: {
			two: { type: pair, expression: collect('rows', { orderBy: [desc(field('p')), { by: field('id') }], limit: int(2) }) },
			again: { type: pair, expression: collect(formula('two'), { orderBy: [desc(field('p')), { by: field('id') }] }) },
			back: { type: pair, expression: collect(formula('two'), { orderBy: [{ by: field('id') }] }) },
			head: { type: { ...digit, optional: true }, expression: collect(formula('top'), { first: true, of: field('p') }) },
		} }), predicates: {
			down: { predicate: { op: 'forall', list: formula('top'), as: 'a', holds: { op: 'forall', list: formula('top'), as: 'b', holds: { op: 'any', args: [is('gte', { position: 'a' }, { position: 'b' }), is('gte', field('p', 'a'), field('p', 'b'))] } } } },
			up: { predicate: { op: 'forall', list: formula('top'), as: 'a', holds: { op: 'forall', list: formula('top'), as: 'b', holds: { op: 'any', args: [is('gte', { position: 'a' }, { position: 'b' }), is('lte', field('p', 'a'), field('p', 'b'))] } } } },
			same: { predicate: is('eq', formula('two'), formula('again')) },
			turned: { predicate: is('eq', formula('two'), formula('back')) },
			most: { predicate: { op: 'any', args: [is('eq', count(formula('top')), int(0)), { op: 'forall', list: formula('top'), holds: is('lte', field('p'), { op: 'coalesce', args: [formula('head'), int(0)] }) }] } },
		} })
		const statuses = (more: object, names: readonly string[]) => names.map(predicate => prove(definition(more), { kind: 'always', predicate }).status)
		expect(statuses({}, ['down', 'up', 'most']))
			.toEqual(['proved', 'counterexample', 'proved'])
		expect(statuses({}, ['same', 'turned']))
			.toEqual(['proved', 'counterexample'])
		expect(statuses({ limit: int(2) }, ['down', 'up', 'most']))
			.toEqual(['proved', 'counterexample', 'proved'])
	})

	it('know which way a list sorted by its identity goes, and that an ordered list is not sorted by it', () => {
		const kept = (more: object, op: string, ordered: object = {}) => prove({ nouns: { rows: { type: { ...rows, ...ordered } } }, formulas: { top: { type: rows, expression: collect('rows', { limit: int(1), ...more }) } }, predicates: { ends: { predicate: { op: 'forall', list: formula('top'), as: 'k', holds: { op: 'forall', list: 'rows', as: 'r', holds: is(op, field('id', 'k'), field('id', 'r')) } } } } }, { kind: 'always', predicate: 'ends' }).status
		const by = (direction: string) => ({ orderBy: [{ by: field('id'), direction }] })
		expect([kept(by('asc'), 'lte'), kept(by('asc'), 'gte'), kept(by('desc'), 'gte'), kept(by('desc'), 'lte')])
			.toEqual(['proved', 'counterexample', 'proved', 'counterexample'])
		expect([kept({}, 'lte', { ordered: true }), kept(by('asc'), 'lte', { ordered: true })])
			.toEqual(['counterexample', 'proved'])
	})

	it('prove what a top list promises', () => {
		const definition = { ...best({ limit: noun('n') }, rows), predicates: {
			fits: { predicate: is('lte', count(formula('top')), noun('n')) },
			best: { predicate: { op: 'forall', list: 'rows', as: 'r', holds: { op: 'any', args: [
				{ op: 'exists', list: formula('top'), as: 'k', holds: is('eq', field('id', 'k'), field('id', 'r')) },
				{ op: 'forall', list: formula('top'), as: 'k', holds: is('gte', field('p', 'k'), field('p', 'r')) },
			] } } },
			full: { predicate: is('eq', count(formula('top')), noun('n')) },
		} }
		expect(prove(definition, { kind: 'always', predicate: 'fits' }).status)
			.toBe('proved')
		expect(prove(definition, { kind: 'always', predicate: 'best' }).status)
			.toBe('proved')
		expect(prove(definition, { kind: 'always', predicate: 'full' }).status)
			.toBe('counterexample')
	})

	it('find ties and identities that repeat', () => {
		const tied = top({ type: 'list', fields: { id: digit } }, collect('plain', { orderBy: [{ by: field('p') }], limit: int(1), of: { record: { id: field('id') } } }))
		expect(prove(tied, { kind: 'settled', formula: 'top' }).status)
			.toBe('counterexample')
		const repeated = top({ type: 'list', identity: 'id', fields: { id: digit } }, collect('plain', { of: { record: { id: field('id') } } }))
		expect(prove(repeated, { kind: 'range', formula: 'top' }).status)
			.toBe('counterexample')
	})

	it('ask what a definition reads by itself with own', () => {
		const definition = { nouns, formulas: {
			// `t` 可能沒有值：是 `top` 自己的，不是讀它的人的。
			top: { type: { type: 'list', fields: { t: digit } }, expression: collect('rows', { of: { record: { t: field('t') } } }) },
			total: { type: integer, expression: { op: 'sum', list: formula('top'), of: field('t') } },
		} }
		expect(prove(definition, { kind: 'given', formula: 'total' }).status)
			.toBe('counterexample')
		expect(prove(definition, { kind: 'given', formula: 'total', own: true }).status)
			.toBe('proved')
		expect(prove(definition, { kind: 'given', formula: 'top', own: true }).status)
			.toBe('counterexample')
	})

	it('go on past what other list formulas cannot give, with own', () => {
		const own = (definition: Written, kind: string) => [false, true].map(asked => prove(definition, { kind, formula: 'total', ...(asked ? { own: true } : {}) }).status)
		const total = (of: Written, where?: Written) => ({ total: { type: integer, expression: { op: 'sum', list: formula('top'), of, ...(where ? { where } : {}) } } })
		// 並列是 `top` 的。
		expect(own(top({ type: 'list', fields: { id: digit } }, collect('plain', { orderBy: [{ by: field('p') }], limit: int(1), of: { record: { id: field('id') } } }), { formulas: total(field('id')) }), 'settled'))
			.toEqual(['counterexample', 'proved'])
		// 必填的 ref 沒有值是 `top` 的；沿著它讀的不會讀到沒有的值。
		const ref = { type: 'ref', list: 'teams' }
		const teams = { nouns: { teams: { type: { type: 'list', maxItems: 2, identity: 'code', fields: { code: digit, w: digit } } }, people: { type: { type: 'list', maxItems: 2, fields: { team: { ...ref, optional: true } } } } } }
		expect(own({ ...teams, formulas: { top: { type: { type: 'list', fields: { team: ref } }, expression: collect('people', { of: { record: { team: field('team') } } }) }, ...total({ field: 'team', follow: ['w'] }) } }, 'given'))
			.toEqual(['counterexample', 'proved'])
		// 可以不給的 `record` 裡必填的欄位沒有值，也是 `top` 的。
		const info = { type: 'list', fields: { info: { type: 'record', optional: true, fields: { t: digit } } } }
		expect(own(top(info, collect('rows', { of: { record: { info: { record: { t: field('t') } } } } }), { formulas: total({ field: 'info', follow: ['t'] }, is('isPresent', field('info'))) }), 'given'))
			.toEqual(['counterexample', 'proved'])
	})

	it('reach the branches and comparisons inside limit, where, orderBy and of', () => {
		const when = (condition: Written, a: Written, b: Written): Written => ({ op: 'if', condition, then: a, else: b })
		const definition = defined(top(scores, collect('rows', {
			where: is('gte', when(is('eq', field('p'), int(2)), int(1), field('p')), int(1)),
			orderBy: [{ by: when(is('gt', field('p'), int(1)), int(0), field('p')) }, { by: field('id') }],
			limit: when(is('gt', noun('n'), int(2)), int(2), int(1)),
			of: { record: { p: when(is('lt', field('p'), int(1)), int(3), field('p')) } },
		})))
		const result = analyzeExpressionBranches(definition)
		expect(result.success && result.branches.map(({ path, branch, status }) => `${path[3]} ${branch} ${status}`))
			.toEqual(['where then reached', 'where else reached', 'orderBy then reached', 'orderBy else reached', 'limit then reached', 'limit else reached', 'of then unreachable', 'of else reached'])
		const path = ['formulas', 'top', 'expression', 'limit', 'condition']
		const found = findExpressionBoundaryInputs(definition, ([0, 1] as const).map(step => ({ path, step })))
		expect(found.success && found.points.map(point => point.status === 'found' && point.inputs.n))
			.toEqual(['2', '3'])
	})

	it('read the changed inputs with run', () => {
		const property = (set: Written) => ({ nouns, formulas: { ...best().formulas, size: { type: integer, expression: count(formula('top')) } }, properties: { same: { followUp: { rows: { op: 'map', set: { p: set } } }, holds: is('eq', formula('top'), { formula: 'top', run: 'followUp' }) }, size: { followUp: { rows: { op: 'map', set: { p: set } } }, holds: is('eq', formula('size'), { formula: 'size', run: 'followUp' }) } } })
		expect(prove(property(field('p')), { kind: 'property', property: 'same' }).status)
			.toBe('proved')
		expect(prove(property(int(0)), { kind: 'property', property: 'same' }).status)
			.toBe('counterexample')
		expect(prove(property(int(0)), { kind: 'property', property: 'size' }).status)
			.toBe('proved')
		const inputs = { rows: [row(0, 1), row(1, 3), row(2, 2)], plain: [], steps: [], n: '0' } as ExpressionInputs
		expect(evaluateExpressionProperty(defined(property(int(0))), 'same', inputs))
			.toMatchObject({ success: true, outcome: 'violated' })
	})

	it('do not prove what reads along a ref that the followUp changed', () => {
		const ref = { type: 'ref', list: 'teams' }
		const status = (set: object) => prove({ nouns: { teams: { type: { type: 'list', maxItems: 2, identity: 'code', fields: { code: digit, w: digit } } }, people: { type: { type: 'list', maxItems: 2, fields: { p: digit, team: ref, other: ref } } } }, formulas: { top: { type: { type: 'list', fields: { team: ref } }, expression: collect('people', { of: { record: { team: field('team') } } }) }, w: { type: integer, expression: { op: 'sum', list: formula('top'), of: { field: 'team', follow: ['w'] } } } }, properties: { same: { followUp: { people: { op: 'map', set } }, holds: is('eq', formula('w'), { formula: 'w', run: 'followUp' }) } } }, { kind: 'property', property: 'same' })
		expect(status({ p: int(0) }).status)
			.toBe('proved')
		expect(status({ team: field('other') }))
			.toMatchObject({ status: 'incomplete', reason: 'unsupported' })
	})

	it('do not promise a direction for what is read through a list formula', () => {
		const definition = best({}, rows)
		definition.formulas.sum = { type: integer, expression: { op: 'add', args: [{ op: 'sum', list: formula('top'), of: field('p') }, noun('n')] } }
		definition.formulas.size = { type: integer, expression: count(formula('top')) }
		expect(analyzeExpressionMonotonicity(defined(definition)))
			.toEqual({ success: true, monotonic: [{ formula: 'sum', noun: 'n', direction: 'nondecreasing' }] })
	})

	it('do not count a size at which limit never cut', () => {
		const checked = (limit: number) => checkExpression(defined({
			nouns: { rows: { type: { type: 'list', identity: 'id', fields: { id: integer, p: integer } } } },
			formulas: { top: { type: { type: 'list', fields: { id: integer } }, expression: collect('rows', { orderBy: [{ by: field('p') }, { by: field('id') }], limit: int(limit), of: { record: { id: field('id') } } }) } },
			predicates: { from: { predicate: { op: 'forall', list: formula('top'), as: 'k', holds: { op: 'exists', list: 'rows', as: 'r', holds: is('eq', field('id', 'k'), field('id', 'r')) } } } },
		}), { kind: 'always', predicate: 'from' }, { limits: { maxCases: 100, maxWork: 200_000 } }) as Written
		expect(checked(2).bounded)
			.toEqual({ size: expect.any(Number) })
		expect(checked(50).bounded)
			.toEqual({ size: expect.any(Number), unreached: 'threshold' })
	}, 30_000)
})

describe('the first item of a list formula whose identities repeat', () => {
	// 兩筆的 `id` 不同、算出來的識別值相同時，`numbers` 求不出值。照識別欄位排會選到兩筆，證明不能把這種輸入當成不存在。
	const numbered = (): Written => {
		const no = (as?: string): Written => ({ op: 'if', condition: is('eq', field('k', as), { literal: { type: 'enum', value: 'x' } }), then: is('add', field('id', as), int(1234)), else: field('id', as) })
		const distinct = { op: 'forall', list: 'b', as: 'x', holds: { op: 'forall', list: 'b', as: 'y', holds: is('any', is('eq', field('id', 'x'), field('id', 'y')), is('neq', no('x'), no('y'))) } }
		return {
			nouns: { b: { type: { type: 'list', maxItems: 2, identity: 'id', fields: { id: { type: 'integer', min: '0', max: '1000000' }, k: { type: 'enum', values: ['x', 'y'] } } } } },
			formulas: {
				numbers: { type: { type: 'list', identity: 'no', fields: { no: integer, id: integer } }, expression: collect('b', { of: { record: { no: no(), id: field('id') } } }) },
				again: { type: { type: 'list', identity: 'no', fields: { no: integer, id: integer } }, expression: collect(formula('numbers')) },
				first: { type: { type: 'integer', optional: true }, expression: collect(formula('numbers'), { orderBy: [{ by: field('no') }], first: true, of: field('id') }) },
				chained: { type: { type: 'integer', optional: true }, expression: collect(formula('again'), { orderBy: [desc(field('no'))], first: true, of: field('id') }) },
			},
			properties: Object.fromEntries(['first', 'chained'].map(name => [name, { holds: is('all', distinct, is('gte', is('coalesce', formula(name), int(0)), int(0))) }])),
		}
	}
	const repeated = { b: [{ id: '0', k: 'x' }, { id: '1234', k: 'y' }] }

	it.each(['first', 'chained'])('is not proved: %s', (name) => {
		const definition = numbered()
		expect(evaluateExpressionProperty(defined(definition), name, repeated))
			.toMatchObject({ outcome: 'violated' })
		expect(checkExpression(defined(definition), { kind: 'property', property: name }))
			.toMatchObject({ status: 'counterexample' })
		expect(prove(definition, { kind: 'defined', formula: name }).status)
			.toBe('counterexample')
	})
})

describe('the mutants', () => {
	const definition = top({ type: 'list', fields: { id: digit } }, collect('rows', { where: is('gte', field('p'), int(1)), orderBy: [desc(field('p')), { by: field('id') }], limit: int(2), of: { record: { id: field('id') } } }))

	it('drop a level, turn one around, drop where and change the literal of limit', () => {
		const result = generateExpressionMutants(defined(definition))
		expect(result.success && result.mutants.map(({ change, path }) => `${change} ${path.slice(3)
			.join('/')}`)
			.sort())
			.toEqual(['decrease limit', 'decrease where/args/1', 'direction orderBy/0', 'direction orderBy/1', 'increase limit', 'increase where/args/1', 'orderKey orderBy/0', 'orderKey orderBy/1', 'where where'])
	})

	it('leave out the ones that are not definitions', () => {
		// 唯一的一層拿掉之後 `limit` 沒有順序可以截，0 不能再少。
		const only = top(scores, collect('rows', { orderBy: [{ by: field('p') }], limit: int(0), of: P }))
		const result = generateExpressionMutants(defined(only))
		expect(result.success && result.mutants.map(({ change }) => change)
			.sort())
			.toEqual(['direction', 'increase'])
	})

	it('are caught by vectors that expect a list', () => {
		const inputs = { rows: [row(0, 1), row(1, 1), row(2, 3), row(3, 0)] } as ExpressionInputs
		const vector = (...ids: number[]): ExpressionMutantVector => ({ inputs, formulas: { top: ids.map(id => ({ id: String(id) })) } })
		const verdicts = (vectors: readonly ExpressionMutantVector[]) => {
			const result = assessExpressionMutants(defined(definition), vectors)
			if (!result.success)
				throw new Error(JSON.stringify(result.diagnostics))
			return new Map(result.results.map(({ mutant, verdict }) => [`${mutant.change} ${mutant.path.slice(3, 5)
				.join('/')}`, verdict]))
		}
		const caught = verdicts([vector(2, 0)])
		expect(['decrease limit', 'increase limit', 'direction orderBy/0', 'orderKey orderBy/0'].map(key => caught.get(key)))
			.toEqual(['killed', 'killed', 'killed', 'killed'])
		expect(verdicts([])
			.get('direction orderBy/0'))
			.toBe('survived')
	})
})
