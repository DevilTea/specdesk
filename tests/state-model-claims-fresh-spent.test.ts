import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, any, claimSpace, does, FALSE, flag, n, not, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, predicated, TEXT, yes } from './support/state-model'

// 值用得完的 `fresh`（17 §1.1、§5.1〔共識：D556〕）。答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const at = (operations: readonly SemanticOperation[], claims: Json) => claimSpace(cleanup, operations, claims)

const within = (min: number, max: number) => ({ type: 'integer', min: String(min), max: String(max) })
const enumOf = (...values: readonly string[]): Json => ({ type: 'enum', values })
const letter = (value: string) => lit('enum', value)
const fresh = (...keys: readonly string[]): Json => ({ choices: keys.map(key => ({ noun: key, fresh: true })) })
const same = (left: string, right: string) => cmp('eq', n(left), n(right))
const always = (assert: Json, extra: Json = {}): Json => ({ kind: 'invariant', assert, ...extra })
const reach = (assert: Json, extra: Json = {}): Json => ({ kind: 'reachability', assert, ...extra })
const back = (assert: Json, extra: Json = {}): Json => ({ kind: 'recoverability', assert, ...extra })
const count = (list: string): Json => ({ op: 'count', list, as: 'r' })
const listed = (key: string, type: Json, extra: Json = {}) => noun(key, { type: 'list', identity: 'id', fields: [field('id', type)] }, { ...SYSTEM, initial: [], ...extra })
const add = (list: string, value: string): Json => ({ [list]: { edit: { add: [{ record: { id: n(value) } }] } } })
const clear = (list: string): Json => ({ [list]: { edit: { remove: { as: 'r', where: yes(TRUE) } } } })
/** 一直做不到的條件。 */
const NEVER = yes(n('off'))

describe('用得完的：全部用過就挑不到（17 §1.1）', () => {
	const book = (most: number, type: Json = within(1, 3)) => [noun('room', type), listed('used', { noun: 'tmp:room' }), ...does('book', add('used', 'room'), { when: cmp('lt', count('used'), int(most)), extra: fresh('room') })]

	it('條件先擋住時用不完，成立；擋不住時不知道會變成什麼', async () => {
		const claims = { c: always(cmp('lte', count('used'), int(3))) }
		const three = await at(book(3), claims)
		expect([three.ask(), three.limits()]).toEqual(['holds', []])
		expect((await at(book(4), claims)).ask()).toBe('undecided choice_impossible(book done room)')
	})

	it('挑過的，從清單刪掉之後還是用過了；參數給的不算', async () => {
		const claims = { c: always(cmp('lte', count('used'), int(2))) }
		const free = does('free', clear('used'), { when: cmp('gt', count('used'), int(0)) })
		for (const type of [within(1, 3), enumOf('A', 'B', 'C')]) {
			expect((await at([...book(2, type), ...free], claims)).ask()).toBe('undecided choice_impossible(book done room)')
			const given = await at([...book(2, type).slice(0, 2), ...free, ...does('book', add('used', 'room'), { params: ['room'], when: all(cmp('lt', count('used'), int(2)), not({ op: 'exists', list: 'used', as: 'r', holds: cmp('eq', { field: 'id', of: 'r' }, n('room')) })) })], claims)
			expect([given.ask(), given.limits()]).toEqual(['holds', []])
		}
	})

	it('起始值還在時挑不到，改掉之後就能再挑到；挑過的不能', async () => {
		const spec = (most: number) => [noun('z', within(1, 4)), noun('now', within(1, 4), { ...SYSTEM, initial: '3' }), noun('before', within(1, 4), { ...SYSTEM, initial: '4' }), number('times', 0), ...does('pick', { now: n('z'), before: n('now'), times: plus('times', 1) }, { when: cmp('lt', n('times'), int(most)), extra: fresh('z') })]
		const times = (value: number) => cmp('eq', n('times'), int(value))
		const space = await at(spec(3), {
			first: reach(all(times(1), cmp('eq', n('now'), int(3)))),
			later: reach(all(times(3), cmp('eq', n('now'), int(3)))),
			again: always(not(same('now', 'before'))),
			most: always(cmp('lte', n('times'), int(3))),
		})
		expect(space.ask('first')).toBe('fails')
		expect(space.ask('later')).toMatch(/^holds/u)
		expect(space.ask('again')).toBe('holds')
		expect(space.ask('most')).toBe('holds')
		// 四個都挑過，第五次挑不到。
		expect((await at(spec(4), { c: always(cmp('lte', n('times'), int(4))) })).ask()).toBe('holds')
		expect((await at(spec(5), { c: always(cmp('lte', n('times'), int(5))) })).ask()).toBe('undecided choice_impossible(pick done z)')
	})

	it('boolean 也用得完', async () => {
		const spec = (most: number) => [noun('z', { type: 'boolean' }), flag('last'), number('times', 0), ...does('pick', { last: n('z'), times: plus('times', 1) }, { when: cmp('lt', n('times'), int(most)), extra: fresh('z') })]
		const claims = { c: always(cmp('lte', n('times'), int(9))), d: reach(all(cmp('eq', n('times'), int(1)), not(yes(n('last'))))) }
		const two = await at(spec(2), claims)
		expect(two.ask()).toBe('holds')
		expect(two.ask('d')).toBe('fails')
		expect((await at(spec(3), claims)).ask()).toBe('undecided choice_impossible(pick done z)')
	})

	it('`choices` 的限制擋掉剩下的：挑不到', async () => {
		const spec = [...book(3), predicated('choice', 'tmp:low', 'book', 'done', cmp('lt', n('room'), int(3)))]
		expect((await at(spec, { c: always(cmp('lte', count('used'), int(3))) })).ask()).toBe('undecided choice_impossible(book done room)')
		const two = [...book(2), predicated('choice', 'tmp:low', 'book', 'done', cmp('lt', n('room'), int(3)))]
		expect((await at(two, { c: always(cmp('lte', count('used'), int(3))) })).ask()).toBe('holds')
	})
})

describe('只避開同一組的（17 §1.1「怎麼算同一組」）', () => {
	const TWO = within(1, 2)
	/** 桌號和樓層各挑一次。 */
	const both = (more: readonly SemanticOperation[] = []) => [flag('off'), noun('tno', TWO), noun('fno', TWO), listed('tables', TWO), listed('floors', TWO), ...does('table', add('tables', 'tno'), { when: cmp('lt', count('tables'), int(1)), extra: fresh('tno') }), ...does('floor', add('floors', 'fno'), { when: cmp('lt', count('floors'), int(1)), extra: fresh('fno') }), ...more]
	const clash: Json = { op: 'exists', list: 'tables', as: 't', holds: { op: 'exists', list: 'floors', as: 'f', holds: cmp('eq', { field: 'id', of: 't' }, { field: 'id', of: 'f' }) } }

	it('不在同一組的不避開：桌號和樓層可以一樣，主張問了也不改變', async () => {
		const space = await at(both(), { c: always(not(clash)), r: reach(clash) })
		expect(space.ask('c')).toMatch(/^fails/u)
		expect(space.ask('r')).toMatch(/^holds/u)
	})

	it('原封不動存過去就是同一組，就算那個操作做不到', async () => {
		const copies: readonly Json[] = [n('fno'), { op: 'if', condition: yes(n('off')), then: n('fno'), else: int(1) }, { op: 'min', args: [n('fno'), int(2)] }]
		for (const value of copies) {
			const space = await at(both(does('copy', { tables: { edit: { add: [{ record: { id: value } }] } } }, { params: ['fno'], when: NEVER })), { c: always(not(clash)), r: reach(clash) })
			expect(space.ask('c')).toBe('holds')
			expect(space.ask('r')).toBe('fails')
		}
	})

	it('比較不算，算過的也不算', async () => {
		const others = [does('match', { off: FALSE }, { params: ['tno', 'fno'], when: same('tno', 'fno') }), does('next', { tables: { edit: { add: [{ record: { id: cmp('sub', n('fno'), int(1)) } }] } } }, { params: ['fno'], when: all(NEVER, cmp('gt', n('fno'), int(1))) })]
		for (const more of others) expect((await at(both(more), { r: reach(clash) })).ask('r')).toMatch(/^holds/u)
	})

	it('這次的參數、同一個結果挑的其他值：只有同一組的要不同', async () => {
		const spec = (more: readonly SemanticOperation[] = []) => [flag('off'), noun('p', TWO), noun('z', TWO), noun('given', TWO, { ...SYSTEM, initial: '1' }), noun('last', TWO, { ...SYSTEM, initial: '1' }), flag('did'), ...does('pick', { given: n('p'), last: n('z'), did: TRUE }, { params: ['p'], when: not(yes(n('did'))), extra: fresh('z') }), ...more]
		const claims = { c: reach(all(yes(n('did')), same('given', 'last'))) }
		expect((await at(spec(), claims)).ask()).toMatch(/^holds/u)
		// 連成一組之後，起始的 1 用過了，只挑得到 2，參數就不能是 2。
		expect((await at(spec(does('link', { given: n('last') }, { when: NEVER })), claims)).ask()).toMatch(/^undecided .*choice_impossible/u)
		const two = (more: readonly SemanticOperation[] = []) => [flag('off'), noun('a', within(1, 3)), noun('b', within(1, 3)), noun('x', within(1, 3), { ...SYSTEM, initial: '1' }), noun('y', within(1, 3), { ...SYSTEM, initial: '1' }), flag('did'), ...does('pick', { x: n('a'), y: n('b'), did: TRUE }, { when: not(yes(n('did'))), extra: fresh('a', 'b') }), ...more]
		const equal = { c: reach(all(yes(n('did')), same('x', 'y'))) }
		expect((await at(two(), equal)).ask()).toMatch(/^holds/u)
		expect((await at(two(does('link', { x: n('y') }, { when: NEVER })), equal)).ask()).toBe('fails')
	})
})

describe('要看到用完過才能說成立（17 §5.1）', () => {
	const LOG = noun('log', { type: 'list', fields: [field('x', { type: 'boolean' })] }, { ...SYSTEM, initial: [] })
	const logged: Json = { log: { edit: { add: [{ record: { x: TRUE } }] } } }
	const room = (most: number, value = '1') => [noun('room', within(1, most)), noun('now', within(1, most), { ...SYSTEM, initial: value }), number('times', 0)]

	it('清單放不下而擋住時，差幾筆就加幾筆，看到用完', async () => {
		expect((await at([...room(4), LOG, ...does('book', { now: n('room'), ...logged }, { extra: fresh('room') })], { c: always(cmp('gte', n('now'), int(1))) })).ask()).toMatch(/^undecided .*choice_impossible\(book done room\)/u)
	})

	it('用掉值的操作被擋住時，用完過才成立', async () => {
		// `back` 改到同一組的 `now`（值不變），紀錄一直變多，一定會被擋。
		const spec = (most: number, set: Json, more: readonly SemanticOperation[], when: Json = cmp('neq', { op: 'count', list: 'log', as: 'r' }, int(1000))) => [...room(most), ...more, ...does('book', { now: n('room'), times: plus('times', 1) }, { when: cmp('lt', n('times'), int(2)), extra: fresh('room') }), ...does('back', { now: n('now'), ...set }, { when })]
		const claims = { c: always(cmp('gte', n('now'), int(1))) }
		const seen = await at(spec(2, logged, [LOG]), claims)
		expect([seen.ask(), seen.limits()]).toEqual(['holds', ['log<=2']])
		expect((await at(spec(3, logged, [LOG]), claims)).ask()).toBe('undecided fresh_not_exhausted(book done room log)')
		// 值太多、沒有全部試的，多放幾筆也看不到用完。
		const many = await at(spec(100, logged, [LOG]), claims)
		expect(many.ask()).toMatch(/^undecided fresh_not_exhausted\(book done room log\)/u)
		expect([...many.answer().rows.values()]).toEqual([2])
		// 數字的上限也一樣。
		const counted = [number('k', 0)]
		const below = cmp('neq', n('k'), int(-3))
		expect((await at(spec(2, { k: plus('k', 1) }, counted, below), claims)).ask()).toBe('holds')
		expect((await at(spec(3, { k: plus('k', 1) }, counted, below), claims)).ask()).toBe('undecided fresh_not_exhausted(book done room k)')
	})

	const ACCOUNT = { per: { nounId: 'tmp:acc' } }
	it('別的主體要多到能把值用完：房間比放的主體多，就看不到', async () => {
		const spec = (most: number) => [noun('acc', TEXT), noun('room', within(1, most)), flag('has', false, ACCOUNT), noun('mine', { ...within(1, most), optional: true }, { ...ACCOUNT, initial: null }), ...does('take', { mine: n('room'), has: TRUE }, { params: ['acc'], when: not(yes(n('has'))), extra: fresh('room') })]
		const claims = { c: back(yes(n('has'))) }
		expect((await at(spec(2), claims)).ask()).toMatch(/^undecided .*choice_impossible/u)
		expect((await at(spec(9), claims)).ask()).toMatch(/^undecided .*fresh_not_exhausted\(take done room .*acc\)/u)
	})

	it('主體由操作建立：放滿才剛好用完的不算，下一個會不會挑不到看不到', async () => {
		const spec = (most: number) => [noun('acc', TEXT), lamp('member', { per: { nounId: 'tmp:acc' } }), operation('join', [failure('there'), outcome('done', { creates: 'tmp:member', whenExists: 'there' })], ['acc']), noun('room', within(1, most)), flag('has', false, ACCOUNT), noun('mine', { ...within(1, most), optional: true }, { ...ACCOUNT, initial: null }), ...does('take', { mine: n('room'), has: TRUE }, { params: ['acc'], when: not(yes(n('has'))), extra: fresh('room') })]
		for (const most of [2, 3, 4]) expect((await at(spec(most), { c: back(yes(n('has'))) })).ask(), String(most)).toMatch(/^undecided .*(?:fresh_not_exhausted|choice_impossible)\(take done room/u)
	})

	it('主體由操作建立、又沒有因為放滿被擋下來時，不用看', async () => {
		const CAR = { per: { lifecycleId: 'tmp:car' } }
		const spec = (most: number, rooms: number) => [lamp('car'), number('made', 0), noun('room', within(1, rooms)), flag('has', false, CAR), noun('mine', { ...within(1, rooms), optional: true }, { ...CAR, initial: null }), operation('make', [failure('full'), outcome('done', { creates: 'tmp:car', changes: ['made'] })]), effect('tmp:makeEffect', 'make', 'done', { made: plus('made', 1) }), predicated('condition', 'tmp:makeCheck', 'make', 'full', cmp('lt', n('made'), int(most))), ...does('take', { mine: n('room'), has: TRUE }, { when: not(yes(n('has'))), extra: fresh('room') })]
		const claims = { c: back(yes(n('has'))) }
		expect((await at(spec(2, 3), claims)).ask()).toBe('holds')
		expect((await at(spec(3, 2), claims)).ask()).toMatch(/^undecided .*choice_impossible/u)
	})

	it('別的主體現在存著的也避開，不是用 `fresh` 挑的也算', async () => {
		const MINE = { per: { nounId: 'tmp:who' } }
		const own = (who: string, room: number) => all(cmp('eq', n('who'), letter(who)), cmp('eq', n('room'), int(room)))
		const spec = (last: number) => [noun('who', enumOf('A', 'B')), noun('room', within(1, last)), flag('has', false, MINE), noun('mine', { ...within(1, last), optional: true }, { ...MINE, initial: null }), number('puts', 0), flag('done'), noun('got', { ...within(1, last), optional: true }, { ...SYSTEM, initial: null }), ...does('put', { mine: n('room'), has: TRUE, puts: plus('puts', 1) }, { params: ['who', 'room'], when: all(not(yes(n('has'))), any(own('A', 1), own('B', 2))) }), ...does('pick', { got: n('room'), done: TRUE }, { when: all(cmp('eq', n('puts'), int(2)), not(yes(n('done')))), extra: fresh('room') })]
		const claims = { c: reach(all(yes(n('done')), yes(n('has')))) }
		expect((await at(spec(2), claims)).ask()).toMatch(/^undecided .*choice_impossible/u)
		expect((await at(spec(3), claims)).ask()).toMatch(/^holds .*pick\(room=3\)/u)
	})
})

describe('永遠不會有的那一個不問（17 §2〔共識：D588、D592〕）', () => {
	const life = (key: string) => lamp(`${key}Life`, { per: { nounId: `tmp:${key}` } })
	const per = (key: string) => ({ per: { nounId: `tmp:${key}` } })
	const NUMBER = { type: 'integer' }
	/** 用 `fresh` 建立 `key`；`when` 是條件。 */
	const create = (key: string, { when, extra = {}, params = [] }: Readonly<{ when?: Json; extra?: Json; params?: readonly string[] }> = {}) => [
		operation(`add${key}`, [...when ? [failure('refused')] : [], ...params.length > 0 ? [failure('there')] : [], outcome('done', { creates: `tmp:${key}Life`, ...params.length > 0 ? { whenExists: 'there' } : fresh(key), ...extra })], params),
		...when ? [predicated('condition', `tmp:add${key}Check`, `add${key}`, 'refused', when)] : [],
	]
	/** 每一台車都走得到 `gone`。`when` 是開走的條件。 */
	const car = (type: Json, when?: Json) => [noun('car', type), life('car'), flag('gone', false, per('car')), ...does('drive', { gone: TRUE }, { params: ['car'], ...when ? { when } : {} })]
	const gone = { c: reach(yes(n('gone'))) }
	const value = (type: Json, text: string): Json => lit(type.type as string, text)
	/** 哪些名字沒有問。 */
	const excluded = (space: Awaited<ReturnType<typeof at>>, claim = 'c') => {
		const found = space.answer(claim)
		return found.status === 'holds' ? (found.excluded ?? []).map(names => [...names.values()].join()).sort() : found.status
	}
	const KINDS = [['文字', TEXT, 'ab', 'zz'], ['整數', NUMBER, '5', '0']] as const

	it.each(KINDS)('%s：無關的清單一開始就有的，挑不到，不問', async (_, type, held) => {
		const space = await at([...car(type), ...create('car'), listed('o', type, { initial: [{ id: held }] })], gone)
		expect(space.ask()).toMatch(/^holds/u)
		expect(excluded(space)).toEqual([held])
	})

	it.each(KINDS)('%s：建立之前一定先存了同一個值', async (name, type, held, start) => {
		const spec = [...car(type), ...create('car', { when: yes(n('hit')) }), flag('hit'), noun('other', type, { ...SYSTEM, initial: start }), ...does('lay', { other: value(type, held), hit: TRUE }), ...does('tie', { hit: TRUE }, { params: ['car'], when: all(yes(n('hit')), same('car', 'other')) })]
		const space = await at(spec, gone)
		expect(space.ask()).toMatch(name === '文字' ? /^holds/u : /^(?:holds|undecided)/u)
	})

	it.each(KINDS)('%s：存的值之後清得掉', async (name, type, held, start) => {
		const spec = [...car(type, not(cmp('eq', n('car'), value(type, held)))), ...create('car', { when: yes(n('hit')) }), flag('hit'), noun('other', type, { ...SYSTEM, initial: start }), ...does('lay', { other: value(type, held), hit: TRUE }), ...does('wipe', { other: value(type, start) }), ...does('tie', { hit: TRUE }, { params: ['car'], when: all(yes(n('hit')), same('car', 'other')) })]
		const space = await at(spec, gone)
		// 寫出來的有關的文字，清掉之後照樣避開；整數清掉就挑得到，那一台走不到（D590）。
		if (name === '文字') {
			expect(space.ask()).toMatch(/^holds/u)
			expect(excluded(space)).toContain(held)
		}
		else expect(space.ask()).toMatch(/^(?:fails|undecided)/u)
	})

	it.each(KINDS)('%s：一開始就存著，要兩個數差很多才清得掉', async (name, type, held, start) => {
		const spec = [...car(type, not(cmp('eq', n('car'), value(type, held)))), ...create('car'), noun('q', NUMBER), noun('r', NUMBER), noun('other', type, { ...SYSTEM, initial: held }), ...does('wipe', { other: value(type, start) }, { params: ['q', 'r'], when: cmp('gt', cmp('sub', n('q'), n('r')), int(17)) }), flag('tied'), ...does('tie', { tied: TRUE }, { params: ['car'], when: same('car', 'other') })]
		expect((await at(spec, gone)).ask()).toMatch(name === '文字' ? /^holds/u : /^(?:fails|undecided)/u)
	})

	it('有關的名詞每個人一份：全部的人都清掉之後才建立得了的那一台走不到，不能說成立', async () => {
		const spec = [...car(NUMBER, cmp('neq', n('car'), int(5))), noun('who', enumOf('A', 'B')), noun('kept', NUMBER, { per: { nounId: 'tmp:who' }, initial: '5' }), ...does('wipe', { kept: int(0) }, { params: ['who'] }), flag('tied'), ...does('tie', { tied: TRUE }, { params: ['car', 'who'], when: same('car', 'kept') }), ...create('car')]
		expect((await at(spec, gone)).ask()).toMatch(/^(?:fails|undecided)/u)
	})

	it('因為筆數上限才挑不到的，沒有查完', async () => {
		const LOG = noun('log', { type: 'list', fields: [field('x', { type: 'boolean' })] }, { ...SYSTEM, initial: [] })
		const spec = [...car(enumOf('A', 'B')), LOG, ...does('note', { log: { edit: { add: [{ record: { x: TRUE } }] } } }), ...create('car', { params: ['car'], when: any(cmp('neq', n('car'), letter('B')), cmp('eq', { op: 'count', list: 'log', as: 'r' }, int(1000))) })]
		expect((await at(spec, gone)).ask()).toMatch(/^undecided /u)
	})

	it('一個都建立不了時照 D570 (8)', async () => {
		const space = await at([flag('off'), ...car(TEXT), ...create('car', { when: NEVER })], { ...gone, i: always(yes(n('gone'))) })
		expect(space.ask()).toBe('fails (subject)')
		expect(space.ask('i')).toBe('holds (subject)')
	})

	it.each(KINDS)('%s：同一個值放在 `for`，照舊要算', async (name, type, held, start) => {
		const spec = [noun('q', type), noun('z', type), noun('last', type, { ...SYSTEM, initial: start }), flag('did'), ...does('pick', { last: n('z'), did: TRUE }, { when: not(yes(n('did'))), extra: fresh('z') }), listed('o', type, { initial: [{ id: held }] })]
		const space = await at(spec, { c: reach(any(same('last', 'q'), cmp('eq', n('q'), value(type, start))), { for: ['q'] }) })
		expect(space.ask()).toMatch(name === '文字' ? /^fails/u : /^undecided .*names_apart/u)
	})

	it('條件擋掉的名字、`choices` 的限制擋掉的，也不會有', async () => {
		const notA = cmp('neq', n('car'), letter('A'))
		const given = await at([...car(enumOf('A', 'B', 'C')), ...create('car', { params: ['car'], when: notA })], gone)
		expect(given.ask()).toMatch(/^holds/u)
		expect(excluded(given)).toHaveLength(1)
		const text = await at([...car(TEXT), ...create('car', { params: ['car'], when: cmp('neq', n('car'), value(TEXT, 'ab')) })], gone)
		expect(text.ask()).toMatch(/^holds/u)
		expect(excluded(text)).toEqual(['ab'])
		const picked = await at([...car(enumOf('A', 'B', 'C')), ...create('car'), predicated('choice', 'tmp:only', 'addcar', 'done', notA)], gone)
		expect(picked.ask()).toMatch(/^(?:holds|undecided)/u)
		// 建立得了、只是走不到的，照樣是不成立。
		expect((await at([...car(enumOf('A', 'B', 'C'), notA), ...create('car', { params: ['car'] })], gone)).ask()).toBe('fails')
	})

	/** 車停進停車場：每一對都走得到 `parked`，同名的那一對除外。 */
	const pairOf = (type: Json, more: readonly SemanticOperation[]) => at([noun('car', type), noun('lot', type), life('car'), life('lot'), flag('parked', false, per('lot')), ...does('park', { parked: TRUE }, { params: ['car', 'lot'], when: not(same('car', 'lot')) }), ...more], { c: reach(all(yes(n('parked')), { state: { lifecycleId: 'tmp:carLife' }, in: ['off'] })) })

	it('兩種主體都用 `fresh` 建立、值用不完：同名的那一對不問', async () => {
		for (const type of [TEXT, NUMBER]) expect((await pairOf(type, [...create('car'), ...create('lot')])).ask()).toMatch(/^holds/u)
	})

	it('值用得完、不在同一組的同名那一對照樣問', async () => {
		const space = await at([noun('car', within(1, 2)), noun('lot', within(1, 2)), life('car'), life('lot'), flag('parked', false, per('lot')), ...does('park', { parked: TRUE }, { params: ['car', 'lot'], when: cmp('lt', n('car'), n('lot')) }), ...create('car'), ...create('lot')], { c: reach(all(yes(n('parked')), { state: { lifecycleId: 'tmp:carLife' }, in: ['off'] })) })
		expect(space.ask()).toMatch(/^(?:fails|undecided)/u)
	})

	it('兩種操作都能建立、只有一種用 `fresh`：照舊問', async () => {
		const spec = [...car(TEXT, cmp('neq', n('car'), value(TEXT, 'ab'))), listed('o', TEXT, { initial: [{ id: 'ab' }] }), ...create('car'), operation('bring', [failure('there'), outcome('done', { creates: 'tmp:carLife', whenExists: 'there' })], ['car'])]
		expect((await at(spec, gone)).ask()).toMatch(/^(?:fails|undecided)/u)
	})
})

describe('`for` 的值和主體（17 §2〔共識：D592〕）', () => {
	const NUMBER = { type: 'integer' }
	const life = lamp('carLife', { per: { nounId: 'tmp:car' } })
	const held = listed('o', TEXT, { initial: [{ id: 'ab' }] })
	const make = operation('add', [outcome('done', { creates: 'tmp:carLife', ...fresh('car') })])
	const drive = [flag('gone', false, { per: { nounId: 'tmp:car' } }), ...does('drive', { gone: TRUE }, { params: ['car'] })]

	it('`for` 列的名詞自己就是主體時，每一個值照舊要問', async () => {
		const space = await at([noun('car', TEXT), life, ...drive, held, make], { every: reach(yes(n('gone'))), listed: reach(yes(n('gone')), { for: ['car'] }) })
		expect(space.ask('every')).toMatch(/^holds/u)
		expect(space.ask('listed')).toMatch(/^(?:fails|undecided)/u)
	})

	it('有 `for` 而一個主體都建立不了：那一組照 D570 (8)，走不到', async () => {
		const none = await at([flag('off'), noun('q', enumOf('A', 'B')), noun('car', TEXT), life, ...drive, operation('add', [failure('no'), outcome('done', { creates: 'tmp:carLife', ...fresh('car') })]), predicated('condition', 'tmp:never', 'add', 'no', NEVER)], { c: reach(all(yes(n('gone')), cmp('eq', n('q'), letter('A'))), { for: ['q'] }) })
		expect(none.ask()).toMatch(/^fails/u)
	})

	it('要試很多個數時，幾步就找得到的反例不會等前面的走完', async () => {
		const spec = [noun('z', NUMBER), noun('q', NUMBER), number('last', 77), flag('hit'), flag('tied'), ...does('pick', { last: n('z') }, { when: yes(n('hit')), extra: fresh('z') }), noun('other', { type: 'list', fields: [field('x', NUMBER)] }, { ...SYSTEM, initial: Array.from({ length: 12 }, (_, index) => ({ x: String(index + 100) })) }), ...does('lay', { hit: TRUE }, { when: not(yes(n('hit'))) }), ...does('tie', { tied: TRUE }, { when: { op: 'exists', list: 'other', as: 'r', holds: cmp('eq', { field: 'x', of: 'r' }, n('last')) } })]
		const space = await at(spec, { c: always(any(not(same('last', 'q')), cmp('eq', n('q'), int(77))), { for: ['q'] }) })
		const found = space.answer('c', { maxTime: 20_000 })
		expect(found.status).toBe('fails')
		expect(found.states).toBeLessThan(5_000)
	})
})

describe('整數的編號要剛好是某一個數，而那個數被別的名詞占住（17 §1.1〔共識：D556、D590〕）', () => {
	const last = n('last')
	const ONE = { op: 'count', list: 'us', as: 'u' }
	/** `us` 一直只有一筆。`tie` 和主張無關，但是拿 `other` 和 `last` 比，所以還存著的挑不到。 */
	const spec = (other: number, more: readonly SemanticOperation[] = []) => [noun('z', { type: 'integer' }), number('last', 77), number('other', other), noun('us', { type: 'list', fields: [field('id', TEXT)] }, { ...SYSTEM, initial: [{ id: 'a' }] }), flag('tied'), flag('mark'), ...does('pick', { last: n('z') }, { extra: fresh('z') }), ...does('tie', { tied: TRUE }, { when: same('last', 'other') }), ...does('note', { mark: TRUE }, { when: cmp('eq', last, ONE) }), ...more]
	const WAYS: Readonly<Record<string, Json>> = {
		和筆數比: cmp('eq', last, ONE),
		和小數比: cmp('eq', last, lit('decimal', '1.0')),
		比大小: all(cmp('gt', last, int(0)), cmp('lt', last, int(2))),
		加過再比: cmp('eq', cmp('add', last, int(1)), int(2)),
		寫在條件裡: yes(n('mark')),
	}

	it.each(Object.entries(WAYS))('%s', async (_, hit) => {
		const claims = { never: always(not(hit)), reach: reach(hit) }
		const stays = await at(spec(1), claims)
		expect(stays.ask('never')).toMatch(/^(?:holds|undecided)/u)
		expect(stays.ask('reach')).toMatch(/^(?:fails|undecided)/u)
		// 沒有占住；和一開始占住、改掉之後就挑得到（D590）。
		for (const free of [spec(50), spec(1, does('wipe', { other: int(50) }))]) {
			const space = await at(free, claims)
			expect(space.ask('never')).toMatch(/^fails .*pick\(z=1\)/u)
			expect(space.ask('reach')).toMatch(/^holds/u)
		}
	})
})
