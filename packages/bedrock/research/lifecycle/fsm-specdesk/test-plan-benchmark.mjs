import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
// eslint-disable-next-line antfu/no-import-dist -- measure the published package build
import { assertValidLifecycle as assertValidDefinition, defineLifecycle as define, generateTestPlan } from '../../../dist/lifecycle/index.mjs'

const cycle = {
	kind: 'fsm',
	id: 'cycle',
	initial: 's0',
	states: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`s${i}`, { on: { next: `s${(i + 1) % 5}` } }])),
}
const members = Array.from({ length: 16 }, (_, i) => `m${i}`)
const definition = define({
	kind: 'composition',
	id: 'wide',
	defs: { cycle },
	members: Object.fromEntries(members.map(m => [m, 'cycle'])),
	events: Object.fromEntries(members.map(m => [m, [{ member: m, event: 'next' }]])),
})
assertValidDefinition(definition)
const pairs = members.flatMap((a, i) => members.slice(i + 1)
	.map(b => [a, b]))
const cases = [
	['global-bounded', { analysis: { maxSnapshots: 100, maxTransitions: 200, maxCases: 201 } }, 'incomplete'],
	['groups', { coverage: { kind: 'groups' } }, 'complete'],
	['selected-pair', { coverage: { kind: 'groups', pairs: [['m0', 'm1']] }, compact: true }, 'complete'],
	['all-pairs', { coverage: { kind: 'groups', pairs } }, 'complete'],
	['all-pairs-compact', { coverage: { kind: 'groups', pairs }, compact: true }, 'complete'],
]
for (const [name, options, status] of cases) {
	const run = () => generateTestPlan(definition, options)
	const first = run()
	assert.equal(first.status, status)
	if (status === 'complete') {
		assert.deepEqual(first.denominators, { states: '152587890625', transitions: '2441406250000', disabled: '0' })
	}
	const times = []
	for (let i = 0; i < 5; i++) {
		const t = performance.now()
		run()
		times.push(performance.now() - t)
	}
	const bytes = Buffer.byteLength(JSON.stringify(first))
	process.stdout.write(`${JSON.stringify({ name, status, medianMs: times.sort((a, b) => a - b)[2], bytes, planned: first.planned, statistics: first.statistics, denominators: first.denominators })}\n`)
}
