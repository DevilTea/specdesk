import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
// eslint-disable-next-line antfu/no-import-dist -- measure the packed implementation
import { assertValidLifecycle as assertValidDefinition, compareLifecycleBehavior as compareBehavior, defineLifecycle as define, generateTestPlan, getInitialState, getObservables, getReachableStateCount, verifyLifecycleAssertions as verifyAssertions } from '../../../dist/lifecycle/index.mjs'

const cycle = { kind: 'fsm', id: 'cycle', initial: 's0', states: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`s${i}`, { on: { next: `s${(i + 1) % 5}` } }])) }
const members = Array.from({ length: 16 }, (_, i) => `m${i}`)
const root = { kind: 'composition', id: 'wide', defs: { cycle }, members: Object.fromEntries(members.map(m => [m, 'cycle'])), events: Object.fromEntries(members.map(m => [m, [{ member: m, event: 'next' }]])), observables: { goal: { kind: 'state', member: 'm0', is: 's4' } } }
const goal = { kind: 'observable', name: 'goal' }
function valid(config) {
	const d = define(config)
	assertValidDefinition(d)
	return d
}
const recovery = valid({ ...root, assertions: { check: { kind: 'recoverability', assert: goal, within: 4 } } })
const response = valid({ ...root, assertions: { check: { kind: 'response', assert: goal, within: 4 } } })
const other = valid(root)
assert.equal(getReachableStateCount(recovery), 152587890625n)
function measure(name, run, status) {
	const result = run()
	assert.equal(result.status, status)
	const times = []
	for (let i = 0; i < 5; i++) {
		const start = performance.now()
		run()
		times.push(performance.now() - start)
	}
	process.stdout.write(`${JSON.stringify({ name, medianMs: times.sort((a, b) => a - b)[2], result })}\n`)
}
measure('recoverability', () => verifyAssertions(recovery, { analysis: { maxSnapshots: 100 } }), 'pass')
measure('response', () => verifyAssertions(response, { analysis: { maxSnapshots: 100 } }), 'fail')
measure('full-diff', () => compareBehavior(recovery, other, { analysis: { maxSnapshots: 100 } }), 'same')
const plan = generateTestPlan(recovery, { coverage: { kind: 'groups' }, compact: true })
assert.equal(plan.status, 'complete')
assert.equal(plan.formatVersion, 2)
assert.deepEqual(plan.initial.observables, { goal: false })
process.stdout.write(`${JSON.stringify({ name: 'plan-v2', planned: plan.planned, statistics: plan.statistics, initial: plan.initial })}\n`)
const defs = { base: { kind: 'fsm', id: 'base', initial: 'on', states: { on: {} }, observables: { ok: { kind: 'state', is: 'on' } } } }
let prior = 'base'
for (let i = 0; i < 16; i++) {
	const id = `level${i}`
	const atom = { kind: 'observable', member: 'child', name: 'ok' }
	defs[id] = { kind: 'composition', id, members: { child: prior }, observables: { ok: { kind: 'all', of: [atom, atom] } } }
	prior = id
}
const repeated = valid({ kind: 'composition', id: 'root', defs, members: { child: prior }, observables: { ok: { kind: 'observable', member: 'child', name: 'ok' } } })
const initial = getInitialState(repeated)
assert.deepEqual(getObservables(repeated, initial), { ok: true })
const times = []
for (let i = 0; i < 5; i++) {
	const start = performance.now()
	for (let n = 0; n < 100; n++)
		getObservables(repeated, initial)
	times.push((performance.now() - start) / 100)
}
process.stdout.write(`${JSON.stringify({ name: 'nested-observable', medianMs: times.sort((a, b) => a - b)[2], values: getObservables(repeated, initial) })}\n`)
