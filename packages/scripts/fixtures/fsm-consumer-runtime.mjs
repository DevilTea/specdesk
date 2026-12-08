import assert from 'node:assert/strict'
import Ajv from 'ajv'
import * as core from 'bedrock/lifecycle'
import schema from 'bedrock/lifecycle/schema.json' with { type: 'json' }
import * as adapter from 'bedrock/lifecycle/vue'
import { effectScope, watch } from 'vue'

const names = ['LifecycleSnapshotError', 'ObservableBudgetError', 'getObservables', 'assertValidLifecycle', 'createLifecycleRuntime', 'defineLifecycle', 'getInitialState', 'getEnabledEvents', 'isFinalState', 'transition', 'getReachableStateCount', 'getReachableStates', 'getReachableTransitions', 'getFinalStates', 'getDeadEndStates', 'getDeclaredStates', 'getDeclaredTransitions', 'getUnreachableStates', 'verifyLifecycleAssertions', 'generateTestPlan', 'compareLifecycleBehavior', 'compareLifecycleAssertions', 'analyzeTestPlanImpact', 'renameLifecycleConfig', 'getLifecycleEnabledEventTable', 'hasLifecycleStateChangingTransition', 'findLifecycleStatesUnableToFinish', 'getLifecycleReachableProjections', 'foldLifecycle', 'replayLifecycleEvents'].sort()
assert.deepEqual(Object.keys(core)
	.sort(), names)
assert.deepEqual(Object.keys(adapter)
	.sort(), [...names, 'useLifecycleRuntime'].sort())
for (const name of names)
	assert.equal(adapter[name], core[name])

const leaf = {
	kind: 'fsm',
	id: 'leaf',
	initial: 'idle',
	states: { idle: { on: { run: 'done' } }, done: { type: 'final' } },
	emits: { completed: { target: 'done' } },
}
const config = {
	kind: 'composition',
	id: 'app',
	defs: { leaf },
	members: { first: 'leaf', second: 'leaf' },
	events: { run: [{ member: 'first', event: 'run' }] },
	routes: [{ from: { member: 'first', signal: 'completed' }, to: [{ member: 'second', event: 'run' }] }],
	finalMembers: ['first', 'second'],
	emits: { finished: { final: true } },
}
const validate = new Ajv({ ownProperties: true })
	.compile(schema)
assert.equal(validate(config), true)
assert.equal(validate({ initial: 'idle', states: { idle: {} } }), false)
const invalidRef = { ...config, members: { first: 'missing', second: 'leaf' } }
assert.equal(validate(invalidRef), true)
assert.equal(core.defineLifecycle(invalidRef).valid, false)
const definition = adapter.defineLifecycle(config)
core.assertValidLifecycle(definition)
const runtime = core.createLifecycleRuntime(definition)
assert.deepEqual(core.getInitialState(definition), { first: 'idle', second: 'idle' })
const pure = core.transition(definition, runtime.currentState, 'run')
assert.deepEqual(pure.signals, ['finished'])
// 可達圖上的分析：一個事件就讓兩個 member 都完成。
assert.deepEqual(core.getLifecycleEnabledEventTable(definition), { status: 'complete', rows: [{ snapshot: { first: 'idle', second: 'idle' }, final: false, transitions: [{ event: 'run', target: { first: 'done', second: 'done' } }] }, { snapshot: { first: 'done', second: 'done' }, final: true, transitions: [] }] })
assert.deepEqual(adapter.hasLifecycleStateChangingTransition(definition), { status: 'complete', found: true })
assert.deepEqual(core.findLifecycleStatesUnableToFinish(definition, { events: [] }), { status: 'complete', states: [{ first: 'idle', second: 'idle' }] })
assert.deepEqual(core.getLifecycleReachableProjections(definition, { members: [['second']], whenEnabled: 'run' }), { status: 'complete', projections: [['idle']] })
assert.deepEqual(core.foldLifecycle(definition, { member: ['first'], merge: { done: 'idle' } }).edges, [{ source: 'idle', target: 'idle', events: ['run'] }])
assert.deepEqual(core.replayLifecycleEvents(definition, ['run', 'run']), { status: 'blocked', step: 1, event: 'run', snapshot: { first: 'done', second: 'done' }, enabled: [] })
assert.equal(pure.trace.length, 2)
const scope = effectScope()
const binding = scope.run(() => adapter.useLifecycleRuntime(runtime, { autoDestroy: true }))
const seen = []
scope.run(() => watch([binding.currentState, binding.isFinal], ([state, final]) => seen.push([state, final]), { flush: 'sync' }))
binding.send('run')
assert.deepEqual(seen, [[{ first: 'done', second: 'done' }, true]])
assert.deepEqual(binding.currentState.value, pure.transition.target)
assert.equal(binding.isFinal.value, true)
assert.equal(binding.can('run'), false)
scope.stop()
assert.equal(runtime.isDestroyed, true)
assert.equal(binding.isDisposed.value, true)
assert.equal(binding.isFinal.value, true)
assert.throws(() => binding.send('run'))
assert.throws(() => adapter.createLifecycleRuntime({ ...definition }))

assert.equal(core.getReachableStateCount(definition), 2n)
assert.equal(definition.statistics.materializedSnapshots, 4)
assert(!Object.hasOwn(definition.statistics, 'reachableSnapshots'))
assert.throws(() => core.getReachableStateCount({ ...definition }))
const members = Array.from({ length: 10 }, (_, i) => `m${i}`)
const independent = core.defineLifecycle({
	kind: 'composition',
	id: 'independent',
	defs: { leaf },
	members: Object.fromEntries(members.map(m => [m, 'leaf'])),
	events: Object.fromEntries(members.map(m => [m, [{ member: m, event: 'run' }]])),
})
core.assertValidLifecycle(independent)
assert.equal(adapter.getReachableStateCount(independent), 1024n)
assert.equal(independent.statistics.materializedSnapshots, 23)
const independentRuntime = adapter.createLifecycleRuntime(independent)
independentRuntime.send('m9')
assert.equal(independentRuntime.currentState.m9, 'done')
independentRuntime.destroy()

const obligations = { ...config, assertions: {
	complete: { kind: 'reachability', assert: { kind: 'final' } },
	reports: { kind: 'transition', event: 'run', assert: { kind: 'signal', signal: 'finished', count: 1 } },
	neverComplete: { kind: 'invariant', assert: { kind: 'not', of: { kind: 'final' } } },
} }
assert.equal(validate(obligations), true)
const checked = adapter.defineLifecycle(obligations)
core.assertValidLifecycle(checked)
const report = core.verifyLifecycleAssertions(checked)
assert.deepEqual(report.results.map(r => r.status), ['pass', 'fail', 'pass'])
assert.deepEqual(adapter.verifyLifecycleAssertions(checked), report)
assert.equal(report.status, 'fail')
assert.deepEqual(report.results[1].witness.events, ['run'])
assert.equal(adapter.verifyLifecycleAssertions(checked, { analysis: { maxWork: 0 } }).status, 'incomplete')
assert.throws(() => core.verifyLifecycleAssertions({ ...checked }))
const malformed = { ...leaf, assertions: { bad: { kind: 'invariant', assert: { kind: 'signal', signal: 'completed' } } } }
assert.equal(validate(malformed), false)
assert.equal(core.defineLifecycle(malformed).valid, false)

const testPlan = adapter.generateTestPlan(definition, { includeDisabled: true, compact: true })
assert.deepEqual(core.generateTestPlan(definition, { includeDisabled: true, compact: true }), testPlan)
assert.deepEqual(testPlan.denominators, { states: '2', transitions: '1', disabled: '1' })
assert.deepEqual(testPlan.planned, { states: 2, transitions: 1, disabled: 1, cases: 1 })
assert.deepEqual(testPlan.scopes[0].cases[0].events, ['run'])
assert.equal(testPlan.scopes[0].cases[0].disabled, 'run')
assert.deepEqual(testPlan.scopes[0].cases[0].steps.map(step => [step.accepted, step.signals]), [[true, ['finished']], [false, []]])
assert.equal(core.generateTestPlan(definition, { analysis: { maxWork: 0 } }).status, 'incomplete')
assert.throws(() => core.generateTestPlan({ ...definition }))
const groupedPlan = core.generateTestPlan(independent, { coverage: { kind: 'groups', pairs: [['m0', 'm1']] }, compact: true })
assert.equal(groupedPlan.status, 'complete')
assert.deepEqual(groupedPlan.denominators, { states: '1024', transitions: '5120', disabled: '5120' })
assert.equal(groupedPlan.scopes.length, 11)
assert.deepEqual(groupedPlan.scopes[10].members, ['m0', 'm1'])
assert.deepEqual(JSON.parse(JSON.stringify(groupedPlan)), groupedPlan)

const effectsPlan = adapter.generateTestPlan(definition, { coverage: { kind: 'effects' }, includeDisabled: true })
assert.deepEqual(effectsPlan.coverage, { kind: 'effects' })
assert.deepEqual(effectsPlan.scopes[0].cases.map(c => [c.events, c.disabled]), [[['run'], undefined], [['run'], 'run']])
assert.equal(core.analyzeTestPlanImpact(definition, definition, effectsPlan).unchanged, 2)

const revised = core.defineLifecycle({ ...config, emits: {} })
core.assertValidLifecycle(revised)
const behavior = adapter.compareLifecycleBehavior(definition, revised)
assert.deepEqual(behavior, core.compareLifecycleBehavior(definition, revised))
assert.equal(behavior.status, 'different')
assert.deepEqual(behavior.witness.events, ['run'])
assert.deepEqual(behavior.witness.fields, ['signals'])
assert.deepEqual(behavior.witness.signals, { before: ['finished'], after: [] })
assert.equal(core.compareLifecycleBehavior(definition, definition).status, 'same')
const extended = core.defineLifecycle({ ...config, members: { ...config.members, third: 'leaf' }, events: { ...config.events, runThird: [{ member: 'third', event: 'run' }] } })
core.assertValidLifecycle(extended)
assert.equal(core.compareLifecycleBehavior(definition, extended).status, 'unaligned')
assert.deepEqual([adapter.compareLifecycleBehavior(definition, extended, { alignment: 'project' }).status, core.analyzeTestPlanImpact(definition, extended, testPlan, { alignment: 'project' }).status], ['same', 'complete'])
assert.equal(core.compareLifecycleBehavior(definition, revised, { analysis: { maxWork: 0 } }).status, 'incomplete')
const assertionDiff = adapter.compareLifecycleAssertions(checked, definition)
assert.equal(assertionDiff.status, 'complete')
assert.deepEqual(assertionDiff.changes.map(x => x.expression), ['removed', 'removed', 'removed'])
const impact = adapter.analyzeTestPlanImpact(definition, revised, testPlan)
assert.equal(impact.status, 'complete')
assert.equal(impact.unchanged, 0)
assert.equal(impact.changed.length, 1)
assert.equal(impact.changed[0].step, 0)
assert.equal(core.analyzeTestPlanImpact(definition, definition, testPlan).unchanged, 1)
assert.throws(() => core.analyzeTestPlanImpact(definition, revised, JSON.parse(JSON.stringify(testPlan))))
assert.throws(() => core.compareLifecycleBehavior({ ...definition }, revised))

const named = core.defineLifecycle({ ...leaf, observables: { ready: { kind: 'state', is: 'done' } }, assertions: { recover: { kind: 'recoverability', assert: { kind: 'observable', name: 'ready' }, within: 1 }, respond: { kind: 'response', assert: { kind: 'observable', name: 'ready' }, within: 1 } } })
core.assertValidLifecycle(named)
assert.deepEqual(adapter.getObservables(named, core.getInitialState(named)), { ready: false })
assert.deepEqual(core.getObservables(named, core.transition(named, core.getInitialState(named), 'run').transition.target), { ready: true })
assert.deepEqual(core.verifyLifecycleAssertions(named).results.map(r => [r.status, r.maximumSteps]), [['pass', 1], ['pass', 1]])
const namedPlan = adapter.generateTestPlan(named)
assert.equal(namedPlan.formatVersion, 2)
assert.deepEqual(namedPlan.initial.observables, { ready: false })
assert.deepEqual(namedPlan.scopes[0].cases[1].steps[0].observables, { ready: true })
const renamedState = core.defineLifecycle({ ...leaf, states: { idle: { on: { run: 'complete' } }, complete: { type: 'final' } }, emits: { completed: { target: 'complete' } }, observables: { ready: { kind: 'state', is: 'complete' } } })
core.assertValidLifecycle(renamedState)
assert.equal(adapter.compareLifecycleBehavior(named, renamedState, { projection: 'observables' }).status, 'same')
assert.equal(core.compareLifecycleBehavior(named, renamedState).status, 'different')
const renamedConfig = adapter.renameLifecycleConfig(named.data, [{ kind: 'state', from: 'done', to: 'complete' }])
assert.equal(renamedConfig.ok, true)
assert.deepEqual(renamedConfig.changes.map(c => c.path.join('/')), ['states/idle/on/run', 'states/complete', 'emits/completed/target', 'observables/ready/is'])
assert.equal(core.compareLifecycleBehavior(core.defineLifecycle(renamedConfig.config), renamedState).status, 'same')
assert.equal(core.renameLifecycleConfig(named.data, [{ kind: 'state', from: 'idle', to: 'done' }]).diagnostics[0].code, 'INVALID_RENAME')

const fromRoot = core.defineLifecycle(config)
adapter.assertValidLifecycle(fromRoot)
const fromAdapter = adapter.createLifecycleRuntime(fromRoot)
assert.deepEqual(fromAdapter.currentState, core.getInitialState(fromRoot))
fromAdapter.destroy()
const rootPlan = core.generateTestPlan(fromRoot)
assert.equal(adapter.analyzeTestPlanImpact(fromRoot, fromRoot, rootPlan).status, 'complete')
