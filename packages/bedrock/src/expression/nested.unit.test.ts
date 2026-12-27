// 逐筆的運算取代號、放在另一個裡面（補格式組 2a）：求值讀對哪一筆，證明、性質和 mutant 的結論和逐一求值相同。
import type { ExpressionDefinition, ExpressionInputs, ExpressionNode, ExpressionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { proveWithinSize } from './bounded-proof'
import { defineExpression } from './definition'
import { evaluateExpressionProperty } from './evaluation'
import { analyzeExpressionBranches, assessExpressionMutants, checkExpression, checkExpressionShape, evaluateExpression, proveExpression } from './index'
import { analyzeExpressionMonotonicity } from './monotonicity'

const field = (name: string, of?: string): ExpressionNode => ({ field: name, ...(of === undefined ? {} : { of }) })
const eq = (a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op: 'eq', args: [a, b] })
const all = (...args: ExpressionPredicate[]): ExpressionPredicate => ({ op: 'all', args })
const not = (arg: ExpressionPredicate): ExpressionPredicate => ({ op: 'not', args: [arg] })
const each = (op: 'forall' | 'exists', list: string, as: string, holds: ExpressionPredicate): ExpressionPredicate => ({ op, list, as, holds })
const int = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })

function defined(definition: ExpressionDefinition) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
function shape(value: unknown, kind: 'expression' | 'predicate'): string[] {
	return checkExpressionShape(value, kind).diagnostics
		.map(({ code, path }) => `${code} ${path.join('/')}`)
}

const text = { type: 'text' } as const
/** 協作 59：每個有 code owner 的改到的檔案，都要有任一位 owner 核准。 */
const owned: ExpressionPredicate = each('exists', 'owners', 'o', eq(field('path', 'o'), field('path', 'file')))
const approvedBy = (extra: ExpressionPredicate[]): ExpressionPredicate => each('exists', 'owners', 'o', all(...extra, each('exists', 'approvals', 'a', eq(field('person', 'a'), field('person', 'o')))))
const review: ExpressionDefinition = {
	nouns: {
		files: { type: { type: 'list', maxItems: 2, fields: { path: text } } },
		owners: { type: { type: 'list', maxItems: 2, fields: { path: text, person: text } } },
		approvals: { type: { type: 'list', maxItems: 2, fields: { person: text } } },
	},
	predicates: {
		approved: { predicate: each('forall', 'files', 'file', { op: 'any', args: [not(owned), approvedBy([eq(field('path', 'o'), field('path', 'file'))])] }) },
		// 寫錯：只要有任何一位 code owner 核准。
		anyone: { predicate: each('forall', 'files', 'file', { op: 'any', args: [not(owned), approvedBy([])] }) },
	},
}

describe('the format', () => {
	it('names the items, and asks which one is read when there is more than one', () => {
		expect(shape(review.predicates!.approved!.predicate, 'predicate'))
			.toEqual([])
		// 只有一筆時可以不寫；取了代號也一樣。
		expect(shape({ op: 'sum', list: 'l', as: 'x', of: field('n') }, 'expression'))
			.toEqual([])
		expect(shape({ op: 'sum', list: 'l', as: 'x', of: field('n', 'y') }, 'expression'))
			.toEqual(['UNKNOWN_ITEM of/of'])
		expect(shape({ op: 'sum', list: 'l', of: field('n', 'x') }, 'expression'))
			.toEqual(['UNKNOWN_ITEM of/of'])
		expect(shape(each('forall', 'l', 'x', each('exists', 'm', 'y', eq(field('n'), field('n', 'y')))), 'predicate'))
			.toEqual(['UNKNOWN_ITEM holds/holds/args/0'])
		expect(shape(each('forall', 'l', 'x', each('exists', 'm', 'x', eq(field('n', 'x'), int(1)))), 'predicate'))
			.toEqual(['NAME_INVALID holds/as'])
		// 只差大小寫也算同一個代號，和欄位的 key 相同（D551 (14)）；讀的時候要照寫的那個。
		expect(shape(each('forall', 'l', 'item', each('exists', 'm', 'iTem', eq(field('n', 'iTem'), int(1)))), 'predicate'))
			.toEqual(['NAME_INVALID holds/as'])
		expect(shape(each('forall', 'l', 'x', each('exists', 'm', 'item', each('exists', 'k', 'iTem', eq(field('n', 'x'), int(1))))), 'predicate'))
			.toEqual(['NAME_INVALID holds/holds/as'])
		// 隔了一層也比。
		expect(shape(each('forall', 'l', 'item', each('exists', 'm', 'x', each('exists', 'k', 'iTem', eq(field('n', 'x'), int(1))))), 'predicate'))
			.toEqual(['NAME_INVALID holds/holds/as'])
		expect(shape(each('forall', 'l', 'item', eq(field('n', 'iTem'), int(1))), 'predicate'))
			.toEqual(['UNKNOWN_ITEM holds/args/0/of'])
		expect(shape(all(each('exists', 'l', 'item', eq(field('n', 'item'), int(1))), each('exists', 'm', 'iTem', eq(field('n', 'iTem'), int(1)))), 'predicate'))
			.toEqual([])
		expect(shape({ op: 'count', list: 'l', as: 'Bad-name' }, 'expression'))
			.toEqual(['NAME_INVALID as'])
		// 並排的兩個可以用同一個代號。
		expect(shape(all(each('exists', 'l', 'x', eq(field('n', 'x'), int(1))), each('exists', 'm', 'x', eq(field('n', 'x'), int(1)))), 'predicate'))
			.toEqual([])
	})

	it('checks each field against the list its item comes from', () => {
		const result = defineExpression({ ...review, predicates: { p: { predicate: each('forall', 'files', 'file', each('exists', 'approvals', 'a', eq(field('path', 'a'), field('path', 'file')))) } } })
		expect(result.diagnostics.map(({ code, path }) => [code, path.join('/')]))
			.toEqual([['UNKNOWN_FIELD', 'predicates/p/predicate/holds/holds/args/0']])
	})
})

describe('evaluation', () => {
	const ask = (inputs: ExpressionInputs) => {
		const result = evaluateExpression(defined(review), inputs)
		return result.success
			? Object.fromEntries(Object.entries(result.predicates)
					.map(([name, item]) => [name, item.status === 'value' ? item.value : item.diagnostic.code]))
			: result.diagnostics
	}
	it('asks for an owner of each file (collaboration 59)', () => {
		const owners = [{ path: 'a.ts', person: 'ann' }, { path: 'b.ts', person: 'bo' }]
		expect(ask({ files: [{ path: 'a.ts' }, { path: 'b.ts' }], owners, approvals: [{ person: 'ann' }] }))
			.toEqual({ approved: false, anyone: true })
		expect(ask({ files: [{ path: 'a.ts' }, { path: 'b.ts' }], owners, approvals: [{ person: 'ann' }, { person: 'bo' }] }))
			.toEqual({ approved: true, anyone: true })
		expect(ask({ files: [{ path: 'README' }], owners, approvals: [] }))
			.toEqual({ approved: true, anyone: true })
	})

	it('reads a list inside itself: only one item is the same as this one', () => {
		const handle = defined({
			nouns: { keys: { type: { type: 'list', fields: { key: text } } } },
			predicates: { unique: { predicate: { op: 'forall', list: 'keys', as: 'k', holds: eq({ op: 'count', list: 'keys', as: 'other', where: eq(field('key', 'other'), field('key', 'k')) }, int(1)) } } },
		})
		const unique = (...keys: string[]) => {
			const result = evaluateExpression(handle, { keys: keys.map(key => ({ key })) })
			return result.success && result.predicates.unique
		}
		expect(unique('a', 'b', 'c'))
			.toEqual({ status: 'value', value: true })
		expect(unique('a', 'b', 'a'))
			.toEqual({ status: 'value', value: false })
		expect(unique())
			.toEqual({ status: 'value', value: true })
	})
})

// ---- 證明和逐一求值比對 ----

const row = (max: number) => ({ type: 'list', maxItems: 2, fields: { n: { type: 'integer', min: '0', max: String(max) } } }) as const
/** 每份清單最多 2 筆、`n` 是 0 到 max：全部的內容。 */
function contents(max: number) {
	const rows = Array.from({ length: max + 1 }, (_, n) => ({ n: String(n) }))
	return [[], ...rows.map(item => [item]), ...rows.flatMap(first => rows.map(second => [first, second]))]
}
const inputs: readonly ExpressionInputs[] = contents(1)
	.flatMap(a => contents(1)
		.map(b => ({ a, b })))
const nouns = { a: { type: row(1) }, b: { type: row(1) } }
const read = (list: string, name: string): ExpressionNode => ({ op: 'sum', list, as: name, of: field('n', name) })
const plusOne = (node: ExpressionNode): ExpressionNode => ({ op: 'add', args: [node, int(1)] })
const claims: Readonly<Record<string, ExpressionPredicate>> = {
	exists: each('forall', 'a', 'x', each('exists', 'b', 'y', eq(field('n', 'y'), field('n', 'x')))),
	swapped: each('exists', 'b', 'y', each('forall', 'a', 'x', eq(field('n', 'y'), field('n', 'x')))),
	implied: { op: 'any', args: [not(each('exists', 'b', 'y', each('forall', 'a', 'x', eq(field('n', 'y'), field('n', 'x'))))), each('forall', 'a', 'x', each('exists', 'b', 'y', eq(field('n', 'y'), field('n', 'x'))))] },
	product: eq({ op: 'sum', list: 'a', as: 'x', of: { op: 'sum', list: 'b', as: 'y', of: { op: 'add', args: [field('n', 'x'), field('n', 'y')] } } }, { op: 'sum', list: 'b', as: 'y', of: { op: 'sum', list: 'a', as: 'x', of: { op: 'add', args: [field('n', 'x'), field('n', 'y')] } } }),
	outer: { op: 'forall', list: 'a', as: 'x', holds: { op: 'lte', args: [{ op: 'count', list: 'b', as: 'y', where: eq(field('n', 'x'), int(1)) }, { op: 'count', list: 'b' }] } },
	self: { op: 'forall', list: 'a', as: 'x', holds: eq({ op: 'count', list: 'a', as: 'y', where: eq(field('n', 'y'), field('n', 'x')) }, int(1)) },
	selfAtLeastOne: { op: 'forall', list: 'a', as: 'x', holds: { op: 'gte', args: [{ op: 'count', list: 'a', as: 'y', where: eq(field('n', 'y'), field('n', 'x')) }, int(1)] } },
	largest: { op: 'forall', list: 'a', as: 'x', holds: { op: 'lte', args: [field('n', 'x'), read('a', 'y')] } },
	// 兩個比較只差一個常數：不是同一個條件。
	apart: each('forall', 'a', 'x', each('forall', 'b', 'y', { op: 'any', args: [eq(field('n', 'x'), field('n', 'y')), eq(field('n', 'x'), plusOne(field('n', 'y'))), eq(plusOne(field('n', 'x')), field('n', 'y'))] })),
	three: each('forall', 'a', 'x', each('forall', 'b', 'y', each('exists', 'a', 'z', { op: 'any', args: [eq(field('n', 'z'), field('n', 'x')), eq(field('n', 'z'), field('n', 'y'))] }))),
}

describe('proofs agree with evaluating every input', () => {
	const handle = defined({ nouns, predicates: Object.fromEntries(Object.entries(claims)
		.map(([name, predicate]) => [name, { predicate }])) })
	const holds = (name: string): boolean => inputs.every((input) => {
		const result = evaluateExpression(handle, input, { formulas: [], predicates: [name] })
		const item = result.success ? result.predicates[name] : undefined
		if (item?.status !== 'value')
			throw new Error(`${name} has no value`)
		return item.value
	})
	it.each(Object.keys(claims))('%s', (predicate) => {
		const expected = holds(predicate)
		expect(proveExpression(handle, { kind: 'always', predicate }).status)
			.toBe(expected ? 'proved' : 'counterexample')
		expect(checkExpression(handle, { kind: 'always', predicate }).status)
			.toBe(expected ? 'proved' : 'counterexample')
	})
	it('has claims of both kinds', () => {
		expect(new Set(Object.keys(claims)
			.map(holds)))
			.toEqual(new Set([true, false]))
	})

	it('agrees on random nested claims', () => {
		// 文字欄位最多出現三段，三個不同的值就涵蓋每一種「哪些相同、哪些不同」。
		const cell = { n: { type: 'integer', min: '0', max: '1' }, t: text } as const
		const lists = { a: { type: { type: 'list', maxItems: 2, fields: cell } }, b: { type: { type: 'list', maxItems: 1, fields: cell } } } as const
		const rows = ['0', '1'].flatMap(n => ['p', 'q', 'r'].map(t => ({ n, t })))
		const b = [[], ...rows.map(item => [item])]
		const every: readonly ExpressionInputs[] = [...b, ...rows.flatMap(first => rows.map(second => [first, second]))]
			.flatMap(a => b.map(item => ({ a, b: item })))
		let state = 20261224
		const int = (max: number): number => {
			state = (Math.imul(state ^ (state >>> 15), 0x2C1B3C6D) + 0x6D2B79F5) >>> 0
			return (state >>> 8) % max
		}
		const pick = <T>(items: readonly T[]): T => items[int(items.length)]!
		function number(around: readonly string[], depth: number): ExpressionNode {
			if (depth > 0 && int(3) === 0) {
				const as = `x${around.length}`
				const inner = [...around, as]
				const list = pick(['a', 'b'])
				return pick([
					(): ExpressionNode => ({ op: 'count', list, as, where: predicate(inner, depth - 1) }),
					(): ExpressionNode => ({ op: 'sum', list, as, of: number(inner, depth - 1) }),
					(): ExpressionNode => ({ op: 'sum', list, as, of: number(inner, 0), where: predicate(inner, depth - 1) }),
				])()
			}
			return around.length > 0 && int(3) > 0 ? field('n', pick(around)) : { literal: { type: 'integer', value: String(int(3)) } }
		}
		function predicate(around: readonly string[], depth: number): ExpressionPredicate {
			const as = `x${around.length}`
			const choice = int(10)
			if (depth > 0 && choice < 5)
				return each(pick(['forall', 'exists']), pick(['a', 'b']), as, predicate([...around, as], depth - 1))
			if (depth > 0 && choice < 7)
				return { op: pick(['all', 'any']), args: [predicate(around, depth - 1), predicate(around, depth - 1)] }
			if (depth > 0 && choice === 7)
				return not(predicate(around, depth - 1))
			if (around.length > 0 && choice % 2 === 0)
				return { op: pick(['eq', 'neq']), args: [field('t', pick(around)), field('t', pick(around))] }
			return { op: pick(['eq', 'neq', 'lt', 'gte']), args: [number(around, depth), number(around, depth)] }
		}
		const seen = { proved: 0, counterexample: 0, incomplete: 0 }
		for (let run = 0; run < 300; run++) {
			const root = each(pick(['forall', 'exists']), 'a', 'x0', each(pick(['forall', 'exists']), pick(['a', 'b']), 'x1', predicate(['x0', 'x1'], 2)))
			const claimed = defined({ nouns: lists, predicates: { p: { predicate: root } } })
			const always = every.every((input) => {
				const result = evaluateExpression(claimed, input)
				const item = result.success ? result.predicates.p : undefined
				if (item?.status !== 'value')
					throw new Error(`No value: ${JSON.stringify(root)}`)
				return item.value
			})
			const { status } = proveExpression(claimed, { kind: 'always', predicate: 'p' })
			seen[status]++
			if (status !== 'incomplete') {
				expect([JSON.stringify(root), status])
					.toEqual([JSON.stringify(root), always ? 'proved' : 'counterexample'])
			}
		}
		expect(Math.min(seen.proved, seen.counterexample), JSON.stringify(seen))
			.toBeGreaterThan(10)
		expect(seen.incomplete, JSON.stringify(seen))
			.toBeLessThan(20)
	})

	it('finds what the wrong rule of collaboration 59 lets through', () => {
		const wrong = defined({ ...review, predicates: { ...review.predicates, same: { predicate: { op: 'any', args: [not({ op: 'all', args: [review.predicates!.anyone!.predicate] }), review.predicates!.approved!.predicate] } } } })
		const found = proveWithinSize(wrong, { kind: 'always', predicate: 'same' })
		expect(found.status)
			.toBe('counterexample')
	})
})

describe('properties and mutants', () => {
	// `set` 裡面的代號和讀那一筆的公式的代號相同：改寫時不能混在一起。
	const handle = defined({
		nouns,
		formulas: { total: { type: { type: 'integer' }, expression: { op: 'sum', list: 'b', as: 'y', of: { op: 'sum', list: 'a', as: 'x', of: { op: 'add', args: [field('n', 'x'), field('n', 'y')] } } } } },
		properties: Object.fromEntries((['lte', 'gte', 'eq'] as const).map(op => [op, {
			followUp: { a: { op: 'map', as: 'x', set: { n: { op: 'min', args: [int(1), { op: 'count', list: 'b', as: 'y', where: eq(field('n', 'y'), field('n', 'x')) }] } } } },
			holds: { op, args: [{ formula: 'total' }, { formula: 'total', run: 'followUp' }] },
		}])),
	})
	it.each(['lte', 'gte', 'eq'])('rewrites the second inputs: %s', (property) => {
		const outcomes = inputs.map((input) => {
			const result = evaluateExpressionProperty(handle, property, input)
			return result.success ? result.outcome : 'error'
		})
		expect(outcomes).not.toContain('error')
		expect(proveExpression(handle, { kind: 'property', property }).status)
			.toBe(outcomes.includes('violated') ? 'counterexample' : 'proved')
	})

	it('tells which branches inside a nested quantifier are reached', () => {
		const sum = (condition: ExpressionPredicate): ExpressionNode => ({ op: 'sum', list: 'a', as: 'x', of: { op: 'sum', list: 'b', as: 'y', where: eq(field('n', 'x'), int(1)), of: { op: 'if', condition, then: field('n', 'y'), else: int(0) } } })
		const branches = (condition: ExpressionPredicate) => {
			const result = analyzeExpressionBranches(defined({ nouns, formulas: { f: { type: { type: 'integer' }, expression: sum(condition) } } }), { samples: 0 })
			return result.success ? result.branches.map(item => item.status) : result.diagnostics
		}
		expect(branches(eq(field('n', 'y'), field('n', 'x'))))
			.toEqual(['reached', 'reached'])
		// 篩選讓外面那一筆一定是 1，加起來不會是 0。
		expect(branches(eq({ op: 'add', args: [field('n', 'x'), field('n', 'y')] }, int(0))))
			.toEqual(['unreachable', 'reached'])
	})

	it('asks whether a threshold that reads the outer item is reached within the size', () => {
		const open = { type: 'list', fields: { n: { type: 'integer', min: '0', max: '9' } } } as const
		const bounded = (most: number) => proveWithinSize(defined({
			nouns: { a: { type: open }, b: { type: open } },
			predicates: { p: { predicate: { op: 'forall', list: 'a', as: 'x', holds: { op: 'any', args: [{ op: 'lt', args: [{ op: 'count', list: 'b', as: 'y', where: eq(field('n', 'y'), field('n', 'x')) }, int(most)] }, { op: 'gte', args: [{ op: 'count', list: 'b' }, int(most)] }] } } } },
		}), { kind: 'always', predicate: 'p' }, { limits: { maxVariables: 150 } })
		const near = bounded(2)
		expect(near.status === 'proved' || (near.status === 'bounded' && near.bounded.unreached === undefined))
			.toBe(true)
		// 門檻在第二層裡，讀的是最外面那一筆。
		const deep = proveWithinSize(defined({
			nouns: { a: { type: open }, b: { type: open } },
			predicates: { p: { predicate: each('forall', 'a', 'x', each('forall', 'b', 'y', { op: 'any', args: [{ op: 'lt', args: [{ op: 'count', list: 'b', as: 'z', where: eq(field('n', 'z'), field('n', 'x')) }, int(2)] }, { op: 'gte', args: [{ op: 'count', list: 'b' }, int(2)] }] })) } },
		}), { kind: 'always', predicate: 'p' }, { limits: { maxVariables: 150 } })
		expect(deep)
			.toMatchObject({ status: 'bounded' })
		expect(deep.status === 'bounded' && deep.bounded.unreached)
			.toBeUndefined()
		expect(bounded(1000))
			.toMatchObject({ status: 'bounded', bounded: { unreached: 'threshold' } })
	})

	it('judges a change inside a nested quantifier', () => {
		const limited = defined({ nouns, predicates: { p: { predicate: each('forall', 'a', 'x', each('exists', 'b', 'y', { op: 'gte', args: [{ op: 'add', args: [field('n', 'x'), field('n', 'y')] }, int(1)] })) } } })
		const result = assessExpressionMutants(limited, [])
		expect(result.success && result.results.length > 0 && result.results.every(item => item.verdict === 'survived' || item.verdict === 'equivalent'))
			.toBe(true)
	})

	it('swaps one quantifier at a time, and tells which examples miss it', () => {
		const handle = defined({ ...review, predicates: { approved: review.predicates!.approved! } })
		const verdicts = (vectors: Parameters<typeof assessExpressionMutants>[1]) => {
			const result = assessExpressionMutants(handle, vectors)
			return result.success ? result.results.map(({ mutant, verdict }) => [mutant.path.join('/'), mutant.change, mutant.before, mutant.after, verdict]) : result.diagnostics
		}
		const example = (paths: readonly string[], approvals: readonly string[], approved: boolean) => ({
			inputs: { files: paths.map(path => ({ path })), owners: [{ path: 'a', person: 'ann' }, { path: 'b', person: 'bo' }], approvals: approvals.map(person => ({ person })) },
			predicates: { approved },
		})
		const outer = 'predicates/approved/predicate'
		const swaps = (first: string) => [
			[outer, 'quantifier', 'forall', 'exists', first],
			[`${outer}/holds/args/0/args/0`, 'quantifier', 'exists', 'forall', 'killed'],
			[`${outer}/holds/args/1`, 'quantifier', 'exists', 'forall', 'killed'],
			[`${outer}/holds/args/1/holds/args/1`, 'quantifier', 'exists', 'forall', 'killed'],
		]
		const few = [example(['a'], [], false), example(['a'], ['ann'], true), example(['a'], ['ann', 'bo'], true)]
		// 每一列都只有一個檔案，分不出「每一個」和「任何一個」。
		expect(verdicts(few))
			.toEqual(swaps('survived'))
		expect(verdicts([...few, example(['a', 'b'], ['ann'], false)]))
			.toEqual(swaps('killed'))
	})

	it('reads the lists inside a record noun', () => {
		const lines = { type: 'list', maxItems: 2, fields: { sku: text, parts: { type: 'record', fields: { n: { type: 'integer', min: '0', max: '1' } } } } } as const
		const record = defined({
			nouns: { order: { type: { type: 'record', fields: { lines } } }, stock: { type: { type: 'list', maxItems: 2, fields: { sku: text } } } },
			predicates: { known: { predicate: { op: 'forall', list: { noun: 'order', follow: ['lines'] }, as: 'line', holds: each('exists', 'stock', 's', all(eq(field('sku', 's'), field('sku', 'line')), eq({ field: 'parts', of: 'line', follow: ['n'] }, int(1)))) } } },
		})
		const known = (sku: string, n: string) => {
			const result = evaluateExpression(record, { order: { lines: [{ sku, parts: { n } }] }, stock: [{ sku: 'a' }] })
			return result.success && result.predicates.known
		}
		expect(known('a', '1'))
			.toEqual({ status: 'value', value: true })
		expect(known('a', '0'))
			.toEqual({ status: 'value', value: false })
		expect(known('b', '1'))
			.toEqual({ status: 'value', value: false })
	})
})

describe('long lists read three deep', () => {
	const integers = (maxItems: number, ...names: string[]): ExpressionDefinition['nouns'][string] => ({ type: { type: 'list', maxItems, fields: Object.fromEntries(names.map(name => [name, { type: 'integer', min: '0', max: '100' } as const])) } })
	const atMost = (a: ExpressionNode, b: ExpressionNode): ExpressionPredicate => ({ op: 'lte', args: [a, b] })
	const slots = (maxItems: number, predicate: ExpressionPredicate) => defined({
		nouns: { rooms: integers(maxItems, 'cap'), meetings: integers(maxItems, 'start', 'end'), people: integers(maxItems, 'n') },
		predicates: { p: { predicate } },
	})
	const forEach = (holds: ExpressionPredicate): ExpressionPredicate => each('forall', 'rooms', 'r', each('forall', 'meetings', 'a', each('forall', 'people', 'b', holds)))

	it('stops a proof whose size multiplies before it is written out', () => {
		// 只比大小，不需要輔助變數，變數的上限擋不到；全部翻完是 200 × 200 × 200 份。
		const claims: ExpressionPredicate[] = [
			forEach({ op: 'any', args: [atMost(field('start', 'a'), field('n', 'b')), atMost(field('end', 'a'), field('cap', 'r'))] }),
			atMost({ op: 'count', list: 'rooms', as: 'r', where: atMost({ op: 'count', list: 'meetings', as: 'a', where: atMost({ op: 'count', list: 'people' }, int(1)) }, int(1)) }, int(1)),
		]
		for (const predicate of claims) {
			const result = proveExpression(slots(200, predicate), { kind: 'always', predicate: 'p' })
			expect(result)
				.toMatchObject({ status: 'incomplete', reason: 'budget', diagnostics: [{ code: 'PROOF_LIMIT' }] })
			expect(result.status === 'incomplete' && result.diagnostics[0]!.message)
				.toContain('more than 100000 nodes')
		}
	})

	it('counts the values of an enum or a set that is written out value by value', () => {
		const values = Array.from({ length: 100 }, (_, index) => `v${index}`)
		const kinds: ExpressionDefinition['nouns'][string] = { type: { type: 'list', maxItems: 100, fields: { kind: { type: 'enum', values }, n: { type: 'integer', min: '0', max: '9' } } } }
		const either: ExpressionNode = { op: 'if', condition: atMost(field('n', 'x'), int(3)), then: field('kind', 'x'), else: field('kind', 'y') }
		const definition = defined({
			nouns: { a: kinds, b: kinds },
			predicates: { p: { predicate: each('forall', 'a', 'x', each('forall', 'b', 'y', { op: 'any', args: [eq(either, field('kind', 'y')), { op: 'neq', args: [either, field('kind', 'y')] }] })) } },
		})
		// 100 × 100 份，每一份的 `if` 有 100 個值：只數節點時約 12 秒用完 4 GB。
		const started = performance.now()
		const result = proveExpression(definition, { kind: 'always', predicate: 'p' })
		expect(result)
			.toMatchObject({ status: 'incomplete', reason: 'budget' })
		expect(result.status === 'incomplete' && result.diagnostics[0]!.message)
			.toContain('more than 100000 nodes')
		expect(performance.now() - started)
			.toBeLessThan(4_000)
	})

	it('counts a list without a condition without going through its items', () => {
		const items = Array.from({ length: 1_000 }, () => ({ cap: '1' }))
		const people = Array.from({ length: 1_000 }, () => ({ n: '1' }))
		const definition = slots(1_000, atMost({ op: 'count', list: 'rooms', as: 'r', where: atMost(int(1), { op: 'count', list: 'rooms', as: 's', where: atMost(int(1), { op: 'count', list: 'people' }) }) }, int(0)))
		const started = performance.now()
		expect(evaluateExpression(definition, { rooms: items, people }))
			.toMatchObject({ predicates: { p: { diagnostic: { code: 'EVALUATION_LIMIT' } } } })
		// 走過每一筆時約 15 秒。
		expect(performance.now() - started)
			.toBeLessThan(4_000)
	})

	it('does not claim a direction when the condition reads the same list', () => {
		const same: ExpressionPredicate = eq({ op: 'count', list: 'keys', as: 'o', where: eq(field('key', 'o'), field('key', 'k')) }, int(1))
		const result = analyzeExpressionMonotonicity(defined({
			nouns: { keys: { type: { type: 'list', maxItems: 3, fields: { key: text } } } },
			formulas: {
				unique: { type: { type: 'integer' }, expression: { op: 'count', list: 'keys', as: 'k', where: same } },
				size: { type: { type: 'integer' }, expression: { op: 'count', list: 'keys', where: eq(field('key'), { literal: { type: 'text', value: 'a' } }) } },
			},
		}))
		// [a] 是 1、[a, a] 是 0：多一筆可能變少。
		expect(result)
			.toMatchObject({ success: true, monotonic: [{ formula: 'size', direction: 'nondecreasing' }] })
	})
})
