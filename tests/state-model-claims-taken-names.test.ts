import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, any, claimSpace, does, flag, n, not, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, predicated, TEXT, yes } from './support/state-model'

// `fresh` 挑不到的值還有誰先用掉了（17 §1.1、D585 (6)(7)）：一開始的資料、規格裡寫出來的、這次的參數、看得到和看不到的操作。答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const at = (operations: readonly SemanticOperation[], claims: Json) => claimSpace(cleanup, operations, claims)

const ACCOUNT = { per: { nounId: 'tmp:acc' } }
const NUMBER = { type: 'integer', min: '1' }
const FINITE = { type: 'text', maxLength: 2 }
const fresh = (...keys: readonly string[]) => ({ extra: { choices: keys.map(key => ({ noun: key, fresh: true })) } })
const same = (left: string, right: string) => cmp('eq', n(left), n(right))
const back = (assert: Json, when?: Json, extra: Json = {}): Json => ({ kind: 'recoverability', assert, ...(when ? { when } : {}), ...extra })
const reach = (assert: Json, extra: Json = {}): Json => ({ kind: 'reachability', assert, ...extra })
const Q = { for: ['q'] }
const listed = (key: string, type: Json, extra: Json = {}) => noun(key, { type: 'list', identity: 'id', fields: [field('id', type)] }, { ...SYSTEM, ...extra })
const row = (list: string, value: Json) => ({ [list]: { edit: { add: [{ record: { id: value } }] } } })

/** `last` 還是 `zz` 時，`pick` 用 `fresh` 挑一個存進去，只做得了一次。 */
const waiting = cmp('eq', n('last'), lit('text', 'zz'))
const base = (when: Json = waiting, params: readonly string[] = []) => [noun('q', TEXT), noun('z', TEXT), noun('last', TEXT, { ...SYSTEM, initial: 'zz' }), ...does('pick', { last: n('z') }, { params, when, ...fresh('z') })]
const asked = { reached: reach(same('last', 'q'), Q), back: back(same('last', 'q'), waiting, Q) }

describe('一開始的資料已經用掉的，`for` 和起點也要試（D585 (7)）', () => {
	it('和主張無關的清單一開始就有的識別值，挑不到', async () => {
		const drop = (params: readonly string[] = []) => [noun('g', TEXT), ...does('drop', { o: { edit: { remove: { as: 'x', where: cmp('eq', { field: 'id', of: 'x' }, n('g')) } } } }, { params: [...params, 'g'] })]
		for (const extra of [[listed('o', TEXT, { initial: [{ id: 'ab' }] })], [listed('o', TEXT, { initial: [{ id: 'ab' }] }), ...drop()], [noun('acc', TEXT), listed('o', TEXT, { ...ACCOUNT, initial: [{ id: 'ab' }] }), ...drop(['acc'])]]) {
			const space = await at([...base(), ...extra], asked)
			expect(space.ask('reached')).toBe('fails')
			expect(space.ask('back')).toBe('fails')
		}
	})

	it('只有那一個挑不到：扣掉它就成立，沒有多的限定', async () => {
		const but = (assert: Json) => any(assert, cmp('eq', n('q'), lit('text', 'ab')))
		const space = await at([...base(), listed('o', TEXT, { initial: [{ id: 'ab' }] })], { reached: reach(but(same('last', 'q')), Q), back: back(but(same('last', 'q')), waiting, Q) })
		for (const key of ['reached', 'back']) {
			expect(space.ask(key)).toMatch(/^holds/u)
			expect(space.limits(key)).toEqual([])
		}
	})

	it('沒有寫起始值、不會變的名詞可能就是它：`recoverability` 要每一種都回得去', async () => {
		const spec = [...base(), listed('o', TEXT, { initial: [{ id: 'ab' }] }), noun('fixed', TEXT, { ...SYSTEM, outside: 'fixed' })]
		const space = await at(spec, { back: back(same('last', 'fixed'), waiting), reached: reach(all(same('last', 'fixed'), not(waiting))) })
		expect(space.ask('back')).toBe('fails')
		// 有關的名詞現在存著的，挑不挑得到有兩種讀法（D587 (13) 和 D585 (7)），兩邊都不說。
		expect(space.ask('reached')).toBe('undecided value_unknown(pick done fixed)')
	})

	it('整數也試；編號之間當成不會重複，所以只到沒有查完（D559）', async () => {
		const start = cmp('eq', n('last'), int(77))
		const spec = [noun('q', NUMBER), noun('z', NUMBER), noun('last', NUMBER, { ...SYSTEM, initial: '77' }), ...does('pick', { last: n('z') }, { when: start, ...fresh('z') }), listed('o', NUMBER, { initial: [{ id: '5' }] })]
		const space = await at(spec, { reached: reach(same('last', 'q'), Q), back: back(same('last', 'q'), start, Q) })
		for (const key of ['reached', 'back']) expect(space.ask(key)).toMatch(/^undecided .*not_found_in_range\((?:o\.id z|z o\.id) names_apart\)/u)
	})

	it('不同型別的識別值不擋：整數的 5 不是文字', async () => {
		const space = await at([...base(), listed('o', NUMBER, { initial: [{ id: '5' }] })], asked)
		for (const key of ['reached', 'back']) {
			expect(space.ask(key)).toMatch(/^holds/u)
			expect(space.limits(key)).toEqual([])
		}
	})

	it('排在前面的那一個放不進型別時，換下一個放得下的', async () => {
		const start = cmp('eq', n('last'), int(77))
		const LARGE = { type: 'integer', min: '100' }
		for (const [ids, answer] of [[['5', '500'], /^undecided .*not_found_in_range\((?:o\.id z|z o\.id) names_apart\)/u], [['5'], /^holds$/u]] as const) {
			const spec = [noun('q', LARGE), noun('z', NUMBER), noun('last', NUMBER, { ...SYSTEM, initial: '77' }), noun('fixed', LARGE, { ...SYSTEM, outside: 'fixed' }), ...does('pick', { last: n('z') }, { when: start, ...fresh('z') }), listed('o', NUMBER, { initial: ids.map(id => ({ id })) })]
			const space = await at(spec, { asked: back(same('last', 'q'), start, Q), fixed: back(same('last', 'fixed'), start) })
			expect(space.ask('asked')).toMatch(answer)
			// `fixed` 自己存著的那一個，挑不挑得到有兩種讀法（D587 (13)）。
			expect(space.ask('fixed')).toMatch(/^undecided /u)
		}
	})

	it('同一類的一次只多試一個：值再多，狀態也一樣；要兩個不同的時候兩個都試', async () => {
		const start = (...ids: readonly string[]) => listed('o', TEXT, { initial: ids.map(id => ({ id })) })
		const many = Array.from({ length: 30 }, (_, index) => `s${index}`)
		const [few, more] = [await at([...base(), start('a')], asked), await at([...base(), start(...many)], asked)]
		for (const key of ['reached', 'back']) expect([more.ask(key), more.answer(key).states]).toEqual([few.ask(key), few.answer(key).states])

		const two = { c: reach(any(same('last', 'q'), same('last', 'r'), same('q', 'r')), { for: ['q', 'r'] }) }
		expect((await at([...base(), noun('r', TEXT), start('a')], two)).ask()).toBe('holds')
		expect((await at([...base(), noun('r', TEXT), start('a', 'b')], two)).ask()).toBe('fails')
	})

	it('起始值沒有寫、或隨時可能換掉的清單：不知道有哪些，列成限定', async () => {
		const drop = [noun('g', TEXT), ...does('drop', { o: { edit: { remove: { as: 'x', where: cmp('eq', { field: 'id', of: 'x' }, n('g')) } } } }, { params: ['g'] })]
		for (const extra of [[listed('o', TEXT, { outside: 'fixed' })], [listed('o', TEXT, { outside: 'free' })], [listed('o', TEXT, { outside: 'free', initial: [] })], [listed('o', TEXT), ...drop]]) {
			const space = await at([...base(), ...extra], { ...asked, always: { kind: 'invariant', assert: any(waiting, not(waiting)) } })
			for (const key of ['reached', 'back']) {
				expect(space.ask(key)).toMatch(/^holds/u)
				expect(space.limits(key)).toEqual(['names_apart z'])
			}
			expect(space.limits('always')).toEqual([])
		}
	})
})

describe('規格裡寫出來的文字，看整份規格（D585 (7)）', () => {
	const other = noun('other', TEXT, { ...SYSTEM, initial: 'yy' })

	it('和主張無關的操作把它們連在一起也算', async () => {
		for (const extra of [[other, ...does('keep', { other: n('z') }, fresh('z'))], [noun('other', TEXT, { ...SYSTEM, initial: 'zz' }), ...does('keep', { other: n('z') }, fresh('z')), ...does('clear', { other: lit('text', 'yy') })]]) {
			const space = await at([...base(), ...extra], { c: reach(same('last', 'q'), Q), d: reach(any(same('last', 'q'), cmp('eq', n('q'), lit('text', 'yy'))), Q) })
			expect(space.ask('c')).toBe('fails')
			expect(space.ask('d')).toMatch(/^holds/u)
		}
	})

	it('沒有關係的寫出來的值挑得到', async () => {
		const space = await at([...base(), other], asked)
		for (const key of ['reached', 'back']) expect(space.ask(key)).toMatch(/^holds/u)
		// 帳號和 `admin` 比過；挑的編號和帳號只是不能相同，不是同一組。
		const guarded = [noun('acc', TEXT), ...base(all(waiting, not(cmp('eq', n('acc'), lit('text', 'admin')))), ['acc'])]
		const named = await at(guarded, { c: reach(cmp('eq', n('last'), n('q')), Q), d: back(same('last', 'q'), waiting, Q) })
		for (const key of ['c', 'd']) expect(named.ask(key)).toMatch(/^holds/u)
	})
})

describe('這次的參數、同一個結果挑的其他值（D585 (7)）', () => {
	it('主張說的主體由參數指出來：挑不到它自己的名字', async () => {
		const name = cmp('eq', n('name'), lit('text', 'zz'))
		const spec = [noun('acc', TEXT), noun('q', TEXT), noun('z', TEXT), noun('name', TEXT, { ...ACCOUNT, initial: 'zz' }), ...does('pick', { name: n('z') }, { params: ['acc'], ...fresh('z') })]
		const space = await at(spec, { c: reach(same('name', 'q'), Q), d: reach(any(same('name', 'q'), same('q', 'acc')), { for: ['acc', 'q'] }), e: back(same('name', 'q'), name, Q) })
		expect(space.ask('c')).toBe('fails')
		expect(space.ask('d')).toMatch(/^holds/u)
		expect(space.ask('e')).toMatch(/^fails/u)
	})

	it('參數或挑的值只能是某一個時，挑不到那一個', async () => {
		const fixed = noun('fixed', TEXT, { ...SYSTEM, outside: 'fixed' })
		const given = [fixed, noun('p', TEXT), ...base(all(waiting, same('p', 'fixed')), ['p'])]
		const picked = [fixed, noun('w', TEXT), noun('q', TEXT), noun('z', TEXT), noun('last', TEXT, { ...SYSTEM, initial: 'zz' }), ...does('pick', { last: n('z') }, { when: waiting, extra: { choices: [{ noun: 'z', fresh: true }, { noun: 'w' }] } }), predicated('choice', 'tmp:only', 'pick', 'done', same('w', 'fixed'))]
		for (const spec of [given, picked]) {
			const space = await at(spec, { c: back(same('last', 'q'), waiting, Q), d: back(any(same('last', 'q'), same('q', 'fixed')), waiting, Q) })
			expect(space.ask('c')).toBe('fails')
			expect(space.ask('d')).toMatch(/^holds/u)
		}
	})

	it('沒有地方讀的參數隨便給：不多試；挑的值有限制時例外', async () => {
		const spec = [noun('p', TEXT), ...base(waiting, ['p'])]
		expect((await at(spec, asked)).ask('back')).toBe('holds')
		const only = [noun('fixed', TEXT, { ...SYSTEM, outside: 'fixed' }), ...base(all(waiting, not(cmp('eq', n('fixed'), lit('text', 'zz')))), ['p']), noun('p', TEXT), predicated('choice', 'tmp:only', 'pick', 'done', same('z', 'fixed'))]
		expect((await at(only, { c: { kind: 'invariant', assert: any(waiting, same('last', 'fixed')) } })).ask()).toMatch(/^undecided .*choice_impossible\(pick done z\)/u)
	})
})

describe('要走到那裡就一定會先用掉的（D585 (7)）', () => {
	const fixed = noun('fixed', TEXT, { ...SYSTEM, outside: 'fixed' })
	const start = [fixed, noun('p', TEXT), listed('o', TEXT, { initial: [] })]
	const note = (set: Json = {}) => does('note', { ...row('o', n('p')), ...set }, { params: ['p'], when: all(same('p', 'fixed'), cmp('eq', { op: 'count', list: 'o' }, int(0))) })

	it('放進看得到的清單，沒有和要的值比過也算', async () => {
		const spec = [...start, ...base(all(waiting, cmp('gte', { op: 'count', list: 'o' }, int(1)))), ...note()]
		const space = await at(spec, { c: back(same('last', 'q'), waiting, Q), d: back(any(same('last', 'q'), same('q', 'fixed')), waiting, Q) })
		expect(space.ask('c')).toBe('fails')
		expect(space.ask('d')).toMatch(/^holds/u)
	})

	it('改了和主張無關的清單、沒有寫改成什麼：不知道多了哪些，`reachability` 也列成限定', async () => {
		const spec = [listed('o', TEXT, { initial: [] }), flag('open'), ...base(all(waiting, yes(n('open')))), operation('note', [outcome('done', { changes: ['o', 'open'] })]), effect('tmp:opens', 'tmp:note', 'done', { open: TRUE })]
		const space = await at(spec, { c: reach(same('last', 'q'), Q) })
		expect(space.ask()).toMatch(/^holds/u)
		expect(space.limits()).toEqual(['names_apart z'])
	})
})

describe('照名字處理不了的型別', () => {
	const types: Readonly<Record<string, readonly [type: Json, initial: unknown, literal: Json]>> = {
		小數: [{ type: 'decimal', scale: 2 }, '7.00', lit('decimal', '7.00')],
		時間點: [{ type: 'instant' }, '2026-01-01T00:00:00Z', lit('instant', '2026-01-01T00:00:00Z')],
		期間: [{ type: 'duration' }, 'PT1H', lit('duration', 'PT1H')],
		上下限都有寫的整數: [{ type: 'integer', min: '1', max: '9' }, '7', int(7)],
		值有限的文字: [FINITE, 'zz', lit('text', 'zz')],
		UUID那種長度的文字: [{ type: 'text', maxLength: 36 }, 'zz', lit('text', 'zz')],
	}

	/** 照數字處理、每一個值都試得到、或寫出來的和另外幾個都試得到的：一開始就是 `q` 的那一組，和挑一次就是 `q` 的其他每一組，都走得到。 */
	const counted = new Set(['小數', '時間點', '上下限都有寫的整數', '值有限的文字', 'UUID那種長度的文字'])
	it.each(Object.entries(types))('%s', async (name, [type, initial, literal]) => {
		const start = cmp('eq', n('last'), literal)
		const spec = [noun('q', type), noun('z', type), noun('last', type, { ...SYSTEM, initial }), ...does('pick', { last: n('z') }, { when: start, ...fresh('z') })]
		const space = await at(spec, { reached: reach(same('last', 'q'), Q), back: back(same('last', 'q'), start, Q), always: { kind: 'invariant', assert: any(start, not(start)) }, never: { kind: 'absence', after: start, never: not(start) } })
		const answers = Object.fromEntries(['reached', 'back', 'always', 'never'].map(key => [key, space.ask(key)]))
		if (!counted.has(name)) return expect(Object.values(answers).every(answer => answer.startsWith('undecided '))).toBe(true)
		for (const key of ['reached', 'back', 'always']) expect(answers[key], key).toMatch(/^(?:holds|undecided)/u)
		expect(answers.reached).toMatch(/^holds/u)
		expect(answers.never).toMatch(/^fails pick\(/u)
	})
})

describe('看不到的操作用掉值有限的文字（D585 (6)）', () => {
	const lost: Readonly<Record<string, readonly SemanticOperation[]>> = {
		用fresh挑: [noun('s', FINITE), noun('other', FINITE, { ...SYSTEM, initial: 'aa' }), ...does('burn', { other: n('s') }, fresh('s'))],
		當成建立的主體的名字: [noun('s', FINITE), lamp('login', { per: { nounId: 'tmp:s' } }), operation('mk', [failure('taken'), outcome('done', { creates: 'tmp:login', whenExists: 'taken' })], ['s'])],
		參數寫進識別欄位: [noun('s', FINITE), listed('notes', FINITE, { initial: [] }), ...does('note', row('notes', n('s')), { params: ['s'] })],
	}

	it.each(Object.entries(lost))('%s', async (_, extra) => {
		const space = await at([...base(), ...extra], asked)
		expect(space.ask('back')).toBe('holds')
		expect(space.limits('back')).toEqual(['names_apart z'])
		// 走得到只要有一種走法：和主張無關的都不做就好。
		expect(space.limits('reached')).toEqual([])
	})

	it('挑的值有 `choices` 的限制時，不是 `recoverability` 也列', async () => {
		const spec = [...base(), predicated('choice', 'tmp:only', 'pick', 'done', cmp('neq', n('z'), lit('text', 'yy')))]
		const claims = { c: { kind: 'invariant', assert: any(waiting, cmp('neq', n('last'), lit('text', 'yy'))) } }
		expect((await at(spec, claims)).limits()).toEqual([])
		const space = await at([...spec, ...lost.用fresh挑!], claims)
		expect(space.ask()).toBe('holds')
		expect(space.limits()).toEqual(['names_apart z'])
	})
})
