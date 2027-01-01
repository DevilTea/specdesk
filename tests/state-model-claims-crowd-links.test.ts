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

	it('觸發的事件屬於整個系統：別的帳號也開得了', async () => {
		const start = [operation('start', [failure('no'), failure('busy'), outcome('done', { events: [{ lifecycleId: 'tmp:job', event: 'turnOn', whenUnavailable: 'busy' }] })], ['acc']), predicated('condition', 'tmp:may', 'start', 'no', ok)]
		expect((await at([...accounts, lamp('job', SYSTEM), ...start], { c: always(any(not(during('job', 'on')), ok)) })).ask()).toMatch(/^fails allow\(acc=\S+\):done start\(acc=\S+\):done$/u)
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

describe('別人用 `fresh` 挑走的值，這一個就挑不到（D585 (4)(5)）', () => {
	const NEW = { extra: { choices: [{ noun: 'z', fresh: true }] } }
	const types = [[TEXT, 'zz', lit('text', 'zz')], [NUMBER, '77', int(77)]] as const
	const same = (left: string, right: string) => cmp('eq', n(left), n(right))
	/** 自己的名字不問：`pick` 的參數就是它，本來就挑不到（17 §1.1，D585 (7)）。 */
	const orOwn = (assert: Json, other: string) => any(assert, same(other, 'acc'))

	it('`recoverability` 要的是某一個值：`for` 列的，或沒有寫起始值、不會變的那一個', async () => {
		for (const [type, initial, start] of types) {
			const waiting = cmp('eq', n('name'), start)
			const spec = [noun('acc', TEXT), noun('q', type), noun('z', type), noun('fixed', type, { ...SYSTEM, outside: 'fixed' }), noun('name', type, { ...ACCOUNT, initial }), ...does('pick', { name: n('z') }, { params: ['acc'], when: waiting, ...NEW })]
			const space = await at(spec, type === TEXT ? { asked: { ...back(orOwn(same('name', 'q'), 'q'), waiting), for: ['acc', 'q'] }, kept: { ...back(orOwn(same('name', 'fixed'), 'fixed'), waiting), for: ['acc'] } } : { asked: { ...back(same('name', 'q'), waiting), for: ['q'] }, kept: back(same('name', 'fixed'), waiting) })
			for (const key of ['asked', 'kept']) expect(space.ask(key)).toMatch(/^undecided .*not_found_in_range\(acc subjects\)/u)
		}
	})

	it('別的操作挑走同一組的，和主張讀到的資料沒有關係也算', async () => {
		for (const [type, initial, start] of types) {
			const waiting = cmp('eq', n('last'), start)
			const spec = [noun('q', type), noun('z', type), noun('last', type, { ...SYSTEM, initial }), noun('other', type, { ...SYSTEM, initial }), ...does('pick', { last: n('z') }, { when: waiting, ...NEW })]
			const burn = does('burn', { other: n('z') }, NEW)
			const claims = { c: { ...back(same('last', 'q'), waiting), for: ['q'] } }
			expect((await at(spec, claims)).ask()).toBe('holds')
			expect((await at([...spec, ...burn], claims)).ask()).toMatch(type === TEXT ? /^fails burn\(z=\S+\):done$/u : /^undecided .*not_found_in_range\(z names_apart\)/u)
		}
	})

	it('不是用 `fresh` 的也會用掉：放進自己清單的識別欄位、當成建立的帳號的名字', async () => {
		const waiting = cmp('eq', n('last'), lit('text', 'zz'))
		const claims = { c: { ...back(same('last', 'q'), all(waiting, not(used))), for: ['q'] } }
		const last = [noun('q', TEXT), noun('last', TEXT, { ...SYSTEM, initial: 'zz' }), flag('used', false, ACCOUNT), ...does('use', { used: TRUE }, { params: ['acc'] })]
		// 自己要先 `used` 才記得了，那時已經不問；別的帳號記了 `q`，就再也挑不到。
		const noted = [
			noun('acc', TEXT), noun('z', TEXT), ...last, noun('notes', { type: 'list', fields: [field('id', TEXT)], identity: 'id' }, { ...ACCOUNT, initial: [] }),
			...does('pick', { last: n('z') }, { when: waiting, ...NEW }), ...does('note', { notes: { edit: { add: [{ record: { id: n('z') } }] } } }, { params: ['acc', 'z'], when: all(used, cmp('eq', { op: 'count', list: 'notes' }, int(0))) }),
		]
		expect((await at(noted, claims)).ask()).toMatch(/^undecided (?!budget)/u)
		const named = [
			noun('acc', TEXT), lamp('login', ACCOUNT), ...last, operation('register', [failure('taken'), outcome('done', { creates: 'tmp:login', whenExists: 'taken' })], ['acc']),
			...does('pick', { last: n('acc') }, { when: waiting, extra: { choices: [{ noun: 'acc', fresh: true }] } }),
		]
		// 自己的名字不問：是別的帳號註冊時用掉了 `q`。
		expect((await at(named, { c: { ...claims.c, assert: any(same('last', 'q'), same('q', 'acc')) } })).ask()).toMatch(/^(?:fails|undecided) /u)
	})

	it('用不完的不分哪一組：別的名詞挑走一樣的文字也算', async () => {
		const waiting = cmp('eq', n('last'), lit('text', 'zz'))
		const spec = [
			noun('q', TEXT), noun('z', TEXT), noun('w', TEXT), noun('last', TEXT, { ...SYSTEM, initial: 'zz' }), noun('other', TEXT, { ...SYSTEM, initial: 'zz' }), flag('open'),
			...does('pick', { last: n('z') }, { when: all(waiting, yes(n('open'))), ...NEW }), ...does('burn', { other: n('w'), open: TRUE }, { extra: { choices: [{ noun: 'w', fresh: true }] } }),
		]
		expect((await at(spec, { c: { ...back(same('last', 'q'), waiting), for: ['q'] } })).ask()).toMatch(/^fails burn\(w=\S+\):done$/u)
	})

	it('`choices` 只剩一個值時，不是 `recoverability` 也一樣：挑不到就不知道會變成什麼', async () => {
		const spec = [noun('acc', TEXT), noun('z', NUMBER), noun('name', NUMBER, { ...ACCOUNT, initial: '77' }), flag('used', false, ACCOUNT), ...does('pick', { name: n('z'), used: TRUE }, { params: ['acc'], when: not(used), ...NEW }), predicated('choice', 'tmp:only', 'pick', 'done', cmp('eq', n('z'), int(5)))]
		expect((await at(spec, { c: always(any(not(used), cmp('eq', n('name'), int(5)))) })).ask()).toMatch(/^undecided .*choice_impossible\(pick done z\)/u)
	})

	it('`choices` 只剩一個值時，和主張無關的操作先挑走也一樣（D585 (5)）', async () => {
		for (const type of [TEXT, NUMBER]) {
			const only = type === TEXT ? n('fixed') : int(5)
			const spec = [noun('z', type), noun('fixed', type, { ...SYSTEM, outside: 'fixed' }), flag('used'), ...does('pick', { used: TRUE }, { when: not(used), ...NEW }), predicated('choice', 'tmp:only', 'pick', 'done', cmp('eq', n('z'), only))]
			const burn = [noun('other', type, { ...SYSTEM, initial: type === TEXT ? 'zz' : '77' }), ...does('burn', { other: n('z') }, NEW)]
			const claims = { c: always(not(all(used, not(used)))) }
			expect((await at([...spec, ...burn], claims)).ask()).toMatch(/^undecided .*choice_impossible\(pick done z\)/u)
		}
	})

	it('存進別的地方之後才比也算：清單的欄位、`definedBy`、決策表', async () => {
		const waiting = cmp('eq', n('name'), lit('text', 'zz'))
		const base = [noun('acc', TEXT), noun('q', TEXT), noun('z', TEXT), noun('fixed', TEXT, { ...SYSTEM, outside: 'fixed' }), noun('name', TEXT, { ...ACCOUNT, initial: 'zz' })]
		const pick = (set: Json = {}) => does('pick', { name: n('z'), ...set }, { params: ['acc'], when: waiting, ...NEW })
		const list = [...base, noun('kept', { type: 'list', fields: [field('code', TEXT)] }, { ...ACCOUNT, initial: [] }), ...pick({ kept: { edit: { add: [{ record: { code: n('z') } }] } } })]
		expect((await at(list, { c: { ...back(orOwn(any({ op: 'exists', list: 'kept', as: 'k', holds: cmp('eq', { field: 'code', of: 'k' }, n('q')) }, cmp('eq', n('q'), lit('text', 'zz'))), 'q'), waiting), for: ['acc', 'q'] } })).ask()).toMatch(/^undecided (?!budget)/u)
		const shown = [...base, ...pick(), rule('tmp:copied', { expression: { formulas: { copied: { type: TEXT, expression: n('name') } } } }), noun('shown', TEXT, { definedBy: { formula: 'copied' } })]
		expect((await at(shown, { c: { ...back(orOwn(same('shown', 'q'), 'q'), waiting), for: ['acc', 'q'] } })).ask()).toMatch(/^undecided (?!budget)/u)
		const table = [
			...base, ...pick(), rule('tmp:isIt', { expression: { predicates: { isIt: { predicate: same('name', 'fixed') } } } }),
			rule('tmp:sorted', { decisionTable: { key: 'sorted', inputs: ['isIt'], outputs: [{ key: 'o', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { isIt: true }, then: { o: true } }, { key: 'off', when: { isIt: false }, then: { o: false } }] } }),
		]
		expect((await at(table, { c: { ...back(orOwn(yes({ output: 'sorted.o' }), 'fixed'), waiting), for: ['acc'] } })).ask()).toMatch(/^undecided (?!budget)/u)
	})

	it('沒有地方拿去比的不算：照樣成立，不用放好幾個主體', async () => {
		const waiting = not(yes(n('merged')))
		const spec = [
			noun('acc', TEXT), noun('z', TEXT), flag('merged'), noun('approvals', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('by', TEXT)] }, { ...SYSTEM, initial: [] }), flag('used', false, ACCOUNT),
			...does('approve', { approvals: { edit: { add: [{ record: { id: n('z'), by: n('acc') } }] } }, used: TRUE }, { params: ['acc'], when: all(waiting, not(used)), ...NEW }),
			...does('merge', { merged: TRUE }, { when: cmp('gte', { op: 'count', list: 'approvals' }, int(1)) }),
		]
		const space = await at(spec, { c: back(yes(n('merged')), waiting) })
		expect(space.ask()).toBe('holds')
		expect(space.limits().filter(item => item.startsWith('names_apart'))).toEqual([])
	})
})

describe('文字的編號被和主張無關的操作用掉，看不到時列出來（D585 (6)）', () => {
	const NEW = (key: string) => ({ extra: { choices: [{ noun: key, fresh: true }] } })
	const waiting = cmp('eq', n('last'), lit('text', 'zz'))
	const base = [noun('q', TEXT), noun('z', TEXT), noun('last', TEXT, { ...SYSTEM, initial: 'zz' }), flag('ready'), ...does('pick', { last: n('z'), ready: TRUE }, { when: not(yes(n('ready'))), ...NEW('z') })]
	const claims = { c: { ...back(cmp('eq', n('last'), n('q')), waiting), for: ['q'] }, loose: back(yes(n('ready')), not(yes(n('ready')))), always: always(any(not(yes(n('ready'))), yes(n('ready')))) }
	const list = (initial: readonly Json[]) => noun('notes', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('done', { type: 'boolean' })] }, { ...SYSTEM, initial })
	const lost: Readonly<Record<string, readonly SemanticOperation[]>> = {
		別的名詞用fresh挑: [noun('w', TEXT), noun('other', TEXT, { ...SYSTEM, initial: 'zz' }), ...does('burn', { other: n('w') }, NEW('w'))],
		參數寫進清單的識別欄位: [noun('p', TEXT), list([]), ...does('note', { notes: { edit: { add: [{ record: { id: n('p'), done: TRUE } }] } } }, { params: ['p'] })],
		參數當成建立的主體的名字: [noun('van', TEXT), lamp('truck', VAN), operation('buy', [failure('taken'), outcome('done', { creates: 'tmp:truck', whenExists: 'taken' })], ['van'])],
	}

	it.each(Object.entries(lost))('%s', async (_, extra) => {
		const space = await at([...base, ...extra], claims)
		expect(space.ask('c')).toBe('holds')
		expect(space.limits('c')).toEqual(['names_apart z'])
		// 沒有拿編號去比的，和不是 `recoverability` 的不列。
		for (const key of ['loose', 'always']) {
			expect(space.ask(key)).toBe('holds')
			expect(space.limits(key)).toEqual([])
		}
	})

	it('沒有別的操作用得掉時不列：只移除或改別的欄位的、存進一般名詞的不算', async () => {
		const harmless = [
			list([]), noun('p', TEXT), noun('other', TEXT, { ...SYSTEM, initial: 'zz' }), ...does('keep', { other: n('p') }, { params: ['p'] }),
			...does('drop', { notes: { edit: { remove: { as: 'r', where: yes({ field: 'done', of: 'r' }) } } } }), ...does('finish', { notes: { edit: { change: { set: { done: TRUE } } } } }),
		]
		for (const spec of [base, [...base, ...harmless]]) expect((await at(spec, claims)).limits('c')).toEqual([])
	})

	it('不影響「沒有路」的反例：少看到的只會讓路更少', async () => {
		const once = [...base.slice(0, 4), flag('gone'), ...does('pick', { last: n('z') }, { when: all(waiting, not(yes(n('gone')))), ...NEW('z') }), ...does('leave', { gone: TRUE })]
		expect((await at([...once, ...lost.別的名詞用fresh挑!], { c: claims.c })).ask()).toBe('fails leave:done')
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

	it('可以換的編號和文字一樣互換：狀態不會變多', async () => {
		const states = async (type: Json) => {
			const own = { ...type, optional: true }
			const has = (name: string) => ({ op: 'isPresent', args: [n(name)] })
			const spec = [noun('id', type), noun('last', own, { ...SYSTEM, initial: null }), noun('seen', own, { ...SYSTEM, initial: null }), ...does('issue', { seen: n('last'), last: n('id') }, { extra: { choices: [{ noun: 'id', fresh: true }] } }), ...does('back', { last: n('seen') })]
			const space = await at(spec, { c: always(any(not(has('seen')), has('last'))) })
			expect(space.ask()).toBe('holds')
			return space.answer().states
		}
		expect(await states(NUMBER)).toBe(await states(TEXT))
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
