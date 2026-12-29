import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, any, claimSpace, does, FALSE, flag, happens, n, not, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, failure, field, int, type Json, lamp, lit, noun, operation, outcome, predicated, rule, TEXT, yes } from './support/state-model'

// 別的主體經過哪些途徑影響主張說的那一個（17 §5.1「要放幾個主體」、§6「哪些算相關」），個數放得夠不夠，和整數的編號只換放編號的地方。答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const at = (operations: readonly SemanticOperation[], claims: Json) => claimSpace(cleanup, operations, claims)

const CAR = { per: { lifecycleId: 'tmp:car' } }
const ACCOUNT = { per: { nounId: 'tmp:acc' } }
const VAN = { per: { nounId: 'tmp:van' } }
const NUMBER = { type: 'integer', min: '1' }
const always = (assert: Json): Json => ({ kind: 'invariant', assert })
const back = (assert: Json, when?: Json): Json => ({ kind: 'recoverability', assert, ...(when ? { when } : {}) })
const during = (lifecycle: string, state: string): Json => ({ state: { lifecycleId: `tmp:${lifecycle}` }, in: [state] })
/** 一份 Lifecycle 的環境事件要符合的條件：決策表的 `guards`。 */
const guarded = (lifecycle: string, event: string, predicate: Json): readonly SemanticOperation[] => {
	const key = `g${lifecycle}`
	return [
		rule(`tmp:${key}`, { expression: { predicates: { [key]: { predicate } } } }),
		rule(`tmp:${key}t`, { anchors: [{ lifecycleId: `tmp:${lifecycle}`, kind: 'condition', event }], decisionTable: { key: `${key}t`, inputs: [key], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { [key]: true }, then: { ok: true } }, { key: 'off', when: { [key]: false }, then: { ok: false } }], guards: [{ event, output: 'ok', values: [true] }] } }),
	]
}
const ok = yes(n('ok'))
const used = yes(n('used'))
/** 帳號各自有沒有被允許。 */
const accounts = [noun('acc', TEXT), flag('ok', false, ACCOUNT), ...does('allow', { ok: TRUE }, { params: ['acc'] })]

describe('主張說的那一種建立了別種主體', () => {
	/** 被允許的帳號才能建立一輛車，車做的事改到整個系統的 `used`。 */
	const spawn = (extra: Json, before: readonly unknown[] = [], params: readonly string[] = ['acc']) => [operation('spawn', [failure('no'), ...before, outcome('done', extra)], params), predicated('condition', 'tmp:may', 'spawn', 'no', ok)]
	const claim = { c: always(any(not(used), ok)) }

	it('沒有用名詞指出來的車', async () => {
		const spec = [...accounts, lamp('car'), flag('used'), flag('moving', false, CAR), ...spawn({ creates: 'tmp:car' }), ...does('drive', { moving: TRUE, used: TRUE })]
		expect((await at(spec, claim)).ask()).toMatch(/^fails allow\(acc=\S+\):done spawn\(acc=\S+\):done drive:done$/u)
	})

	it('車做的事只看車自己的狀態', async () => {
		const spec = [...accounts, lamp('car'), flag('used'), ...spawn({ creates: 'tmp:car' }), ...does('drive', { used: TRUE }, { when: during('car', 'off') })]
		expect((await at(spec, claim)).ask()).toMatch(/^fails allow\(acc=\S+\):done spawn\(acc=\S+\):done drive:done$/u)
	})

	it('用名詞指出來的，由參數給或挑新的', async () => {
		const rest = [flag('used'), flag('moving', false, VAN), ...does('drive', { moving: TRUE, used: TRUE }, { params: ['van'] })]
		const given = [...accounts, noun('van', TEXT), lamp('truck', VAN), ...spawn({ creates: 'tmp:truck', whenExists: 'taken' }, [failure('taken')], ['acc', 'van']), ...rest]
		const picked = [...accounts, noun('van', TEXT), lamp('truck', VAN), ...spawn({ creates: 'tmp:truck', choices: [{ noun: 'van', fresh: true }] }), ...rest]
		for (const spec of [given, picked]) expect((await at(spec, claim)).ask()).toMatch(/^fails allow\(acc=\S+\):done spawn\(.+\):done drive\(van=\S+\):done$/u)
	})
})

describe('環境事件的條件讀到主張說的那一種', () => {
	it('事件屬於整個系統：別的帳號被允許也開得了', async () => {
		const spec = [...accounts, lamp('job', SYSTEM), ...guarded('job', 'turnOn', ok)]
		expect((await at(spec, { c: always(any(not(during('job', 'on')), ok)) })).ask()).toMatch(/^fails allow\(acc=\S+\):done turnOn$/u)
	})

	it('一開始就在、沒有用名詞指出來的也一樣', async () => {
		const spec = [lamp('car'), flag('ok', false, CAR), ...does('allow', { ok: TRUE }), lamp('job', SYSTEM), ...guarded('job', 'turnOn', ok)]
		expect((await at(spec, { c: always(any(not(during('job', 'on')), ok)) })).ask()).toBe('fails allow:done turnOn')
	})

	it('事件之後才做得到的操作', async () => {
		const spec = [...accounts, lamp('job', SYSTEM), flag('used'), ...guarded('job', 'turnOn', ok), ...does('drive', { used: TRUE }, { when: during('job', 'on') })]
		expect((await at(spec, { c: always(any(not(used), ok)) })).ask()).toMatch(/^fails allow\(acc=\S+\):done turnOn drive:done$/u)
	})

	it('條件讀的是那一種的狀態', async () => {
		const spec = [noun('acc', TEXT), lamp('login', ACCOUNT), lamp('job', SYSTEM), ...guarded('job', 'turnOn', during('login', 'on'))]
		const off = during('login', 'off')
		expect((await at(spec, { c: { kind: 'absence', after: all(off, during('job', 'off')), never: all(off, during('job', 'on')) } })).ask()).toMatch(/^fails /u)
	})

	it('事件屬於別種主體：不知道碰到的是哪一對，不說成立', async () => {
		const spec = [...accounts, noun('van', TEXT), lamp('truck', VAN), flag('used'), ...guarded('truck', 'turnOn', ok), ...does('drive', { used: TRUE }, { params: ['van'], when: during('truck', 'on') })]
		expect((await at(spec, { c: always(any(not(used), ok)) })).ask()).toMatch(/^undecided .*subject_unclear\(truck turnOn\)/u)
	})
})

describe('其他看得到別的主體的地方', () => {
	it('`assume` 只說主張的那一個：別的做得到它不做的事', async () => {
		// 帳號有沒有權限不會變；`grow` 沒有條件看上限，有權限的一直做會不合型別，之後什麼都不知道（§1.5）。
		const spec = [noun('acc', TEXT), noun('admin', { type: 'boolean' }, { ...ACCOUNT, outside: 'fixed' }), noun('size', { type: 'integer', min: '0', max: '2' }, { ...ACCOUNT, initial: '0' }), ...does('grow', { size: plus('size', 1) }, { params: ['acc'], when: yes(n('admin')) })]
		const assert = cmp('lte', n('size'), int(0))
		const space = await at(spec, { plain: always(assert), member: { ...always(assert), assume: not(yes(n('admin'))) } })
		expect(space.ask('plain')).toMatch(/^fails grow/u)
		expect(space.ask('member')).toMatch(/^undecided .*value_out_of_type/u)
	})

	it('`recoverability` 要的那個整數編號，別的主體可能先挑走', async () => {
		const spec = [
			noun('acc', TEXT), noun('rowId', NUMBER), noun('gone', NUMBER), noun('rows', { type: 'list', fields: [field('id', NUMBER)], identity: 'id' }, { ...ACCOUNT, initial: [] }),
			...does('add', { rows: { edit: { add: [{ record: { id: n('rowId') } }] } } }, { params: ['acc'], extra: { choices: [{ noun: 'rowId', fresh: true }] }, when: cmp('eq', { op: 'count', list: 'rows' }, int(0)) }),
			...does('remove', { rows: { edit: { remove: { where: cmp('eq', { field: 'id' }, n('gone')) } } } }, { params: ['acc', 'gone'], when: not(cmp('eq', n('gone'), int(5))) }),
		]
		expect((await at(spec, { c: back({ op: 'exists', list: 'rows', holds: cmp('eq', { field: 'id' }, int(5)) }) })).ask()).toMatch(/^undecided/u)
	})

	it('主張沒有說的那一種，名字有地方讀：是哪一個有差別', async () => {
		const spec = [
			noun('van', TEXT), lamp('truck', VAN), flag('seen', false, VAN), noun('last', TEXT, { ...SYSTEM, initial: 'none' }), noun('before', TEXT, { ...SYSTEM, initial: 'none' }),
			operation('register', [failure('taken'), outcome('done', { creates: 'tmp:truck', whenExists: 'taken' })], ['van']), ...does('mark', { seen: TRUE, before: n('last'), last: n('van') }, { params: ['van'] }),
		]
		expect((await at(spec, { c: always(any(cmp('eq', n('before'), lit('text', 'none')), cmp('eq', n('before'), n('last')))) })).ask()).toMatch(/^fails (?:register\(van=\S+\):done |mark\(van=\S+\):done ){3}mark\(van=\S+\):done$/u)
	})

	it('只改自己的資料、只建立沒有人看的：別的主體沒有關係，沒有限定', async () => {
		const spec = [...accounts, ...does('deny', { ok: FALSE }, { params: ['acc'] }), lamp('car'), operation('note', [outcome('done', { creates: 'tmp:car' })], ['acc'])]
		const space = await at(spec, { c: back(ok), d: always(any(ok, not(happens('allow')))) })
		for (const key of ['c', 'd']) {
			expect(space.ask(key)).toBe('holds')
			expect(space.limits(key)).toEqual([])
		}
	})
})

describe('個數放得夠不夠', () => {
	it('期間指出來的主體有無限多個：不當成全部放進來了', async () => {
		const spec = [noun('acc', { type: 'duration' }), flag('on', false, ACCOUNT), number('count', 0), ...does('start', { on: TRUE, count: plus('count', 1) }, { params: ['acc'], when: not(yes(n('on'))) })]
		const space = await at(spec, { one: always(cmp('lte', n('count'), int(1))), two: always(cmp('lte', n('count'), int(2))) })
		expect(space.ask('one')).toBe('undecided subjects_too_few(acc)')
		expect(space.ask('two')).toBe('undecided subjects_too_few(acc)')
	})

	it('時間點指出來的，試的不比個數多', async () => {
		const spec = [noun('acc', { type: 'instant', min: '2000-01-01T00:00:00Z' }), flag('on', false, ACCOUNT), number('count', 0), ...does('start', { on: TRUE, count: plus('count', 1) }, { params: ['acc'], when: not(yes(n('on'))) })]
		expect((await at(spec, { c: always(cmp('lte', n('count'), int(2))) })).ask()).toBe('undecided subjects_too_few(acc)')
	})

	it('放滿了剛好相等：再一個就會錯，不說成立', async () => {
		const spec = [
			lamp('car'), flag('voted', false, CAR), number('votes', 0), flag('closed'), operation('buy', [failure('late'), outcome('done', { creates: 'tmp:car' })]), predicated('condition', 'tmp:late', 'buy', 'late', not(yes(n('closed')))),
			...does('close', { closed: TRUE }), ...does('vote', { voted: TRUE, votes: plus('votes', 1) }, { when: not(yes(n('voted'))) }),
		]
		expect((await at(spec, { c: always(cmp('lte', n('votes'), int(3))) })).ask()).toBe('undecided threshold_not_reached(car assert#0)')
	})

	it('`free` 的隨時可以是任何值，不算動過', async () => {
		const spec = [noun('acc', TEXT), noun('ready', { type: 'boolean' }, { ...ACCOUNT, outside: 'free' }), number('count', 0), ...does('go', { count: { op: 'if', condition: yes(n('ready')), then: int(1), else: int(9) } }, { params: ['acc'], when: yes(n('ready')) })]
		const space = await at(spec, { c: always(cmp('lte', n('count'), int(3))) })
		expect(space.ask()).toBe('holds')
		expect(space.limits()).toEqual(['acc<=2'])
	})

	it('多放的那一次被別的限定擋住：一起列出來（strictness 第 55 列）', async () => {
		const more = (name: string) => cmp('add', n(name), int(1))
		const three = cmp('add', more('own'), cmp('add', more('own'), more('own')))
		const spec = [
			lamp('car'), noun('own', { type: 'integer', min: '0', max: '2' }, { ...CAR, initial: '0' }), number('total', 0), flag('won'), operation('buy', [outcome('done', { creates: 'tmp:car' })]),
			...does('vote', { own: more('own'), total: more('total'), won: { op: 'if', condition: all(cmp('eq', more('own'), int(2)), cmp('gte', more('total'), three)), then: TRUE, else: n('won') } }, { when: cmp('lt', n('own'), int(2)) }),
		]
		const space = await at(spec, { c: always(not(yes(n('won')))) })
		// 三輛車各投兩次就會錯，看不到；`total` 只有放 3 個時才被擋。
		expect(space.ask()).toBe('holds')
		expect(space.limits()).toEqual(['car<=2', 'total capped'])
	})
})

describe('整數的編號和一般的數', () => {
	const trucks = (type: Json) => [noun('van', type), lamp('truck', VAN), flag('used', false, VAN), operation('make', [outcome('done', { creates: 'tmp:truck', choices: [{ noun: 'van', fresh: true }] })])]
	const three = (name: string) => cmp('add', n(name), cmp('add', n(name), n(name)))

	it('一般的數剛好是可以換的編號時，照原樣', async () => {
		// `x` 會是 1800，`y` 是 600；編號從規格裡的數之外開始，也用得到 1800。
		const spec = [
			...trucks(NUMBER), noun('q', { type: 'integer', min: '0', max: '600' }), number('x', 0), number('y', 0), ...does('set', { x: three('q'), y: n('q') }, { params: ['q'] }),
			...does('use', { used: TRUE }, { params: ['van'], when: all(cmp('gte', n('x'), three('y')), cmp('gte', n('y'), int(600))) }),
		]
		const both = not(all(cmp('gte', n('x'), three('y')), cmp('gte', n('y'), int(600))))
		const space = await at(spec, { own: always(not(used)), shared: always(any(both, all(used, not(used)))) })
		expect(space.ask('own')).toMatch(/^fails (?=.*set\(q=600\):done).*use\(van=\d+\):done$/u)
		expect(space.ask('shared')).toMatch(/^fails (?:make\(van=\d+\):done )*set\(q=600\):done/u)
	})

	it('同一份規格有別種型別的參數和資料：照樣重放得出來', async () => {
		const enumeration = { type: 'enum', values: [{ value: 'A' }, { value: 'B' }] }
		for (const type of [enumeration, TEXT, { type: 'instant' }, { type: 'decimal', scale: 1 }, { type: 'boolean' }]) {
			const spec = [...trucks(NUMBER), noun('q', type), ...does('use', { used: TRUE }, { params: ['van', 'q'] })]
			expect((await at(spec, { c: always(not(used)) })).ask()).toMatch(/^fails make\(van=\d+\):done use\(van=\d+ q=\S+\):done$/u)
		}
		const stored = [...trucks(NUMBER), noun('q', TEXT), noun('last', TEXT, { ...SYSTEM, initial: 'zz' }), ...does('put', { last: n('q') }, { params: ['q'] }), ...does('use', { used: TRUE }, { params: ['van'], when: not(cmp('eq', n('last'), lit('text', 'zz'))) })]
		expect((await at(stored, { c: always(not(used)) })).ask()).toMatch(/^fails (?=.*put).*use\(van=\d+\):done$/u)
	})

	it('文字的名字不會和規格裡寫的文字撞到', async () => {
		// 別的地方寫了 `n1_5`、`n2_5`，和可以換的名字長得一樣。
		for (const text of ['n1_5', 'n2_5']) {
			const spec = [...trucks(TEXT), noun('mark', TEXT, { ...SYSTEM, initial: 'zz' }), ...does('note', { mark: lit('text', text) }), ...does('use', { used: TRUE }, { params: ['van'], when: cmp('eq', n('mark'), lit('text', text)) })]
			expect((await at(spec, { c: always(not(used)) })).ask()).toMatch(/^fails (?=.*note).*use\(van=\S+\):done$/u)
		}
	})
})
