import type { ExpressionClaim, ExpressionDefinition, ExpressionInputRecord, ExpressionInputs, ExpressionNode, ExpressionPredicate, ExpressionScalarType } from './index'
import { describe, expect, it } from 'vitest'
import { checkExpression, defineExpression, evaluateExpression, proveExpression, sampleExpression } from './index'

// 主張 `divided`（D540）：一個 Predicate 自己寫的除法會不會除以 0。引用的定義求不出值、自己讀到沒有的值都不擋住它，寫的順序不影響結果。

const noun = (name: string): ExpressionNode => ({ noun: name })
const formula = (name: string): ExpressionNode => ({ formula: name })
const integer = (value: number): ExpressionNode => ({ literal: { type: 'integer', value: String(value) } })
const op = (name: string, ...args: readonly unknown[]): never => ({ op: name, args }) as never
const over = (a: ExpressionNode, b: ExpressionNode, scale = 0): ExpressionNode => ({ op: 'div', args: [a, b], scale, rounding: 'floor' })
const present = (node: ExpressionNode): ExpressionPredicate => ({ op: 'isPresent', args: [node] })
const range = (min: number, max: number, more: object = {}): ExpressionScalarType => ({ type: 'integer', min: String(min), max: String(max), ...more })

const NOUNS: ExpressionDefinition['nouns'] = { b: { type: range(0, 2) }, c: { type: range(0, 3) }, o: { type: range(0, 3, { optional: true }) } }
const SHARE = { share: { type: range(0, 8), expression: over(integer(8), noun('b')) } }
const OWN = over(integer(6), noun('b'))
const theirs = formula('share')

function define(definition: unknown) {
	const result = defineExpression(definition)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}
function ask(asked: ExpressionPredicate, more: Partial<ExpressionDefinition> = {}, assume?: string) {
	return checkExpression(define({ nouns: { ...NOUNS, ...more.nouns }, formulas: { ...SHARE, ...more.formulas }, predicates: { asked: { predicate: asked }, ...more.predicates } }), { kind: 'divided', predicate: 'asked', ...(assume === undefined ? {} : { assume }) })
}
/** 找到的輸入；沒有找到時是 undefined，沒有查完或有看不出來的輸入時是原因。 */
function found(result: ReturnType<typeof ask>): ExpressionInputs | string | undefined {
	return result.status === 'counterexample' ? result.inputs : result.status === 'incomplete' ? result.reason : result.status === 'sampled' && result.counts.failed > 0 ? 'failed' : undefined
}

describe('the claim divided (D540)', () => {
	it.each([
		['next to a formula that fails on the same inputs', [present(OWN), present(theirs)]],
		['next to a value that is not given', [present(OWN), present(op('add', noun('o'), integer(1)))]],
		['next to a formula outside its range', [present(OWN), present(formula('small'))]],
	])('finds a division %s, in either order', (_, parts) => {
		const small = { formulas: { small: { type: range(0, 1), expression: noun('c') } } }
		for (const args of [parts, [...parts].reverse()]) {
			const result = ask({ op: 'all', args }, small)
			expect(found(result))
				.toMatchObject({ b: '0' })
			expect(result.status === 'counterexample' && result.diagnostic)
				.toMatchObject({ code: 'DIVISION_BY_ZERO', path: expect.arrayContaining(['predicates', 'asked']) })
		}
	})

	it('finds a division in the other branch than a formula that fails', () => {
		expect(found(ask(present({ op: 'if', condition: op('eq', noun('c'), integer(0)), then: theirs, else: over(integer(8), noun('b')) }))))
			.toEqual({ b: '0', c: '1' })
	})

	it('gives the values that are not needed to be missing', () => {
		for (const args of [[OWN, op('add', noun('o'), integer(1))], [op('add', noun('o'), integer(1)), OWN]]) {
			expect(found(ask(present(op('min', ...args)))))
				.toEqual({ b: '0', o: '0' })
		}
		// 只有沒有給時才除。
		expect(found(ask(op('any', present(noun('o')), present(OWN)))))
			.toEqual({ b: '0', o: null })
	})

	it('leaves the divisions of the definitions it refers to alone', () => {
		expect(found(ask(present(theirs))))
			.toBeUndefined()
		expect(found(ask({ predicate: 'other' }, { predicates: { other: { predicate: present(OWN) } } })))
			.toBeUndefined()
		expect(found(ask(op('all', { predicate: 'other' }, present(over(integer(6), noun('c')))), { predicates: { other: { predicate: present(OWN) } } })))
			.toMatchObject({ c: '0' })
	})

	it('finds nothing when the divisor is tested first', () => {
		const some = op('gte', noun('b'), integer(1))
		expect(found(ask(op('all', some, present(OWN)))))
			.toBeUndefined()
		expect(found(ask(op('all', op('gte', theirs, integer(0)), some, present(OWN)))))
			.toBeUndefined()
		expect(found(ask(present(OWN), { predicates: { some: { predicate: some } } }, 'some')))
			.toBeUndefined()
		// 前提求不出值的輸入不算。
		expect(found(ask(present(OWN), { predicates: { some: { predicate: op('gte', theirs, integer(0)) } } }, 'some')))
			.toBeUndefined()
		// 沒有給的值讀兩次是同一個值。
		expect(found(ask(present({ op: 'if', condition: op('gt', noun('o'), integer(0)), then: over(integer(6), noun('o')), else: integer(1) }))))
			.toBeUndefined()
	})

	it('keeps a referenced formula inside its range, also where it has no value', () => {
		const one = (expression: ExpressionNode, more: object = {}) => ({ formulas: { one: { type: range(1, 1, more), expression } } })
		expect(found(ask(present(over(integer(6), formula('one'))), one(noun('c')))))
			.toBeUndefined()
		// 除以 0 時換成的任意的值也要在範圍裡。
		expect(found(ask(present(over(integer(6), formula('one'))), { nouns: { b: { type: range(0, 1) } }, ...one(over(integer(1), noun('b'))) })))
			.toBeUndefined()
		expect(found(ask(present({ op: 'coalesce', args: [formula('one'), over(integer(6), noun('b'))] }), one({ op: 'if', condition: op('eq', noun('c'), integer(0)), then: { absent: true }, else: noun('c') }, { optional: true }))))
			.toEqual({ b: '0', c: '0' })
	})

	it('takes any value where a formula divides by a product, or gives a time that cannot be written', () => {
		const both = { formulas: { both: { type: range(0, 6), expression: over(integer(6), op('mul', noun('b'), noun('c'))) } } }
		expect(found(ask(op('all', op('gte', formula('both'), integer(0)), op('eq', noun('b'), integer(0)), present(over(integer(6), noun('b')))), both)))
			.toMatchObject({ b: '0' })
		const late = { nouns: { at: { type: { type: 'instant', min: '9999-12-31T00:00:00Z' } } }, formulas: { late: { type: { type: 'instant' }, expression: op('add', noun('at'), { literal: { type: 'duration', value: 'P1D' } }) } } } as unknown as Partial<ExpressionDefinition>
		// `late` 永遠寫不出來。
		expect(found(ask(op('all', present(formula('late')), present(OWN)), late)))
			.toMatchObject({ b: '0' })
	})

	it.each([
		['a list formula', { op: 'count', list: { formula: 'rows' } }],
		['the items of a list formula', { op: 'sum', list: { formula: 'rows' }, as: 'r', of: { field: 'n', of: 'r' } }],
	])('is not stopped by %s that fails', (_, read) => {
		const rows = { type: 'list', fields: { n: { type: 'integer', min: '0', max: '3' } }, maxItems: 2 }
		const more = { nouns: { items: { type: rows } }, formulas: { rows: { type: rows, expression: { op: 'collect', list: 'items', as: 'i', of: { record: { n: over(integer(9), { field: 'n', of: 'i' }) } } } } } } as unknown as Partial<ExpressionDefinition>
		expect(found(ask(op('all', op('gte', read, integer(0)), present(OWN)), more)))
			.toMatchObject({ b: '0' })
		expect(found(ask(op('gte', read, integer(0)), more)))
			.toBeUndefined()
	})

	it.each<readonly [string, ExpressionScalarType, ExpressionScalarType, ExpressionScalarType, number]>([
		['money by a number', { type: 'money', currency: 'TWD', scale: 2, min: '0', max: '9' }, { type: 'integer', min: '0', max: '2' }, { type: 'money', currency: 'TWD', scale: 2, min: '0', max: '9' }, 2],
		['money by money', { type: 'money', currency: 'TWD', scale: 2, min: '0', max: '9' }, { type: 'money', currency: 'TWD', scale: 2, min: '0', max: '1' }, { type: 'decimal', scale: 1, min: '0', max: '900' }, 1],
		['a quantity by a quantity', { type: 'integer', unit: { km: 1 }, min: '0', max: '9' }, { type: 'decimal', scale: 1, unit: { h: 1 }, min: '0', max: '2' }, { type: 'decimal', scale: 1, unit: { km: 1, h: -1 }, min: '0', max: '90' }, 1],
		['a duration by a number', { type: 'duration', min: 'PT0S', max: 'PT9S' }, { type: 'integer', min: '0', max: '2' }, { type: 'duration', min: 'PT0S', max: 'PT9S' }, 0],
		['a duration by a duration', { type: 'duration', min: 'PT0S', max: 'PT9S' }, { type: 'duration', min: 'PT0S', max: 'PT2S' }, { type: 'integer', min: '0', max: '9' }, 0],
	])('takes any value of the right type for %s', (_, a, by, type, scale) => {
		const definition = { nouns: { a: { type: a }, by: { type: by } }, formulas: { rate: { type, expression: over(noun('a'), noun('by'), scale) } } }
		// 公式先除以 0，後面自己寫的除法才看得到。
		expect(found(ask(op('all', present(formula('rate')), present(OWN)), definition)))
			.toMatchObject({ b: '0' })
		expect(found(ask(present(formula('rate')), definition)))
			.toBeUndefined()
	})

	it('says that nothing is known about inputs where something else fails first', () => {
		const more = { nouns: { t: { type: { type: 'text', maxLength: 3 } } }, formulas: { short: { type: { type: 'text', maxLength: 1 }, expression: noun('t') } } } as unknown as Partial<ExpressionDefinition>
		const result = ask(op('all', op('eq', formula('short'), noun('t')), op('gte', noun('b'), integer(1)), present(OWN)), more)
		expect(found(result))
			.toBe('failed')
	})

	it('is proved, sampled and refused like the other claims', () => {
		const handle = define({ nouns: NOUNS, predicates: { zero: { predicate: present(over(integer(6), integer(0))) }, fine: { predicate: present(over(noun('c'), integer(2))) } } })
		const divided = (predicate: string): ExpressionClaim => ({ kind: 'divided', predicate })
		expect(proveExpression(handle, divided('fine')).status)
			.toBe('proved')
		expect(proveExpression(handle, divided('zero')).status)
			.toBe('counterexample')
		expect(sampleExpression(handle, divided('zero')))
			.toMatchObject({ status: 'counterexample', inputs: {} })
		for (const claim of [divided('missing'), { kind: 'divided', formula: 'f' }, { kind: 'divided', property: 'p' }]) {
			expect(checkExpression(handle, claim as ExpressionClaim), JSON.stringify(claim))
				.toMatchObject({ status: 'incomplete', reason: 'invalid', diagnostics: [{ code: 'QUERY_INVALID' }] })
		}
	})
})

/** 種子固定的亂數。 */
function randomOf(seed: number): () => number {
	let state = seed
	return () => {
		state = (state + 0x6D2B79F5) | 0
		let value = Math.imul(state ^ (state >>> 15), 1 | state)
		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296
	}
}

describe('random definitions, against every input', () => {
	const pairs = ['0', '1', '2'].flatMap((v): readonly ExpressionInputRecord[] => [{ v }, { v, w: '0' }, { v, w: '1' }])
	const LISTS: readonly (readonly ExpressionInputRecord[])[] = [[], ...pairs.map(item => [item]), ...pairs.flatMap((item, at) => pairs.slice(at)
		.map(other => [item, other]))].map(items => items.map((item, at) => ({ k: String(at), ...item })))
	const INNER = { type: 'list', identity: 'k', maxItems: 2, fields: { k: range(0, 1), v: range(0, 2), w: range(0, 1, { optional: true }) } }

	it('never proves away a division that is reached, and only reports inputs that have no value', () => {
		const seen = { own: 0, other: 0, none: 0, missed: 0 }
		for (let seed = 0; seed < 400; seed++) {
			const random = randomOf(seed)
			const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!
			const listed = random() < 0.3
			const formulas: Record<string, unknown> = {}
			const predicates: Record<string, { predicate: ExpressionPredicate }> = {}
			function node(depth: number, item: boolean): ExpressionNode {
				const kind = random()
				const names = Object.keys(formulas)
				if (depth === 0 || kind < 0.2)
					return item && random() < 0.5 ? { field: pick(['v', 'w']) } : names.length > 0 && random() < 0.3 ? formula(pick(names)) : pick([noun('b'), noun('c'), noun('o'), integer(0), integer(1), integer(2)])
				if (kind < 0.45)
					return over(node(depth - 1, item), node(depth - 1, item))
				if (kind < 0.62)
					return op(pick(['add', 'sub', 'min', 'max', 'mul']), node(depth - 1, item), node(depth - 1, item))
				if (kind < 0.8)
					return { op: 'if', condition: test(depth - 1, item), then: node(depth - 1, item), else: node(depth - 1, item) }
				if (kind < 0.88)
					return { op: 'coalesce', args: [item ? { field: 'w' } : noun('o'), node(depth - 1, item)] }
				return listed && !item ? { op: 'sum', list: 'xs', of: node(depth - 1, true), ...(random() < 0.4 ? { where: test(depth - 1, true) } : {}) } : names.length > 0 ? formula(pick(names)) : noun('b')
			}
			function test(depth: number, item: boolean): ExpressionPredicate {
				const kind = random()
				const names = Object.keys(predicates)
				if (depth > 0 && kind < 0.3)
					return op(pick(['all', 'any']), test(depth - 1, item), test(depth - 1, item))
				if (depth > 0 && kind < 0.36)
					return op('not', test(depth - 1, item))
				if (kind < 0.46)
					return present(node(depth, item))
				if (kind < 0.54 && names.length > 0 && !item)
					return { predicate: pick(names) }
				if (depth > 0 && kind < 0.65 && listed && !item)
					return { op: pick(['forall', 'exists']), list: 'xs', holds: test(depth - 1, true) }
				return op(pick(['gte', 'lte', 'gt', 'eq']), node(depth, item), pick([integer(0), integer(1), node(Math.max(0, depth - 1), item)]))
			}
			for (const name of ['f', 'g', 'h'].slice(0, Math.floor(random() * 4)))
				formulas[name] = { type: { ...pick([range(0, 3), range(-9, 9), range(-999, 999), range(1, 2)]), ...(random() < 0.25 ? { optional: true } : {}) }, expression: node(2, false) }
			for (const name of ['q', 'r'].slice(0, Math.floor(random() * 3)))
				predicates[name] = { predicate: test(1, false) }
			const assume = Object.keys(predicates).length > 0 && random() < 0.4 ? pick(Object.keys(predicates)) : undefined
			predicates.asked = { predicate: test(3, false) }
			const defined = defineExpression({ nouns: { b: { type: range(0, 2) }, c: { type: range(0, 2) }, o: { type: range(0, 2, { optional: true }) }, ...(listed ? { xs: { type: INNER } } : {}) }, formulas, predicates })
			// 兩邊都寫 `coalesce` 時一邊可能是型別錯誤，不算。
			if (!defined.valid || !JSON.stringify(predicates.asked)
				.includes('"div"')) {
				continue
			}
			/** 原本的定義在一組輸入上：自己的除法、別的失敗、有值，或不在前提裡。 */
			const outcome = (inputs: ExpressionInputs): 'own' | 'other' | 'value' | 'unmet' => {
				const result = evaluateExpression(defined.data, inputs, { formulas: [], predicates: ['asked', ...(assume === undefined ? [] : [assume])] })
				if (!result.success)
					throw new Error(JSON.stringify(result.diagnostics))
				const premise = assume === undefined ? undefined : result.predicates[assume]!
				if (premise && !(premise.status === 'value' && premise.value))
					return 'unmet'
				const item = result.predicates.asked!
				return item.status === 'value' ? 'value' : item.diagnostic.code === 'DIVISION_BY_ZERO' && item.diagnostic.path[1] === 'asked' ? 'own' : 'other'
			}
			const reached = ['0', '1', '2'].flatMap(b => ['0', '1', '2'].flatMap(c => [null, '0', '1', '2'].flatMap(o => (listed ? LISTS : [undefined]).map(xs => ({ b, c, o, ...(xs ? { xs } : {}) })))))
				.some(inputs => outcome(inputs) === 'own')
			const result = checkExpression(defined.data, { kind: 'divided', predicate: 'asked', ...(assume === undefined ? {} : { assume }) })
			if (result.status === 'counterexample') {
				const at = outcome({ b: '0', c: '0', o: null, ...(listed ? { xs: [] } : {}), ...result.inputs })
				expect(['own', 'other'], `seed ${seed}`)
					.toContain(at)
				seen[at as 'own' | 'other']++
				continue
			}
			expect(reached && result.status === 'proved', `seed ${seed}`)
				.toBe(false)
			expect('counts' in result ? result.counts?.failed ?? 0 : 0, `seed ${seed}`)
				.toBe(0)
			seen[reached ? 'missed' : 'none']++
		}
		// 抽樣可以漏掉，但是這麼小的輸入不應該漏。
		expect(seen.missed)
			.toBe(0)
		expect(Math.min(seen.own, seen.other, seen.none))
			.toBeGreaterThan(10)
	}, 60_000)
})
