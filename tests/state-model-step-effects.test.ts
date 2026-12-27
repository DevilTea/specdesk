import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, rule, TEXT, yes } from './support/state-model'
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

describe('建立主體', () => {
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
