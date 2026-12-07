import type { EventOf, LifecycleRuntime, StateOf, ValidLifecycleDefinition } from '../index'
import { computed, getCurrentScope, onScopeDispose, shallowRef } from 'vue'

export * from '../index'

export interface UseLifecycleRuntimeOptions {
	/** 只有這個 scope 獨占 runtime 時才設成 true。 */
	autoDestroy?: boolean
}

/** 觀察既有的 runtime；binding 預設是借用它。 */
export function useLifecycleRuntime<D extends ValidLifecycleDefinition>(
	runtime: LifecycleRuntime<D>,
	{ autoDestroy = false }: UseLifecycleRuntimeOptions = {},
) {
	// 快照和完成旗標一起發布，sync watcher 看到的也一樣。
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
		// 即使監看釋放的同步 watcher 丟出例外，也要取消訂閱。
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
		// 在 computed 或 template 裡使用時，追蹤已提交的快照。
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
