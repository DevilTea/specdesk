import type { LifecycleConfig } from './config'
import type { ValidLifecycleDefinition } from './model-definition'
import { describe, expect, it } from 'vitest'
import { defineLifecycle, foldLifecycle } from './index'

function valid(config: LifecycleConfig): ValidLifecycleDefinition {
	const definition = defineLifecycle(config)
	if (!definition.valid)
		throw new Error(`invalid test model: ${JSON.stringify(definition.diagnostics)}`)
	return definition
}

// 可達順序：queued、cancelled、fetching、building、done、failed（事件依名稱求值）。
const job = valid({
	kind: 'fsm',
	id: 'job',
	initial: 'queued',
	states: {
		queued: { on: { start: 'fetching', cancel: 'cancelled' } },
		fetching: { on: { fetched: 'building', fail: 'queued', ping: 'fetching' } },
		building: { on: { built: 'done', fail: 'failed', ping: 'building' } },
		failed: { on: { retry: 'queued' } },
		done: { type: 'final' },
		cancelled: { type: 'final' },
	},
})

const house = valid({
	kind: 'composition',
	id: 'house',
	defs: {
		lamp: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off', burn: 'dead' } }, dead: { type: 'final' } } },
		room: { kind: 'composition', id: 'room', members: { light: 'lamp' }, events: { toggle: [{ member: 'light', event: 'flip' }], overload: [{ member: 'light', event: 'burn' }] } },
	},
	members: { inside: 'room', porch: 'lamp' },
	events: {
		switch: [{ member: 'inside', event: 'toggle' }],
		porch: [{ member: 'porch', event: 'flip' }],
		surge: [{ member: 'inside', event: 'overload' }],
	},
})

describe('foldLifecycle', () => {
	it('keeps every state as itself without a merge, in reachable order', () => {
		expect(foldLifecycle(job, {}))
			.toEqual({
				status: 'complete',
				initial: 'queued',
				states: ['queued', 'cancelled', 'fetching', 'building', 'done', 'failed'],
				finals: ['cancelled', 'done'],
				edges: [
					{ source: 'queued', target: 'cancelled', events: ['cancel'] },
					{ source: 'queued', target: 'fetching', events: ['start'] },
					{ source: 'fetching', target: 'queued', events: ['fail'] },
					{ source: 'fetching', target: 'building', events: ['fetched'] },
					{ source: 'fetching', target: 'fetching', events: ['ping'] },
					{ source: 'building', target: 'done', events: ['built'] },
					{ source: 'building', target: 'failed', events: ['fail'] },
					{ source: 'building', target: 'building', events: ['ping'] },
					{ source: 'failed', target: 'queued', events: ['retry'] },
				],
				nondeterministic: [],
			})
	})

	it('merges fine states into coarse states, combines the events of a pair, keeps self-loops and finds nondeterminism', () => {
		const view = foldLifecycle(job, { merge: { building: 'fetching' } })
		expect(view)
			.toEqual({
				status: 'complete',
				initial: 'queued',
				states: ['queued', 'cancelled', 'fetching', 'done', 'failed'],
				finals: ['cancelled', 'done'],
				edges: [
					{ source: 'queued', target: 'cancelled', events: ['cancel'] },
					{ source: 'queued', target: 'fetching', events: ['start'] },
					{ source: 'fetching', target: 'queued', events: ['fail'] },
					{ source: 'fetching', target: 'fetching', events: ['fetched', 'ping'] },
					{ source: 'fetching', target: 'done', events: ['built'] },
					{ source: 'fetching', target: 'failed', events: ['fail'] },
					{ source: 'failed', target: 'queued', events: ['retry'] },
				],
				// fail 從 fetching 回到 queued，從 building 到 failed：折疊後同一個粗狀態、同一個事件到兩個粗狀態。
				nondeterministic: [{ source: 'fetching', event: 'fail', targets: ['failed', 'queued'] }],
			})
		const frozen = view.status === 'complete' && [view, view.states, view.finals, view.edges, view.nondeterministic, ...view.edges, ...view.edges.map(edge => edge.events), ...view.nondeterministic, ...view.nondeterministic.map(item => item.targets)].every(Object.isFrozen)
		expect(frozen)
			.toBe(true)
	})

	it('counts staying in the coarse state as one of the outcomes', () => {
		// queued、fetching 併進 building：fail 從 fetching 到 queued（還是 building），從 building 到 failed。
		const view = foldLifecycle(job, { merge: { queued: 'building', fetching: 'building' } })
		expect(view)
			.toMatchObject({
				status: 'complete',
				initial: 'building',
				states: ['building', 'cancelled', 'done', 'failed'],
				nondeterministic: [{ source: 'building', event: 'fail', targets: ['building', 'failed'] }],
			})
		// 自己併進自己等於沒有寫。
		expect(foldLifecycle(job, { merge: { queued: 'queued', failed: 'queued' } }))
			.toMatchObject({ status: 'complete', initial: 'queued', states: ['queued', 'cancelled', 'fetching', 'building', 'done'] })
	})

	it('projects onto a nested member path of a composition', () => {
		expect(foldLifecycle(house, { member: ['inside', 'light'], merge: { dead: 'off' } }))
			.toEqual({
				status: 'complete',
				initial: 'off',
				states: ['off', 'on'],
				finals: [],
				edges: [
					{ source: 'off', target: 'off', events: ['porch'] },
					{ source: 'off', target: 'on', events: ['switch'] },
					{ source: 'on', target: 'on', events: ['porch'] },
					{ source: 'on', target: 'off', events: ['surge', 'switch'] },
				],
				nondeterministic: [],
			})
		expect(foldLifecycle(house, { member: ['porch'] }))
			.toMatchObject({ status: 'complete', initial: 'off', states: ['off', 'on'], finals: [] })
	})

	it('rejects a member path that does not end at an FSM', () => {
		expect(() => foldLifecycle(house, {}))
			.toThrow(new RangeError('Expected member to end at an FSM member.'))
		expect(() => foldLifecycle(house, { member: ['inside'] }))
			.toThrow(new RangeError('Expected member to end at an FSM member.'))
		expect(() => foldLifecycle(house, { member: ['garage'] }))
			.toThrow(new RangeError('Unknown member in member: "garage".'))
		expect(() => foldLifecycle(job, { member: ['job'] }))
			.toThrow(new RangeError('Unknown member in member: "job".'))
		expect(() => foldLifecycle(job, { member: 'job' as never }))
			.toThrow(new TypeError('Expected member to be an array of strings.'))
	})

	it('rejects a merge that is not a flat mapping between declared states', () => {
		for (const merge of [[], null, 'queued']) {
			expect(() => foldLifecycle(job, { merge: merge as never }))
				.toThrow(new TypeError('Expected merge to map fine states to coarse states.'))
		}
		expect(() => foldLifecycle(job, { merge: { queued: 1 } as never }))
			.toThrow(new TypeError('Expected the coarse state of "queued" to be a string.'))
		expect(() => foldLifecycle(job, { merge: { waiting: 'queued' } }))
			.toThrow(new RangeError('Fold merge names a state the member does not declare: "waiting" → "queued".'))
		expect(() => foldLifecycle(job, { merge: { queued: 'waiting' } }))
			.toThrow(new RangeError('Fold merge names a state the member does not declare: "queued" → "waiting".'))
		expect(() => foldLifecycle(house, { member: ['porch'], merge: { on: 'idle' } }))
			.toThrow(RangeError)
		expect(() => foldLifecycle(job, { merge: { building: 'fetching', fetching: 'queued' } }))
			.toThrow(new RangeError('Fold merge is not flat: "fetching" is itself merged.'))
	})

	it('reports an incomplete analysis without a view', () => {
		expect(foldLifecycle(job, {}, { analysis: { maxTransitions: 8 } }))
			.toEqual({ status: 'incomplete', reason: 'transitions' })
		expect(foldLifecycle(job, {}, { analysis: { maxTransitions: 9 } }).status)
			.toBe('complete')
	})
})
