import type { CompositionConfig, LifecycleConfig } from './config'
import type { ValidLifecycleDefinition } from './model-definition'
import { describe, expect, it } from 'vitest'
import { defineLifecycle, getInitialState, replayLifecycleEvents } from './index'

function valid(config: LifecycleConfig): ValidLifecycleDefinition {
	const definition = defineLifecycle(config)
	if (!definition.valid)
		throw new Error(`invalid test model: ${JSON.stringify(definition.diagnostics)}`)
	return definition
}

const door = valid({
	kind: 'fsm',
	id: 'door',
	initial: 'shut',
	states: {
		shut: { on: { open: 'ajar', lock: 'locked' } },
		ajar: { on: { close: 'shut' } },
		locked: { on: { unlock: 'shut' } },
	},
})

/** 很多 member 都收同一個公開事件：一步的 macrostep 工作量和 member 數成正比。 */
function wide(count: number): CompositionConfig {
	const members = Array.from({ length: count }, (_, index) => `m${index}`)
	return {
		kind: 'composition',
		id: 'wide',
		defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } },
		members: Object.fromEntries(members.map(member => [member, 'toggle'])),
		events: { flip: members.map(member => ({ member, event: 'flip' })) },
	}
}

/** 讓 `done(maxWork)` 成立的最小工作量（成立與否對工作量單調）：先倍增，再二分。 */
function minimalWork(done: (maxWork: number) => boolean): number {
	let high = 1
	while (!done(high))
		high *= 2
	let low = 0
	while (low < high) {
		const middle = Math.floor((low + high) / 2)
		if (done(middle))
			high = middle
		else low = middle + 1
	}
	return low
}

describe('replayLifecycleEvents', () => {
	it('walks every event and returns the reached snapshot', () => {
		expect(replayLifecycleEvents(door, ['open', 'close', 'lock', 'unlock', 'open']))
			.toEqual({ status: 'walked', snapshot: { door: 'ajar' } })
		const empty = replayLifecycleEvents(door, [])
		expect(empty)
			.toEqual({ status: 'walked', snapshot: { door: 'shut' } })
		expect(empty.status === 'walked' && empty.snapshot)
			.toBe(getInitialState(door))
		expect(Object.isFrozen(empty))
			.toBe(true)
	})

	it('stops at the first event that cannot happen, with the snapshot and the events that can', () => {
		const blocked = replayLifecycleEvents(door, ['open', 'lock', 'close'])
		expect(blocked)
			.toEqual({ status: 'blocked', step: 1, event: 'lock', snapshot: { door: 'ajar' }, enabled: ['close'] })
		expect(Object.isFrozen(blocked))
			.toBe(true)
		expect(replayLifecycleEvents(door, ['close']))
			.toEqual({ status: 'blocked', step: 0, event: 'close', snapshot: { door: 'shut' }, enabled: ['lock', 'open'] })
		// 不是根事件的名稱也是走不通，和 transition() 一樣。
		expect(replayLifecycleEvents(door, ['open', 'kick']))
			.toEqual({ status: 'blocked', step: 1, event: 'kick', snapshot: { door: 'ajar' }, enabled: ['close'] })
		expect(replayLifecycleEvents(door, ['toString']))
			.toMatchObject({ status: 'blocked', step: 0, event: 'toString' })
	})

	it('replays composition events and reports the composition snapshot', () => {
		expect(replayLifecycleEvents(valid(wide(3)), ['flip', 'flip', 'flip']))
			.toEqual({ status: 'walked', snapshot: { m0: 'on', m1: 'on', m2: 'on' } })
	})

	it('allows exactly maxTransitions steps; an event that cannot happen is reported before the step limit', () => {
		expect(replayLifecycleEvents(door, ['open', 'close'], { analysis: { maxTransitions: 2 } }))
			.toEqual({ status: 'walked', snapshot: { door: 'shut' } })
		expect(replayLifecycleEvents(door, ['open', 'close', 'open'], { analysis: { maxTransitions: 2 } }))
			.toEqual({ status: 'incomplete', reason: 'transitions', step: 2 })
		expect(replayLifecycleEvents(door, ['close'], { analysis: { maxTransitions: 0 } }))
			.toMatchObject({ status: 'blocked', step: 0 })
		// maxSnapshots 不限制重放。
		expect(replayLifecycleEvents(door, ['open'], { analysis: { maxSnapshots: 0 } }).status)
			.toBe('walked')
	})

	it('charges the shared work budget for every step and reports the step where it ran out', () => {
		const definition = valid(wide(50))
		const events = Array.from<string>({ length: 10 })
			.fill('flip')
		const enough = minimalWork(maxWork => replayLifecycleEvents(definition, events, { analysis: { maxWork } }).status === 'walked')
		// 每一步都要付 50 個 member 的 macrostep，十步遠超過一步的量。
		expect(enough)
			.toBeGreaterThan(10 * 50)
		const short = replayLifecycleEvents(definition, events, { analysis: { maxWork: enough - 1 } })
		expect(short)
			.toEqual({ status: 'incomplete', reason: 'work', step: 9 })
		expect(Object.isFrozen(short))
			.toBe(true)
		expect(replayLifecycleEvents(definition, events, { analysis: { maxWork: 0 } }))
			.toEqual({ status: 'incomplete', reason: 'work', step: 0 })
		// 一半的預算停在中間。
		const half = replayLifecycleEvents(definition, events, { analysis: { maxWork: Math.floor(enough / 2) } })
		expect(half.status === 'incomplete' && half.step > 0 && half.step < 9)
			.toBe(true)
	})

	it('charges one unit per step on top of finding the snapshot', () => {
		// 第一步：扣 1，加上在索引裡找初始快照（key 的兩個節點）；close 在那裡不能發生。
		expect(replayLifecycleEvents(door, ['close'], { analysis: { maxWork: 3 } }))
			.toMatchObject({ status: 'blocked', step: 0 })
		expect(replayLifecycleEvents(door, ['close'], { analysis: { maxWork: 2 } }))
			.toEqual({ status: 'incomplete', reason: 'work', step: 0 })
	})

	it('stops a long replay on a wide model quickly instead of walking it', () => {
		const definition = valid(wide(1000))
		const events = Array.from<string>({ length: 1000 })
			.fill('flip')
		const started = performance.now()
		expect(replayLifecycleEvents(definition, events, { analysis: { maxWork: 300_000 } }))
			.toMatchObject({ status: 'incomplete', reason: 'work' })
		expect(performance.now() - started)
			.toBeLessThan(3_000)
	})

	it('rejects events that are not an array of strings and definitions that are not valid', () => {
		expect(() => replayLifecycleEvents(door, 'open' as never))
			.toThrow(new TypeError('Expected events to be an array of strings.'))
		expect(() => replayLifecycleEvents(door, ['open', 1] as never))
			.toThrow(new TypeError('Expected events to be an array of strings.'))
		expect(() => replayLifecycleEvents({ ...door }, ['open']))
			.toThrow('Expected a valid definition produced by define().')
	})
})
