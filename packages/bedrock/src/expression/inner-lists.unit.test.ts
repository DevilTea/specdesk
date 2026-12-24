// 清單的每一筆裡面又有清單時，逐筆讀裡面的那一份（補格式組 2a，D508 (1)）：讀到的只有那一筆的，證明、抽樣、性質和分支的結論和逐一求值相同。
import type { ExpressionClaim } from './proof'
import type { ExpressionDefinition, ExpressionInputs, ExpressionListSource, ExpressionNode, ExpressionPredicate } from './types'
import { describe, expect, it, vi } from 'vitest'
import { defineExpression, getCompiled } from './definition'
import { analyzeExpressionBranches, analyzeExpressionRanges, assessExpressionMutants, checkExpression, checkExpressionShape, evaluateExpression, evaluateExpressionProperty, proveExpression, sampleExpression } from './index'
import { loweredHandle } from './record-map'
import { sampleInputs } from './sampling'

// 隨機比對算得多，整套一起跑又量 coverage 時會超過預設的 5 秒；這裡量的是對不對，不是快不快。
vi.setConfig({ testTimeout: 30_000 })

const integer = { type: 'integer', min: '0', max: '2' } as const
const field = (name: string, of?: string): ExpressionNode => ({ field: name, ...(of === undefined ? {} : { of }) })
const int = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const linesOf = (of?: string): ExpressionListSource => ({ field: 'lines', ...(of === undefined ? {} : { of }) })
const compare = (op: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte', a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op, args: [a, b] })
const each = (op: 'forall' | 'exists', list: ExpressionListSource, as: string, holds: ExpressionPredicate): ExpressionPredicate => ({ op, list, as, holds })

function defined(definition: ExpressionDefinition) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
function problems(definition: ExpressionDefinition): string[] {
	const result = defineExpression(definition)
	return result.valid ? [] : result.diagnostics.map(({ code, path, message }) => `${code} ${path.join('/')}: ${message}`)
}
type Orders = ExpressionDefinition['nouns']
/** 訂單和它的明細；`optional` 是明細可以不給，`identity` 是明細有識別欄位。 */
function ordersOf({ optional, identity, size = 2 }: { optional?: boolean, identity?: boolean, size?: number } = {}): Orders {
	return { orders: { type: { type: 'list', maxItems: size, fields: { limit: { type: 'integer', min: '0', max: '1' }, lines: { type: 'list', maxItems: size, ...(identity ? { identity: 'n' } : {}), ...(optional ? { optional: true } : {}), fields: { n: integer } } } } } } as Orders
}
/** 每一組輸入。 */
function everyInput({ optional, identity }: { optional?: boolean, identity?: boolean } = {}): readonly ExpressionInputs[] {
	const ns = ['0', '1', '2'].map(n => ({ n }))
	const lines = [[], ...ns.map(n => [n]), ...ns.flatMap(a => ns.filter(b => !identity || a !== b)
		.map(b => [a, b]))]
	const rows = ['0', '1'].flatMap(limit => [...lines.map(items => ({ limit, lines: items })), ...(optional ? [{ limit }] : [])])
	return [[], ...rows.map(row => [row]), ...rows.flatMap((a, at) => rows.slice(at)
		.map(b => [a, b]))].map(orders => ({ orders }) as unknown as ExpressionInputs)
}
function valueOf(handle: ReturnType<typeof defined>, input: ExpressionInputs, name: string): boolean | undefined {
	const result = evaluateExpression(handle, input, { formulas: [], predicates: [name] })
	if (!result.success)
		throw new Error(JSON.stringify([input, result.diagnostics]))
	const item = result.predicates[name]!
	return item.status === 'value' ? item.value : undefined
}

describe('the format', () => {
	const shape = (value: unknown): string[] => checkExpressionShape(value, 'predicate').diagnostics.map(({ code, path }) => `${code} ${path.join('/')}`)
	it('says which item the list belongs to by the same rules as a field', () => {
		const inner = (list: unknown) => shape({ op: 'forall', list: 'orders', as: 'o', holds: { op: 'exists', list, as: 'l', holds: compare('eq', field('n', 'l'), int(1)) } })
		expect(inner({ field: 'lines' }))
			.toEqual([])
		expect(inner({ field: 'box', of: 'o', follow: ['lines'] }))
			.toEqual([])
		expect(inner({ field: 'lines', of: 'l' }))
			.toEqual(['UNKNOWN_ITEM holds/list/of'])
		expect(inner({ field: 'lines', follow: [] }))
			.toEqual(['SHAPE_INVALID holds/list'])
		expect(inner({ field: 'lines', noun: 'orders' }))
			.toEqual(['SHAPE_INVALID holds/list'])
		expect(shape({ op: 'exists', list: { field: 'lines' }, holds: compare('eq', field('n'), int(1)) }))
			.toEqual(['FIELD_OUTSIDE_LIST list'])
		// 外面不只一筆時要寫是哪一筆。
		expect(shape(each('forall', 'orders', 'o', each('forall', 'orders', 'p', { op: 'exists', list: { field: 'lines' }, holds: compare('eq', int(1), int(1)) }))))
			.toEqual(['UNKNOWN_ITEM holds/holds/list'])
		// 只收內部用的寫法不能由作者寫。
		expect(shape({ op: 'exists', list: 'orders', within: {}, holds: compare('eq', int(1), int(1)) }))
			.not
			.toEqual([])
	})

	it('checks what the name leads to', () => {
		const nouns = { ...ordersOf(), people: { type: { type: 'list', identity: 'id', fields: { id: { type: 'text' }, tags: { type: 'list', fields: { n: integer } } } } }, visits: { type: { type: 'list', fields: { by: { type: 'ref', list: 'people' } } } } } as Orders
		const read = (list: ExpressionListSource, from: string) => problems({ nouns, predicates: { p: { predicate: each('forall', from, 'o', each('exists', list, 'l', compare('eq', field('n', 'l'), int(1)))) } } })
		expect(read(linesOf('o'), 'orders'))
			.toEqual([])
		expect(read({ field: 'limit', of: 'o' }, 'orders'))
			.toEqual(['TYPE_MISMATCH predicates/p/predicate/holds/list: limit of orders is not a list'])
		expect(read({ field: 'items', of: 'o' }, 'orders'))
			.toEqual(['UNKNOWN_FIELD predicates/p/predicate/holds/list: Unknown field "items"'])
		expect(read({ field: 'by', of: 'o', follow: ['tags'] }, 'visits'))
			.toEqual(['TYPE_MISMATCH predicates/p/predicate/holds/list: by.tags goes through a ref; a list is only read from the item it belongs to'])
	})
})

describe('evaluation', () => {
	const orders = [
		{ id: 'a', lines: [{ sku: 'x', quantity: '2' }, { sku: 'y', quantity: '3' }] },
		{ id: 'b', lines: [] },
		{ id: 'c', lines: [{ sku: 'x', quantity: '5' }] },
	]
	const line = { type: 'list', identity: 'sku', fields: { sku: { type: 'text' }, quantity: { type: 'integer', min: '0' } } } as const
	const nouns = (optional?: true) => ({ orders: { type: { type: 'list', identity: 'id', fields: { id: { type: 'text' }, lines: { ...line, ...(optional ? { optional } : {}) } } } } }) as Orders

	it('reads only the list of that item', () => {
		const handle = defined({ nouns: nouns(), formulas: {
			total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'orders', of: { op: 'sum', list: { field: 'lines' }, as: 'l', of: field('quantity', 'l') } } },
			large: { type: { type: 'integer' }, expression: { op: 'count', list: 'orders', as: 'o', where: compare('gt', { op: 'sum', list: linesOf('o'), as: 'l', of: field('quantity', 'l') }, int(4)) } },
			empty: { type: { type: 'integer' }, expression: { op: 'count', list: 'orders', as: 'o', where: compare('eq', { op: 'count', list: linesOf('o') }, int(0)) } },
			// 兩張訂單各自的明細互相比：同一個 sku 出現在別張訂單。
			shared: { type: { type: 'integer' }, expression: { op: 'count', list: 'orders', as: 'o', where: each('exists', 'orders', 'p', { op: 'all', args: [compare('neq', field('id', 'o'), field('id', 'p')), each('exists', linesOf('o'), 'l', each('exists', linesOf('p'), 'm', compare('eq', field('sku', 'l'), field('sku', 'm'))))] }) } },
		} })
		expect(evaluateExpression(handle, { orders } as unknown as ExpressionInputs))
			.toMatchObject({ success: true, formulas: { total: { value: { value: '10' } }, large: { value: { value: '2' } }, empty: { value: { value: '1' } }, shared: { value: { value: '2' } } } })
	})

	it('has no value when the list of an item is not given, unless it is asked first', () => {
		const every: ExpressionPredicate = each('exists', linesOf('o'), 'l', compare('gt', field('quantity', 'l'), int(0)))
		const handle = defined({ nouns: nouns(true), predicates: {
			plain: { predicate: each('forall', 'orders', 'o', every) },
			asked: { predicate: each('forall', 'orders', 'o', { op: 'any', args: [{ op: 'not', args: [{ op: 'isPresent', args: [field('lines', 'o')] }] }, every] }) },
		} })
		const result = evaluateExpression(handle, { orders: [orders[0], { id: 'b' }] } as unknown as ExpressionInputs)
		expect(result)
			.toMatchObject({ success: true, predicates: { plain: { status: 'failed', diagnostic: { code: 'VALUE_ABSENT' } }, asked: { status: 'value', value: true } } })
	})

	it('records the position in the list of the item', () => {
		const handle = defined({ nouns: nouns(), predicates: { p: { predicate: each('forall', 'orders', 'o', each('exists', linesOf('o'), 'l', compare('gt', field('quantity', 'l'), int(2)))) } } })
		const result = evaluateExpression(handle, { orders } as unknown as ExpressionInputs, { comparisons: true })
		expect(result.success && result.comparisons?.map(item => item.item))
			.toEqual([0, 1, 0])
	})

	it('reads three levels, and lists behind a record', () => {
		const handle = defined({
			nouns: { shops: { type: { type: 'list', fields: { box: { type: 'record', optional: true, fields: { orders: { type: 'list', fields: { lines: { type: 'list', fields: { n: integer } } } } } } } } } } as unknown as Orders,
			formulas: { total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'shops', as: 's', where: { op: 'isPresent', args: [field('box', 's')] }, of: { op: 'sum', list: { field: 'box', of: 's', follow: ['orders'] }, as: 'o', of: { op: 'mul', args: [{ op: 'count', list: { field: 'box', of: 's', follow: ['orders'] } }, { op: 'sum', list: linesOf('o'), as: 'l', of: field('n', 'l') }] } } } } },
		})
		const shops = [{ box: { orders: [{ lines: [{ n: '1' }, { n: '2' }] }, { lines: [{ n: '2' }] }] } }, {}, { box: { orders: [{ lines: [] }, { lines: [{ n: '1' }] }, { lines: [] }] } }]
		expect(evaluateExpression(handle, { shops } as unknown as ExpressionInputs))
			.toMatchObject({ success: true, formulas: { total: { value: { value: '13' } } } })
	})
})

describe('proofs agree with evaluating every input', () => {
	let state = 20261225
	const pickInt = (max: number): number => {
		state = (Math.imul(state ^ (state >>> 15), 0x2C1B3C6D) + 0x6D2B79F5) >>> 0
		return (state >>> 8) % max
	}
	const pick = <T>(items: readonly T[]): T => items[pickInt(items.length)]!
	interface Around { readonly orders: readonly string[], readonly lines: readonly string[] }
	/** 讀得到的一份清單和進到它裡面之後讀得到的。 */
	function entered(around: Around): { list: ExpressionListSource, as: string, inner: Around } {
		const as = `x${around.orders.length + around.lines.length}`
		return around.orders.length > 0 && pickInt(4) > 0
			? { list: linesOf(pick(around.orders)), as, inner: { ...around, lines: [...around.lines, as] } }
			: { list: 'orders', as, inner: { ...around, orders: [...around.orders, as] } }
	}
	function number(around: Around, depth: number): ExpressionNode {
		if (depth > 0 && pickInt(3) === 0) {
			const { list, as, inner } = entered(around)
			return pick([
				(): ExpressionNode => ({ op: 'count', list, as, where: predicate(inner, depth - 1) }),
				(): ExpressionNode => ({ op: 'sum', list, as, of: number(inner, depth - 1) }),
			])()
		}
		const reads = [...around.orders.map(of => field('limit', of)), ...around.lines.map(of => field('n', of))]
		return reads.length > 0 && pickInt(3) > 0 ? pick(reads) : int(pickInt(3))
	}
	function predicate(around: Around, depth: number): ExpressionPredicate {
		const choice = pickInt(8)
		if (depth > 0 && choice < 4) {
			const { list, as, inner } = entered(around)
			return each(pick(['forall', 'exists']), list, as, predicate(inner, depth - 1))
		}
		if (depth > 0 && choice === 4)
			return { op: pick(['all', 'any']), args: [predicate(around, depth - 1), predicate(around, depth - 1)] }
		if (depth > 0 && choice === 5)
			return { op: 'not', args: [predicate(around, depth - 1)] }
		return compare(pick(['eq', 'neq', 'lt', 'gte']), number(around, depth), number(around, depth))
	}

	it.each([{}, { identity: true }, { optional: true }, { optional: true, identity: true }])('on random claims: %j', (kind) => {
		const every = everyInput(kind)
		const seen = { proved: 0, counterexample: 0, incomplete: 0 }
		for (let run = 0; run < 40; run++) {
			const root = each(pick(['forall', 'exists', 'forall']), 'orders', 'x0', each(pick(['forall', 'exists']), linesOf('x0'), 'x1', predicate({ orders: ['x0'], lines: ['x1'] }, 1)))
			const handle = defined({ nouns: ordersOf(kind), predicates: { p: { predicate: root } } })
			// 「求得出值時成立」和「求得出值」各問一次。
			const values = every.map(input => valueOf(handle, input, 'p'))
			for (const [claim, expected] of [['always', !values.includes(false)], ['defined', !values.includes(undefined)]] as const) {
				const result = proveExpression(handle, { kind: claim, predicate: 'p' } as ExpressionClaim)
				seen[result.status]++
				if (result.status === 'incomplete')
					continue
				expect([JSON.stringify(root), claim, result.status])
					.toEqual([JSON.stringify(root), claim, expected ? 'proved' : 'counterexample'])
				if (result.status === 'counterexample') {
					expect(valueOf(handle, result.inputs, 'p'), JSON.stringify([root, result.inputs]))
						.toBe(claim === 'always' ? false : undefined)
				}
			}
		}
		expect(Math.min(seen.proved, seen.counterexample), JSON.stringify(seen))
			.toBeGreaterThan(1)
		expect(seen.incomplete, JSON.stringify(seen))
			.toBeLessThan(4)
	})

	it('finds counterexamples by sampling and makes them smaller', () => {
		const nouns = ordersOf({ optional: true, identity: true, size: 3 })
		const handle = defined({ nouns, predicates: { p: { predicate: each('forall', 'orders', 'o', { op: 'any', args: [{ op: 'not', args: [{ op: 'isPresent', args: [field('lines', 'o')] }] }, compare('lt', { op: 'sum', list: linesOf('o'), as: 'l', of: field('n', 'l') }, int(3))] }) } } })
		const found = sampleExpression(handle, { kind: 'always', predicate: 'p' })
		expect(found)
			.toMatchObject({ status: 'counterexample', inputs: { orders: [{ limit: '0' }] } })
		const [{ lines }] = (found as unknown as { inputs: { orders: [{ lines: { n: string }[] }] } }).inputs.orders
		expect(lines.map(({ n }) => n)
			.sort())
			.toEqual(['1', '2'])
	})

	it('samples lists that belong to an item, within their own limits', () => {
		const handle = defined({ nouns: ordersOf({ optional: true, identity: true, size: 3 }), predicates: { p: { predicate: each('forall', 'orders', 'o', each('exists', linesOf('o'), 'l', compare('gt', field('n', 'l'), int(0)))) } } })
		const samples = sampleInputs(loweredHandle(getCompiled(handle)!.lowered!), { kind: 'always', predicate: 'p' }, { samples: 400 })
		const shapes = new Set<string>()
		for (const input of samples) {
			// 產生的輸入都合法。
			if (!evaluateExpression(loweredHandle(getCompiled(handle)!.lowered!), input).success)
				throw new Error(JSON.stringify(input))
			const pools = Object.entries(input)
				.find(([name]) => name === 'orders.lines')![1] as unknown as { '#owner': string }[]
			shapes.add((input.orders as unknown as unknown[]).map((_, index) => pools.filter(item => item['#owner'] === String(index)).length)
				.join(','))
		}
		// 每一筆各自取幾筆：三張訂單各 0 到 3 筆明細的組合大多取得到。
		expect(shapes.size)
			.toBeGreaterThan(40)
	})
})

describe('what is built on the proofs', () => {
	const nouns = ordersOf({ optional: true })
	const given = (of?: string): ExpressionPredicate => ({ op: 'isPresent', args: [field('lines', of)] })
	const total: ExpressionNode = { op: 'sum', list: 'orders', as: 'o', where: given('o'), of: { op: 'sum', list: linesOf('o'), as: 'l', of: field('n', 'l') } }

	it('asks each list for its own number of items when the size is limited', () => {
		const open = { orders: { type: { type: 'list', fields: { limit: integer, lines: { type: 'list', fields: { n: integer } } } } } } as Orders
		const claims = (holds: ExpressionPredicate) => checkExpression(defined({ nouns: open, predicates: { p: { predicate: holds } } }), { kind: 'always', predicate: 'p' })
		// 要一張訂單有 3 筆明細才看得到。
		expect(claims(each('forall', 'orders', 'o', compare('lt', { op: 'count', list: linesOf('o') }, int(3)))))
			.toMatchObject({ status: 'counterexample', inputs: { orders: [{ lines: [{}, {}, {}] }] } })
		expect(claims(each('forall', 'orders', 'o', each('forall', linesOf('o'), 'l', each('exists', linesOf('o'), 'm', compare('gte', field('n', 'm'), field('n', 'l')))))))
			.toMatchObject({ status: 'sampled', bounded: { size: expect.any(Number) } })
	}, 30_000)

	it('bounds the number of items by the limit of one list', () => {
		const handle = defined({ nouns: ordersOf(), predicates: { p: { predicate: each('forall', 'orders', 'o', compare('lte', { op: 'count', list: linesOf('o') }, int(2))) } }, formulas: { total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'orders', of: { op: 'count', list: { field: 'lines' } } } } } })
		expect(proveExpression(handle, { kind: 'always', predicate: 'p' }))
			.toMatchObject({ status: 'proved', method: 'interval' })
		expect(analyzeExpressionRanges(handle))
			.toMatchObject({ formulas: { total: { min: '0', max: '4' } } })
	})

	it('rewrites the second inputs of a property', () => {
		const handle = defined({
			nouns,
			formulas: { total: { type: { type: 'integer' }, expression: total } },
			properties: {
				// 把 limit 換成自己的明細數；明細照抄。
				copied: { followUp: { orders: { op: 'map', as: 'x', set: { limit: { op: 'min', args: [int(1), { op: 'if', condition: given('x'), then: { op: 'count', list: linesOf('x'), as: 'o', where: compare('gt', field('n', 'o'), field('limit', 'x')) }, else: int(0) }] } } } }, holds: compare('eq', { formula: 'total' }, { formula: 'total', run: 'followUp' }) },
				dropped: { followUp: { orders: { op: 'map', set: { lines: { op: 'if', condition: compare('eq', field('limit'), int(1)), then: field('lines'), else: { absent: true } } } } }, holds: compare('gte', { formula: 'total' }, { formula: 'total', run: 'followUp' }) },
				wrong: { followUp: { orders: { op: 'map', set: { lines: { op: 'if', condition: compare('eq', field('limit'), int(1)), then: field('lines'), else: { absent: true } } } } }, holds: compare('eq', { formula: 'total' }, { formula: 'total', run: 'followUp' }) },
			},
		})
		const outcome = (property: string) => new Set(everyInput({ optional: true })
			.map((input) => {
				const result = evaluateExpressionProperty(handle, property, input)
				return result.success ? result.outcome : 'error'
			}))
		expect(['copied', 'dropped', 'wrong'].map(property => [property, [...outcome(property)].sort(), checkExpression(handle, { kind: 'property', property }).status]))
			.toEqual([['copied', ['holds'], 'proved'], ['dropped', ['holds'], 'proved'], ['wrong', ['holds', 'violated'], 'counterexample']])
	})

	it('tells which branches and changes inside the list of an item matter', () => {
		const limited: ExpressionNode = { op: 'sum', list: 'orders', as: 'o', of: { op: 'sum', list: linesOf('o'), as: 'l', of: { op: 'if', condition: compare('gt', field('n', 'l'), field('limit', 'o')), then: { op: 'if', condition: compare('eq', field('n', 'l'), int(0)), then: int(5), else: int(1) }, else: int(0) } } }
		const handle = defined({ nouns: ordersOf(), formulas: { f: { type: { type: 'integer' }, expression: limited } } })
		const branches = analyzeExpressionBranches(handle, { samples: 0 })
		expect(branches.success && branches.branches.map(({ branch, status }) => `${branch} ${status}`))
			.toEqual(['then reached', 'else reached', 'then unreachable', 'else reached'])
		const assessed = assessExpressionMutants(handle, [])
		expect(assessed.success, JSON.stringify(assessed)
			.slice(0, 400))
			.toBe(true)
	})
})
