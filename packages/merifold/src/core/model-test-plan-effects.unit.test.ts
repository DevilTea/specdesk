import type { CompositionConfig, Config, FSMConfig } from './config'
import type { ValidDefinition } from './model-definition'
import type { Snapshot } from './model-engine'
import type { TestPlan } from './model-test-plan'
import { readFileSync } from 'node:fs'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { analyzeTestPlanImpact, assertValidDefinition, define, generateTestPlan, getEnabledEvents, getInitialState, getObservables, transition } from './index'

function valid(config: Config): ValidDefinition {
	const d = define(config)
	assertValidDefinition(d)
	return d
}
const fixture = (name: string): Config => JSON.parse(readFileSync(new URL(`./fixtures/specdesk-lifecycle/${name}.json`, import.meta.url), 'utf8'))
const effects = { coverage: { kind: 'effects' } } as const
const paths = (p: TestPlan) => p.scopes.flatMap(s => s.cases.map(c => [...c.events, ...(c.disabled === undefined ? [] : [`!${c.disabled}`])].join(' ')))

/**
 * Independent oracle from the public graph API: BFS shortest lexical paths,
 * then one case per (event, receiving or changed member transitions).
 */
function oracle(d: ValidDefinition, receivers: (event: string) => readonly string[], includeDisabled = false) {
	const key = (s: unknown) => JSON.stringify(s)
	const state = (v: unknown) => typeof v === 'string' ? v : key(v)
	const start = getInitialState(d) as Snapshot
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
			const target = transition(d, s, event)!.transition.target as Snapshot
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
			for (const event of new Set(Object.keys((d.data as { events?: object }).events ?? {}))) {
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
function replayed(d: ValidDefinition, p: TestPlan) {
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
