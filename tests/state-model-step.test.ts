import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { cmp, effect, failure, int, type Json, lamp, noun, operation, outcome, predicated, rule, TEXT, yes } from './support/state-model'
import { rng } from './support/random-spec'
import { stepSpace, U } from './support/state-step'

// 選到哪個結果（17 §1.4 第 1–5 點、§1.5；D555、D557、D570 (3)）。答案照 17 章手推。做完之後的資料在 state-model-step-effects.test.ts。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const space = (...operations: readonly SemanticOperation[]) => stepSpace(cleanup, operations)
const BOOL = { type: 'boolean' }
const NUMBER = { type: 'integer' }
const SYSTEM = { per: 'system' }
const n = (key: string): Json => ({ noun: key })
const text = (alias: string, kind: string, outcomeKey: string) => rule(alias, { anchors: [{ operationId: 'go', kind, outcome: outcomeKey }] })
/** 決定結果的表，看參數 `x`（和 `y`）。 */
const table = (alias: string, inputs: readonly unknown[], rules: readonly (readonly [when: Json | undefined, result: string])[], extra: Json = {}) => rule(alias, {
	anchors: [{ operationId: 'go', kind: 'condition' }],
	decisionTable: { key: alias.slice(4), inputs, outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: rules.map(([when, result], index) => ({ key: `r${index}`, ...(when ? { when } : {}), then: { result } })), ...extra },
})

describe('條件照 outcomes 的順序看', () => {
	const setup = () => space(
		noun('p', BOOL), noun('q', BOOL), noun('r', BOOL),
		operation('go', [failure('first'), failure('second'), outcome('done')], ['p', 'q', 'r']),
		predicated('condition', 'tmp:a', 'go', 'first', yes(n('p'))),
		predicated('permission', 'tmp:b', 'go', 'second', yes(n('q'))),
		predicated('condition', 'tmp:c', 'go', 'second', yes(n('r'))),
	)
	it('最前面的失敗勝出，都通過才是成功', async () => {
		const { step } = await setup()
		expect(step('go', { params: { p: true, q: true, r: true } })).toEqual(['done'])
		expect(step('go', { params: { p: true, q: false, r: true } })).toEqual(['second'])
		expect(step('go', { params: { p: false, q: false, r: true } })).toEqual(['first'])
	})
	it('不知道的排在前面或給同一個結果時不確定，排在後面沒有關係', async () => {
		const { step } = await setup()
		expect(step('go', { params: { p: U, q: true, r: true } })).toEqual(['done ~ value_unknown(p)', 'first ~ value_unknown(p)'])
		// 後面的已經確定不通過：不會是成功。
		expect(step('go', { params: { p: U, q: false, r: true } })).toEqual(['first ~ value_unknown(p)', 'second ~ value_unknown(p)'])
		expect(step('go', { params: { p: false, q: U, r: U } })).toEqual(['first'])
		// 給同一個失敗的，一個確定不通過、一個不知道：只有那一個，但是不確定。
		expect(step('go', { params: { p: true, q: false, r: U } })).toEqual(['second ~ value_unknown(r)'])
	})
	it('只有文字的條件每一次都可能通過，也可能不通過', async () => {
		const { step } = await space(noun('p', BOOL), operation('go', [failure('first'), failure('second'), outcome('done')], ['p']), text('tmp:a', 'condition', 'second'), predicated('condition', 'tmp:b', 'go', 'first', yes(n('p'))))
		expect(step('go', { params: { p: true } })).toEqual(['done ~ outcome_undecided', 'second ~ outcome_undecided'])
		expect(step('go', { params: { p: false } })).toEqual(['first'])
	})
	it('好幾個成功結果，沒有表決定：每一個都可能', async () => {
		const { step } = await space(operation('go', [outcome('one'), outcome('two')]))
		expect(step('go')).toEqual(['one ~ outcome_undecided', 'two ~ outcome_undecided'])
	})
	it('拿沒有給的值去比是求不出，當成不知道', async () => {
		const { step } = await space(noun('x', { ...NUMBER, optional: true }), operation('go', [failure('low'), outcome('done')], ['x']), predicated('condition', 'tmp:a', 'go', 'low', cmp('gt', n('x'), int(3))))
		expect(step('go', { params: { x: null } })).toEqual(['done ~ value_unknown', 'low ~ value_unknown'])
	})
})

describe('決策表', () => {
	const numbers = [noun('x', { ...NUMBER, optional: true }), noun('y', NUMBER), noun('p', BOOL)]
	const outcomes = [failure('denied'), failure('late'), outcome('small'), outcome('large')]
	const go = operation('go', outcomes, ['x', 'y', 'p'])
	const at = (x: unknown, y: unknown = '0', p: unknown = true) => ({ params: { x, y, p } })

	it('照欄的順序看，前面的格子對不上時後面不看', async () => {
		const { step } = await space(...numbers, go, table('tmp:t', ['x', 'y'], [[{ x: { lte: '2' }, y: { lte: '2' } }, 'small'], [{ x: { lte: '2' }, y: { gt: '2' } }, 'denied'], [{ x: { gt: '2' } }, 'large']]))
		expect(step('go', at('1', '1'))).toEqual(['small'])
		expect(step('go', at('1', '3'))).toEqual(['denied'])
		expect(step('go', at('3', U))).toEqual(['large'])
		// 看到不知道的格子：每一列寫的都可能，已經對不上的也算。
		expect(step('go', at('1', U))).toEqual(['denied ~ value_unknown(y)', 'large ~ value_unknown(y)', 'small ~ value_unknown(y)'])
		// 格子比到「沒有」。
		expect(step('go', at(null, '1'))).toEqual(['denied ~ value_unknown', 'large ~ value_unknown', 'small ~ value_unknown'])
	})
	it('問有沒有值的格子是知道的', async () => {
		const { step } = await space(...numbers, go, table('tmp:t', ['x'], [[{ x: { absent: true } }, 'denied'], [{ x: { absent: false } }, 'small']]))
		expect(step('go', at(null))).toEqual(['denied'])
		expect(step('go', at('3'))).toEqual(['small'])
	})
	it('缺口：列寫出來的每一個結果都可能，只有一種也不確定；別的條件確定不通過也一樣', async () => {
		const one = await space(...numbers, go, table('tmp:t', ['x'], [[{ x: { lte: '2' } }, 'small']]))
		expect(one.step('go', at('3'))).toEqual(['small ~ outcome_undecided'])
		const guarded = await space(...numbers, go, table('tmp:t', ['x'], [[{ x: { lte: '2' } }, 'small'], [{ x: { gt: '5' } }, 'late']]), predicated('condition', 'tmp:a', 'go', 'denied', yes(n('p'))))
		expect(guarded.step('go', at('3', '0', false))).toEqual(['denied ~ outcome_undecided'])
		// 落在有寫的地方時，前面的失敗照舊是確定的。
		expect(guarded.step('go', at('1', '0', false))).toEqual(['denied'])
	})
	it('矛盾和不知道的，前面的失敗已經確定時仍然確定；後面的不確定', async () => {
		const overlapping = table('tmp:t', ['x'], [[{ x: { lte: '3' } }, 'late'], [{ x: { gte: '3' } }, 'small']])
		const { step } = await space(...numbers, go, overlapping, predicated('condition', 'tmp:a', 'go', 'denied', yes(n('p'))))
		expect(step('go', at('3', '0', false))).toEqual(['denied'])
		expect(step('go', at('3'))).toEqual(['late ~ outcome_undecided', 'small ~ outcome_undecided'])
		// `x` 可以沒有值，補成「沒有」時是缺口。
		expect(step('go', at(U, '0', false))).toEqual(['denied ~ value_unknown(x)'])
	})
	describe('不知道的值補成某些值會落在缺口時，前面的失敗也不確定（D574 (1)）', () => {
		const late = predicated('condition', 'tmp:late', 'go', 'late', yes(n('p')))
		const ends = [failure('early'), failure('late'), failure('deny'), outcome('ok')]
		const ask = operation('go', ends, ['m', 'x', 'y', 'p'])
		const nouns = [noun('m', BOOL), ...numbers]
		const given = (m: unknown, x: unknown = '0', y: unknown = '0', p = false) => ({ params: { m, x, y, p } })
		const OPEN = ['late ~ value_unknown(m)']

		it('少寫一列時不確定；寫滿時確定；知道的值落在有寫的地方也確定', async () => {
			const half = await space(...nouns, ask, late, table('tmp:t', ['m'], [[{ m: true }, 'ok']]))
			expect(half.step('go', given(U))).toEqual(OPEN)
			expect(half.step('go', given(true))).toEqual(['late'])
			expect(half.step('go', given(false))).toEqual(['late ~ outcome_undecided'])
			const full = await space(...nouns, ask, late, table('tmp:t', ['m'], [[{ m: true }, 'ok'], [{ m: false }, 'deny']]))
			expect(full.step('go', given(U))).toEqual(['late'])
			// 給得出更前面的失敗的表，寫滿也不確定。
			const front = await space(...nouns, ask, late, table('tmp:t', ['m'], [[{ m: true }, 'ok'], [{ m: false }, 'early']]))
			expect(front.step('go', given(U))).toEqual(['early', 'late'].map(item => `${item} ~ value_unknown(m)`))
		})
		it('缺口只在別的欄的某些值時，看那一欄現在的值', async () => {
			const { step } = await space(...nouns, ask, late, table('tmp:t', ['m', 'x'], [[{ m: true }, 'ok'], [{ m: false, x: { lte: '2' } }, 'deny'], [{ m: false, x: { gt: '3' } }, 'deny']]))
			expect(step('go', given(U, '1'))).toEqual(['late'])
			expect(step('go', given(U, '3'))).toEqual(OPEN)
			expect(step('go', given(U, U))).toEqual(['late ~ value_unknown(m x)'])
			expect(step('go', given(true, U))).toEqual(['late'])
		})
		it('選填的補成「沒有」也是一種；落在宣告不可能的組合裡和缺口一樣', async () => {
			const optional = noun('o', { type: 'integer', min: '0', max: '9', optional: true })
			const asks = operation('go', ends, ['o', 'p'])
			const rows: (readonly [Json, string])[] = [[{ o: { lte: '2' } }, 'ok'], [{ o: { gt: '2' } }, 'deny']]
			const without = await space(...nouns, optional, asks, late, table('tmp:t', ['o'], rows))
			expect(without.step('go', { params: { o: U, p: false } })).toEqual(['late ~ value_unknown(o)'])
			const all = [...rows, [{ o: { absent: true } }, 'deny']] as const
			const withIt = await space(...nouns, optional, asks, late, table('tmp:t', ['o'], all))
			expect(withIt.step('go', { params: { o: U, p: false } })).toEqual(['late'])
			const never = await space(...nouns, optional, asks, late, table('tmp:t', ['o'], all, { infeasible: [{ when: { o: '9' }, why: '不會發生。' }] }))
			expect(never.step('go', { params: { o: U, p: false } })).toEqual(['late ~ value_unknown(o)'])
		})
		it('讀 Lifecycle 的狀態、Predicate 和別張表的輸出也一樣', async () => {
			const big = rule('tmp:big', { expression: { predicates: { big: { predicate: cmp('gt', n('x'), int(3)) } } } })
			const level = rule('tmp:level', { decisionTable: { key: 'level', inputs: ['x'], outputs: [{ key: 'high', type: BOOL }], hitPolicy: 'unique', rules: [{ key: 'l', when: { x: { lte: '2' } }, then: { high: false } }, { key: 'h', when: { x: { gt: '2' } }, then: { high: true } }] } })
			for (const [column, cell, one, other] of [[{ lifecycleId: 'tmp:lamp' }, 'lamp', 'on', 'off'], ['big', 'big', true, false], ['level.high', 'level.high', true, false]] as const) {
				const asked = { params: { m: true, x: U, y: '0', p: false }, at: { lamp: U } } as const
				const half = await space(...nouns, lamp('lamp', SYSTEM), ask, late, big, level, table('tmp:t', [column], [[{ [cell]: one }, 'ok']]))
				expect(half.step('go', asked).map(line => line.split('(')[0])).toEqual(['late ~ value_unknown'])
				const full = await space(...nouns, lamp('lamp', SYSTEM), ask, late, big, level, table('tmp:t', [column], [[{ [cell]: one }, 'ok'], [{ [cell]: other }, 'deny']]))
				expect(full.step('go', asked)).toEqual(['late'])
			}
		})
		it('和把每一種補法都走一次的答案相同', async () => {
			const kind = noun('k', { type: 'enum', values: ['A', 'B', 'C'] })
			const small = [noun('i', { type: 'integer', min: '0', max: '4' }), noun('j', { type: 'integer', min: '0', max: '4', optional: true })]
			const domains: Readonly<Record<string, readonly unknown[]>> = { m: [true, false], k: ['A', 'B', 'C'], i: ['0', '1', '2', '3', '4'], j: ['0', '1', '2', '3', '4', null] }
			const columns = Object.keys(domains)
			const counts = { certain: 0, open: 0 }
			for (let seed = 1; seed <= 24; seed++) {
				const { n: below, chance, pick } = rng(seed)
				const bound = () => ({ [pick(['lt', 'lte', 'gt', 'gte'])]: String(below(5)) })
				const cell = (column: string): unknown => column === 'm' ? chance(0.5) : column === 'k' ? pick([['A', 'B'], 'C', 'A', ['B', 'C']]) : column === 'j' && chance(0.3) ? { absent: chance(0.6) } : chance(0.3) ? [String(below(5)), bound()] : bound()
				const when = (share: number) => Object.fromEntries(columns.filter(() => chance(share)).map(column => [column, cell(column)]))
				const rows = Array.from({ length: 2 + below(5) }, () => [when(0.4), pick(['ok', 'deny'])] as const)
				const infeasible = chance(0.2) ? { infeasible: [{ when: { m: true, ...when(0.5) }, why: '不會發生。' }] } : {}
				const { step } = await space(noun('m', BOOL), noun('p', BOOL), kind, ...small, operation('go', ends, [...columns, 'p']), late, table('tmp:t', columns, rows, { hitPolicy: 'first', ...infeasible }))
				for (let round = 0; round < 12; round++) {
					const params = Object.fromEntries(columns.map(column => [column, chance(0.5) ? U : pick(domains[column]!)]))
					const filled = columns.reduce<readonly Json[]>((all, column) => params[column] === U ? all.flatMap(item => domains[column]!.map(value => ({ ...item, [column]: value }))) : all, [params])
					const certain = filled.every(item => step('go', { params: { ...item, p: false } })[0] === 'late')
					expect([seed, round, params, step('go', { params: { ...params, p: false } })[0] === 'late']).toEqual([seed, round, params, certain])
					counts[certain ? 'certain' : 'open']++
				}
			}
			expect(Math.min(counts.certain, counts.open)).toBeGreaterThan(25)
		}, 120_000)
	})
	it('好幾張表：給的不同時每一個都可能；有一張沒有答案時，它寫過的都可能', async () => {
		const two = await space(...numbers, go, table('tmp:t', ['x'], [[{ x: { lte: '2' } }, 'small'], [{ x: { gt: '2' } }, 'large']]), table('tmp:s', ['y'], [[{ y: { lte: '2' } }, 'small'], [{ y: { gt: '2' } }, 'large']]))
		expect(two.step('go', at('1', '1'))).toEqual(['small'])
		expect(two.step('go', at('1', '3'))).toEqual(['large ~ outcome_undecided', 'small ~ outcome_undecided'])
		// 17 §1.5 的例子：A 給 small；B 落在缺口，寫過 small、large、denied。
		const gap = await space(...numbers, go, table('tmp:t', ['x'], [[{ x: { lte: '2' } }, 'small'], [{ x: { gt: '2' } }, 'large']]), table('tmp:s', ['y'], [[{ y: { lt: '0' } }, 'small'], [{ y: { gt: '9' } }, 'large'], [{ y: '5' }, 'denied']]))
		expect(gap.step('go', at('1', '1'))).toEqual(['denied ~ outcome_undecided', 'large ~ outcome_undecided', 'small ~ outcome_undecided'])
	})
	it('deny-overrides：對得上的列有一列拒絕就是拒絕；不知道的格子照樣不確定', async () => {
		const { step } = await space(...numbers, go, table('tmp:t', ['x', 'y'], [[{ x: { lte: '5' } }, 'small'], [{ y: { gt: '2' } }, 'denied'], [{ x: { lte: '1' } }, 'late']], { hitPolicy: 'deny-overrides', deny: { output: 'result', values: ['denied', 'late'] } }))
		expect(step('go', at('3', '1'))).toEqual(['small'])
		expect(step('go', at('3', '3'))).toEqual(['denied'])
		expect(step('go', at('9', '3'))).toEqual(['denied'])
		// 兩種拒絕都對得上是矛盾；都對不上是缺口。
		expect(step('go', at('1', '3'))).toEqual(['denied', 'late', 'small'].map(item => `${item} ~ outcome_undecided`))
		expect(step('go', at('9', '1'))).toEqual(['denied', 'late', 'small'].map(item => `${item} ~ outcome_undecided`))
		expect(step('go', at('3', U))).toEqual(['denied', 'late', 'small'].map(item => `${item} ~ value_unknown(y)`))
	})
	it('infeasible：落在裡面和缺口一樣，不管有沒有一列對得上；看不出來也一樣', async () => {
		const { step } = await space(...numbers, go, table('tmp:t', ['x', 'y'], [[{ x: { lte: '5' } }, 'small'], [{ x: { gt: '5' } }, 'large']], { infeasible: [{ when: { x: { gt: '5' }, y: { gt: '5' } }, why: '不會發生。' }] }), predicated('condition', 'tmp:a', 'go', 'denied', yes(n('p'))))
		expect(step('go', at('9', '1'))).toEqual(['large'])
		expect(step('go', at('9', '9'))).toEqual(['large ~ outcome_undecided', 'small ~ outcome_undecided'])
		expect(step('go', at('9', '9', false))).toEqual(['denied ~ outcome_undecided'])
		expect(step('go', at('9', U))).toEqual(['large ~ value_unknown(y)', 'small ~ value_unknown(y)'])
		// 前面的格子已經對不上，不看 `y`。
		expect(step('go', at('1', U))).toEqual(['small'])
	})
	it('一張表的輸出接到另一張：前一張沒有答案，後一張就不知道', async () => {
		const first = rule('tmp:first', { decisionTable: { key: 'first', inputs: ['x'], outputs: [{ key: 'o', type: NUMBER }], hitPolicy: 'unique', rules: [{ key: 'l', when: { x: { lte: '2' } }, then: { o: '1' } }, { key: 'h', when: { x: { gt: '5' } }, then: { o: '2' } }] } })
		const second = rule('tmp:second', { decisionTable: { key: 'second', inputs: ['first.o', 'y'], outputs: [{ key: 'ok', type: BOOL }], hitPolicy: 'first', rules: [{ key: 'one', when: { 'first.o': '1' }, then: { ok: true } }, { key: 'rest', then: { ok: false } }] } })
		const { step } = await space(...numbers, go, first, second, table('tmp:t', ['second.ok'], [[{ 'second.ok': true }, 'small'], [{ 'second.ok': false }, 'denied']]))
		expect(step('go', at('1'))).toEqual(['small'])
		expect(step('go', at('9'))).toEqual(['denied'])
		expect(step('go', at('3')).map(line => line.split(' ~ ')[0])).toEqual(['denied', 'small'])
		expect(step('go', at(U))).toEqual(['denied ~ value_unknown(x)', 'small ~ value_unknown(x)'])
	})
	it('只看適用這個操作的列', async () => {
		const other = operation('other', [failure('no'), outcome('fine')], ['x'])
		const shared = rule('tmp:t', {
			anchors: [{ operationId: 'go', kind: 'condition' }, { operationId: 'other', kind: 'condition' }],
			decisionTable: { key: 't', inputs: [{ operation: true }, 'x'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
				{ key: 'a', when: { operation: 'go', x: { lte: '2' } }, then: { result: 'small' } },
				{ key: 'b', when: { operation: 'other', x: { lte: '2' } }, then: { result: 'fine' } },
				{ key: 'c', when: { operation: 'other', x: { gt: '2' } }, then: { result: 'no' } },
			] },
		})
		const { step } = await space(...numbers, go, other, shared)
		expect(step('other', { params: { x: '3' } })).toEqual(['no'])
		expect(step('go', at('3'))).toEqual(['small ~ outcome_undecided'])
		// 不知道的格子也只列適用的列寫的。
		expect(step('go', at(U))).toEqual(['small ~ value_unknown(x)'])
		expect(step('other', { params: { x: U } })).toEqual(['fine ~ value_unknown(x)', 'no ~ value_unknown(x)'])
	})
	it('輸入可以是公式、另一張表的輸出和 Lifecycle 的狀態', async () => {
		const level = rule('tmp:level', { decisionTable: { key: 'level', inputs: ['x'], outputs: [{ key: 'high', type: BOOL }], hitPolicy: 'unique', rules: [{ key: 'l', when: { x: { lte: '2' } }, then: { high: false } }, { key: 'h', when: { x: { gt: '2' } }, then: { high: true } }] } })
		const sum = rule('tmp:sum', { expression: { formulas: { sum: { type: NUMBER, expression: cmp('add', n('x'), n('y')) } } } })
		const { step } = await space(...numbers, lamp('lamp', SYSTEM), go, level, sum, table('tmp:t', ['level.high', 'sum', { lifecycleId: 'tmp:lamp' }], [[{ 'level.high': true }, 'denied'], [{ 'level.high': false, sum: { gt: '5' } }, 'late'], [{ 'level.high': false, sum: { lte: '5' }, lamp: 'on' }, 'small'], [{ 'level.high': false, sum: { lte: '5' }, lamp: 'off' }, 'large']]))
		expect(step('go', { ...at('3', '0'), at: { lamp: 0 } })).toEqual(['denied'])
		expect(step('go', { ...at('1', '9'), at: { lamp: 0 } })).toEqual(['late'])
		expect(step('go', { ...at('1', '1'), at: { lamp: 1 } })).toEqual(['small'])
		expect(step('go', { ...at('1', '1'), at: { lamp: 0 } })).toEqual(['large'])
		expect(step('go', { ...at('1', '1'), at: { lamp: U } })).toEqual(['denied', 'large', 'late', 'small'].map(item => `${item} ~ value_unknown(lamp)`))
	})
})

describe('事件不可用就換掉', () => {
	const on = (whenUnavailable?: string, event = 'turnOn', lifecycleId = 'tmp:lamp') => ({ lifecycleId, event, ...(whenUnavailable ? { whenUnavailable } : {}) })
	it('換成 whenUnavailable，換成的結果再照一樣的規則看', async () => {
		const { step } = await space(lamp('lamp', SYSTEM), operation('go', [failure('refused'), failure('again', { events: [on('refused')] }), outcome('done', { events: [on('again')] })]))
		expect(step('go', { at: { lamp: 0 } })).toEqual(['done lamp=1'])
		expect(step('go', { at: { lamp: 1 } })).toEqual(['refused'])
		expect(step('go', { at: { lamp: U } })).toEqual(['again lamp=? ~ value_unknown(lamp)', 'done lamp=? ~ value_unknown(lamp)', 'refused ~ value_unknown(lamp)'])
	})
	it('沒寫 whenUnavailable 或繞圈，不知道會變成什麼', async () => {
		const { step } = await space(lamp('lamp', SYSTEM), operation('go', [outcome('done', { events: [on()] })]), operation('loop', [failure('here', { events: [on('there')] }), failure('there', { events: [on('here')] }), outcome('done', { events: [on('here')] })]))
		expect(step('go', { at: { lamp: 1 } })).toEqual(['lost done unavailable_unhandled(lamp)'])
		expect(step('loop', { at: { lamp: 1 } })).toEqual(['lost here unavailable_unhandled'])
	})
	it('同一份依序走，不同份各自看；取順序最前面的替代', async () => {
		const { step } = await space(lamp('lamp', SYSTEM), lamp('other', SYSTEM), operation('go', [failure('first'), failure('second'), outcome('done', { events: [on('second'), on('first', 'turnOff'), on('first', 'turnOn', 'tmp:other')] })]))
		expect(step('go', { at: { lamp: 0, other: 0 } })).toEqual(['done lamp=0 other=1'])
		expect(step('go', { at: { lamp: 1, other: 0 } })).toEqual(['second'])
		expect(step('go', { at: { lamp: 1, other: 1 } })).toEqual(['first'])
	})
})

describe('要建立的主體已經有了', () => {
	const make = (extra: Json, events: Json = {}) => [noun('acc', TEXT), noun('open', BOOL), lamp('account', { per: { nounId: 'acc' } }), lamp('signup', SYSTEM), operation('go', [failure('closed'), failure('taken'), outcome('done', { creates: 'tmp:account', ...extra, ...events })], ['acc', 'open']), predicated('condition', 'tmp:a', 'go', 'closed', yes(n('open')))]
	const params = { acc: 'A', open: true }
	it('還沒有就建立；有了就換成 whenExists，什麼都不做；不知道時兩種都可能', async () => {
		const { step } = await space(...make({ whenExists: 'taken', events: [{ lifecycleId: 'tmp:account', event: 'turnOn' }] }))
		expect(step('go', { params, exists: () => false })).toEqual(['done account=1 new:account'])
		expect(step('go', { params, exists: () => true })).toEqual(['taken'])
		expect(step('go', { params, exists: () => 'unknown' })).toEqual(['done account=1 new:account ~ value_unknown(acc)', 'taken ~ value_unknown(acc)'])
		// 條件先看。
		expect(step('go', { params: { ...params, open: false }, exists: () => true })).toEqual(['closed'])
	})
	it('沒寫 whenExists，不知道會變成什麼', async () => {
		const { step } = await space(...make({}))
		expect(step('go', { params, exists: () => true })).toEqual(['lost done exists_unhandled'])
	})
	it('事件不可用先換：關了就是 closed，不管有沒有', async () => {
		const { step } = await space(...make({ whenExists: 'taken' }, { events: [{ lifecycleId: 'tmp:signup', event: 'turnOn', whenUnavailable: 'closed' }] }))
		expect(step('go', { params, at: { signup: 1 }, exists: () => true })).toEqual(['closed'])
		expect(step('go', { params, at: { signup: 0 }, exists: () => true })).toEqual(['taken'])
	})
	it('由挑的值指出來：先挑再看，換掉後挑的值不留下', async () => {
		const { step } = await space(noun('acc', TEXT), lamp('account', { per: { nounId: 'acc' } }), operation('go', [failure('taken'), outcome('done', { creates: 'tmp:account', whenExists: 'taken', choices: ['acc'] })]))
		expect(step('go', { picks: { done: [{ acc: 'A' }, { acc: 'B' }] }, exists: value => value === 'A' })).toEqual(['done pick:acc=B new:account', 'taken'])
	})
	it('沒有用名詞指出來的，每次都是新的一個', async () => {
		const { step } = await space(lamp('order'), operation('go', [outcome('done', { creates: 'tmp:order' })]))
		expect(step('go')).toEqual(['done new:order'])
	})
})

describe('外部決定的結果', () => {
	it('選到成功時確定，選到失敗時只是可能', async () => {
		const { step } = await space(noun('p', BOOL), operation('go', [failure('refused'), failure('broken', { source: 'environment' }), outcome('done')], ['p']), predicated('condition', 'tmp:a', 'go', 'refused', yes(n('p'))))
		expect(step('go', { params: { p: true } })).toEqual(['broken', 'done'])
		expect(step('go', { params: { p: false } })).toEqual(['broken ~ external_after_failed_condition', 'refused'])
		expect(step('go', { params: { p: U } })).toEqual(['broken ~ value_unknown(p)', 'done ~ value_unknown(p)', 'refused ~ value_unknown(p)'])
	})
	it('看的是換掉之後的，外部的結果自己也照樣換', async () => {
		const event = (whenUnavailable: string) => ({ events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable }] })
		const { step } = await space(lamp('lamp', SYSTEM), operation('go', [failure('refused'), failure('broken', { source: 'environment' }), failure('stuck', { source: 'environment', ...event('refused') }), outcome('done', event('refused'))]))
		expect(step('go', { at: { lamp: 0 } })).toEqual(['broken', 'done lamp=1', 'stuck lamp=1'])
		expect(step('go', { at: { lamp: 1 } })).toEqual(['broken ~ external_after_failed_condition', 'refused'])
	})
	it('做完之後不合型別，不影響外部的結果確不確定', async () => {
		const { step } = await space(noun('x', { type: 'integer', max: '3' }, { initial: '0', ...SYSTEM }), operation('go', [failure('broken', { source: 'environment' }), outcome('done', { changes: ['x'] })]), effect('tmp:e', 'go', 'done', { x: cmp('add', n('x'), int(1)) }))
		expect(step('go', { now: { x: '3' } })).toEqual(['broken', 'lost done value_out_of_type(x)'])
	})
})

describe('指出主體的參數沒有給', () => {
	const setup = () => space(
		noun('acc', { ...TEXT, optional: true }), noun('p', BOOL), noun('cnt', NUMBER, { initial: '0', per: { nounId: 'acc' } }),
		operation('go', [failure('missing'), failure('many'), outcome('done', { changes: ['cnt'] })], ['acc', 'p']),
		predicated('condition', 'tmp:a', 'go', 'missing', yes(n('p'))),
		predicated('condition', 'tmp:b', 'go', 'many', cmp('lt', n('cnt'), int(3))),
		effect('tmp:e', 'go', 'done', { cnt: int(1) }),
	)
	it('讀到它的資料是不知道；最後的結果改它時，不知道會變成什麼；沒有用到時照舊確定', async () => {
		const { step } = await setup()
		expect(step('go', { params: { acc: 'A', p: true }, now: { cnt: '0' } })).toEqual(['done cnt=1'])
		expect(step('go', { params: { acc: null, p: false }, now: { cnt: '0' } })).toEqual(['missing'])
		expect(step('go', { params: { acc: null, p: true }, now: { cnt: '0' } })).toEqual(['lost done subject_not_given(acc) ~ subject_not_given(acc)', 'many ~ subject_not_given(acc)'])
	})
	it('不知道有沒有給：讀到它的資料是不知道，改它時可能沒有這個主體，都不確定', async () => {
		const { step } = await setup()
		expect(step('go', { params: { acc: U, p: true }, now: { cnt: '0' } })).toEqual(['done cnt=1 ~ value_unknown(acc)', 'lost done subject_not_given(acc) ~ value_unknown(acc)', 'many ~ value_unknown(acc)'])
		expect(step('go', { params: { acc: U, p: false }, now: { cnt: '0' } })).toEqual(['missing'])
		// 沒有條件讀它，只有最後的結果改它、觸發它的事件。
		const plain = await space(noun('acc', { ...TEXT, optional: true }), lamp('door', { per: { nounId: 'acc' } }), operation('go', [failure('stuck'), outcome('done', { events: [{ lifecycleId: 'tmp:door', event: 'turnOn', whenUnavailable: 'stuck' }] })], ['acc']))
		expect(plain.step('go', { params: { acc: 'A' }, at: { door: 0 } })).toEqual(['done door=1'])
		expect(plain.step('go', { params: { acc: U }, at: { door: 0 } })).toEqual(['done door=? ~ value_unknown(acc)', 'lost done subject_not_given(acc) ~ value_unknown(acc)', 'stuck ~ value_unknown(acc)'])
	})
})

describe('看不出碰到的是哪一對主體', () => {
	it('每一種可能都不確定', async () => {
		const { step } = await space(lamp('order'), lamp('car'), operation('go', [outcome('done', { events: [{ lifecycleId: 'tmp:order', event: 'turnOn' }, { lifecycleId: 'tmp:car', event: 'turnOn' }] })]))
		expect(step('go', { at: { order: 0, car: 0 } })).toEqual(['done order=1 car=1 ~ subject_unclear'])
	})
})
