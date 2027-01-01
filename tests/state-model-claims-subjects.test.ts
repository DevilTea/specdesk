import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, any, claimSpace, does, FALSE, flag, happens, n, not, NUMBER, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, lamp, noun, operation, outcome, predicated, TEXT, yes } from './support/state-model'

// 主張說的是哪一個主體（17 §1.2、§1.3、§2〔共識：D555、D570 (6)(8)〕）。計畫 §3.3 列的題目裡，只放一個主體做得到的；答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const at = (operations: readonly SemanticOperation[], claims: Json) => claimSpace(cleanup, operations, claims)

const CAR = { per: { lifecycleId: 'tmp:car' } }
const ACCOUNT = { per: { nounId: 'tmp:acc' } }
const make = (key: string, extra: Json = {}, before: readonly unknown[] = [], params: readonly string[] = []) => operation(key, [...before, outcome('done', { creates: 'tmp:car', ...extra })], params)
const never = (assert: Json): Json => ({ kind: 'invariant', assert: not(assert) })
const reach = (assert: Json): Json => ({ kind: 'reachability', assert })

describe('每一個主體各自一份', () => {
	const moving = flag('moving', false, CAR)
	const spec = [lamp('car'), moving, number('trips', 0, CAR), make('buy'), ...does('drive', { moving: TRUE, trips: plus('trips', 1) }, { when: all(not(yes(n('moving'))), cmp('lt', n('trips'), int(2))) }), ...does('stop', { moving: FALSE }, { when: yes(n('moving')) })]

	it('從建立之後開始判斷，別的主體不影響', async () => {
		const space = await at(spec, {
			trips: { kind: 'invariant', assert: cmp('lte', n('trips'), int(2)) },
			move: reach(yes(n('moving'))),
			park: { kind: 'recoverability', assert: not(yes(n('moving'))) },
			tooMany: reach(cmp('gt', n('trips'), int(2))),
			again: { kind: 'absence', after: happens('drive', 'done'), until: happens('stop', 'done'), never: happens('drive', 'done') },
			twice: { kind: 'absence', after: happens('drive', 'done'), never: happens('drive', 'done') },
		})
		expect(space.ask('trips')).toBe('holds')
		expect(space.limits('trips')).toEqual([])
		expect(space.ask('move')).toBe('holds buy:done drive:done')
		expect(space.ask('park')).toBe('holds')
		expect(space.ask('tooMany')).toBe('fails')
		expect(space.ask('again')).toBe('holds')
		expect(space.ask('twice')).toBe('fails buy:done drive:done stop:done drive:done')
	})

	it('讀到狀態', async () => {
		const press = [operation('press', [failure('stuck'), outcome('done', { events: [{ lifecycleId: 'tmp:car', event: 'turnOn', whenUnavailable: 'stuck' }] })])]
		const space = await at([lamp('car'), make('buy'), ...press], { on: reach({ state: { lifecycleId: 'tmp:car' }, in: ['on'] }), back: { kind: 'recoverability', when: { state: { lifecycleId: 'tmp:car' }, in: ['on'] }, assert: { state: { lifecycleId: 'tmp:car' }, in: ['off'] } } })
		expect(space.ask('on')).toBe('holds buy:done press:done')
		// `turnOff` 沒有操作觸發，是環境事件。
		expect(space.ask('back')).toBe('holds')
	})
})

describe('說不出碰到的是哪一個（D570 (6)）', () => {
	const open = flag('open')
	const opening = does('start', { open: TRUE })
	const guarded = (key = 'make', ...more: readonly SemanticOperation[]) => [lamp('car'), make(key, {}, [failure('closed')]), predicated('condition', 'tmp:isOpen', key, 'closed', yes(n('open'))), ...more]

	it('(A) 還沒有車時回 closed', async () => {
		const spec = guarded('make', open, ...opening)
		const space = await at(spec, { reach: reach(happens('make', 'closed')), never: never(happens('make', 'closed')) })
		expect(space.ask('reach')).toBe('undecided subject_unclear(make)')
		expect(space.ask('never')).toBe('undecided subject_unclear(make)')
	})

	it('(F) 永遠沒有車', async () => {
		const space = await at(guarded('make', open), { reach: reach(happens('make', 'closed')), never: never(happens('make', 'closed')) })
		expect(space.ask('reach')).toBe('undecided subject_unclear(make)')
		expect(space.ask('never')).toBe('undecided subject_unclear(make)')
	})

	it('(B) 用名詞指出來的：對還不存在的那一個不知道，(H) for 列的也一樣', async () => {
		const spec = [noun('acc', TEXT), open, ...opening, lamp('account', ACCOUNT), operation('register', [failure('full'), failure('taken'), outcome('done', { creates: 'tmp:account', whenExists: 'taken' })], ['acc']), predicated('condition', 'tmp:room', 'register', 'full', yes(n('open')))]
		const space = await at(spec, {
			reach: reach(happens('register', 'full')),
			never: { kind: 'invariant', for: ['acc'], assert: not(happens('register', 'full', { acc: n('acc') })) },
			taken: { kind: 'absence', after: happens('register', 'taken'), never: happens('register', 'full') },
		})
		expect(space.ask('reach')).toBe('undecided subject_unclear(register)')
		expect(space.ask('never')).toBe('undecided subject_unclear(register)')
		// 對已經有的那一個，不會再回 `full`。
		expect(space.ask('taken')).toBe('holds')
	})

	it('已經有的那一個：taken 算對它做的', async () => {
		const spec = [noun('acc', TEXT), lamp('account', ACCOUNT), operation('register', [failure('taken'), outcome('done', { creates: 'tmp:account', whenExists: 'taken' })], ['acc'])]
		const space = await at(spec, { reach: reach(happens('register', 'taken')), never: never(happens('register', 'taken')) })
		expect(space.ask('reach')).toMatch(/^holds register\(acc=\S+\):done register\(acc=\S+\):taken$/u)
		expect(space.ask('never')).toMatch(/^fails register\(acc=\S+\):done register\(acc=\S+\):taken$/u)
	})

	it('(C) 選填的參數沒有給', async () => {
		const spec = [noun('acc', { ...TEXT, optional: true }), noun('moving', { type: 'boolean' }, { initial: false, ...ACCOUNT }), operation('use', [failure('noAcc'), outcome('done', { changes: ['moving'] })], ['acc']), effect('tmp:useEffect', 'use', 'done', { moving: TRUE }), predicated('condition', 'tmp:given', 'use', 'noAcc', { op: 'isPresent', args: [n('acc')] })]
		const space = await at(spec, { reach: reach(all(happens('use', 'noAcc'), any(yes(n('moving')), not(yes(n('moving')))))), ok: reach(yes(n('moving'))) })
		expect(space.ask('reach')).toMatch(/^undecided .*subject_unclear\(use\)/u)
		expect(space.ask('ok')).toMatch(/^holds use\(acc=\S+\):done$/u)
	})

	it('(D)、(E)、(G)、(I)', async () => {
		const moving = flag('moving', false, CAR)
		const full = [lamp('car'), moving, flag('gone'), number('made', 0), make('make', { changes: ['made'] }, [failure('full', { changes: ['gone'] })]), effect('tmp:madeEffect', 'make', 'done', { made: plus('made', 1) }), effect('tmp:goneEffect', 'make', 'full', { gone: TRUE }), predicated('condition', 'tmp:room', 'make', 'full', cmp('lt', n('made'), int(1))), ...does('close', {}), ...does('move', { moving: TRUE }, { when: yes(n('gone')) })]
		const space = await at(full, {
			d: { kind: 'absence', after: any(happens('make', 'full'), happens('close')), never: yes(n('moving')) },
			e: { kind: 'recoverability', when: all(not(happens('make', 'full')), not(yes(n('moving')))), assert: yes(n('moving')) },
			i: { kind: 'invariant', assert: all(yes(n('gone')), not(happens('make', 'full'))) },
		})
		expect(space.ask('d')).not.toMatch(/^holds/u)
		expect(space.ask('e')).not.toMatch(/^holds|^fails/u)
		const closed = guarded('make', open, moving, ...opening, ...does('park', { moving: FALSE }))
		const parking = await at(closed, {
			g: { kind: 'absence', after: any(happens('make', 'closed'), happens('park')), never: yes(n('moving')) },
			i: { kind: 'invariant', assert: all(yes(n('open')), not(happens('make', 'closed'))) },
			j: reach(any(not(yes(n('open'))), happens('make', 'closed'))),
		})
		expect(parking.ask('g')).toMatch(/^undecided .*subject_unclear\(make\)/u)
		expect(parking.ask('i')).toMatch(/^undecided .*subject_unclear\(make\)/u)
		expect(parking.ask('j')).toMatch(/^undecided .*subject_unclear\(make\)/u)
	})

	it('建立的是另一種主體：滿了回 `full` 算對那個停車場做的，前提碰得到', async () => {
		const LOT = { per: { nounId: 'tmp:lotId' } }
		const spec = [noun('lotId', TEXT), lamp('car'), flag('broken', false, LOT), number('parked', 0, LOT), operation('park', [failure('full'), outcome('done', { creates: 'tmp:car', changes: ['parked'] })], ['lotId']), effect('tmp:parkedEffect', 'park', 'done', { parked: plus('parked', 1) }), predicated('condition', 'tmp:room', 'park', 'full', cmp('lt', n('parked'), int(1))), operation('crash', [failure('no'), outcome('bad', { changes: ['broken'] })], ['lotId']), effect('tmp:badEffect', 'crash', 'bad', { broken: TRUE })]
		const space = await at(spec, {
			lot: { kind: 'absence', after: all(happens('park', 'full'), not(yes(n('broken')))), never: happens('crash', 'bad') },
			// 沒有讀停車場的資料時，照 17 §2 車也要問，而回 `full` 時沒有車。
			both: { kind: 'absence', after: happens('park', 'full'), never: happens('crash', 'bad') },
		})
		expect(space.ask('both')).toBe('undecided subject_unclear(park)')
		expect(space.ask('lot')).toMatch(/^fails park\(lotId=(\S+)\):done park\(lotId=\1\):full crash\(lotId=\1\):bad$/u)
	})

	it('`for` 有一組不知道做不做得到，另一組有確定的反例：不成立', async () => {
		const spec = [noun('p', { type: 'integer', min: '0', max: '1' }), flag('on'), flag('open'), noun('ext', { type: 'boolean' }), ...does('go', { on: TRUE }), ...does('set', { open: TRUE }, { when: yes(n('ext')) })]
		// 不管哪一組先看：有反例的那一組是 0，或是 1。
		for (const sure of [0, 1]) {
			const space = await at(spec, { c: { kind: 'invariant', for: ['p'], assert: any(not(yes(n('on'))), all(cmp('neq', n('p'), int(sure)), not(yes(n('open'))))) } })
			expect(space.ask()).toBe('fails go:done')
		}
		// 只剩不知道的那一組時沒有查完。
		expect((await at(spec, { c: { kind: 'invariant', for: ['p'], assert: any(not(yes(n('on'))), not(yes(n('open')))) } })).ask()).toMatch(/^undecided /u)
	})

	it('不會發生的那個結果，照樣有結論', async () => {
		const space = await at([lamp('car'), flag('moving', false, CAR), number('made', 0), make('make', {}, [failure('full')]), predicated('condition', 'tmp:room', 'make', 'full', cmp('gte', n('made'), int(0)))], { c: { kind: 'absence', after: happens('make', 'full'), never: happens('make', 'done') } })
		expect(space.ask()).toBe('holds (premise)')
	})
})

describe('主體從來沒有建立（D570 (8)）', () => {
	it('做不到：成立，另外標出來；走不到', async () => {
		const spec = [lamp('car'), flag('open'), flag('moving', false, CAR), make('addCar', {}, [failure('closed')]), predicated('condition', 'tmp:isOpen', 'addCar', 'closed', yes(n('open'))), ...does('move', { moving: TRUE })]
		const space = await at(spec, { never: never(yes(n('moving'))), reach: reach(yes(n('moving'))), back: { kind: 'recoverability', assert: yes(n('moving')) } })
		expect([space.ask('never'), space.ask('reach'), space.ask('back')]).toEqual(['holds (subject)', 'fails (subject)', 'holds (subject)'])
	})

	it('不知道做不做得到：被擋下來的，和沒有試到的值', async () => {
		const LOG = noun('log', { type: 'list', fields: [field('x', NUMBER)] }, { initial: [], ...SYSTEM })
		const spec = [lamp('car'), LOG, flag('moving', false, CAR), make('addCar', {}, [failure('few')]), predicated('condition', 'tmp:many', 'addCar', 'few', cmp('gte', { op: 'count', list: 'log', as: 'r' }, int(100))), ...does('write', { log: { edit: { add: [{ record: { x: int(1) } }] } } }), ...does('move', { moving: TRUE })]
		expect((await at(spec, { c: never(yes(n('moving'))) })).ask()).toMatch(/^undecided threshold_not_reached\(write done log\)/u)
		const odd = [lamp('car'), flag('moving', false, CAR), noun('q', NUMBER), noun('p', NUMBER), make('addCar', {}, [failure('no')], ['q', 'p']), predicated('condition', 'tmp:odd', 'addCar', 'no', all(cmp('gt', n('q'), int(50)), cmp('gt', n('p'), plus(cmp('mul', n('q'), n('q')), 10)))), ...does('move', { moving: TRUE })]
		expect((await at(odd, { c: never(yes(n('moving'))) })).ask()).toBe('undecided threshold_not_reached(addCar done)')
	})
})

describe('別的主體有關係：只放一個查不出來，真的放好幾個', () => {
	it('整個系統的計數', async () => {
		const spec = [lamp('car'), flag('moving', false, CAR), number('running', 0), make('buy'), ...does('drive', { moving: TRUE, running: plus('running', 1) }, { when: not(yes(n('moving'))) })]
		const space = await at(spec, { few: { kind: 'invariant', assert: cmp('lte', n('running'), int(1)) }, one: reach(cmp('eq', n('running'), int(1))), both: { kind: 'invariant', assert: any(cmp('lte', n('running'), int(1)), yes(n('moving')), not(yes(n('moving')))) } })
		expect(space.ask('few')).toBe('fails buy:done drive:done buy:done drive:done')
		expect(space.ask('one')).toBe('holds buy:done drive:done')
		expect(space.ask('both')).toBe('holds')
	})

	it('建立主體順便加一：再建立新的', async () => {
		const spec = [lamp('car'), number('made', 0), make('addCar', { changes: ['made'] }), effect('tmp:madeEffect', 'addCar', 'done', { made: plus('made', 1) })]
		expect((await at(spec, { c: { kind: 'invariant', assert: cmp('lte', n('made'), int(1)) } })).ask()).toBe('fails addCar:done addCar:done')
	})

	it('要有兩個才走得到', async () => {
		const spec = [lamp('car'), flag('moving', false, CAR), flag('busy'), make('buy'), ...does('drive', { moving: TRUE, busy: TRUE }, { when: not(yes(n('busy'))) }), ...does('halt', { moving: FALSE, busy: FALSE }, { when: yes(n('moving')) })]
		const space = await at(spec, { stuck: reach(all(yes(n('busy')), not(yes(n('moving'))))) })
		expect(space.ask('stuck')).toBe('holds buy:done buy:done drive:done')
	})
})
