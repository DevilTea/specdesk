import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
// eslint-disable-next-line antfu/no-import-dist -- measure the published package build
import { analyzeTestPlanImpact, assertValidLifecycle as assertValidDefinition, compareLifecycleAssertions as compareAssertions, compareLifecycleBehavior as compareBehavior, defineLifecycle as define, generateTestPlan } from '../../../dist/lifecycle/index.mjs'

const cycle = { kind: 'fsm', id: 'cycle', initial: 's0', states: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`s${i}`, { on: { next: `s${(i + 1) % 5}` } }])) }
const members = Array.from({ length: 16 }, (_, i) => `m${i}`)
const config = {
	kind: 'composition',
	id: 'wide',
	defs: { cycle },
	members: Object.fromEntries(members.map(m => [m, 'cycle'])),
	events: Object.fromEntries(members.map(m => [m, [{ member: m, event: 'next' }]])),
	assertions: {
		reaches: { kind: 'reachability', assert: { kind: 'state', member: 'm9', is: 's4' } },
	},
}
const before = define(config)
const same = define(config)
const after = define({ ...config, defs: { cycle, edited: { ...cycle, id: 'edited', states: { ...cycle.states, s3: { on: { next: 's0' } } } } }, members: { ...config.members, m9: 'edited' } })
for (const d of [before, same, after])
	assertValidDefinition(d)
const plan = generateTestPlan(before, { coverage: { kind: 'groups' }, compact: true })
const cases = [
	['same', () => compareBehavior(before, same), 'same'],
	['changed', () => compareBehavior(before, after), 'different'],
	['limited', () => compareBehavior(before, same, { analysis: { maxSnapshots: 10 } }), 'incomplete'],
	['assertions', () => compareAssertions(before, after), 'complete'],
	['impact', () => analyzeTestPlanImpact(before, after, plan), 'complete'],
]
for (const [name, run, status] of cases) {
	const report = run()
	assert.equal(report.status, status)
	const times = []
	for (let i = 0; i < 5; i++) {
		const start = performance.now()
		run()
		times.push(performance.now() - start)
	}
	process.stdout.write(`${JSON.stringify({ name, medianMs: times.sort((a, b) => a - b)[2], report })}\n`)
}
