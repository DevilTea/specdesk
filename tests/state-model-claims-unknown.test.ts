import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { checkClaim } from '../src/platform/semantic/state-model/check-claim'
import { all, any, BOOL, claimSpace, does, FALSE, flag, happens, n, NATURAL, not, NUMBER, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, lamp, noun, operation, outcome, predicated, rule, TEXT, yes } from './support/state-model'

// 不知道的值、不確定的步驟和沒有查完的原因（17 §1.5、§2、§5.3、§5.6〔共識：D555、D563、D570〕）。計畫 §3.3 列的題目裡，只放一個主體做得到的；答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const at = (operations: readonly SemanticOperation[], claims: Json) => claimSpace(cleanup, operations, claims)
const invariant = (assert: Json, extra: Json = {}): Json => ({ kind: 'invariant', assert, ...extra })
const between = (min: number, max: number) => ({ type: 'integer', min: String(min), max: String(max) })
/** 外面決定、什麼時候都不知道的。 */
const EXT = noun('ext', BOOL)
/** 只有文字的條件。 */
const words = (key: string) => rule(`tmp:${key}Words`, { anchors: [{ operationId: key, kind: 'condition', outcome: 'refused' }] })
const maybe = (key: string, set: Json) => [operation(key, [failure('refused'), outcome('done', { changes: Object.keys(set) })]), effect(`tmp:${key}Effect`, key, 'done', set), words(key)]

describe('不知道的值', () => {
	it('可能超出型別：別的名詞的主張也沒有查完；沒有上下限時照樣成立', async () => {
		const spec = (type: Json) => [flag('safe'), noun('total', type, { initial: '0', ...SYSTEM }), number('step', 0), operation('shuffle', [outcome('done', { changes: ['step'] })]), ...does('add', { total: plus('total', 'step'), safe: FALSE })]
		expect((await at(spec(between(0, 3)), { c: invariant(any(cmp('gte', n('total'), int(0)), not(yes(n('safe'))))) })).ask()).toMatch(/^undecided .*value_out_of_type\(add done total\)/u)
		expect((await at(spec(NUMBER), { c: invariant(any(not(yes(n('safe'))), cmp('gte', n('total'), int(0)))) })).ask()).toBe('holds')
	})

	it('沒有寫 effect 的，原因是 effect_missing', async () => {
		const spec = [flag('x'), operation('touch', [outcome('done', { changes: ['x'] })])]
		expect((await at(spec, { c: invariant(not(yes(n('x')))) })).ask()).toBe('undecided effect_missing(touch done x)')
	})

	it('好幾個 effect 改同一個名詞', async () => {
		const spec = (second: Json) => [number('x', 0), operation('go', [outcome('done', { changes: ['x'] })]), effect('tmp:one', 'go', 'done', { x: plus('x', 1) }), effect('tmp:two', 'go', 'done', { x: second })]
		const claim = { c: invariant(cmp('lte', n('x'), int(2))) }
		expect((await at(spec(cmp('add', int(1), n('x'))), claim)).ask()).toBe('fails go:done go:done go:done')
		expect((await at(spec(plus('x', 2)), claim)).ask()).toMatch(/^undecided effect_conflict\(go done x\)/u)
	})

	it('只有文字的條件：可能做得到，不是確定的反例', async () => {
		const space = await at([flag('x'), ...maybe('go', { x: TRUE })], { never: invariant(not(yes(n('x')))), reach: { kind: 'reachability', assert: yes(n('x')) } })
		expect(space.ask('never')).toMatch(/^undecided outcome_undecided\(go\)$/u)
		expect(space.ask('reach')).toMatch(/^undecided outcome_undecided\(go\)$/u)
		expect(space.answer('never')).toMatchObject({ possible: { steps: [{ doubts: [{ code: 'outcome_undecided' }] }] } })
	})
})


describe('recoverability（D570 (4)、D586）', () => {
	it('when 不知道：每一刻都有確定的路是成立，有一刻沒有是沒有查完', async () => {
		const spec = [EXT, flag('ok', true), ...does('break', { ok: FALSE }), ...does('fix', { ok: TRUE })]
		const claim = { c: { kind: 'recoverability', when: yes(n('ext')), assert: yes(n('ok')) } }
		expect((await at(spec, claim)).ask()).toBe('holds (unsure)')
		expect((await at(spec.filter((_, index) => index !== 4 && index !== 5), claim)).ask()).toMatch(/^undecided .*value_unknown\(ext\)/u)
	})

	it('assert 有些時刻不知道，還是有確定的路', async () => {
		const spec = [EXT, flag('ok', true), flag('odd'), ...does('break', { ok: FALSE, odd: TRUE }), ...does('fix', { ok: TRUE, odd: FALSE })]
		expect((await at(spec, { c: { kind: 'recoverability', assert: any(yes(n('ok')), all(yes(n('odd')), yes(n('ext')))) } })).ask()).toBe('holds')
	})

	it('只有可能的路不算；沒有路是不成立', async () => {
		const space = await at([flag('ok', true), ...does('break', { ok: FALSE }), ...maybe('fix', { ok: TRUE })], { c: { kind: 'recoverability', assert: yes(n('ok')) } })
		expect(space.ask()).toBe('undecided outcome_undecided(fix)')
		expect((await at([flag('ok', true), ...does('break', { ok: FALSE })], { c: { kind: 'recoverability', assert: yes(n('ok')) } })).ask()).toBe('fails break:done')
	})

	it('前提只在可能走得到的時刻成立', async () => {
		const spec = [flag('approved'), ...maybe('approve', { approved: TRUE }), ...does('undo', { approved: FALSE })]
		expect((await at(spec, { c: { kind: 'recoverability', when: yes(n('approved')), assert: not(yes(n('approved'))) } })).ask()).toBe('holds (unsure)')
	})

	it('要兩筆才有路：只加擋下來的那一份', async () => {
		const LOG = noun('log', { type: 'list', fields: [field('x', NUMBER)] }, { initial: [], ...SYSTEM })
		const spec = [LOG, flag('done'), ...does('write', { log: { edit: { add: [{ record: { x: int(1) } }] } } }), ...does('finish', { done: TRUE }, { when: cmp('gte', { op: 'count', list: 'log', as: 'r' }, int(4)) })]
		const space = await at(spec, { back: { kind: 'recoverability', assert: yes(n('done')) }, reach: { kind: 'reachability', assert: yes(n('done')) } })
		expect(space.ask('back')).toBe('holds')
		expect(space.limits('back')).toEqual(['log<=4'])
		expect(space.ask('reach')).toBe('holds write:done write:done write:done write:done finish:done')
	})
})

describe('absence（D570 (5)）', () => {
	it('after 不知道', async () => {
		expect((await at([EXT, flag('x')], { c: { kind: 'absence', after: yes(n('ext')), never: yes(n('x')) } })).ask()).toMatch(/^undecided value_unknown\(ext\)$/u)
	})

	it('同一步 until 和 never 都成立不是反例；until 不知道、never 成立是沒有查完', async () => {
		const spec = [EXT, flag('on'), flag('off'), ...does('start', { on: TRUE }, { when: not(yes(n('on'))) }), ...does('end', { off: TRUE }, { when: yes(n('on')) })]
		const space = await at(spec, {
			both: { kind: 'absence', after: happens('start', 'done'), until: happens('end', 'done'), never: yes(n('off')) },
			unsure: { kind: 'absence', after: happens('start', 'done'), until: yes(n('ext')), never: yes(n('off')) },
			none: { kind: 'absence', after: happens('start', 'done'), never: yes(n('off')) },
		})
		expect(space.ask('both')).toBe('holds')
		expect(space.ask('unsure')).toMatch(/^undecided .*value_unknown\(ext\)/u)
		expect(space.ask('none')).toBe('fails start:done end:done')
		expect(space.answer('none')).toMatchObject({ trace: { watchedFrom: 1 } })
	})

	it('after 成立的那一刻，剛做的事當成沒有', async () => {
		const space = await at([flag('x'), ...does('go', { x: TRUE })], { c: { kind: 'absence', after: happens('go'), never: all(happens('go'), yes(n('x'))) }, d: { kind: 'absence', after: happens('go'), never: yes(n('x')) } })
		expect([space.ask('c'), space.ask('d')]).toEqual(['fails go:done go:done', 'fails go:done'])
	})
})

describe('環境事件', () => {
	const GUARDED = (when: Json) => [lamp('job', SYSTEM), noun('a', NUMBER, { outside: 'fixed', ...SYSTEM }), noun('b', NUMBER, { outside: 'fixed', ...SYSTEM }), rule('tmp:both', { expression: { predicates: { both: { predicate: when } } } }), rule('tmp:table', { anchors: [{ lifecycleId: 'tmp:job', kind: 'condition', event: 'turnOn' }], decisionTable: { key: 'gate', inputs: ['both'], hitPolicy: 'unique', outputs: [{ key: 'pass', type: BOOL }], rules: [{ key: 'yes', when: { both: true }, then: { pass: true } }, { key: 'no', when: { both: false }, then: { pass: false } }], guards: [{ event: 'turnOn', output: 'pass', values: [true] }] } })]
	const on = { c: invariant(not({ state: { lifecycleId: 'tmp:job' }, in: ['on'] })) }

	it('條件成立才會發生；試過的值沒有一組成立時，說得出是哪個事件', async () => {
		expect((await at(GUARDED(cmp('gt', n('a'), int(50))), on)).ask()).toBe('fails turnOn')
		expect((await at(GUARDED(all(cmp('gt', n('a'), int(50)), cmp('gt', n('b'), plus('a', 10)))), on)).ask()).toBe('fails turnOn')
		expect((await at(GUARDED(all(cmp('gt', n('a'), int(50)), cmp('gt', n('b'), plus(cmp('mul', n('a'), n('a')), 10)))), on)).ask()).toBe('undecided threshold_not_reached(job turnOn)')
	})
})

describe('不往下查，和其他原因', () => {
	it('沒有寫 per、同一個操作建立又改、沒有對照過的寫法、有錯的規格', async () => {
		const plain = [noun('x', NATURAL, { initial: '0' }), lamp('car'), flag('m', false, { per: { lifecycleId: 'tmp:car' } }), operation('make', [outcome('made', { creates: 'tmp:car', changes: ['x'] })]), effect('tmp:e', 'make', 'made', { x: plus('x', 1) })]
		expect((await at(plain, { c: invariant(cmp('lte', n('x'), int(3))) })).ask()).toBe('undecided owner_missing(x)')
		const both = [lamp('car'), ...does('mark', { m: TRUE }), flag('m', false, { per: { lifecycleId: 'tmp:car' } }), operation('make', [outcome('made', { creates: 'tmp:car' }), failure('relit', { events: [{ lifecycleId: 'tmp:car', event: 'turnOn' }] })]), predicated('condition', 'tmp:odd', 'make', 'relit', yes(TRUE))]
		expect((await at(both, { c: invariant(not(yes(n('m')))) })).ask()).toMatch(/subject_unclear\(make\)/u)
		const space = await at([number('x', 0), number('y', 0), ...does('go', { x: plus('x', 1) }, { when: cmp('lt', n('x'), int(2)) })], { c: invariant(cmp('lte', n('x'), int(2))) })
		expect(space.ask()).toBe('holds')
		expect(space.ask('c', { invalid: new Set([space.id('y')]) })).toBe('holds')
		expect(space.ask('c', { invalid: new Set([space.id('goEffect')]) })).toBe('undecided spec_invalid(goEffect)')
		const closed = checkClaim(space.world, space.claim(), space.id('claims'))
		expect(closed.status === 'undecided' && [...new Set(closed.reasons.map(item => item.code))]).toEqual(['construct_not_compared'])
	})

	it('起點是猜的、assume 沒有一組符合、用完預算', async () => {
		const guessed = [noun('x', NATURAL, SYSTEM), flag('go'), ...does('set', { x: int(1) })]
		const space = await at(guessed, { c: invariant(cmp('gte', n('x'), int(0))), d: invariant(cmp('neq', n('x'), int(2))), r: { kind: 'reachability', assert: cmp('eq', n('x'), int(1000)) } })
		expect([space.ask('c'), space.limits('c')]).toEqual(['holds', ['start x']])
		expect(space.ask('d')).toBe('undecided start_guessed(x)')
		expect(space.ask('r')).toMatch(/^undecided .*start_guessed\(x\)/u)
		const fixed = await at([noun('k', NATURAL, { outside: 'fixed', ...SYSTEM })], { c: invariant(cmp('gte', n('k'), int(0)), { assume: cmp('lt', n('k'), int(0)) }) })
		expect(fixed.ask()).toBe('undecided assume_never_holds')
		const long = await at([number('a', 0), ...does('up', { a: plus('a', 1) }, { when: cmp('lt', n('a'), int(300)) })], { c: invariant(cmp('lte', n('a'), int(300))) })
		expect(long.ask('c', { maxStates: 100 })).toBe('undecided budget(states)')
		expect(long.ask('c', { maxTime: 0 })).toBe('undecided budget(cpu)')
		expect(long.ask()).toBe('holds')
	})

	it('choices 挑不到、用得完的 fresh', async () => {
		const none = [flag('x'), noun('q', between(0, 3)), operation('go', [outcome('done', { changes: ['x'], choices: [{ noun: 'q' }] })]), effect('tmp:e', 'go', 'done', { x: TRUE }), predicated('choice', 'tmp:big', 'go', 'done', cmp('gt', n('q'), int(3)))]
		expect((await at(none, { c: invariant(not(yes(n('x')))) })).ask()).toMatch(/^undecided choice_impossible\(go done q\)$/u)
		const few = [flag('x'), noun('room', between(1, 3)), noun('used', { type: 'list', fields: [field('id', between(1, 3))] }, { initial: [], ...SYSTEM }), operation('book', [outcome('done', { changes: ['used'], choices: [{ noun: 'room', fresh: true }] })]), effect('tmp:e', 'book', 'done', { used: { edit: { add: [{ record: { id: n('room') } }] } } })]
		expect((await at(few, { c: invariant(cmp('lte', { op: 'count', list: 'used', as: 'r' }, int(3))) })).ask()).toBe('undecided choice_impossible(book done room)')
		expect((await at(few, { c: invariant(cmp('eq', { op: 'count', list: 'used', as: 'r' }, int(0))) })).ask()).toMatch(/^fails book\(room=[123]\):done$/u)
	})

	it('用得完的 fresh：走得到挑完的不說成立，只做得到一次的成立', async () => {
		for (const once of [false, true]) {
			const spec = [flag('x'), flag('y'), noun('room', between(1, 3)), noun('used', { type: 'list', fields: [field('id', between(1, 3))] }, { initial: [], ...SYSTEM }), operation('book', [failure('no'), outcome('done', { changes: ['used', 'y'], choices: [{ noun: 'room', fresh: true }] })]), predicated('condition', 'tmp:w', 'book', 'no', once ? not(yes(n('y'))) : any(yes(n('y')), not(yes(n('y'))))), effect('tmp:e', 'book', 'done', { y: TRUE, used: { edit: { add: [{ record: { id: n('room') } }] } } })]
			expect((await at(spec, { c: invariant(not(all(yes(n('x')), yes(n('y'))))) })).ask()).toBe(once ? 'holds' : 'undecided choice_impossible(book done room)')
		}
	})

	it('文字的樣式：每一個值都試（`state-model-claims-text-pattern.test.ts` 有完整的題目）', async () => {
		const spec = [noun('code', { ...TEXT, pattern: '[A-C]' }, { initial: 'A', ...SYSTEM }), noun('next', { ...TEXT, pattern: '[A-C]' }), ...does('set', { code: n('next') }, { params: ['next'] })]
		expect((await at(spec, { c: invariant(cmp('eq', n('code'), { literal: { type: 'text', value: 'A' } })) })).ask()).toBe('fails set(next=B):done')
	})
})

describe('反例的名字', () => {
	it('消失過的名字換成新的；重放對得上', async () => {
		const ROWS = noun('rows', { type: 'list', fields: [field('id', TEXT)], identity: 'id' }, { initial: [], ...SYSTEM })
		const spec = [ROWS, number('gone', 0), noun('id', TEXT), operation('add', [outcome('done', { changes: ['rows'], choices: [{ noun: 'id', fresh: true }] })]), effect('tmp:e', 'add', 'done', { rows: { edit: { add: [{ record: { id: n('id') } }] } } }), ...does('clear', { rows: { edit: { remove: { as: 'r', where: yes(TRUE) } } }, gone: plus('gone', 1) }, { when: cmp('gt', { op: 'count', list: 'rows', as: 'r' }, int(0)) })]
		const space = await at(spec, { c: invariant(cmp('lt', n('gone'), int(3))) })
		const found = space.ask()
		expect(found).toMatch(/^fails add\(id=(\S+)\):done clear:done add\(id=(?!\1)\S+\):done clear:done add\(id=\S+\):done clear:done$/u)
		expect(new Set(found.match(/id=\S+?\)/gu)).size).toBe(3)
	})
})
