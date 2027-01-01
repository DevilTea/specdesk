import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, any, claimSpace, does, FALSE, flag, happens, n, not, number, NUMBER, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, predicated, rule, TEXT, yes } from './support/state-model'

// 文字有兩種讀法、漏寫的地方（17 §1.1、§5.1〔共識：D587〕）：選不會說錯的那一種。答案照 D587 手推。

vi.setConfig({ testTimeout: 60_000 })
const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const fresh = (key: string): Json => ({ choices: [{ noun: key, fresh: true }] })
const stored = (key: string, type: unknown, initial?: unknown) => noun(key, type, { ...SYSTEM, ...(initial === undefined ? {} : { initial }) })
const enumOf = (...values: readonly string[]): Json => ({ type: 'enum', values })
const range = (min: number, max: number): Json => ({ type: 'integer', min: String(min), max: String(max) })
const reach = (value: string): Json => ({ kind: 'reachability', for: ['q'], assert: cmp('eq', n(value), n('q')) })

const count = (list: string): Json => ({ op: 'count', list, as: 'r' })
const LOG = stored('log', { type: 'list', fields: [field('x', NUMBER)] }, [])
const ADD: Json = { edit: { add: [{ record: { x: int(1) } }] } }

describe('`fresh` 要避開的值照字面比（D587 (1)）', () => {
	/** 每個帳號有自己的 `name`，`pick(acc)` 替它挑一個沒用過的。 */
	const perAccount = (acc: Json) => [noun('acc', acc), noun('z', TEXT), noun('q', TEXT), noun('name', TEXT, { per: { nounId: 'tmp:acc' }, initial: 'zz' }), ...does('pick', { name: n('z') }, { params: ['acc'], extra: fresh('z') })]
	const ask = async (acc: Json) => await claimSpace(cleanup, perAccount(acc), { c: reach('name') })

	it('帳號只有 `a`、`b`：帳號 `a` 挑不到 `a`', async () => {
		expect((await ask(enumOf('a', 'b'))).ask()).toBe('fails')
	})

	it('整數和文字不能比：帳號是整數時，文字照樣每一個都挑得到', async () => {
		for (const acc of [range(1, 3), range(1, 1000), NUMBER]) expect((await ask(acc)).ask()).toBe('holds')
		// `other` 讓文字的 5 也試進來；帳號是整數 5 時，`pick` 照樣挑得到它。
		const other = [noun('kind', enumOf('5')), ...does('other', { name: n('z') }, { params: ['acc', 'kind'], extra: fresh('z') })]
		expect((await claimSpace(cleanup, [...perAccount(range(5, 5)), ...other], { c: reach('name') })).ask()).toMatch(/^holds/u)
	})

	it('兩邊都是整數：範圍很小的試進來，太大的試不完', async () => {
		const own = (acc: Json) => [noun('acc', acc), noun('z', NUMBER), noun('q', NUMBER), noun('name', NUMBER, { per: { nounId: 'tmp:acc' }, initial: '0' }), ...does('pick', { name: n('z') }, { params: ['acc'], extra: fresh('z') })]
		// 不同種類的整數當成不會重複是限定，所以不說走不到。
		expect((await claimSpace(cleanup, own(range(1, 3)), { c: reach('name') })).ask()).toMatch(/^undecided /u)
		expect((await claimSpace(cleanup, own(range(1, 1000)), { c: reach('name') })).ask()).toBe('undecided values_not_covered(acc)')
	})

	const pick = (params: readonly string[] = [], more: Json = {}) => [noun('z', TEXT), noun('q', TEXT), stored('last', TEXT, 'zz'), ...does('pick', { last: n('z') }, { params, extra: { choices: [...(more.choices as readonly Json[] | undefined ?? []), { noun: 'z', fresh: true }] } })]

	it('沒有地方讀的參數：只有一個值時避不開，有兩個時換一個就好', async () => {
		expect((await claimSpace(cleanup, [noun('kind', enumOf('a')), ...pick(['kind'])], { c: reach('last') })).ask()).toBe('fails')
		const two = await claimSpace(cleanup, [noun('kind', enumOf('a', 'b')), ...pick(['kind'])], { c: reach('last') })
		expect(two.ask()).toBe('holds')
		expect(two.limits()).toEqual([])
	})

	it('同一個結果挑的其他值', async () => {
		expect((await claimSpace(cleanup, [noun('kind', enumOf('a')), stored('other', enumOf('a')), ...pick([], { choices: [{ noun: 'kind' }] })], { c: reach('last') })).ask()).toBe('fails')
	})

	it('清單的識別值是 enum：現在有的、一開始有的都挑不到', async () => {
		const R = noun('r', enumOf('a', 'b'))
		const rooms = (initial: readonly string[]) => stored('rooms', { type: 'list', identity: 'id', fields: [field('id', { noun: 'r' })] }, initial.map(id => ({ id })))
		const used = { c: { kind: 'recoverability', for: ['q'], when: cmp('eq', n('last'), lit('text', 'zz')), assert: any(cmp('eq', n('last'), n('q')), cmp('eq', n('q'), lit('text', 'zz'))) } }
		expect((await claimSpace(cleanup, [R, rooms(['a']), ...pick()], { c: reach('last') })).ask()).toBe('fails')
		// `open` 之後 `a` 一直在，再也挑不到。
		const open = [R, rooms([]), ...does('open', { rooms: { edit: { add: [{ record: { id: n('r') } }] } } }, { params: ['r'], when: cmp('eq', { op: 'count', list: 'rooms', as: 'x' }, int(0)) })]
		expect((await claimSpace(cleanup, [...open, ...pick()], used)).limits()).toContain('names_apart z')
		// 主張讀到 `rooms` 時看得到。
		const seen = { c: { ...used.c, when: all(used.c.when, cmp('gte', { op: 'count', list: 'rooms', as: 'x' }, int(0))) } }
		expect((await claimSpace(cleanup, [...open, ...pick()], seen)).ask()).toMatch(/^fails open/u)
	})

	it('和 `fresh` 無關的單一整數名詞不避開', async () => {
		// `qty` 會變成任何數，和編號沒有關係：編號照樣可以是 5。
		const spec = [noun('z', NUMBER), noun('p', NUMBER), stored('last', NUMBER, '0'), stored('qty', NUMBER, '5'), ...does('set', { qty: n('p') }, { params: ['p'] }), ...does('pick', { last: n('z') }, { extra: fresh('z') })]
		const space = await claimSpace(cleanup, spec, { c: { kind: 'reachability', assert: cmp('eq', n('last'), int(5)) }, both: { kind: 'reachability', assert: all(cmp('eq', n('last'), int(5)), cmp('eq', n('qty'), int(5))) } })
		for (const key of ['c', 'both']) expect(space.ask(key)).toBe('holds pick(z=5):done')
	})

	it('和 `fresh` 無關的文字起始值不避開', async () => {
		const space = await claimSpace(cleanup, [noun('z', TEXT), noun('q', TEXT), stored('last', TEXT, 'cd'), stored('title', TEXT, 'mm'), ...does('pick', { last: n('z') }, { extra: fresh('z') })], { c: reach('last') })
		expect(space.ask('c')).toBe('holds')
		expect(space.limits('c')).toEqual([])
	})
})


describe('前提每一組各自看：`fixed` 和沒寫的起始值也是（D587 (9)）', () => {
	const LOST = yes(n('lost'))
	const late = [LOG, flag('late'), flag('lost'), ...does('add', { log: ADD }), ...does('sf', { late: TRUE, lost: TRUE }, { when: cmp('gte', count('log'), int(9)) })]
	const claims = {
		back: { kind: 'recoverability', when: any(cmp('eq', n('k'), int(0)), yes(n('late'))), assert: not(LOST) },
		never: { kind: 'absence', after: any(cmp('eq', n('k'), int(0)), yes(n('late'))), never: all(LOST, cmp('eq', n('k'), int(1))) },
	}

	it('`k` 是 0 時成立過，不能代表 `k` 是 1 時也看過', async () => {
		for (const outside of [{ outside: 'fixed' }, {}]) {
			const space = await claimSpace(cleanup, [...late, noun('k', range(0, 1), { ...SYSTEM, ...outside })], claims)
			for (const key of Object.keys(claims)) expect(space.ask(key, { maxStates: 2_000 })).toMatch(/^undecided |^fails /u)
		}
		const only = await claimSpace(cleanup, [...late, noun('k', range(0, 0), { ...SYSTEM, outside: 'fixed' })], { c: claims.never })
		expect(only.ask()).toBe('holds')
	})

	it('主體自己的 `fixed`，建立的時候才決定', async () => {
		const spec = [...late, lamp('car'), noun('k', range(0, 1), { per: { lifecycleId: 'tmp:car' }, outside: 'fixed' }), operation('make', [outcome('done', { creates: 'tmp:car' })])]
		const space = await claimSpace(cleanup, spec, claims)
		expect(space.ask('never', { maxStates: 2_000 })).toMatch(/^undecided |^fails /u)
	})

	/** `k` 是文字，「不是 `ab`」的時候沒有看過前提。 */
	const texts = (is: Json) => ({
		back: { kind: 'recoverability', when: any(is, yes(n('late'))), assert: not(all(LOST, not(is))) },
		never: { kind: 'absence', after: any(is, yes(n('late'))), never: all(LOST, not(is)) },
	})
	const AB = cmp('eq', n('k'), lit('text', 'ab'))

	it.each<readonly [string, readonly SemanticOperation[], Json]>([
		['和寫死的比', [noun('k', TEXT, { ...SYSTEM, outside: 'fixed' })], AB],
		['沒寫起始值', [noun('k', TEXT, SYSTEM)], AB],
		['兩個互比', [noun('k', TEXT, { ...SYSTEM, outside: 'fixed' }), noun('j', TEXT, { ...SYSTEM, outside: 'fixed' })], cmp('eq', n('k'), n('j'))],
		['每個帳號自己的', [noun('acc', TEXT), noun('k', TEXT, { per: { nounId: 'tmp:acc' }, outside: 'fixed' })], AB],
	])('拿來比相等的文字也要各自看：%s', async (_, more, is) => {
		const space = await claimSpace(cleanup, [...late, ...more], texts(is))
		for (const key of ['back', 'never']) expect(space.ask(key, { maxStates: 2_000 })).toMatch(/^undecided |^fails /u)
	})

	it('沒有操作被擋下來時照舊', async () => {
		const spec = [flag('late'), flag('lost'), ...does('sf', { late: TRUE, lost: TRUE }, { when: yes(FALSE) }), noun('k', range(0, 1), { ...SYSTEM, outside: 'fixed' })]
		expect((await claimSpace(cleanup, spec, claims)).ask('back')).toBe('holds')
	})
})

describe('被限定擋下來的一步，做完主張變成「不知道」（D587 (10)）', () => {
	// 滿 2 筆才做得到 `bad`，它自己再加一筆，放 2 筆時剛好放不下。
	const full = [LOG, flag('g'), ...does('add', { log: ADD }, { when: cmp('lt', count('log'), int(2)) }), ...does('bad', { g: TRUE, log: ADD }, { when: cmp('eq', count('log'), int(2)) })]
	const U = noun('u', { type: 'boolean' })

	it('`invariant`：不說成立，原因列出不知道的是什麼', async () => {
		const space = await claimSpace(cleanup, [...full, U], { c: { kind: 'invariant', assert: any(not(yes(n('g'))), yes(n('u'))) } })
		expect(space.ask()).toMatch(/^undecided .*value_unknown\(u\)/u)
	})

	it.each<readonly [string, Json]>([
		['`never`', { after: happens('go'), never: all(yes(n('g')), yes(n('u'))) }],
		['`after`', { after: all(yes(n('g')), yes(n('u'))), never: yes(FALSE) }],
		['`until`', { after: happens('go'), until: all(yes(n('g')), yes(n('u'))), never: yes(FALSE) }],
	])('`absence` 的 %s', async (_, claim) => {
		const space = await claimSpace(cleanup, [...full, flag('w'), U, ...does('go', { w: TRUE })], { c: { kind: 'absence', ...claim } })
		expect(space.ask()).toMatch(/^undecided /u)
	})
})

describe('同一個方向的翻面，要在確定做得到的一步看過（D587 (3)）', () => {
	const A = cmp('eq', n('a'), int(0))
	/** `go` 每次都加一筆，放 N 筆時最後一次一定放不下；`up` 讓 `a` 往同一個方向翻，不加筆數。 */
	const spec = (up: readonly SemanticOperation[]) => [number('a', 0), LOG, ...up, ...does('down', { a: int(0) }), ...does('add', { log: ADD }, { when: cmp('lt', count('log'), int(2)) }), ...does('go', { a: int(1), log: ADD }, { when: cmp('gte', count('log'), int(2)) })]
	const claims = { c: { kind: 'invariant', assert: any(A, not(A)) } }
	const words = rule('tmp:words', { anchors: [{ operationId: 'up', kind: 'condition', outcome: 'refused' }] })
	const maybe = [operation('up', [failure('refused'), outcome('done', { changes: ['a'] })]), words, effect('tmp:upDone', 'up', 'done', { a: int(1) })]

	it('只是可能做得到的不算：再加一筆，看到確定的那一次才算', async () => {
		expect((await claimSpace(cleanup, spec(does('up', { a: int(1) })), claims)).limits()).toEqual(['log<=2'])
		expect((await claimSpace(cleanup, spec(maybe), claims)).limits()).toEqual(['log<=3'])
	})

	it('要先走一步可能做得到的才走得到，也不算', async () => {
		const open = [flag('open'), operation('up', [failure('refused'), outcome('done', { changes: ['open'] })]), words, effect('tmp:upDone', 'up', 'done', { open: TRUE }), ...does('then', { a: int(1) }, { when: yes(n('open')) })]
		expect((await claimSpace(cleanup, spec(open), claims)).limits()).toEqual(['log<=3'])
	})
})

describe('和 `fresh` 有關、存下來的名詞，現在存著的也挑不到（D587 (13)）', () => {
	/** `other` 和 `last` 只在和主張無關的 `tie` 裡比過；`set` 只能做一次。 */
	const spec = (type: Json, start: string, tied = true) => [
		noun('z', type), noun('p', type), noun('q', type), stored('last', type, start), stored('other', type, start), flag('hit'), flag('tied'),
		...does('set', { other: n('p'), hit: TRUE }, { params: ['p'], when: not(yes(n('hit'))) }), ...does('pick', { last: n('z') }, { extra: fresh('z') }),
		...tied ? does('tie', { tied: TRUE }, { when: cmp('eq', n('last'), n('other')) }) : [],
	]
	const back = (type: string, start: string, more: readonly Json[] = []) => ({ c: { kind: 'recoverability', for: ['q'], when: all(yes(n('hit')), cmp('eq', n('last'), lit(type, start)), ...more), assert: cmp('eq', n('last'), n('q')) } })

	it.each<readonly [string, Json, string]>([['文字', TEXT, 'zz'], ['整數', NUMBER, '0']])('%s：`other` 存著 `q` 時回不去', async (_, type, start) => {
		const kind = String(type.type)
		expect((await claimSpace(cleanup, spec(type, start), back(kind, start))).ask()).not.toMatch(/^holds/u)
		// 主張讀不讀 `other`，答案一樣。
		expect((await claimSpace(cleanup, spec(type, start), back(kind, start, [any(cmp('eq', n('other'), n('q')), not(cmp('eq', n('other'), n('q'))))]))).ask()).not.toMatch(/^holds/u)
		if (kind === 'integer') return
		// 沒有任何地方連起來時不避開。整數的一定列「編號之間當成不會重複」，看不出差別。
		const apart = await claimSpace(cleanup, spec(type, start, false), back(kind, start, [not(cmp('eq', n('q'), lit(kind, start)))]))
		expect(apart.ask()).toMatch(/^holds/u)
	})
})

describe('指定了某個值的 `invariant`、`absence`，有關的名詞也要放（D587 (13)）', () => {
	const TIE = [flag('tied'), ...does('tie', { tied: TRUE }, { when: cmp('eq', n('last'), n('other')) })]
	const readsOther = (value: Json) => any(cmp('eq', n('other'), value), not(cmp('eq', n('other'), value)))
	const never = (value: Json, extra: Json = {}) => ({ kind: 'invariant', assert: not(cmp('eq', n('last'), value)), ...extra })
	const pick = (when?: Json) => does('pick', { last: n('z') }, { ...(when ? { when } : {}), extra: fresh('z') })
	/** 不能說不成立；真的反例還在時要說。 */
	const expectSafe = (answer: string) => expect(answer).toMatch(/^holds|^undecided /u)

	it('寫死的整數：`other` 一直是 5 時挑不到 5，主張讀不讀 `other` 都一樣', async () => {
		const base = [noun('z', NUMBER), noun('q', NUMBER), number('last', 77), number('other', 5), ...pick()]
		const space = await claimSpace(cleanup, [...base, ...TIE], {
			never: never(int(5)), reads: { kind: 'invariant', assert: all(never(int(5)).assert as Json, readsOther(int(5))) },
			reach: { kind: 'reachability', assert: cmp('eq', n('last'), int(5)) }, each: { kind: 'reachability', for: ['q'], assert: cmp('eq', n('last'), n('q')) },
		})
		for (const key of ['never', 'reads']) expectSafe(space.ask(key))
		// `reachability` 也是：起始值有寫、沒有人改，還是占著 5。
		for (const key of ['reach', 'each']) expect(space.ask(key)).toMatch(/^fails|^undecided /u)
		// 沒有任何地方連起來時挑得到。
		expect((await claimSpace(cleanup, base, { c: never(int(5)) })).ask()).toMatch(/^fails pick/u)
	})

	it('寫死的整數一定要先放進沒有關係的清單的識別欄位，才能挑：也挑不到', async () => {
		const list = stored('codes', { type: 'list', fields: [field('id', NUMBER)], identity: 'id' }, [])
		const lay = (id: number) => does('lay', { hit: TRUE, codes: { edit: { add: [{ record: { id: int(id) } }] } } }, { when: not(yes(n('hit'))) })
		const base = [noun('z', NUMBER), number('last', 77), flag('hit'), list, ...pick(yes(n('hit')))]
		expectSafe((await claimSpace(cleanup, [...base, ...lay(5)], { c: never(int(5)) })).ask())
		expect((await claimSpace(cleanup, [...base, ...lay(6)], { c: never(int(5)) })).ask()).toMatch(/^fails /u)
	})

	it('經過相關操作的條件指定的也算', async () => {
		const base = [noun('z', NUMBER), number('last', 77), number('other', 5), flag('bad'), ...pick(), ...does('mark', { bad: TRUE }, { when: cmp('eq', n('last'), int(5)) })]
		const claims = { c: { kind: 'invariant', assert: not(yes(n('bad'))) }, a: { kind: 'absence', after: happens('pick', 'done'), never: yes(n('bad')) } }
		const tied = await claimSpace(cleanup, [...base, ...TIE], claims)
		const apart = await claimSpace(cleanup, base, claims)
		for (const key of ['c', 'a']) {
			expectSafe(tied.ask(key))
			expect(apart.ask(key)).toMatch(/^fails /u)
		}
	})

	it.each<readonly [string, Json, string, Json]>([['文字', TEXT, 'cd', lit('text', 'cd')], ['整數', NUMBER, '77', int(77)]])('%s：`for` 的 `q` 先存進 `other` 就挑不到', async (_, type, start, START) => {
		const base = (set: Json) => [noun('z', type), noun('p', type), noun('q', type), stored('last', type, start), stored('other', type, start), flag('hit'), ...does('lay', { ...set, hit: TRUE }, { params: ['p'], when: not(yes(n('hit'))) }), ...pick(yes(n('hit'))), ...TIE]
		const claim = (...more: Json[]) => ({ kind: 'absence', for: ['q'], after: happens('lay', 'done', { p: n('q') }), never: all(cmp('eq', n('last'), n('q')), not(cmp('eq', n('q'), START)), ...more) })
		const space = await claimSpace(cleanup, base({ other: n('p') }), { c: claim(), reads: claim(readsOther(n('q'))) })
		for (const key of ['c', 'reads']) expectSafe(space.ask(key))
		// 只是傳進來、沒有存著的，之後挑得到。
		expect((await claimSpace(cleanup, [...base({}), ...does('keep', { other: START })], { c: claim() })).ask()).toMatch(/^fails /u)
	})

	it.each<readonly [string, Json]>([['fixed', { outside: 'fixed' }], ['沒寫起始值', {}]])('%s 指定的：自己就存著，挑不到', async (_, more) => {
		for (const [type, start, START] of [[TEXT, 'cd', lit('text', 'cd')], [NUMBER, '77', int(77)]] as const) {
			const space = await claimSpace(cleanup, [noun('z', type), stored('last', type, start), noun('u', type, { ...SYSTEM, ...more }), ...pick()], { c: { kind: 'invariant', assert: any(not(cmp('eq', n('last'), n('u'))), cmp('eq', n('u'), START)) } })
			expectSafe(space.ask())
		}
	})

	it('沒有指定值時不放：反例換一個新的值就好', async () => {
		const space = await claimSpace(cleanup, [noun('z', TEXT), stored('last', TEXT, 'cd'), stored('other', TEXT, 'cd'), ...pick(), ...does('move', { other: n('last') }), ...TIE], { c: { kind: 'invariant', assert: cmp('eq', n('last'), lit('text', 'cd')) } })
		expect(space.names(space.relevant('c').nouns.keys())).not.toContain('other')
		expect(space.ask()).toMatch(/^fails pick/u)
	})
})

describe('和整數的 `fresh` 有關的名詞是小數：5.0 就是 5（D587 (13)）', () => {
	const DECIMAL: Json = { type: 'decimal', scale: 1 }
	const FIVE = cmp('eq', n('last'), int(5))
	const HIT = yes(n('hit'))
	const claims = {
		never: { kind: 'invariant', assert: not(FIVE) }, after: { kind: 'absence', after: happens('pick', 'done'), never: FIVE },
		reach: { kind: 'reachability', assert: FIVE }, back: { kind: 'recoverability', when: cmp('eq', n('last'), int(77)), assert: FIVE },
	}
	/** `tie` 和主張無關，`first` 是挑之前要先做的。 */
	const spec = (other: SemanticOperation, equal: Json, first: readonly SemanticOperation[] = []) => [
		noun('z', NUMBER), number('last', 77), other, flag('hit'), flag('tied'), ...first,
		...does('pick', { last: n('z') }, { extra: fresh('z'), ...(first.length > 0 ? { when: HIT } : {}) }), ...does('tie', { tied: TRUE }, { when: equal }),
	]
	const other = (start: string, extra: Json = {}) => noun('other', DECIMAL, { ...SYSTEM, initial: start, ...extra })
	const list = (...values: readonly string[]) => stored('list', { type: 'list', fields: [field('x', DECIMAL)] }, values.map(x => ({ x })))
	const SAME = cmp('eq', n('last'), n('other'))
	const LISTED: Json = { op: 'exists', list: 'list', as: 'r', holds: cmp('eq', { field: 'x', of: 'r' }, n('last')) }
	const lay = (set: Json, params: readonly string[] = []) => does('lay', { ...set, hit: TRUE }, { params, when: not(HIT) })
	const add = (value: string): Json => ({ list: { edit: { add: [{ record: { x: lit('decimal', value) } }] } } })

	it.each<readonly [string, (value: string) => readonly SemanticOperation[]]>([
		['一直不變', value => spec(other(value), SAME)],
		['挑之前先存進去', value => spec(other('1.5'), SAME, lay({ other: lit('decimal', value) }))],
		['清單的欄位', value => spec(list(value), LISTED)],
		['挑之前先放進清單', value => spec(list(), LISTED, lay(add(value)))],
	])('%s：是 5.0 時挑不到 5，是 5.5 時照樣挑得到', async (_, at) => {
		const held = await claimSpace(cleanup, at('5.0'), claims)
		for (const key of ['never', 'after']) expect(held.ask(key)).toMatch(/^holds|^undecided /u)
		for (const key of ['reach', 'back']) expect(held.ask(key)).toMatch(/^fails|^undecided /u)
		const free = await claimSpace(cleanup, at('5.5'), claims)
		for (const key of ['never', 'after']) expect(free.ask(key)).toMatch(/^fails .*pick\(z=5\)/u)
		expect(free.ask('reach')).toMatch(/^holds/u)
	})

	it('隔著小數連到的整數也算', async () => {
		const space = await claimSpace(cleanup, [...spec(other('5.5'), SAME), number('far', 5), ...does('join', { tied: TRUE }, { when: cmp('eq', n('far'), n('other')) })], claims)
		expect(space.ask('never')).toMatch(/^holds|^undecided /u)
		expect(space.ask('reach')).toMatch(/^fails|^undecided /u)
	})

	it('存的是參數或 `fixed`：要試到剛好一樣，照數字處理', async () => {
		const given = await claimSpace(cleanup, [noun('p', DECIMAL), noun('q', NUMBER), ...spec(other('1.5'), SAME, lay({ other: n('p') }, ['p']))], {
			after: { kind: 'absence', for: ['q'], after: happens('lay', 'done', { p: n('q') }), never: all(cmp('eq', n('last'), n('q')), not(cmp('eq', n('q'), int(77)))) },
			back: { kind: 'recoverability', for: ['q'], when: all(HIT, cmp('eq', n('last'), int(77))), assert: cmp('eq', n('last'), n('q')) },
		})
		expect(given.ask('after')).toMatch(/^holds|^undecided /u)
		expect(given.ask('back')).toMatch(/^fails|^undecided /u)
		const still = await claimSpace(cleanup, spec(noun('other', DECIMAL, { ...SYSTEM, outside: 'fixed' }), SAME), claims)
		expect(still.ask('back')).toMatch(/^fails|^undecided /u)
		// 有不是 5 的起點，不能說永遠挑不到。
		expect(still.ask('never')).toMatch(/^fails|^undecided /u)
	})
})

describe('有關的名詞現在的值看不到，或不知道是什麼（D587 (13)、§1.5）', () => {
	const DECIMAL: Json = { type: 'decimal', scale: 1 }
	const FIVE = cmp('eq', n('last'), int(5))
	const HIT = yes(n('hit'))
	const PER: Json = { per: { nounId: 'tmp:acc' } }
	const claims = { never: { kind: 'invariant', assert: not(FIVE) }, reach: { kind: 'reachability', assert: FIVE } }
	const SAME = cmp('eq', n('last'), n('other'))
	/** `lay` 之後才能挑；`tie` 和主張無關。 */
	const spec = (first: readonly SemanticOperation[], equal: Json, params: readonly string[] = []) => [
		noun('z', NUMBER), noun('acc', TEXT), number('last', 77), flag('hit'), flag('tied'), ...first,
		...does('pick', { last: n('z') }, { when: HIT, extra: fresh('z') }), ...does('tie', { tied: TRUE }, { when: equal, params }),
	]
	/** `changes` 列了、沒有寫 `effect` 的，之後不知道是什麼。 */
	const bare = (changes: readonly string[], params: readonly string[] = []) => [operation('lay', [failure('no'), outcome('done', { changes: [...changes, 'hit'] })], params), effect('tmp:le', 'lay', 'done', { hit: TRUE })]
	const blocked = async (operations: readonly SemanticOperation[]) => {
		const space = await claimSpace(cleanup, operations, claims)
		expect(space.ask('never')).toMatch(/^holds|^undecided /u)
		expect(space.ask('reach')).toMatch(/^fails|^undecided /u)
	}
	const free = async (operations: readonly SemanticOperation[]) => {
		const space = await claimSpace(cleanup, operations, claims)
		expect(space.ask('never')).toMatch(/^fails .*pick\(z=5\)/u)
		expect(space.ask('reach')).toMatch(/^holds/u)
	}
	const NUMBERS: readonly (readonly [string, Json, (value: number) => Json, string])[] = [
		['整數', NUMBER, int, '1'], ['小數', DECIMAL, value => lit('decimal', `${value}.0`), '1.5'],
	]

	it.each(NUMBERS)('%s每個主體一份：別的主體存了 5 就挑不到，存 6 照樣挑得到', async (_, type, at, start) => {
		const each = (value: number) => spec([noun('other', type, { ...PER, initial: start }), ...does('lay', { other: at(value), hit: TRUE }, { params: ['acc'], when: not(HIT) })], SAME, ['acc'])
		await blocked(each(5))
		await free(each(6))
		const listed = (value: number) => spec([
			noun('rows', { type: 'list', fields: [field('x', type)] }, { ...PER, initial: [] }),
			...does('lay', { rows: { edit: { add: [{ record: { x: at(value) } }] } }, hit: TRUE }, { params: ['acc'], when: not(HIT) }),
		], { op: 'exists', list: 'rows', as: 'r', holds: cmp('eq', { field: 'x', of: 'r' }, n('last')) }, ['acc'])
		await blocked(listed(5))
		await free(listed(6))
	})

	it.each(NUMBERS)('%s沒有寫改成什麼：可能剛好是 5', async (_, type, at, start) => {
		const other = noun('other', type, { ...SYSTEM, initial: start })
		await blocked(spec([other, ...bare(['other'])], SAME))
		await blocked(spec([noun('other', type, { ...PER, initial: start }), ...bare(['other'], ['acc'])], SAME, ['acc']))
		await free(spec([other, ...bare([]), ...does('set', { other: at(6) })], SAME))
	})

	it.each(NUMBERS)('%s的清單整份不知道，或其中一個欄位不知道', async (_, type) => {
		const rows = noun('rows', { type: 'list', fields: [field('x', type)] }, { ...SYSTEM, initial: [] })
		const has: Json = { op: 'exists', list: 'rows', as: 'r', holds: cmp('eq', { field: 'x', of: 'r' }, n('last')) }
		await blocked(spec([rows, ...bare(['rows'])], has))
		await blocked(spec([rows, noun('w', type, SYSTEM), ...does('lay', { rows: { edit: { add: [{ record: { x: n('w') } }] } }, hit: TRUE }, { when: not(HIT) })], has))
	})

	it('換成 `whenUnavailable` 的結果、沒有寫改成什麼', async () => {
		await blocked(spec([
			number('other', 1), lamp('lampe'),
			operation('lay', [failure('lost', { changes: ['other', 'hit'] }), outcome('done', { events: [{ lifecycleId: 'tmp:lampe', event: 'turnOn', whenUnavailable: 'lost' }] })]),
			effect('tmp:le', 'lay', 'lost', { hit: TRUE }),
		], SAME))
	})

	it('識別欄位的清單不知道有哪些：沒有和 `last` 比也要避開', async () => {
		const codes = noun('codes', { type: 'list', fields: [field('id', NUMBER)], identity: 'id' }, { ...SYSTEM, initial: [] })
		const space = await claimSpace(cleanup, spec([codes, ...bare(['codes'])], HIT), claims)
		expect(space.ask('never')).toMatch(/^holds|^undecided /u)
		// 走得到的照原本的規則列成限定（§5.3，D585 (7)）。
		expect(space.ask('reach')).toMatch(/^holds|^undecided /u)
		expect(space.limits('reach')).toContain('names_apart codes.id z')
		await free(spec([codes, ...bare([]), operation('lose', [outcome('done', { changes: ['codes'] })])], HIT))
	})

	it.each(NUMBERS)('%s是選填、現在沒有值：確定沒有占住', async (_, type, at) => {
		const other = noun('other', { ...type, optional: true }, { ...SYSTEM, initial: null })
		await free(spec([other, ...bare([]), ...does('set', { other: at(6) })], SAME))
		await free(spec([noun('rows', { type: 'list', fields: [field('x', { ...type, optional: true }), field('y', NUMBER)] }, { ...SYSTEM, initial: [{ y: '1' }] }), ...bare([])], { op: 'exists', list: 'rows', as: 'r', holds: cmp('eq', { field: 'x', of: 'r' }, n('last')) }))
	})

	it.each(NUMBERS)('建立主張說的主體時也一樣：別的帳號存的是%s', async (_, type, at, start) => {
		const each = async (value: number) => (await claimSpace(cleanup, [
			noun('acc', TEXT), noun('car', NUMBER), flag('hit'), flag('tied'), noun('other', type, { ...PER, initial: start }), lamp('engine', { per: { nounId: 'tmp:car' } }),
			...does('lay', { other: at(value), hit: TRUE }, { params: ['acc'], when: not(HIT) }),
			operation('make', [failure('no'), outcome('done', { creates: 'tmp:engine', ...fresh('car') })]), predicated('condition', 'tmp:ready', 'make', 'no', HIT),
			...does('tie', { tied: TRUE }, { when: cmp('eq', n('car'), n('other')), params: ['car', 'acc'] }),
		], { c: { kind: 'invariant', for: ['car'], assert: not(cmp('eq', n('car'), int(5))) } })).ask()
		expect(await each(5)).toMatch(/^holds|^undecided /u)
		expect(await each(6)).toMatch(/^fails .*make\(car=5\)/u)
	})

	it('文字沒有寫改成什麼：可能剛好是 `q`', async () => {
		const space = await claimSpace(cleanup, [
			noun('z', TEXT), noun('p', TEXT), noun('q', TEXT), noun('last', TEXT, { ...SYSTEM, initial: 'cd' }), noun('other', TEXT, { ...SYSTEM, initial: 'ab' }), flag('hit'), flag('tied'),
			...bare(['other'], ['p']), ...does('pick', { last: n('z') }, { when: HIT, extra: fresh('z') }), ...does('tie', { tied: TRUE }, { when: SAME }),
		], { c: { kind: 'absence', for: ['q'], after: happens('lay', 'done', { p: n('q') }), never: all(cmp('eq', n('last'), n('q')), not(cmp('eq', n('q'), lit('text', 'cd')))) } })
		expect(space.ask()).toMatch(/^holds|^undecided /u)
	})
})

describe('有關的小數裡換得成整數的值，`for` 和主張說的主體也要試（D587 (13)）', () => {
	const DECIMAL: Json = { type: 'decimal', scale: 1 }
	const PER: Json = { per: { nounId: 'tmp:acc' } }
	const HIT = yes(n('hit'))
	const SAME = cmp('eq', n('last'), n('other'))
	const AT_Q = cmp('eq', n('last'), n('q'))
	const q = (value: number) => cmp('eq', n('q'), int(value))
	const claims = {
		reach: { kind: 'reachability', for: ['q'], assert: any(AT_Q, q(77)) },
		/** 不問 5。 */
		others: { kind: 'reachability', for: ['q'], assert: any(AT_Q, q(77), q(5)) },
		back: { kind: 'recoverability', for: ['q'], when: all(HIT, cmp('eq', n('last'), int(77))), assert: any(AT_Q, q(77)) },
	}
	/** 挑之前一定先做過 `lay`；`tie` 和主張無關。 */
	const spec = (place: SemanticOperation, set: Json, equal: Json = SAME, params: readonly string[] = []) => [
		noun('z', NUMBER), noun('q', NUMBER), noun('acc', TEXT), number('last', 77), flag('hit'), flag('tied'), place,
		...does('lay', { ...set, hit: TRUE }, { params, when: not(HIT) }), ...does('pick', { last: n('z') }, { when: HIT, extra: fresh('z') }), ...does('tie', { tied: TRUE }, { when: equal, params }),
	]
	const other = (start: string, extra: Json = SYSTEM) => noun('other', DECIMAL, { ...extra, initial: start })
	const dec = (value: string) => lit('decimal', value)
	const LISTED: Json = { op: 'exists', list: 'rows', as: 'r', holds: cmp('eq', { field: 'x', of: 'r' }, n('last')) }
	const rows = (...values: readonly string[]) => stored('rows', { type: 'list', fields: [field('x', DECIMAL)] }, values.map(x => ({ x })))

	it.each<readonly [string, (value: string) => readonly SemanticOperation[]]>([
		['先存進去', value => spec(other('1.5'), { other: dec(value) })],
		['起始值，一直不變', value => spec(other(value), {})],
		['算出來的', value => spec(other('1.5'), { other: { op: 'add', args: [dec(value), dec('0.0')] } })],
		['先放進清單', value => spec(rows(), { rows: { edit: { add: [{ record: { x: dec(value) } }] } } }, LISTED)],
		['清單一開始就有', value => spec(rows(value), {}, LISTED)],
	])('%s：是 5.0 時走不到 `q` 是 5 的那一組，是 5.5 時每一組都走得到', async (_, at) => {
		const held = await claimSpace(cleanup, at('5.0'), claims)
		for (const key of ['reach', 'back']) expect(held.ask(key)).toMatch(/^fails|^undecided /u)
		expect(held.ask('others')).toMatch(/^holds/u)
		const free = await claimSpace(cleanup, at('5.5'), claims)
		for (const key of ['reach', 'others']) expect(free.ask(key)).toMatch(/^holds/u)
	})

	it('每個主體一份', async () => {
		const held = await claimSpace(cleanup, spec(other('1.5', PER), { other: dec('5.0') }, SAME, ['acc']), claims)
		for (const key of ['reach', 'back']) expect(held.ask(key)).toMatch(/^fails|^undecided /u)
	})

	it('存的是參數、`fixed` 或別的名詞：照數字處理，試得到剛好一樣的時候', async () => {
		const given = [noun('p', DECIMAL), noun('five', DECIMAL, { ...SYSTEM, initial: '5.0' })]
		// 一定先存了 5.0：`q` 是 5 時走不到。
		expect((await claimSpace(cleanup, [...given, ...spec(other('1.5'), { other: n('five') })], claims)).ask('reach')).toMatch(/^fails|^undecided /u)
		// 參數可以給別的、`fixed` 也可以是別的：每一個 `q` 都走得到。
		for (const operations of [
			[...given, ...spec(other('1.5'), { other: n('p') }, SAME, ['p'])],
			spec(noun('other', DECIMAL, { ...SYSTEM, outside: 'fixed' }), {}),
		]) expect((await claimSpace(cleanup, operations, claims)).ask('reach')).toMatch(/^holds|^undecided /u)
	})

	it('主張說的主體：建立之前一定先存了 5.0，不能說每一個都走得到', async () => {
		const ask = async (value: string) => (await claimSpace(cleanup, [
			noun('car', NUMBER), noun('acc', TEXT), flag('hit'), flag('tied'), other('1.5'), lamp('engine', { per: { nounId: 'tmp:car' } }), flag('mark', false, { per: { nounId: 'tmp:car' } }),
			...does('lay', { other: dec(value), hit: TRUE }, { when: not(HIT) }),
			operation('make', [failure('no'), outcome('done', { creates: 'tmp:engine', ...fresh('car') })]), predicated('condition', 'tmp:ready', 'make', 'no', HIT),
			...does('tie', { tied: TRUE }, { when: cmp('eq', n('car'), n('other')), params: ['car'] }), ...does('paint', { mark: TRUE }, { params: ['car'] }),
		], { c: { kind: 'reachability', assert: yes(n('mark')) } })).ask()
		// 永遠建立不了的名字怎麼算，17 章沒有寫清楚；和 `other` 是整數時一樣，是沒有查完。
		expect(await ask('5.0')).toMatch(/^undecided /u)
		expect(await ask('5.5')).toMatch(/^holds/u)
	})
})

describe('整數和小數比，整數也照數字處理', () => {
	const DECIMAL: Json = { type: 'decimal', scale: 0, min: '5', max: '6' }
	const base = [noun('z', NUMBER), number('last', 77), ...does('pick', { last: n('z') }, { extra: fresh('z') })]

	it('挑得到 5 時不能說 `last` 永遠不是 `q`', async () => {
		const claim = (value: Json, extra: Json = {}) => ({ c: { kind: 'invariant', assert: not(cmp('eq', n('last'), value)), ...extra } })
		expect((await claimSpace(cleanup, [...base, noun('q', DECIMAL)], claim(n('q'), { for: ['q'] }))).ask()).toMatch(/^fails|^undecided /u)
		expect((await claimSpace(cleanup, [...base, noun('k', DECIMAL, { ...SYSTEM, outside: 'fixed' })], claim(n('k')))).ask()).toMatch(/^fails|^undecided /u)
	})

	it('存進小數再比也一樣', async () => {
		const space = await claimSpace(cleanup, [...base, stored('d', { type: 'decimal', scale: 1 }, '1.0'), ...does('copy', { d: n('last') })], { c: { kind: 'invariant', assert: not(cmp('eq', n('d'), lit('decimal', '5.0'))) } })
		expect(space.ask()).toMatch(/^fails|^undecided /u)
	})
})

describe('`fresh` 挑的是一般的值、拿去比的另一邊只有幾個值（D587 (1)）', () => {
	const START = lit('text', 'cd')
	const base = (type: Json, start: string, START: Json) => [noun('z', type), noun('q', type), stored('last', type, start), ...does('pick', { last: n('z') }, { when: cmp('eq', n('last'), START), extra: fresh('z') })]
	const ids = (type: Json) => stored('codes', { type: 'list', fields: [field('id', type)], identity: 'id' }, [])
	const put: Json = { codes: { edit: { add: [{ record: { id: n('p') } }] } } }

	// 挑得到剛好一樣的，都不能說「永遠不會」。不同樣式的文字比不出來，是沒有查完；整數要真的試過。
	it.each<readonly [string, Json, Json, string, Json]>([
		['樣式', TEXT, { ...TEXT, pattern: 'ab' }, 'cd', START],
		['樣式有兩個值', TEXT, { ...TEXT, pattern: '[ab]' }, 'cd', START],
		['一個字元', TEXT, { ...TEXT, maxLength: 1 }, 'cd', START],
		['整數的範圍', NUMBER, range(5, 6), '77', int(77)],
		['小數的範圍', NUMBER, { type: 'decimal', scale: 0, min: '5', max: '6' }, '77', int(77)],
		['一樣的文字', TEXT, TEXT, 'cd', START],
	])('%s', async (_, type, few, start, initial) => {
		const equal = cmp('eq', n('last'), n('p'))
		const specs: Record<string, readonly [readonly SemanticOperation[], Json]> = {
			named: [[noun('p', few)], { kind: 'invariant', for: ['p'], assert: not(equal) }],
			after: [[noun('p', few)], { kind: 'absence', for: ['p'], after: happens('pick', 'done'), never: equal }],
			stored: [[noun('p', few), noun('other', { ...few, optional: true }, { ...SYSTEM, initial: null }), ...does('lay', { other: n('p') }, { params: ['p'] })], { kind: 'invariant', assert: not(cmp('eq', n('last'), n('other'))) }],
			listed: [[noun('p', few), ids(few), ...does('lay', put, { params: ['p'] })], { kind: 'invariant', assert: not({ op: 'exists', list: 'codes', as: 'r', holds: cmp('eq', { field: 'id', of: 'r' }, n('last')) }) }],
			called: [[noun('p', few), flag('hit'), ...does('go', { hit: TRUE }, { params: ['p'], when: equal })], { kind: 'invariant', assert: not(yes(n('hit'))) }],
			// 沒有 `fresh`，兩個都是傳進來的。
			given: [[noun('p', few), noun('t', type), flag('hit'), ...does('go', { hit: TRUE }, { params: ['t', 'p'], when: cmp('eq', n('t'), n('p')) })], { kind: 'invariant', assert: not(yes(n('hit'))) }],
			later: [[noun('p', few), ...does('lay', {}, { params: ['p'] })], { kind: 'absence', for: ['q'], after: cmp('eq', n('last'), n('q')), never: happens('lay', 'done', { p: n('q') }) }],
		}
		// 識別欄位和主體的名字不能是小數。
		if (few.type === 'decimal') delete specs.listed
		else specs.subject = [[noun('p', few), lamp('car', { per: { nounId: 'tmp:p' } }), operation('make', [failure('no'), outcome('done', { creates: 'tmp:car', whenExists: 'no' })], ['p'])], { kind: 'invariant', assert: not(all(equal, { state: { lifecycleId: 'tmp:car' }, in: ['off', 'on'] })) }]
		for (const [key, [more, claim]] of Object.entries(specs)) {
			const answer = (await claimSpace(cleanup, [...base(type, start, initial), ...more], { c: claim })).ask()
			expect(`${key} ${answer}`).toMatch(few === type && key !== 'subject' ? /^\w+ fails/u : /^\w+ (?:fails|undecided)/u)
		}
	})
})

describe('整數的答案靠「不同的編號之間不會重複」時要列，不給確定的不成立（D587 (7)）', () => {
	const FIVE = cmp('eq', n('last'), int(5))
	const base = [noun('z', NUMBER), noun('p', NUMBER), number('last', 0), flag('laid'), ...does('pick', { last: n('z') }, { when: yes(n('laid')), extra: fresh('z') })]
	const reach = { c: { kind: 'reachability', assert: FIVE } }

	it('`pick` 之前一定要先把 5 存進有關的 `other`', async () => {
		const space = await claimSpace(cleanup, [...base, number('other', 0), flag('tied'), ...does('lay', { other: int(5), laid: TRUE }), ...does('tie', { tied: TRUE }, { when: cmp('eq', n('last'), n('other')) })], reach)
		expect(space.names(space.relevant('c').nouns.keys())).toContain('other')
		expect(space.ask('c')).toMatch(/^undecided .*names_apart/u)
	})

	it.each<readonly [string, readonly SemanticOperation[]]>([
		['照名字處理', []],
		['比過大小、照數字處理', [flag('small'), ...does('low', { small: TRUE }, { when: cmp('lt', n('last'), int(3)) })]],
	])('`pick` 之前一定要先把 5 放進和主張無關的清單：%s', async (_, more) => {
		const list = stored('ot', { type: 'list', identity: 'id', fields: [field('id', NUMBER)] }, [])
		const space = await claimSpace(cleanup, [...base, ...more, list, ...does('lay', { laid: TRUE, ot: { edit: { add: [{ record: { id: int(5) } }] } } })], reach)
		const answer = space.answer('c')
		expect(answer.status).not.toBe('fails')
		expect(JSON.stringify(answer)).toContain('names_apart')
	})

	it('`other` 只存同一步用 `fresh` 挑的值、起始值也有寫：文字的 `reachability` 不用放，整數的要放', async () => {
		const spec = (type: Json, start: string, value: Json) => [
			...['z', 'y', 'q'].map(key => noun(key, type)), stored('last', type, start), stored('other', type, start), flag('laid'), flag('tied'), ...does('pick', { last: n('z') }, { when: yes(n('laid')), extra: fresh('z') }),
			...does('lay', { other: value, laid: TRUE }, { extra: fresh('y') }), ...does('tie', { tied: TRUE }, { when: cmp('eq', n('last'), n('other')) }),
		]
		for (const [type, start, value, placed] of [[TEXT, 'cd', n('y'), false], [TEXT, 'cd', lit('text', 'ab'), true], [NUMBER, '0', n('y'), true], [NUMBER, '0', int(5), true]] as const) {
			const space = await claimSpace(cleanup, spec(type, start, value), { c: { kind: 'reachability', for: ['q'], assert: cmp('eq', n('last'), n('q')) } })
			expect(space.names(space.relevant('c').nouns.keys()).includes('other')).toBe(placed)
		}
	})
})

describe('整數的編號被和主張無關的清單占住（D587 (7)）', () => {
	it('不能什麼都不說：列「編號之間當成不會重複」', async () => {
		const AT = (value: number) => cmp('eq', n('x'), int(value))
		const base = [noun('z', NUMBER), noun('q', NUMBER), number('x', 7), ...does('pick', { x: n('z') }, { when: AT(7), extra: fresh('z') })]
		const list = stored('ot', { type: 'list', identity: 'id', fields: [field('id', NUMBER)] }, [])
		const space = await claimSpace(cleanup, [...base, list, ...does('put', { ot: { edit: { add: [{ record: { id: n('q') } }] } } }, { params: ['q'] })], { c: { kind: 'recoverability', when: AT(7), assert: AT(5000) }, r: { kind: 'reachability', assert: AT(5000) } })
		for (const key of ['c', 'r']) {
			expect(space.answer(key).status).not.toBe('fails')
			expect(JSON.stringify(space.answer(key))).toContain('names_apart')
		}
	})
})

it('照數字處理的 `fresh`，試的值用完是沒有查完的原因（D587 (5)）', async () => {
	const small = cmp('lt', n('last'), int(3))
	const space = await claimSpace(cleanup, [noun('z', NUMBER), number('last', 0), ...does('pick', { last: n('z') }, { extra: fresh('z') })], { c: { kind: 'invariant', assert: any(small, not(small)) } })
	expect(space.ask('c')).toMatch(/^undecided .*fresh_not_exhausted\(pick done z\)/u)
})
