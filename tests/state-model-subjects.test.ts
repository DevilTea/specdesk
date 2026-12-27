import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { environmentEvents } from '../src/platform/semantic/state-model/parts'
import { claimSubjectsOf, environmentTouches, operationTouches, ownerOf } from '../src/platform/semantic/state-model/subjects'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, predicated, rule, TEXT, yes } from './support/state-model'
import { relevanceSpace } from './support/state-relevance'

// 資料屬於誰、操作碰到哪幾種主體、知不知道是哪一對，和主張說的是誰（17 §1.1、§1.3、§2；D554、D560）。答案照 17 章手推。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const NUMBER = { type: 'integer' }
const BOOL = { type: 'boolean' }
const n = (key: string): Json => ({ noun: key })
const of = (lifecycle: string) => ({ per: { lifecycleId: `tmp:${lifecycle}` } })
const SYSTEM = { per: 'system' }
const plus = (key: string): Json => cmp('add', n(key), int(1))
const does = (key: string, set: Json, params: readonly string[] = [], extra: Json = {}): readonly SemanticOperation[] => [operation(key, [failure('refused'), outcome('done', { changes: Object.keys(set), ...extra })], params), ...(Object.keys(set).length === 0 ? [] : [effect(`tmp:${key}Effect`, key, 'done', set)])]
const condition = (key: string, predicate: Json, kind = 'condition') => predicated(kind, `tmp:${key}Check${kind}`, key, 'refused', predicate)
const ANY: Json = { c: { kind: 'invariant', assert: cmp('eq', int(1), int(1)) } }

/** 訂單、車和帳號（帳號由名詞指出來），一份整個系統的紀錄和一份清單。 */
const BASE: readonly SemanticOperation[] = [
	lamp('order'),
	lamp('car'),
	noun('account', TEXT),
	noun('sent', BOOL, { initial: false, ...of('order') }),
	noun('trips', NUMBER, { initial: '0', ...of('car') }),
	noun('fails', NUMBER, { initial: '0', per: { nounId: 'account' } }),
	noun('total', NUMBER, { initial: '0', ...SYSTEM }),
	noun('bare', NUMBER, { initial: '0' }),
	noun('cap', NUMBER, { initial: '3' }),
	noun('people', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('age', NUMBER)] }, { initial: [], ...SYSTEM }),
	noun('who', TEXT),
	noun('newId', TEXT),
	noun('personRef', { type: 'list', fields: [field('of', { type: 'ref', list: 'people' })] }),
	rule('tmp:sum', { expression: { formulas: { sum: { type: NUMBER, expression: plus('trips') } } } }),
	noun('shown', NUMBER, { definedBy: { formula: 'sum' } }),
	...does('changeAll', { sent: lit('boolean', true), trips: plus('trips'), fails: plus('fails'), total: plus('total'), bare: plus('bare'), people: { op: 'map', set: { age: int(1) } } }),
]

/** 一個操作碰到誰，和 `done` 那個結果為什麼不知道是哪一對。 */
async function touch(operations: readonly SemanticOperation[], key = 'go') {
	const { world, id, names } = await relevanceSpace(cleanup, [...BASE, ...operations], ANY)
	const found = operationTouches(world, id(key))
	const done = world.operation(id(key))!.outcomes.find(item => item.key === 'done')!
	return {
		subjects: names(found.subjects).join(' '),
		unclear: found.unclear.get(done.id)!.map(item => `${item.why}: ${names(item.why === 'pair' ? item.subjects : item.why === 'unwritten' ? item.nouns : [item.subject, ...item.lists]).join(' ')}`),
		created: names(found.created.keys()).join(' '),
		createdAndChanged: names(found.createdAndChanged).join(' '),
	}
}
const clear = (subjects: string, extra: Json = {}) => ({ subjects, unclear: [], created: '', createdAndChanged: '', ...extra })

describe('資料屬於誰', () => {
	it('照 per 一路指到最後；沒有操作會改的不屬於誰，由定義算出的沒有自己的值', async () => {
		const { world, id, names } = await relevanceSpace(cleanup, [...BASE, lamp('payment', of('order')), noun('paid', NUMBER, { initial: '0', ...of('payment') }), noun('level', NUMBER, { outside: 'fixed', ...of('car') }), ...does('pay', { paid: plus('paid') })], ANY)
		const owner = (key: string) => {
			const found = ownerOf(world, id(key))
			return found.kind === 'subject' ? names([found.subject])[0] : found.kind
		}
		expect(['sent', 'paid', 'fails', 'level', 'total', 'bare', 'cap', 'shown', 'who'].map(key => [key, owner(key)])).toEqual([
			['sent', 'order'], ['paid', 'order'], ['fails', 'account'], ['level', 'car'], ['total', 'system'], ['bare', 'unwritten'], ['cap', 'shared'], ['shown', 'none'], ['who', 'none'],
		])
	})
})

describe('一個操作碰到哪幾種主體', () => {
	it('條件、公式、effect 讀到的和改的都算，狀態和事件也算', async () => {
		expect(await touch([...does('go', { total: n('shown') })])).toEqual(clear('car'))
		expect(await touch([...does('go', { trips: int(0) })])).toEqual(clear('car'))
		expect(await touch([...does('go', {}), condition('go', yes(n('sent')))])).toEqual(clear('order'))
		expect(await touch([...does('go', {}), condition('go', { state: { lifecycleId: 'tmp:order' }, in: ['on'] })])).toEqual(clear('order'))
		expect(await touch([...does('go', {}, [], { events: [{ lifecycleId: 'tmp:order', event: 'turnOn' }] })])).toEqual(clear('order'))
	})

	it('整個系統的、設定和同名的參數不算', async () => {
		expect(await touch([...does('go', { total: n('cap') }, ['fails']), condition('go', cmp('lt', n('fails'), n('cap')))])).toEqual(clear(''))
	})

	it('失敗的結果碰到的也算', async () => {
		expect(await touch([operation('go', [failure('refused', { changes: ['trips'] }), outcome('done')])])).toEqual(clear('car'))
	})
})

describe('兩種以上：每一種都指得出來才知道是哪一對', () => {
	const both = (extra: Json = {}) => ({ fails: plus('fails'), sent: lit('boolean', true), ...extra })

	it('只有一種的不用指', async () => {
		expect(await touch([...does('go', { sent: lit('boolean', true), total: plus('total') })])).toEqual(clear('order'))
	})

	it('有一種沒有參數指出來就不知道', async () => {
		expect(await touch([...does('go', both(), ['account'])])).toEqual(clear('account order', { unclear: ['pair: account order'] }))
	})

	it('每一種都有參數或挑的值指出來就知道', async () => {
		const visit = [noun('orderId', TEXT), lamp('visit', { per: { nounId: 'orderId' } }), noun('seen', BOOL, { initial: false, ...of('visit') })]
		const set = { fails: plus('fails'), seen: lit('boolean', true) }
		expect(await touch([...visit, ...does('go', set, ['account', 'orderId'])])).toEqual(clear('account orderId'))
		expect(await touch([...visit, ...does('go', set, ['account'], { choices: [{ noun: 'orderId' }] })])).toEqual(clear('account orderId'))
		expect(await touch([...visit, ...does('go', set, ['account'])])).toEqual(clear('account orderId', { unclear: ['pair: account orderId'] }))
	})

	it('這次建立的不算；剩下兩種時照樣要指出來', async () => {
		const create = { creates: 'tmp:order' }
		expect(await touch([...does('go', { fails: plus('fails') }, [], create)])).toEqual(clear('account order', { created: 'order' }))
		expect(await touch([...does('go', { fails: plus('fails'), trips: plus('trips') }, ['account'], create)])).toEqual(clear('account car order', { created: 'order', unclear: ['pair: account car'] }))
	})
})

describe('用參數去找整個系統一份的清單', () => {
	const found = (side: Json = { field: 'id' }): Json => ({ op: 'exists', list: 'people', holds: cmp('eq', side, n('who')) })

	it('碰到的主體沒有指出來時，不知道怎麼對應', async () => {
		expect(await touch([...does('go', { trips: plus('trips') }, ['who']), condition('go', found())])).toEqual(clear('car', { unclear: ['lookup: car people'] }))
		expect(await touch([...does('go', { trips: plus('trips') }, ['personRef'])])).toEqual(clear('car', { unclear: ['lookup: car people'] }))
		expect(await touch([...does('go', { trips: plus('trips'), people: { edit: { remove: { where: cmp('eq', n('who'), { field: 'id' }) } } } }, ['who'])])).toEqual(clear('car', { unclear: ['lookup: car people'] }))
	})

	it('指得出來、沒有碰到主體、只有 permission 找、和別的欄位比，都不算', async () => {
		expect(await touch([...does('go', { fails: plus('fails') }, ['who', 'account']), condition('go', found())])).toEqual(clear('account'))
		expect(await touch([...does('go', { total: plus('total') }, ['who']), condition('go', found())])).toEqual(clear(''))
		expect(await touch([...does('go', { trips: plus('trips') }, ['who']), condition('go', found(), 'permission')])).toEqual(clear('car'))
		expect(await touch([noun('age', NUMBER), ...does('go', { trips: plus('trips') }, ['age']), condition('go', { op: 'exists', list: 'people', holds: cmp('eq', { field: 'age' }, n('age')) })])).toEqual(clear('car'))
	})
})

describe('沒有寫屬於誰的名詞、建立又改', () => {
	it('讀到或改到有操作會改、又沒有寫 per 的，不知道有沒有碰到別種', async () => {
		expect(await touch([...does('go', { sent: lit('boolean', true), bare: int(0) })])).toEqual(clear('order', { unclear: ['unwritten: bare'] }))
		expect(await touch([...does('go', { total: n('bare') })])).toEqual(clear('', { unclear: ['unwritten: bare'] }))
	})

	it('一個結果建立、另一個結果改同一種的列出來；同一個結果的不算', async () => {
		const make = (failed: Json) => [operation('go', [failure('refused', failed), outcome('done', { creates: 'tmp:order', changes: ['sent'] })])]
		expect(await touch(make({ changes: ['sent'] }))).toEqual(clear('order', { created: 'order', createdAndChanged: 'order' }))
		expect(await touch(make({}))).toEqual(clear('order', { created: 'order' }))
	})
})

describe('環境事件', () => {
	it('條件讀到別種主體時不知道是哪一對，只讀自己的知道', async () => {
		const guard = (input: string) => rule('tmp:guard', { anchors: [{ lifecycleId: 'tmp:order', kind: 'condition', event: 'turnOn' }], decisionTable: { key: 'guard', inputs: [input], outputs: [{ key: 'ok', type: BOOL }], hitPolicy: 'unique', rules: [{ key: 'all', then: { ok: true } }], guards: [{ event: 'turnOn', output: 'ok', values: [true] }] } })
		const unclear = async (input: string) => {
			const { world, id } = await relevanceSpace(cleanup, [...BASE, guard(input)], ANY)
			return environmentEvents(world, id('order')).filter(event => event.tables.length > 0).map(event => environmentTouches(world, event).unclear.map(item => item.why))
		}
		expect(await unclear('sent')).toEqual([[]])
		expect(await unclear('trips')).toEqual([['pair']])
	})
})

describe('主張說的是誰', () => {
	const said = async (claim: Json, ...more: readonly SemanticOperation[]) => {
		const space = await relevanceSpace(cleanup, [...BASE, ...more], { c: { kind: 'invariant', ...claim } })
		const { subjects, named } = claimSubjectsOf(space.world, space.claim())
		return [space.names(subjects).join(' '), space.names(named).join(' ')]
	}
	const drive = does('drive', { trips: plus('trips') })
	const never = (operationId: string) => ({ op: 'not', args: [{ happens: { operationId } }] })

	it('讀到誰的資料或狀態就是說誰', async () => {
		expect(await said({ assert: cmp('gte', n('trips'), int(0)) })).toEqual(['car', ''])
		expect(await said({ assert: { state: { lifecycleId: 'tmp:order' }, in: ['on'] } })).toEqual(['order', ''])
		expect(await said({ assert: { op: 'any', args: [yes(n('sent')), cmp('gte', n('shown'), int(0))] } })).toEqual(['car order', ''])
	})

	it('讀到的都是整個系統的，看 happens 的操作碰到誰；讀到了主體就不看', async () => {
		expect(await said({ assert: never('drive') }, ...drive)).toEqual(['car', ''])
		expect(await said({ assert: { op: 'any', args: [never('drive'), cmp('gte', n('total'), int(0))] } }, ...drive)).toEqual(['car', ''])
		expect(await said({ assert: { op: 'any', args: [never('drive'), yes(n('sent'))] } }, ...drive)).toEqual(['order', ''])
		expect(await said({ assert: cmp('gte', n('total'), int(0)) })).toEqual(['', ''])
	})

	it('for 列了指出主體的名詞就是說它，列別的不是', async () => {
		expect(await said({ for: ['account'], assert: cmp('gte', n('total'), int(0)) })).toEqual(['account', 'account'])
		expect(await said({ for: ['who'], assert: cmp('gte', n('total'), int(0)) })).toEqual(['', ''])
	})
})
