import type { Config, Runtime, ValidDefinition } from '@deviltea/merifold'
import * as core from '@deviltea/merifold'
// @ts-expect-error Vue-specific API must not be exported at the root
void core.useRuntime

const config = {
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: { idle: { on: { run: 'done' } }, done: { type: 'final' } },
} as const satisfies Config
const definition = core.define(config)
core.assertValidDefinition(definition)
const valid: ValidDefinition = definition
const runtime: Runtime<typeof definition> = core.createRuntime(definition)
const initial: 'idle' | 'done' = core.getInitialState(definition).task
runtime.send('run')
// @ts-expect-error unsupported event
runtime.send('invalid')
void valid
void initial
