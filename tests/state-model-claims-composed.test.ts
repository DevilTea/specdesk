import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, any, claimSpace, happens, not, SYSTEM } from './support/state-claim'
import { claimsWorkspace, failure, FEATURE, findings, type Json, lifecycle, listed, operation, outcome, predicated } from './support/state-model'

// 合成的 Lifecycle（17 §8.1〔共識：D564 (3)〕；計畫 §3.3、§3.4）：每一種合成的寫法，四種主張各有會成立和不成立的。答案照 17 章和 `bedrock/lifecycle` 的說明手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

/** 可以來回的開關。 */
const TOGGLE = { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } }
/** 打開就關不掉。 */
const LATCH = { kind: 'fsm', id: 'latch', initial: 'off', states: { off: { on: { flip: 'on' } }, on: {} } }
/** 做完是 final，做完那一次發出 `completed`。 */
const TASK = { kind: 'fsm', id: 'task', initial: 'idle', states: { idle: { on: { run: 'busy' } }, busy: { on: { finish: 'done' } }, done: { type: 'final' } }, emits: { completed: { target: 'done' } } }
/** 數收到幾次。 */
const COUNTER = { kind: 'fsm', id: 'counter', initial: 'none', states: { none: { on: { hit: 'once' } }, once: { on: { hit: 'twice' } }, twice: {} } }

const to = (member: string, event: string) => ({ member, event })
const composed = (model: Json): SemanticOperation => lifecycle('job', { kind: 'composition', id: 'job', ...model }, SYSTEM)
const at = (member: string, ...states: readonly string[]): Json => ({ state: { lifecycleId: 'tmp:job', member: member.split('.') }, in: states })

type Answer = 'holds' | 'fails'
type Row = readonly [claim: Json, answer: Answer]
const always = (assert: Json): Json => ({ kind: 'invariant', assert })
const reach = (assert: Json): Json => ({ kind: 'reachability', assert })
const back = (assert: Json, when?: Json): Json => ({ kind: 'recoverability', assert, ...(when ? { when } : {}) })
const absent = (after: Json, never: Json, until?: Json): Json => ({ kind: 'absence', after, never, ...(until ? { until } : {}) })

/** 每一題都要有四種主張，各有成立和不成立的。 */
async function check(operations: readonly SemanticOperation[], rows: Readonly<Record<string, Row>>, whole = true): Promise<void> {
	if (whole) expect(new Set(Object.values(rows).map(([claim, answer]) => `${String(claim.kind)} ${answer}`)).size).toBe(8)
	const space = await claimSpace(cleanup, operations, Object.fromEntries(Object.keys(rows).map((name, index) => [`c${index}`, rows[name]![0]])))
	expect(Object.fromEntries(Object.keys(rows).map((name, index) => [name, space.ask(`c${index}`).split(' ')[0]]))).toEqual(Object.fromEntries(Object.entries(rows).map(([name, [, answer]]) => [name, answer])))
}

describe('一個公開事件送到好幾個 member', () => {
	const both = all(at('left', 'on'), at('right', 'on'))
	const apart = all(at('left', 'on'), at('right', 'off'))
	it('兩個一起動：中間的樣子看不到', () => check([composed({ defs: { toggle: TOGGLE }, members: { left: 'toggle', right: 'toggle' }, events: { flip: [to('left', 'flip'), to('right', 'flip')] } })], {
		永遠一樣: [always(any(both, all(at('left', 'off'), at('right', 'off')))), 'holds'],
		不會都打開: [always(not(both)), 'fails'],
		走得到都打開: [reach(both), 'holds'],
		走得到只開一個: [reach(apart), 'fails'],
		回得去都關著: [back(at('left', 'off'), both), 'holds'],
		回得去只開一個: [back(apart), 'fails'],
		左邊打開之後到關掉為止右邊沒有關過: [absent(at('left', 'on'), at('right', 'off'), at('left', 'off')), 'holds'],
		左邊打開之後右邊不會關: [absent(at('left', 'on'), at('right', 'off')), 'fails'],
	}))

	it('有一個 member 收不下時，整個事件都不能發生', () => check([composed({ defs: { toggle: TOGGLE, latch: LATCH }, members: { left: 'toggle', right: 'latch' }, events: { flip: [to('left', 'flip'), to('right', 'flip')] } })], {
		打開之後左邊關不掉: [absent(at('right', 'on'), at('left', 'off')), 'holds'],
		打開之後左邊不會開: [absent(at('left', 'off'), at('left', 'on')), 'fails'],
		左邊回得去: [back(at('left', 'off')), 'fails'],
		打開了就到得了都打開: [back(both), 'holds'],
		走得到右開左關: [reach(all(at('right', 'on'), at('left', 'off'))), 'fails'],
		走得到右邊打開: [reach(at('right', 'on')), 'holds'],
		永遠一樣: [always(any(both, all(at('left', 'off'), at('right', 'off')))), 'holds'],
		右邊不會打開: [always(at('right', 'off')), 'fails'],
	}))
})

describe('`routes`', () => {
	const pipeline = (optional: boolean, more: Json = {}) => composed({
		defs: { task: TASK }, members: { first: 'task', second: 'task' },
		events: { start: [to('first', 'run')], end: [to('first', 'finish')], close: [to('second', 'finish')], ...more },
		routes: [{ from: { member: 'first', signal: 'completed' }, to: [{ ...to('second', 'run'), ...(optional ? { optional: true } : {}) }] }],
	})
	it('必要：第一段做完，第二段同一步就開始', () => check([pipeline(false)], {
		第一段做完時第二段開始了: [always(any(not(at('first', 'done')), at('second', 'busy', 'done'))), 'holds'],
		第二段不會開始: [always(at('second', 'idle')), 'fails'],
		走得到第二段開始: [reach(all(at('first', 'done'), at('second', 'busy'))), 'holds'],
		走得到做完但沒有開始: [reach(all(at('first', 'done'), at('second', 'idle'))), 'fails'],
		都做得完: [back(at('second', 'done')), 'holds'],
		回得去還沒開始: [back(at('first', 'idle')), 'fails'],
		第一段做完之後第二段不會沒有開始: [absent(at('first', 'done'), at('second', 'idle')), 'holds'],
		第一段做完之後第二段不會做完: [absent(at('first', 'done'), at('second', 'done')), 'fails'],
	}))

	it('選填：第二段已經自己開始時略過，第一段照樣做完', () => check([pipeline(true, { early: [to('second', 'run')] })], {
		第一段做完時第二段開始了: [always(any(not(at('first', 'done')), at('second', 'busy', 'done'))), 'holds'],
		第一段還沒做完第二段不會開始: [always(any(at('first', 'done'), at('second', 'idle'))), 'fails'],
		走得到第二段先做完再做完第一段: [reach(all(at('first', 'busy'), at('second', 'done'))), 'holds'],
		走得到做完但沒有開始: [reach(all(at('first', 'done'), at('second', 'idle'))), 'fails'],
		都做得完: [back(all(at('first', 'done'), at('second', 'done'))), 'holds'],
		回得去第二段還沒開始: [back(at('second', 'idle')), 'fails'],
		第二段做完之後不會再開始: [absent(at('second', 'done'), at('second', 'busy')), 'holds'],
		第二段做完之後第一段不會做完: [absent(at('second', 'done'), at('first', 'done')), 'fails'],
	}))
})

describe('`final` 閘門', () => {
	const gated = (finalMembers: Json) => composed({ defs: { task: TASK, toggle: TOGGLE }, members: { a: 'task', b: 'task', light: 'toggle' }, events: { runA: [to('a', 'run')], endA: [to('a', 'finish')], runB: [to('b', 'run')], endB: [to('b', 'finish')], flip: [to('light', 'flip')] }, ...finalMembers })
	const over = all(at('a', 'done'), at('b', 'done'))
	const rows = (gate: boolean): Readonly<Record<string, Row>> => ({
		結束之後燈不會再打開: [absent(all(over, at('light', 'off')), at('light', 'on')), gate ? 'holds' : 'fails'],
		只做完一個時燈不會再打開: [absent(all(at('a', 'done'), not(at('b', 'done')), at('light', 'off')), at('light', 'on')), 'fails'],
		燈關得掉: [back(at('light', 'off')), gate ? 'fails' : 'holds'],
		都做得完: [back(over), 'holds'],
		走得到亮著結束: [reach(all(over, at('light', 'on'))), 'holds'],
		走得到結束又沒有結束: [reach(all(over, at('a', 'busy'))), 'fails'],
		剛結束燈不會亮著: [always(not(all(over, at('light', 'on')))), 'fails'],
		做完的不會同時在做: [always(not(all(at('a', 'done'), at('a', 'busy')))), 'holds'],
	})
	it('列的都結束之後，沒有列進去的也不能動', () => check([gated({ finalMembers: ['a', 'b'] })], rows(true)))
	it('沒有寫 `finalMembers` 時不會結束', () => check([gated({})], rows(false), false))
})

describe('完成的 signal', () => {
	const inner = { kind: 'composition', id: 'inner', members: { a: 'task', b: 'task', light: 'toggle' }, events: { runA: [to('a', 'run')], endA: [to('a', 'finish')], runB: [to('b', 'run')], endB: [to('b', 'finish')], flip: [to('light', 'flip')] }, finalMembers: ['a', 'b'], emits: { over: { final: true } } }
	const events = Object.fromEntries(Object.keys(inner.events).map(event => [event, [to('work', event)]]))
	const nested = composed({ defs: { task: TASK, toggle: TOGGLE, counter: COUNTER, inner }, members: { work: 'inner', counter: 'counter' }, events, routes: [{ from: { member: 'work', signal: 'over' }, to: [to('counter', 'hit')] }] })
	const over = all(at('work.a', 'done'), at('work.b', 'done'))
	it('全部結束的那一步送一次，之後不會再送', () => check([nested], {
		不會送兩次: [always(at('counter', 'none', 'once')), 'holds'],
		結束和送出是同一步: [always(any(all(over, at('counter', 'once')), all(not(over), at('counter', 'none')))), 'holds'],
		不會送: [always(at('counter', 'none')), 'fails'],
		走得到送過: [reach(at('counter', 'once')), 'holds'],
		走得到送兩次: [reach(at('counter', 'twice')), 'fails'],
		送得到: [back(at('counter', 'once')), 'holds'],
		送得到兩次: [back(at('counter', 'twice')), 'fails'],
		送過之後不會再送: [absent(at('counter', 'once'), at('counter', 'twice')), 'holds'],
		做完一個之後不會送: [absent(at('work.a', 'done'), at('counter', 'once')), 'fails'],
	}))

	// 對照：每一個做完都各送一次的，就會有兩次。
	it('不是完成的 signal，每一次都送', () => check([composed({ defs: { task: TASK, counter: COUNTER }, members: { a: 'task', b: 'task', counter: 'counter' }, events: { runA: [to('a', 'run')], endA: [to('a', 'finish')], runB: [to('b', 'run')], endB: [to('b', 'finish')] }, routes: ['a', 'b'].map(member => ({ from: { member, signal: 'completed' }, to: [to('counter', 'hit')] })) })], {
		走得到送兩次: [reach(at('counter', 'twice')), 'holds'],
		送過之後不會再送: [absent(at('counter', 'once'), at('counter', 'twice')), 'fails'],
	}, false))
})

describe('操作的條件讀不會被它改到的 member', () => {
	const door = composed({ defs: { toggle: TOGGLE, latch: LATCH }, members: { left: 'toggle', right: 'latch' }, events: { flipLeft: [to('left', 'flip')], flipRight: [to('right', 'flip')] } })
	const go = [operation('go', [failure('refused'), outcome('done', { events: [{ lifecycleId: 'tmp:job', event: 'flipLeft' }] })]), predicated('condition', 'tmp:goCheck', 'go', 'refused', at('right', 'on'))]
	it('右邊打開才動得了左邊', () => check([door, ...go], {
		動過時右邊是開的: [always(any(not(happens('go', 'done')), at('right', 'on'))), 'holds'],
		左邊不會打開: [always(at('left', 'off')), 'fails'],
		走得到左邊打開: [reach(at('left', 'on')), 'holds'],
		走得到右邊沒開就打開左邊: [reach(all(at('left', 'on'), at('right', 'off'))), 'fails'],
		左邊關得掉: [back(at('left', 'off')), 'holds'],
		右邊關得掉: [back(at('right', 'off')), 'fails'],
		動過之後右邊不會關: [absent(happens('go', 'done'), at('right', 'off')), 'holds'],
		右邊打開之後左邊不會打開: [absent(at('right', 'on'), at('left', 'on')), 'fails'],
		右邊打開之後不會被擋: [absent(at('right', 'on'), happens('go', 'refused')), 'holds'],
	}))

	// 沿 `routes` 送得到的都算會改到，標了 `optional` 的也算（17 §8.1）。
	it.each([['選填', true], ['必要', false]] as const)('讀沿 `routes` 送得到的 member：規格有錯（%s）', async (_, optional) => {
		const chained = composed({ defs: { task: TASK, toggle: TOGGLE }, members: { first: 'task', second: 'task', light: 'toggle' }, events: { start: [to('first', 'run')], end: [to('first', 'finish')], flip: [to('light', 'flip')] }, routes: [{ from: { member: 'first', signal: 'completed' }, to: [{ ...to('second', 'run'), ...(optional ? { optional: true } : {}) }] }] })
		const reads = async (member: string, ...states: readonly string[]) => listed(await findings(await claimsWorkspace(cleanup, [
			FEATURE, chained, operation('go', [failure('refused'), outcome('done', { events: [{ lifecycleId: 'tmp:job', event: 'end', whenUnavailable: 'refused' }] })]), predicated('condition', 'tmp:goCheck', 'go', 'refused', at(member, ...states)),
		])), 'anchor.operation_reads_').map(([level]) => level)
		expect(await reads('second', 'idle')).toEqual(['error'])
		expect(await reads('light', 'on')).toEqual([])
	})
})

describe('`until` 讀 member', () => {
	const events = { flipLeft: [to('left', 'flip')], flipRight: [to('right', 'flip')] }
	const spec = (more: Json) => [composed({ defs: { toggle: TOGGLE }, members: { left: 'toggle', right: 'toggle' }, events: more })]
	it('各自動：右邊打開之前，左邊可以先關', () => check(spec(events), {
		右邊打開之前左邊不會關: [absent(at('left', 'on'), at('left', 'off'), at('right', 'on')), 'fails'],
		左邊關掉之前左邊不會關: [absent(at('left', 'on'), at('left', 'off'), at('left', 'off')), 'holds'],
	}, false))
	it('一起動：同一步 `until` 和 `never` 都成立，不算違反', () => check(spec({ flip: [to('left', 'flip'), to('right', 'flip')] }), {
		右邊關掉之前左邊不會關: [absent(at('left', 'on'), at('left', 'off'), at('right', 'off')), 'holds'],
		沒有停的時候: [absent(at('left', 'on'), at('left', 'off')), 'fails'],
	}, false))
})
