import type { EventOf, Runtime, StateOf, ValidDefinition } from '@deviltea/tiny-state-machine'
import { computed, getCurrentScope, onScopeDispose, shallowRef } from 'vue'

export * from '@deviltea/tiny-state-machine'

export interface UseRuntimeOptions {
	/** Set true only when this scope exclusively owns the runtime. */
	autoDestroy?: boolean
}

/** Observe an existing runtime; by default the binding borrows it. */
export function useRuntime<D extends ValidDefinition>(
	runtime: Runtime<D>,
	{ autoDestroy = false }: UseRuntimeOptions = {},
) {
	// Publish the snapshot and completion flag together, including to sync watchers.
	const observed = shallowRef<{ state: StateOf<D>, final: boolean }>({
		state: runtime.currentState,
		final: runtime.isFinal,
	})
	const currentState = computed(() => observed.value.state)
	const isFinal = computed(() => observed.value.final)
	const disposed = shallowRef(false)
	const stopTransition = runtime.onTransition(() => {
		observed.value = { state: runtime.currentState, final: runtime.isFinal }
	})
	const stopDestroyed = runtime.onAfterDestroy(() => {
		disposed.value = true
	})
	function dispose() {
		if (disposed.value)
			return
		// Unsubscribe even if a synchronous watcher of disposal throws.
		try {
			disposed.value = true
		}
		finally {
			stopTransition()
			stopDestroyed()
			if (autoDestroy && !runtime.isDestroyed)
				runtime.destroy()
		}
	}
	if (getCurrentScope())
		onScopeDispose(dispose)
	function send(event: EventOf<D>) {
		if (disposed.value)
			throw new Error('The runtime binding has been disposed.')
		runtime.send(event)
	}
	function can(event: string) {
		// Track committed snapshots when used in a computed or template.
		void observed.value
		return !disposed.value && !runtime.isDestroyed && runtime.can(event)
	}
	return {
		currentState,
		isFinal,
		isDisposed: computed(() => disposed.value),
		send,
		can,
		dispose,
	}
}
