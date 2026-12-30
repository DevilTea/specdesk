import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, any, claimSpace, does, FALSE, flag, happens, n, not, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, lamp, noun, operation, outcome, predicated, rule, TEXT, yes } from './support/state-model'

// 別的主體做的事有關係：先只放主張說的那一個，再真的放 2 個、3 個（17 §5.1「要放幾個主體」〔共識：D555〕）。答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const at = (operations: readonly SemanticOperation[], claims: Json) => claimSpace(cleanup, operations, claims)

const CAR = { per: { lifecycleId: 'tmp:car' } }
const ACCOUNT = { per: { nounId: 'tmp:acc' } }
const TWO = { type: 'enum', values: [{ value: 'A' }, { value: 'B' }] }
const make = (key: string, extra: Json = {}, before: readonly unknown[] = [], params: readonly string[] = []) => operation(key, [...before, outcome('done', { creates: 'tmp:car', ...extra })], params)
const always = (assert: Json): Json => ({ kind: 'invariant', assert })
const reach = (assert: Json): Json => ({ kind: 'reachability', assert })
const back = (assert: Json, when?: Json): Json => ({ kind: 'recoverability', assert, ...(when ? { when } : {}) })
const minus = (left: string): Json => cmp('sub', n(left), int(1))

describe('開著的有幾個', () => {
	/** `create` 開一個，`close` 關掉；`guarded` 是關之前有沒有看它開著。 */
	const counted = (guarded: boolean, extra: Json = {}) => [
		lamp('car'), flag('open', true, CAR), number('count', 0), make('create', { changes: ['count'], ...extra }), effect('tmp:createEffect', 'create', 'done', { count: plus('count', 1) }),
		...does('close', { open: FALSE, count: minus('count') }, guarded ? { when: yes(n('open')) } : {}),
	]

	it('不會小於 0：要知道別的是不是開著，放兩個才查得出來', async () => {
		const claims = { low: always(cmp('gte', n('count'), int(0))), many: always(cmp('lte', n('count'), int(5))) }
		const space = await at(counted(true), claims)
		expect(space.ask('low')).toBe('holds')
		expect(space.limits('low')).toEqual(['car<=2', 'count capped'])
		// 建立時不看別的主體的資料：不用真的放，建立幾次都算。
		expect(space.ask('many')).toBe(`fails ${Array.from({ length: 6 }, () => 'create:done').join(' ')}`)
		expect((await at(counted(false), claims)).ask('low')).toBe('fails create:done close:done close:done')
	})

	it('放得夠多，剛好相等過：成立', async () => {
		const spec = [lamp('car'), number('count', 0), make('create', { changes: ['count'] }, [failure('full')]), effect('tmp:createEffect', 'create', 'done', { count: plus('count', 1) }), predicated('condition', 'tmp:room', 'create', 'full', cmp('lt', n('count'), int(1)))]
		const space = await at(spec, { one: always(cmp('lte', n('count'), int(1))), two: reach(cmp('gt', n('count'), int(1))) })
		// 建立從來沒有因為放滿被擋下來：沒有個數的限定，走不到也是確定的。
		expect(space.ask('one')).toBe('holds')
		expect(space.limits('one')).toEqual([])
		expect(space.ask('two')).toBe('fails')
	})
})

describe('先只放主張說的那一個', () => {
	it('沒有用到別的主體的資料：查得出來就沒有個數的限定', async () => {
		const spec = [lamp('car'), flag('moving', false, CAR), flag('used'), make('buy'), ...does('drive', { moving: TRUE, used: TRUE }), ...does('stop', { moving: FALSE })]
		const space = await at(spec, { used: always(any(not(yes(n('moving'))), yes(n('used')))), rest: back(not(yes(n('moving')))) })
		expect(space.ask('used')).toBe('holds')
		expect(space.limits('used')).toEqual([])
		expect(space.ask('rest')).toBe('holds')
		expect(space.limits('rest')).toEqual([])
	})

	it('一開始就在、只看共用資料的別的主體：做得到是確定的', async () => {
		// 全系統只做得了一次的 `go`：做在別的車上，這一輛就永遠沒有做過。
		const spec = [flag('moving', false, ACCOUNT), noun('acc', TEXT), flag('gone'), ...does('go', { moving: TRUE, gone: TRUE }, { params: ['acc'], when: not(yes(n('gone'))) })]
		const space = await at(spec, { mine: back(yes(n('moving'))), again: { kind: 'absence', after: happens('go', 'done'), never: happens('go', 'done') } })
		expect(space.ask('mine')).toMatch(/^fails go\(acc=\S+\):done$/u)
		expect(space.ask('again')).toBe('holds')
	})
})

describe('鎖：一個主體拿著，別的拿不到', () => {
	const locked = (guarded: boolean) => [
		lamp('car'), flag('mine', false, CAR), flag('busy'), make('buy'),
		...does('take', { mine: TRUE, busy: TRUE }, { when: not(yes(n('busy'))) }),
		...does('give', { mine: FALSE, busy: FALSE }, guarded ? { when: yes(n('mine')) } : {}),
	]
	const claims = { held: always(any(not(yes(n('mine'))), yes(n('busy')))), stuck: reach(all(yes(n('busy')), not(yes(n('mine'))))), free: back(not(yes(n('busy'))), yes(n('mine'))) }

	it('拿著的時候一定鎖著', async () => {
		const space = await at(locked(true), claims)
		expect(space.ask('held')).toBe('holds')
		expect(space.limits('held')).toEqual(['car<=2'])
		expect(space.ask('stuck')).toBe('holds buy:done buy:done take:done')
		expect(space.ask('free')).toBe('holds')
	})

	it('別的主體也放得掉', async () => {
		expect((await at(locked(false), claims)).ask('held')).toMatch(/^fails /u)
	})
})

describe('第三個主體才會錯', () => {
	const voting = (needed: number) => [
		lamp('car'), flag('voted', false, CAR), number('votes', 0), flag('passed'), make('buy'),
		...does('vote', { voted: TRUE, votes: plus('votes', 1) }, { when: not(yes(n('voted'))) }),
		...does('pass', { passed: TRUE }, { when: all(not(yes(n('voted'))), cmp('gte', n('votes'), int(needed))) }),
	]

	it('主張裡沒有數字可以比，也多放一個找一次反例', async () => {
		expect((await at(voting(2), { c: always(not(yes(n('passed')))) })).ask()).toBe('fails buy:done vote:done buy:done vote:done buy:done pass:done')
	})

	it('主張拿個數去比：要在少放一個主體時就剛好相等過', async () => {
		const space = await at(voting(9), { two: always(cmp('lte', n('votes'), int(2))), four: always(cmp('lte', n('votes'), int(4))), odd: always(cmp('neq', n('votes'), int(4))), low: always(cmp('gte', n('votes'), int(0))) })
		expect(space.ask('two')).toBe('fails buy:done vote:done buy:done vote:done buy:done vote:done')
		// 放 3 個最多 3 票：碰不到。
		expect(space.ask('four')).toBe('undecided threshold_not_reached(car assert#0)')
		expect(space.ask('odd')).toBe('undecided threshold_not_reached(car assert#0)')
		expect(space.ask('low')).toBe('holds')
		// 3 個投完剛好 3 票，只放 2 個時碰不到：第四個就會錯。
		expect((await at(voting(9), { three: always(cmp('lte', n('votes'), int(3))) })).ask('three')).toBe('undecided threshold_not_reached(car assert#0)')
	})

	it('`when`、`after` 也看個數（D587 (2)）', async () => {
		const enough = cmp('gte', n('votes'), int(4))
		const space = await at(voting(9), {
			when: { kind: 'recoverability', when: enough, assert: cmp('eq', n('votes'), int(0)) },
			after: { kind: 'absence', after: enough, never: happens('pass', 'done') },
		})
		for (const [key, part] of [['when', 'when'], ['after', 'after']] as const) expect(space.ask(key)).toMatch(new RegExp(`^undecided .*threshold_not_reached\\(car ${part}#0\\)`, 'u'))
	})

	it('要四個才會錯：看不到，說成立，寫出限定（strictness 第 55 列）', async () => {
		const space = await at(voting(3), { c: always(not(yes(n('passed')))) })
		expect(space.ask()).toBe('holds')
		expect(space.limits()).toContain('car<=2')
	})
})

describe('名詞的值全部放進來', () => {
	const both = (guard: number) => [noun('acc', TWO), flag('on', false, ACCOUNT), number('count', 0), ...does('start', { on: TRUE, count: plus('count', 1) }, { params: ['acc'], when: all(not(yes(n('on'))), cmp('lt', n('count'), int(guard))) })]

	it('帳號只有 A、B：沒有個數的限定', async () => {
		const claims = { two: always(cmp('lte', n('count'), int(2))), one: always(cmp('lte', n('count'), int(1))), three: reach(cmp('gte', n('count'), int(3))) }
		const space = await at(both(9), claims)
		expect(space.ask('two')).toBe('holds')
		expect(space.limits('two')).toEqual([])
		expect(space.ask('one')).toMatch(/^fails start\(acc=\S+\):done start\(acc=\S+\):done$/u)
		expect(space.ask('three')).toBe('fails')
	})

	it('只有 A 時沒有別的主體', async () => {
		const spec = [noun('acc', { type: 'enum', values: [{ value: 'A' }] }), flag('on', false, ACCOUNT), flag('done'), ...does('start', { on: TRUE, done: TRUE })]
		const space = await at(spec, { c: always(any(not(yes(n('done'))), yes(n('on')))) })
		expect(space.ask()).toBe('holds')
		expect(space.limits()).toEqual([])
	})

	it('整數的編號只試了幾個，又不比個數多：不說成立', async () => {
		const spec = (max: string) => [noun('acc', { type: 'integer', min: '1', max }), flag('on', false, ACCOUNT), flag('busy'), ...does('start', { on: TRUE, busy: TRUE }, { params: ['acc'], when: not(yes(n('busy'))) }), ...does('stop', { on: FALSE, busy: FALSE }, { params: ['acc'], when: yes(n('on')) })]
		const claims = { c: always(any(not(yes(n('on'))), yes(n('busy')))) }
		expect((await at(spec('2'), claims)).limits()).not.toContain('acc<=2')
		expect((await at(spec('900'), claims)).ask()).toMatch(/^holds|^undecided .*subjects_too_few\(acc\)/u)
	})
})

describe('一個操作碰到兩種主體', () => {
	const VAN = { per: { nounId: 'tmp:van' } }
	const ORDER = { per: { nounId: 'tmp:order' } }
	const spec = (check: Json) => [
		noun('order', TEXT), noun('van', TEXT), flag('sent', false, ORDER), flag('full', false, VAN), number('trips', 0, VAN),
		...does('ship', { sent: TRUE, full: TRUE, trips: plus('trips', 1) }, { params: ['order', 'van'], when: check }),
		...does('empty', { full: FALSE }, { params: ['van'] }),
	]

	it('訂單用別的車送', async () => {
		const space = await at(spec(all(not(yes(n('sent'))), not(yes(n('full'))))), {
			sent: reach(yes(n('sent'))), sure: back(yes(n('sent'))),
			// 送過這一輛車的，可以是好幾張訂單。
			trips: always(cmp('lte', n('trips'), int(1))),
			once: { kind: 'absence', after: all(yes(n('sent')), happens('ship', 'done')), never: happens('ship', 'done') },
		})
		expect(space.ask('sent')).toMatch(/^holds ship\(/u)
		expect(space.ask('sure')).toBe('holds')
		expect(space.ask('trips')).toMatch(/^fails ship\(order=(\S+) van=(\S+)\):done empty\(van=\2\):done ship\(order=(?!\1)\S+ van=\2\):done$/u)
		expect(space.ask('once')).toBe('holds')
	})

	it('主張說兩種：這張訂單和這輛車', async () => {
		const space = await at(spec(not(yes(n('sent')))), { c: always(any(not(yes(n('sent'))), yes(n('full')))) })
		// 用別的車送的。
		expect(space.ask()).toMatch(/^fails ship\(/u)
	})
})

describe('由挑的值指出來的主體', () => {
	it('`fresh` 建立的每一個都是新的', async () => {
		const spec = [noun('acc', TEXT), lamp('account', ACCOUNT), flag('first', false, ACCOUNT), flag('any'), operation('register', [failure('closed'), outcome('done', { creates: 'tmp:account', choices: [{ noun: 'acc', fresh: true }], changes: ['first', 'any'] })]), effect('tmp:registerEffect', 'register', 'done', { first: { op: 'if', condition: yes(n('any')), then: FALSE, else: TRUE }, any: TRUE }), predicated('condition', 'tmp:open', 'register', 'closed', any(yes(n('any')), not(yes(n('any')))))]
		const space = await at(spec, { first: reach(yes(n('first'))), other: reach(not(yes(n('first')))), same: always(yes(n('first'))) })
		expect(space.ask('first')).toMatch(/^holds register\(acc=\S+\):done$/u)
		expect(space.ask('other')).toMatch(/^holds register\(acc=(\S+)\):done register\(acc=(?!\1)\S+\):done$/u)
		expect(space.ask('same')).toMatch(/^fails /u)
	})

	it('挑已經有的那一個，改的就是它', async () => {
		const spec = [noun('acc', TWO), flag('won', false, ACCOUNT), flag('drawn'), operation('draw', [failure('late'), outcome('done', { choices: ['acc'], changes: ['won', 'drawn'] })]), effect('tmp:drawEffect', 'draw', 'done', { won: TRUE, drawn: TRUE }), predicated('condition', 'tmp:first', 'draw', 'late', not(yes(n('drawn'))))]
		const space = await at(spec, { won: reach(yes(n('won'))), lost: reach(all(yes(n('drawn')), not(yes(n('won'))))), sure: back(yes(n('won'))) })
		expect(space.ask('won')).toMatch(/^holds draw\(acc=\S+\):done$/u)
		expect(space.ask('lost')).toMatch(/^holds draw\(acc=\S+\):done$/u)
		expect(space.ask('sure')).toMatch(/^fails draw\(acc=\S+\):done$/u)
		// 限制只留下 A：碰到 B 的那一次挑不到，不算「可能挑不到」。主張說的是每一個，B 確定做不到。
		const only = await at([...spec, predicated('choice', 'tmp:only', 'draw', 'done', cmp('eq', n('acc'), { literal: { type: 'enum', value: 'A' } }))], { won: reach(yes(n('won'))), other: always(any(not(yes(n('drawn'))), yes(n('won')), not(yes(n('won'))))) })
		expect(only.ask('won')).toBe('fails')
		expect(only.ask('other')).toBe('holds')
	})
})

describe('一開始就在的，和要先建立的', () => {
	it('沒有操作建立的：從來沒有被擋，也列出最多放幾個', async () => {
		const spec = [noun('acc', TEXT), flag('on', false, ACCOUNT), flag('busy'), ...does('start', { on: TRUE, busy: TRUE }, { params: ['acc'], when: not(yes(n('busy'))) }), ...does('stop', { on: FALSE, busy: FALSE }, { params: ['acc'], when: yes(n('on')) })]
		const space = await at(spec, { c: always(any(not(yes(n('on'))), yes(n('busy')))) })
		expect(space.ask()).toBe('holds')
		expect(space.limits()).toEqual(['acc<=2'])
	})

	const register = [failure('taken'), outcome('done', { creates: 'tmp:account', whenExists: 'taken', changes: ['made'] })]
	const account = [noun('acc', TWO), lamp('account', ACCOUNT), number('made', 0), effect('tmp:madeEffect', 'register', 'done', { made: plus('made', 1) })]

	it('同一個只建立一次', async () => {
		const space = await at([...account, operation('register', register, ['acc'])], { two: always(cmp('lte', n('made'), int(2))), three: reach(cmp('gte', n('made'), int(3))) })
		expect(space.ask('two')).toBe('holds')
		expect(space.limits('two')).toEqual([])
		expect(space.ask('three')).toBe('fails')
	})

	it('還沒建立的，不能對它做事', async () => {
		const space = await at([...account, flag('used'), flag('mark', false, ACCOUNT), operation('register', register, ['acc']), ...does('use', { used: TRUE, mark: TRUE }, { params: ['acc'] })], { c: always(any(not(yes(n('used'))), cmp('gte', n('made'), int(1)))), two: reach(all(yes(n('used')), cmp('lte', n('made'), int(0)))) })
		expect(space.ask('c')).toBe('holds')
		expect(space.ask('two')).toBe('fails')
	})

	it('挑到已經有的：`happens` 看換掉前挑到的是誰', async () => {
		const spec = [...account, flag('mark', false, ACCOUNT), operation('register', [register[0]!, { ...register[1]!, choices: ['acc'] }]), ...does('use', { mark: TRUE }, { params: ['acc'] })]
		const space = await at(spec, { mine: reach(all(happens('register', 'taken'), yes(n('mark')))) })
		expect(space.ask('mine')).toMatch(/^holds .*register:taken$/u)
	})
})

describe('剛做的事是對誰做的（D570 (6)）', () => {
	it('對別的主體做的不算', async () => {
		const spec = [noun('acc', TWO), flag('on', false, ACCOUNT), number('count', 0), ...does('start', { on: TRUE, count: plus('count', 1) }, { params: ['acc'], when: all(not(yes(n('on'))), cmp('lt', n('count'), int(9))) })]
		const space = await at(spec, { once: { kind: 'absence', after: happens('start', 'done'), never: happens('start', 'done') }, mine: always(any(not(happens('start', 'done')), yes(n('on')))) })
		expect(space.ask('once')).toBe('holds')
		expect(space.ask('mine')).toBe('holds')
		// 沒有用參數指出是哪一個的也一樣。
		const cars = await at([lamp('car'), flag('on', false, CAR), flag('busy'), make('buy'), ...does('take', { on: TRUE, busy: TRUE }, { when: not(yes(n('busy'))) })], { mine: always(any(not(happens('take', 'done')), yes(n('on')))) })
		expect(cars.ask('mine')).toBe('holds')
	})
})

describe('環境事件和外面改的', () => {
	it('別的主體自己走，也看得到它改的共用資料', async () => {
		const spec = [lamp('car'), flag('late'), make('buy'), operation('report', [failure('fine'), outcome('done', { changes: ['late'] })]), effect('tmp:reportEffect', 'report', 'done', { late: TRUE }), predicated('condition', 'tmp:isOn', 'report', 'fine', { state: { lifecycleId: 'tmp:car' }, in: ['on'] })]
		const space = await at(spec, { c: always(any(not(yes(n('late'))), { state: { lifecycleId: 'tmp:car' }, in: ['on'] })) })
		expect(space.ask()).toMatch(/^fails /u)
	})

	it('每一個各自一份外面決定的值', async () => {
		const spec = [noun('acc', TWO), noun('paid', { type: 'boolean' }, { outside: 'fixed', ...ACCOUNT }), flag('open'), ...does('enter', { open: TRUE }, { params: ['acc'], when: yes(n('paid')) })]
		const space = await at(spec, { mine: always(any(not(yes(n('open'))), yes(n('paid')))), any: reach(all(yes(n('open')), not(yes(n('paid'))))), both: back(yes(n('open')), yes(n('paid'))) })
		expect(space.ask('mine')).toMatch(/^fails enter\(acc=\S+\):done$/u)
		expect(space.ask('any')).toMatch(/^holds enter\(acc=\S+\):done$/u)
		expect(space.ask('both')).toBe('holds')
	})
})

describe('別的主體存的 `ref`（D573 (2)）', () => {
	const ROWS = noun('rows', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { initial: [{ id: 'r1' }], ...SYSTEM })
	const slots: Json = { op: 'count', list: 'slots', as: 's' }
	const spec = (guarded: boolean) => [
		noun('acc', TWO), ROWS, flag('gone'), noun('slots', { type: 'list', fields: [field('of', { type: 'ref', list: 'rows' })] }, { initial: [], ...ACCOUNT }), number('used', 0),
		...does('park', { slots: { edit: { add: [{ record: { of: { literal: { type: 'text', value: 'r1' } } } }] } }, used: plus('used', 1) }, { params: ['acc'], when: all(cmp('eq', slots, int(0)), not(yes(n('gone')))) }),
		...does('clear', { rows: { edit: { remove: { as: 'r', where: cmp('eq', { field: 'id', of: 'r' }, { literal: { type: 'text', value: 'r1' } }) } } }, gone: TRUE }, guarded ? { when: cmp('eq', n('used'), int(0)) } : {}),
	]

	it('沒有人指到才刪：確定做得到；有人指到就刪：不知道會變成什麼', async () => {
		const claims = { slot: always(any(not(yes(n('gone'))), cmp('eq', slots, int(0)))) }
		expect((await at(spec(true), claims)).ask('slot')).toBe('holds')
		expect((await at(spec(false), claims)).ask('slot')).toMatch(/^undecided /u)
		// 只有別的那一個指到它：照樣不知道。
		expect((await at(spec(false), { c: reach(all(yes(n('gone')), cmp('gte', n('used'), int(1)), cmp('eq', slots, int(0)))) })).ask()).toMatch(/^undecided /u)
	})
})

describe('同一題換一種寫法，答案一樣', () => {
	it('公式、Predicate、`definedBy`、決策表，和拆成兩個操作', async () => {
		const held = all(yes(n('mine')), yes(n('busy')))
		const base = [lamp('car'), flag('mine', false, CAR), flag('busy'), make('buy'), ...does('take', { mine: TRUE, busy: TRUE }, { when: not(yes(n('busy'))) })]
		const claims = { c: always(any(not(yes(n('mine'))), yes(n('busy')))) }
		const ways: readonly (readonly SemanticOperation[])[] = [
			does('give', { mine: FALSE, busy: FALSE }, { when: held }),
			[rule('tmp:isHeld', { expression: { predicates: { isHeld: { predicate: held } } } }), ...does('give', { mine: FALSE, busy: FALSE }, { when: { predicate: 'isHeld' } })],
			[rule('tmp:isHeld', { expression: { predicates: { isHeld: { predicate: yes(n('busy')) } } } }), noun('isBusy', { type: 'boolean' }, { definedBy: { predicate: 'isHeld' } }), ...does('give', { mine: FALSE, busy: FALSE }, { when: all(yes(n('mine')), yes(n('isBusy'))) })],
			[rule('tmp:isHeld', { expression: { predicates: { isHeld: { predicate: held } } } }), rule('tmp:heldTable', { decisionTable: { key: 'heldTable', inputs: ['isHeld'], outputs: [{ key: 'o', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { isHeld: true }, then: { o: true } }, { key: 'off', when: { isHeld: false }, then: { o: false } }] } }), ...does('give', { mine: FALSE, busy: FALSE }, { when: yes({ output: 'heldTable.o' }) })],
			[...does('give', { mine: FALSE, busy: FALSE }, { when: held }), ...does('drop', { mine: FALSE, busy: FALSE }, { when: yes(n('mine')) })],
		]
		for (const way of ways) {
			const space = await at([...base, ...way], claims)
			expect(space.ask()).toBe('holds')
			expect(space.limits()).toEqual(['car<=2'])
		}
	})
})

describe('放不下的主體', () => {
	it('被擋下來的那一步做完主張就不成立，不說成立（D584 (1)）', async () => {
		// 第四輛才會錯，而主張裡沒有數字。
		const spec = [lamp('car'), number('count', 0), flag('many'), make('buy', { changes: ['count', 'many'] }), effect('tmp:buyEffect', 'buy', 'done', { count: plus('count', 1), many: { op: 'if', condition: cmp('gte', n('count'), int(3)), then: TRUE, else: n('many') } })]
		expect((await at(spec, { c: always(not(yes(n('many')))) })).ask()).toBe('fails buy:done buy:done buy:done buy:done')
	})

	it('說兩種主體時，各自的個數分開列', async () => {
		const spec = [noun('acc', TEXT), lamp('car'), flag('mine', false, CAR), number('trips', 0, ACCOUNT), flag('busy'), make('buy'), ...does('take', { mine: TRUE, busy: TRUE }, { when: not(yes(n('busy'))) }), ...does('give', { mine: FALSE, busy: FALSE }, { when: yes(n('mine')) }), ...does('log', { trips: int(1) }, { params: ['acc'], when: yes(n('busy')) })]
		const space = await at(spec, { c: always(any(not(yes(n('mine'))), yes(n('busy')))), log: always(cmp('lte', n('trips'), int(1))) })
		expect(space.ask()).toBe('holds')
		expect(space.limits()).toEqual(['car<=2'])
		expect(space.ask('log')).toBe('holds')
	})
})
