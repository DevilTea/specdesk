import assert from 'node:assert/strict'
import { assertValidDefinition, createRuntime, define } from '@deviltea/merifold'
import schema from '@deviltea/merifold/schema.json' with { type: 'json' }

assert.throws(() => import.meta.resolve('vue'), { code: 'ERR_MODULE_NOT_FOUND' })
await assert.rejects(import('@deviltea/merifold/vue'), { code: 'ERR_MODULE_NOT_FOUND' })
assert.equal(schema.$ref, '#/definitions/config')
const definition = define({
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: { idle: { on: { run: 'done' } }, done: { type: 'final' } },
})
assertValidDefinition(definition)
const runtime = createRuntime(definition)
runtime.send('run')
assert.deepEqual(runtime.currentState, { task: 'done' })
assert.equal(runtime.isFinal, true)
runtime.destroy()
