import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, pair, predicated, rule, TEXT, yes } from './support/state-model'
import { ExpressionWorld } from '../src/platform/semantic/expression-world'
import { relevantTo } from '../src/platform/semantic/state-model/relevant'
import { relevanceSpace } from './support/state-relevance'

// 哪些算相關（17 §6 第 1 到 8 點）和什麼時候要寫 `per`（§1.1）。每一點各有會放進來和不會放進來的題目，答案照 17 章手推。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const NUMBER = { type: 'integer' }
const BOOL = { type: 'boolean' }
const SYSTEM = { per: 'system' }
const n = (key: string): Json => ({ noun: key })
const number = (key: string, extra: Json = SYSTEM) => noun(key, NUMBER, { initial: '0', ...extra })
const flag = (key: string, extra: Json = SYSTEM) => noun(key, BOOL, { initial: false, ...extra })
/** 只有一個成功結果 `done` 的操作，改列出的名詞；`set` 是 `effect`。 */
const does = (key: string, set: Json, params: readonly string[] = [], extra: Json = {}): readonly SemanticOperation[] => [operation(key, [failure('refused'), outcome('done', { changes: Object.keys(set), ...extra })], params), ...(Object.keys(set).length === 0 ? [] : [effect(`tmp:${key}Effect`, key, 'done', set)])]
const condition = (key: string, predicate: Json, kind = 'condition') => predicated(kind, `tmp:${key}Check${kind}`, key, 'refused', predicate)
const plus = (key: string, by: unknown = int(1)) => cmp('add', n(key), by)
const always = (assert: unknown, extra: Json = {}): Json => ({ c: { kind: 'invariant', assert, ...extra } })
const about = async (operations: readonly SemanticOperation[], claims: Json) => (await relevanceSpace(cleanup, operations, claims)).about()
const at = (operations: readonly SemanticOperation[], claims: Json) => relevanceSpace(cleanup, operations, claims)

describe('第 1 點：會改到相關的資料、觸發相關的事件，或 happens 提到的操作', () => {
	it('改相關的名詞的放，改別的不放', async () => {
		expect(await about([number('x'), number('y'), ...does('addX', { x: plus('x') }), ...does('addY', { y: plus('y') })], always(cmp('gte', n('x'), int(0))))).toEqual({ nouns: 'x', operations: 'addX' })
	})

	it('觸發相關的 Lifecycle 的任何一個事件都放，讀到狀態就算相關', async () => {
		const events = (event: string) => ({ events: [{ lifecycleId: 'tmp:lamp', event }] })
		const operations = [lamp('lamp', SYSTEM), lamp('other', SYSTEM), operation('press', [outcome('done', events('turnOn'))]), operation('release', [outcome('done', events('turnOff'))]), operation('elsewhere', [outcome('done', { events: [{ lifecycleId: 'tmp:other', event: 'turnOn' }] })])]
		expect(await about(operations, always({ state: { lifecycleId: 'tmp:lamp' }, in: ['on'] }))).toEqual({ lifecycles: 'lamp', operations: 'press release' })
	})

	it('happens 提到的放，它改的名詞沒有人讀就不放值', async () => {
		const space = await at([number('x'), number('y'), ...does('addX', { x: plus('x') }), ...does('addY', { y: plus('y') })], always({ op: 'not', args: [{ happens: { operationId: 'addY' } }] }))
		expect(space.about()).toEqual({ operations: 'addY', unplaced: 'y' })
		expect(space.why('addY')).toBe('claim')
	})

	it('沿公式、definedBy 和 assume 讀到的也算', async () => {
		const operations = [number('x'), number('y'), number('z'), rule('tmp:sum', { expression: { formulas: { sum: { type: NUMBER, expression: plus('x') } } } }), noun('shown', NUMBER, { definedBy: { formula: 'sum' } }), ...does('addX', { x: plus('x') }), ...does('addY', { y: plus('y') }), ...does('addZ', { z: plus('z') })]
		expect(await about(operations, { c: { kind: 'invariant', assume: cmp('gt', n('y'), int(0)), assert: cmp('gt', n('shown'), int(0)) } })).toEqual({ nouns: 'shown x y', operations: 'addX addY' })
	})

	it('主張的 with 讀到的算，列的參數不算', async () => {
		const operations = [number('x'), number('level'), ...does('setLevel', { level: n('level') }, ['level']), ...does('addX', { x: plus('x') })]
		expect(await about(operations, always({ op: 'not', args: [{ happens: { operationId: 'setLevel', with: { level: n('x') } } }] }))).toEqual({ nouns: 'x', operations: 'addX setLevel', unplaced: 'level' })
	})
})

/** 訂單由 `order` 建立，車由 `addCar` 建立；`ship` 送出訂單，順便把車的趟數加一（17 §6 的例子）。 */
const SHIPPING: readonly SemanticOperation[] = [
	lamp('order'),
	lamp('car'),
	flag('shipped', { per: { lifecycleId: 'tmp:order' } }),
	number('trips', { per: { lifecycleId: 'tmp:car' } }),
	flag('garageOpen'),
	flag('noise'),
	operation('placeOrder', [outcome('done', { creates: 'tmp:order' })]),
	operation('addCar', [failure('refused'), outcome('done', { creates: 'tmp:car' })]),
	condition('addCar', yes(n('garageOpen'))),
	...does('openGarage', { garageOpen: lit('boolean', true) }),
	...does('hum', { noise: lit('boolean', true) }),
	...does('ship', { shipped: lit('boolean', true), trips: plus('trips') }),
]

describe('第 2 點：建立主體的操作', () => {
	it('篩掉的是值，不是碰到了誰：建立車的操作和它的條件都要放', async () => {
		const space = await at(SHIPPING, always({ op: 'not', args: [yes(n('shipped'))] }))
		expect(space.about()).toEqual({ nouns: 'garageOpen shipped', operations: 'addCar openGarage placeOrder ship', subjects: 'car order', unplaced: 'trips' })
		expect([space.why('addCar'), space.why('garageOpen')]).toEqual(['2 car', '3 addCar'])
	})

	it('相關的操作沒有碰到的主體不放', async () => {
		expect(await about([...SHIPPING.filter(item => !JSON.stringify(item).includes('ship"') && !JSON.stringify(item).includes('shipEffect')), ...does('send', { shipped: lit('boolean', true) })], always(yes(n('shipped'))))).toEqual({ nouns: 'shipped', operations: 'placeOrder send', subjects: 'order' })
	})

	it('只讀到狀態也碰到那個主體', async () => {
		const operations = [lamp('order'), operation('placeOrder', [outcome('done', { creates: 'tmp:order' })]), number('x'), ...does('go', { x: plus('x') }), condition('go', { state: { lifecycleId: 'tmp:order' }, in: ['on'] })]
		expect(await about(operations, always(cmp('gte', n('x'), int(0))))).toEqual({ nouns: 'x', lifecycles: 'order', operations: 'go placeOrder', subjects: 'order' })
	})

	it('for 指出的主體，主張沒有讀它的資料也算', async () => {
		const operations = [noun('account', TEXT), lamp('member', { per: { nounId: 'account' } }), number('x'), ...does('addX', { x: plus('x') }), operation('register', [outcome('done', { creates: 'tmp:member' })], ['account'])]
		const assert = cmp('gte', n('x'), int(0))
		expect(await about(operations, always(assert, { for: ['account'] }))).toEqual({ nouns: 'x', operations: 'addX register', subjects: 'account' })
		expect(await about(operations, always(assert))).toEqual({ nouns: 'x', operations: 'addX' })
	})
})

describe('第 3 點：相關的操作的條件和限制讀到的', () => {
	const base = (...more: readonly SemanticOperation[]) => [number('x'), number('limit'), number('other'), ...does('setLimit', { limit: int(3) }), ...does('setOther', { other: int(3) }), ...more]
	const CLAIM = always(cmp('gte', n('x'), int(0)))

	it.each(['condition', 'permission'])('%s 讀到的放', async (kind) => {
		expect(await about(base(...does('go', { x: plus('x') }), condition('go', cmp('lt', n('x'), n('limit')), kind)), CLAIM)).toEqual({ nouns: 'limit x', operations: 'go setLimit' })
	})

	it('讀到同名的參數不算讀到存下來的那一份', async () => {
		expect(await about(base(...does('go', { x: plus('x') }, ['limit']), condition('go', cmp('lt', n('x'), n('limit')))), CLAIM)).toEqual({ nouns: 'x', operations: 'go' })
	})

	it('不相關的操作的條件不放', async () => {
		expect(await about(base(...does('go', { x: plus('x') }), condition('setOther', cmp('lt', n('other'), n('limit')))), CLAIM)).toEqual({ nouns: 'x', operations: 'go' })
	})

	const table = (inputs: readonly string[], rules: readonly Json[]) => rule('tmp:table', { anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'decides', inputs, outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules } })
	it('決策表的輸入放', async () => {
		const space = await at(base(...does('go', { x: plus('x') }), table(['limit'], [{ key: 'low', when: { limit: { lte: '2' } }, then: { result: 'done' } }, { key: 'high', when: { limit: { gt: '2' } }, then: { result: 'refused' } }])), CLAIM)
		expect(space.about()).toEqual({ nouns: 'limit x', operations: 'go setLimit' })
		expect(space.why('limit')).toBe('3 go')
	})

	it('挑的值的限制讀到的放，挑的值自己不放', async () => {
		const operations = base(noun('picked', NUMBER), ...does('go', { x: n('picked') }, [], { choices: [{ noun: 'picked' }] }), rule('tmp:within', { anchors: [{ operationId: 'go', kind: 'choice', outcome: 'done', predicate: 'within' }], expression: { predicates: { within: { predicate: cmp('lte', n('picked'), n('limit')) } } } }))
		expect(await about(operations, CLAIM)).toEqual({ nouns: 'limit x', operations: 'go setLimit' })
	})

	const rows = noun('rows', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { initial: [], ...SYSTEM })
	const fill = [noun('newId', TEXT), ...does('add', { rows: { edit: { add: [{ record: { id: n('newId') } }] } } }, ['newId'])]
	it('ref 參數指的清單放，其他參數不放', async () => {
		expect(await about([number('x'), rows, ...fill, noun('row', { type: 'list', fields: [field('of', { type: 'ref', list: 'rows' })] }), ...does('go', { x: plus('x') }, ['row'])], CLAIM)).toEqual({ nouns: 'rows x', operations: 'add go' })
		expect(await about([number('x'), rows, ...fill, noun('row', TEXT), ...does('go', { x: plus('x') }, ['row'])], CLAIM)).toEqual({ nouns: 'x', operations: 'go' })
	})

	it('觸發事件的 Lifecycle 放', async () => {
		expect(await about([number('x'), lamp('lamp', SYSTEM), ...does('go', { x: plus('x') }, [], { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'refused' }] }), operation('off', [outcome('done', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOff' }] })])], CLAIM)).toEqual({ nouns: 'x', lifecycles: 'lamp', operations: 'go off' })
	})

	it('現在列在參數也算讀到現在', async () => {
		const space = await at([number('x'), noun('now', { type: 'instant' }, { outside: 'fixed' }), noun('due', { type: 'instant' }, { outside: 'fixed' }), ...does('go', { x: plus('x') }, ['now']), condition('go', cmp('lt', n('now'), n('due')))], CLAIM)
		expect(space.about()).toEqual({ nouns: 'due x', operations: 'go' })
		// `increasing` 還不能寫入（4b），直接換掉讀到的內容。
		const world = new ExpressionWorld(space.world.resources.map(item => item.id === space.id('now') ? { ...item, data: { ...item.data, outside: 'increasing' } } : item))
		expect(space.names(relevantTo(world, space.claim()).nouns.keys())).toEqual(['due', 'now', 'x'])
	})
})

describe('第 4 點：只看相關的名詞的 effect 讀到的', () => {
	it('改相關的名詞用到的放，改別的用到的不放', async () => {
		const operations = [number('x'), number('y'), number('forX'), number('forY'), ...does('go', { x: plus('x', n('forX')), y: plus('y', n('forY')) }), ...does('setX', { forX: int(1) }), ...does('setY', { forY: int(1) })]
		const space = await at(operations, always(cmp('gte', n('x'), int(0))))
		expect(space.about()).toEqual({ nouns: 'forX x', operations: 'go setX', unplaced: 'y' })
		expect(space.why('forX')).toBe('4 go')
	})

	it('存進去的是同名的參數時，不算讀到存下來的那一份', async () => {
		expect(await about([number('level'), number('x'), ...does('go', { x: n('level') }, ['level']), ...does('setLevel', { level: int(1) })], always(cmp('gte', n('x'), int(0))))).toEqual({ nouns: 'x', operations: 'go' })
	})
})

describe('第 5 點：相關的操作做完可能不合型別的名詞', () => {
	const small = { type: 'integer', min: '0', max: '3' }
	const go = (count: Json, value: unknown) => [number('x'), count as unknown as SemanticOperation, ...does('go', { x: plus('x'), count: value })]
	const CLAIM = always(cmp('gte', n('x'), int(0)))

	it('有上限的加一放，沒有上限的不放', async () => {
		const space = await at(go(noun('count', small, { initial: '0', ...SYSTEM }) as unknown as Json, plus('count')), CLAIM)
		expect([space.about().nouns, space.why('count')]).toEqual(['count x', '5 go'])
		expect(await about(go(number('count') as unknown as Json, plus('count')), CLAIM)).toEqual({ nouns: 'x', operations: 'go', unplaced: 'count' })
	})

	it('操作的條件先擋掉的不算，effect 自己的 if 才算', async () => {
		const count = noun('count', small, { initial: '0', ...SYSTEM }) as unknown as Json
		expect((await about([...go(count, plus('count')), condition('go', cmp('lt', n('count'), int(3)))], CLAIM)).nouns).toBe('count x')
		expect((await about(go(count, { op: 'if', condition: cmp('lt', n('count'), int(3)), then: plus('count'), else: n('count') }), CLAIM)).nouns).toBe('x')
	})

	it('沒有寫 effect 的不放', async () => {
		const operations = [number('x'), noun('count', small, { initial: '0', ...SYSTEM }), operation('go', [outcome('done', { changes: ['x', 'count'] })]), effect('tmp:goEffect', 'go', 'done', { x: plus('x') })]
		expect(await about(operations, CLAIM)).toEqual({ nouns: 'x', operations: 'go', unplaced: 'count' })
	})
})

describe('第 6 點：ref 和它指的清單', () => {
	const list = (key: string, fields: readonly Json[], extra: Json = {}) => noun(key, { type: 'list', identity: 'id', fields: [field('id', TEXT), ...fields] }, { initial: [], ...SYSTEM, ...extra })
	const newId = noun('newId', TEXT)
	const add = (key: string, to: string, record: Json) => [...does(key, { [to]: { edit: { add: [{ record: { id: n('newId'), ...record } }] } } }, [], { choices: [{ noun: 'newId', fresh: true }] })]
	const drop = (key: string, from: string, set: Json = {}) => does(key, { [from]: { edit: { remove: { where: cmp('eq', { field: 'id' }, n('which')) } } }, ...set }, ['which'])
	const BASE = [newId, noun('which', TEXT), number('x'), list('people', []), list('seats', [field('who', { type: 'ref', list: 'people' })]), ...add('join', 'people', {})]

	it('相關的清單存著 ref 時，指的那份也放', async () => {
		const space = await at(BASE, always(cmp('gte', { op: 'count', list: 'seats' }, int(0))))
		expect(space.about()).toEqual({ nouns: 'people seats', operations: 'join' })
		expect(space.why('people')).toBe('6 seats')
		expect(await about(BASE, always(cmp('gte', { op: 'count', list: 'people' }, int(0))))).toEqual({ nouns: 'people', operations: 'join' })
	})

	it('相關的操作會移除有 ref 指到的一筆：清單和指到它的都放', async () => {
		const CLAIM = always(cmp('gte', n('x'), int(0)))
		const space = await at([...BASE, ...drop('leave', 'people', { x: plus('x') })], CLAIM)
		expect(space.about()).toEqual({ nouns: 'people seats x', operations: 'join leave' })
		expect(space.why('seats')).toBe('6 leave')
		// 沒有 ref 指到 `seats`。
		expect((await about([...BASE, ...drop('stand', 'seats', { x: plus('x') })], CLAIM)).nouns).toBe('x')
	})

	it('改識別欄位、整份換掉、沒有寫 effect 的也算移除，新增和改別的欄位不算', async () => {
		const CLAIM = always(cmp('gte', n('x'), int(0)))
		const people = [newId, noun('which', TEXT), number('x'), list('people', [field('age', NUMBER)]), list('seats', [field('who', { type: 'ref', list: 'people' })])]
		const nounsWith = async (entry: Json | undefined) => (await about([...people, operation('go', [outcome('done', { changes: ['x', 'people'], choices: [{ noun: 'newId', fresh: true }] })], ['which']), effect('tmp:e', 'go', 'done', { x: plus('x'), ...(entry ? { people: entry } : {}) })], CLAIM)).nouns
		expect(await nounsWith({ op: 'map', set: { id: n('which') } })).toBe('people seats x')
		expect(await nounsWith(undefined)).toBe('people seats x')
		expect(await nounsWith({ op: 'map', set: { age: int(1) } })).toBe('x')
		expect(await nounsWith({ edit: { add: [{ record: { id: n('newId'), age: int(1) } }] } })).toBe('x')
	})
})

describe('第 7 點：相關的 Lifecycle 的環境事件', () => {
	const guard = (event: string) => rule('tmp:guard', { anchors: [{ lifecycleId: 'tmp:lamp', kind: 'condition', event }], decisionTable: { key: 'guard', inputs: ['x'], outputs: [{ key: 'ok', type: BOOL }], hitPolicy: 'unique', rules: [{ key: 'low', when: { x: { lte: '2' } }, then: { ok: true } }, { key: 'high', when: { x: { gt: '2' } }, then: { ok: false } }], guards: [{ event, output: 'ok', values: [true] }] } })
	const ON = always({ state: { lifecycleId: 'tmp:lamp' }, in: ['off'] })
	const base = [lamp('lamp', SYSTEM), number('x'), ...does('addX', { x: plus('x') })]

	it('條件讀到的放', async () => {
		const space = await at([...base, guard('turnOn')], ON)
		expect(space.about()).toEqual({ nouns: 'x', lifecycles: 'lamp', operations: 'addX' })
		expect(space.why('x')).toBe('7 lamp')
		expect(space.relevant().environment.map(event => [event.tables.length, event.text.length])).toEqual([[1, 0], [0, 0]])
	})

	it('有操作觸發的不是環境事件，條件不看', async () => {
		expect(await about([...base, guard('turnOn'), operation('press', [outcome('done', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn' }] })])], ON)).toEqual({ lifecycles: 'lamp', operations: 'press' })
	})

	it('只有文字的條件也列出來', async () => {
		const { environment } = (await at([...base, rule('tmp:words', { anchors: [{ lifecycleId: 'tmp:lamp', kind: 'condition', event: 'turnOn' }] })], ON)).relevant()
		expect(environment.map(event => event.text.length)).toEqual([1, 0])
	})
})

describe('第 8 點：會用完的 fresh', () => {
	const TABLES = { type: 'enum', values: ['A', 'B', 'C'] }
	const picks = (key: string, picked: string, set: Json = {}) => does(key, set, [], { choices: [{ noun: picked, fresh: true }] })
	const CLAIM = always({ op: 'not', args: [{ happens: { operationId: 'open', outcome: 'done' } }] })

	it('同樣用 fresh 挑它的操作放，別的都不改也一樣；不是 fresh 的不放', async () => {
		const operations = (fresh: boolean) => [noun('table', TABLES), ...picks('open', 'table'), operation('reserve', [outcome('done', { choices: [{ noun: 'table', ...(fresh ? { fresh } : {}) }] })])]
		const space = await at(operations(true), CLAIM)
		expect([space.about(), space.why('reserve')]).toEqual([{ operations: 'open reserve' }, '8 table'])
		expect(await about(operations(false), CLAIM)).toEqual({ operations: 'open' })
	})

	it('用不完的型別不看', async () => {
		expect(await about([noun('table', TEXT), ...picks('open', 'table'), ...picks('reserve', 'table')], CLAIM)).toEqual({ operations: 'open' })
	})

	it('`recoverability` 時用不完的也看：同一組挑走、放進清單、當成主體名字的操作放，有關、存著的名詞和改它的也放（D587 (13)）；別組的不放（D585 (5)）', async () => {
		const NUMBER = { type: 'integer', min: '1' }
		const all = (type: Json, start: string) => [
			...['code', 'floor', 'used'].map(key => noun(key, type)), noun('last', type, { initial: start, ...SYSTEM }), noun('kept', type, { initial: start, ...SYSTEM }),
			noun('taken', { type: 'list', identity: 'id', fields: [field('id', type)] }, { initial: [], ...SYSTEM }), lamp('visit', { per: { nounId: 'code' } }),
			...picks('open', 'code', { last: n('code') }), ...picks('burn', 'code'), ...does('keep', { kept: n('code') }, ['code']), ...does('note', { taken: { edit: { add: [{ record: { id: n('code') } }] } } }, ['code']),
			operation('arrive', [outcome('done', { creates: 'tmp:visit' })], ['code']), ...picks('climb', 'floor'),
		]
		const assert = cmp('eq', n('last'), int(5))
		expect(await about(all(NUMBER, '1'), { c: { kind: 'recoverability', assert } })).toEqual({ nouns: 'kept last taken', operations: 'arrive burn keep note open', subjects: 'code' })
		// `invariant`：指定了整數 5 時，現在存著的也擋得到；寫死的文字本來就挑不到，不用放。
		expect(await about(all(NUMBER, '1'), always(assert))).toEqual({ nouns: 'kept last taken', operations: 'keep note open' })
		expect(await about(all(TEXT, 'cd'), always(cmp('eq', n('last'), lit('text', 'cd'))))).toEqual({ nouns: 'last', operations: 'open' })
	})

	it('一組裡存下來的名詞和清單放，改它的也放；沒有關係的型別一樣也不放', async () => {
		const operations = [
			noun('table', { type: 'integer', min: '1', max: '3' }),
			noun('floor', { type: 'integer', min: '1', max: '3' }),
			noun('last', { type: 'integer', min: '1', max: '3' }, { initial: '1', ...SYSTEM }),
			noun('taken', { type: 'list', identity: 'id', fields: [field('id', { type: 'integer', min: '1', max: '3' })] }, { initial: [], ...SYSTEM }),
			...picks('open', 'table', { last: n('table') }),
			...does('keep', { taken: { edit: { add: [{ record: { id: n('last') } }] } } }),
			...does('clear', { taken: { edit: { remove: { where: cmp('eq', { field: 'id' }, int(1)) } } } }),
			...picks('climb', 'floor'),
		]
		expect(await about(operations, CLAIM)).toEqual({ nouns: 'last taken', operations: 'clear keep open' })
	})

	it('一組裡的名詞指出主體時，建立它的操作放', async () => {
		const operations = [noun('table', TABLES), noun('seat', TABLES), ...picks('open', 'table'), lamp('visit', { per: { nounId: 'table' } }), lamp('chair', { per: { nounId: 'seat' } }), operation('arrive', [outcome('done', { creates: 'tmp:visit' })], ['table']), operation('build', [outcome('done', { creates: 'tmp:chair' })], ['seat'])]
		expect(await about(operations, CLAIM)).toEqual({ operations: 'arrive open', subjects: 'table' })
	})
})

describe('什麼時候要寫 per', () => {
	const bare = (key: string) => number(key, {})
	it('主張牽連到的要寫，和主張無關的不用', async () => {
		const operations = [bare('x'), bare('y'), ...does('go', { x: plus('x'), y: plus('y') })]
		expect(await about(operations, always(cmp('gte', n('x'), int(0))))).toEqual({ nouns: 'x', operations: 'go', unplaced: 'y', ownerMissing: 'x' })
	})

	it('沒有操作會改的不用寫', async () => {
		expect((await about([bare('setting'), number('x'), ...does('go', { x: plus('x', n('setting')) })], always(cmp('gte', n('x'), int(0))))).ownerMissing).toBeUndefined()
	})

	it('happens 的操作完全看不出碰到誰、主張也沒有說時要寫；看得出來的不用', async () => {
		const CLAIM = always({ op: 'not', args: [{ happens: { operationId: 'go' } }] })
		expect(await about([bare('y'), ...does('go', { y: plus('y') })], CLAIM)).toEqual({ operations: 'go', unplaced: 'y', ownerMissing: 'y' })
		expect(await about([lamp('car'), bare('y'), number('trips', { per: { lifecycleId: 'tmp:car' } }), ...does('go', { y: plus('y'), trips: plus('trips') })], CLAIM)).toEqual({ operations: 'go', subjects: 'car', unplaced: 'trips y' })
	})

	it('主張說了某種主體、happens 的操作看得出來的部分沒有碰到它時要寫', async () => {
		const operations = [lamp('car'), lamp('order'), bare('y'), number('trips', { per: { lifecycleId: 'tmp:car' } }), flag('sent', { per: { lifecycleId: 'tmp:order' } }), ...does('drive', { trips: plus('trips'), y: plus('y') }), ...does('send', { sent: lit('boolean', true) })]
		const claim = (operationId: string) => always({ op: 'any', args: [yes(n('sent')), { op: 'not', args: [{ happens: { operationId } }] }] })
		expect((await about(operations, claim('drive'))).ownerMissing).toBe('y')
		expect((await about(operations, claim('send'))).ownerMissing).toBeUndefined()
	})
})

describe('存下來的 ref 集合、合成的 Lifecycle 和已刪除的', () => {
	const people = noun('people', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { initial: [], ...SYSTEM })
	const chosen = noun('chosen', { type: 'set', of: { type: 'ref', list: 'people' } }, { initial: [], ...SYSTEM })
	const leave = does('leave', { people: { edit: { remove: { where: cmp('eq', { field: 'id' }, n('who')) } } } }, ['who'])

	it('集合指到的清單，和會讓它少一筆的操作都放', async () => {
		const space = await at([people, chosen, noun('who', TEXT), ...leave], always({ op: 'isEmpty', args: [n('chosen')] }))
		expect(space.about()).toEqual({ nouns: 'chosen people', operations: 'leave' })
		expect(space.why('people')).toBe('6 chosen')
	})

	it('合成的 Lifecycle，觸發任何一個 member 的都放', async () => {
		const flip = (event: string) => operation(event, [outcome('done', { events: [{ lifecycleId: 'tmp:duo', event }] })])
		expect(await about([pair('duo', SYSTEM), flip('flipLeft'), flip('flipBoth')], always({ state: { lifecycleId: 'tmp:duo', member: ['right'] }, in: ['off'] }))).toEqual({ lifecycles: 'duo', operations: 'flipBoth flipLeft' })
	})

	it('已刪除的操作不放，已刪除的 Rule 讀到的不算', async () => {
		const { world, id, names, claim } = await at([number('x'), number('y'), ...does('go', { x: plus('x') }), condition('go', cmp('gt', n('y'), int(0)))], always(cmp('gte', n('x'), int(0))))
		const without = (name: string) => relevantTo(new ExpressionWorld(world.resources.map(item => item.id === id(name) ? { ...item, deleted: true } : item)), claim())
		expect(names(without('goCheckcondition').nouns.keys())).toEqual(['x'])
		expect(names(without('go').operations.keys())).toEqual([])
	})
})
