// 「第二組輸入合不合法」的主張（`fits`、`linked`，D519）：每一種不合法各一個，沒有反例時要證得出來，沒有輸入檢查得到時不能說證明了。
import type { ExpressionDefinition, ExpressionInputs, ExpressionListMap, ExpressionNode, ExpressionNoun, ExpressionPredicate, ExpressionProperty } from './types'
import { describe, expect, it } from 'vitest'
import { checkExpression, defineExpression, evaluateExpressionFollowUp, evaluateExpressionProperty, proveExpression, sampleExpression } from './index'

type Written = any
const integer = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const enumOf = (value: string): ExpressionNode => ({ literal: { type: 'enum', value } })
const HOLDS: ExpressionPredicate = { op: 'eq', args: [integer(1), integer(1)] }
const plus = (node: ExpressionNode, by = 1): ExpressionNode => ({ op: 'add', args: [node, integer(by)] })

/** 一份定義和它的性質 `p`；`holds` 不影響這兩種主張。 */
function handleOf(nouns: Record<string, ExpressionNoun['type']>, property: Omit<ExpressionProperty, 'holds'>, more: Partial<ExpressionDefinition> = {}): Written {
	const result = defineExpression({ nouns: Object.fromEntries(Object.entries(nouns)
		.map(([name, type]) => [name, { type }])), ...more, properties: { p: { ...property, holds: HOLDS } } }) as Written
	expect(result.diagnostics)
		.toEqual([])
	return result.data
}
const fits = { kind: 'fits', property: 'p' } as const
const linked = (noun: string) => ({ kind: 'linked', property: 'p', noun }) as const

/** 找得到反例，而且指到這個地方；反例重放得出來。 */
function refuted(handle: Written, claim: Written, path: readonly (string | number)[], code = 'INPUT_OUT_OF_RANGE'): Written {
	const result = checkExpression(handle, claim) as Written
	expect(result)
		.toMatchObject({ status: 'counterexample', diagnostic: { code, path: ['properties', 'p', 'followUp', ...path] } })
	expect(evaluateExpressionFollowUp(handle, claim, result.inputs))
		.toMatchObject({ outcome: 'violated', diagnostic: result.diagnostic })
	// 求性質時這組輸入不算數。
	expect(evaluateExpressionProperty(handle, 'p', result.inputs))
		.toMatchObject({ outcome: 'discarded' })
	return result
}
function proved(handle: Written, claim: Written): void {
	expect(checkExpression(handle, claim))
		.toMatchObject({ status: 'proved' })
}

const count: ExpressionNoun['type'] = { type: 'integer', min: '0', max: '10' }
const items: Written = { type: 'list', maxItems: 3, identity: 'id', fields: { id: { type: 'text', maxLength: 5 }, amount: count } }
const under = (name: string, value: number): ExpressionPredicate => ({ op: 'lt', args: [{ noun: name }, integer(value)] })

describe('fits: the values that the followUp gives fit the types of their nouns', () => {
	it('finds a number outside its range, and proves it when the premise rules it out', () => {
		expect(refuted(handleOf({ count }, { followUp: { count: plus({ noun: 'count' }) } }), fits, ['count']).inputs)
			.toEqual({ count: '10' })
		proved(handleOf({ count }, { assume: under('count', 10), followUp: { count: plus({ noun: 'count' }) } }), fits)
	})

	it('finds text that is too long or does not match its pattern', () => {
		const code: ExpressionNoun['type'] = { type: 'text', maxLength: 3 }
		refuted(handleOf({ code, other: { type: 'text', maxLength: 4 } }, { followUp: { code: { noun: 'other' } } }), fits, ['code'])
		refuted(handleOf({ code: { type: 'text', pattern: '[0-9]{2}' }, other: { type: 'text', maxLength: 3 } }, { followUp: { code: { noun: 'other' } } }), fits, ['code'])
		proved(handleOf({ code, other: { type: 'text', maxLength: 3 } }, { followUp: { code: { noun: 'other' } } }), fits)
	})

	it('finds a field of map, of a change and of an added item outside its range', () => {
		const amount = plus({ field: 'amount' })
		refuted(handleOf({ items }, { followUp: { items: { op: 'map', set: { amount } } } }), fits, ['items', 0, 'amount'])
		refuted(handleOf({ items }, { followUp: { items: { edit: { change: { where: { op: 'gt', args: [{ field: 'amount' }, integer(5)] }, set: { amount } } } } } }), fits, ['items', 0, 'amount'])
		refuted(handleOf({ items, count }, { followUp: { items: { edit: { remove: { where: HOLDS }, add: [{ record: { id: { literal: { type: 'text', value: 'a' } }, amount: plus({ noun: 'count' }) } }] } } } }), fits, ['items'])
		proved(handleOf({ items }, { followUp: { items: { edit: { change: { where: { op: 'lt', args: [{ field: 'amount' }, integer(5)] }, set: { amount } } } } } }), fits)
	})

	it('finds an identity that repeats and a list that gets longer than maxItems', () => {
		const add = [{ record: { id: { noun: 'key' }, amount: integer(0) } }]
		const key: ExpressionNoun['type'] = { type: 'text', maxLength: 5 }
		const missing: ExpressionPredicate = { op: 'forall', list: 'items', holds: { op: 'neq', args: [{ field: 'id' }, { noun: 'key' }] } }
		const short: ExpressionPredicate = { op: 'lt', args: [{ op: 'count', list: 'items' }, integer(3)] }
		refuted(handleOf({ items, key }, { assume: short, followUp: { items: { edit: { add } } } }), fits, ['items'])
		expect(refuted(handleOf({ items, key }, { assume: missing, followUp: { items: { edit: { add } } } }), fits, ['items']).inputs.items)
			.toHaveLength(3)
		proved(handleOf({ items, key }, { assume: { op: 'all', args: [short, missing] }, followUp: { items: { edit: { add } } } }), fits)
		refuted(handleOf({ items, key }, { followUp: { items: { op: 'map', set: { id: { noun: 'key' } } } } }), fits, ['items', 1, 'id'], 'INPUT_INVALID')
	})

	it('finds a value that is left where its onlyIf does not hold, for a noun, a record and an item', () => {
		const fields: Written = { kind: { type: 'enum', values: ['a', 'b'] }, level: { ...count, onlyIf: { kind: ['a'] } } }
		const list: Written = { type: 'list', maxItems: 2, fields }
		refuted(handleOf({ list }, { followUp: { list: { op: 'map', set: { kind: enumOf('b') } } } }), fits, ['list', 0, 'level'])
		refuted(handleOf({ list }, { followUp: { list: { edit: { remove: { where: { op: 'eq', args: [{ field: 'kind' }, enumOf('b')] } }, change: { set: { kind: enumOf('b') } } } } } }), fits, ['list'])
		proved(handleOf({ list }, { followUp: { list: { op: 'map', set: { kind: enumOf('b'), level: { absent: true } } } } }), fits)
		const record: Written = { type: 'record', fields }
		refuted(handleOf({ record, count }, { followUp: { record: { record: { kind: enumOf('b'), level: { noun: 'record', follow: ['level'] } } } }, assume: { op: 'eq', args: [{ noun: 'record', follow: ['kind'] }, enumOf('a')] } }), fits, ['record', 'record', 'level'])
	})

	it('does not take an input whose followUp cannot be computed as a counterexample', () => {
		const optional: Written = { ...count, optional: true }
		// `more` 沒有值時求不出 `other`；這時 `count` 超出範圍也不算。
		const followUp = { count: plus({ noun: 'count' }), other: { noun: 'more' } } satisfies ExpressionProperty['followUp']
		const handle = handleOf({ count, other: count, more: optional }, { followUp })
		expect(evaluateExpressionFollowUp(handle, fits, { count: '10', other: '0', more: null }))
			.toMatchObject({ outcome: 'failed', diagnostic: { code: 'VALUE_ABSENT' } })
		refuted(handle, fits, ['count'])
		const absent: ExpressionPredicate = { op: 'not', args: [{ op: 'isPresent', args: [{ noun: 'more' }] }] }
		expect(checkExpression(handleOf({ count, other: count, more: optional }, { assume: absent, followUp }), fits))
			.toMatchObject({ status: 'incomplete', reason: 'vacuous' })
	})

	it('computes every field of an item first, so the order of the fields does not matter', () => {
		const list: Written = { type: 'list', maxItems: 2, fields: { a: count, b: count, c: { ...count, optional: true } } }
		const [misfit, absent] = [{ a: plus({ field: 'a' }) }, { b: { field: 'c' } as ExpressionNode }]
		for (const set of [{ ...misfit, ...absent }, { ...absent, ...misfit }]) {
			for (const entry of [{ op: 'map', set }, { edit: { change: { set } } }] as Written[]) {
				const handle = handleOf({ list }, { followUp: { list: entry } })
				expect(evaluateExpressionFollowUp(handle, fits, { list: [{ a: '10', b: '0' }] }))
					.toMatchObject({ outcome: 'failed', diagnostic: { code: 'VALUE_ABSENT' } })
				expect(evaluateExpressionFollowUp(handle, fits, { list: [{ a: '10', b: '0', c: '1' }] }))
					.toMatchObject({ outcome: 'violated', diagnostic: { path: ['properties', 'p', 'followUp', 'list', 0, 'a'] } })
				refuted(handle, fits, ['list', 0, 'a'])
			}
		}
	})

	it('proves a followUp that only copies a set', () => {
		const tags: Written = { type: 'set', of: { type: 'text' } }
		for (const nouns of [{ tags }, { tags, more: { type: 'set', of: { type: 'integer' }, maxItems: 2 } }] as Record<string, ExpressionNoun['type']>[]) {
			const followUp = Object.fromEntries(Object.keys(nouns)
				.map(noun => [noun, { noun }]))
			proved(handleOf(nouns, { followUp }), fits)
			expect(proveExpression(handleOf(nouns, { followUp }), fits))
				.toMatchObject({ status: 'proved' })
			expect(checkExpression(handleOf({ ...nouns, count }, { assume: { op: 'all', args: [under('count', 5), { op: 'gt', args: [{ noun: 'count' }, integer(5)] }] }, followUp }), fits))
				.toMatchObject({ status: 'incomplete', reason: 'vacuous' })
		}
	})

	it('asks again for inputs where every value of the followUp can be computed', () => {
		const handle = handleOf({ count, other: count, more: { ...count, optional: true } as Written }, {
			// 前提讀到 `more`，所以找到的輸入會寫出它有沒有值；沒有值時 `other` 求不出來，那一組不算。
			assume: { op: 'any', args: [{ op: 'not', args: [{ op: 'isPresent', args: [{ noun: 'more' }] }] }, { op: 'gte', args: [{ noun: 'other' }, integer(3)] }] },
			followUp: { count: plus({ noun: 'count' }), other: { noun: 'more' } },
		})
		expect(proveExpression(handle, fits))
			.toMatchObject({ status: 'counterexample', inputs: { count: '10' } })
	})

	it('is not proved when no input reaches it, even when that cannot be proved', () => {
		const by: ExpressionNode = { op: 'div', args: [{ noun: 'count' }, { noun: 'zero' }], scale: 0, rounding: 'down' }
		const handle = handleOf({ count, zero: { type: 'integer', min: '0', max: '0' }, flag: { type: 'boolean' } }, { assume: { op: 'eq', args: [by, by] }, followUp: { flag: { literal: { type: 'boolean', value: true } } } })
		expect(['vacuous', 'no-samples'])
			.toContain((checkExpression(handle, fits) as Written).reason)
	})
})

describe('linked: the refs of a noun still point to an item after the followUp', () => {
	const links: Written = { type: 'list', maxItems: 3, fields: { item: { type: 'ref', list: 'items' }, open: { type: 'boolean' } } }
	const key: ExpressionNoun['type'] = { type: 'text', maxLength: 5 }
	const remove = { where: { op: 'eq', args: [{ field: 'id' }, { noun: 'key' }] } } satisfies { where: ExpressionPredicate }
	const unused: ExpressionPredicate = { op: 'forall', list: 'links', holds: { op: 'neq', args: [{ field: 'item' }, { noun: 'key' }] } }

	it('finds a ref to an item that was removed, and proves it when nothing points to it', () => {
		const result = refuted(handleOf({ items, links, key }, { followUp: { items: { edit: { remove } } } }), linked('links'), ['links', 0, 'item'], 'INPUT_INVALID')
		expect(result.followUp.items)
			.toEqual([])
		proved(handleOf({ items, links, key }, { assume: unused, followUp: { items: { edit: { remove } } } }), linked('links'))
	})

	it('looks at both lists when both change', () => {
		const detach = { where: { op: 'eq', args: [{ field: 'item' }, { noun: 'key' }] } } satisfies { where: ExpressionPredicate }
		proved(handleOf({ items, links, key }, { followUp: { items: { edit: { remove } }, links: { edit: { remove: detach } } } }), linked('links'))
		const add = [{ record: { item: { noun: 'key' }, open: { literal: { type: 'boolean', value: true } } } }] as Written
		const added = handleOf({ items, links, key }, { followUp: { items: { edit: { remove } }, links: { edit: { add } } } })
		refuted(added, linked('links'), ['links', 0, 'item'], 'INPUT_INVALID')
	})

	it('finds a ref that map or a changed identity breaks', () => {
		refuted(handleOf({ items, links, key }, { followUp: { links: { op: 'map', set: { item: { noun: 'key' } } } as ExpressionListMap } }), linked('links'), ['links', 0, 'item'], 'INPUT_INVALID')
		refuted(handleOf({ items, links, key }, { assume: { op: 'lte', args: [{ op: 'count', list: 'items' }, integer(1)] }, followUp: { items: { op: 'map', set: { id: { noun: 'key' } } } } }), linked('links'), ['links', 0, 'item'], 'INPUT_INVALID')
		proved(handleOf({ items, links }, { followUp: { links: { op: 'map', set: { open: { literal: { type: 'boolean', value: true } } } }, items: { op: 'map', set: { amount: integer(1) } } } }), linked('links'))
	})

	it('does not check a ref that has no value', () => {
		const optional: Written = { ...links, fields: { item: { type: 'ref', list: 'items', optional: true } } }
		proved(handleOf({ items, links: optional }, { followUp: { items: { edit: { remove: { where: HOLDS } } }, links: { op: 'map', set: { item: { absent: true } } } } }), linked('links'))
		refuted(handleOf({ items, links: optional }, { followUp: { items: { edit: { remove: { where: HOLDS } } } } }), linked('links'), ['links', 0, 'item'], 'INPUT_INVALID')
	})

	it('reads refs in records, in sets and in lists inside an item, and says where they are', () => {
		const groups: Written = { type: 'list', maxItems: 2, identity: 'name', fields: { name: key, parts: { type: 'list', maxItems: 2, fields: { of: { type: 'record', fields: { item: { type: 'ref', list: 'items' } } } } } } }
		const result = refuted(handleOf({ items, groups, key }, { followUp: { items: { edit: { remove } } } }), linked('groups'), ['groups', 0, 'parts', 0, 'of', 'item'], 'INPUT_INVALID')
		expect(result.inputs.groups)
			.toHaveLength(1)
		const chosen: Written = { type: 'set', of: { type: 'ref', list: 'items' }, maxItems: 2 }
		expect(checkExpression(handleOf({ items, chosen, key }, { followUp: { items: { edit: { remove } } } }), linked('chosen')))
			.toMatchObject({ status: 'counterexample', diagnostic: { code: 'INPUT_INVALID' } })
	})

	it('does not count refs in a list inside an item or a record that the followUp takes away', () => {
		const uses: Written = { type: 'list', maxItems: 2, optional: true, fields: { of: { type: 'ref', list: 'items' } } }
		const bags: Written = { type: 'list', maxItems: 2, fields: { n: count, uses } }
		const deep: Written = { type: 'list', maxItems: 2, fields: { n: count, inner: { type: 'list', maxItems: 2, optional: true, fields: { n: count, uses } } } }
		const bill: Written = { type: 'record', fields: { n: count, uses } }
		const gone = { items: { edit: { remove: { where: HOLDS } } } } satisfies ExpressionProperty['followUp']
		const off: ExpressionNode = { absent: true }
		for (const [noun, type, entry] of [
			['bags', bags, { op: 'map', set: { uses: off } }],
			['deep', deep, { op: 'map', set: { inner: off } }],
			['bill', bill, { record: { n: { noun: 'bill', follow: ['n'] }, uses: off } }],
		] as const) {
			const handle = handleOf({ items, [noun]: type }, { followUp: { ...gone, [noun]: entry as Written } })
			expect((checkExpression(handle, linked(noun)) as Written).status, noun)
				.toBe('proved')
			refuted(handleOf({ items, [noun]: type }, { followUp: gone }), linked(noun), noun === 'bags' ? ['bags', 0, 'uses', 0, 'of'] : noun === 'bill' ? ['bill', 'uses', 0, 'of'] : ['deep', 0, 'inner', 0, 'uses', 0, 'of'], 'INPUT_INVALID')
			const kept = handleOf({ items, count, [noun]: type }, { followUp: { ...gone, [noun]: noun === 'bill'
				? { op: 'if', condition: under('count', 5), then: (entry as Written), else: { noun: 'bill' } }
				: { op: 'map', set: Object.fromEntries(Object.keys((entry as Written).set)
						.map(key => [key, { op: 'if', condition: under('count', 5), then: off, else: { field: key } }])) } as Written } })
			expect((checkExpression(kept, linked(noun)) as Written).inputs.count, noun)
				.toBe('5')
		}
	})

	it('needs no search when every ref is copied from a ref to a list that does not change', () => {
		const free = { type: 'list', identity: 'id', fields: { id: key, code: key } } as Written
		const some: Written = { type: 'set', of: { type: 'ref', list: 'free' } }
		const nouns: Written = { free, more: free, key, held: some, other: some, jobs: { type: 'list', fields: { needs: some } }, pairs: { type: 'list', fields: { a: { type: 'ref', list: 'free' }, b: { type: 'ref', list: 'more' }, c: { type: 'ref', list: 'free', optional: true } } } }
		const needed: Written = { formulas: { needed: { type: some, expression: { op: 'unionOver', list: 'jobs', of: { field: 'needs' } } } } }
		const [held, other, formula] = [{ noun: 'held' }, { noun: 'other' }, { formula: 'needed' }] as Written[]
		const chosen = { op: 'eq', args: [{ noun: 'key' }, { literal: { type: 'text', value: 'a' } }] } as ExpressionPredicate
		const remove = { where: { op: 'eq', args: [{ field: 'id' }, { noun: 'key' }] } } satisfies { where: ExpressionPredicate }
		for (const value of [
			{ op: 'union', args: [held, other] },
			{ op: 'union', args: [held, formula] },
			{ op: 'intersect', args: [formula, held] },
			{ op: 'difference', args: [formula, held] },
			{ op: 'unionOver', list: 'jobs', of: { field: 'needs' } },
			{ op: 'if', condition: chosen, then: formula, else: other },
		] as Written[]) {
			// 清單沒有上限，搜尋證不出來。
			expect(proveExpression(handleOf(nouns, { followUp: { held: value } }, needed), linked('held')), JSON.stringify(value))
				.toMatchObject({ status: 'proved' })
			proved(handleOf(nouns, { followUp: { held: value } }, needed), linked('held'))
			// 指到的清單有一筆不見時，照樣找得到反例。
			expect((checkExpression(handleOf(nouns, { followUp: { held: value, free: { edit: { remove } } } }, needed), linked('held')) as Written).status, JSON.stringify(value))
				.toBe('counterexample')
		}
		// 一百萬組輸入只有一組成立的前提：看錯時不會被核對證明的那幾組輸入擋下來。
		const rare = { op: 'eq', args: [{ op: 'mul', args: [{ noun: 'rare' }, integer(2)] }, integer(246_914)] } as ExpressionPredicate
		const pair = (set: Written, assume = {}): Written => handleOf({ ...nouns, rare: { type: 'integer', min: '0', max: '1000000' } }, { ...assume, followUp: { pairs: { op: 'map', as: 'x', set } as ExpressionListMap } })
		const at = (field: string): Written => ({ field, of: 'x' })
		proved(pair({ a: { op: 'coalesce', args: [{ op: 'if', condition: chosen, then: { absent: true }, else: at('c') }, at('a')] }, c: { op: 'if', condition: chosen, then: at('a'), else: { absent: true } } }), linked('pairs'))
		// 指到別的清單的 ref、對方的別的欄位、可能指不到的文字，都要照樣證。
		for (const value of [at('b'), { field: 'a', of: 'x', follow: ['code'] }, { op: 'coalesce', args: [at('c'), { noun: 'key' }] }, { op: 'if', condition: chosen, then: at('a'), else: at('b') }] as Written[]) {
			refuted(pair({ a: value }), linked('pairs'), ['pairs', 0, 'a'], 'INPUT_INVALID')
			expect(proveExpression(pair({ a: value }, { assume: rare }), linked('pairs')).status, JSON.stringify(value))
				.not.toBe('proved')
		}
		// 同一個公式的兩個欄位，一個照抄 ref，一個可能指不到。
		const plain = { type: 'list', fields: { a: key, b: key } }
		const twice = (other: Written): Written => ({
			first: { type: plain, expression: { op: 'collect', list: 'pairs', as: 'x', of: { record: { a: at('a'), b: other } } } },
			second: { type: plain, expression: { op: 'collect', list: { formula: 'first' }, as: 'x', of: { record: { a: { op: 'if', condition: chosen, then: at('a'), else: at('b') }, b: at('a') } } } },
		})
		const own = { ...nouns, pairs: { type: 'list', fields: { a: { type: 'ref', list: 'free' }, b: key } }, rare: { type: 'integer', min: '0', max: '1000000' } } as Written
		expect(proveExpression(handleOf(own, { followUp: { pairs: { formula: 'second' } } }, { formulas: twice(at('a')) }), linked('pairs')).status)
			.toBe('proved')
		expect(proveExpression(handleOf(own, { assume: rare, followUp: { pairs: { formula: 'second' } } }, { formulas: twice({ noun: 'key' }) }), linked('pairs')).status)
			.not.toBe('proved')
	})

	it('does not look at the refs of other nouns', () => {
		const handle = handleOf({ items, links, others: links, key }, { assume: { op: 'gte', args: [{ op: 'count', list: 'others' }, integer(0)] }, followUp: { items: { edit: { remove } } } })
		const inputs = { items: [{ id: 'a', amount: '1' }], links: [], others: [{ item: 'a', open: true }], key: 'a' }
		expect(evaluateExpressionFollowUp(handle, linked('links'), inputs))
			.toMatchObject({ outcome: 'holds' })
		expect(evaluateExpressionFollowUp(handle, linked('others'), inputs))
			.toMatchObject({ outcome: 'violated' })
	})

	it('leaves values outside their types to fits, and is not proved when every value is', () => {
		const add = [{ record: { id: { noun: 'key' }, amount: integer(11) } }]
		const handle = handleOf({ items, links, key }, { followUp: { items: { edit: { add } } } })
		expect(evaluateExpressionFollowUp(handle, linked('links'), { items: [], links: [], key: 'a' }))
			.toMatchObject({ outcome: 'discarded', diagnostic: { code: 'INPUT_OUT_OF_RANGE' } })
		expect(checkExpression(handle, linked('links')))
			.toMatchObject({ status: 'incomplete', reason: 'vacuous' })
		refuted(handle, fits, ['items'])
	})
})

describe('what a premise says about one item', () => {
	// 只有一個 `rare` 的值讓前提成立：核對證明的幾組輸入碰不到，前提讀錯時會直接變成證明。
	const LAST = 1_000_000
	const wide: ExpressionNoun['type'] = { type: 'integer', min: '0', max: String(LAST) }
	const rows: Written = { type: 'list', maxItems: 3, identity: 'id', fields: { id: { type: 'text', maxLength: 5 }, amount: wide } }
	const rare: ExpressionPredicate = { op: 'eq', args: [{ op: 'mul', args: [{ noun: 'rare' }, integer(2)] }, integer(246_914)] }
	const below = (node: ExpressionNode): ExpressionPredicate => ({ op: 'lt', args: [node, integer(LAST)] })
	const full: ExpressionPredicate = { op: 'gte', args: [{ field: 'amount' }, integer(LAST)] }
	const none: ExpressionPredicate = { op: 'eq', args: [{ op: 'count', list: 'rows', where: full }, integer(0)] }
	const key: ExpressionNoun['type'] = { type: 'text', maxLength: 5 }
	const refutes = (assume: ExpressionPredicate, followUp: ExpressionProperty['followUp'], claim: Written = fits, nouns: Record<string, ExpressionNoun['type']> = {}, more: Partial<ExpressionDefinition> = {}): void => {
		const handle = handleOf({ rows, wide, key, rare: wide, ...nouns }, { assume, followUp }, more)
		const result = checkExpression(handle, claim) as Written
		expect(result)
			.toMatchObject({ status: 'counterexample', inputs: { rare: '123457' } })
	}

	it('one of several conditions is not all of them', () => {
		refutes({ op: 'any', args: [below({ noun: 'wide' }), rare] }, { rows: { op: 'map', set: { amount: plus({ noun: 'wide' }) } } })
	})

	it('a condition that does not hold is not one that does', () => {
		refutes({ op: 'all', args: [{ op: 'not', args: [below({ noun: 'wide' })] }, rare] }, { rows: { op: 'map', set: { amount: plus({ noun: 'wide' }) } } })
	})

	it('some item is not every item, also when the items are counted', () => {
		const next = { rows: { op: 'map', set: { amount: plus({ field: 'amount' }) } } } satisfies ExpressionProperty['followUp']
		refutes({ op: 'all', args: [{ op: 'exists', list: 'rows', holds: below({ field: 'amount' }) }, rare] }, next)
		refutes({ op: 'all', args: [{ op: 'not', args: [none] }, rare] }, next)
		proved(handleOf({ rows, rare: wide }, { assume: none, followUp: next }), fits)
	})

	it('one item with some value is not no item, and at least one item is not every item', () => {
		const next = { rows: { op: 'map', set: { amount: plus({ field: 'amount' }) } } } satisfies ExpressionProperty['followUp']
		const counted = (op: 'eq' | 'gt' | 'gte', where: ExpressionPredicate, value: number): ExpressionPredicate => ({ op: 'all', args: [{ op, args: [{ op: 'count', list: 'rows', where }, integer(value)] }, rare] })
		refutes(counted('eq', full, 1), next)
		refutes(counted('gt', below({ field: 'amount' }), 0), next)
		refutes(counted('gte', below({ field: 'amount' }), 1), next)
	})

	it('a value that is left where its onlyIf does not hold does not fit, whichever part of the followUp writes it', () => {
		const kinds: Written = { type: 'list', maxItems: 3, identity: 'id', fields: { id: { type: 'text', maxLength: 5 }, kind: { type: 'enum', values: ['PERCENT', 'NONE'] }, percent: { ...count, onlyIf: { kind: ['PERCENT'] } } } }
		const set = { percent: integer(10) }
		const where: ExpressionPredicate = { op: 'eq', args: [{ field: 'kind' }, enumOf('PERCENT')] }
		const edits = (change: Written): Written => ({ kinds: { edit: { remove: { where: { op: 'eq', args: [{ field: 'id' }, { noun: 'key' }] } }, change } } })
		refutes(rare, edits({ set }), fits, { kinds })
		// 條件（`kind`）沒有改，也要看。
		refutes(rare, { kinds: { op: 'map', set } }, fits, { kinds })
		// 前提不是只有一組輸入成立時也一樣。
		const chain: ExpressionPredicate = { op: 'all', args: [{ op: 'lt', args: [{ noun: 'a' }, { noun: 'b' }] }, { op: 'lt', args: [{ noun: 'b' }, { noun: 'c' }] }] }
		const nouns = { kinds, key, a: wide, b: wide, c: wide }
		refuted(handleOf(nouns, { assume: chain, followUp: edits({ set }) }), fits, ['kinds'])
		proved(handleOf(nouns, { assume: chain, followUp: edits({ where, set }) }), fits)
		const record: Written = { type: 'record', fields: { kind: kinds.fields.kind, percent: kinds.fields.percent } }
		refutes(rare, { record: { record: { kind: { noun: 'record', follow: ['kind'] }, percent: integer(10) } } }, fits, { record })
	})

	it('a field that cannot be asked item by item leaves the others as they are, wherever it is declared', () => {
		// `zz` 沿 ref 讀，不能一筆一筆問；它宣告在 `level` 後面、決定 `level` 的 `kind` 又沒有改。
		const amount: Written = { type: 'integer', min: '0', max: '9' }
		const prices: Written = { type: 'list', maxItems: 3, identity: 'id', fields: { id: amount, amount } }
		const level = (min: number, orElse: ExpressionNode): ExpressionNode => ({ op: 'if', condition: { op: 'eq', args: [{ field: 'kind' }, enumOf('x')] }, then: integer(min), else: orElse }) as ExpressionNode
		const fields = { price: { type: 'ref', list: 'prices' }, kind: { type: 'enum', values: ['x', 'y'] }, level: { ...amount, onlyIf: { kind: ['x'] } } }
		for (const declared of [{ ...fields, zz: amount }, { zz: amount, ...fields }]) {
			const lines: Written = { type: 'list', maxItems: 3, fields: declared }
			const handle = (value: ExpressionNode) => handleOf({ prices, lines }, { followUp: { lines: { op: 'map', set: { level: value, zz: { field: 'price', follow: ['amount'] } } } } })
			proved(handle(level(1, { absent: true } as Written)), fits)
			refuted(handle(level(1, integer(1))), fits, ['lines', 0, 'level'])
		}
	})

	it('a whole new list can repeat an identity when the formula that gives it has none', () => {
		const same: Written = { type: { type: 'list', fields: rows.fields }, expression: { op: 'collect', list: 'rows', of: { record: { id: { noun: 'key' }, amount: { field: 'amount' } } } } }
		refutes(rare, { rows: { formula: 'same' } }, fits, {}, { formulas: { same } })
	})

	it('an added item can repeat the identity of one that stays', () => {
		const short: ExpressionPredicate = { op: 'lt', args: [{ op: 'count', list: 'rows' }, integer(3)] }
		refutes({ op: 'all', args: [short, rare] }, { rows: { edit: { add: [{ record: { id: { noun: 'key' }, amount: integer(0) } }] } } })
	})

	it('a list that keeps only its first items can lose the item of a ref', () => {
		const first: Written = { type: rows, expression: { op: 'collect', list: 'rows', orderBy: [{ by: { field: 'amount' } }, { by: { field: 'id' } }], limit: integer(1) } }
		refutes(rare, { rows: { formula: 'first' } }, linked('links'), { links: { type: 'list', maxItems: 2, fields: { item: { type: 'ref', list: 'rows' } } } }, { formulas: { first } })
	})
})

describe('what these claims accept', () => {
	const links: Written = { type: 'list', maxItems: 3, fields: { item: { type: 'ref', list: 'items' } } }
	it('rejects a property without a followUp, and a noun without refs or of the source inputs only', () => {
		const plain = handleOf({ count }, { assume: under('count', 5) })
		const source = handleOf({ items, links }, { followUp: { items: { edit: { remove: { where: HOLDS } } } }, sourceOnly: ['links'] })
		for (const [handle, claim] of [[plain, fits], [source, linked('links')], [source, linked('items')], [source, linked('nothing')], [source, { ...fits, property: 'q' }]] as const) {
			for (const ask of [checkExpression, proveExpression, sampleExpression]) {
				expect(ask(handle, claim))
					.toMatchObject({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'QUERY_INVALID' }] })
			}
			expect(evaluateExpressionFollowUp(handle, claim, {}))
				.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID' }] })
		}
		expect(evaluateExpressionFollowUp(source, { kind: 'vacuous', property: 'p' } as Written, {}))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID' }] })
	})

	it('needs the noun and the lists it points to, and says when the premise does not hold', () => {
		const inputs: ExpressionInputs = { items: [], count: '5' }
		const handle = handleOf({ items, links, count }, { assume: under('count', 5), followUp: { items: { edit: { remove: { where: HOLDS } } } } })
		expect(evaluateExpressionFollowUp(handle, linked('links'), inputs))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INPUT_MISSING', path: ['links'] }] })
		expect(evaluateExpressionFollowUp(handle, fits, inputs))
			.toEqual({ success: true, outcome: 'unmet' })
	})
})
