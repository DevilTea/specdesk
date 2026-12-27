import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { environmentEvents } from '../src/platform/semantic/state-model/parts'
import { constructsUsed } from '../src/platform/semantic/state-model/constructs'
import { flowsOf } from '../src/platform/semantic/state-model/flows'
import { claimSubjectsOf, environmentTouches, operationTouches, ownerOf } from '../src/platform/semantic/state-model/subjects'
import { ExpressionWorld } from '../src/platform/semantic/expression-world'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, pair, predicated, rule, TEXT, yes } from './support/state-model'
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

describe('怎麼算用參數去找（D572 (3)(4)）', () => {
	const ID = { field: 'id' }
	const WHO = noun('person', { type: 'record', fields: [field('pid', TEXT), field('note', TEXT)] })
	const PIDS = noun('pids', { type: 'set', of: TEXT })
	const inPeople = (holds: Json): Json => ({ op: 'exists', list: 'people', as: 'p', holds })
	/** `go` 改車的趟數，帶一個參數，條件是這樣寫。 */
	const unclear = async (param: string, holds: Json, ...more: readonly SemanticOperation[]) => (await touch([WHO, PIDS, ...more, ...does('go', { trips: plus('trips') }, [param]), condition('go', holds)])).unclear
	const FOUND = ['lookup: car people']
	const fold = (arg: Json) => ({ op: 'foldCase', arg, letters: 'ascii' })

	it('參數包在 record 或清單裡，兩邊的先後和運算都不影響', async () => {
		expect(await unclear('person', inPeople(cmp('eq', ID, { noun: 'person', follow: ['pid'] })))).toEqual(FOUND)
		expect(await unclear('who', inPeople(cmp('neq', n('who'), ID)))).toEqual(FOUND)
		expect(await unclear('pids', inPeople(cmp('contains', n('pids'), ID)))).toEqual(FOUND)
		const wanted = noun('wanted', { type: 'list', fields: [field('pid', TEXT)] })
		expect(await unclear('wanted', { op: 'exists', list: 'wanted', as: 'w', holds: inPeople(cmp('eq', { field: 'id', of: 'p' }, { field: 'pid', of: 'w' })) }, wanted)).toEqual(FOUND)
	})

	it('經過 foldCase、if、公式都算', async () => {
		expect(await unclear('who', inPeople(cmp('eq', fold(ID), fold(n('who')))))).toEqual(FOUND)
		expect(await unclear('who', inPeople(cmp('eq', ID, { op: 'if', condition: cmp('gt', n('cap'), int(1)), then: n('who'), else: lit('text', 'a') })))).toEqual(FOUND)
		const formula = rule('tmp:folded', { expression: { formulas: { folded: { type: TEXT, expression: fold(n('who')) }, names: { type: { type: 'list', fields: [field('k', TEXT)] }, expression: { op: 'collect', list: 'people', of: { record: { k: fold(ID) } } } } } } })
		expect(await unclear('who', inPeople(cmp('eq', ID, { formula: 'folded' })), formula)).toEqual(FOUND)
		// 清單公式先把識別值換過，再拿來比。
		expect(await unclear('who', { op: 'exists', list: { formula: 'names' }, holds: cmp('eq', { field: 'k' }, n('who')) }, formula)).toEqual(FOUND)
	})

	it('和指到那份清單的 ref 比也算；和參數沒有關係的、別的欄位不算', async () => {
		const picks = noun('picks', { type: 'list', fields: [field('of', { type: 'ref', list: 'people' })] }, { initial: [], ...SYSTEM })
		const use = does('use', { picks: { edit: { remove: { where: cmp('eq', int(1), int(1)) } } } })
		expect(await unclear('who', { op: 'exists', list: 'picks', holds: cmp('eq', { field: 'of' }, n('who')) }, picks, ...use)).toEqual(FOUND)
		expect(await unclear('who', { op: 'all', args: [inPeople(cmp('eq', ID, lit('text', 'a'))), cmp('eq', n('who'), lit('text', 'b'))] })).toEqual([])
		expect(await unclear('person', inPeople(cmp('gt', { field: 'age' }, int(3))))).toEqual([])
		// 集合裡的 `ref` 參數。
		expect(await unclear('several', cmp('gte', n('cap'), int(0)), noun('several', { type: 'set', of: { type: 'ref', list: 'people' } }))).toEqual(FOUND)
	})

	it('沒有操作會改的清單也是整個系統一份', async () => {
		const catalog = noun('catalog', { type: 'list', identity: 'sku', fields: [field('sku', TEXT)] }, { initial: [{ sku: 'a' }] })
		const holds = { op: 'exists', list: 'catalog', holds: cmp('eq', { field: 'sku' }, n('who')) }
		expect(await unclear('who', holds, catalog)).toEqual(['lookup: car catalog'])
		// 屬於主體的清單，找的是那個主體自己的一筆。
		const own = noun('stops', { type: 'list', identity: 'at', fields: [field('at', TEXT)] }, { initial: [], ...of('car') })
		expect(await unclear('who', { op: 'exists', list: 'stops', holds: cmp('eq', { field: 'at' }, n('who')) }, own, ...does('park', { stops: { edit: { add: [{ record: { at: n('newId') } }] } } }, ['newId']))).toEqual([])
	})

	it('決策表的輸出：輸入讀到的識別欄位和參數都算', async () => {
		const table = (key: string, input: string) => rule(`tmp:${key}`, { decisionTable: { key, inputs: [input], outputs: [{ key: 'o', type: NUMBER }], hitPolicy: 'unique', rules: [{ key: 'yes', when: { [input]: true }, then: { o: '1' } }, { key: 'no', when: { [input]: false }, then: { o: '2' } }] } })
		const predicates = (values: Json) => rule('tmp:has', { expression: { predicates: Object.fromEntries(Object.entries(values).map(([key, predicate]) => [key, { predicate }])) } })
		const hasA = inPeople(cmp('eq', ID, lit('text', 'a')))
		const wanted = noun('wanted', NUMBER)
		const TIER = { output: 'tier.o' }
		expect(await unclear('wanted', cmp('eq', TIER, n('wanted')), wanted, predicates({ hasA }), table('tier', 'hasA'))).toEqual(FOUND)
		// 寫成 `if` 一樣。
		expect(await unclear('wanted', cmp('eq', { op: 'if', condition: { predicate: 'hasA' }, then: int(1), else: int(2) }, n('wanted')), wanted, predicates({ hasA }))).toEqual(FOUND)
		// 隔著另一張表，和參數、識別欄位剛好反過來。
		const again = rule('tmp:again', { decisionTable: { key: 'again', inputs: ['tier.o'], outputs: [{ key: 'o', type: NUMBER }], hitPolicy: 'unique', rules: [{ key: 'one', when: { 'tier.o': { lte: '1' } }, then: { o: '1' } }, { key: 'more', when: { 'tier.o': { gt: '1' } }, then: { o: '2' } }] } })
		expect(await unclear('wanted', cmp('eq', { output: 'again.o' }, n('wanted')), wanted, predicates({ hasA }), table('tier', 'hasA'), again)).toEqual(FOUND)
		const isB = cmp('eq', n('who'), lit('text', 'b'))
		expect(await unclear('who', cmp('eq', TIER, { op: 'if', condition: { predicate: 'hasA' }, then: int(1), else: int(2) }), predicates({ hasA, isB }), table('tier', 'isB'))).toEqual(FOUND)
		// 表的輸入和清單沒有關係的不算。
		expect(await unclear('wanted', cmp('eq', TIER, n('wanted')), wanted, predicates({ old: cmp('gt', n('cap'), int(1)) }), table('tier', 'old'))).toEqual([])
	})

	it('用得完的 fresh 照樣算，用不完的不算（D572 (3)）', async () => {
		const pick = (type: Json) => {
			const seats = noun('seats', { type: 'list', identity: 'no', fields: [field('no', type)] }, { initial: [], ...SYSTEM })
			const limit = rule('tmp:limit', { anchors: [{ operationId: 'go', kind: 'choice', outcome: 'done', predicate: 'limit' }], expression: { predicates: { limit: { predicate: { op: 'exists', list: 'seats', holds: cmp('eq', { field: 'no' }, n('seat')) } } } } })
			return [seats, noun('seat', type), noun('newSeat', type), ...does('arrive', { seats: { edit: { add: [{ record: { no: n('newSeat') } }] } } }, ['newSeat']), operation('go', [failure('refused'), outcome('done', { changes: ['trips'], choices: [{ noun: 'seat', fresh: true }] })]), effect('tmp:goEffect', 'go', 'done', { trips: plus('trips') }), limit]
		}
		const why = async (type: Json) => (await touch(pick(type))).unclear
		expect(await why({ type: 'integer', min: '1', max: '9' })).toEqual(['lookup: car seats'])
		expect(await why({ type: 'text', maxLength: 2 })).toEqual(['lookup: car seats'])
		expect(await why({ type: 'integer', min: '1' })).toEqual([])
		expect(await why(TEXT)).toEqual([])
	})

	it('挑的值和參數一樣，只影響挑它的結果；用不完的 fresh 不算', async () => {
		const go = (choice: Json) => [operation('go', [failure('refused'), outcome('done', { changes: ['trips'], choices: [choice] })]), effect('tmp:goEffect', 'go', 'done', { trips: plus('trips') }), rule('tmp:limit', { anchors: [{ operationId: 'go', kind: 'choice', outcome: 'done', predicate: 'limit' }], expression: { predicates: { limit: { predicate: inPeople(cmp('eq', ID, n('who'))) } } } })]
		const { world, id } = await relevanceSpace(cleanup, [...BASE, ...go({ noun: 'who' })], ANY)
		expect([...operationTouches(world, id('go')).unclear.values()].map(found => found.map(item => item.why))).toEqual([[], ['lookup']])
		expect((await touch(go({ noun: 'who', fresh: true }))).unclear).toEqual([])
	})

	it('主體寫了是哪一個名詞、這個操作卻沒有這個參數時也不知道（D572 (2)）', async () => {
		const person = inPeople(cmp('eq', ID, n('who')))
		expect((await touch([...does('go', { fails: plus('fails') }, ['who']), condition('go', person)])).unclear).toEqual(['lookup: account people'])
		expect((await touch([...does('go', { fails: plus('fails') }, ['who', 'account']), condition('go', person)])).unclear).toEqual([])
	})
})

describe('公式一層一層讀前一層兩次', () => {
	it('每一層只走一次：40 層也算得完', async () => {
		const small = { type: 'integer', min: '0', max: '9' }
		const layers = Array.from({ length: 40 }, (_, at) => {
			const before: Json = at === 0 ? n('cap') : { formula: `f${at - 1}` }
			return [`f${at}`, { type: small, expression: at % 2 === 0 ? cmp('max', before, before) : { op: 'if', condition: cmp('gt', n('level'), int(2)), then: before, else: before } }]
		})
		const deep = [noun('level', small, { initial: '0', ...of('car') }), noun('wanted', small), rule('tmp:deep', { expression: { formulas: Object.fromEntries(layers) } }), ...does('go', { level: { formula: 'f39' } }, ['wanted']), condition('go', { op: 'exists', list: 'people', holds: cmp('eq', { op: 'min', args: [{ field: 'age' }, { formula: 'f39' }] }, n('wanted')) })]
		const space = await relevanceSpace(cleanup, [...BASE, ...deep], { c: { kind: 'invariant', assert: cmp('gte', n('level'), int(0)) } })
		expect(space.about().nouns).toContain('level')
		expect(space.names(flowsOf(space.world).groupOf(space.id('level')).map(place => place.noun))).toEqual(['cap', 'level'])
		expect(constructsUsed(space.world, space.relevant(), space.claim(), space.id('claims')).has('op:max:integer')).toBe(true)
	})
})

describe('合成的 Lifecycle、whenExists、操作欄和已刪除的', () => {
	it('合成的 Lifecycle 讀哪一個 member 都是同一種主體', async () => {
		expect(await touch([pair('duo'), ...does('go', { total: plus('total') }), condition('go', { state: { lifecycleId: 'tmp:duo', member: ['left'] }, in: ['on'] })])).toEqual(clear('duo'))
	})

	it('whenExists 換成的結果沒有碰到別的', async () => {
		const visit = lamp('visit', { per: { nounId: 'account' } })
		expect(await touch([visit, operation('go', [failure('taken'), outcome('done', { creates: 'tmp:visit', whenExists: 'taken' })], ['account'])])).toEqual(clear('account', { created: 'account' }))
	})

	it('好幾個操作共用的表，只算適用這個操作的列會看的欄', async () => {
		const table = rule('tmp:table', { anchors: [{ operationId: 'go', kind: 'condition' }, { operationId: 'stay', kind: 'condition' }], decisionTable: { key: 'decides', inputs: [{ operation: true }, 'sent', 'trips'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
			{ key: 'a', when: { operation: 'go', sent: true }, then: { result: 'done' } }, { key: 'b', when: { operation: 'go', sent: false }, then: { result: 'refused' } },
			{ key: 'c', when: { operation: 'stay', trips: { gt: '2' } }, then: { result: 'done' } }, { key: 'd', when: { operation: 'stay', trips: { lte: '2' } }, then: { result: 'refused' } },
		] } })
		const both = [...does('go', {}), ...does('stay', {}), table]
		expect(await touch(both)).toEqual(clear('order'))
		expect(await touch(both, 'stay')).toEqual(clear('car'))
	})

	it('已刪除的操作和 Rule 不算', async () => {
		const { world, id, names } = await relevanceSpace(cleanup, [...BASE, ...does('go', { trips: plus('trips') }), condition('go', yes(n('sent')))], ANY)
		const without = (...gone: readonly string[]) => new ExpressionWorld(world.resources.map(item => gone.some(name => item.id === id(name)) ? { ...item, deleted: true } : item))
		expect(names(operationTouches(world, id('go')).subjects)).toEqual(['car', 'order'])
		expect(names(operationTouches(without('goCheckcondition'), id('go')).subjects)).toEqual(['car'])
		expect(names(operationTouches(without('go'), id('go')).subjects)).toEqual([])
		// 唯一會改它的操作刪掉之後，就不是有操作會改的了。
		expect(ownerOf(without('changeAll', 'changeAllEffect'), id('bare')).kind).toBe('shared')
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
