import type { LifecycleConfig, LifecycleRuntime, ValidLifecycleDefinition } from 'bedrock/lifecycle'
import * as core from 'bedrock/lifecycle'
// @ts-expect-error Vue-specific API must not be exported at the root
void core.useLifecycleRuntime

const config = {
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: { idle: { on: { run: 'done' } }, done: { type: 'final' } },
} as const satisfies LifecycleConfig
const definition = core.defineLifecycle(config)
core.assertValidLifecycle(definition)
const valid: ValidLifecycleDefinition = definition
const runtime: LifecycleRuntime<typeof definition> = core.createLifecycleRuntime(definition)
const initial: 'idle' | 'done' = core.getInitialState(definition).task
runtime.send('run')
// @ts-expect-error unsupported event
runtime.send('invalid')
void valid
void initial
