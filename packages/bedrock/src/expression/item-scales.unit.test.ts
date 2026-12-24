// 逐筆加總（`sum`）、取第一筆和排序時，每一筆的值換成整數單位的小數位數可以不同：條件對某一筆是常數時（第幾筆、哪一份 `collect`、必填的欄位），那一筆只剩其中一支。證明的結論和逐一求值相同。
import type { ExpressionClaim } from './proof'
import type { ExpressionDefinition, ExpressionInputs } from './types'
import { describe, expect, it, vi } from 'vitest'
import { defineExpression, evaluateExpression, proveExpression } from './index'
import { generator } from './samples'

// 隨機比對算得多，整套一起跑又量 coverage 時會超過預設的 5 秒。
vi.setConfig({ testTimeout: 30_000 })

type Written = any
const is = (op: string, ...args: Written[]): Written => ({ op, args })
const field = (name: string): Written => ({ field: name })
const integer = (value: number): Written => ({ literal: { type: 'integer', value: String(value) } })
const decimal = (value: string): Written => ({ literal: { type: 'decimal', value } })
const when = (condition: Written, then: Written, otherwise: Written): Written => ({ op: 'if', condition, then, else: otherwise })

const digit = (max: number): Written => ({ type: 'integer', min: '0', max: String(max) })
const total = { type: 'decimal', scale: 2, min: '-1000', max: '1000' }

function defined(definition: Written) {
	const result = defineExpression(definition as ExpressionDefinition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
/** `total` 會不會是這個值。 */
const never = (value: string): Written => is('neq', { formula: 'total' }, decimal(value))
const statusOf = (definition: Written, value: string): string => proveExpression(defined({ ...definition, predicates: { p: { predicate: never(value) } } }), { kind: 'always', predicate: 'p' } as ExpressionClaim).status

/** 有順序的名詞，用第幾筆分。 */
function ordered(of: Written, maxItems = 2, max = 2): Written {
	return {
		nouns: { rows: { type: { type: 'list', ordered: true, maxItems, fields: { v: digit(max), o: { ...digit(1), optional: true } } } } },
		formulas: { total: { type: total, expression: { op: 'sum', list: 'rows', as: 'x', of } } },
	}
}
/** 接起來的兩份，用標記分；第二份的 `o` 可以沒有。 */
function joined(of: Written, reversed = false): Written {
	const from = { type: 'enum', values: ['kept', 'added'] }
	const part = (list: string): Written => ({ op: 'collect', list, of: { record: { from: { literal: { type: 'enum', value: list } }, v: field('v'), o: field('o') } } })
	const parts = [part('kept'), part('added')]
	const noun = (o: Written): Written => ({ type: { type: 'list', maxItems: 1, fields: { v: digit(2), o } } })
	return {
		nouns: { kept: noun(digit(1)), added: noun({ ...digit(1), optional: true }) },
		formulas: {
			all: { type: { type: 'list', fields: { from, v: digit(2), o: { ...digit(1), optional: true } } }, expression: { op: 'concat', args: reversed ? parts.reverse() : parts } },
			total: { type: total, expression: { op: 'sum', list: { formula: 'all' }, as: 'x', of } },
		},
	}
}
const first = is('eq', { position: 'x' }, integer(1))
const kept = is('eq', field('from'), { literal: { type: 'enum', value: 'kept' } })

/** 每一種輸入。 */
function every(nouns: Written): readonly Written[] {
	const rowsOf = (fields: Written): readonly Written[] => Object.entries(fields)
		.reduce<readonly Written[]>((rows, [name, type]: [string, Written]) => rows.flatMap(row => [
			...(type.optional ? [row] : []),
			...Array.from({ length: Number(type.max) + 1 }, (_, value) => ({ ...row, [name]: String(value) })),
		]), [{}])
	return Object.entries(nouns)
		.reduce<readonly Written[]>((inputs, [name, { type }]: [string, Written]) => {
			const rows = rowsOf(type.fields)
			let lists: readonly Written[][] = [[]]
			const all: Written[][] = [[]]
			for (let size = 0; size < type.maxItems; size++) {
				lists = lists.flatMap(list => rows.map(row => [...list, row]))
				all.push(...lists)
			}
			return inputs.flatMap(input => all.map(list => ({ ...input, [name]: list })))
		}, [{}])
}
/** 逐一求值得到的每一個總和，單位是 0.01。 */
function totals(definition: Written): ReadonlySet<number> {
	const handle = defined(definition)
	return new Set(every(definition.nouns)
		.map((inputs) => {
			const result = evaluateExpression(handle, inputs as ExpressionInputs) as Written
			return Math.round(Number(result.formulas.total.value.value) * 100)
		}))
}

describe('items whose values have different scales', () => {
	it('counts every item in the same unit, by its position', () => {
		const definition = ordered(when(first, decimal('0.5'), field('v')))
		// [{ v: 0 }, { v: 1 }] 是 0.5 + 1。
		expect(['1.5', '1.25'].map(value => statusOf(definition, value)))
			.toEqual(['counterexample', 'proved'])
	})

	it('counts every item in the same unit, by the part it comes from', () => {
		for (const reversed of [false, true]) {
			const tagged = joined(when(kept, field('v'), is('mul', field('v'), decimal('0.9'))), reversed)
			// 2 + 1 × 0.9。
			expect(['2.9', '2.5'].map(value => statusOf(tagged, value)))
				.toEqual(['counterexample', 'proved'])
			const missing = joined(is('coalesce', field('o'), decimal('0.5')), reversed)
			expect(['1.5', '1.75'].map(value => statusOf(missing, value)))
				.toEqual(['counterexample', 'proved'])
		}
	})

	it('compares the items of a collect in the same unit', () => {
		// [{ v: 1 }, { v: 2 }]：第一筆是 0.5，第二筆是 2。
		const mixed = when(first, decimal('0.5'), field('v'))
		const chosen = (by: Written, of: Written): Written => ({
			nouns: { rows: { type: { type: 'list', ordered: true, maxItems: 2, fields: { v: { ...digit(2), min: '1' } } } } },
			formulas: { total: { type: total, expression: is('coalesce', { op: 'collect', list: 'rows', as: 'x', orderBy: [by], first: true, of }, integer(0)) } },
		})
		const status = (definition: Written, predicate: Written): string => proveExpression(defined({ ...definition, predicates: { p: { predicate } } }), { kind: 'always', predicate: 'p' } as ExpressionClaim).status
		const result = chosen({ by: field('v'), direction: 'desc' }, mixed)
		expect(['2', '1.5'].map(value => status(result, never(value))))
			.toEqual(['counterexample', 'proved'])
		// 兩筆時最小的一定是第一筆。
		const order = chosen({ by: mixed }, { position: 'x' })
		const two = is('lte', { op: 'count', list: 'rows' }, integer(1))
		expect(['1', '2'].map(value => status(order, is('any', two, never(value)))))
			.toEqual(['counterexample', 'proved'])
	})

	it('agrees with evaluating every input', () => {
		const next = generator('item-scales').int
		const pick = <T>(items: readonly T[]): T => items[next(items.length)]!
		const number = (split: Written, depth: number): Written => {
			const choice = next(depth > 0 ? 9 : 5)
			if (choice >= 5)
				return when(pick([split, split, split, is('gt', field('v'), integer(0)), is('isPresent', field('o'))]), number(split, depth - 1), number(split, depth - 1))
			return [
				() => field('v'),
				() => is('mul', field('v'), decimal(pick(['0.5', '0.25', '1.5']))),
				() => decimal(pick(['0.5', '0.25', '1'])),
				() => is('coalesce', field('o'), decimal(pick(['0.5', '0.25']))),
				() => is('add', field('v'), decimal(pick(['0.5', '0.25']))),
			][choice]!()
		}
		const seen = { proved: 0, counterexample: 0 }
		for (let run = 0; run < 60; run++) {
			const definition = pick([() => ordered(number(first, 2), 2, 1), () => joined(number(kept, 2)), () => joined(number(kept, 2), true)])()
			const reached = totals(definition)
			const values = [...reached]
			const missing = Array.from({ length: 33 }, (_, index) => index * 25)
				.filter(value => !reached.has(value))
			for (const value of [pick(values), pick(values), pick(missing), pick(missing)]) {
				const status = statusOf(definition, String(value / 100))
				expect([JSON.stringify(definition.formulas.total.expression.of), value, status])
					.toEqual([JSON.stringify(definition.formulas.total.expression.of), value, reached.has(value) ? 'counterexample' : 'proved'])
				seen[status as keyof typeof seen]++
			}
		}
		expect(Math.min(seen.proved, seen.counterexample))
			.toBeGreaterThan(50)
	})
})
