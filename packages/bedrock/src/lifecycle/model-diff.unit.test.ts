import type { LifecycleConfig } from './config'
import type { ValidLifecycleDefinition } from './model-definition'
import type { BehaviorDiff, LifecycleDiffOptions } from './model-diff'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { analyzeTestPlanImpact, assertValidLifecycle, compareLifecycleAssertions, compareLifecycleBehavior, defineLifecycle, generateTestPlan, getEnabledEvents, getInitialState, transition } from './index'

function valid(config: LifecycleConfig): ValidLifecycleDefinition {
	const d = defineLifecycle(config)
	assertValidLifecycle(d)
	return d
}

const attempt = {
	kind: 'fsm',
	id: 'attempt',
	initial: 'running',
	states: {
		running: { on: { cancel: 'cancelled', finish: 'completed' } },
		cancelled: { on: { stale: 'cancelled' } },
		completed: { type: 'final' },
	},
	emits: { completed: { target: 'completed' } },
	assertions: { stable: { kind: 'transition', event: 'stale', assert: { kind: 'unchanged' } } },
} as const satisfies LifecycleConfig
const bit = { kind: 'fsm', id: 'bit', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } }, emits: { pulse: { event: 'flip' } } } as const
const root = {
	kind: 'composition',
	id: 'root',
	defs: { bit },
	members: { a: 'bit', b: 'bit', c: 'bit' },
	events: { a: [{ member: 'a', event: 'flip' }], b: [{ member: 'b', event: 'flip' }], c: [{ member: 'c', event: 'flip' }] },
} as const satisfies LifecycleConfig
function changedAttempt() {
	return valid({ ...attempt, states: { ...attempt.states, cancelled: { on: { stale: 'completed' } } } })
}
function witness(result: BehaviorDiff) {
	expect(result.status)
		.toBe('different')
	if (result.status !== 'different')
		throw new Error('Expected behavioral difference.')
	return result.witness
}
function replay(d: ValidLifecycleDefinition, events: readonly string[]) {
	let snapshot = getInitialState(d)
	let signals: readonly string[] = []
	for (const e of events) {
		const r = transition(d, snapshot, e)!
		snapshot = r.transition.target
		signals = r.signals
	}
	return { snapshot, enabled: getEnabledEvents(d, snapshot), signals }
}

describe('aligned behavioral diff', () => {
	it('reports shortest observable divergence, ordered fields and immutable evidence', () => {
		const a = valid(attempt)
		const b = changedAttempt()
		const result = compareLifecycleBehavior(a, b)
		expect(result)
			.toMatchObject({
				status: 'different',
				structuralChanged: true,
				interfaces: { events: { added: [], removed: [] }, signals: { added: [], removed: [] }, finalContractChanged: false },
				witness: {
					events: ['cancel', 'stale'],
					fields: ['snapshot', 'enabled', 'final', 'signals'],
					before: { snapshot: { attempt: 'cancelled' }, enabled: ['stale'], final: false, deadEnd: false },
					after: { snapshot: { attempt: 'completed' }, enabled: [], final: true, deadEnd: false },
					signals: { before: [], after: ['completed'] },
				},
			})
		const w = witness(result)
		expect(replay(a, w.events))
			.toEqual({ snapshot: w.before.snapshot, enabled: w.before.enabled, signals: w.signals!.before })
		expect(replay(b, w.events))
			.toEqual({ snapshot: w.after.snapshot, enabled: w.after.enabled, signals: w.signals!.after })
		for (const x of [result, result.interfaces, result.interfaces!.events, result.interfaces!.events.added, result.statistics, w, w.events, w.fields, w.before, w.after, w.signals]) {
			expect(Object.isFrozen(x))
				.toBe(true)
		}
		expect(JSON.parse(JSON.stringify(result)))
			.toEqual(result)
	})
	it('separates object order, annotations, internal declaration identities and assertion edits', () => {
		const a = valid(attempt)
		const b = valid({ ...attempt, states: { completed: attempt.states.completed, cancelled: attempt.states.cancelled, running: { on: { finish: 'completed', cancel: 'cancelled' } } } })
		expect(compareLifecycleBehavior(a, b))
			.toMatchObject({ status: 'same', structuralChanged: false })
		expect(compareLifecycleBehavior(a, valid({ ...attempt, assertions: {} })))
			.toMatchObject({ status: 'same', structuralChanged: true })
		const renamed = valid({ ...root, defs: { new: { ...bit, id: 'renamed' } }, members: { a: 'new', b: 'new', c: 'new' } })
		expect(compareLifecycleBehavior(valid(root), renamed))
			.toMatchObject({ status: 'same', structuralChanged: true })
		const meta = valid({ ...attempt, metadata: { version: 2 } })
		expect(compareLifecycleBehavior(a, meta))
			.toMatchObject({ status: 'same', structuralChanged: true })
		expect(compareLifecycleBehavior(a, a))
			.toMatchObject({ status: 'same', structuralChanged: false })
	})
	it('reports interface changes even for unreachable declared behavior', () => {
		const a = valid({ kind: 'fsm', id: 'idle', initial: 'idle', states: { idle: {}, dormant: {} } })
		const b = valid({ kind: 'fsm', id: 'idle', initial: 'idle', states: { idle: {}, dormant: { on: { reset: 'idle' } } }, emits: { reset: { event: 'reset' } } })
		expect(compareLifecycleBehavior(a, b))
			.toMatchObject({ status: 'same', structuralChanged: true, interfaces: { events: { added: ['reset'], removed: [] }, signals: { added: ['reset'], removed: [] } } })
		expect(compareLifecycleBehavior(b, a))
			.toMatchObject({ status: 'same', interfaces: { events: { added: [], removed: ['reset'] }, signals: { added: [], removed: ['reset'] } } })
	})
	it('represents initial, availability-only, signal-only and final/dead-end differences', () => {
		const a = valid(attempt)
		const added = valid({ ...attempt, states: { ...attempt.states, running: { on: { ...attempt.states.running.on, retry: 'running' } } } })
		expect(witness(compareLifecycleBehavior(a, added)))
			.toMatchObject({ events: [], fields: ['enabled'] })
		expect(witness(compareLifecycleBehavior(a, added)).signals)
			.toBeUndefined()
		const removed = valid({ ...attempt, emits: {}, states: { ...attempt.states, running: { on: { cancel: 'cancelled' } } } })
		expect(compareLifecycleBehavior(a, removed))
			.toMatchObject({ status: 'different', interfaces: { events: { removed: ['finish'] } }, witness: { events: [], fields: ['enabled'] } })
		const signal = valid({ ...attempt, emits: { completed: { event: 'cancel' } } })
		expect(witness(compareLifecycleBehavior(a, signal)))
			.toMatchObject({ events: ['cancel'], fields: ['signals'], signals: { before: [], after: ['completed'] } })
		const idle = valid({ kind: 'fsm', id: 'idle', initial: 'idle', states: { idle: {} } })
		const final = valid({ kind: 'fsm', id: 'idle', initial: 'idle', states: { idle: { type: 'final' } } })
		expect(compareLifecycleBehavior(idle, final))
			.toMatchObject({ status: 'different', interfaces: { finalContractChanged: true }, witness: { events: [], fields: ['final', 'deadEnd'], before: { deadEnd: true, final: false }, after: { final: true, deadEnd: false } } })
		const initial = valid({ ...attempt, initial: 'cancelled' })
		expect(witness(compareLifecycleBehavior(a, initial)))
			.toMatchObject({ events: [], fields: ['snapshot', 'enabled'] })
	})
	it('compares signal sequence and multiplicity, not only names or net state', () => {
		const leaf = { kind: 'fsm', id: 'leaf', initial: 's0', states: { s0: { on: { next: 's1' } }, s1: { on: { next: 's2' } }, s2: { type: 'final' } }, emits: { pulse: { event: 'next' }, first: { source: 's0', event: 'next' } } } as const
		const config = { kind: 'composition', id: 'root', defs: { leaf }, members: { task: 'leaf' }, events: { next: [{ member: 'task', event: 'next' }] }, routes: [{ from: { member: 'task', signal: 'first' }, to: [{ member: 'task', event: 'next' }] }], emits: { pulse: { member: 'task', signal: 'pulse' } } } as const satisfies LifecycleConfig
		const a = valid(config)
		const b = valid({ ...config, emits: { pulse: { member: 'task', signal: 'first' } } })
		expect(witness(compareLifecycleBehavior(a, b)))
			.toMatchObject({ events: ['next'], fields: ['signals'], signals: { before: ['pulse', 'pulse'], after: ['pulse'] } })
	})
	it('rejects implicit root and snapshot path renaming', () => {
		const a = valid(attempt)
		expect(compareLifecycleBehavior(a, valid({ ...attempt, id: 'other' })))
			.toMatchObject({ status: 'unaligned', reason: 'root-id' })
		const b = valid({ kind: 'composition', id: 'attempt', defs: { bit }, members: { attempt: 'bit' } })
		expect(compareLifecycleBehavior(a, b))
			.toMatchObject({ status: 'unaligned', reason: 'root-kind' })
		expect(compareLifecycleBehavior(valid(root), valid({ ...root, members: { a: 'bit', b: 'bit', d: 'bit' }, events: { a: root.events.a, b: root.events.b, d: [{ member: 'd', event: 'flip' }] } })))
			.toMatchObject({ status: 'unaligned', reason: 'snapshot-shape' })
		const nested = valid({ ...root, defs: { bit, nested: { kind: 'composition', id: 'nested', members: { leaf: 'bit' }, events: { flip: [{ member: 'leaf', event: 'flip' }] } } }, members: { ...root.members, a: 'nested' } })
		expect(compareLifecycleBehavior(valid(root), nested))
			.toMatchObject({ status: 'unaligned', reason: 'snapshot-shape' })
	})
	it('unions both partitions across added routes, moved event owners and final gates', () => {
		const a = valid(root)
		const b = valid({ ...root, routes: [{ from: { member: 'a', signal: 'pulse' }, to: [{ member: 'b', event: 'flip' }] }] })
		expect(witness(compareLifecycleBehavior(a, b)))
			.toMatchObject({ events: ['a'], after: { snapshot: { a: 'on', b: 'on', c: 'off' } } })
		const moved = valid({ ...root, events: { a: root.events.b, b: root.events.c, c: root.events.a } })
		expect(witness(compareLifecycleBehavior(a, moved)).events)
			.toEqual(['a'])
		const leaf = { kind: 'fsm', id: 'leaf', initial: 'idle', states: { idle: { on: { finish: 'done' } }, done: { type: 'final' } } } as const
		const gate = { kind: 'composition', id: 'root', defs: { leaf }, members: { a: 'leaf', b: 'leaf' }, events: { a: [{ member: 'a', event: 'finish' }], b: [{ member: 'b', event: 'finish' }] }, finalMembers: ['a'] } as const satisfies LifecycleConfig
		expect(witness(compareLifecycleBehavior(valid(gate), valid({ ...gate, finalMembers: ['b'] }))))
			.toMatchObject({ events: ['a'], fields: ['enabled', 'final'] })
	})
	it('compares all relevant scopes for shortest and lexical ties, never silently proves same at limits', () => {
		const a = valid(root)
		const leaf = { ...bit, id: 'changed', states: { ...bit.states, off: { on: { flip: 'off' } } } } as const
		const changed = valid({ ...root, defs: { bit, leaf }, members: { a: 'leaf', b: 'leaf', c: 'bit' } })
		expect(witness(compareLifecycleBehavior(a, changed)).events)
			.toEqual(['a'])
		expect(compareLifecycleBehavior(a, changed, { analysis: { maxSnapshots: 1 } }))
			.toMatchObject({ status: 'incomplete', reason: 'snapshots', knownDifference: { events: ['a'] } })
		const cycle = { kind: 'fsm', id: 'cycle', initial: 's0', states: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`s${i}`, { on: { next: `s${(i + 1) % 5}` } }])) } as const
		const members = Array.from({ length: 16 }, (_, i) => `m${i}`)
		const wide = { kind: 'composition', id: 'wide', defs: { cycle }, members: Object.fromEntries(members.map(m => [m, 'cycle'])), events: Object.fromEntries(members.map(m => [m, [{ member: m, event: 'next' }]])) } as const satisfies LifecycleConfig
		const d = valid(wide)
		const same = compareLifecycleBehavior(d, valid(wide))
		expect(same)
			.toMatchObject({ status: 'same', statistics: { exploredSnapshots: 80, exploredTransitions: 80 } })
		const edited = valid({ ...wide, defs: { cycle, changed: { ...cycle, id: 'changed', states: { ...cycle.states, s3: { on: { next: 's0' } } } } }, members: { ...wide.members, m9: 'changed' } })
		expect(witness(compareLifecycleBehavior(d, edited)).events)
			.toEqual(['m9', 'm9', 'm9', 'm9'])
	})
	it('shares deterministic caps and rejects forged definitions and invalid limit values', () => {
		const a = valid(attempt)
		const b = changedAttempt()
		for (const [key, reason] of [['maxWork', 'work'], ['maxSnapshots', 'snapshots'], ['maxTransitions', 'transitions']] as const) {
			expect(compareLifecycleBehavior(a, b, { analysis: { [key]: 0 } }))
				.toMatchObject({ status: 'incomplete', reason })
			for (const value of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
				expect(() => compareLifecycleBehavior(a, b, { analysis: { [key]: value } }))
					.toThrow(`Invalid diff analysis limit: ${key}`)
			}
		}
		const full = compareLifecycleBehavior(a, a)
		const cap = { maxWork: full.statistics.work, maxSnapshots: full.statistics.exploredSnapshots, maxTransitions: full.statistics.exploredTransitions }
		expect(compareLifecycleBehavior(a, a, { analysis: cap }))
			.toEqual(full)
		for (const [key, value] of Object.entries(cap)) {
			expect(compareLifecycleBehavior(a, a, { analysis: { ...cap, [key]: value - 1 } }))
				.toMatchObject({ status: 'incomplete' })
		}
		expect(() => compareLifecycleBehavior({ ...a }, b))
			.toThrow('Expected a valid definition')
		expect(() => compareLifecycleBehavior(a, { ...b }))
			.toThrow('Expected a valid definition')
	})
	it('selects the shortest witness across groups even if a later group wins the lexical tie', () => {
		const slow = { kind: 'fsm', id: 'slow', initial: 's0', states: { s0: { on: { next: 's1' } }, s1: { on: { next: 's2' } }, s2: { on: { next: 's0' } } } } as const
		const config = { kind: 'composition', id: 'root', defs: { slow, bit }, members: { a: 'slow', b: 'bit', c: 'bit' }, events: { z: [{ member: 'a', event: 'next' }], y: [{ member: 'b', event: 'flip' }], a: [{ member: 'c', event: 'flip' }] } } as const satisfies LifecycleConfig
		const d = valid(config)
		const edited = valid({ ...config, defs: { slow: { ...slow, states: { ...slow.states, s1: { on: { next: 's0' } } } }, bit: { ...bit, states: { ...bit.states, off: { on: { flip: 'off' } } } } } })
		expect(witness(compareLifecycleBehavior(d, edited)).events)
			.toEqual(['a'])
	})
	it('compares structural JSON arrays in order and distinguishes differing scalar annotations', () => {
		const a = valid({ ...attempt, metadata: { list: [1, 2], flag: true, nested: { a: 1, b: null } } })
		const equivalent = valid({ ...attempt, metadata: { nested: { b: null, a: 1 }, flag: true, list: [1, 2] } })
		expect(compareLifecycleBehavior(a, equivalent))
			.toMatchObject({ status: 'same', structuralChanged: false })
		for (const metadata of [{ list: [2, 1], flag: true, nested: { a: 1, b: null } }, { list: [1], flag: true, nested: { a: 1, b: null } }, { list: { 0: 1, 1: 2 }, flag: true, nested: { a: 1, b: null } }, { list: [1, 2], flag: false, nested: { a: 1, b: null } }, { list: [1, 2], flag: true, nested: { a: 1, c: null } }]) {
			expect(compareLifecycleBehavior(a, valid({ ...attempt, metadata })))
				.toMatchObject({ status: 'same', structuralChanged: true })
		}
	})
	it('charges work through the evaluator and report construction without losing a conclusive same result', () => {
		const a = valid(attempt)
		const b = valid(attempt)
		const plan = generateTestPlan(a, { includeDisabled: true, compact: true })
		for (const run of [(options: LifecycleDiffOptions) => compareLifecycleBehavior(a, b, options), (options: LifecycleDiffOptions) => compareLifecycleAssertions(a, b, options), (options: LifecycleDiffOptions) => analyzeTestPlanImpact(a, b, plan, options)]) {
			const full = run({})
			expect(['same', 'complete'])
				.toContain(full.status)
			const limit = full.statistics.work
			for (let maxWork = 0; maxWork < limit; maxWork++) {
				const partial = run({ analysis: { maxWork } })
				expect(partial.status)
					.toBe('incomplete')
				expect(partial.statistics.work)
					.toBeLessThanOrEqual(maxWork)
			}
			expect(run({ analysis: { maxWork: limit } }))
				.toEqual(full)
		}
	})

	it('matches independent shortest-witness oracles for state-dependent and synchronized models', () => {
		fc.assert(fc.property(fc.array(fc.integer({ min: -1, max: 3 }), { minLength: 12, maxLength: 12 }), fc.integer({ min: 0, max: 11 }), fc.integer({ min: -1, max: 3 }), (values, position, change) => {
			const next = [...values]
			next[position] = change
			const labels = ['s0', 's1', 's2', 's3']
			const events = ['a', 'b', 'c']
			const model = (v: number[]) => valid({ kind: 'fsm', id: 'table', initial: 's0', states: Object.fromEntries(labels.map((s, i) => [s, { on: Object.fromEntries(events.flatMap((e, j) => v[i * 3 + j]! < 0 ? [] : [[e, labels[v[i * 3 + j]!]!]])) }])) })
			const availability = (v: number[], i: number) => events.filter((_, j) => v[i * 3 + j]! >= 0)
				.join(',')
			let expected: string[] | undefined
			const paths = new Map<number, string[]>([[0, []]])
			if (availability(values, 0) !== availability(next, 0)) {
				expected = []
			}
			else {
				for (const [s, path] of paths) {
					for (const [j, event] of events.entries()) {
						const a = values[s * 3 + j]!
						const b = next[s * 3 + j]!
						if (a < 0)
							continue
						const prefix = [...path, event]
						if (a !== b || availability(values, a) !== availability(next, b)) {
							expected = prefix
							break
						}
						if (!paths.has(a))
							paths.set(a, prefix)
					}
					if (expected)
						break
				}
			}
			const result = compareLifecycleBehavior(model(values), model(next))
			expect(result.status)
				.toBe(expected === undefined ? 'same' : 'different')
			if (expected) {
				expect(witness(result).events)
					.toEqual(expected)
			}
		}), { seed: 20261201, numRuns: 180 })
		fc.assert(fc.property(fc.array(fc.integer({ min: 1, max: 15 }), { minLength: 1, maxLength: 6 }), fc.nat(), fc.integer({ min: 1, max: 15 }), (masks, n, newMask) => {
			const next = [...masks]
			next[n % masks.length] = newMask
			const names = ['a', 'b', 'c', 'd']
			const model = (m: number[]) => valid({ kind: 'composition', id: 'root', defs: { bit }, members: Object.fromEntries(names.map(s => [s, 'bit'])), events: Object.fromEntries(m.map((mask, j) => [String(j), names.flatMap((member, k) => mask & 1 << k ? [{ member, event: 'flip' }] : [])])) })
			const result = compareLifecycleBehavior(model(masks), model(next))
			const first = masks.findIndex((m, i) => m !== next[i])
			expect(result.status)
				.toBe(first < 0 ? 'same' : 'different')
			if (first >= 0) {
				expect(witness(result).events)
					.toEqual([String(first)])
			}
		}), { seed: 20261202, numRuns: 200 })
	})
})

describe('assertion diff', () => {
	it('separates expression identity, truth, applicability and witnesses', () => {
		const a = valid(attempt)
		const b = changedAttempt()
		const result = compareLifecycleAssertions(a, b)
		expect(result)
			.toMatchObject({ status: 'complete', changes: [{ path: ['assertions', 'stable'], expression: 'same', outcome: 'changed', before: { status: 'pass' }, after: { status: 'fail', witness: { events: ['cancel', 'stale'] } } }] })
		expect(Object.isFrozen(result.changes[0]))
			.toBe(true)
		const updated = valid({ ...attempt, assertions: { stable: { kind: 'reachability', assert: { kind: 'final' } }, added: { kind: 'invariant', assert: { kind: 'not', of: { kind: 'deadEnd' } } } } })
		expect(compareLifecycleAssertions(a, updated).changes.map(r => [r.path, r.expression, r.outcome]))
			.toEqual([[['assertions', 'added'], 'added', 'added'], [['assertions', 'stable'], 'changed', 'changed']])
		expect(compareLifecycleAssertions(updated, a).changes[0])
			.toMatchObject({ expression: 'removed', outcome: 'removed', after: null })
		expect(compareLifecycleAssertions(a, a).changes[0])
			.toMatchObject({ expression: 'same', outcome: 'same' })
		const guarded = { ...attempt, assertions: { stable: { kind: 'transition', event: 'stale', when: { kind: 'state', is: 'cancelled' }, assert: { kind: 'unchanged' } } } } as const satisfies LifecycleConfig
		const noMatch = valid({ ...guarded, states: { ...attempt.states, running: { on: { cancel: 'running', finish: 'completed' } } } })
		expect(compareLifecycleAssertions(valid(guarded), noMatch).changes[0])
			.toMatchObject({ expression: 'same', outcome: 'changed', before: { applicability: 'matched' }, after: { applicability: 'none' } })
	})
	it('uses declaration paths rather than inferred renames, even for unused declarations', () => {
		const nested = valid({ ...root, defs: { bit, attempt }, assertions: {} })
		const renamed = valid({ ...root, defs: { bit, moved: attempt } })
		const changes = compareLifecycleAssertions(nested, renamed).changes
		expect(changes.map(r => [r.path, r.expression]))
			.toEqual([[['defs', 'attempt', 'assertions', 'stable'], 'removed'], [['defs', 'moved', 'assertions', 'stable'], 'added']])
		expect(compareLifecycleAssertions(valid(root), valid(root)))
			.toMatchObject({ status: 'complete', changes: [], before: { status: 'pass' }, after: { status: 'pass' } })
	})
	it('shares both verification budgets and does not turn incomplete into same', () => {
		const a = valid(attempt)
		const full = compareLifecycleAssertions(a, a)
		expect(full.status)
			.toBe('complete')
		expect(full.statistics.exploredSnapshots)
			.toBe(full.before!.statistics.exploredSnapshots + full.after!.statistics.exploredSnapshots)
		const limited = compareLifecycleAssertions(a, a, { analysis: { maxSnapshots: full.before!.statistics.exploredSnapshots } })
		expect(limited)
			.toMatchObject({ status: 'incomplete', reason: 'snapshots', changes: [{ expression: 'same', outcome: 'unknown', before: { status: 'pass' }, after: { status: 'incomplete' } }] })
		expect(compareLifecycleAssertions(a, a, { analysis: { maxTransitions: 0 } }))
			.toMatchObject({ status: 'incomplete', reason: 'transitions', changes: [{ outcome: 'unknown' }] })
		expect(compareLifecycleAssertions(a, a, { analysis: { maxWork: 0 } }))
			.toMatchObject({ status: 'incomplete', reason: 'work', before: null, after: null, changes: [] })
		expect(full.statistics.work)
			.toBeGreaterThan(full.before!.statistics.work + full.after!.statistics.work)
	})
})

describe('test plan expectation impact', () => {
	it('finds changed expected steps and unchanged cases without claiming execution coverage', () => {
		const a = valid(attempt)
		const plan = generateTestPlan(a, { includeDisabled: true })
		const result = analyzeTestPlanImpact(a, changedAttempt(), plan)
		expect(result)
			.toMatchObject({ status: 'complete', priorPlanStatus: 'complete', unchanged: 9, notAnalyzed: 0, changed: [{ scope: 0, case: 4, step: 1, reason: 'step', expected: { event: 'stale', accepted: true, snapshot: { attempt: 'cancelled' } }, actual: { accepted: true, snapshot: { attempt: 'completed' }, signals: ['completed'] } }] })
		expect(Object.isFrozen(result.changed))
			.toBe(true)
		expect(Object.isFrozen(result.changed[0]))
			.toBe(true)
		expect(analyzeTestPlanImpact(a, valid(attempt), plan))
			.toMatchObject({ status: 'complete', unchanged: 10, changed: [], notAnalyzed: 0 })
		expect(JSON.parse(JSON.stringify(result)))
			.toEqual(result)
	})
	it('reports changed initial observation, removed disabled event and newly available negative probe', () => {
		const a = valid(attempt)
		const plan = generateTestPlan(a, { includeDisabled: true })
		const added = valid({ ...attempt, states: { ...attempt.states, running: { on: { ...attempt.states.running.on, retry: 'running' } } } })
		const all = analyzeTestPlanImpact(a, added, plan)
		expect(all.unchanged)
			.toBe(0)
		expect(all.changed)
			.toHaveLength(10)
		expect(all.changed.every(r => r.step === -1 && r.reason === 'initial'))
			.toBe(true)
		const leaf = { kind: 'fsm', id: 'leaf', initial: 'idle', states: { idle: {}, unused: { on: { probe: 'idle' } } } } as const
		const d = valid(leaf)
		const p = generateTestPlan(d, { includeDisabled: true })
		const removed = valid({ ...leaf, states: { idle: {}, unused: {} } })
		expect(analyzeTestPlanImpact(d, removed, p))
			.toMatchObject({ status: 'complete', unchanged: 1, changed: [{ step: 0, reason: 'event-removed', actual: null, expected: { event: 'probe', accepted: false } }] })
		const old = valid({ kind: 'fsm', id: 'leaf', initial: 'idle', states: { idle: { on: { run: 'next' } }, next: {}, dormant: { on: { probe: 'idle' } } } })
		const newModel = valid({ ...old.data, kind: 'fsm', states: { idle: { on: { run: 'next' } }, next: { on: { probe: 'idle' } }, dormant: { on: { probe: 'idle' } } } } as LifecycleConfig)
		expect(analyzeTestPlanImpact(old, newModel, generateTestPlan(old, { includeDisabled: true })).changed.some(r => r.step === 0 && r.reason === 'step'))
			.toBe(true)
	})
	it('requires genuine in-process plan provenance and reports unaligned or incomplete without inventing coverage', () => {
		const a = valid(attempt)
		const p = generateTestPlan(a)
		expect(() => analyzeTestPlanImpact(valid(attempt), a, p))
			.toThrow('Expected a test plan generated for the supplied definition.')
		expect(() => analyzeTestPlanImpact(a, a, { ...p }))
			.toThrow(TypeError)
		expect(() => analyzeTestPlanImpact(a, a, JSON.parse(JSON.stringify(p))))
			.toThrow(TypeError)
		expect(analyzeTestPlanImpact(a, valid({ ...attempt, id: 'renamed' }), p))
			.toMatchObject({ status: 'unaligned', reason: 'root-id', unchanged: 0, changed: [], notAnalyzed: p.planned.cases })
		for (const [key, reason] of [['maxWork', 'work'], ['maxSnapshots', 'snapshots'], ['maxTransitions', 'transitions']] as const) {
			const r = analyzeTestPlanImpact(a, a, p, { analysis: { [key]: 0 } })
			expect(r)
				.toMatchObject({ status: 'incomplete', reason })
			expect(r.unchanged + r.changed.length + r.notAnalyzed)
				.toBe(p.planned.cases)
		}
		const partial = generateTestPlan(a, { analysis: { maxCases: 2 } })
		expect(analyzeTestPlanImpact(a, a, partial))
			.toMatchObject({ status: 'complete', priorPlanStatus: 'incomplete', unchanged: 2, notAnalyzed: 0 })
		const options = { analysis: { maxSnapshots: 2 } } satisfies LifecycleDiffOptions
		expect(analyzeTestPlanImpact(a, a, p, options))
			.toMatchObject({ status: 'incomplete', unchanged: 1, notAnalyzed: p.planned.cases - 1 })
	})
})
