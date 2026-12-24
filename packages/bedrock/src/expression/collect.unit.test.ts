import type { ExpressionClaim, ExpressionMutantVector } from './index'
import type { ClaimTarget } from './proof'
// `collect` 取第一筆（補格式組 2c-1，logic-extension.md §3.2）：並列時求不出值、一筆都沒有時是「沒有」，和 `settled`、三種 mutant。隨機的對照在 collect-comparison.unit.test.ts。
import type { ExpressionDefinition, ExpressionInputs, ExpressionNode, ExpressionOutputValue, ExpressionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { proveWithinSize } from './bounded-proof'
import { getCompiled } from './definition'
import { analyzeExpressionBranches, analyzeExpressionMonotonicity, assessExpressionMutants, checkExpression, checkExpressionShape, defineExpression, evaluateExpression, evaluateExpressionProperty, findExpressionBoundaryInputs, generateExpressionMutants, getExpressionComparisons, proveExpression, sampleExpression } from './index'
import { DEFAULT_EXPRESSION_PROOF_LIMITS, goalsOf, readClaim, solveGoal } from './proof'
import { rangesOf } from './ranges'
import { sampleInputs } from './sampling'

type Item = Readonly<Record<string, unknown>>
const node = (value: unknown): ExpressionNode => value as ExpressionNode
const field = (name: string, of?: string, ...follow: string[]): ExpressionNode => ({ field: name, ...(of === undefined ? {} : { of }), ...(follow.length > 0 ? { follow } : {}) })
const noun = (name: string, ...follow: string[]): ExpressionNode => ({ noun: name, ...(follow.length > 0 ? { follow } : {}) })
const formula = (name: string): ExpressionNode => ({ formula: name })
const int = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const YES: ExpressionNode = { literal: { type: 'boolean', value: true } }
const is = (op: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const all = (...args: ExpressionPredicate[]): ExpressionPredicate => ({ op: 'all', args })
const any = (...args: ExpressionPredicate[]): ExpressionPredicate => ({ op: 'any', args })
const not = (arg: ExpressionPredicate): ExpressionPredicate => ({ op: 'not', args: [arg] })
const present = (value: ExpressionNode): ExpressionPredicate => ({ op: 'isPresent', args: [value] })
const each = (op: 'forall' | 'exists', list: string, as: string, holds: ExpressionPredicate): ExpressionPredicate => ({ op, list, as, holds })
const asc = (by: ExpressionNode) => ({ by })
const desc = (by: ExpressionNode) => ({ by, direction: 'desc' as const })
const first = (list: unknown, more: object = {}): ExpressionNode => node({ op: 'collect', list, first: true, ...more })
const orElse = (...args: ExpressionNode[]): ExpressionNode => ({ op: 'coalesce', args } as ExpressionNode)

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
function shape(value: unknown): readonly string[] {
	return checkExpressionShape(value, 'expression').diagnostics
		.map(({ code, path, message }) => `${code} ${path.join('/')}: ${message}`)
}
function plain(value: ExpressionOutputValue): unknown {
	return value.type === 'absent'
		? null
		: value.type === 'record'
			? Object.fromEntries(Object.entries(value.fields)
					.map(([key, item]) => [key, plain(item as ExpressionOutputValue)]))
			: (value as { value: unknown }).value
}
/** 公式的值；求不出值時是診斷碼和位置。 */
function valueOf(handle: ReturnType<typeof defined>, inputs: unknown, name = 'f'): unknown {
	const result = evaluateExpression(handle, inputs as ExpressionInputs)
	if (!result.success)
		throw new Error(JSON.stringify(result.diagnostics))
	const item = result.formulas[name]!
	return item.status === 'value' ? plain(item.value) : `${item.diagnostic.code} ${item.diagnostic.path.join('/')}`
}

const digit = { type: 'integer', min: '0', max: '3' } as const
const listed = { type: 'list', maxItems: 3, fields: { id: digit, p: digit, t: { ...digit, optional: true }, ok: { type: 'boolean' } } } as const
const optional = { type: 'integer', optional: true } as const
const item = (id: number, p: number, t?: number, ok = true): Item => ({ id: String(id), p: String(p), ...(t === undefined ? {} : { t: String(t) }), ok })
const taking = (more: object, type: object = optional, list: object = listed) => ({ nouns: { l: { type: list } }, formulas: { f: { type, expression: first('l', more) } } })

describe('the format', () => {
	it('takes one item, and refuses what gives a list', () => {
		expect(shape(first('l', { as: 'x', where: is('eq', field('ok', 'x'), YES), orderBy: [asc(field('p', 'x')), desc(field('t', 'x')), { by: field('id', 'x'), direction: 'asc' }], of: field('id', 'x') })))
			.toEqual([])
		expect(shape(first({ noun: 'order', follow: ['lines'] })))
			.toEqual([])
		expect([
			{ op: 'collect', list: 'l' },
			{ op: 'collect', list: 'l', limit: int(2) },
			{ op: 'collect', list: 'l', limit: int(2), first: true },
			{ op: 'collect', list: 'l', first: false },
			{ op: 'concat', args: [] },
		].map(shape))
			.toEqual([
				['SHAPE_INVALID : collect without first gives a list, which is not supported yet; use first: true to take one item'],
				['SHAPE_INVALID limit: collect with limit gives a list, which is not supported yet; use first: true to take one item'],
				['SHAPE_INVALID limit: collect takes either first or limit, not both'],
				['SHAPE_INVALID first: Expected first: true'],
				['SHAPE_INVALID : concat is not supported yet'],
			])
	})

	it('says what is wrong with an order', () => {
		const order = 'SHAPE_INVALID orderBy: Expected orderBy: a list of at least one { by, direction? }'
		const key = 'SHAPE_INVALID orderBy/1: Expected { by: <expression>, direction?: "asc" or "desc" }'
		expect([[], {}, 'p', undefined].map(orderBy => shape(first('l', { orderBy }))))
			.toEqual([[order], [order], [order], expect.anything()])
		expect([{ by: field('p'), direction: 'up' }, { direction: 'asc' }, { by: field('p'), nulls: 'last' }, 'p'].map(other => shape(first('l', { orderBy: [asc(field('p')), other] }))))
			.toEqual([[key], [key], [key], [key]])
	})

	it('refuses the ways of writing that only the lowering uses', () => {
		const keys = 'SHAPE_INVALID : Expected { op: "collect", list, first: true, as?, where?, orderBy?, of? }'
		expect([{ placed: true }, { run: 'followUp' }, { at: 'x' }, { within: {} }].map(more => shape(first('l', more))))
			.toEqual([[keys], [keys], [keys], [keys]])
	})

	it('reads the item of its own scope only', () => {
		expect(shape(first('l', { as: 'x', orderBy: [asc(field('p', 'y'))] })))
			.toEqual([expect.stringMatching(/^UNKNOWN_ITEM orderBy\/0\/by\/of/)])
		expect(shape(first('l', { as: 'x', of: first('l', { as: 'x', of: field('p', 'x') }) })))
			.toEqual(['NAME_INVALID of/as: x is already the name of an item outside this one; give each item its own name'])
	})
})

describe('the types', () => {
	it('asks for an order on a list whose order is not part of its value', () => {
		const message = 'TYPE_MISMATCH formulas/f/expression: The order of the items of l is not part of its value, so none of them comes first; write orderBy, or declare "ordered": true on the list'
		expect(problems(taking({ of: field('p') })))
			.toEqual([message])
		expect(problems(taking({ of: field('p') }, optional, { ...listed, ordered: true })))
			.toEqual([])
		expect(problems(taking({ of: field('p'), orderBy: [asc(field('id'))] })))
			.toEqual([])
	})

	it('orders by numbers, times and text', () => {
		const list = { type: 'list', fields: { n: { type: 'decimal', scale: 2 }, at: { type: 'instant' }, long: { type: 'duration' }, name: { type: 'text' }, ok: { type: 'boolean' }, kind: { type: 'enum', values: ['a', 'b'] } } }
		const order = (...names: string[]) => problems({ nouns: { l: { type: list } }, formulas: { f: { type: { type: 'text', optional: true }, expression: first('l', { orderBy: names.map(name => asc(field(name))), of: field('name') }) } } })
		expect(order('n', 'at', 'long', 'name'))
			.toEqual([])
		expect(order('n', 'ok'))
			.toEqual(['TYPE_MISMATCH formulas/f/expression/orderBy/1/by: Items are ordered by numbers, times or text, found boolean'])
		expect(order('kind'))
			.toEqual([expect.stringMatching(/^TYPE_MISMATCH formulas\/f\/expression\/orderBy\/0\/by: Items are ordered by numbers, times or text, found enum/)])
	})

	it('does not give a list yet', () => {
		const members = { type: 'list', fields: { n: digit } }
		const groups = { type: 'list', fields: { p: digit, members } }
		const f = (more: object) => problems({ nouns: { groups: { type: groups }, order: { type: { type: 'record', fields: { members } } } }, formulas: { f: { type: { type: 'record', optional: true, fields: { p: digit } }, expression: first('groups', { as: 'g', orderBy: [asc(field('p', 'g'))], ...more }) } } })
		expect(f({}))
			.toEqual(['TYPE_MISMATCH formulas/f/expression: collect cannot give a list yet, and the items of groups have lists inside; write the fields to take in of, without the lists'])
		expect(f({ of: noun('order') }))
			.toEqual(['TYPE_MISMATCH formulas/f/expression/of: collect cannot give a list yet, and of has one; write the fields to take in of, without the lists'])
		expect(f({ of: { record: { p: field('p', 'g') } } }))
			.toEqual([])
		expect(problems(taking({ of: { absent: true }, orderBy: [asc(field('p'))] })))
			.toEqual(['TYPE_MISMATCH formulas/f/expression/of: of never has a value, so collect never has one'])
	})

	it('has the type of what it takes', () => {
		expect(problems(taking({ of: field('ok'), orderBy: [asc(field('p'))] })))
			.toEqual([expect.stringMatching(/^TYPE_MISMATCH formulas\/f/)])
		expect(problems({ nouns: { l: { type: listed } }, predicates: { p: { predicate: is('gt', first('l', { orderBy: [asc(field('p'))] }), int(1)) } } }))
			.toEqual(['TYPE_MISMATCH predicates/p/predicate: Cannot order a record and integer'])
	})
})

describe('the value', () => {
	it('is the first of the items that pass where, level by level', () => {
		const handle = defined(taking({ where: is('eq', field('ok'), YES), orderBy: [desc(field('p')), asc(field('id'))], of: field('id') }))
		expect([
			[item(1, 1), item(2, 3), item(0, 2)],
			[item(3, 3), item(1, 3), item(2, 3)],
			[item(3, 3, 0, false), item(1, 1), item(2, 2)],
			[item(3, 3, 0, false)],
			[],
		].map(l => valueOf(handle, { l })))
			.toEqual(['2', '1', '2', null, null])
	})

	it('cannot be found when the items that come first give different results', () => {
		const handle = defined(taking({ orderBy: [desc(field('p'))], of: field('t') }))
		const at = 'ORDER_TIED formulas/f/expression'
		expect([
			[item(1, 2, 0), item(2, 2, 1)],
			[item(1, 2, 1), item(2, 2, 1), item(3, 1, 0)],
			[item(1, 2, 0), item(2, 1, 1), item(3, 1, 2)],
			[item(1, 2), item(2, 2)],
			[item(1, 2), item(2, 2, 1)],
		].map(l => valueOf(handle, { l })))
			.toEqual([at, '1', '0', null, at])
		const result = evaluateExpression(handle, { l: [item(1, 2, 0), item(2, 2, 1)] } as ExpressionInputs)
		expect(result.success && result.formulas.f)
			.toEqual({ status: 'failed', diagnostic: { code: 'ORDER_TIED', severity: 'error', path: ['formulas', 'f', 'expression'], message: 'More than one item of l comes first and they give different results; add to orderBy until only one of them comes first' } })
	})

	it('evaluates by only for the items that pass where, and of only for the ones that come first', () => {
		const over = node({ op: 'div', args: [int(6), field('p')], scale: 0, rounding: 'floor' })
		const handle = defined(taking({ where: present(field('t')), orderBy: [asc(field('t'))], of: over }))
		expect([
			[item(1, 2), item(2, 3, 1)],
			[item(1, 2, 0), item(2, 0, 1)],
			[item(1, 0, 0), item(2, 2, 1)],
		].map(l => valueOf(handle, { l })))
			.toEqual(['2', '3', 'DIVISION_BY_ZERO formulas/f/expression/of'])
	})

	it('needs a value to order by', () => {
		const handle = defined(taking({ orderBy: [desc(field('p')), asc(field('t'))], of: field('id') }))
		// 第一層已經分出先後的，後面的層沒有值也一樣求不出值。
		expect(valueOf(handle, { l: [item(1, 3, 1), item(2, 0)] }))
			.toBe('VALUE_ABSENT formulas/f/expression/orderBy/1/by')
		expect(valueOf(defined(taking({ orderBy: [desc(field('p')), asc(orElse(field('t'), int(0)))], of: field('id') })), { l: [item(1, 3, 1), item(2, 3)] }))
			.toBe('2')
	})

	it('gives a reason that does not depend on the order of the items', () => {
		const handle = defined({ nouns: { l: { type: listed }, m: { type: listed } }, predicates: { p: { predicate: each('exists', 'm', 'y', is('eq', first('l', { as: 'x', orderBy: [asc(orElse(field('t', 'y'), field('p', 'x')))], of: field('id', 'x') }), field('t', 'y'))) } } })
		const failed = (m: readonly Item[]) => {
			const result = evaluateExpression(handle, { l: [item(1, 1), item(2, 2)], m } as ExpressionInputs)
			const found = result.success && result.predicates.p!
			return found && found.status === 'failed' ? found.diagnostic.code : found
		}
		// 一筆是並列，另一筆是讀到沒有的值：沒有值的先。
		expect([failed([item(1, 1, 1), item(2, 1)]), failed([item(2, 1), item(1, 1, 1)]), failed([item(1, 1, 1)])])
			.toEqual(['VALUE_ABSENT', 'VALUE_ABSENT', 'ORDER_TIED'])
	})

	it('says which list had no item to take', () => {
		const inside = { type: 'record', fields: { lines: listed } } as const
		const handle = defined({
			nouns: { l: { type: listed }, order: { type: inside } },
			formulas: { f: { type: { type: 'integer' }, expression: first('l', { orderBy: [asc(field('id'))], of: field('id') }) }, g: { type: { type: 'integer' }, expression: first({ noun: 'order', follow: ['lines'] }, { orderBy: [asc(field('id'))], of: field('id') }) } },
		})
		const result = evaluateExpression(handle, { l: [], order: { lines: [] } })
		expect(result.success && [result.formulas.f, result.formulas.g].map(found => found!.status === 'failed' && [found!.diagnostic.code, found!.diagnostic.absent]))
			.toEqual([['VALUE_ABSENT', { first: 'l' }], ['VALUE_ABSENT', { first: { noun: 'order', follow: ['lines'] } }]])
	})

	it('takes a whole item, also when no noun is a record', () => {
		const type = { type: 'record', optional: true, fields: { id: digit, p: digit, t: { ...digit, optional: true }, ok: { type: 'boolean' } } }
		const handle = defined(taking({ orderBy: [asc(field('p'))] }, type))
		expect([[item(1, 2), item(2, 1, 3)], [item(1, 2)], []].map(l => valueOf(handle, { l })))
			.toEqual([{ id: '2', p: '1', t: '3', ok: true }, { id: '1', p: '2', ok: true }, null])
		expect(valueOf(handle, { l: [item(1, 1, 1), item(2, 1, 1)] }))
			.toMatch(/^ORDER_TIED formulas\/f\/expression$/)
		// 內容完全相同的兩筆選哪一筆都一樣。
		expect(valueOf(handle, { l: [item(1, 1, 1), item(1, 1, 1)] }))
			.toEqual({ id: '1', p: '1', t: '1', ok: true })
	})

	it('takes the other record of coalesce when there is no item', () => {
		const pair = (id: ExpressionNode, p: ExpressionNode): ExpressionNode => node({ record: { id, p } })
		const handle = defined({ nouns: { l: { type: listed } }, formulas: { f: { type: { type: 'record', fields: { id: digit, p: digit } }, expression: orElse(first('l', { orderBy: [asc(field('id'))], of: pair(field('id'), field('p')) }), pair(int(3), int(2))) } } })
		expect([[], [item(1, 0)]].map(l => valueOf(handle, { l })))
			.toEqual([{ id: '3', p: '2' }, { id: '1', p: '0' }])
	})

	it('takes the first place of an ordered list when there is no orderBy', () => {
		const handle = defined(taking({ as: 'x', where: is('eq', field('ok', 'x'), YES), of: { position: 'x' } }, optional, { ...listed, ordered: true }))
		expect([[item(1, 1), item(2, 1)], [item(1, 1, 0, false), item(2, 1)], [item(1, 1, 0, false)]].map(l => valueOf(handle, { l })))
			.toEqual(['1', '2', null])
	})

	it('takes the first item that passes its own where, also next to another one on the same list', () => {
		const both = (type: object, a: ExpressionPredicate, b: ExpressionPredicate) => defined({ nouns: { l: { type } }, formulas: { f: { type: optional, expression: { op: 'sub', args: [first('l', { where: a, of: field('id') }), first('l', { where: b, of: field('id') })] } } } })
		expect(valueOf(both({ ...listed, ordered: true }, is('eq', field('p'), int(1)), is('eq', field('p'), int(2))), { l: [item(1, 2), item(3, 1)] }))
			.toBe('2')
	})

	it('takes the first place, not the smallest identity', () => {
		const handle = defined({
			...taking({ of: field('id') }, optional, { ...listed, ordered: true, identity: 'id' }),
			predicates: { smallest: { predicate: each('forall', 'l', 'x', is('lte', orElse(formula('f'), int(0)), field('id', 'x'))) } },
		})
		expect(valueOf(handle, { l: [item(3, 0), item(1, 0)] }))
			.toBe('3')
		expect(proveExpression(handle, { kind: 'always', predicate: 'smallest' }).status)
			.toBe('counterexample')
	})

	it('settles what orderBy leaves tied by the order of an ordered list (D511)', () => {
		// 方向只管這一層：不管 `asc` 或 `desc`，平手時都取原本順序最前面的。
		for (const [key, expected] of [[asc(field('p')), ['2', '1', '3']], [desc(field('p')), ['1', '3', '1']]] as const) {
			const handle = defined(taking({ orderBy: [key], of: field('id') }, optional, { ...listed, ordered: true }))
			expect([[item(1, 2), item(2, 1), item(3, 1)], [item(3, 2), item(1, 1), item(2, 2)], [item(1, 2), item(3, 1), item(2, 1)]].map(l => valueOf(handle, { l })))
				.toEqual(expected)
			expect(proveExpression(handle, { kind: 'settled', formula: 'f' }).status)
				.toBe('proved')
		}
	})

	it('still sorts an ordered list by its identity in a proof when no tie reads its order (D511)', () => {
		const queue = (maxItems: number, ordered: object = { ordered: true }) => ({ type: { type: 'list', maxItems, identity: 'id', ...ordered, fields: { id: { type: 'integer' }, p: { type: 'integer' } } } })
		const proof = (definition: object) => proveExpression(defined(definition), { kind: 'always', predicate: 'q' }).status
		// 讀的是另一份清單。
		const ids = is('gte', field('id', 'x'), int(1))
		expect(proof({
			nouns: { a: queue(7), b: queue(2) },
			formulas: { f: { type: optional, expression: first('b', { orderBy: [asc(field('p'))], of: field('id') }) } },
			predicates: { q: { predicate: any(not(each('forall', 'a', 'x', all(ids, is('lte', field('id', 'x'), int(6))))), is('lte', node({ op: 'count', list: 'a', as: 'x', where: ids }), int(6)), is('eq', formula('f'), int(3))) } },
		}))
			.toBe('proved')
		// 最後一層是識別欄位，不會平手。
		expect(proof({
			nouns: { a: queue(5) },
			formulas: { f: { type: optional, expression: first('a', { orderBy: [asc(field('p')), asc(field('id'))], of: field('p') }) } },
			predicates: { q: { predicate: each('forall', 'a', 'x', is('lte', orElse(formula('f'), field('p', 'x')), field('p', 'x'))) } },
		}))
			.toBe('proved')
	})

	it('does not reorder the items of an ordered list in a proof when only a tie reads their order (D511)', () => {
		const smallest = (ordered: object) => defined({
			...taking({ orderBy: [asc(field('p'))], of: field('id') }, optional, { ...listed, ...ordered, identity: 'id' }),
			// 並列的幾筆裡取到的識別值最小：只有照識別值排好時才對。
			predicates: { smallest: { predicate: each('forall', 'l', 'x', any(is('gt', field('p', 'x'), int(0)), is('lte', orElse(formula('f'), int(0)), field('id', 'x')))) } },
		})
		const claim = { kind: 'always', predicate: 'smallest' } as const
		expect(valueOf(smallest({ ordered: true }), { l: [item(3, 0), item(1, 0)] }))
			.toBe('3')
		expect(proveExpression(smallest({ ordered: true }), claim).status)
			.toBe('counterexample')
	})
})

const EPOCH: ExpressionNode = { literal: { type: 'instant', value: '1970-01-01T00:00:00Z' } }
const free = (of: string): ExpressionPredicate => is('eq', field('available', of), YES)
const waited = (of: string): ExpressionNode => orElse(field('lastBookedAt', of), EPOCH)
const PRIORITY = desc(field('priority', 'h'))
const LONGEST = asc(waited('h'))
const HOSTS = { type: 'list', identity: 'name', fields: { name: { type: 'text' }, available: { type: 'boolean' }, priority: { type: 'integer' }, lastBookedAt: { type: 'instant', optional: true } } } as const
/** 排程 55：可以的主持人裡，優先度最高的先；相同時選最久沒被預約的。Predicate 照這句話寫，沒有用到 `collect`。 */
function scheduling(orderBy: readonly object[], hosts: object = HOSTS) {
	/** o 比 c 更該被選。 */
	const better = any(is('gt', field('priority', 'o'), field('priority', 'c')), all(is('eq', field('priority', 'o'), field('priority', 'c')), is('lt', waited('o'), waited('c'))))
	const chosen = (holds: ExpressionPredicate): ExpressionPredicate => any(not(present(formula('host'))), each('exists', 'hosts', 'c', all(is('eq', field('name', 'c'), formula('host')), holds)))
	return defined({
		nouns: { hosts: { type: hosts } },
		formulas: { host: { type: { type: 'text', optional: true }, expression: first('hosts', { as: 'h', where: free('h'), orderBy, of: field('name', 'h') }) } },
		predicates: {
			right: { predicate: chosen(all(free('c'), not(each('exists', 'hosts', 'o', all(free('o'), better))))) },
			available: { predicate: chosen(free('c')) },
			found: { predicate: any(present(formula('host')), not(each('exists', 'hosts', 'c', free('c')))) },
		},
	})
}
const PLATFORM = { limits: { maxCases: 4_096, maxWork: 8_000_000, maxNodes: 40_000 } }

describe('the next host (scheduling 55)', () => {
	const handle = scheduling([PRIORITY, LONGEST])
	const ann = { name: 'Ann', available: true, priority: '2', lastBookedAt: '2026-01-02T00:00:00Z' }
	const bo = { name: 'Bo', available: true, priority: '2', lastBookedAt: '2026-01-01T00:00:00Z' }
	const cy = { name: 'Cy', available: false, priority: '3' }

	it('gives the results of the examples', () => {
		expect([[ann, bo, cy], [cy], [{ ...ann, lastBookedAt: undefined }, bo].map(({ lastBookedAt, ...host }) => lastBookedAt ? { ...host, lastBookedAt } : host)].map(hosts => valueOf(handle, { hosts }, 'host')))
			.toEqual(['Bo', null, 'Ann'])
		const never = [ann, bo].map(({ lastBookedAt: _, ...host }) => host)
		expect(valueOf(handle, { hosts: never }, 'host'))
			.toBe('ORDER_TIED formulas/host/expression')
	})

	it('finds that Ann and Bo can tie', () => {
		const result = checkExpression(handle, { kind: 'settled', formula: 'host' }, PLATFORM)
		expect(result)
			.toMatchObject({ status: 'counterexample', minimal: true, diagnostic: { code: 'ORDER_TIED', path: ['formulas', 'host', 'expression'] } })
		const { hosts } = (result as unknown as { inputs: { hosts: readonly { name: string, available: boolean, priority: string, lastBookedAt?: string }[] } }).inputs
		expect(hosts)
			.toHaveLength(2)
		expect([hosts[0]!.name === hosts[1]!.name, hosts[0]!.priority === hosts[1]!.priority, hosts.every(host => host.available)])
			.toEqual([false, true, true])
		// 抽樣自己也找得到，不靠證明。
		expect(sampleExpression(handle, { kind: 'settled', formula: 'host' }))
			.toMatchObject({ status: 'counterexample', diagnostic: { code: 'ORDER_TIED' } })
		// 補上不重複的一層就不會並列。
		expect(proveExpression(scheduling([PRIORITY, LONGEST, asc(field('name', 'h'))]), { kind: 'settled', formula: 'host' }))
			.toEqual({ status: 'proved', method: 'interval' })
	})

	it('finds what is wrong with looking at the last booking first', () => {
		const swapped = scheduling([LONGEST, PRIORITY])
		const claim = { kind: 'always', predicate: 'right' } as const
		const { inputs } = proveWithinSize(swapped, claim, PLATFORM) as { inputs: ExpressionInputs }
		expect(inputs.hosts)
			.toHaveLength(2)
		const right = (host: typeof handle): unknown => {
			const result = evaluateExpression(host, inputs)
			return result.success && result.predicates.right
		}
		expect([right(swapped), right(handle)])
			.toEqual([{ status: 'value', value: false }, { status: 'value', value: true }])
		expect(sampleExpression(swapped, claim).status)
			.toBe('counterexample')
	})

	// 查到 `maxItems` 就是全部，不用等預算用完。欄位有範圍時快很多：沒有範圍的 3 筆要好幾秒。
	const upTo = (maxItems: number) => scheduling([PRIORITY, LONGEST], { ...HOSTS, maxItems, fields: { ...HOSTS.fields, priority: { type: 'integer', min: '0', max: '10' }, lastBookedAt: { type: 'instant', min: '2026-01-01T00:00:00Z', max: '2027-01-01T00:00:00Z', optional: true } } })
	it('checks that nobody comes before the host it takes, in every list of up to 3 hosts', () => {
		expect(proveWithinSize(upTo(3), { kind: 'always', predicate: 'right' }, PLATFORM))
			.toEqual({ status: 'proved', method: 'linear' })
	})

	it('checks that it takes someone who is available when there is one, in every list of up to 6 hosts', () => {
		for (const predicate of ['available', 'found']) {
			expect(proveWithinSize(upTo(6), { kind: 'always', predicate }, PLATFORM))
				.toEqual({ status: 'proved', method: 'linear' })
		}
	})
})

describe('what cannot be found, seen from outside', () => {
	const order = { orderBy: [asc(field('p'))], of: field('id') }
	const inside = (more: object) => defined({
		nouns: { l: { type: listed }, m: { type: listed } },
		formulas: { f: { type: optional, expression: first('l', { ...order, ...more }) }, g: { type: { type: 'integer' }, expression: orElse(formula('f'), int(0)) } },
		predicates: {
			reads: { predicate: is('gte', formula('g'), int(0)) },
			asks: { predicate: any(present(first('l', { ...order, ...more })), is('eq', int(1), int(1))) },
			itemwise: { predicate: each('forall', 'm', 'y', is('gte', orElse(first('l', { as: 'x', ...(more as { where?: object }).where ? { where: is('gte', field('p', 'x'), field('p', 'y')) } : {}, orderBy: [asc(field('p', 'x'))], of: field('id', 'x') }), int(0)), int(0))) },
		},
	})
	const claims: readonly ExpressionClaim[] = [
		{ kind: 'defined', formula: 'f' },
		{ kind: 'defined', formula: 'g' },
		...(['reads', 'asks', 'itemwise'] as const).flatMap(predicate => [{ kind: 'defined', predicate }, { kind: 'settled', predicate }, { kind: 'always', predicate }] as const),
	]

	// 值域說「一定求得出值」時，證明不會再去看並列：每一層都要把可能並列往外傳。
	it('is not lost in formulas, predicates and other operators', () => {
		for (const more of [{}, { where: is('gte', field('p'), int(1)) }]) {
			const handle = inside(more)
			const { formulas, predicates } = rangesOf(getCompiled(handle)!, 'refined')
			expect([formulas.get('f'), formulas.get('g'), predicates.get('reads'), predicates.get('asks'), predicates.get('itemwise')].map(range => range!.mayFail))
				.toEqual([true, true, true, true, true])
			for (const claim of claims) {
				const found = proveExpression(handle, claim)
				// \`always\` 只說求得出值的時候，所以證得出來。
				expect([JSON.stringify(claim), found.status])
					.toEqual([JSON.stringify(claim), (claim as { kind: string }).kind === 'always' ? 'proved' : 'counterexample'])
			}
		}
	})

	it('is gone when no two items can tie', () => {
		const list = { ...listed, identity: 'id' }
		const mayFail = (more: object, type: object = list) => rangesOf(getCompiled(defined(taking({ of: field('p'), ...more }, optional, type)))!, 'refined').formulas.get('f')!.mayFail
		const sum: ExpressionNode = { op: 'add', args: [field('p'), field('id')] }
		expect([
			mayFail({ orderBy: [asc(field('p')), asc(field('id'))], of: sum }),
			mayFail({}, { ...listed, ordered: true }),
			// 並列的幾筆 `of` 一定相同。
			mayFail({ orderBy: [desc(field('p'))] }),
			mayFail({ orderBy: [desc(field('id'))] }, { ...listed, maxItems: 1 }),
		])
			.toEqual([false, false, false, false])
		expect([
			mayFail({ orderBy: [asc(field('p'))], of: field('id') }),
			// 沒有宣告識別欄位時，`id` 可以重複。
			mayFail({ orderBy: [asc(orElse(field('t'), int(0))), asc(field('id'))] }, listed),
			mayFail({ orderBy: [asc(field('t')), asc(field('id'))], of: field('p') }),
			mayFail({ where: is('gte', field('t'), int(1)), orderBy: [asc(field('id'))] }),
		])
			.toEqual([true, true, true, true])
	})

	it('has no value when nothing passes where, whatever of is', () => {
		const handle = defined({ ...taking({ orderBy: [asc(field('p'))], of: int(1) }), predicates: { p: { predicate: present(formula('f')) } } })
		expect(proveExpression(handle, { kind: 'always', predicate: 'p' }))
			.toMatchObject({ status: 'counterexample', inputs: { l: [] } })
		// 型別必填的公式會被「會不會讀到沒有的值」找到。
		const required = defined(taking({ orderBy: [asc(field('p')), asc(field('id'))], of: field('id') }, { type: 'integer' }))
		expect(checkExpression(required, { kind: 'given', formula: 'f' }))
			.toMatchObject({ status: 'counterexample', inputs: { l: [] }, diagnostic: { code: 'VALUE_ABSENT', absent: { first: 'l' } } })
	})
})

describe('settled', () => {
	const tied = { orderBy: [asc(field('p'))], of: field('id') }
	const handle = defined({
		nouns: { l: { type: listed }, x: { type: digit } },
		formulas: { f: { type: optional, expression: first('l', tied) }, sure: { type: optional, expression: first('l', { orderBy: [asc(field('p'))], of: field('p') }) } },
		predicates: {
			uses: { predicate: present(formula('f')) },
			itself: { predicate: all(present(formula('f')), present(first('l', { ...tied, where: is('eq', field('ok'), YES) }))) },
			one: { predicate: { op: 'eq', args: [node({ op: 'count', list: 'l' }), int(1)] } },
			reads: { predicate: is('gt', first('l', { orderBy: [asc(field('p'))], of: field('p') }), int(0)) },
		},
		properties: { kept: { followUp: { l: { op: 'map', set: { p: noun('x') } } }, holds: any(not(present(formula('f'))), present(node({ formula: 'f', run: 'followUp' }))) } },
	})
	const status = (claim: ExpressionClaim) => [proveExpression(handle, claim).status, sampleExpression(handle, claim).status]

	it('asks whether a formula, a predicate or a property fails because of a tie', () => {
		expect([status({ kind: 'settled', formula: 'f' }), status({ kind: 'settled', predicate: 'uses' }), status({ kind: 'settled', property: 'kept' })])
			.toEqual([['counterexample', 'counterexample'], ['counterexample', 'counterexample'], ['counterexample', 'counterexample']])
		expect([status({ kind: 'settled', formula: 'sure' }), status({ kind: 'settled', formula: 'f', assume: 'one' })])
			.toEqual([['proved', 'passed'], ['proved', 'passed']])
	})

	it('does not count the other reasons', () => {
		// 清單是空的時候讀到沒有的值，不是並列；證明證的是更強的「求值不會失敗」，所以證不出來。
		expect(checkExpression(handle, { kind: 'settled', predicate: 'reads' }).status)
			.toBe('sampled')
		expect(proveExpression(handle, { kind: 'settled', predicate: 'reads' }))
			.toMatchObject({ status: 'incomplete', reason: 'unconfirmed' })
		expect(status({ kind: 'given', formula: 'f' }))
			.toEqual(['incomplete', 'passed'])
		expect(status({ kind: 'given', predicate: 'reads' }))
			.toEqual(['counterexample', 'counterexample'])
	})

	it('asks only about what the definition itself takes with own', () => {
		expect(status({ kind: 'settled', predicate: 'uses', own: true }))
			.toEqual(['proved', 'passed'])
		expect(status({ kind: 'settled', predicate: 'itself', own: true }))
			.toEqual(['counterexample', 'counterexample'])
		expect(sampleExpression(handle, { kind: 'settled', predicate: 'itself', own: true }))
			.toMatchObject({ diagnostic: { code: 'ORDER_TIED', path: ['predicates', 'itself', 'predicate', 'args', 1, 'args', 0] } })
		expect(status({ kind: 'settled', property: 'kept', own: true }))
			.toEqual(['proved', 'passed'])
	})

	it('treats every field of a record that others take as fields of the same item', () => {
		// `pair` 是同一筆的兩個欄位：引用它的 Predicate 問自己時，兩個欄位還是同一筆的。
		const pairs = defined({
			nouns: { l: { type: { ...listed, fields: { a: digit, b: digit, p: digit } } } },
			formulas: { pair: { type: { type: 'record', optional: true, fields: { a: digit, b: digit } }, expression: first('l', { orderBy: [asc(field('p'))], of: { record: { a: field('a'), b: field('b') } } }) } },
			predicates: {
				same: { predicate: each('forall', 'l', 'x', is('eq', field('a', 'x'), field('b', 'x'))) },
				kept: { predicate: any(not(present(formula('pair'))), is('eq', node({ formula: 'pair', follow: ['a'] }), node({ formula: 'pair', follow: ['b'] }))) },
			},
		})
		expect(proveExpression(pairs, { kind: 'always', predicate: 'kept', assume: 'same' }).status)
			.toBe('proved')
		expect([true, false].map(own => proveExpression(pairs, { kind: 'settled', predicate: 'kept', own }).status))
			.toEqual(['proved', 'counterexample'])
		expect([true, false].map(own => sampleExpression(pairs, { kind: 'settled', formula: 'pair', own }).status))
			.toEqual(['counterexample', 'counterexample'])
	})

	it('treats them as fields of the same item, also when what they are ordered by may be missing', () => {
		const pairs = defined({
			nouns: { l: { type: { type: 'list', maxItems: 2, fields: { a: digit, b: digit, t: { ...digit, optional: true } } } }, gone: { type: optional } },
			formulas: {
				pair: { type: { type: 'record', optional: true, fields: { a: digit, b: digit } }, expression: first('l', { orderBy: [asc(field('t'))], of: { record: { a: field('a'), b: field('b') } } }) },
				f: { type: { type: 'integer' }, expression: { op: 'if', condition: any(not(present(formula('pair'))), is('eq', node({ formula: 'pair', follow: ['a'] }), node({ formula: 'pair', follow: ['b'] }))), then: int(0), else: noun('gone') } },
			},
			predicates: { same: { predicate: each('forall', 'l', 'x', is('eq', field('a', 'x'), field('b', 'x'))) } },
		})
		expect(proveExpression(pairs, { kind: 'given', formula: 'f', own: true, assume: 'same' }).status)
			.toBe('proved')
		expect(proveExpression(pairs, { kind: 'given', formula: 'f', own: true }).status)
			.toBe('counterexample')
	})

	it('does not know which of the tied items the others take', () => {
		// `taken` 每一筆都並列，選到的可能是識別值最大的那一筆，這時識別值比它小的還有兩筆並列。
		const handle = defined({
			nouns: { l: { type: { type: 'list', identity: 'id', maxItems: 3, fields: { id: digit } } } },
			formulas: {
				taken: { type: optional, expression: first('l', { orderBy: [asc(int(0))], of: field('id') }) },
				f: { type: optional, expression: first('l', { where: is('lt', field('id'), orElse(formula('taken'), int(0))), orderBy: [asc(int(0))], of: field('id') }) },
			},
		})
		expect(proveExpression(handle, { kind: 'settled', formula: 'f', own: true }).status)
			.toBe('counterexample')
	})

	it('is refused like the other claims', () => {
		expect([{ kind: 'settled' }, { kind: 'settled', formula: 'missing' }].map((claim) => {
			const result = proveExpression(handle, claim as never)
			return result.status === 'incomplete' && result.reason
		}))
			.toEqual(['invalid', 'invalid'])
	})
})

describe('a followUp', () => {
	it('takes the first item of the list it changed', () => {
		const handle = defined({
			nouns: { l: { type: listed } },
			formulas: { f: { type: optional, expression: first('l', { orderBy: [desc(field('p')), asc(field('id'))], of: field('id') }) } },
			properties: {
				same: { followUp: { l: { op: 'map', as: 'x', set: { p: { op: 'if', condition: is('gt', field('p', 'x'), int(2)), then: int(2), else: field('p', 'x') } } } }, holds: any(not(present(formula('f'))), is('eq', node({ formula: 'f', run: 'followUp' }), formula('f'))) },
				kept: { followUp: { l: { op: 'map', as: 'x', set: { t: field('p', 'x') } } }, holds: any(not(present(formula('f'))), is('eq', node({ formula: 'f', run: 'followUp' }), formula('f'))) },
			},
		})
		// 3 分的壓成 2 分之後和別人並列，換成編號小的那一個。
		expect(evaluateExpressionProperty(handle, 'same', { l: [item(2, 3), item(1, 2)] } as ExpressionInputs))
			.toMatchObject({ outcome: 'violated', followUp: { l: [{ id: '2', p: '2' }, { id: '1', p: '2' }] } })
		expect(['same', 'kept'].map(property => proveExpression(handle, { kind: 'property', property }).status))
			.toEqual(['counterexample', 'proved'])
	})
})

describe('the mutants', () => {
	const people = { type: 'list', maxItems: 3, identity: 'id', fields: { id: digit, p: digit, t: digit, ok: { type: 'boolean' } } } as const
	const handle = defined({ nouns: { l: { type: people } }, formulas: { f: { type: optional, expression: first('l', { where: is('eq', field('ok'), YES), orderBy: [desc(field('p')), asc(field('t')), asc(field('id'))], of: field('id') }) } } })
	const mutantsOf = (of: ReturnType<typeof defined>) => {
		const result = generateExpressionMutants(of)
		if (!result.success)
			throw new Error('no mutants')
		return result.mutants.map(({ definition, path, ...change }) => ({ ...change, path: path.join('/'), expression: definition.formulas!.f!.expression as unknown as Record<string, unknown> }))
	}
	const person = (id: number, p: number, t: number, ok = true) => ({ id: String(id), p: String(p), t: String(t), ok })
	const vector = (l: readonly object[], f: string | null): ExpressionMutantVector => ({ inputs: { l } as ExpressionInputs, formulas: { f } })

	it('drop a level, turn one around and drop where', () => {
		const found = mutantsOf(handle)
		expect(found.map(({ expression: _, ...mutant }) => mutant))
			.toEqual([
				{ change: 'orderKey', before: 'desc', after: 'none', path: 'formulas/f/expression/orderBy/0' },
				{ change: 'direction', before: 'desc', after: 'asc', path: 'formulas/f/expression/orderBy/0' },
				{ change: 'orderKey', before: 'asc', after: 'none', path: 'formulas/f/expression/orderBy/1' },
				{ change: 'direction', before: 'asc', after: 'desc', path: 'formulas/f/expression/orderBy/1' },
				{ change: 'orderKey', before: 'asc', after: 'none', path: 'formulas/f/expression/orderBy/2' },
				{ change: 'direction', before: 'asc', after: 'desc', path: 'formulas/f/expression/orderBy/2' },
				{ change: 'where', before: 'where', after: 'none', path: 'formulas/f/expression/where' },
			])
		expect(found[0]!.expression)
			.toEqual(first('l', { where: is('eq', field('ok'), YES), orderBy: [asc(field('t')), asc(field('id'))], of: field('id') }))
		expect(found[3]!.expression.orderBy)
			.toEqual([desc(field('p')), desc(field('t')), asc(field('id'))])
		expect(found[6]!.expression)
			.not.toHaveProperty('where')
	})

	it('do not take the only level of a list without an order away', () => {
		const changes = (type: object) => mutantsOf(defined(taking({ orderBy: [asc(field('p'))], of: field('id') }, optional, type)))
			.map(({ change }) => change)
		expect([changes(listed), changes({ ...listed, ordered: true })])
			.toEqual([['direction'], ['orderKey', 'direction']])
	})

	it('are caught by vectors that need each of them', () => {
		const verdicts = (vectors: readonly ExpressionMutantVector[]) => {
			const result = assessExpressionMutants(handle, vectors)
			return result.success && result.results.map(({ verdict }) => verdict)
		}
		const full = [
			vector([person(0, 1, 0), person(1, 2, 1)], '1'),
			vector([person(0, 1, 1), person(1, 1, 0)], '1'),
			vector([person(2, 1, 1), person(1, 1, 1)], '1'),
			vector([person(0, 3, 0, false), person(1, 1, 1)], '1'),
		]
		expect(verdicts(full))
			.toEqual(Array.from({ length: 7 })
				.fill('killed'))
		// 少了並列在第一層的例子，第二層寫什麼都看不出來。
		expect(verdicts([full[0]!, full[3]!]))
			.toEqual(['killed', 'killed', 'survived', 'survived', 'survived', 'survived', 'killed'])
	})

	it('show an input that tells them apart, with every noun that either side reads', () => {
		const other = defined({
			nouns: { l: { type: people }, x: { type: digit } },
			formulas: { f: { type: optional, expression: first('l', { where: is('gte', field('p'), noun('x')), orderBy: [asc(field('id'))], of: field('id') }) } },
		})
		const result = assessExpressionMutants(other, [])
		const dropped = result.success && result.results.find(({ mutant }) => mutant.change === 'where')
		// 改過的公式不讀 `x`，見證還是要有它，原本的才求得出值。
		expect(dropped)
			.toMatchObject({ verdict: 'survived', witness: { formula: 'f', inputs: { x: expect.any(String), l: expect.anything() }, before: expect.anything(), after: expect.anything() } })
	})

	it('are equivalent when the change cannot be seen', () => {
		// 照 `id` 排過之後不會再並列，後面那一層拿掉、反向都一樣；`where` 一定成立。
		const same = defined({ nouns: { l: { type: people } }, formulas: { f: { type: optional, expression: first('l', { where: is('gte', field('p'), int(0)), orderBy: [asc(field('id')), asc(field('t'))], of: field('id') }) } } })
		const result = assessExpressionMutants(same, [])
		const verdicts = result.success && result.results.filter(({ mutant }) => (mutant.path.at(-2) === 'orderBy' && mutant.path.at(-1) === 1) || mutant.change === 'where')
			.map(({ verdict, mutant }) => [mutant.change, verdict])
		expect(verdicts)
			.toEqual([['orderKey', 'equivalent'], ['direction', 'equivalent'], ['where', 'equivalent']])
		// 一筆都不符合時，排序和 `of` 都走不到。
		const never = defined({ nouns: { l: { type: people } }, formulas: { f: { type: optional, expression: first('l', { where: is('gt', field('p'), int(3)), orderBy: [asc({ op: 'add', args: [field('p'), int(1)] })], of: { op: 'add', args: [field('id'), int(1)] } }) } } })
		const unreached = assessExpressionMutants(never, [])
		expect(unreached.success && unreached.results.filter(({ mutant }) => mutant.path.includes('by') || mutant.path.includes('of'))
			.map(result => [result.verdict, 'method' in result && result.method]))
			.toEqual(Array.from({ length: 4 }, () => ['equivalent', 'interval']))
	})
})

describe('the other analyses', () => {
	const branching = (then: ExpressionNode, where?: ExpressionPredicate) => defined(taking({
		...(where ? { where } : {}),
		orderBy: [asc({ op: 'if', condition: is('gt', field('p'), int(2)), then: int(0), else: field('p') } as ExpressionNode), asc(field('id'))],
		of: { op: 'if', condition: is('eq', field('t'), int(3)), then, else: int(0) },
	}, optional, { ...listed, identity: 'id', fields: { ...listed.fields, t: digit } }))
	const branchesOf = (handle: ReturnType<typeof defined>) => {
		const result = analyzeExpressionBranches(handle)
		return result.success && result.branches.map(({ path, branch, status }) => `${path.slice(3)
			.join('/')} ${branch} ${status}`)
	}

	it('reach the branches inside orderBy and of', () => {
		expect(branchesOf(branching(int(1))))
			.toEqual(['orderBy/0/by then reached', 'orderBy/0/by else reached', 'of then reached', 'of else reached'])
		expect(branchesOf(branching(int(1), all(is('lte', field('p'), int(2)), is('lt', field('t'), int(3))))))
			.toEqual(['orderBy/0/by then unreachable', 'orderBy/0/by else reached', 'of then unreachable', 'of else reached'])
	})

	it('find inputs at a comparison inside where, orderBy and of', () => {
		const handle = branching(int(1), is('gte', field('p'), int(1)))
		const comparisons = getExpressionComparisons(handle)!
		const points = findExpressionBoundaryInputs(handle, comparisons.map(({ path }) => ({ path, step: 0 as const })))
		expect(comparisons.map(({ path }) => path.slice(3)
			.join('/')))
			.toEqual(['of/condition', 'orderBy/0/by/condition', 'where'])
		expect(points.success && points.points.map(({ status }) => status))
			.toEqual(['found', 'found', 'found'])
	})

	it('do not promise a direction for anything it reads', () => {
		const handle = defined({
			nouns: { l: { type: listed }, x: { type: digit }, y: { type: digit } },
			formulas: { f: { type: optional, expression: { op: 'add', args: [orElse(first('l', { where: is('gte', field('p'), noun('x')), orderBy: [desc(field('p'))], of: field('p') }), int(0)), { op: 'add', args: [noun('x'), noun('y')] }] } } },
		})
		const result = analyzeExpressionMonotonicity(handle)
		expect(result.success && result.monotonic.filter(({ formula: name }) => name === 'f')
			.map(({ noun: read, field: inside, direction }) => [read, inside, direction]))
			.toEqual([['y', undefined, 'nondecreasing']])
	})

	it('do not count a size in which the order was never needed', () => {
		const open = { type: 'list', identity: 'id', fields: { id: { type: 'integer' }, p: { type: 'integer' } } }
		const asked = (assume: ExpressionPredicate) => {
			const handle = defined({
				nouns: { l: { type: open } },
				formulas: { f: { type: optional, expression: first('l', { as: 'x', orderBy: [asc(field('p', 'x')), asc(field('id', 'x'))], of: field('id', 'x') }) } },
				predicates: { few: { predicate: assume }, some: { predicate: any(not(present(formula('f'))), each('exists', 'l', 'y', is('eq', field('id', 'y'), formula('f')))) } },
			})
			const result = proveWithinSize(handle, { kind: 'always', predicate: 'some', assume: 'few' }, { limits: { maxCases: 200, maxWork: 200_000 } })
			return result.status === 'bounded' && result.bounded.unreached
		}
		expect([asked(is('eq', int(1), int(1))), asked(is('lte', node({ op: 'count', list: 'l' }), int(1)))])
			.toEqual([undefined, 'threshold'])
	})

	it('often try items that tie', () => {
		const handle = defined({ nouns: { l: { type: { type: 'list', maxItems: 3, fields: { p: { type: 'integer' }, t: { type: 'integer' }, id: { type: 'integer' } } } } }, formulas: { f: { type: optional, expression: first('l', { orderBy: [asc(field('p')), asc(field('t'))], of: field('id') }) } } })
		const inputs = sampleInputs(handle, { kind: 'settled', formula: 'f' }, { samples: 200 })
		const tied = inputs.filter((item) => {
			const result = evaluateExpression(handle, item)
			return result.success && result.formulas.f!.status === 'failed'
		})
		expect(tied.length)
			.toBeGreaterThan(20)
	})
})

describe('the budget of a claim', () => {
	it('also pays for checking a proof about collect', () => {
		const list = { type: 'list', maxItems: 6, fields: { p: { type: 'integer' }, t: { type: 'integer' }, id: { type: 'integer' } } }
		const handle = defined({
			nouns: { l: { type: list } },
			formulas: { f: { type: optional, expression: first('l', { orderBy: [desc(field('p')), asc(field('t'))], of: field('p') }) } },
			predicates: { p: { predicate: any(not(present(formula('f'))), each('exists', 'l', 'x', is('eq', field('p', 'x'), formula('f')))) } },
		})
		const compiled = getCompiled(handle)!
		const [goal] = goalsOf(compiled, readClaim(compiled, { kind: 'always', predicate: 'p' }) as ClaimTarget)
		const spent: number[] = []
		const limits = { ...DEFAULT_EXPRESSION_PROOF_LIMITS, ...PLATFORM.limits }
		expect(solveGoal(goal!, limits, undefined, ({ work }) => spent.push(work)).status)
			.toBe('proved')
		// 第一筆是找證明用掉的，後面每一筆是核對一組輸入用掉的。
		expect(spent.length)
			.toBeGreaterThan(3)
		expect(Math.max(...spent.slice(1)))
			.toBeGreaterThan(0)
	})
})
