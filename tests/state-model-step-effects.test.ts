import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, predicated, rule, TEXT, yes } from './support/state-model'
import { stepSpace, U } from './support/state-step'

// 做完之後的資料（17 §1.4 第 6 點、§1.5；D570）：挑值、`effect`、不合型別和不知道的。答案照 17 章手推。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const space = (...operations: readonly SemanticOperation[]) => stepSpace(cleanup, operations)
const BOOL = { type: 'boolean' }
const NUMBER = { type: 'integer' }
const SMALL = { type: 'integer', min: '0', max: '3' }
const SYSTEM = { per: 'system' }
const n = (key: string): Json => ({ noun: key })
const f = (key: string): Json => ({ field: key })
const add = (left: unknown, right: unknown = int(1)) => cmp('add', left, right)
const number = (key: string, type: Json = NUMBER) => noun(key, type, { initial: '0', ...SYSTEM })
/** 只有一個結果 `done` 的 `go`；`sets` 每一個是一條 Rule。 */
const go = (sets: readonly Json[], params: readonly string[] = [], extra: Json = {}) => [
	operation('go', [outcome('done', { changes: [...new Set(sets.flatMap(set => Object.keys(set)))], ...extra })], params),
	...sets.map((set, index) => effect(`tmp:e${index}`, 'go', 'done', set)),
]

describe('effect 用操作之前的值算，一次寫入', () => {
	it('互換、參數蓋過存下來的、沒有列的不變', async () => {
		const { step } = await space(number('x'), number('y'), number('level'), ...go([{ x: n('y'), y: n('x'), level: n('level') }], ['level']))
		expect(step('go', { now: { x: '1', y: '2', level: '3' }, params: { level: '5' } })).toEqual(['done level=5 x=2 y=1'])
	})
	it('讀得到操作之前的 Lifecycle 狀態', async () => {
		const { step } = await space(lamp('lamp', SYSTEM), noun('was', BOOL, { initial: false, ...SYSTEM }), ...go([{ was: { op: 'if', condition: { state: { lifecycleId: 'tmp:lamp' }, in: ['on'] }, then: lit('boolean', true), else: lit('boolean', false) } }], [], { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn' }] }))
		expect(step('go', { at: { lamp: 0 } })).toEqual(['done was=false lamp=1'])
	})
	it('只看給的名詞：其他的改成什麼不算', async () => {
		const { step } = await space(number('x'), number('n', SMALL), ...go([{ x: add(n('x')), n: add(n('n')) }]))
		expect(step('go', { now: { x: '1', n: '3' } })).toEqual(['lost done value_out_of_type(n)'])
		expect(step('go', { now: { x: '1' }, nouns: ['x'] })).toEqual(['done x=2'])
	})
})

describe('不知道的值', () => {
	it('沒有 effect 的是型別裡的任何一個值，不影響確不確定', async () => {
		const { step } = await space(number('x', SMALL), operation('go', [outcome('done', { changes: ['x'] })]))
		expect(step('go', { now: { x: '1' } })).toEqual(['done x=?'])
	})
	it('一定合型別的只有那個名詞不知道；看不出來的另外多一步，兩步都不確定', async () => {
		const { step } = await space(noun('q', NUMBER), number('total'), ...go([{ total: add(n('total'), n('q')) }], ['q']))
		expect(step('go', { now: { total: '1' }, params: { q: U } })).toEqual(['done total=?'])
		// 17 §1.5 的例子：`n` 是 0 到 3，另外把 `on` 設成 true。
		const bounded = await space(noun('q', NUMBER), number('n', SMALL), noun('on', BOOL, { initial: true, ...SYSTEM }), ...go([{ n: add(n('n'), n('q')), on: lit('boolean', true) }], ['q']))
		expect(bounded.step('go', { now: { n: '1', on: true }, params: { q: U } })).toEqual(['done n=? on=true ~ value_out_of_type(n), value_unknown(n q)', 'lost done value_out_of_type(n), value_unknown(n q) ~ value_out_of_type(n), value_unknown(n q)'])
		expect(bounded.step('go', { now: { n: '1', on: true }, params: { q: '1' } })).toEqual(['done n=2 on=true'])
	})
	it('求不出的當成不知道；該有值卻沒有是不合型別', async () => {
		const nouns = [noun('maybe', { ...NUMBER, optional: true }), number('x')]
		const computed = await space(...nouns, ...go([{ x: add(n('maybe')) }], ['maybe']))
		expect(computed.step('go', { now: { x: '1' }, params: { maybe: null } })).toEqual(['done x=?'])
		const copied = await space(...nouns, ...go([{ x: n('maybe') }], ['maybe']))
		expect(copied.step('go', { now: { x: '1' }, params: { maybe: null } })).toEqual(['lost done value_out_of_type(x)'])
	})
	it('record 有一格不知道時整個不知道', async () => {
		const box = noun('box', { type: 'record', fields: [field('a', NUMBER), field('b', NUMBER)] }, { initial: { a: '0', b: '0' }, ...SYSTEM })
		const { step } = await space(noun('q', NUMBER), box, ...go([{ box: { record: { a: n('q'), b: int(1) } } }], ['q']))
		expect(step('go', { params: { q: '2' } })).toEqual(['done box={a:2 b:1}'])
		expect(step('go', { params: { q: U } })[0]).toMatch(/^done box=\?/u)
	})
})

describe('好幾個 effect 改同一個名詞', () => {
	it('算出來相同就用那個值，不同或比不出來是不知道，不算確定', async () => {
		const { step } = await space(number('x'), ...go([{ x: add(n('x')) }, { x: int(1) }]))
		expect(step('go', { now: { x: '0' } })).toEqual(['done x=1'])
		expect(step('go', { now: { x: '1' } })).toEqual(['done x=? ~ effect_conflict(x)'])
		expect(step('go', { now: { x: U } })).toEqual(['done x=? ~ effect_conflict(x), value_unknown(x)'])
	})
	it('不同而且看不出一定合型別時，另外多一步；相同時照那個值看', async () => {
		const { step } = await space(number('x', SMALL), ...go([{ x: add(n('x')) }, { x: add(int(1), n('x')) }]), operation('two', [outcome('ok', { changes: ['x'] })]), effect('tmp:a', 'two', 'ok', { x: add(n('x')) }), effect('tmp:b', 'two', 'ok', { x: int(1) }))
		expect(step('go', { now: { x: '1' } })).toEqual(['done x=2'])
		expect(step('go', { now: { x: '3' } })).toEqual(['lost done value_out_of_type(x)'])
		expect(step('two', { now: { x: '1' } })).toEqual(['lost ok value_out_of_type(x) ~ effect_conflict(x), value_out_of_type(x)', 'ok x=? ~ effect_conflict(x), value_out_of_type(x)'])
	})

	const rows = noun('rows', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('a', NUMBER), field('b', NUMBER)] }, { initial: [], ...SYSTEM })
	const now = { rows: [{ id: 'x', a: '1', b: '1' }, { id: 'y', a: '2', b: '2' }] }
	it('清單：移除取聯集，新增都加，改不同欄位合得起來', async () => {
		const { step } = await space(rows, noun('newId', TEXT), ...go([
			{ rows: { edit: { remove: { where: cmp('eq', f('id'), lit('text', 'x')) }, add: [{ record: { id: n('newId'), a: int(0), b: int(0) } }] } } },
			{ rows: { edit: { remove: { where: cmp('eq', f('a'), int(9)) } } } },
		], ['newId']))
		expect(step('go', { now, params: { newId: 'z' } })).toEqual(['done rows=[{id:y a:2 b:2}{id:z a:0 b:0}]'])
		const fields = await space(rows, ...go([{ rows: { op: 'map', set: { a: add(f('a')) } } }, { rows: { op: 'map', set: { b: int(0) } } }]))
		expect(fields.step('go', { now })).toEqual(['done rows=[{id:x a:2 b:0}{id:y a:3 b:0}]'])
	})
	it('清單：改同一格不同，或一個移除、一個改到，不知道', async () => {
		const same = await space(rows, ...go([{ rows: { op: 'map', set: { a: add(f('a')) } } }, { rows: { op: 'map', set: { a: int(2) } } }]))
		expect(same.step('go', { now: { rows: [now.rows[0]] } })).toEqual(['done rows=[{id:x a:2 b:1}]'])
		expect(same.step('go', { now })).toEqual(['done rows=? ~ effect_conflict(rows)'])
		const removed = await space(rows, ...go([{ rows: { edit: { remove: { where: cmp('eq', f('id'), lit('text', 'x')) } } } }, { rows: { op: 'map', set: { a: int(2) } } }]))
		expect(removed.step('go', { now })).toEqual(['done rows=? ~ effect_conflict(rows)'])
	})
	it('一個整份換掉、一個逐筆改是規格寫錯，不往下走', async () => {
		const whole = rule('tmp:kept', { expression: { formulas: { kept: { type: { type: 'list', identity: 'id', fields: [field('id', TEXT), field('a', NUMBER), field('b', NUMBER)] }, expression: { op: 'collect', list: 'rows', where: cmp('gt', f('a'), int(1)) } } } } })
		const { step } = await space(rows, whole, ...go([{ rows: { formula: 'kept' } }, { rows: { op: 'map', set: { a: int(2) } } }]))
		expect(step('go', { now })).toEqual(['lost done spec_invalid'])
	})
})

describe('清單和 ref', () => {
	const people = noun('people', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('age', { ...SMALL, optional: true })] }, { initial: [], ...SYSTEM })
	const lead = noun('leads', { type: 'list', fields: [field('of', { type: 'ref', list: 'people' })] }, { initial: [], ...SYSTEM })
	const who = noun('who', TEXT)
	const useLeads = [operation('drop', [outcome('dropped', { changes: ['leads'] })]), effect('tmp:dropAll', 'drop', 'dropped', { leads: { edit: { remove: { where: cmp('eq', int(1), int(1)) } } } })]
	const two = [{ id: 'a', age: '1' }, { id: 'b' }]

	it('算不出的只有那一筆的那一格', async () => {
		const { step } = await space(people, ...go([{ people: { op: 'map', set: { age: { op: 'min', args: [int(3), { op: 'max', args: [int(0), add(f('age'))] }] } } } }]))
		expect(step('go', { now: { people: two } })).toEqual(['done people=[{id:a age:2}{id:b age:?}]'])
	})
	it('原本就不知道、這次沒有改到的格子不多一步', async () => {
		const { step } = await space(people, who, ...go([{ people: { edit: { add: [{ record: { id: n('who'), age: int(1) } }] } } }], ['who']))
		expect(step('go', { now: { people: [{ id: 'a', age: U }] }, params: { who: 'c' } })).toEqual(['done people=[{id:a age:?}{id:c age:1}]'])
	})
	it('識別值重複是不合型別', async () => {
		const { step } = await space(people, who, ...go([{ people: { edit: { add: [{ record: { id: n('who') } }] } } }], ['who']))
		expect(step('go', { now: { people: two }, params: { who: 'b' } })).toEqual(['lost done value_out_of_type(people)'])
		const renamed = await space(people, who, ...go([{ people: { op: 'map', set: { id: n('who') } } }], ['who']))
		expect(renamed.step('go', { now: { people: two }, params: { who: 'c' } })).toEqual(['lost done value_out_of_type(people)'])
		expect(renamed.step('go', { now: { people: [two[0]] }, params: { who: 'c' } })).toEqual(['done people=[{id:c age:1}]'])
	})
	it('移除之後存下來的 ref 指不到，是不合型別', async () => {
		const { step } = await space(people, lead, who, ...useLeads, ...go([{ people: { edit: { remove: { where: cmp('eq', f('id'), n('who')) } } } }], ['who']))
		expect(step('go', { now: { people: two, leads: [{ of: 'a' }] }, params: { who: 'b' } })).toEqual(['done people=[{id:a age:1}]'])
		expect(step('go', { now: { people: two, leads: [{ of: 'a' }] }, params: { who: 'a' } })).toEqual(['lost done value_out_of_type(leads)'])
		// 不知道移除的是誰、或不知道指到誰：可能指不到。
		expect(step('go', { now: { people: two, leads: [{ of: 'a' }] }, params: { who: U } }).map(line => line.split(' ~ ')[0])).toEqual(['done people=?', 'lost done value_out_of_type(leads)'])
		expect(step('go', { now: { people: two, leads: [{ of: U }] }, params: { who: 'b' } }).map(line => line.split(' ~ ')[0])).toEqual(['done people=[{id:a age:1}]', 'lost done value_out_of_type(leads)'])
		// 一筆都沒有指的時候沒有關係。
		expect(step('go', { now: { people: two, leads: [] }, params: { who: 'a' } })).toEqual(['done people=[{id:b}]'])
	})
	it('新增的 ref 指到不存在的一筆；同一次一起新增的算存在', async () => {
		const both = await space(people, lead, who, ...useLeads, ...go([{ people: { edit: { add: [{ record: { id: n('who') } }] } }, leads: { edit: { add: [{ record: { of: n('who') } }] } } }], ['who']))
		expect(both.step('go', { now: { people: two, leads: [] }, params: { who: 'c' } })).toEqual(['done leads=[{of:c}] people=[{id:a age:1}{id:b}{id:c}]'])
		const alone = await space(people, lead, who, ...useLeads, ...go([{ leads: { edit: { add: [{ record: { of: n('who') } }] } } }], ['who']))
		expect(alone.step('go', { now: { people: two, leads: [] }, params: { who: 'c' } })).toEqual(['lost done value_out_of_type(leads)'])
	})
	const clear = operation('clear', [outcome('done', { changes: ['people'] })])
	const MAYBE_LEADS = 'effect_missing(people), value_out_of_type(leads)'
	it('清單沒寫 effect 時，指到它的 ref 可能指不到；一筆都沒有指就沒有關係（D573 (1)）', async () => {
		const { step } = await space(people, lead, ...useLeads, clear)
		expect(step('clear', { now: { people: two, leads: [{ of: 'a' }] } })).toEqual([`done people=? ~ ${MAYBE_LEADS}`, `lost done ${MAYBE_LEADS} ~ ${MAYBE_LEADS}`])
		expect(step('clear', { now: { people: two, leads: [] } })).toEqual(['done people=?'])
		// 沒有要看 `leads` 時不算。
		expect(step('clear', { now: { people: two, leads: [{ of: 'a' }] }, nouns: ['people'] })).toEqual(['done people=?'])
	})
	it('自己也沒寫 effect 的不看', async () => {
		const { step } = await space(people, lead, operation('both', [outcome('done', { changes: ['people', 'leads'] })]))
		expect(step('both', { now: { people: two, leads: [{ of: 'a' }] } })).toEqual(['done leads=? people=?'])
	})

	describe('ref 屬於某一種主體（D573 (2)）', () => {
		const crew = noun('crew', { type: 'list', fields: [field('of', { type: 'ref', list: 'people' })] }, { initial: [], per: { lifecycleId: 'tmp:car' } })
		const trips = noun('trips', NUMBER, { initial: '0', per: { lifecycleId: 'tmp:car' } })
		const EMPTY = { edit: { remove: { where: cmp('eq', int(1), int(1)) } } }
		const useCrew = [operation('dismiss', [outcome('dismissed', { changes: ['crew'] })]), effect('tmp:dismissAll', 'dismiss', 'dismissed', { crew: EMPTY })]
		/** 一輛車的人。 */
		const of = (...ids: readonly string[]) => ids.map(id => ({ of: id }))
		const cars = (set: Json, ...more: readonly SemanticOperation[]) => space(noun('plate', TEXT), lamp('car', { per: { nounId: 'plate' } }), people, crew, trips, who, ...useCrew, ...go([set], ['who', 'plate']), ...more)
		const fire = { people: { edit: { remove: { where: cmp('eq', f('id'), n('who')) } } } }
		const now = { people: two, crew: of('b'), trips: '0' }
		const LEFT = 'people=[{id:b}]'
		const LOST = 'lost done value_out_of_type(crew)'
		const maybe = (done: string) => [`${done} ~ value_out_of_type(crew)`, `${LOST} ~ value_out_of_type(crew)`].sort()

		it('沒有全部放進來時一律多算一步；全部都放了就照它們的值看', async () => {
			const { step } = await cars({ ...fire, trips: add(n('trips')) })
			const done = `done ${LEFT} trips=1`
			expect(step('go', { now, params: { who: 'a', plate: 'P' } })).toEqual(maybe(done))
			expect(step('go', { now, params: { who: 'a', plate: 'P' }, all: { crew: { P: of('b'), Q: of('b'), R: [] } } })).toEqual([done])
			expect(step('go', { now, params: { who: 'a', plate: 'P' }, all: { crew: { P: of('b') } } })).toEqual([done])
			expect(step('go', { now, params: { who: 'a', plate: 'P' }, all: { crew: { P: of('b'), Q: of('b', 'a') } } })).toEqual([LOST])
			expect(step('go', { now, params: { who: 'a', plate: 'P' }, all: { crew: { P: of('b'), Q: U } } })).toEqual(maybe(done))
			// 自己指到的不見了，別輛怎樣都一樣。
			expect(step('go', { now: { ...now, crew: of('a') }, params: { who: 'a', plate: 'P' } })).toEqual([LOST])
		})
		it('沒有碰到這種主體的操作，看的是每一個', async () => {
			const { step } = await cars(fire)
			expect(step('go', { now: { people: two }, params: { who: 'a' } })).toEqual(maybe(`done ${LEFT}`))
			expect(step('go', { now: { people: two }, params: { who: 'a' }, all: { crew: { P: of('b'), Q: of('b') } } })).toEqual([`done ${LEFT}`])
			expect(step('go', { now: { people: two }, params: { who: 'a' }, all: { crew: { P: of('b'), Q: of('b', 'a') } } })).toEqual([LOST])
		})
		it('操作有指出哪一輛、卻沒有用到車的資料時，給了的那一輛照樣要看', async () => {
			const { step } = await cars(fire)
			expect(step('go', { now, params: { who: 'b', plate: 'P' }, all: { crew: { P: of('b') } } })).toEqual([LOST])
			expect(step('go', { now, params: { who: 'a', plate: 'P' }, all: { crew: { P: of('b') } } })).toEqual([`done ${LEFT}`])
		})
		it('沒有給是哪一輛，`moment` 還是列了某一輛的時，照它的值看', async () => {
			const { step } = await space(noun('plate', { ...TEXT, optional: true }), lamp('car', { per: { nounId: 'plate' } }), people, crew, who, ...useCrew, ...go([fire], ['who', 'plate']))
			expect(step('go', { now: { people: two, crew: of('a') }, params: { who: 'a', plate: null } })).toEqual([LOST])
			expect(step('go', { now: { people: two, crew: of('a') }, params: { who: 'a', plate: null }, all: { crew: {} } })).toEqual([LOST])
			expect(step('go', { now: { people: two, crew: of('b') }, params: { who: 'a', plate: null }, all: { crew: { P: of('b') } } })).toEqual([`done ${LEFT}`])
		})
		describe('這次改掉的那一輛，不看它原本的值', () => {
			// 移除 `who`，同時把這一輛的 `lead` 換成 `sel`。
			const set = { type: 'set', of: { type: 'ref', list: 'people' } }
			const swap = async (plate: Json, inside: Json = {}, params: readonly string[] = ['who', 'sel', 'plate']) => space(noun('plate', { ...TEXT, ...plate }), lamp('car', { per: { nounId: 'plate' } }), people, noun('lead', set, { initial: [], per: { lifecycleId: 'tmp:car' } }), who, noun('sel', set), ...go([{ ...fire, lead: n('sel') }], params, inside))
			const all = { lead: { P: ['a'] } }
			const DONE = `done lead= ${LEFT}`
			const GONE = 'lost done value_out_of_type(lead)'
			const first = (lines: readonly string[]) => lines.map(line => line.split(' ~ ')[0])

			it('知道是哪一輛，不管 `moment` 有沒有列', async () => {
				const { step } = await swap({})
				const params = { who: 'a', sel: [], plate: 'P' }
				expect(step('go', { now: { people: two, lead: ['a'] }, params, all })).toEqual([DONE])
				expect(step('go', { now: { people: two }, params, all })).toEqual([DONE])
				expect(step('go', { now: { people: two }, params, all: { lead: { P: ['a'], Q: ['a'] } } })).toEqual([GONE])
			})
			it('不知道是哪一輛時不問，直接多算一步', async () => {
				const params = { who: 'a', sel: [], plate: U }
				for (const now of [{ people: two, lead: ['a'] }, { people: two }]) {
					const must = await swap({})
					expect(must.step('go', { now, params, all })).toEqual([`${DONE} ~ value_out_of_type(lead)`, `${GONE} ~ value_out_of_type(lead)`])
					const optional = await swap({ optional: true })
					expect(first(optional.step('go', { now, params, all }))).toEqual([DONE, 'lost done subject_not_given(plate)', GONE])
				}
			})
			it('Lifecycle 的 `per` 沒有寫名詞時，扣掉 `moment` 裡的那一輛', async () => {
				const first = { people: { edit: { remove: { where: cmp('eq', f('id'), { literal: { type: 'text', value: 'a' } }) } } } }
				const { step } = await space(lamp('car'), people, crew, ...useCrew, ...go([{ ...first, crew: EMPTY }], []))
				const ask = (others: Json) => step('go', { now: { people: two, crew: of('a') }, mine: 'P', all: { crew: others } })
				expect(ask({ P: of('a'), Q: of('b') })).toEqual([`done crew=[] ${LEFT}`])
				expect(ask({ P: of('a'), Q: of('a') })).toEqual(['lost done value_out_of_type(crew)'])
			})
			it('用挑的指出是哪一輛', async () => {
				const { step } = await swap({}, { choices: ['plate'] }, ['who', 'sel'])
				const ask = (others: Json) => step('go', { now: { people: two }, params: { who: 'a', sel: [] }, picks: { done: [{ plate: 'P' }, { plate: 'Q' }] }, all: { lead: others } })
				expect(ask({ P: ['a'], Q: ['b'] })).toEqual(['done pick:plate=P lead= people=[{id:b}]', 'lost done plate=Q value_out_of_type(lead)'])
			})
		})
		it('清單自己也是一輛車一份時，別的 ref 不一定指這一份，不說一定指不到', async () => {
			const seats = noun('seats', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { initial: [], per: { lifecycleId: 'tmp:car' } })
			const refs = { type: 'list', fields: [field('of', { type: 'ref', list: 'seats' })] }
			const taken = noun('taken', refs, { initial: [], per: { lifecycleId: 'tmp:car' } })
			const reset = [operation('reset', [outcome('empty', { changes: ['taken'] })]), effect('tmp:resetTaken', 'reset', 'empty', { taken: EMPTY })]
			const { step } = await space(noun('plate', TEXT), lamp('car', { per: { nounId: 'plate' } }), seats, taken, who, ...reset, ...go([{ seats: { edit: { remove: { where: cmp('eq', f('id'), n('who')) } } } }], ['who', 'plate']))
			const own = { seats: [{ id: 'a' }, { id: 'b' }], taken: of('b') }
			const params = { who: 'a', plate: 'P' }
			expect(step('go', { now: own, params, all: { taken: { P: of('b'), Q: [] } } })).toEqual(['done seats=[{id:b}]'])
			expect(step('go', { now: own, params, all: { taken: { P: of('b'), Q: of('a') } } })).toEqual(['done seats=[{id:b}] ~ value_out_of_type(taken)', 'lost done value_out_of_type(taken) ~ value_out_of_type(taken)'])
			// 這一輛自己的指的就是這一份。
			expect(step('go', { now: { ...own, taken: of('a') }, params, all: { taken: { P: of('a') } } })).toEqual(['lost done value_out_of_type(taken)'])
		})
		it('清單沒寫 effect、或自己那一份這次改掉，別輛照樣要看；只新增的不用', async () => {
			const none = await cars({ trips: add(n('trips')) }, clear)
			expect(none.step('clear', { now: { people: two } })).toEqual(['done people=? ~ effect_missing(people), value_out_of_type(crew)', 'lost done effect_missing(people), value_out_of_type(crew) ~ effect_missing(people), value_out_of_type(crew)'])
			const own = await cars({ ...fire, crew: EMPTY })
			expect(own.step('go', { now, params: { who: 'a', plate: 'P' } })).toEqual(maybe(`done crew=[] ${LEFT}`))
			const hire = await cars({ people: { edit: { add: [{ record: { id: n('who') } }] } }, trips: add(n('trips')) })
			expect(hire.step('go', { now, params: { who: 'c', plate: 'P' } })).toEqual(['done people=[{id:a age:1}{id:b}{id:c}] trips=1'])
		})
	})

	describe('存進去的 ref 從別處來，清單屬於某一種主體（D575 (1)）', () => {
		const OF_CAR = { per: { lifecycleId: 'tmp:car' } }
		const refs = { type: 'set', of: { type: 'ref', list: 'seats' } }
		const seats = noun('seats', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { initial: [], ...OF_CAR })
		const base = [noun('plate', TEXT), noun('hall', TEXT), lamp('car', { per: { nounId: 'plate' } }), lamp('garage', { per: { nounId: 'hall' } }), seats, noun('lead2', refs, { initial: [], ...OF_CAR })]
		const MAYBE = 'lost done value_out_of_type(lead2)'
		const now = (value: unknown) => ({ seats: [{ id: 't1' }], src: value })

		it.each([
			['整個系統的名詞', SYSTEM, ['plate']],
			['別種主體的名詞', { per: { lifecycleId: 'tmp:garage' } }, ['plate', 'hall']],
			['參數', undefined, ['plate', 'src']],
			['同一輛車的名詞', OF_CAR, ['plate']],
		] as const)('%s', async (kind, per, params) => {
			const reset = [operation('reset', [outcome('empty', { changes: ['seats', 'lead2', ...per ? ['src'] : []] })])]
			const { step } = await space(...base, noun('src', refs, per ? { initial: [], ...per } : {}), ...reset, ...go([{ lead2: n('src') }], params))
			const ask = (value: unknown) => step('go', { now: per ? now(value) : { seats: [{ id: 't1' }] }, params: { plate: 'P', ...kind === '別種主體的名詞' ? { hall: 'H' } : {}, ...per ? {} : { src: value } } }).map(line => line.replace(/(?:, value_unknown\([^)]*\))? ~ .*$/u, ' ~'))
			const own = kind === '同一輛車的名詞'
			expect(ask(['t1'])).toEqual(['done lead2=t1'])
			expect(ask([])).toEqual(['done lead2='])
			expect(ask(['t9'])).toEqual(own ? [MAYBE] : ['done lead2=t9 ~', `${MAYBE} ~`])
			expect(ask(U)).toEqual(own ? ['done lead2=?'] : ['done lead2=? ~', `${MAYBE} ~`])
		})
		it('經過公式和 if 也一樣；清單沒有那一輛可以看時也不確定', async () => {
			const pins = noun('src', refs, { initial: [], ...SYSTEM })
			const reset = operation('reset', [outcome('empty', { changes: ['seats', 'lead2', 'src'] })])
			const { step } = await space(...base, pins, noun('p', BOOL), reset, operation('go', [outcome('done', { changes: ['lead2'] })], ['plate', 'p']), rule('tmp:e', { anchors: [{ operationId: 'go', kind: 'effect', outcome: 'done' }], expression: { formulas: { mine: { type: { noun: 'src' }, expression: n('src') } }, effects: [{ outcome: 'done', set: { lead2: { op: 'if', condition: yes(n('p')), then: { formula: 'mine' }, else: n('lead2') } } }] } }))
			const ask = (value: unknown, p: boolean) => step('go', { now: { ...now(value), lead2: ['t1'] }, params: { plate: 'P', p } }).map(line => line.replace(/(?:, value_unknown\([^)]*\))? ~ .*$/u, ' ~'))
			expect(ask(['t1'], true)).toEqual(['done lead2=t1'])
			expect(ask(['t9'], true)).toEqual(['done lead2=t9 ~', `${MAYBE} ~`])
			expect(ask(U, true)).toEqual(['done lead2=? ~', `${MAYBE} ~`])
			expect(ask(['t9'], false)).toEqual(['done lead2=t1'])
			expect(step('go', { now: { src: ['t1'] }, params: { plate: 'P', p: true } })).toHaveLength(2)
		})
	})

	describe('這次給的、挑的 ref，指的清單不知道有哪幾筆（D574 (2)）', () => {
		const target = noun('target', { type: 'list', fields: [field('of', { type: 'ref', list: 'people', optional: true })] })
		const flag = noun('flag', BOOL)
		const stop = [failure('refused'), outcome('done')]
		const check = predicated('condition', 'tmp:check', 'go', 'refused', yes(n('flag')))
		const useList = [operation('clear', [outcome('done', { changes: ['people'] })])]

		it('給的：每一種可能都不確定，失敗也一樣；知道有哪幾筆的照舊，沒給的不用看', async () => {
			const { step } = await space(people, target, flag, ...useList, operation('go', stop, ['target', 'flag']), check)
			const ask = (list: unknown, ref: unknown, ok = true) => step('go', { now: { people: list }, params: { target: ref === U ? U : [{ of: ref }], flag: ok } })
			expect(ask(U, 'a')).toEqual(['done ~ value_unknown(people)'])
			expect(ask(U, 'a', false)).toEqual(['refused ~ value_unknown(people)'])
			expect(ask(U, U)).toEqual(['done ~ value_unknown(people)'])
			expect(ask(U, null)).toEqual(['done'])
			expect(ask(two, 'a')).toEqual(['done'])
			expect(ask(two, U)).toEqual(['done'])
			expect(ask([], null)).toEqual(['done'])
			// 有一筆不知道是誰：給的那一筆找得到就沒有關係。
			expect(ask([{ id: U }, { id: 'b' }], 'b')).toEqual(['done'])
			expect(ask([{ id: U }, { id: 'b' }], 'a')).toEqual(['done ~ value_unknown(people)'])
			// 清單沒有放進來，和不知道一樣。
			expect(step('go', { params: { target: [{ of: 'a' }], flag: true } })).toEqual(['done ~ value_unknown(people)'])
		})
		it('集合裡的 ref 也看；空的不用看', async () => {
			const team = noun('team', { type: 'set', of: { type: 'ref', list: 'people' } })
			const { step } = await space(people, team, ...useList, operation('go', [outcome('done')], ['team']))
			expect(step('go', { now: { people: U }, params: { team: ['a'] } })).toEqual(['done ~ value_unknown(people)'])
			expect(step('go', { now: { people: two }, params: { team: ['a'] } })).toEqual(['done'])
			expect(step('go', { now: { people: U }, params: { team: [] } })).toEqual(['done'])
		})
		it('挑的：可能挑不到，也不確定；知道有哪幾筆的照舊', async () => {
			const one = noun('one', { type: 'list', fields: [field('of', { type: 'ref', list: 'people' })] })
			const { step } = await space(people, one, ...useList, operation('go', [outcome('done', { choices: ['one'] })]))
			const picks = { done: [{ one: [{ of: 'a' }] }] }
			expect(step('go', { now: { people: two }, picks })).toEqual(['done pick:one=[{of:a}]'])
			expect(step('go', { now: { people: U }, picks })).toEqual(['done pick:one=[{of:a}] ~ value_unknown(people)', 'lost done choice_impossible(one) ~ choice_impossible(one)'])
			expect(step('go', { now: { people: [] }, picks: { done: [] } })).toEqual(['lost done choice_impossible(one)'])
			expect(step('go', { now: { people: U }, picks: { done: [] } })).toEqual(['lost done choice_impossible(one) ~ choice_impossible(one)'])
		})
		it('挑的是集合、挑好的存起來：前一步沒寫 effect 時一樣不確定；挑空的集合不用看清單', async () => {
			const refs = { type: 'set', of: { type: 'ref', list: 'people' } }
			const { step } = await space(people, noun('chosen', refs, { initial: [], ...SYSTEM }), noun('one', refs), ...useList, ...go([{ chosen: n('one') }], [], { choices: ['one'] }))
			const ask = (list: unknown, one: readonly string[]) => step('go', { now: { people: list }, picks: { done: [{ one }] } }).map(line => line.replace(/ ~ .*$/u, ' ~'))
			// `clear` 做完之後 `people` 是不知道。
			expect(step('clear', { now: { people: two, chosen: [] } })).toEqual(['done people=?'])
			expect(ask(two, ['a'])).toEqual(['done pick:one=a chosen=a'])
			expect(ask(U, ['a'])).toEqual(['done pick:one=a chosen=a ~', 'lost done choice_impossible(one) ~'])
			expect(ask(U, [])).toEqual(['done pick:one= chosen='])
		})
	})
	it('清單名詞同時是參數、又有好幾個 effect 逐筆改時，比不出來', async () => {
		const set = (value: unknown) => ({ people: { op: 'map', set: { age: value } } })
		const CONFLICT = 'done people=? ~ effect_conflict(people), value_unknown(people)'
		const { step } = await space(people, noun('q', SMALL), ...go([set(int(1)), set(n('q'))], ['people', 'q']))
		// 參數那一份是空的，兩個 `effect` 看起來相同；改的是存下來的那一份。
		for (const given of [[], two]) expect(step('go', { now: { people: two }, params: { people: given, q: '2' } })).toEqual([CONFLICT])
	})
	it('沒寫 ordered 或寫了 ordered 的清單，新增的都放最後面，逐筆改的不換位置', async () => {
		const steps = noun('steps', { type: 'list', ordered: true, identity: 'id', fields: [field('id', TEXT), field('at', NUMBER)] }, { initial: [], ...SYSTEM })
		const { step } = await space(steps, who, ...go([{ steps: { edit: { remove: { where: cmp('eq', f('id'), n('who')) }, change: { as: 's', where: cmp('gt', { position: 's' }, int(1)), set: { at: { position: 's' } } }, add: [{ record: { id: lit('text', 'last'), at: int(9) } }] } } }], ['who']))
		expect(step('go', { now: { steps: [{ id: 'c', at: '0' }, { id: 'a', at: '0' }, { id: 'b', at: '0' }] }, params: { who: 'a' } })).toEqual(['done steps=[{id:c at:0}{id:b at:3}{id:last at:9}]'])
	})
	it('onlyIf 的欄位該有卻沒有、不該有卻有，是不合型別', async () => {
		const fees = noun('fees', { type: 'list', fields: [field('kind', { noun: 'kind' }), field('price', { ...NUMBER, onlyIf: { kind: ['PAID'] } })] }, { initial: [], ...SYSTEM })
		const kind = noun('kind', { type: 'enum', values: ['FREE', 'PAID'] })
		const { step } = await space(fees, kind, ...go([{ fees: { edit: { add: [{ record: { kind: n('kind'), price: int(3) } }] } } }], ['kind']))
		expect(step('go', { now: { fees: [] }, params: { kind: 'PAID' } })).toEqual(['done fees=[{kind:PAID price:3}]'])
		expect(step('go', { now: { fees: [] }, params: { kind: 'FREE' } })).toEqual(['lost done value_out_of_type(fees)'])
		expect(step('go', { now: { fees: [] }, params: { kind: U } }).map(line => line.split(' ~ ')[0]!.replace(/ value_unknown.*$/u, ''))).toEqual(['done fees=?', 'lost done value_out_of_type(fees),'])
	})
	it('超過筆數上限是不合型別；型別沒有上限時多少筆都照算', async () => {
		const few = noun('few', { type: 'list', fields: [field('age', NUMBER)], maxItems: 2 }, { initial: [], ...SYSTEM })
		const many = noun('many', { type: 'list', fields: [field('age', NUMBER)] }, { initial: [], ...SYSTEM })
		const put = { edit: { add: [{ record: { age: int(1) } }] } }
		const limited = await space(few, ...go([{ few: put }]))
		expect(limited.step('go', { now: { few: [{ age: '1' }] } })).toEqual(['done few=[{age:1}{age:1}]'])
		expect(limited.step('go', { now: { few: [{ age: '1' }, { age: '1' }] } })).toEqual(['lost done value_out_of_type(few)'])
		const open = await space(many, ...go([{ many: put }]))
		expect(open.step('go', { now: { many: Array.from({ length: 5 }, () => ({ age: '1' })) } })[0]).toBe(`done many=[${'{age:1}'.repeat(6)}]`)
	})
})

describe('choices', () => {
	const limit = (predicate: Json) => rule('tmp:limit', { anchors: [{ operationId: 'go', kind: 'choice', outcome: 'done', predicate: 'limit' }], expression: { predicates: { limit: { predicate } } } })
	const setup = () => space(noun('code', NUMBER), number('cap'), number('last'), ...go([{ last: n('code') }], [], { choices: ['code'] }), limit(cmp('gt', n('code'), n('cap'))))
	const picks = (...values: readonly string[]) => ({ done: values.map(code => ({ code })) })

	it('確定符合的每一個都是一步；都不符合就是挑不到', async () => {
		const { step } = await setup()
		expect(step('go', { now: { cap: '2', last: '0' }, picks: picks('1', '3', '4') })).toEqual(['done pick:code=3 last=3', 'done pick:code=4 last=4'])
		expect(step('go', { now: { cap: '9', last: '0' }, picks: picks('1', '3') })).toEqual(['lost done choice_impossible(code)'])
	})
	it('不知道符不符合的只算可能，而且可能挑不到', async () => {
		const { step } = await setup()
		expect(step('go', { now: { cap: U, last: '0' }, picks: picks('1') })).toEqual(['done pick:code=1 last=1 ~ value_unknown(cap)', 'lost done choice_impossible(code) ~ choice_impossible(code)'])
	})
	it('沒有列完、試過的都不符合時，挑不挑得到看不出來', async () => {
		const { step } = await setup()
		expect(step('go', { now: { cap: '9', last: '0' }, picks: picks('1'), some: true })).toEqual(['lost done choice_impossible(code) ~ choice_impossible(code)'])
		expect(step('go', { now: { cap: '0', last: '0' }, picks: picks('1'), some: true })).toEqual(['done pick:code=1 last=1'])
	})
})

describe('用得完的 fresh', () => {
	it('呼叫端列出還沒用過的；全部用過就是挑不到，挑到清單裡有的是不合型別', async () => {
		const table = { type: 'integer', min: '1', max: '2' }
		const seats = noun('seats', { type: 'list', identity: 'no', fields: [field('no', table)] }, { initial: [], ...SYSTEM })
		const { step } = await space(seats, noun('seat', table), ...go([{ seats: { edit: { add: [{ record: { no: n('seat') } }] } } }], [], { choices: [{ noun: 'seat', fresh: true }] }))
		const pick = (...values: readonly string[]) => ({ done: values.map(seat => ({ seat })) })
		expect(step('go', { now: { seats: [{ no: '1' }] }, picks: pick('2') })).toEqual(['done pick:seat=2 seats=[{no:1}{no:2}]'])
		expect(step('go', { now: { seats: [{ no: '1' }, { no: '2' }] }, picks: pick() })).toEqual(['lost done choice_impossible(seat)'])
		expect(step('go', { now: { seats: [{ no: '1' }] }, picks: pick('1') })).toEqual(['lost done seat=1 value_out_of_type(seats)'])
	})
})

describe('建立主體', () => {
	it('指出它的選填參數不知道有沒有給：可能沒有給，每一步都不確定', async () => {
		const maybe = await space(noun('acc', { ...TEXT, optional: true }), lamp('account', { per: { nounId: 'acc' } }), operation('go', [failure('taken'), outcome('done', { creates: 'tmp:account', whenExists: 'taken' })], ['acc']))
		expect(maybe.step('go', { params: { acc: U } })).toEqual(['done new:account ~ value_unknown(acc)', 'lost done subject_not_given(acc) ~ value_unknown(acc)', 'taken ~ value_unknown(acc)'])
		// 一定有值的，只是不知道是哪一個。
		const always = await space(noun('acc', TEXT), lamp('account', { per: { nounId: 'acc' } }), operation('go', [failure('taken'), outcome('done', { creates: 'tmp:account', whenExists: 'taken' })], ['acc']))
		expect(always.step('go', { params: { acc: U } })).toEqual(['done new:account ~ value_unknown(acc)', 'taken ~ value_unknown(acc)'])
	})
	it('effect 讀到新主體的是呼叫端放的 initial，事件從初始狀態走', async () => {
		const { step } = await space(noun('acc', TEXT), lamp('account', { per: { nounId: 'acc' } }), noun('tries', NUMBER, { initial: '0', per: { nounId: 'acc' } }), operation('go', [failure('taken'), outcome('done', { creates: 'tmp:account', whenExists: 'taken', changes: ['tries'], events: [{ lifecycleId: 'tmp:account', event: 'turnOn' }] })], ['acc']), effect('tmp:e', 'go', 'done', { tries: add(n('tries')) }))
		expect(step('go', { now: { tries: '0' }, params: { acc: 'A' }, exists: () => false })).toEqual(['done tries=1 account=1 new:account'])
	})
	it('指出它的選填參數沒有給，不知道建立的是哪一個', async () => {
		const { step } = await space(noun('acc', { ...TEXT, optional: true }), lamp('account', { per: { nounId: 'acc' } }), operation('go', [outcome('done', { creates: 'tmp:account' })], ['acc']))
		expect(step('go', { params: { acc: null }, exists: () => false })).toEqual(['lost done subject_not_given(acc)'])
	})
})

describe('同一種可能留最確定的', () => {
	it('外部的結果和選到的是同一個時只有一個', async () => {
		const { step } = await space(noun('p', BOOL), operation('go', [failure('refused', { source: 'environment' }), outcome('done')], ['p']), rule('tmp:a', { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'refused', predicate: 'a' }], expression: { predicates: { a: { predicate: yes(n('p')) } } } }))
		expect(step('go', { params: { p: false } })).toEqual(['refused'])
	})
})
