import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
// eslint-disable-next-line antfu/no-import-dist -- measure the published package build
import { assertValidLifecycle as assertValidDefinition, defineLifecycle as define, getReachableStateCount, verifyLifecycleAssertions as verifyAssertions } from '../../../dist/lifecycle/index.mjs'

const cycle = {
	kind: 'fsm',
	id: 'cycle',
	initial: 's0',
	states: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`s${i}`, { on: { next: `s${(i + 1) % 5}` } }])),
}
const members = Array.from({ length: 16 }, (_, i) => `m${i}`)
const config = {
	kind: 'composition',
	id: 'wide',
	defs: { cycle },
	members: Object.fromEntries(members.map(m => [m, 'cycle'])),
	events: Object.fromEntries(members.map(m => [m, [{ member: m, event: 'next' }]])),
}
const state = (member, is) => ({ kind: 'state', member, is })
const cases = [
	['local-invariant', { kind: 'invariant', when: state('m0', 's4'), assert: { kind: 'enabled', event: 'm0' } }, {}, 'pass'],
	['named-isolation', { kind: 'transition', event: 'm0', when: state('m1', 's2'), assert: { kind: 'unchanged', member: 'm1' } }, {}, 'pass'],
	['all-event-isolation', { kind: 'transition', when: state('m1', 's2'), assert: { kind: 'any', of: [{ kind: 'unchanged', member: 'm1' }, state('m1', 's3')] } }, {}, 'pass'],
	['two-member-reachability', { kind: 'reachability', assert: { kind: 'all', of: [state('m0', 's4'), state('m1', 's3')] } }, {}, 'pass'],
	['global-dead-end-cap', { kind: 'invariant', assert: { kind: 'not', of: { kind: 'deadEnd' } } }, { analysis: { maxSnapshots: 100 } }, 'incomplete'],
]
for (const [name, assertion, options, status] of cases) {
	const d = define({ ...config, assertions: { test: assertion } })
	assertValidDefinition(d)
	const run = () => verifyAssertions(d, options)
	const first = run()
	assert.equal(first.status, status)
	const samples = []
	for (let i = 0; i < 5; i++) {
		const start = performance.now()
		for (let j = 0; j < 20; j++)
			run()
		samples.push((performance.now() - start) / 20)
	}
	process.stdout.write(`${JSON.stringify({ name, logicalRootCount: getReachableStateCount(d)
		.toString(), medianMs: samples.sort((a, b) => a - b)[2], report: first })}\n`)
}
