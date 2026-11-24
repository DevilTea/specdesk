import { inject, provide, type InjectionKey } from 'vue'
import { createWorkbenchState, type WorkbenchState } from './useWorkbenchState'

export type Workbench = WorkbenchState & Readonly<{
	refreshAll: () => Promise<void>
}>

const WORKBENCH_KEY: InjectionKey<Workbench> = Symbol('specdesk-workbench')

/** Creates the Workbench state for the shell and provides it to every Workbench component below. */
export function provideWorkbench(): Workbench {
	const state = createWorkbenchState()
	const workbench: Workbench = {
		...state,
		refreshAll: () => state.refresh(),
	}
	provide(WORKBENCH_KEY, workbench)
	return workbench
}

export function useWorkbench(): Workbench {
	const workbench = inject(WORKBENCH_KEY)
	if (!workbench) throw new Error('useWorkbench() must be used below provideWorkbench().')
	return workbench
}
