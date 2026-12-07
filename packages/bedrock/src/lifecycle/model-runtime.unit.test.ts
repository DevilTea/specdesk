import type { CompositionConfig, EventOf, FSMConfig, LifecycleConfig, LifecycleDefinition, LifecycleSnapshot, SignalOf, StateOf, TransitionFilter, ValidLifecycleDefinition } from './index'
import * as fc from 'fast-check'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { assertValidLifecycle, createLifecycleRuntime, defineLifecycle, getDeclaredStates, getDeclaredTransitions, getEnabledEvents, getInitialState, getReachableStates, getReachableTransitions, getUnreachableStates, transition } from './index'

const leaf = {
	kind: 'fsm',
	id: 'download',
	initial: 'idle',
	states: {
		idle: { on: { start: 'working' } },
		working: { on: { finish: 'done', repeat: 'working', cancel: 'idle' } },
		done: { type: 'final' },
		unreachable: { on: { unreachable: 'unreachable' } },
	},
	emits: { completed: { target: 'done' }, repeated: { event: 'repeat' } },
} as const satisfies FSMConfig

const worker = {
	kind: 'fsm',
	id: 'worker',
	initial: 'idle',
	states: { idle: { on: { start: 'processing' } }, processing: { on: { finish: 'done' } }, done: { type: 'final' } },
} as const satisfies FSMConfig

const pipeline = {
	kind: 'composition',
	id: 'pipeline',
	members: { file: 'download', worker: 'worker' },
	events: {
		start: [{ member: 'file', event: 'start' }],
		finishDownload: [{ member: 'file', event: 'finish' }],
		finishWorker: [{ member: 'worker', event: 'finish' }],
	},
	routes: [{ from: { member: 'file', signal: 'completed' }, to: [{ member: 'worker', event: 'start' }] }],
	emits: { downloaded: { member: 'file', signal: 'completed' }, completed: { final: true } },
	finalMembers: ['file', 'worker'],
} as const satisfies CompositionConfig

const root = {
	kind: 'composition',
	id: 'app',
	defs: { download: leaf, worker, pipeline },
	members: { foreground: 'pipeline' },
	events: {
		start: [{ member: 'foreground', event: 'start' }],
		finishDownload: [{ member: 'foreground', event: 'finishDownload' }],
		finishWorker: [{ member: 'foreground', event: 'finishWorker' }],
	},
	emits: { finished: { member: 'foreground', signal: 'completed' } },
	finalMembers: ['foreground'],
} as const satisfies CompositionConfig

function valid<C extends LifecycleConfig>(definition: LifecycleDefinition<C>): ValidLifecycleDefinition<C> {
	assertValidLifecycle(definition)
	return definition
}

describe('unified runtime', () => {
	it('uses the pure graph result, commits a whole nested macrostep once, and keeps instances independent', () => {
		const def = valid(defineLifecycle(root))
		const runtime = createLifecycleRuntime(def)
		const other = createLifecycleRuntime(def)
		const received: unknown[] = []
		const { send, can, onTransition, destroy } = runtime
		onTransition((payload) => {
			expect(payload.runtime)
				.toBe(runtime)
			expect(runtime.currentState)
				.toBe(payload.transition.target)
			expect(payload.send)
				.toBe(runtime.isFinal ? null : send)
			for (const value of [payload, payload.transition, payload.transition.target, payload.trace, payload.signals]) {
				expect(Object.isFrozen(value))
					.toBe(true)
			}
			const { transition: data, trace, signals } = payload
			expect({ transition: data, trace, signals })
				.toEqual(transition(def, data.source, data.event))
			received.push({ event: data.event, target: data.target, signals, trace })
		})
		expect(runtime.currentState)
			.toEqual({ foreground: { file: 'idle', worker: 'idle' } })
		expect(can('start'))
			.toBe(true)
		expect(can('finishWorker'))
			.toBe(false)
		expect(can('missing'))
			.toBe(false)
		send('finishWorker')
		expect(received)
			.toEqual([])
		send('start')
		send('finishDownload')
		expect(received)
			.toHaveLength(2)
		expect(runtime.currentState)
			.toEqual({ foreground: { file: 'done', worker: 'processing' } })
		expect(received[1])
			.toMatchObject({
				event: 'finishDownload',
				target: { foreground: { file: 'done', worker: 'processing' } },
				trace: [{ transitions: { foreground: { trace: [{ transitions: { file: { signals: ['completed'] } } }, { transitions: { worker: { transition: { event: 'start' } } } }] } } }],
			})
		expect(runtime.isFinal)
			.toBe(false)
		send('finishWorker')
		expect(runtime.isFinal)
			.toBe(true)
		expect(received[2])
			.toMatchObject({ event: 'finishWorker', signals: ['finished'] })
		expect(runtime.can('start'))
			.toBe(false)
		send('start')
		expect(received)
			.toHaveLength(3)
		expect(other.currentState)
			.toEqual(getInitialState(def))
		expect(other.isFinal)
			.toBe(false)
		destroy()
		expect(runtime.isDestroyed)
			.toBe(true)
		other.send('start')
		expect(other.currentState.foreground.file)
			.toBe('working')
		expect([...getReachableStates(def)])
			.toHaveLength(4)
	})

	it('retains a self-transition and ignores a JS unknown event without notifying', () => {
		const runtime = createLifecycleRuntime(valid(defineLifecycle(leaf)))
		const observed = vi.fn()
		runtime.onTransition(observed)
		Reflect.apply(runtime.send, null, ['missing'])
		runtime.send('finish')
		expect(observed).not.toHaveBeenCalled()
		runtime.send('start')
		runtime.send('repeat')
		expect(observed)
			.toHaveBeenCalledTimes(2)
		expect(observed.mock.calls[1]?.[0])
			.toMatchObject({
				transition: { source: { download: 'working' }, event: 'repeat', target: { download: 'working' } },
				signals: ['repeated'],
				trace: [],
				send: runtime.send,
			})
		expect(runtime.currentState)
			.toEqual({ download: 'working' })
	})

	it('rejects forged and invalid definitions and starts an initially final runtime without signals', () => {
		const def = valid(defineLifecycle({ ...leaf, initial: 'done' }))
		const runtime = createLifecycleRuntime(def)
		expect(runtime.isFinal)
			.toBe(true)
		expect(runtime.currentState)
			.toEqual({ download: 'done' })
		const handler = vi.fn()
		runtime.onTransition(handler)
		runtime.send('start')
		expect(handler).not.toHaveBeenCalled()
		for (const fake of [defineLifecycle({ ...leaf, initial: 'invalid' }), { ...def }, JSON.parse(JSON.stringify(def)), null]) {
			expect(() => createLifecycleRuntime(fake as ValidLifecycleDefinition))
				.toThrow('Expected a valid definition produced by define().')
		}
	})
})

describe('transition filters', () => {
	it('matches deep partial snapshots conjunctively, copies mutable filters, and accepts empty filters', () => {
		const runtime = createLifecycleRuntime(valid(defineLifecycle(root)))
		const filter: TransitionFilter<typeof root> = { source: { foreground: { file: 'working' } }, target: { foreground: { worker: 'processing' } }, event: 'finishDownload' }
		const matched = vi.fn()
		const all = vi.fn()
		const empty = vi.fn()
		const wrongSource = vi.fn()
		const wrongTarget = vi.fn()
		const wrongEvent = vi.fn()
		const unreachable = vi.fn()
		const unsubscribe = runtime.onTransition(filter, matched)
		runtime.onTransition({}, all)
		runtime.onTransition({ source: {}, target: { foreground: {} } }, empty)
		runtime.onTransition({ source: { foreground: { file: 'idle' } }, event: 'finishDownload' }, wrongSource)
		runtime.onTransition({ target: { foreground: { worker: 'idle' } }, event: 'finishDownload' }, wrongTarget)
		runtime.onTransition({ target: { foreground: { worker: 'processing' } }, event: 'start' }, wrongEvent)
		runtime.onTransition({ target: { foreground: { file: 'unreachable' } } }, unreachable)
		Reflect.set(filter.source!.foreground!, 'file', 'idle')
		Reflect.set(filter.target!.foreground!, 'worker', 'done')
		Reflect.set(filter, 'event', 'start')
		runtime.send('start')
		runtime.send('finishDownload')
		expect(matched)
			.toHaveBeenCalledTimes(1)
		expect(matched.mock.calls[0]?.[0].transition.event)
			.toBe('finishDownload')
		expect(all)
			.toHaveBeenCalledTimes(2)
		expect(empty)
			.toHaveBeenCalledTimes(2)
		for (const handler of [wrongSource, wrongTarget, wrongEvent, unreachable])
			expect(handler).not.toHaveBeenCalled()
		unsubscribe()
		unsubscribe()
		runtime.send('finishWorker')
		expect(matched)
			.toHaveBeenCalledTimes(1)
		expect(all)
			.toHaveBeenCalledTimes(3)
	})

	it('rejects unsupported filter values, unknown own keys, invalid states, accessors and exotic objects at registration', () => {
		const runtime = createLifecycleRuntime(valid(defineLifecycle(root)))
		const handler = vi.fn()
		const getter = vi.fn(() => 'start')
		const bad = [
			null,
			0,
			[],
			new Date(),
			{ extra: 1 },
			{ event: undefined },
			{ event: 'unknown' },
			{ event: 1 },
			{ source: undefined },
			{ source: null },
			{ source: 'idle' },
			{ target: { missing: 'idle' } },
			{ target: { foreground: { worker: 'unknown' } } },
			{ target: { foreground: { worker: {} } } },
			{ target: { foreground: { missing: 'idle' } } },
			{ target: { foreground: 'idle' } },
			Object.assign(Object.create({ inherited: 'start' }), { event: 'start' }),
			Object.defineProperty({}, 'event', { value: 'start' }),
			Object.defineProperty({}, 'event', { get: getter, enumerable: true }),
			{ [Symbol('event')]: 'start' },
			new Proxy({}, { ownKeys() { throw new Error('trap') } }),
		]
		for (const value of bad) {
			expect(() => Reflect.apply(runtime.onTransition, null, [value, handler]))
				.toThrow('Invalid transition filter.')
		}
		expect(() => Reflect.apply(runtime.onTransition, null, [42]))
			.toThrow('Expected a transition handler.')
		expect(() => Reflect.apply(runtime.onTransition, null, [{}, 42]))
			.toThrow('Expected a transition handler.')
		expect(getter).not.toHaveBeenCalled()
		runtime.send('start')
		expect(handler).not.toHaveBeenCalled()
	})

	it('validates FSM root shape and supports empty and reserved keys without invoking inherited values', () => {
		const config = JSON.parse('{"kind":"fsm","id":"__proto__","initial":"","states":{"":{"on":{"":"constructor"}},"constructor":{"on":{"back":""}}}}') as FSMConfig
		const runtime = createLifecycleRuntime(valid(defineLifecycle(config)))
		const match = vi.fn()
		const filter = JSON.parse('{"source":{"__proto__":""},"target":{"__proto__":"constructor"},"event":""}')
		Reflect.apply(runtime.onTransition, null, [filter, match])
		const empty = vi.fn()
		runtime.onTransition({ target: {} }, empty)
		for (const value of [{ source: { other: '' } }, { source: { ['__proto__']: 'missing' } }, { target: { ['__proto__']: null } }]) {
			expect(() => Reflect.apply(runtime.onTransition, null, [value, match]))
				.toThrow(TypeError)
		}
		runtime.send('')
		expect(match)
			.toHaveBeenCalledTimes(1)
		expect(Object.hasOwn(runtime.currentState, '__proto__'))
			.toBe(true)
		runtime.send('back')
		expect(match)
			.toHaveBeenCalledTimes(1)
		expect(empty)
			.toHaveBeenCalledTimes(2)
	})
})

describe('runtime notification and destruction', () => {
	it('drains nested sends in FIFO order after a registration-order snapshot of observers', () => {
		const runtime = createLifecycleRuntime(valid(defineLifecycle(leaf)))
		const order: string[] = []
		let removeSecond = () => {}
		runtime.onTransition(({ transition, send }) => {
			order.push(`first:${transition.event}`)
			if (transition.event === 'start') {
				removeSecond()
				runtime.onTransition(({ transition }) => order.push(`new:${transition.event}`))
				send?.('repeat')
				runtime.send('cancel')
				runtime.send('finish')
				expect(runtime.currentState)
					.toEqual({ download: 'working' })
			}
		})
		removeSecond = runtime.onTransition(({ transition }) => order.push(`second:${transition.event}`))
		runtime.onTransition(({ transition }) => order.push(`third:${transition.event}`))
		runtime.send('start')
		expect(order)
			.toEqual(['first:start', 'third:start', 'first:repeat', 'third:repeat', 'new:repeat', 'first:cancel', 'third:cancel', 'new:cancel'])
		expect(runtime.currentState)
			.toEqual({ download: 'idle' })
		removeSecond()
	})

	it('preserves exception identity and continues observers and queued sends before aggregating errors', () => {
		const runtime = createLifecycleRuntime(valid(defineLifecycle(leaf)))
		const first = new Error('first')
		const second = new Error('second')
		const observed: string[] = []
		const remove = runtime.onTransition(({ transition }) => {
			if (transition.event === 'start') {
				runtime.send('repeat')
				throw first
			}
			if (transition.event === 'repeat')
				throw second
		})
		runtime.onTransition(({ transition }) => observed.push(transition.event))
		let caught: unknown
		try {
			runtime.send('start')
		}
		catch (error) {
			caught = error
		}
		expect(caught)
			.toBeInstanceOf(AggregateError)
		expect((caught as AggregateError).errors)
			.toEqual([first, second])
		expect(observed)
			.toEqual(['start', 'repeat'])
		expect(runtime.currentState)
			.toEqual({ download: 'working' })
		remove()
		const only = runtime.onTransition(() => {
			throw first
		})
		expect(() => runtime.send('cancel'))
			.toThrow(first)
		only()
		runtime.send('start')
		expect(runtime.currentState)
			.toEqual({ download: 'working' })
	})

	it('defers destroy until the current notification finishes, discards queued events, and rejects operations during cleanup', () => {
		const runtime = createLifecycleRuntime(valid(defineLifecycle(leaf)))
		const order: string[] = []
		const { send, destroy, onBeforeDestroy, onAfterDestroy } = runtime
		const remove = runtime.onTransition(({ transition }) => {
			order.push(`first:${transition.event}`)
			send('repeat')
			destroy()
			send('finish')
			expect(runtime.isDestroyed)
				.toBe(false)
		})
		runtime.onTransition(({ transition }) => order.push(`second:${transition.event}`))
		const removeBefore = onBeforeDestroy((value) => {
			order.push('before')
			expect(value)
				.toBe(runtime)
			expect(value.currentState)
				.toEqual({ download: 'working' })
			expect(value.isFinal)
				.toBe(false)
			expect(value.can('finish'))
				.toBe(true)
			expect(value.isDestroyed)
				.toBe(false)
			for (const op of [() => send('finish'), () => destroy(), () => value.onTransition(() => {}), () => onBeforeDestroy(() => {}), () => onAfterDestroy(() => {})]) {
				expect(op)
					.toThrow('The runtime is being destroyed.')
			}
		})
		const removeAfter = onAfterDestroy(() => {
			order.push('after')
			expect(runtime.isDestroyed)
				.toBe(true)
			expect(() => runtime.currentState)
				.toThrow('The runtime has been destroyed.')
			expect(() => runtime.isFinal)
				.toThrow('The runtime has been destroyed.')
		})
		send('start')
		expect(order)
			.toEqual(['first:start', 'second:start', 'before', 'after'])
		expect(runtime.isDestroyed)
			.toBe(true)
		for (const op of [() => runtime.can('finish'), () => send('finish'), () => destroy(), () => runtime.onTransition(() => {}), () => onBeforeDestroy(() => {}), () => onAfterDestroy(() => {})]) {
			expect(op)
				.toThrow('The runtime has been destroyed.')
		}
		for (const unsub of [remove, removeBefore, removeAfter]) {
			expect(unsub).not.toThrow()
			expect(unsub).not.toThrow()
		}
	})

	it('finishes direct destruction despite errors, skips removed lifecycle handlers and preserves remaining order', () => {
		const runtime = createLifecycleRuntime(valid(defineLifecycle(leaf)))
		const first = new Error('before')
		const second = new Error('after')
		const order: string[] = []
		let removeBefore = () => {}
		let removeAfter = () => {}
		runtime.onBeforeDestroy(() => {
			order.push('before1')
			removeBefore()
			throw first
		})
		removeBefore = runtime.onBeforeDestroy(() => order.push('removed before'))
		runtime.onBeforeDestroy(() => order.push('before3'))
		runtime.onAfterDestroy(() => {
			order.push('after1')
			removeAfter()
			throw second
		})
		removeAfter = runtime.onAfterDestroy(() => order.push('removed after'))
		runtime.onAfterDestroy(() => order.push('after3'))
		let caught: unknown
		try {
			runtime.destroy()
		}
		catch (error) {
			caught = error
		}
		expect((caught as AggregateError).errors)
			.toEqual([first, second])
		expect(order)
			.toEqual(['before1', 'before3', 'after1', 'after3'])
		expect(runtime.isDestroyed)
			.toBe(true)
		const another = createLifecycleRuntime(valid(defineLifecycle(leaf)))
		another.onAfterDestroy(() => {
			throw second
		})
		expect(() => another.destroy())
			.toThrow(second)
		expect(another.isDestroyed)
			.toBe(true)
	})

	it('combines notification and deferred destruction errors without suppressing cleanup', () => {
		const runtime = createLifecycleRuntime(valid(defineLifecycle(leaf)))
		const transitionError = new Error('transition')
		const cleanupError = new Error('cleanup')
		const final = vi.fn()
		runtime.onTransition(() => {
			runtime.destroy()
			throw transitionError
		})
		runtime.onBeforeDestroy(() => {
			throw cleanupError
		})
		runtime.onAfterDestroy(final)
		let caught: unknown
		try {
			runtime.send('start')
		}
		catch (error) {
			caught = error
		}
		expect((caught as AggregateError).errors)
			.toEqual([transitionError, cleanupError])
		expect(final)
			.toHaveBeenCalledTimes(1)
		expect(runtime.isDestroyed)
			.toBe(true)
	})
})

describe('runtime versus pure graph properties', () => {
	it('matches all external event prefixes for generated nested pipeline event sequences', () => {
		const definition = valid(defineLifecycle(root))
		fc.assert(fc.property(fc.array(fc.constantFrom('start', 'finishDownload', 'finishWorker', 'unknown'), { maxLength: 30 }), (events) => {
			const runtime = createLifecycleRuntime(definition)
			let state = getInitialState(definition)
			let notifications = 0
			runtime.onTransition(({ transition: data }) => {
				notifications++
				expect(data.source)
					.toEqual(state)
				expect(runtime.currentState)
					.toEqual(data.target)
			})
			for (const event of events) {
				const expected = transition(definition, state, event)
				const previous = notifications
				expect(runtime.can(event))
					.toBe(expected !== undefined)
				Reflect.apply(runtime.send, null, [event])
				if (expected)
					state = expected.transition.target
				expect(runtime.currentState)
					.toEqual(state)
				expect(notifications)
					.toBe(previous + Number(expected !== undefined))
			}
			runtime.destroy()
		}), { seed: 20261130, numRuns: 200 })
	})
})

describe('typeScript consumer contracts', () => {
	it('infers exact FSM snapshots, events, signals, declared edges and narrowed handlers', () => {
		const definition = valid(defineLifecycle(leaf))
		const runtime = createLifecycleRuntime(definition)
		expectTypeOf<StateOf<typeof leaf>>()
			.toEqualTypeOf<{ readonly download: 'idle' | 'working' | 'done' | 'unreachable' }>()
		expectTypeOf<StateOf<typeof definition>>()
			.toEqualTypeOf<StateOf<typeof leaf>>()
		expectTypeOf<EventOf<LifecycleDefinition<typeof leaf>>>()
			.toEqualTypeOf<'start' | 'finish' | 'repeat' | 'cancel' | 'unreachable'>()
		expectTypeOf<SignalOf<typeof leaf>>()
			.toEqualTypeOf<'completed' | 'repeated'>()
		expectTypeOf(runtime.currentState)
			.toEqualTypeOf<StateOf<typeof leaf>>()
		expectTypeOf(runtime.can)
			.toEqualTypeOf<(event: string) => boolean>()
		expectTypeOf(getEnabledEvents(definition, runtime.currentState))
			.toEqualTypeOf<readonly EventOf<typeof leaf>[]>()
		expectTypeOf(getDeclaredStates(definition))
			.toEqualTypeOf<readonly ('idle' | 'working' | 'done' | 'unreachable')[]>()
		expectTypeOf(getDeclaredTransitions(definition)[0]!.event)
			.toEqualTypeOf<EventOf<typeof leaf>>()
		expectTypeOf(getUnreachableStates(definition))
			.toEqualTypeOf<readonly ('idle' | 'working' | 'done' | 'unreachable')[]>()
		expectTypeOf(getReachableStates(definition))
			.toEqualTypeOf<Iterable<StateOf<typeof leaf>>>()
		runtime.onTransition({ event: 'start' }, ({ transition, send, signals }) => {
			expectTypeOf(transition.source.download)
				.toEqualTypeOf<'idle'>()
			expectTypeOf(transition.target.download)
				.toEqualTypeOf<'working'>()
			expectTypeOf(send)
				.toEqualTypeOf<(event: 'finish' | 'repeat' | 'cancel') => void>()
			expectTypeOf(signals)
				.toEqualTypeOf<readonly ('completed' | 'repeated')[]>()
		})
		runtime.onTransition({ target: { download: 'done' } }, ({ send }) => expectTypeOf(send)
			.toEqualTypeOf<null>())
		const optional: TransitionFilter<typeof leaf> = {}
		runtime.onTransition(optional, ({ transition }) => expectTypeOf(transition.event)
			.toEqualTypeOf<EventOf<typeof leaf>>())
		if (false) {
			// @ts-expect-error unknown event
			runtime.send('missing')
			// @ts-expect-error state is readonly
			runtime.currentState.download = 'idle'
			// @ts-expect-error impossible FSM edge
			runtime.onTransition({ source: { download: 'idle' }, event: 'finish' }, () => {})
			// @ts-expect-error unknown filter key
			runtime.onTransition({ event: 'start', typo: true }, () => {})
			// @ts-expect-error unknown state key
			runtime.onTransition({ source: { download: 'idle', typo: 'idle' } }, () => {})
			// @ts-expect-error raw config is not a verified definition
			createLifecycleRuntime(leaf)
			// @ts-expect-error unverified definition is not accepted
			createLifecycleRuntime(defineLifecycle(leaf))
		}
	})

	it('infers recursive state by declaration scope, not by the referencing member scope', () => {
		const scoped = {
			kind: 'composition',
			id: 'root',
			defs: {
				// The wrapper shadows "leaf", but "shared" was declared outside it.
				wrapper: {
					kind: 'composition',
					id: 'wrapper',
					defs: { leaf: { kind: 'fsm', id: 'inner', initial: 'inner', states: { inner: { on: { go: 'inner' } } } } },
					members: { own: 'leaf', referenced: 'shared' },
				},
				shared: { kind: 'composition', id: 'shared', members: { selected: 'leaf' } },
				leaf: { kind: 'fsm', id: 'outer', initial: 'outer', states: { outer: { on: { go: 'outer' } } } },
			},
			members: { a: 'wrapper', b: 'shared', c: 'leaf' },
			events: {},
		} as const satisfies CompositionConfig
		const def = valid(defineLifecycle(scoped))
		const runtime = createLifecycleRuntime(def)
		expectTypeOf(runtime.currentState)
			.toEqualTypeOf<{
			readonly a: { readonly own: 'inner', readonly referenced: { readonly selected: 'outer' } }
			readonly b: { readonly selected: 'outer' }
			readonly c: 'outer'
		}>()
		expect(runtime.currentState)
			.toEqual({ a: { own: 'inner', referenced: { selected: 'outer' } }, b: { selected: 'outer' }, c: 'outer' })
		expectTypeOf<EventOf<typeof scoped>>()
			.toEqualTypeOf<never>()
		expectTypeOf<SignalOf<typeof scoped>>()
			.toEqualTypeOf<never>()
	})

	it('narrows deep composition filters without pretending to infer reachable combinations', () => {
		const definition = valid(defineLifecycle(root))
		const runtime = createLifecycleRuntime(definition)
		interface Expected { readonly foreground: { readonly file: 'idle' | 'working' | 'done' | 'unreachable', readonly worker: 'idle' | 'processing' | 'done' } }
		expectTypeOf(runtime.currentState)
			.toEqualTypeOf<Expected>()
		expectTypeOf<EventOf<typeof definition>>()
			.toEqualTypeOf<'start' | 'finishDownload' | 'finishWorker'>()
		expectTypeOf<SignalOf<typeof definition>>()
			.toEqualTypeOf<'finished'>()
		expectTypeOf(getInitialState(definition))
			.toEqualTypeOf<Expected>()
		expectTypeOf([...getReachableTransitions(definition)][0]!.transition.target)
			.toEqualTypeOf<Expected>()
		runtime.onTransition({ event: 'finishDownload', target: { foreground: { file: 'done' } } }, ({ transition, send }) => {
			expectTypeOf(transition.event)
				.toEqualTypeOf<'finishDownload'>()
			expectTypeOf(transition.target.foreground.file)
				.toEqualTypeOf<'done'>()
			expectTypeOf(transition.target.foreground.worker)
				.toEqualTypeOf<'idle' | 'processing' | 'done'>()
			expectTypeOf(send)
				.toEqualTypeOf<((event: EventOf<typeof root>) => void) | null>()
		})
		runtime.onTransition({ target: { foreground: { file: 'unreachable' } } }, () => {})
		if (false) {
			// @ts-expect-error no implicit child event
			runtime.send('finish')
			// @ts-expect-error unknown member key
			runtime.onTransition({ source: { foreground: { file: 'idle', wrong: 'idle' } } }, () => {})
			// @ts-expect-error unknown state value
			runtime.onTransition({ target: { foreground: { worker: 'wrong' } } }, () => {})
			// @ts-expect-error declared analysis is only for FSMs
			getDeclaredStates(definition)
		}
	})

	it('preserves numeric/empty keys and safely falls back for widened data', () => {
		const numeric = {
			kind: 'fsm',
			id: 'num',
			initial: '0',
			states: { 0: { on: { 1: '2' } }, 2: { type: 'final' } },
			emits: { 3: { target: '2' } },
		} as const satisfies FSMConfig
		const runtime = createLifecycleRuntime(valid(defineLifecycle(numeric)))
		expectTypeOf(runtime.currentState)
			.toEqualTypeOf<{ readonly num: '0' | '2' }>()
		expectTypeOf(runtime.send)
			.toEqualTypeOf<(event: '1') => void>()
		expectTypeOf<SignalOf<typeof numeric>>()
			.toEqualTypeOf<'3'>()
		runtime.send('1')
		expect(runtime.currentState)
			.toEqual({ num: '2' })
		const input: unknown = JSON.parse(JSON.stringify(root))
		const dynamic = valid(defineLifecycle(input))
		const unknownRuntime = createLifecycleRuntime(dynamic)
		expectTypeOf(unknownRuntime.send)
			.toEqualTypeOf<(event: string) => void>()
		expectTypeOf<SignalOf<LifecycleConfig>>()
			.toEqualTypeOf<string>()
		expectTypeOf<StateOf<typeof dynamic>>()
			.toExtend<LifecycleSnapshot>()
		expectTypeOf<StateOf<typeof dynamic>>().not.toBeAny()
		expectTypeOf(unknownRuntime.can)
			.toEqualTypeOf<(event: string) => boolean>()
		unknownRuntime.send('unknown')
		expect(unknownRuntime.currentState)
			.toEqual(getInitialState(dynamic))
	})
	it('handles numeric member and definition keys in literal filters', () => {
		const config = {
			kind: 'composition',
			id: 'numbers',
			defs: { 0: leaf },
			members: { '2': '0', '': '0' },
			events: { 3: [{ member: '2', event: 'start' }] },
		} as const satisfies CompositionConfig
		const runtime = createLifecycleRuntime(valid(defineLifecycle(config)))
		expectTypeOf(runtime.currentState)
			.toEqualTypeOf<{ readonly '2': StateOf<typeof leaf>['download'], readonly '': StateOf<typeof leaf>['download'] }>()
		expectTypeOf(runtime.send)
			.toEqualTypeOf<(event: '3') => void>()
		const matched = vi.fn()
		runtime.onTransition({ target: { '2': 'working', '': 'idle' } }, (payload) => {
			expectTypeOf(payload.transition.target['2'])
				.toEqualTypeOf<'working'>()
			expectTypeOf(payload.transition.target[''])
				.toEqualTypeOf<'idle'>()
			matched(payload.transition.event)
		})
		runtime.send('3')
		expect(matched)
			.toHaveBeenCalledExactlyOnceWith('3')
	})

	it('does not invent precise state for optional local declarations or widened reference maps', () => {
		const optionalDefs: { readonly leaf?: typeof worker } = {}
		const config = {
			kind: 'composition',
			id: 'root',
			defs: {
				leaf,
				inner: { kind: 'composition', id: 'inner', defs: optionalDefs, members: { selected: 'leaf' } },
			},
			members: { inner: 'inner' },
		} as const satisfies CompositionConfig
		const runtime = createLifecycleRuntime(valid(defineLifecycle(config)))
		expectTypeOf(runtime.currentState.inner.selected)
			.toEqualTypeOf<string | LifecycleSnapshot>()
		expect(runtime.currentState)
			.toEqual({ inner: { selected: 'idle' } })
		const widenedDefs: Readonly<Record<string, LifecycleConfig>> = { leaf }
		const dynamicScope = { kind: 'composition', id: 'dynamic', defs: widenedDefs, members: { selected: 'leaf' } } as const satisfies CompositionConfig
		expectTypeOf<StateOf<typeof dynamicScope>['selected']>()
			.toEqualTypeOf<string | LifecycleSnapshot>()
		const dynamic = createLifecycleRuntime(valid(defineLifecycle(dynamicScope)))
		expect(dynamic.currentState)
			.toEqual({ selected: 'idle' })
	})

	it('bounds recursive type expansion while preserving known outer member structure', () => {
		const config = {
			kind: 'composition',
			id: 'deep',
			defs: {
				leaf,
				d0: { kind: 'composition', id: 'd0', members: { child: 'leaf' } },
				d1: { kind: 'composition', id: 'd1', members: { child: 'd0' } },
				d2: { kind: 'composition', id: 'd2', members: { child: 'd1' } },
				d3: { kind: 'composition', id: 'd3', members: { child: 'd2' } },
				d4: { kind: 'composition', id: 'd4', members: { child: 'd3' } },
				d5: { kind: 'composition', id: 'd5', members: { child: 'd4' } },
				d6: { kind: 'composition', id: 'd6', members: { child: 'd5' } },
				d7: { kind: 'composition', id: 'd7', members: { child: 'd6' } },
				d8: { kind: 'composition', id: 'd8', members: { child: 'd7' } },
				d9: { kind: 'composition', id: 'd9', members: { child: 'd8' } },
				d10: { kind: 'composition', id: 'd10', members: { child: 'd9' } },
				d11: { kind: 'composition', id: 'd11', members: { child: 'd10' } },
			},
			members: { child: 'd11' },
		} as const satisfies CompositionConfig
		type Descend<T, N extends readonly unknown[]> = N extends readonly [unknown, ...infer Rest]
			? T extends { readonly child: infer Child } ? Descend<Child, Rest> : never
			: T
		type Twelve = readonly [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
		type Deep = Descend<StateOf<typeof config>, Twelve>
		expectTypeOf<Deep>()
			.toEqualTypeOf<string | LifecycleSnapshot>()
		expectTypeOf<StateOf<typeof config>>()
			.toExtend<LifecycleSnapshot>()
		const runtime = createLifecycleRuntime(valid(defineLifecycle(config)))
		let snapshot: string | LifecycleSnapshot = runtime.currentState
		for (let i = 0; i < 13; i++) {
			if (typeof snapshot === 'string')
				throw new TypeError('Unexpected leaf depth.')
			snapshot = snapshot.child!
		}
		expect(snapshot)
			.toBe('idle')
		const cycle = { kind: 'composition', id: 'cycle', defs: { loop: { kind: 'composition', id: 'loop', members: { child: 'loop' } } }, members: { child: 'loop' } } as const satisfies CompositionConfig
		expectTypeOf<Descend<StateOf<typeof cycle>, Twelve>>()
			.toEqualTypeOf<string | LifecycleSnapshot>()
		expect(defineLifecycle(cycle).valid)
			.toBe(false)
	})
})

it('represents a union of possible FSM IDs as alternative snapshots, not simultaneous keys', () => {
	const id: 'alpha' | 'beta' = ['alpha', 'beta'][0] as 'alpha' | 'beta'
	const definition = valid(defineLifecycle({
		kind: 'fsm',
		id,
		initial: 'idle',
		states: { idle: { on: { run: 'done' } }, done: { type: 'final' } },
	}))
	const runtime = createLifecycleRuntime(definition)
	expectTypeOf(runtime.currentState)
		.toEqualTypeOf<{ readonly alpha: 'idle' | 'done' } | { readonly beta: 'idle' | 'done' }>()
	runtime.onTransition({ event: 'run' }, ({ transition }) => {
		expectTypeOf(transition.target)
			.toEqualTypeOf<{ readonly alpha: 'done' } | { readonly beta: 'done' }>()
		if (false) {
			// @ts-expect-error a runtime does not have both possible root IDs
			const both: { alpha: 'done', beta: 'done' } = transition.target
			void both
		}
		expect(transition.target)
			.toEqual({ alpha: 'done' })
	})
	runtime.onTransition({ target: { alpha: 'done' } }, ({ transition }) => {
		expect(transition.target)
			.toEqual({ alpha: 'done' })
	})
	expect(runtime.currentState)
		.toEqual({ alpha: 'idle' })
	runtime.send('run')
	expect(runtime.currentState)
		.toEqual({ alpha: 'done' })
})

it('accepts own data filters with null prototypes and rejects malformed proxy descriptors', () => {
	const runtime = createLifecycleRuntime(valid(defineLifecycle(root)))
	const matched = vi.fn()
	const filter = Object.assign(Object.create(null), {
		event: 'start',
		source: Object.assign(Object.create(null), { foreground: Object.assign(Object.create(null), { file: 'idle' }) }),
	})
	Reflect.apply(runtime.onTransition, null, [filter, matched])
	const disappearing = new Proxy({}, {
		ownKeys: () => ['event'],
		getOwnPropertyDescriptor: () => undefined,
	})
	expect(() => Reflect.apply(runtime.onTransition, null, [disappearing, matched]))
		.toThrow('Invalid transition filter.')
	runtime.send('start')
	expect(matched)
		.toHaveBeenCalledTimes(1)
})

it('rejects a symbol-named filter even when its string description resembles a supported key', () => {
	const runtime = createLifecycleRuntime(valid(defineLifecycle(root)))
	const handler = vi.fn()
	const filter = { [Symbol('event')]: 'start', event: 'start' }
	expect(() => Reflect.apply(runtime.onTransition, null, [filter, handler]))
		.toThrow('Invalid transition filter.')
	runtime.send('start')
	expect(handler).not.toHaveBeenCalled()
})
