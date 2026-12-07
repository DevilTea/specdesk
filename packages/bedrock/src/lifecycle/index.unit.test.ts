import type { FSMConfig, LifecycleRuntime } from './index'
import * as fc from 'fast-check'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import * as core from './index'
import { assertValidLifecycle, createLifecycleRuntime, defineLifecycle, transition } from './index'

const workflow = {
	kind: 'fsm',
	id: 'workflow',
	initial: 'idle',
	states: {
		idle: { on: { start: 'working', skip: 'done' } },
		working: { on: { finish: 'done', retry: 'working', cancel: 'idle' } },
		done: { type: 'final' },
	},
} as const

const workflowDefinition = defineLifecycle(workflow)
assertValidLifecycle(workflowDefinition)

const properties = { numRuns: 200, seed: 20261126 }
const stateKey = fc.oneof(fc.string({ maxLength: 10 }), fc.constantFrom('', '__proto__', 'toString', 'constructor', 'hasOwnProperty'))
const eventKey = stateKey
const graph = fc.uniqueArray(stateKey, { minLength: 1, maxLength: 8 })
	.chain(keys =>
		fc.array(fc.record({
			final: fc.boolean(),
			edges: fc.uniqueArray(fc.tuple(eventKey, fc.constantFrom(...keys)), { selector: ([event]) => event, maxLength: 6 }),
		}), { minLength: keys.length, maxLength: keys.length })
			.chain((nodes) => {
				const initial = fc.constantFrom(...keys)
				const edges = keys.flatMap((source, index) => nodes[index]!.final
					? []
					: nodes[index]!.edges.map(([event, target]) => ({ source, event, target })))
				const events = edges.map(edge => edge.event)
				const states = Object.fromEntries(keys.map((key, index) => [
					key,
					nodes[index]!.final ? { type: 'final' as const } : { on: Object.fromEntries(nodes[index]!.edges) },
				]))
				return fc.record({
					config: initial.map(initial => ({ kind: 'fsm', id: 'workflow', initial, states }) satisfies FSMConfig),
					sequence: fc.array(events.length ? fc.oneof(eventKey, fc.constantFrom(...events)) : eventKey, { maxLength: 50 }),
					filter: fc.record({
						source: fc.option(fc.constantFrom(...keys), { nil: undefined }),
						event: events.length ? fc.option(fc.constantFrom(...events), { nil: undefined }) : fc.constant(undefined),
						target: fc.option(fc.constantFrom(...keys), { nil: undefined }),
					}, { requiredKeys: [] }),
				})
					.map(value => ({ ...value, edges, keys }))
			}))

describe('state transition properties', () => {
	it('matches an independent edge-list model, including notification and filter semantics', () => fc.assert(fc.property(graph, ({ config, sequence, edges, keys, filter }) => {
		const definition = defineLifecycle(config)
		assertValidLifecycle(definition)
		const machine = createLifecycleRuntime(definition)
		const other = createLifecycleRuntime(definition)
		const seen: unknown[] = []
		const filtered: unknown[] = []
		const expected: unknown[] = []
		const expectedFiltered: unknown[] = []
		let state = config.initial
		machine.onTransition(({ transition, runtime: received, send }) => {
			expect(received)
				.toBe(machine)
			expect(machine.currentState)
				.toBe(transition.target)
			expect(Object.isFrozen(transition))
				.toBe(true)
			expect(send === null)
				.toBe(config.states[transition.target.workflow!]?.type === 'final')
			seen.push({ source: transition.source.workflow, event: transition.event, target: transition.target.workflow })
		})
		// 產生的 filter 刻意包含不可能的組合和省略。
		const captured = { ...(filter.source === undefined ? {} : { source: { workflow: filter.source } }), ...(filter.target === undefined ? {} : { target: { workflow: filter.target } }), ...(filter.event === undefined ? {} : { event: filter.event }) }
		machine.onTransition(captured, ({ transition }) => filtered.push({ source: transition.source.workflow, event: transition.event, target: transition.target.workflow }))
		for (const event of sequence) {
			const edge = edges.find(edge => edge.source === state && edge.event === event)
			expect(transition(definition, { workflow: state }, event)?.transition.target.workflow)
				.toBe(edge?.target)
			expect(machine.can(event))
				.toBe(edge !== undefined)
			machine.send(event)
			other.send(event)
			if (edge) {
				state = edge.target
				expected.push(edge)
				if (Object.entries(filter)
					.every(([key, value]) => value === undefined || edge[key as keyof typeof edge] === value)) {
					expectedFiltered.push(edge)
				}
			}
			expect(keys)
				.toContain(machine.currentState.workflow)
			expect(machine.currentState.workflow)
				.toBe(state)
			expect(other.currentState.workflow)
				.toBe(state)
		}
		expect(seen)
			.toEqual(expected)
		expect(filtered)
			.toEqual(expectedFiltered)
	}), properties))

	it('processes nested events in FIFO order for every observer', () => fc.assert(fc.property(fc.array(fc.constantFrom('start', 'finish', 'retry', 'cancel', 'skip', 'invalid'), { maxLength: 40 }), (events) => {
		const machine = createLifecycleRuntime(workflowDefinition)
		const reference = createLifecycleRuntime(workflowDefinition)
		const expected: unknown[] = []
		const observed: unknown[] = []
		reference.onTransition(({ transition }) => expected.push(transition))
		reference.send('start')
		for (const event of events)
			reference.send(event as never)
		machine.onTransition({ source: { workflow: 'idle' }, event: 'start' }, ({ runtime: machine }) => {
			// 只有最初的事件會排入佇列，之後的轉移不會。
			if (observed.length === 0) {
				for (const event of events)
					machine.send(event as never)
				expect(machine.currentState.workflow)
					.toBe('working')
			}
		})
		machine.onTransition(({ transition }) => {
			expect(machine.currentState)
				.toBe(transition.target)
			observed.push(transition)
		})
		machine.send('start')
		expect(observed)
			.toEqual(expected)
		expect(machine.currentState)
			.toEqual(reference.currentState)
	}), properties))
})

describe('factory runtime', () => {
	it('exports Runtime only as a type and keeps instance state private', () => {
		const machine: LifecycleRuntime<typeof workflowDefinition> = createLifecycleRuntime(workflowDefinition)
		expect(Object.hasOwn(core, 'Runtime'))
			.toBe(false)
		expect(Object.keys(machine)
			.sort())
			.toEqual(['can', 'currentState', 'destroy', 'isDestroyed', 'isFinal', 'onAfterDestroy', 'onBeforeDestroy', 'onTransition', 'send'].sort())
		expect(Reflect.set(machine, 'currentState', 'done'))
			.toBe(false)
		expect('context' in machine)
			.toBe(false)
		expect(Reflect.set(machine, 'isDestroyed', true))
			.toBe(false)
		expect(machine.currentState.workflow)
			.toBe('idle')
		expect(machine.isDestroyed)
			.toBe(false)
	})

	it('supports detached methods and stable callback identity without a receiver', () => {
		const machine = createLifecycleRuntime(workflowDefinition)
		const other = createLifecycleRuntime(workflowDefinition)
		const { can, send, onTransition, onBeforeDestroy, onAfterDestroy, destroy } = machine
		const trace: string[] = []
		const unsubscribe = onTransition({ event: 'start' }, (payload) => {
			expect(payload.runtime)
				.toBe(machine)
			expect(Object.keys(payload)
				.sort())
				.toEqual(['runtime', 'send', 'signals', 'trace', 'transition'])
			expect(payload.send)
				.toBe(send)
			trace.push('start')
			payload.send('finish')
			expect(machine.currentState.workflow)
				.toBe('working')
		})
		onTransition(({ transition, send }) => {
			trace.push(transition.event)
			if (transition.target.workflow === 'done') {
				expect(send)
					.toBeNull()
			}
		})
		onBeforeDestroy((received) => {
			expect(received)
				.toBe(machine)
			trace.push('before')
		})
		onAfterDestroy(() => trace.push('after'))
		expect(can('start'))
			.toBe(true)
		Reflect.apply(send, other, ['start'])
		expect(trace)
			.toEqual(['start', 'start', 'finish'])
		expect(other.currentState.workflow)
			.toBe('idle')
		expect(machine.currentState.workflow)
			.toBe('done')
		expect(can('start'))
			.toBe(false)
		destroy()
		expect(trace)
			.toEqual(['start', 'start', 'finish', 'before', 'after'])
		expect(machine.isDestroyed)
			.toBe(true)
		expect(() => send('start'))
			.toThrow('The runtime has been destroyed.')
		expect(() => can('start'))
			.toThrow('The runtime has been destroyed.')
		expect(unsubscribe).not.toThrow()
	})

	it('distinguishes empty state keys from unavailable events in both runtime and pure lookup', () => {
		const definition = defineLifecycle({ kind: 'fsm', id: 'workflow', initial: 'a', states: { 'a': { on: { go: '' } }, '': { on: { '': '' } } } })
		assertValidLifecycle(definition)
		const machine = createLifecycleRuntime(definition)
		const observer = vi.fn()
		machine.onTransition(observer)
		expect(transition(definition, { workflow: 'a' }, 'go')?.transition.target.workflow)
			.toBe('')
		expect(machine.can('go'))
			.toBe(true)
		machine.send('go')
		expect(machine.currentState.workflow)
			.toBe('')
		expect(machine.can(''))
			.toBe(true)
		machine.send('')
		expect(observer)
			.toHaveBeenCalledTimes(2)
		expect(observer.mock.calls[1]?.[0].transition)
			.toEqual({ source: { workflow: '' }, event: '', target: { workflow: '' } })
		expect(transition(definition, { workflow: '' }, 'go'))
			.toBeUndefined()
		expect(machine.can('go'))
			.toBe(false)
		machine.send('go')
		expect(observer)
			.toHaveBeenCalledTimes(2)
	})
})

describe('configuration', () => {
	it('snapshots the graph independently of subsequent config mutations', () => {
		const config = { kind: 'fsm', id: 'workflow', initial: 'a', states: { a: { on: { go: 'b' } }, b: {} } } satisfies FSMConfig
		const definition = defineLifecycle(config)
		assertValidLifecycle(definition)
		const machine = createLifecycleRuntime(definition)
		config.states.a!.on!.go = 'a'
		machine.send('go')
		expect(machine.currentState.workflow)
			.toBe('b')
		const updated = defineLifecycle(config)
		assertValidLifecycle(updated)
		expect(createLifecycleRuntime(updated).currentState.workflow)
			.toBe('a')
	})
	it('does not recognize inherited events, but accepts explicitly declared special keys', () => {
		const machine = createLifecycleRuntime(workflowDefinition)
		machine.send('toString' as never)
		expect(machine.currentState.workflow)
			.toBe('idle')
		const specialDefinition = defineLifecycle({ kind: 'fsm', id: 'workflow', initial: 'a', states: { a: { on: { ['__proto__']: 'constructor' } }, constructor: {} } })
		assertValidLifecycle(specialDefinition)
		const special = createLifecycleRuntime(specialDefinition)
		special.send('__proto__')
		expect(special.currentState.workflow)
			.toBe('constructor')
	})
})

describe('notifications and lifecycle', () => {
	it('uses immutable shared payloads and consistently supplies null in final states', () => {
		const machine = createLifecycleRuntime(workflowDefinition)
		const observed: unknown[] = []
		machine.onTransition({ target: { workflow: 'done' } }, (payload) => {
			expect(Object.isFrozen(payload))
				.toBe(true)
			expect(Object.keys(payload)
				.sort())
				.toEqual(['runtime', 'send', 'signals', 'trace', 'transition'])
			expect(payload.send)
				.toBeNull()
			observed.push(payload)
		})
		machine.onTransition(payload => observed.push(payload))
		machine.send('skip')
		expect(observed)
			.toHaveLength(2)
		expect(observed[0])
			.toBe(observed[1])
		expect(observed[0])
			.toMatchObject({ transition: { source: { workflow: 'idle' }, event: 'skip', target: { workflow: 'done' } }, send: null })
		machine.send('start')
		expect(machine.currentState.workflow)
			.toBe('done')
		expect(observed)
			.toHaveLength(2)
	})

	it('snapshots filters, skips removed subscriptions, and delays newly added subscriptions', () => {
		const machine = createLifecycleRuntime(workflowDefinition)
		const calls: string[] = []
		let stop: () => void
		const filter: { source: { workflow: 'idle' | 'working' } } = { source: { workflow: 'idle' } }
		machine.onTransition(filter, () => calls.push('filtered'))
		filter.source.workflow = 'working'
		machine.onTransition(() => {
			calls.push('first')
			stop()
			machine.onTransition(() => calls.push('new'))
		})
		stop = machine.onTransition(() => calls.push('removed'))
		machine.send('start')
		expect(calls)
			.toEqual(['filtered', 'first'])
		machine.send('retry')
		expect(calls)
			.toEqual(['filtered', 'first', 'first', 'new'])
		stop()
	})

	it('notifies all observers and drains queued work even after synchronous errors', () => {
		const machine = createLifecycleRuntime(workflowDefinition)
		const a = new Error('first')
		const b = new Error('second')
		machine.onTransition({ event: 'start' }, ({ send }) => {
			send('finish')
			throw a
		})
		machine.onTransition({ event: 'start' }, () => {
			throw b
		})
		const listener = vi.fn()
		machine.onTransition(listener)
		try {
			machine.send('start')
			expect.unreachable()
		}
		catch (error) {
			expect(error)
				.toBeInstanceOf(AggregateError)
			expect((error as AggregateError).errors)
				.toEqual([a, b])
			expect((error as AggregateError).message)
				.toBe('Multiple runtime handlers failed.')
		}
		expect(listener)
			.toHaveBeenCalledTimes(2)
		expect(machine.currentState.workflow)
			.toBe('done')
	})

	it('rethrows a single error by identity and accepts later events', () => {
		const machine = createLifecycleRuntime(workflowDefinition)
		const error = new Error('single')
		machine.onTransition({ event: 'start' }, () => {
			throw error
		})
		expect(() => machine.send('start'))
			.toThrow(error)
		machine.send('finish')
		expect(machine.currentState.workflow)
			.toBe('done')
	})

	it('defers destruction during notification, discards queued events, and cleans up after errors', () => {
		const machine = createLifecycleRuntime(workflowDefinition)
		const calls: string[] = []
		const error = new Error('before')
		const unsubscribe = machine.onTransition(({ runtime: machine }) => {
			machine.send('finish')
			machine.destroy()
			expect(machine.isDestroyed)
				.toBe(false)
		})
		machine.onTransition(({ transition }) => calls.push(transition.event))
		machine.onBeforeDestroy((received) => {
			expect(received)
				.toBe(machine)
			expect(machine.currentState.workflow)
				.toBe('working')
			expect(() => machine.send('retry'))
				.toThrow('The runtime is being destroyed.')
			expect(() => machine.destroy())
				.toThrow('The runtime is being destroyed.')
			expect(() => machine.onTransition(() => {}))
				.toThrow('The runtime is being destroyed.')
			expect(() => machine.onBeforeDestroy(() => {}))
				.toThrow('The runtime is being destroyed.')
			expect(() => machine.onAfterDestroy(() => {}))
				.toThrow('The runtime is being destroyed.')
			calls.push('before')
			throw error
		})
		machine.onBeforeDestroy(() => calls.push('before2'))
		machine.onAfterDestroy(() => {
			expect(machine.isDestroyed)
				.toBe(true)
			calls.push('after')
		})
		expect(() => machine.send('start'))
			.toThrow(error)
		expect(calls)
			.toEqual(['start', 'before', 'before2', 'after'])
		expect(machine.isDestroyed)
			.toBe(true)
		for (const operation of [
			() => machine.currentState,
			() => machine.can('start'),
			() => machine.send('start'),
			() => machine.onTransition(() => {}),
			() => machine.onBeforeDestroy(() => {}),
			() => machine.onAfterDestroy(() => {}),
			() => machine.destroy(),
		]) {
			expect(operation)
				.toThrow('The runtime has been destroyed.')
		}
		expect(unsubscribe).not.toThrow()
	})

	it('supports direct destruction, removing lifecycle subscriptions, and multiple lifecycle errors', () => {
		const machine = createLifecycleRuntime(workflowDefinition)
		const removed = vi.fn()
		const stopBefore = machine.onBeforeDestroy(removed)
		const stopAfter = machine.onAfterDestroy(removed)
		stopBefore()
		stopAfter()
		const a = new Error('before')
		const b = new Error('after')
		machine.onBeforeDestroy(() => {
			throw a
		})
		machine.onAfterDestroy(() => {
			throw b
		})
		expect(() => machine.destroy())
			.toThrow(AggregateError)
		expect(machine.isDestroyed)
			.toBe(true)
		expect(removed).not.toHaveBeenCalled()
		stopBefore()
		stopAfter()
	})
})

it('infers public state, event and target-specific handler types', () => {
	const machine = createLifecycleRuntime(workflowDefinition)
	expectTypeOf(machine.currentState.workflow)
		.toEqualTypeOf<'idle' | 'working' | 'done'>()
	expectTypeOf(machine.send)
		.parameter(0)
		.toEqualTypeOf<'start' | 'skip' | 'finish' | 'retry' | 'cancel'>()
	machine.onTransition({ target: { workflow: 'working' } }, (payload) => {
		const { send, transition } = payload
		expectTypeOf<keyof typeof payload>()
			.toEqualTypeOf<'runtime' | 'send' | 'signals' | 'trace' | 'transition'>()
		expectTypeOf(send)
			.parameter(0)
			.toEqualTypeOf<'finish' | 'retry' | 'cancel'>()
		expectTypeOf(transition.target.workflow)
			.toEqualTypeOf<'working'>()
	})
	machine.onTransition({ target: { workflow: 'done' } }, ({ send }) => expectTypeOf(send)
		.toEqualTypeOf<null>())
	// @ts-expect-error source/event combination does not exist in the graph
	machine.onTransition({ source: { workflow: 'idle' }, event: 'finish' }, () => {})
	const invalid = () => {
		// @ts-expect-error raw configs cannot create a machine
		createLifecycleRuntime(workflow)
		// @ts-expect-error Runtime is a type, not a constructor export
		void new core.Runtime(workflowDefinition)
		// @ts-expect-error context is no longer accepted
		createLifecycleRuntime(workflowDefinition, {})
		// @ts-expect-error context factories are no longer accepted
		createLifecycleRuntime(workflowDefinition, () => ({}))
		// @ts-expect-error context is no longer a member
		void machine.context
		// @ts-expect-error context generic is removed
		const legacy: LifecycleRuntime<typeof workflowDefinition, null> = machine
		void legacy
		// @ts-expect-error MachineContext is no longer exported
		const context: core.MachineContext = {}
		void context
		// @ts-expect-error unknown event
		machine.send('unknown')
	}
	expectTypeOf(invalid)
		.toBeFunction()
})
