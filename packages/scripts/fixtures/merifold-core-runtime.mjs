import assert from 'node:assert/strict'
import { assertValidLifecycle, createLifecycleRuntime, defineLifecycle } from 'bedrock/lifecycle'
import schema from 'bedrock/lifecycle/schema.json' with { type: 'json' }

assert.throws(() => import.meta.resolve('vue'), { code: 'ERR_MODULE_NOT_FOUND' })
await assert.rejects(import('bedrock/lifecycle/vue'), { code: 'ERR_MODULE_NOT_FOUND' })
assert.equal(schema.$ref, '#/definitions/config')
const definition = defineLifecycle({
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: { idle: { on: { run: 'done' } }, done: { type: 'final' } },
})
assertValidLifecycle(definition)
const runtime = createLifecycleRuntime(definition)
runtime.send('run')
assert.deepEqual(runtime.currentState, { task: 'done' })
assert.equal(runtime.isFinal, true)
runtime.destroy()
