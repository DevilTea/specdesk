// 裝 text、整數和 ref 的集合（補格式組 2d）的規則：型別、字面值、輸入和輸出、每一個運算，以及診斷不能露出改寫用的名稱。和獨立的求值器的隨機對照在 open-sets-comparison.unit.test.ts。
import type { ExpressionDefinition } from './types'
import { describe, expect, it } from 'vitest'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, analyzeExpressionRanges, assessExpressionMutants, checkExpression, compareExpressionValue, defineExpression, evaluateExpression, evaluateExpressionProperty, expressionValueSchema, findExpressionBoundaryInputs, generateExpressionMutants, getExpressionComparisons, getExpressionDependencies, proveExpression, sampleExpression } from './index'

type Written = any

const TEXT = { type: 'text' }
const INTEGER = { type: 'integer' }
const USER = { type: 'ref', list: 'users' }
const setOf = (of: Written, rest: Written = {}): Written => ({ type: 'set', of, ...rest })
const texts = (...values: string[]): Written => ({ literal: { type: 'set', of: 'text', values } })
const integers = (...values: string[]): Written => ({ literal: { type: 'set', of: 'integer', values } })
const text = (value: string): Written => ({ literal: { type: 'text', value } })
const integer = (value: string): Written => ({ literal: { type: 'integer', value } })
const noun = (name: string, ...follow: string[]): Written => ({ noun: name, ...(follow.length > 0 ? { follow } : {}) })
const op = (name: string, ...args: Written[]): Written => ({ op: name, args })
const count = (arg: Written): Written => ({ op: 'count', arg })

const USERS = { type: { type: 'list', identity: 'id', maxItems: 3, fields: { id: TEXT, boss: { ...USER, optional: true } } } }
const NOUNS: Written = {
	tags: { type: setOf(TEXT, { maxItems: 3 }) },
	more: { type: setOf(TEXT, { maxItems: 3, optional: true }) },
	ports: { type: setOf({ type: 'integer', min: '0', max: '5' }) },
	word: { type: TEXT },
	port: { type: INTEGER },
	users: USERS,
	team: { type: setOf(USER) },
	others: { type: setOf({ type: 'ref', list: 'groups' }) },
	groups: { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: TEXT } } },
	kinds: { type: { type: 'set', values: ['a', 'b'] } },
	kind: { type: { type: 'enum', values: ['a', 'b'] } },
	orders: { type: { type: 'list', maxItems: 3, fields: { tags: setOf(TEXT, { maxItems: 2 }), by: USER, watchers: setOf(USER, { optional: true }) } } },
	box: { type: { type: 'record', optional: true, fields: { labels: setOf(TEXT, { maxItems: 2 }), ports: setOf(INTEGER, { maxItems: 2, optional: true }) } } },
}
/** 只列用到的名詞；ref 的對方另外加。 */
function nounsFor(value: unknown): Written {
	const written = JSON.stringify(value)
	const used = Object.keys(NOUNS)
		.filter(name => written.includes(`"${name}"`))
	const refs = used.some(name => ['team', 'orders'].includes(name)) ? ['users'] : []
	return Object.fromEntries([...new Set([...used, ...refs, ...(used.includes('others') ? ['groups'] : [])])].map(name => [name, NOUNS[name]]))
}
function build(rest: Written, nouns: Written = nounsFor(rest)): Written {
	const result = defineExpression({ nouns, ...rest } as ExpressionDefinition)
	expect(result.diagnostics)
		.toEqual([])
	return (result as Written).data
}
/** 定義的診斷，寫成 `code path message`。 */
function issues(rest: Written, nouns: Written = nounsFor(rest)): string[] {
	return defineExpression({ nouns, ...rest } as ExpressionDefinition)
		.diagnostics
		.map(({ code, path, message }) => `${code} ${path.join('.')} ${message}`)
}
const formula = (type: Written, expression: Written): Written => ({ formulas: { f: { type, expression } } })
const predicate = (value: Written): Written => ({ predicates: { p: { predicate: value } } })
/** 一個運算式的集合；求不出值時是原因。 */
function setFor(expression: Written, inputs: Written, type: Written = setOf(TEXT)): Written {
	const { status, value, diagnostic } = (evaluateExpression(build(formula(type, expression)), inputs) as Written).formulas.f
	return status === 'value' ? value.values ?? value.type : diagnostic.code
}
function truth(value: Written, inputs: Written): Written {
	const { status, value: found, diagnostic } = (evaluateExpression(build(predicate(value)), inputs) as Written).predicates.p
	return status === 'value' ? found : diagnostic.code
}

describe('types and literals of open sets', () => {
	it('accepts text, integers and refs, with maxItems, optional and onlyIf', () => {
		build({}, {
			a: { type: setOf({ type: 'text', maxLength: 3, pattern: '[a-z]*' }, { maxItems: 0, optional: true }) },
			b: { type: setOf({ type: 'integer', min: '0', max: '9', unit: { kg: 1 } }) },
			c: { type: setOf(USER) },
			users: USERS,
			d: { type: { type: 'record', fields: { kind: NOUNS.kind.type, e: setOf(TEXT, { onlyIf: { kind: ['a'] } }) } } },
		})
	})

	it.each([
		['another element type', setOf({ type: 'decimal', scale: 2 }), 'SHAPE_INVALID nouns.a.type.of The values of a set are text, integers or the identities of a list; a set of enum values is written { type: "set", values }'],
		['an enum element', setOf({ type: 'enum', values: ['a'] }), 'SHAPE_INVALID nouns.a.type.of The values of a set are text, integers or the identities of a list; a set of enum values is written { type: "set", values }'],
		['a value that may be absent', setOf({ ...TEXT, optional: true }), 'SHAPE_INVALID nouns.a.type.of The values of a set always exist; of cannot have optional or onlyIf'],
		['a conditional value', setOf({ ...TEXT, onlyIf: { kind: ['a'] } }), 'SHAPE_INVALID nouns.a.type.of The values of a set always exist; of cannot have optional or onlyIf'],
		['both values and of', { type: 'set', of: TEXT, values: ['a'] }, 'SHAPE_INVALID nouns.a.type Expected { type: "set", of: <text, integer or ref type> } with an optional maxItems'],
		['a negative maxItems', setOf(TEXT, { maxItems: -1 }), 'SHAPE_INVALID nouns.a.type Expected { type: "set", of: <text, integer or ref type> } with an optional maxItems'],
		['an unknown list', setOf({ type: 'ref', list: 'nobody' }), 'UNKNOWN_NOUN nouns.a.type.of.list Unknown noun "nobody"'],
		['an empty range', setOf({ type: 'integer', min: '3', max: '1' }), 'RANGE_INVALID nouns.a.type.of min is greater than max'],
		['a pattern that does not parse', setOf({ type: 'text', pattern: '(' }), 'PATTERN_INVALID nouns.a.type.of.pattern Unclosed ( (at character 1 of the pattern)'],
	])('rejects %s', (_, type, expected) => {
		expect(issues({}, { a: { type } }))
			.toEqual([expected])
	})

	it.each([
		['another element type', { type: 'set', of: 'ref', values: ['a'] }, 'SHAPE_INVALID', ' Expected { type: "set", of: "text" or "integer", values: [...] }'],
		['a repeated text', { type: 'set', of: 'text', values: ['a', 'a'] }, 'SHAPE_INVALID', '.values.1 "a" is in the set more than once'],
		['text that is not text', { type: 'set', of: 'text', values: [1] }, 'SHAPE_INVALID', '.values.0 Expected one line of text'],
		['an integer in another form', { type: 'set', of: 'integer', values: ['1', '1.0'] }, 'NUMBER_INVALID', '.values.1 Expected an integer as a decimal string'],
	])('rejects a literal with %s', (_, literal, code, rest) => {
		expect(issues(predicate(op('isEmpty', { literal })), {}))
			.toEqual([`${code} predicates.p.predicate.args.0.literal${rest}`])
	})

	it('describes the values as JSON Schema', () => {
		const schema = (type: Written, refs?: Written): Written => (expressionValueSchema(type, refs ? { refs } : {}) as Written).schema
		expect(schema(setOf({ type: 'text', maxLength: 3 }, { maxItems: 2 })))
			.toMatchObject({ type: 'array', uniqueItems: true, maxItems: 2, items: { type: 'string', maxLength: 3 } })
		expect(schema(setOf(USER, { optional: true }), { users: TEXT }))
			.toMatchObject({ anyOf: [{ type: 'array', uniqueItems: true, items: { 'x-bedrock-ref': 'users' } }, { type: 'null' }] })
		expect(expressionValueSchema(setOf(USER) as never))
			.toMatchObject({ valid: false, diagnostics: [{ code: 'UNKNOWN_NOUN', path: ['of', 'list'] }] })
	})
})

describe('type rules of open sets', () => {
	const SETS = 'Sets are compared with subset, contains and isEmpty'
	it.each([
		['eq', op('eq', noun('tags'), noun('tags')), `TYPE_MISMATCH predicates.p.predicate ${SETS}`],
		['neq', op('neq', noun('tags'), noun('tags')), `TYPE_MISMATCH predicates.p.predicate ${SETS}`],
		['in', op('in', noun('tags'), [texts('a')]), `TYPE_MISMATCH predicates.p.predicate.args.0 ${SETS}`],
		['text with integers', op('subset', noun('tags'), noun('ports')), 'TYPE_MISMATCH predicates.p.predicate Cannot combine a set of text with a set of integers'],
		['text with enum values', op('subset', noun('tags'), noun('kinds')), 'TYPE_MISMATCH predicates.p.predicate Cannot combine a set of text with set'],
		['an integer in a set of text', op('contains', noun('tags'), integer('1')), 'TYPE_MISMATCH predicates.p.predicate.args.1 Expected a value of a set of text, found integer'],
		['a set as the value', op('contains', noun('tags'), noun('tags')), 'TYPE_MISMATCH predicates.p.predicate.args.1 Expected a value of a set of text, found a set of text'],
	])('rejects %s', (_, value, expected) => {
		expect(issues(predicate(value)))
			.toEqual([expected])
	})

	it('does not combine units', () => {
		const nouns = { a: { type: setOf({ ...INTEGER, unit: { kg: 1 } }) }, b: { type: setOf(INTEGER) } }
		expect(issues(predicate(op('subset', noun('a'), noun('b'))), nouns))
			.toEqual(['UNIT_MISMATCH predicates.p.predicate Cannot combine integer in kg with integer'])
		expect(evaluateExpression(build(predicate(op('subset', noun('a'), noun('a'))), nouns), { a: ['3'] }))
			.toMatchObject({ predicates: { p: { value: true } } })
	})

	it('has no intersection over the items of a list, and says what to write instead', () => {
		expect(issues(formula(setOf(TEXT), { op: 'intersectOver', list: 'orders', of: { field: 'tags' } })))
			.toEqual(['TYPE_MISMATCH formulas.f.expression The intersection over no items at all is every possible value, and a set of text has no such set; write forall over the list with contains instead'])
	})

	it('takes the values of a set of refs only from refs to the same list', () => {
		const wrong = 'Each value of the formula is the identity of an item of users, so it is taken from sets of refs to users; for any other values give it a set of the type of that identity'
		build(formula(setOf(USER), op('union', noun('team'), { op: 'unionOver', list: 'orders', of: { field: 'watchers' } })))
		for (const expression of [noun('others'), noun('tags'), op('union', noun('team'), texts('a'))]) {
			expect(issues(formula(setOf(USER), expression), { ...nounsFor(expression), users: USERS }))
				.toEqual([`TYPE_MISMATCH formulas.f ${wrong}`])
		}
		// 對方識別欄位的型別的集合收得下；指到不同清單的要先有一邊換成一般的值（D551 (12)）。
		build(formula(setOf(TEXT), noun('others')))
		build({ formulas: { plain: { type: setOf(TEXT), expression: noun('others') }, f: { type: setOf(TEXT), expression: op('union', noun('team'), { formula: 'plain' }) } } })
	})

	it('does not collect whole sets yet', () => {
		const collect = { op: 'collect', list: 'orders', of: { record: { tags: { field: 'tags' } } } }
		expect(issues(formula({ type: 'list', fields: { tags: setOf(TEXT) } }, collect))
			.join())
			.toContain('collect cannot give a list or a set of text, integers or refs yet')
	})

	it('keeps the rules of sets of enum values, and the empty literal goes with every set', () => {
		const empty = { literal: { type: 'set', values: [] } }
		expect(truth(op('subset', empty, noun('tags')), { tags: ['a'] }))
			.toBe(true)
		expect(truth(op('subset', noun('ports'), empty), { ports: ['1'] }))
			.toBe(false)
		expect(truth(op('subset', noun('kinds'), texts()), { kinds: ['a'] }))
			.toBe(false)
		expect(issues(predicate(op('contains', noun('kinds'), text('a')))))
			.toEqual(['TYPE_MISMATCH predicates.p.predicate.args.1 Expected an enum value, found text'])
	})

	it('puts an empty literal next to any set, whichever way it is written', () => {
		const word = noun('word')
		const kind = noun('kind')
		const inputs = { kinds: ['a'], kind: 'a', word: 'x', more: null }
		const cases: [Written, Written][] = [
			[op('subset', noun('kinds'), texts()), false],
			[op('subset', integers(), noun('kinds')), true],
			[op('subset', texts(), integers()), true],
			[op('contains', texts(), word), false],
			[op('contains', op('union', texts(), { literal: { type: 'set', values: [] } }), word), false],
			[op('contains', op('union', { literal: { type: 'set', values: [] } }, texts()), word), false],
			[op('contains', op('union', integers(), noun('kinds')), kind), true],
			[op('contains', op('difference', noun('kinds'), texts()), kind), true],
			[op('contains', op('coalesce', noun('more'), texts()), word), false],
			[op('eq', { record: { a: texts(), b: noun('kinds') } }, { record: { a: integers(), b: noun('kinds') } }), true],
		]
		for (const [value, expected] of cases) {
			const used = Object.entries(inputs)
				.filter(([name]) => name in nounsFor(value))
			expect(truth(value, Object.fromEntries(used)), JSON.stringify(value))
				.toBe(expected)
		}
		expect(setFor(texts(), {}, { type: 'set', values: ['a'] }))
			.toEqual([])
	})

	it('counts the lists it is written out as against the limits of a definition', () => {
		// 每一層都把同一個運算式寫兩次：展開之後加倍。
		const doubled = Array.from({ length: 9 })
			.reduce<Written>(inner => ({ op: 'if', condition: op('isEmpty', inner), then: noun('tags'), else: inner }), noun('more'))
		expect(issues(formula(setOf(TEXT, { optional: true }), doubled)))
			.toEqual([expect.stringContaining('exceeds its node or depth limit once its records and sets are written out field by field')])
		// 一個套一個的 union 不會。
		const nested = Array.from({ length: 40 })
			.reduce<Written>(inner => op('union', inner, noun('tags')), noun('tags'))
		// 一個公式讀前一個好幾次，一層一層接下去也不會。
		const steps = Array.from({ length: 60 }, (_, index) => index)
		const before = (index: number): Written => index === 0 ? noun('tags') : { formula: `f${index - 1}` }
		const chain = (step: (index: number) => Written): Written => ({ formulas: Object.fromEntries(steps.map(index => [`f${index}`, { type: setOf(TEXT), expression: step(index) }])) })
		const flag = op('isEmpty', noun('more'))
		const twice = build(chain(index => ({ op: 'if', condition: flag, then: before(index), else: before(index) })))
		expect((evaluateExpression(twice, { tags: ['a'], more: [] }, { formulas: ['f59'] }) as Written).formulas.f59.value.values)
			.toEqual(['a'])
		build(chain(index => ({ op: 'if', condition: flag, then: op('union', before(index), texts(`t${index % 9}`)), else: before(index) })))
		build({ ...formula(setOf(TEXT), nested), predicates: { p: { predicate: op('lte', count(nested), integer('3')) }, q: { predicate: op('contains', nested, text('a')) } } })
	})
})

describe('inputs and results of open sets', () => {
	const read = (name: string, value: unknown): Written => evaluateExpression(build(formula({ ...NOUNS[name].type, maxItems: 9 }, noun(name))), { [name]: value, ...(name === 'team' ? { users: [{ id: 'b' }, { id: 'a' }] } : {}) })

	it('ignores the order and gives one order: code points, numbers, the type of the identity', () => {
		expect(setFor(noun('tags'), { tags: ['b', 'a'] }))
			.toEqual(['a', 'b'])
		// U+FFFD 在 UTF-16 裡排在 U+1D4B3 後面，照碼位在前面。
		expect(setFor(op('union', noun('tags'), texts('\u{1D4B3}', '\uFFFD', 'Z')), { tags: ['a', ''] }))
			.toEqual(['', 'Z', 'a', '\uFFFD', '\u{1D4B3}'])
		expect(setFor(op('union', noun('ports'), integers('10', '9', '-3')), { ports: ['2', '0'] }, setOf(INTEGER)))
			.toEqual(['-3', '0', '2', '9', '10'])
		expect(read('team', ['b', 'a']).formulas.f.value)
			.toEqual({ type: 'set', values: ['a', 'b'] })
	})

	it('reads the same integer written in two ways as one value', () => {
		expect(read('ports', ['1.0', '-0.0']).formulas.f.value.values)
			.toEqual(['0', '1'])
		expect(read('ports', ['1', '1.0']).diagnostics)
			.toEqual([{ code: 'INPUT_INVALID', severity: 'error', path: ['ports', 1], message: 'The value 1 is also value 0 of the set; the values of a set are different' }])
	})

	it.each([
		['tags', 'a', 'INPUT_INVALID', ['tags'], 'Expected a list'],
		['tags', null, 'INPUT_INVALID', ['tags'], 'Expected a list'],
		['tags', [null], 'INPUT_INVALID', ['tags', 0], 'Expected one line of text'],
		['tags', [{ '#item': 'a' }], 'INPUT_INVALID', ['tags', 0], 'Expected one line of text'],
		['tags', ['a', 'b', 'c', 'd'], 'INPUT_OUT_OF_RANGE', ['tags'], 'Expected at most 3 items'],
		['tags', ['b', 'a', 'b'], 'INPUT_INVALID', ['tags', 2], 'The value b is also value 0 of the set; the values of a set are different'],
		['more', { '#set': ['a'] }, 'INPUT_INVALID', ['more'], 'Expected a list'],
		['ports', ['6'], 'INPUT_OUT_OF_RANGE', ['ports', 0], 'Expected a value from 0 to 5'],
		['team', ['zoe'], 'INPUT_INVALID', ['team', 0], 'No item of users has the identity zoe; a ref holds the identity of an item of its list'],
	])('rejects %s = %j', (name, value, code, path, message) => {
		expect(read(name, value))
			.toEqual({ success: false, diagnostics: [{ code, severity: 'error', path, message }] })
	})

	it('points at the field inside records and lists', () => {
		const handle = build(predicate(op('all', op('isPresent', noun('box')), { op: 'forall', list: 'orders', holds: op('isEmpty', { field: 'tags' }) })))
		const inputs = { users: [{ id: 'a' }], box: { labels: ['x', 1] }, orders: [{ tags: [], by: 'a' }, { tags: ['a', 1], by: 'a', watchers: ['a'] }] }
		expect((evaluateExpression(handle, inputs) as Written).diagnostics.map(({ path }: Written) => path))
			.toEqual(expect.arrayContaining([['box', 'labels', 1], ['orders', 1, 'tags', 1]]))
		// 重複在每一個值都讀得懂之後才看。
		expect((evaluateExpression(handle, { ...inputs, box: { labels: ['x', 'x'] }, orders: [] }) as Written).diagnostics)
			.toMatchObject([{ code: 'INPUT_INVALID', path: ['box', 'labels', 1] }])
		expect((evaluateExpression(handle, { ...inputs, box: {}, orders: [] }) as Written).diagnostics)
			.toEqual([{ code: 'INPUT_MISSING', severity: 'error', path: ['box', 'labels'], message: 'Missing field labels' }])
	})

	it('tells no value from no values', () => {
		expect(setFor(noun('more'), { more: null }, setOf(TEXT, { optional: true })))
			.toBe('absent')
		expect(setFor(noun('more'), { more: [] }, setOf(TEXT, { optional: true })))
			.toEqual([])
		expect(setFor(noun('more'), { more: null }))
			.toBe('VALUE_ABSENT')
		expect(truth(op('isPresent', noun('more')), { more: [] }))
			.toBe(true)
	})
})

describe('operators on open sets', () => {
	it('compares values as eq does', () => {
		const inputs = { tags: ['a', 'B'], word: 'b' }
		expect(truth(op('contains', noun('tags'), noun('word')), inputs))
			.toBe(false)
		expect(truth(op('contains', noun('tags'), noun('word')), { ...inputs, word: 'B' }))
			.toBe(true)
		expect(truth(op('contains', noun('ports'), noun('port')), { ports: ['1.0'], port: '1' }))
			.toBe(true)
	})

	it('combines sets without counting a value twice', () => {
		const inputs = { tags: ['a', 'b'], more: ['b', 'c'] }
		expect(['union', 'intersect', 'difference'].map(name => setFor(op(name, noun('tags'), noun('more')), inputs)))
			.toEqual([['a', 'b', 'c'], ['b'], ['a']])
		const total = (expression: Written, given: Written): Written => (evaluateExpression(build(formula(INTEGER, count(expression))), given) as Written).formulas.f.value.value
		expect(total(op('union', noun('tags'), noun('more')), inputs))
			.toBe('3')
		const orders = [{ tags: ['a', 'b'], by: 'u' }, { tags: ['b', 'c'], by: 'u' }, { tags: [], by: 'u' }]
		expect(total({ op: 'unionOver', list: 'orders', of: { field: 'tags' } }, { orders, users: [{ id: 'u' }] }))
			.toBe('3')
		expect(total({ op: 'unionOver', list: 'orders', of: op('union', { field: 'tags' }, texts('z')) }, { orders, users: [{ id: 'u' }] }))
			.toBe('4')
	})

	it('needs a value on both sides, also when the other side decides the answer', () => {
		for (const value of [op('subset', texts(), noun('more')), op('isEmpty', op('intersect', texts(), noun('more'))), op('contains', op('difference', noun('more'), noun('more')), text('a')), op('lte', count(noun('more')), integer('9'))]) {
			expect(truth(value, { more: null }))
				.toBe('VALUE_ABSENT')
		}
		expect(setFor(op('coalesce', noun('more'), noun('tags')), { more: null, tags: ['a'] }))
			.toEqual(['a'])
		// 沒有選到的一邊不算。
		expect(setFor({ op: 'if', condition: op('isPresent', noun('more')), then: noun('more'), else: texts('none') }, { more: null }))
			.toEqual(['none'])
	})

	it('says which value is missing by its own name', () => {
		const handle = build(predicate(op('all', op('isEmpty', noun('more')), op('isEmpty', noun('box', 'ports')))))
		const absent = (inputs: Written): Written => (evaluateExpression(handle, inputs) as Written).predicates.p.diagnostic
		expect(absent({ more: null, box: null }))
			.toMatchObject({ code: 'VALUE_ABSENT', path: ['predicates', 'p', 'predicate', 'args', 0, 'args', 0], absent: { noun: 'more' } })
		expect(absent({ more: [], box: { labels: [] } }))
			.toMatchObject({ code: 'VALUE_ABSENT', path: ['predicates', 'p', 'predicate', 'args', 1, 'args', 0], absent: { noun: 'box', follow: ['ports'] } })
	})

	it('reports a value or a size outside the declared type of a formula', () => {
		const union = op('union', noun('tags'), texts('long'))
		expect(evaluateExpression(build(formula(setOf(TEXT, { maxItems: 1 }), union)), { tags: ['a'] }))
			.toMatchObject({ formulas: { f: { diagnostic: { code: 'RESULT_OUT_OF_RANGE', path: ['formulas', 'f'], message: 'f has 2 items; its type allows at most 1' } } } })
		expect(setFor(union, { tags: ['a'] }, setOf({ type: 'text', maxLength: 3 })))
			.toBe('RESULT_OUT_OF_RANGE')
		expect(setFor(op('intersect', union, noun('tags')), { tags: ['a'] }, setOf({ type: 'text', maxLength: 3 })))
			.toEqual(['a'])
		expect(setFor(noun('ports'), { ports: ['2', '4'] }, setOf({ ...INTEGER, max: '3' })))
			.toBe('RESULT_OUT_OF_RANGE')
	})

	it('reads sets inside records, lists and formulas', () => {
		const handle = build({
			formulas: {
				seen: { type: setOf(USER), expression: { op: 'unionOver', list: 'orders', of: op('coalesce', { field: 'watchers' }, { op: 'if', condition: op('isEmpty', { field: 'tags' }), then: noun('team'), else: noun('team') }) } },
				boxed: { type: NOUNS.box.type, expression: { record: { labels: op('union', noun('tags'), texts('x')), ports: integers('1') } } },
			},
			predicates: {
				same: { predicate: op('eq', { formula: 'boxed' }, noun('box')) },
				own: { predicate: { op: 'exists', list: 'orders', as: 'o', holds: op('contains', { formula: 'seen' }, { field: 'by', of: 'o' }) } },
			},
		})
		const inputs = { tags: ['a'], team: ['v'], users: [{ id: 'u' }, { id: 'v' }], box: { labels: ['x', 'a'], ports: ['1.0'] }, orders: [{ tags: [], by: 'u', watchers: ['u'] }, { tags: ['t'], by: 'v' }] }
		const result = evaluateExpression(handle, inputs, { reads: true }) as Written
		expect(result)
			.toMatchObject({
				formulas: { seen: { value: { type: 'set', values: ['u', 'v'] } }, boxed: { value: { type: 'record', fields: { labels: { type: 'set', values: ['a', 'x'] }, ports: { type: 'set', values: ['1'] } } } } },
				predicates: { same: { value: true }, own: { value: true } },
				reads: expect.arrayContaining([{ from: { kind: 'predicate', name: 'same' }, to: { kind: 'formula', name: 'boxed' } }, { from: { kind: 'predicate', name: 'own' }, to: { kind: 'formula', name: 'seen' } }]),
			})
		expect(getExpressionDependencies(handle)!.formulas.seen!.transitiveNouns)
			.toEqual(['orders', 'team'])
	})
})

describe('records with open sets that are read through a ref', () => {
	// 修正前：對方在別的清單時 `defineExpression` 丟 Internal error；在同一份清單時不報錯，比成自己這一筆的集合。
	const box = { type: 'record', fields: { n: INTEGER, labels: setOf(TEXT, { maxItems: 2 }) } }
	const nouns = {
		nodes: { type: { type: 'list', identity: 'id', maxItems: 3, fields: { id: TEXT, next: { type: 'ref', list: 'nodes' }, box, spare: { ...box, optional: true } } } },
		links: { type: { type: 'list', maxItems: 3, fields: { to: { type: 'ref', list: 'nodes' }, maybe: { type: 'ref', list: 'nodes', optional: true }, box } } },
		one: { type: box },
	}
	const field = (name: string, ...follow: string[]): Written => ({ field: name, ...(follow.length > 0 ? { follow } : {}) })
	const box1 = (...labels: string[]): Written => ({ n: '1', labels })
	const inputs = {
		nodes: [
			{ id: 'a', next: 'b', box: box1('x'), spare: box1('z') },
			{ id: 'b', next: 'c', box: box1('y', 'x') },
			{ id: 'c', next: 'c', box: box1('z') },
		],
		links: [{ to: 'a', maybe: 'b', box: box1('x', 'y') }, { to: 'b', box: box1('z') }],
		one: box1('x', 'y'),
	}
	/** 清單的哪幾筆成立；求不出值時是原因。 */
	function kept(list: 'nodes' | 'links', where: Written): Written {
		const rows = inputs[list]
		return rows.map((_, index) => {
			const data = build(predicate({ op: 'exists', list, holds: where }), nouns)
			// 一次只留一筆當成讀的那一筆，對方照樣要在。
			const given = list === 'links' ? { ...inputs, links: [rows[index]] } : inputs
			const { status, value, diagnostic } = (evaluateExpression(data, given) as Written).predicates.p
			return status === 'value' ? value : diagnostic.code
		})
	}
	const counted = (list: string, where: Written): Written => (evaluateExpression(build(formula(INTEGER, { op: 'count', list, where }), nouns), inputs) as Written).formulas.f.value?.value

	it('compares with the item at the other end, one or more refs away', () => {
		expect(kept('links', op('eq', field('to', 'box'), field('box'))))
			.toEqual([false, false])
		expect(kept('links', op('eq', field('to', 'next', 'box'), field('box'))))
			.toEqual([true, true])
		expect(kept('links', op('neq', field('to', 'next', 'box'), field('to', 'box'))))
			.toEqual([true, true])
		expect(kept('links', op('eq', field('to', 'next', 'next', 'box'), field('to', 'next', 'box'))))
			.toEqual([false, true])
		expect(kept('links', op('eq', noun('one'), field('to', 'next', 'box'))))
			.toEqual([true, false])
	})

	it('does not take the item itself when the ref points into the same list', () => {
		expect(counted('nodes', op('eq', field('next', 'box'), field('box'))))
			.toBe('1')
		expect(counted('nodes', op('neq', field('next', 'next', 'box'), field('box'))))
			.toBe('2')
		expect(counted('nodes', op('eq', field('next', 'next', 'box'), field('next', 'box'))))
			.toBe('2')
		expect(counted('nodes', op('eq', field('next', 'box'), noun('one'))))
			.toBe('1')
	})

	it('also when the record is chosen or written out', () => {
		expect(counted('nodes', op('eq', { op: 'if', condition: op('eq', field('id'), text('a')), then: field('box'), else: field('next', 'box') }, field('box'))))
			.toBe('2')
		expect(counted('nodes', op('eq', { op: 'coalesce', args: [field('next', 'spare'), field('next', 'box')] }, field('box'))))
			.toBe('1')
		expect(counted('nodes', op('eq', { record: { n: integer('1'), labels: field('next', 'box', 'labels') } }, field('next', 'box'))))
			.toBe('3')
	})

	it('has no result when the ref or the record at the other end is not given', () => {
		expect(kept('links', op('eq', field('maybe', 'box'), field('box'))))
			.toEqual([true, 'VALUE_ABSENT'])
		expect(kept('links', op('eq', field('to', 'next', 'spare'), field('box'))))
			.toEqual(['VALUE_ABSENT', 'VALUE_ABSENT'])
	})

	it('gives the same answer as comparing the values of the inputs', () => {
		const labels = [[], ['x'], ['y'], ['x', 'y']]
		const same = (a: Written, b: Written): boolean => a.n === b.n && a.labels.length === b.labels.length && a.labels.every((item: string) => b.labels.includes(item))
		const random = (() => {
			let state = 7
			return (below: number): number => (state = state * 48271 % 2147483647) % below
		})()
		const chains = [[], ['next'], ['next', 'next'], ['next', 'next', 'next']]
		const cases = chains.flatMap(a => chains.map((b) => {
			const read = (chain: readonly string[]): Written => chain.length === 0 ? field('box') : field(chain[0]!, ...chain.slice(1), 'box')
			return { a, b, data: build(formula(INTEGER, { op: 'count', list: 'nodes', where: op('eq', read(a), read(b)) }), nouns) }
		}))
		for (let round = 0; round < 60; round++) {
			const nodes = ['a', 'b', 'c'].map(id => ({ id, next: ['a', 'b', 'c'][random(3)]!, box: { n: String(random(2)), labels: labels[random(4)]! } }))
			const follow = (node: Written, chain: readonly string[]): Written => chain.reduce(at => nodes.find(({ id }) => id === at.next)!, node)
			for (const { a, b, data } of cases) {
				expect((evaluateExpression(data, { nodes }) as Written).formulas.f.value.value, JSON.stringify({ a, b, nodes }))
					.toBe(String(nodes.filter(node => same(follow(node, a).box, follow(node, b).box)).length))
			}
		}
	})

	it('proves and refutes', () => {
		const two = { ...nouns.nodes, type: { ...nouns.nodes.type, maxItems: 2, fields: { id: { type: 'enum', values: ['a', 'b'] }, next: { type: 'ref', list: 'nodes' }, box: { type: 'record', fields: { labels: setOf(TEXT, { maxItems: 1 }) } } } } }
		const claim = (holds: Written): Written => checkExpression(build(predicate({ op: 'forall', list: 'nodes', holds }), { nodes: two }), { kind: 'always', predicate: 'p' })
		// 指到自己的那一筆一定相同；沒有這個條件就不一定。
		const equal = op('eq', field('next', 'box'), field('box'))
		expect(claim(op('any', op('neq', field('next'), field('id')), equal)))
			.toMatchObject({ status: 'proved' })
		const refuted = claim(equal)
		expect(refuted)
			.toMatchObject({ status: 'counterexample' })
		expect(JSON.stringify(refuted))
			.not
			.toContain('#')
	})

	it('compares what is read in different quantifiers, in either order', () => {
		// 修正前：外層的寫在前面時 `defineExpression` 丟內部錯誤，因為展開比較時只看得到外層那一筆。
		const same = (a: Written, b: Written): boolean => a.n === b.n && a.labels.length === b.labels.length && a.labels.every((item: string) => b.labels.includes(item))
		const at = (id: string): Written => inputs.nodes.find(node => node.id === id)!
		const outer = (...follow: string[]): Written => ({ field: 'next', of: 'a', ...(follow.length > 0 ? { follow } : {}) })
		const written = (labels: Written): Written => ({ record: { n: integer('1'), labels } })
		const chosen = { op: 'if', condition: op('eq', { field: 'id', of: 'a' }, text('a')), then: outer('box'), else: { field: 'box', of: 'a' } }
		/** 外層的運算元和它的值，裡層的運算元和它的值。 */
		const lefts: readonly (readonly [Written, (a: Written) => Written])[] = [
			[outer('box'), a => at(a.next).box],
			[outer('next', 'box'), a => at(at(a.next).next).box],
			[chosen, a => a.id === 'a' ? at(a.next).box : a.box],
			[op('coalesce', outer('spare'), outer('box')), a => at(a.next).spare ?? at(a.next).box],
			[written(outer('box', 'labels')), a => box1(...at(a.next).box.labels)],
		]
		const rights: readonly (readonly [Written, (c: Written) => Written])[] = [
			[{ field: 'to', of: 'c', follow: ['box'] }, c => at(c.to).box],
			[{ field: 'box', of: 'c' }, c => c.box],
			[written({ field: 'to', of: 'c', follow: ['next', 'box', 'labels'] }), c => box1(...at(at(c.to).next).box.labels)],
		]
		for (const [left, one] of lefts) {
			for (const [right, two] of rights) {
				for (const args of [[left, right], [right, left]]) {
					// 三層：中間那一層和比較無關，代號也不能弄錯。
					for (const wrap of [(holds: Written) => holds, (holds: Written) => ({ op: 'exists', list: 'nodes', as: 'b', holds: op('all', op('eq', { field: 'id', of: 'b' }, { field: 'next', of: 'a' }), holds) })]) {
						const total = { op: 'sum', list: 'nodes', as: 'a', of: { op: 'count', list: 'links', as: 'c', where: wrap(op('eq', ...args)) } }
						expect((evaluateExpression(build(formula(INTEGER, total), nouns), inputs) as Written).formulas.f.value?.value, JSON.stringify(args))
							.toBe(String(inputs.nodes.flatMap(a => inputs.links.filter(c => same(one(a), two(c)))).length))
					}
				}
			}
		}
	})

	it('proves and refutes across quantifiers', () => {
		const list = { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: { type: 'enum', values: ['a', 'b'] }, next: { type: 'ref', list: 'nodes' }, box: { type: 'record', fields: { labels: setOf(TEXT, { maxItems: 1 }) } } } } }
		const read = (of: string): Written => ({ field: 'next', of, follow: ['box'] })
		const claim = (holds: Written): Written => checkExpression(build(predicate({ op: 'forall', list: 'nodes', as: 'a', holds: { op: 'forall', list: 'nodes', as: 'c', holds } }), { nodes: list }), { kind: 'always', predicate: 'p' })
		for (const [a, c] of [['a', 'c'], ['c', 'a']] as const) {
			const equal = op('eq', read(a), read(c))
			expect([claim(equal).status, claim(op('any', op('neq', { field: 'next', of: 'a' }, { field: 'next', of: 'c' }), equal)).status])
				.toEqual(['counterexample', 'proved'])
		}
	})
})

describe('sets inside an optional record of a record', () => {
	// 修正前：中間那一層沒有給時，裡面的集合當成讀到沒有的值，整個求不出值；性質因此沒有反例，回報 `proved`。
	const small = { type: 'integer', min: '0', max: '3' }
	const bits = { type: 'integer', min: '0', max: '1' }
	const people = { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: TEXT } } }
	const lines = { type: 'list', maxItems: 2, fields: { labels: setOf(TEXT, { maxItems: 1 }) } }
	/** 裡面放什麼：型別，和它的一個值。 */
	const leaves: Readonly<Record<string, readonly [Written, Written]>> = {
		'text': [{ s: setOf(TEXT, { maxItems: 1 }) }, { s: ['x'] }],
		'an optional set': [{ s: setOf(TEXT, { maxItems: 1, optional: true }) }, {}],
		'integers': [{ s: setOf(bits) }, { s: ['1'] }],
		'refs': [{ s: setOf({ type: 'ref', list: 'people' }) }, { s: ['u'] }],
		'a set under a condition': [{ k: { type: 'enum', values: ['on', 'off'] }, s: setOf(TEXT, { maxItems: 1, onlyIf: { k: ['on'] } }) }, { k: 'off' }],
		'enum values': [{ s: { type: 'set', values: ['p', 'q'] } }, { s: ['p'] }],
		'a list': [{ s: lines }, { s: [{ labels: ['x'] }] }],
	}
	/** 一層和兩層可以不給的 `record`，以及由另一個欄位決定有沒有的 `record`。 */
	const layers: Readonly<Record<string, readonly [(leaf: Written) => Written, (value: Written) => readonly Written[]]>> = {
		one: [leaf => ({ n: small, i: { type: 'record', optional: true, fields: leaf } }), value => [{ n: '3' }, { n: '3', i: value }]],
		two: [leaf => ({ n: small, j: { type: 'record', optional: true, fields: { m: small, i: { type: 'record', optional: true, fields: leaf } } } }), value => [{ n: '3' }, { n: '3', j: { m: '1' } }, { n: '3', j: { m: '1', i: value } }]],
		conditional: [leaf => ({ n: small, on: { type: 'enum', values: ['yes', 'no'] }, i: { type: 'record', onlyIf: { on: ['yes'] }, fields: leaf } }), value => [{ n: '3', on: 'no' }, { n: '3', on: 'yes', i: value }]],
	}
	const lift = (value: Written): Written => value.type === 'record'
		? Object.fromEntries(Object.entries(value.fields)
				.map(([key, item]) => [key, lift(item)]))
		: value.type === 'set' ? value.values : value.type === 'list' ? value.items.map(lift) : value.value

	const cases = Object.keys(layers)
		.flatMap(layer => Object.keys(leaves)
			.map(leaf => [layer, leaf] as const))
	it.each(cases)('%s layer with %s is copied with that layer left out', (layer, leaf) => {
		const [fieldsOf, valuesOf] = layers[layer]!
		const [type, inside] = leaves[leaf]!
		const record = { type: 'record', fields: fieldsOf(type) }
		const values = valuesOf(inside)
		const nouns = { people, x: { type: record }, y: { type: record }, o: { type: { ...record, optional: true } }, flag: { type: { type: 'boolean' } } }
		const inner = layer === 'two' ? 'j' : 'i'
		const ways: Readonly<Record<string, readonly [Written, (given: Written) => Written]>> = {
			whole: [noun('y'), ({ y }) => y],
			chosen: [{ op: 'if', condition: op('eq', noun('flag'), { literal: { type: 'boolean', value: true } }), then: noun('x'), else: noun('y') }, ({ x, y, flag }) => flag ? x : y],
			first: [op('coalesce', noun('o'), noun('y')), ({ o, y }) => o ?? y],
			written: [{ record: { n: integer('3'), ...(layer === 'conditional' ? { on: noun('y', 'on') } : {}), [inner]: noun('y', inner) } }, ({ y }) => y],
		}
		for (const [way, [expression, pick]] of Object.entries(ways)) {
			// 裡面的清單不能由 `followUp` 換掉。
			const next = leaf === 'a list' ? undefined : build({ properties: { q: { followUp: { x: expression }, holds: op('eq', { ...noun('x'), run: 'followUp' }, noun('y')) } } }, nouns)
			const copied = build(formula(record, expression), nouns)
			const compared = build(predicate(op('eq', expression, noun('y'))), nouns)
			for (const x of values) {
				for (const y of values) {
					for (const o of [null, ...values]) {
						for (const flag of [true, false]) {
							const given = { people: [{ id: 'u' }], x, y, o, flag }
							const about = `${way} ${JSON.stringify(given)}`
							const want = pick(given)
							const equal = JSON.stringify(want) === JSON.stringify(y)
							const { status, value } = (evaluateExpression(copied, given) as Written).formulas.f
							expect([status, value && lift(value)], about)
								.toEqual(['value', want])
							expect((evaluateExpression(compared, given) as Written).predicates.p, about)
								.toEqual({ status: 'value', value: equal })
							if (next) {
								expect((evaluateExpressionProperty(next, 'q', given) as Written).outcome, about)
									.toBe(equal ? 'holds' : 'violated')
							}
						}
					}
				}
			}
			expect(proveExpression(copied, { kind: 'defined', formula: 'f' }).status, way)
				.toBe('proved')
			if (next) {
				expect(proveExpression(next, { kind: 'defined', property: 'q' }).status, way)
					.toBe('proved')
			}
		}
	})

	it('refutes a property that only fails when the inner record is left out', () => {
		for (const s of [setOf(TEXT, { maxItems: 1 }), { type: 'set', values: ['p', 'q'] }]) {
			const type = { type: 'record', fields: { n: small, i: { type: 'record', optional: true, fields: { s } } } }
			const handle = build({ properties: { q: { followUp: { one: noun('two') }, holds: op('any', op('isPresent', { ...noun('one', 'i'), run: 'followUp' }), op('lt', noun('two', 'n'), integer('3'))) } } }, { one: { type }, two: { type } })
			expect(evaluateExpressionProperty(handle, 'q', { one: { n: '0' }, two: { n: '3' } }))
				.toMatchObject({ outcome: 'violated' })
			for (const result of [proveExpression(handle, { kind: 'property', property: 'q' }), checkExpression(handle, { kind: 'property', property: 'q' })]) {
				expect(result)
					.toMatchObject({ status: 'counterexample', inputs: { two: { n: '3' } } })
				expect((result as Written).inputs.two)
					.not
					.toHaveProperty('i')
			}
		}
	})

	it('still has no value when the author reads the set through the missing record', () => {
		const type = { type: 'record', fields: { n: small, i: { type: 'record', optional: true, fields: { s: setOf(TEXT, { maxItems: 1 }) } } } }
		const handle = build({ formulas: { f: { type: setOf(TEXT), expression: noun('one', 'i', 's') }, r: { type, expression: noun('one') }, g: { type: setOf(TEXT), expression: { formula: 'r', follow: ['i', 's'] } } } }, { one: { type } })
		const { f, r, g } = (evaluateExpression(handle, { one: { n: '1' } }) as Written).formulas
		expect([f.diagnostic?.code, r.status, g.diagnostic?.code])
			.toEqual(['VALUE_ABSENT', 'value', 'VALUE_ABSENT'])
	})
})

describe('results of a definition with records', () => {
	it('cannot be changed by what a caller does with an earlier result', () => {
		// 修正前：診斷和比較的 `path` 是定義裡的那一份，改了之後每次的結果都錯。
		for (const extra of [{}, { labels: setOf(TEXT, { maxItems: 1 }) }] as Written[]) {
			const type = { type: 'record', fields: { n: INTEGER, ...extra } }
			const handle = build({
				formulas: { r: { type, expression: { record: { n: noun('maybe'), ...(extra.labels ? { labels: noun('one', 'labels') } : {}) } } } },
				predicates: { p: { predicate: op('gt', noun('one', 'n'), integer('1')) } },
				properties: { q: { followUp: { one: { record: { n: noun('maybe'), ...(extra.labels ? { labels: noun('one', 'labels') } : {}) } } }, holds: { predicate: 'p' } } },
			}, { one: { type }, maybe: { type: { ...INTEGER, optional: true } } })
			const inputs = { one: { n: '1', ...(extra.labels ? { labels: [] } : {}) }, maybe: null }
			const run = (): Written => [evaluateExpression(handle, inputs, { comparisons: true }), evaluateExpressionProperty(handle, 'q', inputs)]
			const before = JSON.stringify(run())
			const [{ formulas, comparisons }, { diagnostic }] = run()
			for (const { path } of [formulas.r.diagnostic, ...comparisons, diagnostic]) {
				// 凍結的丟 TypeError；不管丟不丟，後面的結果都不能變。
				try {
					path.push('changed')
				}
				catch (error) {
					expect(error)
						.toBeInstanceOf(TypeError)
				}
			}
			expect(JSON.stringify(run()))
				.toBe(before)
		}
	})
})

describe('analyses of open sets', () => {
	const about = predicate(op('subset', noun('tags'), op('union', noun('tags'), noun('more'))))

	it('proves and refutes', () => {
		const handle = build({
			formulas: { all: { type: setOf(TEXT, { maxItems: 5 }), expression: op('union', noun('tags'), op('coalesce', noun('more'), texts())) } },
			predicates: {
				kept: { predicate: op('subset', noun('tags'), { formula: 'all' }) },
				few: { predicate: op('lte', count({ formula: 'all' }), integer('2')) },
				given: { predicate: op('contains', op('union', noun('tags'), noun('more')), noun('word')) },
			},
		})
		expect(proveExpression(handle, 'kept').status)
			.toBe('proved')
		// 3 個加 3 個，放不進 5 個。
		const range = proveExpression(handle, { kind: 'range', formula: 'all' }) as Written
		expect([range.status, range.inputs.tags.length, range.inputs.more.length])
			.toEqual(['counterexample', 3, 3])
		expect(checkExpression(handle, 'few') as Written)
			.toMatchObject({ status: 'counterexample', minimal: true, inputs: { tags: [], more: [expect.any(String), expect.any(String), expect.any(String)] } })
		expect(sampleExpression(handle, { kind: 'given', predicate: 'given' }) as Written)
			.toMatchObject({ status: 'counterexample', inputs: { tags: [], more: null, word: expect.any(String) } })
	})

	it('takes -0 and 0 in two literals as one value', () => {
		const both = op('union', integers('-0'), integers('0'))
		const handle = build({
			formulas: { f: { type: setOf(INTEGER), expression: both }, one: { type: setOf(INTEGER, { maxItems: 1 }), expression: both }, c: { type: INTEGER, expression: count({ formula: 'f' }) } },
			predicates: { single: { predicate: op('eq', { formula: 'c' }, integer('1')) }, twice: { predicate: op('eq', { formula: 'c' }, integer('2')) } },
			properties: { next: { followUp: { ports: both }, holds: op('subset', { ...noun('ports'), run: 'followUp' }, integers('0')) } },
		}, { ports: NOUNS.ports })
		expect(evaluateExpression(handle, {}, { formulas: ['f', 'one', 'c'], predicates: [] }))
			.toMatchObject({ formulas: { f: { value: { values: ['0'] } }, one: { value: { values: ['0'] } }, c: { value: { value: '1' } } } })
		expect(['single', 'twice'].map(name => checkExpression(handle, { kind: 'always', predicate: name }).status))
			.toEqual(['proved', 'counterexample'])
		expect(evaluateExpressionProperty(handle, 'next', { ports: [] }))
			.toMatchObject({ outcome: 'holds', followUp: { ports: ['0'] } })
	})

	it('answers as an input for every noun that the author wrote', () => {
		// 化簡之後用不到 `tags` 和 `ports`，反例仍然要能直接拿去求值。
		const handle = build(predicate(op('all', op('isPresent', noun('tags')), op('contains', texts('a'), noun('word')), op('subset', integers(), noun('ports')))))
		const { inputs } = proveExpression(handle, 'p') as Written
		expect(Object.keys(inputs)
			.sort())
			.toEqual(['ports', 'tags', 'word'])
		expect(evaluateExpression(handle, inputs))
			.toMatchObject({ predicates: { p: { value: false } } })
	})

	it('gives a list that is only reached along a ref, also when that part is simplified away', () => {
		const kinds = { type: { type: 'list', identity: 'id', maxItems: 2, fields: { id: TEXT, labels: setOf(TEXT, { maxItems: 2 }) } } }
		const nouns = { kinds, one: { type: { type: 'list', maxItems: 1, fields: { k: { type: 'ref', list: 'kinds' } } } }, tags: NOUNS.tags }
		// `tags` 一定有值，後面沿 ref 讀的整個化簡掉。
		const first = op('coalesce', noun('tags'), { op: 'unionOver', list: 'one', as: 'x', of: { field: 'k', of: 'x', follow: ['labels'] } })
		const empty = { op: 'unionOver', list: 'kinds', of: { literal: { type: 'set', values: [] } } }
		const handle = build({
			formulas: {
				all: { type: setOf(TEXT), expression: first },
				// 型別裡的 ref 不是輸入：`kinds` 還是化簡掉了。
				boxed: { type: { type: 'record', fields: { p: setOf({ type: 'ref', list: 'kinds' }), q: setOf(TEXT) } }, expression: { record: { p: empty, q: noun('tags') } } },
			},
			predicates: { direct: { predicate: op('isEmpty', first) }, named: { predicate: op('isEmpty', { formula: 'all' }) }, field: { predicate: op('isEmpty', { formula: 'boxed', follow: ['q'] }) } },
			properties: { plain: { holds: op('isEmpty', first) }, given: { assume: op('isEmpty', first), holds: op('contains', noun('tags'), text('a')) } },
		}, nouns)
		for (const name of ['direct', 'named', 'field']) {
			for (const kind of ['always', 'never'] as const) {
				const { status, inputs } = checkExpression(handle, { kind, predicate: name }) as Written
				expect([status, Object.keys(inputs)
					.includes('kinds')], `${kind} ${name}`)
					.toEqual(['counterexample', true])
				expect(evaluateExpression(handle, inputs, { formulas: [], predicates: [name] }), `${kind} ${name}`)
					.toMatchObject({ success: true, predicates: { [name]: { value: kind === 'never' } } })
			}
		}
		for (const name of ['plain', 'given']) {
			const { status, inputs } = checkExpression(handle, { kind: 'property', property: name }) as Written
			expect(status)
				.toBe('counterexample')
			expect(evaluateExpressionProperty(handle, name, inputs))
				.toMatchObject({ success: true, outcome: 'violated' })
		}
	})

	it('gives every noun also when only the own reads of a definition are asked', () => {
		const handle = build({
			// `more` 沒有值時用空的集合，不會走到 `tags`；`named` 隔著一個公式。
			formulas: { f: { type: setOf(TEXT, { maxItems: 3 }), expression: op('coalesce', noun('more'), texts(), noun('tags')) }, g: { type: setOf(TEXT), expression: op('union', { formula: 'f' }, texts()) } },
			predicates: { p: { predicate: op('subset', noun('more'), { formula: 'f' }) }, named: { predicate: op('subset', noun('more'), { formula: 'g' }) } },
			properties: { q: { holds: op('subset', noun('more'), { formula: 'g' }) } },
		})
		for (const claim of [{ kind: 'given', predicate: 'p' }, { kind: 'given', predicate: 'named' }, { kind: 'given', property: 'q' }] as Written[]) {
			for (const { status, inputs } of [proveExpression(handle, { ...claim, own: true }), checkExpression(handle, { ...claim, own: true })] as Written[]) {
				expect([status, Object.keys(inputs)
					.sort()], JSON.stringify(claim))
					.toEqual(['counterexample', ['more', 'tags']])
				expect(claim.property ? evaluateExpressionProperty(handle, 'q', inputs) : evaluateExpression(handle, inputs, { formulas: [], predicates: [claim.predicate] }), JSON.stringify(claim))
					.toMatchObject({ success: true })
			}
		}
	})

	it('proves up to a size when a set has no limit, and takes the limit from the values when it can', () => {
		const nouns = { a: { type: setOf(TEXT) }, b: { type: setOf({ type: 'integer', min: '1', max: '3' }) }, c: { type: setOf(USER) }, users: USERS }
		const open = build(predicate(op('lte', op('add', count(noun('a')), integer('0')), op('add', count(noun('a')), integer('1')))), nouns)
		expect(proveExpression(open, 'p'))
			.toEqual({ status: 'incomplete', reason: 'unbounded-list', method: 'linear', diagnostics: [{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['nouns', 'a'], message: 'The set a has no maxItems, so it cannot be expanded' }] })
		expect(checkExpression(open, 'p', { samples: 20 }))
			.toMatchObject({ status: 'sampled', bounded: { size: expect.any(Number) } })
		for (const name of ['b', 'c']) {
			expect(proveExpression(build(predicate(op('lte', count(noun(name)), integer('3'))), nouns), 'p').status)
				.toBe('proved')
		}
		// 每一筆的集合各有上限，讀全部的筆時要乘以筆數。
		const whole = build(predicate(op('lte', { op: 'sum', list: 'orders', of: count({ field: 'tags' }) }, integer('2'))))
		expect(proveExpression(whole, 'p').status)
			.toBe('counterexample')
		const over = build(predicate(op('lte', count({ op: 'unionOver', list: 'orders', of: { field: 'tags' } }), integer('2'))))
		expect(proveExpression(over, 'p').status)
			.toBe('counterexample')
	})

	it('analyzes ranges by the values, and monotonicity by one more value', () => {
		const handle = build({ formulas: {
			f: { type: setOf(INTEGER, { optional: true }), expression: op('union', noun('ports'), integers('9')) },
			n: { type: INTEGER, expression: count(noun('ports')) },
			same: { type: INTEGER, expression: op('add', noun('port'), integer('1')) },
		} })
		expect(analyzeExpressionRanges(handle))
			.toMatchObject({ formulas: { f: { type: 'set', of: { min: '0', max: '9' } }, n: { min: '0', max: '6' } } })
		expect(analyzeExpressionMonotonicity(handle))
			.toEqual({ success: true, monotonic: [{ formula: 'n', noun: 'ports', direction: 'nondecreasing' }, { formula: 'same', noun: 'port', direction: 'nondecreasing' }] })
	})

	it('finds branches and boundary inputs', () => {
		const handle = build(formula(setOf(TEXT), { op: 'if', condition: op('gte', count(noun('tags')), integer('2')), then: noun('tags'), else: { op: 'if', condition: op('gt', count(noun('tags')), integer('4')), then: texts('never'), else: texts() } }))
		const { branches } = analyzeExpressionBranches(handle) as Written
		expect(branches.map(({ path, branch, status }: Written) => [path.join('.'), branch, status]))
			.toEqual([['formulas.f.expression', 'then', 'reached'], ['formulas.f.expression', 'else', 'reached'], ['formulas.f.expression.else', 'then', 'unreachable'], ['formulas.f.expression.else', 'else', 'reached']])
		const [{ path }] = getExpressionComparisons(handle) as Written
		const { points } = findExpressionBoundaryInputs(handle, [{ path, step: 0 }, { path, step: -1 }]) as Written
		expect(points.map(({ inputs }: Written) => inputs.tags.length))
			.toEqual([2, 1])
	})

	it('runs properties with a second input', () => {
		const handle = build({ predicates: { unwatched: { predicate: { op: 'forall', list: 'orders', holds: { op: 'not', args: [op('isPresent', { field: 'watchers' })] } } } }, properties: {
			added: { followUp: { tags: op('union', noun('tags'), texts('new')) }, holds: op('contains', { ...noun('tags'), run: 'followUp' }, text('new')) },
			gone: { followUp: { more: { absent: true } }, holds: op('isPresent', { ...noun('more'), run: 'followUp' }) },
			boxed: { assume: op('isPresent', noun('box')), followUp: { box: { record: { labels: noun('box', 'labels'), ports: integers('7') } } }, holds: op('contains', { ...noun('box', 'ports'), run: 'followUp' }, integer('7')) },
			moved: { followUp: { orders: { op: 'map', set: { watchers: { absent: true } } } }, holds: { predicate: 'unwatched', run: 'followUp' } },
		} })
		const inputs = { tags: ['a'], more: ['m'], box: { labels: ['x'] }, users: [{ id: 'u' }], orders: [{ tags: [], by: 'u', watchers: ['u'] }] }
		const run = (name: string, given: Written = inputs): Written => evaluateExpressionProperty(handle, name, given)
		expect([run('added'), run('gone').outcome, run('boxed').outcome, run('moved').outcome])
			.toEqual([{ success: true, outcome: 'holds', followUp: expect.objectContaining({ tags: ['a', 'new'] }) }, 'violated', 'holds', 'holds'])
		// 第二組輸入放不進名詞的 maxItems。
		expect(run('added', { ...inputs, tags: ['a', 'b', 'c'] }))
			.toMatchObject({ outcome: 'discarded', diagnostic: { code: 'INPUT_OUT_OF_RANGE', path: ['properties', 'added', 'followUp', 'tags'] } })
		expect(['added', 'gone', 'boxed', 'moved'].map(property => proveExpression(handle, { kind: 'property', property }).status))
			.toEqual(['proved', 'counterexample', 'proved', 'proved'])
	})

	it('counts a value once when several items have it, also in the proof of a formula', () => {
		const nouns = { rows: { type: { type: 'list', maxItems: 3, fields: { bits: setOf({ type: 'integer', min: '0', max: '1' }) } } } }
		const total = count({ formula: 'all' })
		const handle = build({
			formulas: { all: { type: setOf(INTEGER), expression: { op: 'unionOver', list: 'rows', of: { field: 'bits' } } } },
			predicates: { two: { predicate: op('lte', total, integer('2')) }, one: { predicate: op('lte', total, integer('1')) } },
		}, nouns)
		expect([proveExpression(handle, 'two').status, proveExpression(handle, 'one').status])
			.toEqual(['proved', 'counterexample'])
	})

	it('reports a follow-up without a value, also when it changes nothing', () => {
		const handle = build({ properties: {
			same: { followUp: { tags: { op: 'if', condition: op('isEmpty', noun('more')), then: noun('tags'), else: noun('tags') } }, holds: op('subset', { ...noun('tags'), run: 'followUp' }, noun('tags')) },
			moved: { followUp: { tags: noun('more') }, holds: op('isEmpty', texts()) },
		} })
		for (const [property, path] of [['same', ['condition', 'args', 0]], ['moved', []]] as const) {
			const diagnostic = { code: 'VALUE_ABSENT', path: ['properties', property, 'followUp', 'tags', ...path], absent: { noun: 'more' } }
			expect(evaluateExpressionProperty(handle, property, { tags: [], more: null }))
				.toMatchObject({ outcome: 'failed', diagnostic })
			// 讀到沒有的值是這個性質自己的，證明和抽樣都要找得到。
			for (const own of [{}, { own: true }] as const) {
				expect(proveExpression(handle, { kind: 'given', property, ...own }))
					.toMatchObject({ status: 'counterexample', inputs: { more: null } })
			}
			expect(checkExpression(handle, { kind: 'given', property }))
				.toMatchObject({ status: 'counterexample', inputs: { more: null }, diagnostic })
		}
		// 每一組輸入的新內容都求不出值，所以這個性質什麼都檢查不到，不成立的 `holds` 也沒有反例。
		const never = build({ properties: { q: { assume: { op: 'not', args: [op('isPresent', noun('more'))] }, followUp: { tags: noun('more') }, holds: op('isEmpty', texts('a')) } } })
		expect(['vacuous', 'property'].map(kind => proveExpression(never, { kind, property: 'q' } as never).status))
			.toEqual(['proved', 'proved'])
	})

	it('explains an unknown mutant with the names of the author', () => {
		const nouns = { a: { type: setOf(TEXT) }, b: { type: setOf(TEXT, { optional: true }) } }
		const sizes = (name: string): Written => op('gte', count(op('coalesce', noun(name), texts())), integer('0'))
		const { results } = assessExpressionMutants(build(predicate(sizes('b')), { b: nouns.b }), [], { samples: 5 }) as Written
		expect(results.find(({ verdict }: Written) => verdict === 'unknown').diagnostics)
			.toEqual([{ code: 'PROOF_UNSUPPORTED', severity: 'incomplete', path: ['nouns', 'b'], message: 'The set b has no maxItems, so it cannot be expanded' }])
	})

	it('assesses mutants and compares results by value', () => {
		const handle = build(formula(setOf(INTEGER), { op: 'if', condition: op('contains', noun('ports'), integer('5')), then: integers('5'), else: noun('ports') }))
		const { mutants } = generateExpressionMutants(handle) as Written
		expect(mutants.map(({ change, path }: Written) => [change, path.join('.')]))
			.toEqual([['decrease', 'formulas.f.expression.condition.args.1'], ['increase', 'formulas.f.expression.condition.args.1']])
		// 預期值寫成另一種寫法，仍然是同一個集合。
		const vector = { inputs: { ports: ['5', '1'] }, formulas: { f: ['5.0'] } }
		expect(assessExpressionMutants(handle, [vector]))
			.toMatchObject({ results: [{ verdict: 'killed', vector: 0 }, { verdict: 'killed', vector: 0 }] })
		const value = (evaluateExpression(handle, { ports: ['0', '1'] }) as Written).formulas.f.value
		expect([['1.0', '0'], ['0'], ['0', '0'], ['x', '1'], 'x', null].map(expected => compareExpressionValue(handle, 'f', value, expected as never)))
			.toEqual(['same', 'different', 'different', 'different', 'different', 'different'])
	})

	it('never shows the names it is written out with', () => {
		const handle = build({ ...about, properties: { q: { followUp: { more: noun('tags') }, holds: op('isEmpty', { ...noun('more'), run: 'followUp' }) } } })
		const all = [getExpressionDependencies(handle), getExpressionComparisons(handle), analyzeExpressionRanges(handle), checkExpression(handle, 'p'), checkExpression(handle, { kind: 'property', property: 'q' }), proveExpression(handle, 'p', { limits: { maxVariables: 1 } }), evaluateExpression(handle, { tags: [], more: null })]
		expect(JSON.stringify(all))
			.not
			.toContain('#')
	})
})
