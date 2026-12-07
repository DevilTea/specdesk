import type { LifecycleRuntime } from './index'
import * as fc from 'fast-check'
import { expect, expectTypeOf, it, vi } from 'vitest'
import { computed, effectScope, isReadonly, watch } from 'vue'
import * as core from '../index'
import * as adapter from './index'
import { assertValidLifecycle, createLifecycleRuntime, defineLifecycle, useLifecycleRuntime } from './index'

const config = {
	kind: 'fsm',
	id: 'workflow',
	initial: 'idle',
	states: {
		idle: { on: { start: 'active' } },
		active: { on: { stop: 'idle', finish: 'done' } },
		done: { type: 'final' },
	},
} as const
const definition = defineLifecycle(config)
assertValidLifecycle(definition)

it('re-exports the original core', () => {
	expect(createLifecycleRuntime)
		.toBe(core.createLifecycleRuntime)
	expect(defineLifecycle)
		.toBe(core.defineLifecycle)
	expect(Object.hasOwn(adapter, 'Runtime'))
		.toBe(false)
	expectTypeOf<LifecycleRuntime<typeof definition>>()
		.toEqualTypeOf<core.LifecycleRuntime<typeof definition>>()
})

it('maintains a readonly reactive state and can() across generated event sequences', () => fc.assert(fc.property(fc.array(fc.constantFrom('start', 'stop', 'finish'), { maxLength: 40 }), (events) => {
	const runtime = createLifecycleRuntime(definition)
	const scope = effectScope()
	const binding = scope.run(() => useLifecycleRuntime(runtime))!
	const canStart = computed(() => binding.can('start'))
	expect(isReadonly(binding.currentState))
		.toBe(true)
	expect(isReadonly(binding.isDisposed))
		.toBe(true)
	for (const event of events) {
		binding.send(event)
		expect(binding.currentState.value)
			.toBe(runtime.currentState)
		expect(canStart.value)
			.toBe(runtime.currentState.workflow === 'idle')
	}
	const last = binding.currentState.value
	scope.stop()
	expect(binding.isDisposed.value)
		.toBe(true)
	expect(runtime.isDestroyed)
		.toBe(false)
	expect(binding.can('start'))
		.toBe(false)
	expect(() => binding.send('start'))
		.toThrow('The runtime binding has been disposed.')
	expect(binding.currentState.value)
		.toBe(last)
}), { seed: 20261126, numRuns: 200 }))

it('stopping one borrowed binding leaves other scopes and runtime alive', () => {
	const runtime = createLifecycleRuntime(definition)
	const first = effectScope()
	const second = effectScope()
	const a = first.run(() => useLifecycleRuntime(runtime))!
	const b = second.run(() => useLifecycleRuntime(runtime))!
	first.stop()
	runtime.send('start')
	expect(a.currentState.value)
		.toEqual({ workflow: 'idle' })
	expect(b.currentState.value)
		.toEqual({ workflow: 'active' })
	expect(a.isDisposed.value)
		.toBe(true)
	expect(b.isDisposed.value)
		.toBe(false)
	second.stop()
	expect(runtime.isDestroyed)
		.toBe(false)
})

it('owned binding destroys the runtime on scope disposal', () => {
	const runtime = createLifecycleRuntime(definition)
	const scope = effectScope()
	const binding = scope.run(() => useLifecycleRuntime(runtime, { autoDestroy: true }))!
	scope.stop()
	expect(binding.isDisposed.value)
		.toBe(true)
	expect(runtime.isDestroyed)
		.toBe(true)
	expect(() => binding.dispose()).not.toThrow()
})

it('supports explicit disposal outside a scope and external runtime destruction', () => {
	const runtime = createLifecycleRuntime(definition)
	const binding = useLifecycleRuntime(runtime)
	binding.dispose()
	binding.dispose()
	runtime.send('start')
	expect(binding.currentState.value)
		.toEqual({ workflow: 'idle' })
	const another = useLifecycleRuntime(runtime)
	runtime.destroy()
	expect(another.isDisposed.value)
		.toBe(true)
	expect(another.currentState.value)
		.toEqual({ workflow: 'active' })
	expect(another.can('finish'))
		.toBe(false)
	expect(() => another.send('finish'))
		.toThrow('The runtime binding has been disposed.')
	expect(() => another.dispose()).not.toThrow()
})

it('handles scope disposal during a synchronous watcher without interrupting notification', () => {
	const runtime = createLifecycleRuntime(definition)
	const scope = effectScope()
	const binding = scope.run(() => {
		const binding = useLifecycleRuntime(runtime, { autoDestroy: true })
		watch(binding.currentState, () => scope.stop(), { flush: 'sync' })
		return binding
	})!
	let observed = false
	runtime.onTransition(({ transition }) => {
		expect(transition.target)
			.toEqual({ workflow: 'active' })
		observed = true
	})
	binding.send('start')
	expect(observed)
		.toBe(true)
	expect(runtime.isDestroyed)
		.toBe(true)
	expect(binding.isDisposed.value)
		.toBe(true)
})

it('preserves public event and state types without a cast', () => {
	const binding = useLifecycleRuntime(createLifecycleRuntime(definition))
	expectTypeOf(binding.currentState.value)
		.toEqualTypeOf<{ readonly workflow: 'idle' | 'active' | 'done' }>()
	expectTypeOf(binding.send)
		.parameter(0)
		.toEqualTypeOf<'start' | 'stop' | 'finish'>()
	const invalid = () => {
		// @ts-expect-error computed state is read-only
		binding.currentState.value = { workflow: 'active' }
		// @ts-expect-error unknown event
		binding.send('unknown')
	}
	expectTypeOf(invalid)
		.toBeFunction()
	binding.dispose()
})

it('unsubscribes once on explicit disposal, without warning outside a scope', () => {
	const runtime = createLifecycleRuntime(definition)
	const unsubscribeTransition = vi.fn()
	const unsubscribeDestroyed = vi.fn()
	vi.spyOn(runtime, 'onTransition')
		.mockReturnValue(unsubscribeTransition)
	vi.spyOn(runtime, 'onAfterDestroy')
		.mockReturnValue(unsubscribeDestroyed)
	const warn = vi.spyOn(console, 'warn')
		.mockImplementation(() => {})
	try {
		const binding = useLifecycleRuntime(runtime)
		expect(warn).not.toHaveBeenCalled()
		binding.dispose()
		binding.dispose()
		expect(unsubscribeTransition)
			.toHaveBeenCalledTimes(1)
		expect(unsubscribeDestroyed)
			.toHaveBeenCalledTimes(1)
		expect(runtime.isDestroyed)
			.toBe(false)
	}
	finally {
		warn.mockRestore()
	}
})

// 一個公開事件讓第一個成員完成，再路由到第二個成員；
// 任何 watcher 都不能看到中間的 (done, idle) 快照。
it('publishes the whole composition macrostep and final flag coherently to sync watchers', () => {
	const child = {
		kind: 'fsm',
		id: 'child',
		initial: 'idle',
		states: { idle: { on: { finish: 'done' } }, done: { type: 'final' } },
		emits: { completed: { target: 'done' } },
	} as const
	const model = defineLifecycle({
		kind: 'composition',
		id: 'root',
		defs: { child },
		members: { first: 'child', second: 'child' },
		events: { finish: [{ member: 'first', event: 'finish' }] },
		routes: [{ from: { member: 'first', signal: 'completed' }, to: [{ member: 'second', event: 'finish' }] }],
		finalMembers: ['first', 'second'],
	})
	assertValidLifecycle(model)
	const runtime = createLifecycleRuntime(model)
	const scope = effectScope()
	const binding = scope.run(() => useLifecycleRuntime(runtime))!
	expectTypeOf(binding.currentState.value)
		.toEqualTypeOf<{ readonly first: 'idle' | 'done', readonly second: 'idle' | 'done' }>()
	expectTypeOf(binding.send)
		.parameter(0)
		.toEqualTypeOf<'finish'>()
	expect(isReadonly(binding.isFinal))
		.toBe(true)
	expect(binding.isFinal.value)
		.toBe(false)
	const seen: unknown[] = []
	const stop = watch([binding.currentState, binding.isFinal], ([state, final]) => {
		seen.push([state, final, binding.can('finish')])
	}, { flush: 'sync' })
	binding.send('finish')
	expect(seen)
		.toEqual([[{ first: 'done', second: 'done' }, true, false]])
	expect(binding.currentState.value)
		.toBe(runtime.currentState)
	expect(binding.isFinal.value)
		.toBe(runtime.isFinal)
	expect(binding.isDisposed.value)
		.toBe(false)
	runtime.destroy()
	expect(binding.isDisposed.value)
		.toBe(true)
	expect(binding.isFinal.value)
		.toBe(true)
	expect(binding.currentState.value)
		.toEqual({ first: 'done', second: 'done' })
	expect(binding.can('finish'))
		.toBe(false)
	expect(() => binding.send('finish'))
		.toThrow('The runtime binding has been disposed.')
	expect(() => binding.dispose()).not.toThrow()
	stop()
	scope.stop()
})

it('retains an initially final state and rejects binding a destroyed runtime', () => {
	const model = defineLifecycle({ ...config, initial: 'done' })
	assertValidLifecycle(model)
	const runtime = createLifecycleRuntime(model)
	const binding = useLifecycleRuntime(runtime, { autoDestroy: true })
	expect(binding.isFinal.value)
		.toBe(true)
	expect(binding.currentState.value)
		.toEqual({ workflow: 'done' })
	expect(binding.can('start'))
		.toBe(false)
	binding.dispose()
	expect(binding.isDisposed.value)
		.toBe(true)
	expect(binding.isFinal.value)
		.toBe(true)
	expect(runtime.isDestroyed)
		.toBe(true)
	expect(() => useLifecycleRuntime(runtime))
		.toThrow('The runtime has been destroyed.')
})

it('disposes owned bindings even if runtime cleanup throws', () => {
	const runtime = createLifecycleRuntime(definition)
	const binding = useLifecycleRuntime(runtime, { autoDestroy: true })
	const failure = new Error('cleanup')
	runtime.onBeforeDestroy(() => {
		throw failure
	})
	expect(() => binding.dispose())
		.toThrow(failure)
	expect(runtime.isDestroyed)
		.toBe(true)
	expect(binding.isDisposed.value)
		.toBe(true)
	expect(binding.currentState.value)
		.toEqual({ workflow: 'idle' })
	expect(binding.isFinal.value)
		.toBe(false)
	expect(() => binding.dispose()).not.toThrow()
})
