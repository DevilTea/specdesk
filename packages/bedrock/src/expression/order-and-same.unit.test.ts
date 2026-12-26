import type { ExpressionExpectedValue, ExpressionMutantVector } from './index'
// 清單的順序和相同（補格式組 2b）：`ordered`、`{ position }`，和整份清單的 `eq`、`neq`。結論和一個直接用陣列比的求值器對照，它和 lowering.ts 的展開無關。
import type { ExpressionDefinition, ExpressionInputs, ExpressionNode, ExpressionOutputValue, ExpressionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { MAX_BOUNDED_SIZE, proveWithinSize } from './bounded-proof'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, analyzeExpressionRanges, assessExpressionMutants, checkExpression, checkExpressionShape, compareExpressionValue, defineExpression, evaluateExpression, evaluateExpressionProperty, expressionValueSchema, findExpressionBoundaryInputs, getExpressionComparisons, proveExpression, sampleExpression } from './index'
import { AUDIT_UNFINISHED } from './proof-audit'

type Item = Readonly<Record<string, unknown>>
const node = (value: unknown): ExpressionNode => value as ExpressionNode
const field = (name: string, of?: string, follow?: readonly string[]): ExpressionNode => ({ field: name, ...(of === undefined ? {} : { of }), ...(follow ? { follow } : {}) })
const noun = (name: string, ...follow: string[]): ExpressionNode => ({ noun: name, ...(follow.length > 0 ? { follow } : {}) })
const position = (of: string): ExpressionNode => ({ position: of })
const int = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const is = (op: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const all = (...args: ExpressionPredicate[]): ExpressionPredicate => ({ op: 'all', args })
const any = (...args: ExpressionPredicate[]): ExpressionPredicate => ({ op: 'any', args })
const not = (arg: ExpressionPredicate): ExpressionPredicate => ({ op: 'not', args: [arg] })
const each = (op: 'forall' | 'exists', list: string | ExpressionNode, as: string, holds: ExpressionPredicate): ExpressionPredicate => ({ op, list, as, holds } as ExpressionPredicate)
const count = (list: string | ExpressionNode, more: object = {}): ExpressionNode => node({ op: 'count', list, ...more })

function defined(definition: unknown) {
	const result = defineExpression(definition as ExpressionDefinition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
function problems(definition: unknown): readonly string[] {
	return defineExpression(definition as ExpressionDefinition).diagnostics
		.map(({ code, path, message }) => `${code} ${path.join('/')}: ${message}`)
}
const handles = new Map<string, ReturnType<typeof defined>>()
/** 兩份這種清單（或 record）相不相同；求不出值時是診斷碼。 */
function same(type: object, a: unknown, b: unknown): unknown {
	const key = JSON.stringify(type)
	const handle = handles.get(key) ?? defined({ nouns: { a: { type }, b: { type } }, predicates: { same: { predicate: is('eq', noun('a'), noun('b')) }, differ: { predicate: is('neq', noun('a'), noun('b')) } } })
	handles.set(key, handle)
	const result = evaluateExpression(handle, { a, b } as ExpressionInputs)
	if (!result.success)
		return result.diagnostics.map(item => item.code)
	const [x, y] = [result.predicates.same!, result.predicates.differ!]
	if (x.status !== 'value' || y.status !== 'value')
		return x.status === 'failed' && y.status === 'failed' ? x.diagnostic.code : 'disagrees'
	return x.value === !y.value ? x.value : 'disagrees'
}
const digit = { type: 'integer', min: '0', max: '2' } as const
const plain = { type: 'list', maxItems: 3, fields: { n: digit } } as const
const ordered = { ...plain, ordered: true } as const
const rows = (...values: number[]): readonly Item[] => values.map(n => ({ n: String(n) }))

describe('the format', () => {
	it('takes ordered as true or not at all, and publishes it', () => {
		const shape = (type: object) => checkExpressionShape(type, 'type').diagnostics
			.map(({ code, path, message }) => `${code} ${path.join('/')}: ${message}`)
		expect([shape(ordered), shape({ ...plain, ordered: false }), shape({ ...plain, fields: { deep: { ...plain, ordered: 1 } } })])
			.toEqual([[], ['SHAPE_INVALID ordered: ordered is true or left out'], ['SHAPE_INVALID fields/deep/ordered: ordered is true or left out']])
		const schema = (type: object) => (expressionValueSchema(type as never) as { schema: object }).schema
		expect(schema(ordered))
			.toMatchObject({ 'x-bedrock-ordered': true, 'description': 'The order of the items is part of the value' })
		expect(schema({ ...ordered, identity: 'n', fields: { n: { type: 'integer' } } }))
			.toMatchObject({ 'x-bedrock-identity': 'n', 'x-bedrock-ordered': true, 'description': 'Items have distinct values of n; standard validators do not check this. The order of the items is part of the value' })
		expect(schema(plain))
			.not.toHaveProperty('x-bedrock-ordered')
	})

	it('names the item whose position it reads', () => {
		const shape = (value: unknown, kind: 'expression' | 'predicate' = 'expression') => checkExpressionShape(value, kind).diagnostics
			.map(({ code, path }) => `${code} ${path.join('/')}`)
		expect(shape({ op: 'sum', list: 'l', as: 'x', of: position('x') }))
			.toEqual([])
		expect(shape({ op: 'sum', list: 'l', as: 'x', of: position('y') }))
			.toEqual(['UNKNOWN_ITEM of/position'])
		// 沒有代號時，和 `of` 寫了不存在的代號相同。
		expect(shape({ op: 'sum', list: 'l', of: position('x') }))
			.toEqual(['UNKNOWN_ITEM of/position'])
		expect(shape(position('x')))
			.toEqual(['FIELD_OUTSIDE_LIST '])
		expect(shape({ op: 'sum', list: 'l', as: 'x', of: { position: 'x', of: 'x' } }))
			.toEqual(['SHAPE_INVALID of'])
		expect(shape({ op: 'sum', list: 'l', as: 'x', of: { position: true } }))
			.toEqual(['SHAPE_INVALID of'])
		// 展開之後才有的寫法，作者不能寫。
		expect(shape({ op: 'count', list: 'l', as: 'x', at: 'x' }))
			.toEqual(['SHAPE_INVALID '])
		expect(shape({ op: 'count', list: 'l', run: 'followUp' }))
			.toEqual(['SHAPE_INVALID '])
	})

	it('asks for ordered on the list whose positions are read', () => {
		const p = (type: object, predicate: ExpressionPredicate) => problems({ nouns: { l: { type } }, predicates: { p: { predicate } } })
		const first = each('forall', 'l', 'x', is('eq', position('x'), int(1)))
		expect(p(ordered, first))
			.toEqual([])
		expect(p(plain, first))
			.toEqual(['TYPE_MISMATCH predicates/p/predicate/holds/args/0: The order of the items of l is not part of its value, so an item has no position; declare "ordered": true on the list'])
		// 看的是那一筆自己的清單，不是外面的。
		const nest = (outer: object, inner: object) => ({ ...plain, ...outer, fields: { deep: { ...plain, ...inner } } })
		const inside = (of: string) => each('forall', 'l', 'x', each('forall', field('deep', 'x'), 'y', is('eq', position(of), int(1))))
		expect([p(nest({ ordered: true }, {}), inside('x')).length, p(nest({ ordered: true }, {}), inside('y')).length, p(nest({}, { ordered: true }), inside('x')).length, p(nest({}, { ordered: true }), inside('y')).length])
			.toEqual([0, 1, 1, 0])
		// 沒有單位的整數。
		expect(p(ordered, each('forall', 'l', 'x', is('eq', position('x'), node({ literal: { type: 'integer', value: '1', unit: { kg: 1 } } })))))
			.toEqual([expect.stringMatching(/^UNIT_MISMATCH/)])
	})

	it('takes ordered as part of the type', () => {
		expect(problems({ nouns: { a: { type: plain }, b: { type: ordered } }, predicates: { p: { predicate: is('eq', noun('a'), noun('b')) } } }))
			.toEqual(['TYPE_MISMATCH predicates/p/predicate: Cannot compare two lists of different types; two lists have the same type only when both take it from the same list'])
		const record = (deep: object) => ({ type: 'record', fields: { deep } })
		expect(problems({ nouns: { a: { type: plain } }, formulas: { f: { type: record(ordered), expression: { record: { deep: noun('a') } } } } }))
			.toEqual([expect.stringMatching(/^TYPE_MISMATCH formulas\/f: The expression is a list of a different type/)])
		expect(problems({ nouns: { a: { type: record(plain) }, b: { type: record(ordered) } }, predicates: { p: { predicate: is('eq', noun('a'), noun('b')) } } }))
			.toEqual([expect.stringMatching(/^TYPE_MISMATCH predicates\/p\/predicate: Field deep: Cannot compare two lists of different types/)])
	})

	it('compares the lists of an item only with eq and neq, and not through a ref', () => {
		const items = { type: 'list', identity: 'id', maxItems: 2, fields: { id: { type: 'text' }, up: { type: 'ref', list: 'items' }, deep: plain, box: { type: 'record', fields: { deep: plain } } } }
		const p = (predicate: ExpressionPredicate) => problems({ nouns: { items: { type: items } }, predicates: { p: { predicate: each('forall', 'items', 'x', predicate) } } })
		expect(p(is('eq', field('deep', 'x'), field('box', 'x', ['deep']))))
			.toEqual([])
		expect(p(is('neq', field('box', 'x'), node({ record: { deep: field('deep', 'x') } }))))
			.toEqual([])
		expect(p(is('lt', field('deep', 'x'), field('deep', 'x'))))
			.toEqual([0, 1].map(index => expect.stringMatching(new RegExp(`^TYPE_MISMATCH predicates/p/predicate/holds/args/${index}: deep is a list inside each item of items`))))
		for (const read of [field('up', 'x', ['deep']), field('up', 'x', ['box'])]) {
			expect(p(is('eq', read, read))[0])
				.toMatch(/goes through a ref; a list is only read from the item it belongs to$/)
		}
		// 條件裡的不是比的值。
		expect(p(is('eq', node({ op: 'if', condition: is('gt', field('deep', 'x'), int(1)), then: field('deep', 'x'), else: field('deep', 'x') }), field('deep', 'x')))[0])
			.toMatch(/deep is a list inside each item of items/)
	})

	it('stops at the size of the definition when the lists come from many places, or nest deeply', () => {
		const many = Object.fromEntries(Array.from({ length: 3_000 }, (_, index) => [`l${index}`, { type: { type: 'record', fields: { l: { ...plain, optional: true } } } }]))
		expect(problems({ nouns: { ...many, a: { type: plain } }, predicates: { p: { predicate: is('eq', noun('a'), node({ op: 'coalesce', args: [...Object.keys(many)
			.map(name => noun(name, 'l')), noun('a')] })) } } }))
			.toEqual([expect.stringMatching(/^DEFINITION_LIMIT/)])
		const deep = (depth: number): object => ({ ...plain, fields: { n: digit, ...(depth === 0 ? {} : { deep: deep(depth - 1) }) } })
		const type = deep(20)
		expect(problems({ nouns: { a: { type }, b: { type } }, predicates: { p: { predicate: is('eq', noun('a'), noun('b')) } } }))
			.toEqual([expect.stringMatching(/^DEFINITION_LIMIT/)])
	})
})

describe('evaluation', () => {
	it('compares an ordered list position by position, and the others as a multiset', () => {
		expect([same(plain, rows(1, 2), rows(2, 1)), same(ordered, rows(1, 2), rows(2, 1)), same(ordered, rows(1, 2), rows(1, 2))])
			.toEqual([true, false, true])
		// 出現兩次和一次不相同；筆數一樣、次數不一樣也不相同。
		expect([same(plain, rows(1, 1), rows(1)), same(plain, rows(1, 1, 2), rows(1, 2, 2)), same(plain, rows(1, 2, 1), rows(2, 1, 1)), same(ordered, rows(1, 1), rows(1)), same(plain, [], []), same(plain, [], rows(1))])
			.toEqual([false, false, true, false, true, false])
	})

	it('compares every field: absent, sets, records and lists in turn', () => {
		const optional = { ...plain, fields: { n: { ...digit, optional: true }, deep: { ...plain, optional: true }, box: { type: 'record', optional: true, fields: { tags: { type: 'set', values: ['s', 't'] }, deep: { ...ordered } } } } }
		const pair = (a: Item, b: Item) => same(optional, [a], [b])
		expect([pair({}, {}), pair({}, { n: '0' }), pair({ deep: [] }, {}), pair({ deep: [] }, { deep: [] }), pair({ deep: rows(1, 2) }, { deep: rows(2, 1) })])
			.toEqual([true, false, false, true, true])
		const box = (tags: string[], ...values: number[]) => ({ box: { tags, deep: rows(...values) } })
		expect([pair(box(['s', 't'], 1), box(['t', 's'], 1)), pair(box(['s'], 1), box(['s', 't'], 1)), pair(box([], 1, 2), box([], 2, 1)), pair(box([]), {})])
			.toEqual([true, false, false, false])
	})

	it('has no value when a list compared directly has none, and compares absent fields', () => {
		const record = { type: 'record', fields: { deep: { ...plain, optional: true } } }
		const handle = defined({ nouns: { a: { type: record }, b: { type: record } }, predicates: { lists: { predicate: is('eq', noun('a', 'deep'), noun('b', 'deep')) }, own: { predicate: is('eq', noun('a', 'deep'), noun('a', 'deep')) }, records: { predicate: is('eq', noun('a'), noun('b')) } } })
		const ask = (a: Item, b: Item) => {
			const result = evaluateExpression(handle, { a, b } as ExpressionInputs)
			return result.success && Object.values(result.predicates)
				.map(item => item.status === 'value' ? item.value : item.diagnostic.code)
		}
		expect([ask({}, {}), ask({ deep: [] }, {}), ask({ deep: rows(1) }, { deep: rows(1) })])
			.toEqual([['VALUE_ABSENT', 'VALUE_ABSENT', true], ['VALUE_ABSENT', true, false], [true, true, true]])
	})

	it('counts the positions of each list from 1', () => {
		const handle = defined({
			nouns: { l: { type: { ...plain, ordered: true, fields: { deep: ordered } } } },
			formulas: {
				outer: { type: { type: 'integer' }, expression: { op: 'sum', list: 'l', as: 'x', of: position('x') } },
				// 每一筆：外面的位置乘 10 加上裡面的位置。
				both: { type: { type: 'integer' }, expression: { op: 'sum', list: 'l', as: 'x', of: { op: 'sum', list: field('deep', 'x'), as: 'y', of: { op: 'add', args: [{ op: 'mul', args: [position('x'), int(10)] }, position('y')] } } } },
				last: { type: { type: 'integer' }, expression: { op: 'sum', list: 'l', as: 'x', of: count(field('deep', 'x')), where: is('eq', position('x'), count('l')) } },
			},
		})
		const result = evaluateExpression(handle, { l: [{ deep: rows(0) }, { deep: [] }, { deep: rows(0, 0) }] } as unknown as ExpressionInputs)
		expect(result.success && Object.values(result.formulas)
			.map(item => item.status === 'value' && (item.value as { value: string }).value))
			.toEqual(['6', String(11 + 31 + 32), '2'])
	})

	it('names an item without a name when it compares its lists', () => {
		const list = { type: 'list', maxItems: 2, fields: { n: digit, a: plain, b: plain } }
		const equal = is('eq', field('a'), field('b'))
		const handle = defined({
			nouns: { l: { type: list }, m: { type: list } },
			predicates: { every: { predicate: { op: 'forall', list: 'l', holds: equal } } },
			properties: { marked: { followUp: { l: { op: 'map', set: { n: { op: 'if', condition: equal, then: int(1), else: int(0) } } } }, holds: is('eq', node({ noun: 'l', run: 'followUp' }), noun('m')) } },
		})
		const l = [{ n: '2', a: rows(1, 2), b: rows(2, 1) }, { n: '2', a: rows(1), b: [] }]
		const m = [{ ...l[1]!, n: '0' }, { ...l[0]!, n: '1' }]
		const inputs = (value: readonly Item[]) => ({ l, m: value }) as unknown as ExpressionInputs
		expect(evaluateExpression(handle, inputs(m)))
			.toMatchObject({ predicates: { every: { value: false } } })
		expect([evaluateExpressionProperty(handle, 'marked', inputs(m)), evaluateExpressionProperty(handle, 'marked', inputs(l))])
			.toMatchObject([{ outcome: 'holds' }, { outcome: 'violated' }])
		expect(proveExpression(handle, { kind: 'property', property: 'marked' }))
			.toMatchObject({ status: 'counterexample' })
	})
})

// ---- 和獨立的求值器對照 ----

interface Type { readonly type: string, readonly optional?: true, readonly values?: readonly string[], readonly fields?: Readonly<Record<string, Type>>, readonly maxItems?: number, readonly identity?: string, readonly ordered?: true }
/** 對照的定義：直接用陣列比。 */
function equal(type: Type, a: unknown, b: unknown): boolean {
	if (a === undefined || b === undefined)
		return a === b
	const row = (x: unknown, y: unknown): boolean => Object.entries(type.fields!)
		.every(([key, item]) => equal(item, (x as Item)[key], (y as Item)[key]))
	if (type.type === 'record')
		return row(a, b)
	if (type.type !== 'list' && type.type !== 'set')
		return a === b
	const [x, y] = [a as readonly unknown[], [...b as readonly unknown[]]]
	if (x.length !== y.length)
		return false
	if (type.ordered)
		return x.every((item, index) => row(item, y[index]))
	return x.every((item) => {
		const at = y.findIndex(other => type.type === 'set' ? other === item : row(item, other))
		if (at >= 0)
			y.splice(at, 1)
		return at >= 0
	})
}
function randomness(seed: number) {
	let state = seed
	const next = (): number => {
		state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7FFFFFFF
		return (state >> 8) / 0x800000
	}
	const chance = (share: number): boolean => next() < share
	const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!
	const kinds: readonly ((depth: number) => Type)[] = [
		() => ({ type: 'integer', min: '0', max: '1' }) as Type,
		() => ({ type: 'text' }),
		() => ({ type: 'boolean' }),
		() => ({ type: 'set', values: ['s', 't'] }),
		depth => ({ type: 'record', fields: fields(depth + 1) }),
		depth => list(depth + 1),
		depth => list(depth + 1),
	]
	function fields(depth: number): Readonly<Record<string, Type>> {
		return Object.fromEntries(['f', 'g'].slice(0, chance(0.5) ? 1 : 2)
			.map(key => [key, { ...pick(depth < 2 ? kinds : kinds.slice(0, 4))(depth), ...(chance(0.35) ? { optional: true } : {}) }]))
	}
	function list(depth: number): Type {
		const identity = chance(0.35)
		return { type: 'list', maxItems: 2, fields: { ...(identity ? { id: pick<Type>([{ type: 'text' }, { type: 'enum', values: ['x', 'y', 'z'] }, { type: 'integer' }]) } : {}), ...fields(depth) }, ...(identity ? { identity: 'id' } : {}), ...(chance(0.5) ? { ordered: true } : {}) }
	}
	const distinct = (type: Type, items: readonly Item[]): readonly Item[] => type.identity === undefined ? items : items.filter((item, index) => items.findIndex(other => other.id === item.id) === index)
	const shuffled = <T>(items: readonly T[]): readonly T[] => items.length === 2 && chance(0.5) ? [items[1]!, items[0]!] : items
	/** 一個值；給了 `like` 時多半和它相同，清單和集合的順序可能不同。 */
	function value(type: Type, like?: unknown): unknown {
		const near = like !== undefined && !chance(0.05)
		const row = (item?: Item): Item => Object.fromEntries(Object.entries(type.fields!)
			.filter(([key, one]) => !one.optional || (item && !chance(0.05) ? item[key] !== undefined : chance(0.6)))
			.map(([key, one]) => [key, value(one, item?.[key])]))
		switch (type.type) {
			case 'record':
				return row(near ? like as Item : undefined)
			case 'list':
				return distinct(type, near
					? shuffled(like as readonly Item[])
							.map(row)
					: Array.from({ length: Math.floor(next() * 3) }, () => row()))
			case 'set':
				return near ? shuffled(like as readonly string[]) : type.values!.filter(() => chance(0.5))
			default:
				return near ? like : type.type === 'boolean' ? chance(0.5) : pick(type.type === 'integer' ? ['0', '1'] : type.values ?? ['a', 'b'])
		}
	}
	return { list, value, chance, pick }
}

describe('the conclusions, against plain arrays', () => {
	it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])('evaluates and proves what the arrays say (seed %i)', (seed) => {
		const { list, value, chance, pick } = randomness(seed * 7919)
		for (let round = 0; round < 3; round++) {
			const type = list(1)
			const record: Type = { type: 'record', fields: { l: { ...type, ...(chance(0.5) ? { optional: true } : {}) }, k: { type: 'boolean' } } }
			interface Inputs { a: unknown, b: unknown, r: { l?: unknown, k: boolean }, s: { l?: unknown, k: boolean }, flag: boolean }
			const mixed = (v: Inputs) => ({ l: v.flag ? v.a : v.r.l ?? v.b, k: v.flag })
			const facts: Readonly<Record<string, readonly [ExpressionPredicate, (v: Inputs) => boolean]>> = {
				lists: [is('eq', noun('a'), noun('b')), v => equal(type, v.a, v.b)],
				records: [is('eq', noun('r'), noun('s')), v => equal(record, v.r, v.s)],
				chosen: [is('neq', { formula: 'mixed' }, noun('s')), v => !equal(record, mixed(v), v.s)],
				list: [is('eq', { formula: 'mixed', follow: ['l'] }, noun('b')), v => equal(type, mixed(v).l, v.b)],
				...(type.ordered ? { late: [each('exists', 'a', 'x', all(is('gt', position('x'), int(1)), is('eq', position('x'), count('b')))), (v: Inputs) => (v.a as unknown[]).length === 2 && (v.b as unknown[]).length === 2] as const } : {}),
			}
			const names = Object.keys(facts)
			const claims = Object.fromEntries(Array.from({ length: 4 }, (_, index) => {
				const [x, y, holds] = [pick(names), pick(names), chance(0.5)]
				return [`c${index}`, [any(not({ predicate: x }), holds ? { predicate: y } : not({ predicate: y })), (v: Inputs) => !facts[x]![1](v) || facts[y]![1](v) === holds] as const]
			}))
			const questions: typeof facts = { ...facts, ...claims, back: [any(not({ predicate: 'lists' }), is('eq', noun('b'), noun('a'))), () => true], size: [any(not({ predicate: 'lists' }), is('eq', count('a'), count('b'))), () => true] }
			const handle = defined({
				nouns: { a: { type }, b: { type }, r: { type: record }, s: { type: record }, flag: { type: { type: 'boolean' } } },
				formulas: { mixed: { type: record, expression: { record: { l: { op: 'if', condition: is('eq', noun('flag'), node({ literal: { type: 'boolean', value: true } })), then: noun('a'), else: { op: 'coalesce', args: [noun('r', 'l'), noun('b')] } }, k: noun('flag') } } } },
				predicates: Object.fromEntries(Object.entries(questions)
					.map(([name, [predicate]]) => [name, { predicate }])),
			})
			const draw = (): Inputs => {
				const a = value(type)
				const r = value(record, { l: a, k: chance(0.5) }) as Inputs['r']
				return { a, b: value(type, a), r, s: value(record, chance(0.5) ? r : { l: a, k: true }) as Inputs['s'], flag: chance(0.5) }
			}
			const inputs = Array.from({ length: 60 }, draw)
			for (const item of inputs) {
				const result = evaluateExpression(handle, item as unknown as ExpressionInputs)
				expect(result.success && Object.fromEntries(Object.entries(result.predicates)
					.map(([name, found]) => [name, found.status === 'value' ? found.value : found.diagnostic.code])))
					.toEqual(Object.fromEntries(Object.entries(questions)
						.map(([name, [, holds]]) => [name, holds(item)])))
			}
			for (const [name, [, holds]] of Object.entries(questions)) {
				const claim = { kind: 'always', predicate: name } as const
				for (const result of [proveExpression(handle, claim, { limits: { maxNodes: 300 } }), sampleExpression(handle, claim, { samples: 40 })]) {
					if (result.status === 'proved') {
						expect(inputs.filter(item => !holds(item)))
							.toEqual([])
					}
					if (result.status === 'counterexample') {
						expect(holds({ ...draw(), ...result.inputs } as unknown as Inputs))
							.toBe(false)
					}
					if (result.status === 'incomplete') {
						expect(result.reason)
							.toBe('budget')
					}
				}
			}
		}
	}, 20_000)

	it.each([['ordered', ordered], ['without an order', { ...plain, maxItems: 2 }], ['with an identity', { type: 'list', maxItems: 3, identity: 'n', fields: { n: digit } }], ['ordered with an identity', { type: 'list', maxItems: 3, identity: 'n', ordered: true, fields: { n: digit } }]] as const)('decides the claims about small lists %s', (_, type) => {
		const handle = defined({
			nouns: { a: { type }, b: { type }, c: { type } },
			predicates: {
				forward: { predicate: any(not(is('eq', noun('a'), noun('b'))), is('eq', { op: 'sum', list: 'a', of: field('n') }, { op: 'sum', list: 'b', of: field('n') })) },
				back: { predicate: any(is('neq', { op: 'sum', list: 'a', of: field('n') }, { op: 'sum', list: 'b', of: field('n') }), is('eq', noun('a'), noun('b'))) },
				through: { predicate: any(is('neq', noun('a'), noun('b')), is('neq', noun('b'), noun('c')), is('eq', noun('c'), noun('a'))) },
				// 內容相同、順序不同的兩份。
				swapped: { predicate: any(is('eq', noun('a'), noun('b')), is('neq', count('a'), count('b')), each('exists', 'a', 'x', not(each('exists', 'b', 'y', is('eq', field('n', 'x'), field('n', 'y')))))) },
			},
		})
		const status = (predicate: string) => checkExpression(handle, { kind: 'always', predicate }).status
		expect([status('forward'), status('back'), status('through'), status('swapped')])
			.toEqual(['proved', 'counterexample', 'proved', 'identity' in type && !('ordered' in type) ? 'proved' : 'counterexample'])
	})
})

describe('sending twice is the same as sending once', () => {
	// 收到的要求，每一筆照鍵記下來；`guarded` 是防重複：同一個鍵只記一次。
	const entry = { type: 'list', maxItems: 2, fields: { key: { type: 'text' }, n: digit } }
	const kept = (guarded: boolean) => (list: string): ExpressionPredicate => each('forall', list, 'x', guarded ? is('eq', count(list, { as: 'y', where: is('eq', field('key', 'y'), field('key', 'x')) }), int(1)) : is('gte', position('x'), int(1)))
	const both = (from: string, to: string): ExpressionPredicate => each('forall', from, 'x', each('exists', to, 'y', all(is('eq', field('key', 'x'), field('key', 'y')), is('eq', field('n', 'x'), field('n', 'y')))))
	it.each([['', {}], [' in order', { ordered: true }]])('finds the item that is recorded twice unless it is guarded against%s', (_, more) => {
		const type = { ...entry, ...more }
		const define = (guarded: boolean) => defined({
			nouns: { once: { type }, twice: { type } },
			predicates: {
				sent: { predicate: all(both('once', 'twice'), both('twice', 'once'), ...(guarded ? [kept(true)('once'), kept(true)('twice')] : []), is('lte', count('once'), int(1))) },
				same: { predicate: is('eq', noun('once'), noun('twice')) },
				idempotent: { predicate: any(not({ predicate: 'sent' }), { predicate: 'same' }) },
			},
		})
		const claim = { kind: 'always', predicate: 'idempotent' } as const
		const open = define(false)
		const item = { key: 'k', n: '1' }
		const twice = { once: [item], twice: [item, item] } as unknown as ExpressionInputs
		expect(evaluateExpression(open, twice))
			.toMatchObject({ predicates: { sent: { value: true }, same: { value: false }, idempotent: { value: false } } })
		for (const result of [proveExpression(open, claim), checkExpression(open, claim)]) {
			expect(result)
				.toMatchObject({ status: 'counterexample' })
			const { once, twice } = (result as unknown as { inputs: { once: readonly Item[], twice: readonly Item[] } }).inputs
			expect([once.length, twice.length])
				.toEqual([1, 2])
			expect(twice)
				.toEqual([once[0], once[0]])
		}
		expect(proveExpression(define(true), claim))
			.toMatchObject({ status: 'proved' })
	})
})

describe('the proof of ordered lists', () => {
	const keyed = { type: 'list', maxItems: 3, identity: 'id', ordered: true, fields: { id: { type: 'integer', min: '0', max: '9' }, n: digit } }
	it('does not sort by the identity a list whose order counts', () => {
		const handle = defined({
			nouns: { l: { type: keyed } },
			predicates: {
				// 照識別值排的話就「證得出來」。
				sorted: { predicate: each('forall', 'l', 'x', each('forall', 'l', 'y', any(is('gte', position('x'), position('y')), is('lt', field('id', 'x'), field('id', 'y'))))) },
				distinct: { predicate: each('forall', 'l', 'x', each('forall', 'l', 'y', any(is('eq', position('x'), position('y')), is('neq', field('id', 'x'), field('id', 'y'))))) },
				bound: { predicate: each('forall', 'l', 'x', all(is('gte', position('x'), int(1)), is('lte', position('x'), count('l')))) },
			},
		})
		const found = proveExpression(handle, { kind: 'always', predicate: 'sorted' })
		expect(found.status)
			.toBe('counterexample')
		const { l } = (found as unknown as { inputs: { l: readonly { id: string }[] } }).inputs
		expect(l.some((item, index) => index > 0 && Number(l[index - 1]!.id) > Number(item.id)))
			.toBe(true)
		expect(['distinct', 'bound'].map(predicate => proveExpression(handle, { kind: 'always', predicate }).status))
			.toEqual(['proved', 'proved'])
	})

	it('sees a position that only a long list has', () => {
		const definition = (most: number) => defined({ nouns: { l: { type: { type: 'list', ordered: true, fields: { n: digit } } } }, predicates: { p: { predicate: each('forall', 'l', 'x', is('lte', position('x'), int(most))) } } })
		// 限定大小的證明看過的筆數不夠多時，不能說更多筆也成立。
		const claim = { kind: 'always', predicate: 'p' } as const
		expect(proveWithinSize(definition(2), claim, {}))
			.toMatchObject({ status: 'counterexample' })
		const far = checkExpression(definition(40), claim)
		expect(far.status)
			.not.toBe('proved')
		// 查到最多的 50 筆還碰不到第 60 筆，不能算查到。
		expect(proveWithinSize(definition(60), claim, {}))
			.toMatchObject({ status: 'bounded', bounded: { unreached: 'threshold' } })
	})

	it('pairs an inner ordered list with the one of the same item', () => {
		const type = { type: 'list', maxItems: 2, ordered: true, fields: { deep: { type: 'list', maxItems: 1, ordered: true, fields: { v: { type: 'integer', min: '0', max: '1' } } } } }
		const full = (list: string) => each('forall', list, 'x', is('eq', count(field('deep', 'x')), int(1)))
		const total = (list: string) => node({ op: 'sum', list, as: 'x', of: { op: 'sum', list: field('deep', 'x'), as: 'y', of: field('v', 'y') } })
		const handle = defined({ nouns: { a: { type }, b: { type } }, predicates: { p: { predicate: any(is('eq', noun('a'), noun('b')), is('neq', count('a'), count('b')), not(full('a')), not(full('b')), is('neq', total('a'), total('b'))) } } })
		// a 是 [[1], [0]]，b 是 [[0], [1]]：筆數和總和都相同，順序不同。
		expect(proveExpression(handle, { kind: 'always', predicate: 'p' }).status)
			.toBe('counterexample')
	})

	it('counts the check of a proof against the budget of the claim', () => {
		const text = { type: 'text' }
		const number = { type: 'integer' }
		const type = { type: 'list', ordered: true, maxItems: 20, fields: { a: text, b: { ...number, optional: true }, c: number, d: text } }
		const handle = defined({ nouns: { a: { type }, b: { type } }, predicates: { p: { predicate: any(is('neq', noun('a'), noun('b')), is('eq', count('a'), count('b'))) } } })
		const claim = { kind: 'always', predicate: 'p' } as const
		expect(proveExpression(handle, claim))
			.toMatchObject({ status: 'proved' })
		// 預算只夠找、不夠核對時，不能當成證明。
		const found = [5_000, 10_000, 20_000, 40_000, 80_000].map(maxWork => proveExpression(handle, claim, { limits: { maxWork } }))
		expect(found.every(item => item.status === 'proved' || (item.status === 'incomplete' && item.reason === 'budget')))
			.toBe(true)
		expect(found.some(item => item.status === 'incomplete' && item.diagnostics[0]!.message === AUDIT_UNFINISHED))
			.toBe(true)
	}, 30_000)

	it('does not spend the budget of a list without a limit on checking every size', () => {
		const number = { type: 'integer' }
		const type = { type: 'list', ordered: true, fields: { a: number, b: { type: 'text' }, c: number, d: { ...number, optional: true } } }
		const handle = defined({ nouns: { a: { type }, b: { type } }, predicates: { p: { predicate: any(is('neq', noun('a'), noun('b')), is('eq', count('a'), count('b'))) } } })
		const found = checkExpression(handle, { kind: 'always', predicate: 'p' }) as unknown as { status: string, bounded: { size: number } }
		expect(found.status)
			.toBe('sampled')
		// 每個大小都核對時，預算大半用在核對，只查到 22 筆；只核對幾個大小（bounded-proof.ts 的 `climb`）時查得到最多的筆數，花的時間差不多。
		expect(found.bounded.size)
			.toBe(MAX_BOUNDED_SIZE)
	}, 30_000)

	it('shows a counterexample that keeps the identities of an inner list apart', () => {
		const type = { type: 'list', maxItems: 2, fields: { deep: { type: 'list', maxItems: 2, identity: 'v', fields: { v: { type: 'integer', min: '0', max: '1' } } } } }
		const handle = defined({ nouns: { b: { type } }, predicates: { more: { predicate: is('gt', node({ op: 'sum', list: 'b', as: 'x', of: count(field('deep', 'x')) }), count('b')) } } })
		for (const found of [checkExpression(handle, { kind: 'never', predicate: 'more' }), sampleExpression(handle, { kind: 'never', predicate: 'more' })]) {
			expect(found.status)
				.toBe('counterexample')
			expect(evaluateExpression(handle, (found as unknown as { inputs: ExpressionInputs }).inputs))
				.toMatchObject({ success: true, predicates: { more: { value: true } } })
		}
	})

	it('stops with a budget when the lists are long, in little time', () => {
		for (const [size, extra] of [[100, {}], [200, {}], [200, { ordered: true }], [200, { identity: 'id' }], [200, { identity: 'id', ordered: true }]] as const) {
			const type = { type: 'list', maxItems: size, fields: { id: { type: 'text' }, n: digit, tags: { type: 'list', maxItems: 20, fields: { n: digit } } }, ...extra }
			const handle = defined({ nouns: { a: { type }, b: { type } }, predicates: { p: { predicate: any(is('neq', noun('a'), noun('b')), is('eq', count('a'), count('b'))) } } })
			expect(proveExpression(handle, { kind: 'always', predicate: 'p' }))
				.toMatchObject({ status: 'incomplete', reason: 'budget' })
		}
	}, 20_000)

	it('says that a proof is not checked rather than wrong when checking it takes too long', () => {
		const type = { type: 'list', maxItems: 150, ordered: true, fields: { id: { type: 'text' }, n: digit, note: { type: 'text', optional: true } } }
		const handle = defined({ nouns: { a: { type }, b: { type } }, predicates: { p: { predicate: any(is('neq', noun('a'), noun('b')), is('eq', count('a'), count('b'))) } } })
		expect(proveExpression(handle, { kind: 'always', predicate: 'p' }))
			.toMatchObject({ status: 'incomplete', reason: 'budget', diagnostics: [{ message: 'The proof could not be checked against the inputs that the evaluator accepts within its budget' }] })
	}, 20_000)
})

describe('the other analyses', () => {
	it('compares the second inputs with the first', () => {
		const type = { ...ordered, maxItems: 2 }
		const handle = defined({
			nouns: { l: { type } },
			formulas: { box: { type: { type: 'record', fields: { l: type } }, expression: { record: { l: noun('l') } } } },
			properties: Object.fromEntries(Object.entries({
				kept: field('n', 'x'),
				numbered: { op: 'sub', args: [position('x'), int(1)] },
			})
				.map(([name, n]) => [name, { followUp: { l: { op: 'map', as: 'x', set: { n } } }, holds: is('eq', { formula: 'box', run: 'followUp' } as ExpressionNode, { formula: 'box' }) }])),
		})
		const outcome = (name: string, ...values: number[]) => evaluateExpressionProperty(handle, name, { l: rows(...values) } as unknown as ExpressionInputs)
		expect([outcome('kept', 2, 1), outcome('numbered', 0, 1), outcome('numbered', 1, 0)])
			.toMatchObject([{ outcome: 'holds' }, { outcome: 'holds' }, { outcome: 'violated' }])
		expect(['kept', 'numbered'].map(property => proveExpression(handle, { kind: 'property', property }).status))
			.toEqual(['proved', 'counterexample'])
	})

	it('bounds a position by maxItems, and does not take it as monotonic', () => {
		const total = { type: { type: 'integer' }, expression: { op: 'sum', list: 'l', as: 'x', of: field('n', 'x'), where: is('lte', position('x'), int(2)) } }
		const at = (type: object) => defined({ nouns: { l: { type } }, formulas: { total, last: { type: { type: 'integer' }, expression: { op: 'sum', list: 'l', as: 'x', of: position('x'), where: is('eq', position('x'), count('l')) } } } })
		const range = analyzeExpressionRanges(at(ordered))
		expect(range)
			.toMatchObject({ success: true, formulas: { last: { type: 'number', min: '0', max: '9' } } })
		// 在最前面插一筆 0，前兩筆的和會變小。
		expect(analyzeExpressionMonotonicity(at(ordered)))
			.toEqual({ success: true, monotonic: [{ formula: 'total', noun: 'l', field: 'n', direction: 'nondecreasing' }] })
	})

	it('reaches the branches behind an equality, and lands on the boundaries of a position', () => {
		const handle = defined({
			nouns: { a: { type: ordered }, b: { type: ordered } },
			formulas: { f: { type: { type: 'integer' }, expression: { op: 'if', condition: all(is('eq', noun('a'), noun('b')), is('gt', count('a'), int(1))), then: int(1), else: { op: 'if', condition: is('eq', noun('b'), noun('a')), then: int(2), else: int(3) } } } },
			predicates: { third: { predicate: each('exists', 'a', 'x', is('gte', position('x'), int(3))) } },
		})
		const branches = analyzeExpressionBranches(handle)
		expect(branches.success && branches.branches.map(item => item.status))
			.toEqual(['reached', 'reached', 'reached', 'reached'])
		// 整份的比較沒有切換點。
		const comparisons = getExpressionComparisons(handle) as readonly { path: readonly (string | number)[] }[]
		expect(comparisons.map(item => item.path.join('/')))
			.toEqual(['formulas/f/expression/condition/args/1', 'predicates/third/predicate/holds'])
		const points = findExpressionBoundaryInputs(handle, [0, 1].map(step => ({ path: comparisons[1]!.path, step: step as 0 | 1 })))
		expect(points.success && points.points.map(item => item.status))
			.toEqual(['found', 'unreachable'])
	})

	it('tells an order that counts from one that does not', () => {
		const record = { type: 'record', fields: { free: plain, fixed: { ...ordered, fields: { n: digit, deep: { ...plain, optional: true } } } } }
		const handle = defined({ nouns: { r: { type: record } }, formulas: { f: { type: record, expression: noun('r') } } })
		const value = (free: readonly Item[], fixed: readonly Item[]) => ({ free, fixed }) as unknown as ExpressionExpectedValue
		const deep = (...values: number[]) => ({ n: '0', deep: rows(...values) })
		const base = [rows(1, 2), [deep(1, 2), { n: '1' }]] as const
		const result = evaluateExpression(handle, { r: value(...base) } as unknown as ExpressionInputs)
		const found = (result as unknown as { formulas: { f: { value: ExpressionOutputValue } } }).formulas.f.value
		const relation = (free: readonly Item[], fixed: readonly Item[]) => compareExpressionValue(handle, 'f', found, value(free, fixed))
		expect([
			relation(...base),
			relation(rows(2, 1), base[1]),
			relation(base[0], [deep(2, 1), { n: '1' }]),
			relation(base[0], [{ n: '1' }, deep(1, 2)]),
			relation(rows(2, 1), [{ n: '1' }, deep(1, 2)]),
			relation(rows(2, 2), base[1]),
		])
			.toEqual(['same', 'unordered', 'unordered', 'different', 'different', 'different'])
	})

	it('asks whether a mutant gives the same contents, not the same list', () => {
		const assess = (type: object, vectors: readonly unknown[] = []) => {
			const record = { type: 'record', fields: { l: type } }
			const copy = (list: string) => ({ record: { l: noun(list) } })
			const handle = defined({
				nouns: { a: { type }, b: { type }, m: { type: digit } },
				// 兩份相同時選哪一份都一樣；門檻改了也看不出來。
				formulas: { f: { type: record, expression: { op: 'if', condition: all(is('eq', noun('a'), noun('b')), is('gt', noun('m'), int(1))), then: copy('a'), else: copy('b') } } },
			})
			const result = assessExpressionMutants(handle, vectors as readonly ExpressionMutantVector[])
			return result.success && result.results.map(item => `${item.mutant.change} ${item.verdict}`)
		}
		expect([assess({ ...plain, maxItems: 1 }), assess({ ...ordered, maxItems: 2 })])
			.toEqual([['decrease equivalent', 'increase equivalent'], ['decrease equivalent', 'increase equivalent']])
		const record = (type: object) => {
			const box = { type: 'record', fields: { l: type } }
			const handle = defined({ nouns: { a: { type }, b: { type }, m: { type: digit } }, formulas: { f: { type: box, expression: { record: { l: { op: 'if', condition: is('gt', noun('m'), int(1)), then: noun('a'), else: noun('b') } } } } } })
			const vector = { inputs: { a: rows(1, 2), b: rows(2, 1), m: '1' }, formulas: { f: { l: rows(2, 1) } } }
			const result = assessExpressionMutants(handle, [vector] as unknown as readonly ExpressionMutantVector[])
			return result.success && result.results.map(item => `${item.mutant.change} ${item.verdict}`)
		}
		// 改了門檻選到另一份：有宣告順序時抓得到，沒有宣告時兩份相同。
		expect([record(ordered), record(plain)])
			.toEqual([['decrease killed', 'increase survived'], ['decrease survived', 'increase survived']])
	})
})
