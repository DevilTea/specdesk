// 逐筆的運算取代號、放在另一個裡面（補格式組 2a）：求值讀對哪一筆，證明、性質和 mutant 的結論和逐一求值相同。
import type { ExpressionDefinition, ExpressionInputs, ExpressionNode, ExpressionPredicate } from './types'
import { describe, expect, it } from 'vitest'
import { proveWithinSize } from './bounded-proof'
import { defineExpression } from './definition'
import { evaluateExpressionProperty } from './evaluation'
import { assessExpressionMutants, checkExpression, checkExpressionShape, evaluateExpression, proveExpression } from './index'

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
const claims: Readonly<Record<string, ExpressionPredicate>> = {
	exists: each('forall', 'a', 'x', each('exists', 'b', 'y', eq(field('n', 'y'), field('n', 'x')))),
	swapped: each('exists', 'b', 'y', each('forall', 'a', 'x', eq(field('n', 'y'), field('n', 'x')))),
	implied: { op: 'any', args: [not(each('exists', 'b', 'y', each('forall', 'a', 'x', eq(field('n', 'y'), field('n', 'x'))))), each('forall', 'a', 'x', each('exists', 'b', 'y', eq(field('n', 'y'), field('n', 'x'))))] },
	product: eq({ op: 'sum', list: 'a', as: 'x', of: { op: 'sum', list: 'b', as: 'y', of: { op: 'add', args: [field('n', 'x'), field('n', 'y')] } } }, { op: 'sum', list: 'b', as: 'y', of: { op: 'sum', list: 'a', as: 'x', of: { op: 'add', args: [field('n', 'x'), field('n', 'y')] } } }),
	outer: { op: 'forall', list: 'a', as: 'x', holds: { op: 'lte', args: [{ op: 'count', list: 'b', as: 'y', where: eq(field('n', 'x'), int(1)) }, { op: 'count', list: 'b' }] } },
	self: { op: 'forall', list: 'a', as: 'x', holds: eq({ op: 'count', list: 'a', as: 'y', where: eq(field('n', 'y'), field('n', 'x')) }, int(1)) },
	selfAtLeastOne: { op: 'forall', list: 'a', as: 'x', holds: { op: 'gte', args: [{ op: 'count', list: 'a', as: 'y', where: eq(field('n', 'y'), field('n', 'x')) }, int(1)] } },
	largest: { op: 'forall', list: 'a', as: 'x', holds: { op: 'lte', args: [field('n', 'x'), read('a', 'y')] } },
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

	it('judges a change inside a nested quantifier', () => {
		const limited = defined({ nouns, predicates: { p: { predicate: each('forall', 'a', 'x', each('exists', 'b', 'y', { op: 'gte', args: [{ op: 'add', args: [field('n', 'x'), field('n', 'y')] }, int(1)] })) } } })
		const result = assessExpressionMutants(limited, [])
		expect(result.success && result.results.length > 0 && result.results.every(item => item.verdict === 'survived' || item.verdict === 'equivalent'))
			.toBe(true)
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
