import type { CompositionConfig, FSMConfig, LifecycleConfig } from './config'
import type { ValidLifecycleDefinition } from './model-definition'
import type { LifecycleSnapshot } from './model-engine'
import type { TestPlan } from './model-test-plan'
import { readFileSync } from 'node:fs'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { analyzeTestPlanImpact, assertValidLifecycle, defineLifecycle, generateTestPlan, getEnabledEvents, getInitialState, getObservables, transition } from './index'

function valid(config: LifecycleConfig): ValidLifecycleDefinition {
	const d = defineLifecycle(config)
	assertValidLifecycle(d)
	return d
}
const fixture = (name: string): LifecycleConfig => JSON.parse(readFileSync(new URL(`./fixtures/specdesk-lifecycle/${name}.json`, import.meta.url), 'utf8'))
const effects = { coverage: { kind: 'effects' } } as const
const paths = (p: TestPlan) => p.scopes.flatMap(s => s.cases.map(c => [...c.events, ...(c.disabled === undefined ? [] : [`!${c.disabled}`])].join(' ')))

/**
 * Independent oracle from the public graph API: BFS shortest lexical paths,
 * then one case per (event, receiving or changed member transitions).
 */
function oracle(d: ValidLifecycleDefinition, receivers: (event: string) => readonly string[], includeDisabled = false) {
	const config = d.data as LifecycleConfig
	const declared = config.kind === 'fsm'
		? Object.values(config.states)
				.flatMap(s => Object.keys(s.on ?? {}))
		: Object.keys(config.events ?? {})
	const key = (s: unknown) => JSON.stringify(s)
	const state = (v: unknown) => typeof v === 'string' ? v : key(v)
	const start = getInitialState(d) as LifecycleSnapshot
	const path = new Map<string, string[]>([[key(start), []]])
	const queue = [start]
	const chosen = new Map<string, string[]>()
	const offer = (signature: string, events: string[]) => {
		const best = chosen.get(signature)
		if (!best || events.length < best.length || (events.length === best.length && events.join('\0') < best.join('\0')))
			chosen.set(signature, events)
	}
	for (const s of queue) {
		const enabled = getEnabledEvents(d, s) as string[]
		for (const event of [...enabled].sort()) {
			const target = transition(d, s, event)!.transition.target as LifecycleSnapshot
			const members = new Set([...receivers(event), ...Object.keys(s)
				.filter(m => state(s[m]) !== state(target[m]))])
			offer(key([event, [...members].sort()
				.map(m => [m, state(s[m]), state(target[m])])]), [...path.get(key(s))!, event])
			if (!path.has(key(target))) {
				path.set(key(target), [...path.get(key(s))!, event])
				queue.push(target)
			}
		}
		if (includeDisabled) {
			for (const event of new Set(declared)) {
				if (!enabled.includes(event)) {
					offer(key(['!', event, [...receivers(event)].sort()
						.map(m => [m, state(s[m])])]), [...path.get(key(s))!, `!${event}`])
				}
			}
		}
	}
	return [...chosen.values()].map(events => events.join(' '))
		.sort()
}
/** Unique obligations over every step of the retained cases, from the public API. */
function replayed(d: ValidLifecycleDefinition, p: TestPlan) {
	const states = new Set<string>()
	const transitions = new Set<string>()
	const disabled = new Set<string>()
	const cases = p.scopes.flatMap(scope => scope.cases)
	for (const c of cases) {
		let current = getInitialState(d)
		states.add(JSON.stringify(current))
		for (const step of c.steps) {
			const result = transition(d, current, step.event)
			;(result ? transitions : disabled).add(JSON.stringify([current, step.event]))
			current = result?.transition.target ?? current
			states.add(JSON.stringify(current))
		}
	}
	return { states: states.size, transitions: transitions.size, disabled: disabled.size, cases: cases.length }
}
const routed = (config: CompositionConfig) => (event: string) => (config.events?.[event] ?? []).map(d => d.member)

const door = {
	kind: 'fsm',
	id: 'door',
	initial: 'closed',
	states: { closed: { on: { open: 'opened', knock: 'closed' } }, opened: { on: { close: 'closed', knock: 'opened' } } },
} as const satisfies FSMConfig
const relay = {
	kind: 'composition',
	id: 'relay',
	defs: {
		bit: { kind: 'fsm', id: 'bit', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } }, emits: { up: { target: 'on' } } },
	},
	members: { a: 'bit', b: 'bit' },
	events: { press: [{ member: 'a', event: 'flip' }], tap: [{ member: 'b', event: 'flip' }] },
	// Turning `a` on also flips `b`, so `press` has route-dependent effects.
	routes: [{ from: { member: 'a', signal: 'up' }, to: [{ member: 'b', event: 'flip' }] }],
} as const satisfies CompositionConfig

describe('effects test-plan coverage', () => {
	it('covers each FSM event effect once with the shortest path, including self-loops', () => {
		const d = valid(door)
		const p = generateTestPlan(d, effects)
		expect(p.coverage)
			.toEqual({ kind: 'effects' })
		expect(paths(p))
			.toEqual(['knock', 'open', 'open close', 'open knock'])
		expect(p.scopes.map(s => [s.kind, s.members, s.events, s.status]))
			.toEqual([['global', null, ['close', 'knock', 'open'], 'complete']])
		// Same reachable denominators as global coverage; obligations are counted over every retained step.
		expect(p.denominators)
			.toEqual(generateTestPlan(d).denominators)
		expect(p.planned)
			.toEqual({ states: 2, transitions: 4, disabled: 0, cases: 4 })
		expect(p.scopes[0]!.planned)
			.toEqual(p.planned)
		expect(JSON.parse(JSON.stringify(p)))
			.toEqual(p)
	})

	it('distinguishes routed effects of the same event and agrees with an independent oracle', () => {
		const d = valid(relay)
		const p = generateTestPlan(d, effects)
		expect(paths(p))
			.toEqual(['press', 'tap', 'press press', 'press tap', 'tap press'])
		expect([...paths(p)].sort())
			.toEqual(oracle(d, routed(relay)))
		for (const c of p.scopes[0]!.cases) {
			let current = getInitialState(d)
			for (const step of c.steps) {
				const result = transition(d, current, step.event)!
				expect(step)
					.toEqual({ event: step.event, source: current, accepted: true, snapshot: result.transition.target, enabled: getEnabledEvents(d, result.transition.target), observables: getObservables(d, result.transition.target), signals: result.signals })
				current = result.transition.target
			}
		}
	})

	it('keys nested composition members by their whole member snapshot', () => {
		const room = { kind: 'composition', id: 'room', members: { light: 'bit' }, events: { flip: [{ member: 'light', event: 'flip' }] } } as const satisfies CompositionConfig
		const house = {
			kind: 'composition',
			id: 'house',
			defs: { door, bit: relay.defs.bit, room },
			members: { door: 'door', room: 'room' },
			events: { open: [{ member: 'door', event: 'open' }], close: [{ member: 'door', event: 'close' }], toggle: [{ member: 'room', event: 'flip' }] },
		} as const satisfies CompositionConfig
		const d = valid(house)
		const p = generateTestPlan(d, effects)
		// The unchanged room is not part of open/close effects, whatever its state.
		expect(paths(p))
			.toEqual(['open', 'toggle', 'open close', 'toggle toggle'])
		expect([...paths(p)].sort())
			.toEqual(oracle(d, routed(house)))
	})

	it('adds one shortest negative probe per disabled event and receiver states', () => {
		const d = valid(door)
		const p = generateTestPlan(d, { ...effects, includeDisabled: true })
		expect(paths(p))
			.toEqual(['knock', 'open', '!close', 'open close', 'open knock', 'open !open'])
		expect(p.planned)
			.toEqual({ states: 2, transitions: 4, disabled: 2, cases: 6 })
		expect(p.planned)
			.toEqual(replayed(d, p))
		const r = valid(relay)
		const probes = generateTestPlan(r, { ...effects, includeDisabled: true })
		expect([...paths(probes)].sort())
			.toEqual(oracle(r, routed(relay), true))
		expect([...paths(p)].sort())
			.toEqual(oracle(d, () => ['door'], true))
	})

	it('keys effects by net member changes, not states touched within the macrostep', () => {
		const echo = {
			kind: 'composition',
			id: 'echo',
			defs: {
				ping: { kind: 'fsm', id: 'ping', initial: 's0', states: { s0: { on: { go: 's0' } } }, emits: { ping: { event: 'go' } } },
				bounce: { kind: 'fsm', id: 'bounce', initial: 'p', states: { p: { on: { flip: 'p1', mv: 'q' } }, p1: { on: { flip: 'p' } }, q: { on: { flip: 'q1' } }, q1: { on: { flip: 'q' } } }, emits: { up: { target: 'p1' }, up2: { target: 'q1' } } },
			},
			members: { a: 'ping', b: 'bounce' },
			events: { go: [{ member: 'a', event: 'go' }], mv: [{ member: 'b', event: 'mv' }] },
			routes: [{ from: { member: 'a', signal: 'ping' }, to: [{ member: 'b', event: 'flip' }] }, { from: { member: 'b', signal: 'up' }, to: [{ member: 'b', event: 'flip' }] }, { from: { member: 'b', signal: 'up2' }, to: [{ member: 'b', event: 'flip' }] }],
		} as const satisfies CompositionConfig
		// `go` flips b twice and returns it; from p and from q it is the same observable effect.
		expect(paths(generateTestPlan(valid(echo), effects)))
			.toEqual(['go', 'mv'])
	})

	it('compacts strict path prefixes without losing any effect', () => {
		const d = valid(door)
		const full = generateTestPlan(d, effects)
		const compact = generateTestPlan(d, { ...effects, compact: true })
		expect(paths(compact))
			.toEqual(['knock', 'open close', 'open knock'])
		expect(compact.statistics.generatedCases)
			.toBe(4)
		expect(compact.planned)
			.toEqual({ ...full.planned, cases: 3 })
		const probes = generateTestPlan(d, { ...effects, compact: true, includeDisabled: true })
		// Probes are terminal and always retained.
		expect(paths(probes))
			.toEqual(['knock', '!close', 'open close', 'open knock', 'open !open'])
		// As in global compaction, a legal case covered by a probe's legal prefix is redundant.
		const trap = valid({ kind: 'fsm', id: 'trap', initial: 's0', states: { s0: { on: { go: 's1', back: 's0' } }, s1: {} } })
		expect(paths(generateTestPlan(trap, { ...effects, includeDisabled: true })))
			.toEqual(['back', 'go', 'go !back', 'go !go'])
		const trapped = generateTestPlan(trap, { ...effects, includeDisabled: true, compact: true })
		expect(paths(trapped))
			.toEqual(['back', 'go !back', 'go !go'])
		expect(trapped.planned)
			.toEqual(replayed(trap, trapped))
		// Compaction marks each source path once: linear, charged work.
		const chain = valid({ kind: 'fsm', id: 'chain', initial: 's0', states: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`s${i}`, i < 200
			? { on: { [`e${String(i)
					.padStart(3, '0')}`]: `s${i + 1}` } }
			: {}])) })
		const long = generateTestPlan(chain, effects)
		const short = generateTestPlan(chain, { ...effects, compact: true })
		expect([long.planned.cases, short.planned.cases, short.statistics.work - long.statistics.work])
			.toEqual([200, 1, 200])
	})

	it('reduces the SpecDesk change-set plan to its 52 event effects', () => {
		const config = fixture('rename-before') as CompositionConfig
		const d = valid(config)
		const global = generateTestPlan(d, { compact: true })
		const p = generateTestPlan(d, effects)
		expect([global.planned.cases, p.planned.cases])
			.toEqual([160, 52])
		expect([...paths(p)].sort())
			.toEqual(oracle(d, routed(config)))
		expect(Math.max(...p.scopes[0]!.cases.map(c => c.events.length)))
			.toBe(10)
		// Retained cases exercise 54 distinct root edges, prefixes included, out of 187.
		expect([p.planned.transitions, p.denominators.transitions])
			.toEqual([54, '187'])
		const impact = analyzeTestPlanImpact(d, d, p)
		expect(impact)
			.toMatchObject({ status: 'complete', unchanged: 52, changed: [], notAnalyzed: 0 })
	})

	it('stops within every limit without inventing complete coverage', () => {
		const d = valid(relay)
		const full = generateTestPlan(d, { ...effects, includeDisabled: true, compact: true })
		for (let maxWork = 0; maxWork < full.statistics.work; maxWork++) {
			const partial = generateTestPlan(d, { ...effects, includeDisabled: true, compact: true, analysis: { maxWork } })
			expect(partial)
				.toMatchObject({ status: 'incomplete', reason: 'work' })
			expect(partial.scopes.every(scope => scope.status !== 'complete'))
				.toBe(true)
		}
		// Identical plan at the exact work used, apart from the recorded limit.
		expect(generateTestPlan(d, { ...effects, includeDisabled: true, compact: true, analysis: { maxWork: full.statistics.work } }))
			.toEqual({ ...full, limits: { ...full.limits, maxWork: full.statistics.work } })
		for (const [key, reason] of [['maxSnapshots', 'snapshots'], ['maxTransitions', 'transitions']] as const) {
			for (const cap of [0, 1, 3]) {
				const partial = generateTestPlan(d, { ...effects, includeDisabled: true, compact: true, analysis: { [key]: cap } })
				expect(partial)
					.toMatchObject({ status: 'incomplete', reason })
				expect(partial.planned)
					.toEqual(replayed(d, partial))
			}
		}
		for (const maxCases of [0, 1, 2, 4]) {
			const partial = generateTestPlan(d, { ...effects, includeDisabled: true, compact: true, analysis: { maxCases } })
			expect(partial)
				.toMatchObject({ status: 'incomplete', reason: 'cases' })
			// Partial plans stay replayable and their obligations match their own cases.
			expect(partial.planned)
				.toEqual(replayed(d, partial))
		}
	})

	it('yields no cases for a model without events and keeps rejecting unknown kinds', () => {
		const idle = valid({ kind: 'fsm', id: 'idle', initial: 'only', states: { only: {} } })
		expect(generateTestPlan(idle, effects))
			.toMatchObject({ status: 'complete', planned: { states: 0, transitions: 0, disabled: 0, cases: 0 } })
		expect(() => generateTestPlan(idle, { coverage: { kind: 'every' } as never }))
			.toThrow(new TypeError('Unknown test plan coverage kind.'))
	})

	it('matches the oracle on random routed and nested compositions (property)', () => {
		const machine = (id: string) => fc.uniqueArray(fc.constantFrom('u', 'v', 'w', 'x'), { minLength: 1, maxLength: 3 })
			.chain(states => fc.tuple(
				fc.constant(states),
				fc.array(fc.uniqueArray(fc.tuple(fc.constantFrom('a', 'b'), fc.constantFrom(...states)), { selector: ([event]) => event, maxLength: 2 }), { minLength: states.length, maxLength: states.length }),
				fc.constantFrom(...states),
			))
			.map(([states, edges, signalTarget]): FSMConfig => ({ kind: 'fsm', id, initial: states[0]!, states: Object.fromEntries(states.map((s, i) => [s, { on: Object.fromEntries(edges[i]!) }])), emits: { hit: { target: signalTarget } } }))
		const eventsOf = (m: FSMConfig) => [...new Set(Object.values(m.states)
			.flatMap(s => Object.keys(s.on ?? {})))]
		fc.assert(fc.property(machine('m1'), machine('m2'), fc.boolean(), fc.boolean(), fc.boolean(), (m1, m2, route, nested, includeDisabled) => {
			const inner: CompositionConfig = { kind: 'composition', id: 'inner', defs: { m2 }, members: { leaf: 'm2' }, events: Object.fromEntries(eventsOf(m2)
				.map(e => [e, [{ member: 'leaf', event: e }]])) }
			const second = nested ? inner : m2
			const config: CompositionConfig = {
				kind: 'composition',
				id: 'root',
				defs: { m1, second },
				members: { one: 'm1', two: 'second' },
				events: { ...Object.fromEntries(eventsOf(m1)
					.map(e => [`one.${e}`, [{ member: 'one', event: e }]])), ...Object.fromEntries(eventsOf(m2)
					.map(e => [`two.${e}`, [{ member: 'two', event: e }]])) },
				...(route && !nested && eventsOf(m2).length ? { routes: [{ from: { member: 'one', signal: 'hit' }, to: [{ member: 'two', event: eventsOf(m2)[0]!, optional: true }] }] } : {}),
			}
			const d = defineLifecycle(config)
			if (!d.valid)
				return
			for (const compact of [false, true]) {
				const p = generateTestPlan(d, { ...effects, includeDisabled, compact })
				if (!compact) {
					expect([...paths(p)].sort())
						.toEqual(oracle(d, routed(config), includeDisabled))
				}
				expect(p.planned)
					.toEqual(replayed(d, p))
			}
		}), { seed: 20261203, numRuns: 200 })
	})

	it('matches the oracle on random FSMs (property)', () => {
		const machine = fc.uniqueArray(fc.string({ minLength: 1, maxLength: 2 }), { minLength: 1, maxLength: 5 })
			.chain(states => fc.tuple(
				fc.constant(states),
				fc.array(fc.uniqueArray(fc.tuple(fc.constantFrom('a', 'b', 'c'), fc.constantFrom(...states)), { selector: ([event]) => event, maxLength: 3 }), { minLength: states.length, maxLength: states.length }),
			))
		fc.assert(fc.property(machine, ([states, edges]) => {
			const config: FSMConfig = { kind: 'fsm', id: 'm', initial: states[0]!, states: Object.fromEntries(states.map((s, i) => [s, { on: Object.fromEntries(edges[i]!) }])) }
			const d = valid(config)
			expect([...paths(generateTestPlan(d, effects))].sort())
				.toEqual(oracle(d, () => ['m']))
		}), { seed: 20261203, numRuns: 200 })
	})
})
