import type { LifecycleConfig } from './config'
import type { ValidLifecycleDefinition } from './model-definition'
import type { TestPlan, TestPlanOptions } from './model-test-plan'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { assertValidLifecycle, defineLifecycle, generateTestPlan, getEnabledEvents, getInitialState, getObservables, transition } from './index'

const leaf = {
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: { idle: { on: { run: 'done', stay: 'idle' } }, done: { type: 'final' }, unused: {} },
	emits: { finished: { event: 'run' } },
} as const satisfies LifecycleConfig
const bit = { kind: 'fsm', id: 'bit', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } as const
function valid(config: LifecycleConfig): ValidLifecycleDefinition {
	const d = defineLifecycle(config)
	assertValidLifecycle(d)
	return d
}
function independent(names: string[]) {
	return valid({ kind: 'composition', id: 'root', defs: { bit }, members: Object.fromEntries(names.map(n => [n, 'bit'])), events: Object.fromEntries(names.map(n => [n, [{ member: n, event: 'flip' }]])) })
}
function replay(d: ValidLifecycleDefinition, p: TestPlan) {
	const states = new Set<string>()
	const transitions = new Set<string>()
	const disabled = new Set<string>()
	let cases = 0
	for (const scope of p.scopes) {
		for (const c of scope.cases) {
			cases++
			let current = getInitialState(d)
			expect(p.initial)
				.toEqual({ snapshot: current, enabled: getEnabledEvents(d, current), observables: getObservables(d, current) })
			states.add(JSON.stringify(current))
			expect(c.steps.map(s => s.event))
				.toEqual([...c.events, ...(c.disabled === undefined ? [] : [c.disabled])])
			for (const step of c.steps) {
				const result = transition(d, current, step.event)
				const target = result?.transition.target ?? current
				expect(step)
					.toEqual({ event: step.event, source: current, snapshot: target, accepted: result !== undefined, signals: result?.signals ?? [], enabled: getEnabledEvents(d, target), observables: getObservables(d, target) })
				const key = JSON.stringify([current, step.event])
				;(result ? transitions : disabled).add(key)
				current = target
				states.add(JSON.stringify(current))
			}
		}
	}
	expect(p.planned)
		.toEqual({ states: states.size, transitions: transitions.size, disabled: disabled.size, cases })
}

describe('bounded model-based test plans', () => {
	it('includes initial, shortest legal edge witnesses, and distinct terminal negative probes', () => {
		const d = valid(leaf)
		const p = generateTestPlan(d, { includeDisabled: true })
		expect(p)
			.toMatchObject({
				formatVersion: 2,
				config: leaf,
				status: 'complete',
				coverage: { kind: 'global' },
				includeDisabled: true,
				compact: false,
				initial: { snapshot: { task: 'idle' }, enabled: ['run', 'stay'], observables: {} },
				denominators: { states: '2', transitions: '2', disabled: '2' },
				planned: { states: 2, transitions: 2, disabled: 2, cases: 5 },
				scopes: [{ kind: 'global', members: null, events: ['run', 'stay'], status: 'complete', denominators: { states: '2', transitions: '2', disabled: '2' } }],
			})
		expect(p.scopes[0]!.cases.map(c => [c.events, c.disabled]))
			.toEqual([
				[[], undefined],
				[['run'], undefined],
				[['stay'], undefined],
				[['run'], 'run'],
				[['run'], 'stay'],
			])
		expect(p.scopes[0]!.cases[1]!.steps)
			.toEqual([{ event: 'run', source: { task: 'idle' }, snapshot: { task: 'done' }, accepted: true, signals: ['finished'], enabled: [], observables: {} }])
		expect(p.scopes[0]!.cases[3]!.steps[1])
			.toEqual({ event: 'run', source: { task: 'done' }, snapshot: { task: 'done' }, accepted: false, signals: [], enabled: [], observables: {} })
		expect(JSON.parse(JSON.stringify(p)))
			.toEqual(p)
		expect(p.config)
			.toBe(d.data)
		for (const value of [p, p.coverage, p.limits, p.initial, p.denominators, p.planned, p.statistics, p.scopes, p.scopes[0], p.scopes[0]!.events, p.scopes[0]!.cases, p.scopes[0]!.cases[1], p.scopes[0]!.cases[1]!.events, p.scopes[0]!.cases[1]!.steps, p.scopes[0]!.cases[1]!.steps[0], p.scopes[0]!.cases[1]!.steps[0]!.snapshot]) {
			expect(Object.isFrozen(value))
				.toBe(true)
		}
		replay(d, p)
	})
	it('compacts only subsumed paths, retaining terminal probes and all planned coverage', () => {
		const d = valid(leaf)
		const p = generateTestPlan(d, { includeDisabled: true, compact: true })
		expect(p.planned)
			.toEqual({ states: 2, transitions: 2, disabled: 2, cases: 3 })
		expect(p.statistics.generatedCases)
			.toBe(5)
		expect(p.scopes[0]!.cases.map(c => [c.events, c.disabled]))
			.toEqual([[['stay'], undefined], [['run'], 'run'], [['run'], 'stay']])
		replay(d, p)
		const without = generateTestPlan(d, { compact: true })
		expect(without.planned)
			.toEqual({ states: 2, transitions: 2, disabled: 0, cases: 2 })
		expect(without.denominators.disabled)
			.toBe('2')
		replay(d, without)
		const idle = valid({ kind: 'fsm', id: 'idle', initial: 'idle', states: { idle: {} } })
		expect(generateTestPlan(idle, { compact: true }).scopes[0]!.cases)
			.toEqual([{ events: [], steps: [] }])
	})
	it('uses exact independent scopes and only caller-selected pairs', () => {
		const d = independent(['c', 'a', 'b'])
		const pairs: [string, string][] = [['c', 'a']]
		const p = generateTestPlan(d, { coverage: { kind: 'groups', pairs }, compact: true })
		expect(p.denominators)
			.toEqual({ states: '8', transitions: '24', disabled: '0' })
		expect(p.scopes.map(s => [s.kind, s.members, s.denominators]))
			.toEqual([
				['group', ['a'], { states: '2', transitions: '2', disabled: '0' }],
				['group', ['b'], { states: '2', transitions: '2', disabled: '0' }],
				['group', ['c'], { states: '2', transitions: '2', disabled: '0' }],
				['pair', ['a', 'c'], { states: '4', transitions: '8', disabled: '0' }],
			])
		expect(p.planned)
			.toEqual({ states: 5, transitions: 10, disabled: 0, cases: 8 })
		pairs[0]![0] = 'b'
		expect(p.coverage)
			.toEqual({ kind: 'groups', pairs: [['c', 'a']] })
		expect(Object.isFrozen(p.scopes[3]!.members))
			.toBe(true)
		replay(d, p)
		expect(generateTestPlan(d, { coverage: { kind: 'groups', pairs: [['a', 'c']] }, compact: true }).scopes)
			.toEqual(p.scopes)
	})
	it('includes complete routed dependency closure and dormant groups, rejects invalid pair selection', () => {
		const d = valid({ kind: 'composition', id: 'root', defs: { bit: { ...bit, emits: { pulse: { event: 'flip' } } } }, members: { a: 'bit', b: 'bit', c: 'bit', dormant: 'bit' }, events: { a: [{ member: 'a', event: 'flip' }], c: [{ member: 'c', event: 'flip' }] }, routes: [{ from: { member: 'a', signal: 'pulse' }, to: [{ member: 'b', event: 'flip' }] }] })
		const p = generateTestPlan(d, { coverage: { kind: 'groups', pairs: [['b', 'c']] }, includeDisabled: true })
		expect(p.scopes.map(s => [s.members, s.denominators.states, s.denominators.transitions]))
			.toEqual([
				[['a', 'b'], '2', '2'],
				[['c'], '2', '2'],
				[['dormant'], '1', '0'],
				[['a', 'b', 'c'], '4', '8'],
			])
		expect(p.denominators)
			.toEqual({ states: '4', transitions: '8', disabled: '0' })
		replay(d, p)
		for (const pairs of [[['a', 'b']], [['a', 'missing']], [['a', 'c'], ['c', 'b']], [['a', 'a']]]) {
			expect(() => generateTestPlan(d, { coverage: { kind: 'groups', pairs } } as unknown as TestPlanOptions))
				.toThrow(RangeError)
		}
		const gated = valid({ kind: 'composition', id: 'root', defs: { leaf }, members: { a: 'leaf', b: 'leaf' }, events: { run: [{ member: 'a', event: 'run' }] }, finalMembers: ['a'] })
		const single = generateTestPlan(gated, { coverage: { kind: 'groups' } })
		expect(single.coverage.kind)
			.toBe('groups')
		expect(single.scopes[0]!.kind)
			.toBe('global')
		expect(single.denominators)
			.toEqual({ states: '2', transitions: '1', disabled: '1' })
		expect(() => generateTestPlan(gated, { coverage: { kind: 'groups', pairs: [['a', 'b']] } }))
			.toThrow(RangeError)
	})
	it('retains known denominators after later selected scopes exhaust the shared ledger', () => {
		const d = independent(['a', 'b', 'c'])
		const p = generateTestPlan(d, { coverage: { kind: 'groups', pairs: [['a', 'b'], ['b', 'c']] }, analysis: { maxSnapshots: 6 }, compact: true })
		expect(p.status)
			.toBe('incomplete')
		expect(p.reason)
			.toBe('snapshots')
		expect(p.denominators)
			.toEqual({ states: '8', transitions: '24', disabled: '0' })
		expect(p.scopes.map(s => s.status))
			.toEqual(['complete', 'complete', 'complete', 'incomplete', 'not-started'])
		expect(p.scopes[4]!.denominators)
			.toEqual({ states: null, transitions: null, disabled: null })
		expect(p.scopes[4]!.planned)
			.toEqual({ states: 0, transitions: 0, disabled: 0, cases: 0 })
		replay(d, p)
	})
	it('does not equate planned or partial coverage with a completed graph', () => {
		const d = valid(leaf)
		for (const [key, reason] of [['maxWork', 'work'], ['maxSnapshots', 'snapshots'], ['maxTransitions', 'transitions'], ['maxCases', 'cases']] as const) {
			const p = generateTestPlan(d, { analysis: { [key]: 0 }, includeDisabled: true })
			expect(p.status)
				.toBe('incomplete')
			expect(p.reason)
				.toBe(reason)
			expect(p.denominators)
				.toEqual({ states: '2', transitions: null, disabled: null })
			replay(d, p)
		}
		const p = generateTestPlan(d, { includeDisabled: true, compact: true, analysis: { maxSnapshots: 1 } })
		expect(p.status)
			.toBe('incomplete')
		expect(p.planned)
			.toEqual({ states: 2, transitions: 1, disabled: 0, cases: 1 })
		replay(d, p)
		const full = generateTestPlan(d, { includeDisabled: true })
		const exact = { maxWork: full.statistics.work, maxSnapshots: full.statistics.exploredSnapshots, maxTransitions: full.statistics.exploredTransitions, maxCases: full.statistics.generatedCases }
		expect(generateTestPlan(d, { includeDisabled: true, analysis: exact }))
			.toMatchObject({ status: 'complete', scopes: full.scopes, planned: full.planned })
		for (const [key, n] of Object.entries(exact)) {
			const partial = generateTestPlan(d, { includeDisabled: true, analysis: { ...exact, [key]: n - 1 } })
			expect(partial.status)
				.toBe('incomplete')
			replay(d, partial)
		}
	})
	it('rejects invalid options and forged definitions', () => {
		const d = valid(leaf)
		for (const key of ['maxWork', 'maxSnapshots', 'maxTransitions', 'maxCases']) {
			for (const n of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
				expect(() => generateTestPlan(d, { analysis: { [key]: n } }))
					.toThrow(`Invalid test plan analysis limit: ${key}`)
			}
		}
		for (const o of [{ coverage: { kind: 'bad' } }, { compact: 1 }, { includeDisabled: 'yes' }, { coverage: { kind: 'groups', pairs: 'ab' } }, { coverage: { kind: 'groups', pairs: ['ab'] } }, { coverage: { kind: 'groups', pairs: [[1, 'a']] } }]) {
			expect(() => generateTestPlan(d, o as TestPlanOptions))
				.toThrow(TypeError)
		}
		expect(() => generateTestPlan({ ...d }))
			.toThrow('Expected a valid definition')
	})
	it('keeps exact huge global denominators without enumerating the product', () => {
		const d = independent(Array.from({ length: 60 }, (_, i) => `m${i}`))
		const p = generateTestPlan(d, { coverage: { kind: 'groups' }, compact: true, analysis: { maxSnapshots: 120, maxTransitions: 120 } })
		expect(p.status)
			.toBe('complete')
		expect(p.denominators)
			.toEqual({ states: '1152921504606846976', transitions: '69175290276410818560', disabled: '0' })
		expect(p.planned)
			.toEqual({ states: 61, transitions: 120, disabled: 0, cases: 60 })
		expect(p.statistics)
			.toMatchObject({ exploredSnapshots: 120, exploredTransitions: 120, generatedCases: 180 })
	})

	it('checks independent application observations rather than using the engine as the implementation', () => {
		const d = independent(['a', 'b', 'c'])
		function run(p: TestPlan, fault: boolean) {
			for (const scope of p.scopes) {
				for (const c of scope.cases) {
					let mask = 0
					const actual = () => Object.fromEntries(['a', 'b', 'c'].map((name, i) => [name, mask & (1 << i) ? 'on' : 'off']))
					expect(actual())
						.toEqual(p.initial.snapshot)
					const events: string[] = []
					for (const step of c.steps) {
						events.push(step.event)
						mask ^= 1 << ['a', 'b', 'c'].indexOf(step.event)
						if (fault && step.event === 'b' && (mask & 1))
							mask ^= 4
						if (JSON.stringify(actual()) !== JSON.stringify(step.snapshot))
							return { events, expected: step.snapshot, actual: actual() }
						expect(step.enabled)
							.toEqual(['a', 'b', 'c'])
						expect(step.signals)
							.toEqual([])
						expect(step.accepted)
							.toBe(true)
					}
				}
			}
			return null
		}
		const isolated = generateTestPlan(d, { coverage: { kind: 'groups' } })
		const pairs = generateTestPlan(d, { coverage: { kind: 'groups', pairs: [['a', 'b']] } })
		expect(run(pairs, false))
			.toBeNull()
		expect(run(isolated, true))
			.toBeNull()
		expect(run(pairs, true))
			.toEqual({ events: ['a', 'b'], expected: { a: 'on', b: 'on', c: 'off' }, actual: { a: 'on', b: 'on', c: 'on' } })
	})
	it('uses verified routed signals and availability after a complete macrostep', () => {
		const task = { kind: 'fsm', id: 'leaf', initial: 'idle', states: { idle: { on: { run: 'done' } }, done: { type: 'final' } }, emits: { complete: { target: 'done' } } } as const
		const d = valid({ kind: 'composition', id: 'app', defs: { task }, members: { first: 'task', second: 'task' }, events: { start: [{ member: 'first', event: 'run' }] }, routes: [{ from: { member: 'first', signal: 'complete' }, to: [{ member: 'second', event: 'run' }] }], finalMembers: ['first', 'second'], emits: { complete: { final: true } } })
		const p = generateTestPlan(d, { includeDisabled: true })
		expect(p.scopes[0]!.cases[1]!.steps)
			.toEqual([{ event: 'start', accepted: true, source: { first: 'idle', second: 'idle' }, snapshot: { first: 'done', second: 'done' }, enabled: [], signals: ['complete'], observables: {} }])
		expect(p.denominators)
			.toEqual({ states: '2', transitions: '1', disabled: '1' })
		replay(d, p)
	})
	it('preserves empty and reserved literal event and member keys', () => {
		const d = valid({ kind: 'composition', id: 'root', defs: { bit }, members: Object.fromEntries([['', 'bit'], ['__proto__', 'bit'], ['constructor', 'bit']]), events: Object.fromEntries([['', [{ member: '', event: 'flip' }]], ['__proto__', [{ member: '__proto__', event: 'flip' }]], ['constructor', [{ member: 'constructor', event: 'flip' }]]]) })
		const p = generateTestPlan(d, { coverage: { kind: 'groups', pairs: [['', '__proto__']] } })
		expect(p.denominators)
			.toEqual({ states: '8', transitions: '24', disabled: '0' })
		expect(p.scopes[3]!.members)
			.toEqual(['', '__proto__'])
		replay(d, p)
	})
	it('validates work exhaustion at each phase and preserves emitted evidence', () => {
		const d = independent(['a', 'b'])
		const options = { coverage: { kind: 'groups', pairs: [['a', 'b']] }, compact: true, includeDisabled: true } as const
		const full = generateTestPlan(d, options)
		for (const maxWork of [0, 1, 20, 50, 100, 200, full.statistics.work - 1, full.statistics.work]) {
			const p = generateTestPlan(d, { ...options, analysis: { maxWork } })
			expect(p.status)
				.toBe(maxWork < full.statistics.work ? 'incomplete' : 'complete')
			expect(p.statistics.work)
				.toBeLessThanOrEqual(maxWork)
			replay(d, p)
		}
	})

	it('matches an independent finite bit-vector oracle and preserves compacted coverage', () => {
		fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 15 }), { minLength: 1, maxLength: 5 }), (masks) => {
			const names = ['a', 'b', 'c', 'd']
			const d = valid({ kind: 'composition', id: 'bits', defs: { bit }, members: Object.fromEntries(names.map(n => [n, 'bit'])), events: Object.fromEntries(masks.map((mask, i) => [String(i), names.flatMap((member, j) => mask & (1 << j) ? [{ member, event: 'flip' }] : [])])) })
			const paths = new Map<number, string[]>([[0, []]])
			const witnesses: string[][] = [[]]
			for (const [value, prefix] of paths) {
				for (const [i, mask] of masks.entries()) {
					const next = value ^ mask
					const events = [...prefix, String(i)]
					witnesses.push(events)
					if (!paths.has(next))
						paths.set(next, events)
				}
			}
			const full = generateTestPlan(d)
			const groups = generateTestPlan(d, { coverage: { kind: 'groups' }, compact: true })
			const compact = generateTestPlan(d, { compact: true })
			expect(full.status)
				.toBe('complete')
			expect(full.scopes[0]!.cases.map(c => c.events))
				.toEqual(witnesses)
			expect(full.denominators)
				.toEqual({ states: String(paths.size), transitions: String(paths.size * masks.length), disabled: '0' })
			expect(groups.denominators)
				.toEqual(full.denominators)
			expect(compact.planned.states)
				.toBe(full.planned.states)
			expect(compact.planned.transitions)
				.toBe(full.planned.transitions)
			replay(d, compact)
			replay(d, groups)
		}), { seed: 20261201, numRuns: 120 })
	})
})
