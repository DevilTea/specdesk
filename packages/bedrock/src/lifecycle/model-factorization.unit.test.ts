import type { CompositionConfig, FSMConfig, LifecycleConfig } from './config'
import type { LifecycleDefinition, ValidLifecycleDefinition } from './model-definition'
import type { LifecycleSnapshot } from './model-engine'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { assertValidLifecycle, defineLifecycle, defineWithStrategy } from './model-definition'
import { compareWitness } from './model-factorization'
import { getDeadEndStates, getEnabledEvents, getFinalStates, getInitialState, getReachableStateCount, getReachableStates, getReachableTransitions, isFinalState, transition } from './model-graph'
import { createLifecycleRuntime } from './model-runtime'

function valid<C extends LifecycleConfig>(d: LifecycleDefinition<C>): ValidLifecycleDefinition<C> {
	assertValidLifecycle(d)
	return d
}

const bit = {
	kind: 'fsm',
	id: 'bit',
	initial: 'off',
	states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } },
	emits: { pulse: { event: 'flip' } },
} as const satisfies FSMConfig

function independent(n: number, k = 2): CompositionConfig {
	const members = Array.from({ length: n }, (_, i) => String(i))
	return {
		kind: 'composition',
		id: 'root',
		defs: { cycle: { kind: 'fsm', id: 'cycle', initial: 's0', states: Object.fromEntries(Array.from({ length: k }, (_, i) => [`s${i}`, { on: { next: `s${(i + 1) % k}` } }])), emits: { pulse: { event: 'next' } } } },
		members: Object.fromEntries(members.map(m => [m, 'cycle'])),
		events: Object.fromEntries(members.map(m => [m, [{ member: m, event: 'next' }]])),
	}
}

const explicit = (input: unknown, options = {}) => defineWithStrategy(input, options, 'explicit')
const factorized = (input: unknown, options = {}) => defineWithStrategy(input, options, 'factorized')

function equivalent(config: LifecycleConfig) {
	const a = explicit(config)
	const b = factorized(config)
	expect(b.valid)
		.toBe(a.valid)
	// Includes the entire diagnostic payload, model/member paths, route
	// indices, partial trace, dead-end ordering, and shortest error witness.
	expect(b.diagnostics)
		.toEqual(a.diagnostics)
	if (!a.valid || !b.valid)
		return
	expect(b.data)
		.toEqual(a.data)
	expect(getInitialState(b))
		.toEqual(getInitialState(a))
	const states = [...getReachableStates(a)]
	expect(getReachableStateCount(b))
		.toBe(BigInt(states.length))
	expect([...getReachableStates(b)])
		.toEqual(states)
	expect([...getReachableTransitions(b)])
		.toEqual([...getReachableTransitions(a)])
	expect([...getFinalStates(b)])
		.toEqual([...getFinalStates(a)])
	expect([...getDeadEndStates(b)])
		.toEqual([...getDeadEndStates(a)])
	for (const snapshot of states) {
		expect(getEnabledEvents(b, snapshot))
			.toEqual(getEnabledEvents(a, snapshot))
		expect(isFinalState(b, snapshot))
			.toBe(isFinalState(a, snapshot))
		for (const event of getEnabledEvents(a, snapshot)) {
			expect(transition(b, snapshot, event))
				.toEqual(transition(a, snapshot, event))
		}
	}
	expect(b.statistics.maxMacrostepWork)
		.toBe(a.statistics.maxMacrostepWork)
	expect(b.statistics.verifiedModels)
		.toBe(a.statistics.verifiedModels)
}

describe('factorized behavioral verification', () => {
	it('retains the existing genuine-definition boundary and public API', () => {
		const config = independent(7, 5)
		const baseline = explicit(config, { validation: { maxSnapshots: 40 } })
		expect(baseline.valid)
			.toBe(false)
		expect(baseline.diagnostics.at(-1)?.severity)
			.toBe('incomplete')
		const d = valid(defineLifecycle(config, { validation: { maxSnapshots: 40 } }))
		expect(d.statistics)
			.toMatchObject({ status: 'complete', compiledModels: 2, verifiedModels: 2, materializedSnapshots: 40, exploredTransitions: 40 })
		expect(d.diagnostics)
			.toEqual([])
		const runtime = createLifecycleRuntime(d)
		const observed: unknown[] = []
		runtime.onTransition(r => observed.push(r.transition))
		runtime.send('3')
		expect(runtime.currentState)
			.toEqual({ 0: 's0', 1: 's0', 2: 's0', 3: 's1', 4: 's0', 5: 's0', 6: 's0' })
		expect(observed)
			.toHaveLength(1)
		expect(Object.isFrozen(runtime.currentState))
			.toBe(true)
		expect([...getDeadEndStates(d)])
			.toEqual([])
		expect([...getFinalStates(d)])
			.toEqual([])
		expect(() => assertValidLifecycle({ ...d }))
			.toThrow()
		runtime.destroy()
	})

	it('enumerates only requested prefixes of a huge logical product', () => {
		const d = valid(defineLifecycle(independent(16, 5)))
		expect(d.statistics.materializedSnapshots)
			.toBe(85)
		const states = getReachableStates(d)
		const iterator = states[Symbol.iterator]()
		const initial = getInitialState(d)
		expect(iterator.next().value)
			.toEqual(initial)
		// UTF-16 order: '0', '1', '10', '11', ...
		for (const event of Object.keys(initial)
			.sort()) {
			expect(iterator.next().value)
				.toEqual({ ...initial, [event]: 's1' })
		}
		iterator.return?.()
		expect(states[Symbol.iterator]()
			.next().value)
			.toEqual(initial)
		expect(getEnabledEvents(d, Object.fromEntries(Object.keys(initial)
			.map(k => [k, 's4']))))
			.toHaveLength(16)
		expect([...getFinalStates(d)])
			.toEqual([])
		expect([...getDeadEndStates(d)])
			.toEqual([])
	})

	it('rejects a shape-valid unreachable correlated pair', () => {
		const config = { ...independent(3), events: { sync: [{ member: '0', event: 'next' }, { member: '1', event: 'next' }], next: [{ member: '2', event: 'next' }] } }
		equivalent(config)
		const d = valid(factorized(config))
		expect(() => getEnabledEvents(d, { 0: 's0', 1: 's1', 2: 's0' }))
			.toThrow(expect.objectContaining({ code: 'UNREACHABLE_SNAPSHOT' }))
		expect(() => getEnabledEvents(d, { 0: 's0', 1: 'bad', 2: 's0' }))
			.toThrow(expect.objectContaining({ code: 'UNKNOWN_STATE' }))
		expect(() => getEnabledEvents(d, { 0: 's0', 1: 's1' }))
			.toThrow(expect.objectContaining({ code: 'INVALID_SNAPSHOT' }))
	})

	it('preserves exact diagnostics and dead-end product ordering', () => {
		const branch = { kind: 'fsm', id: 'branch', initial: 'idle', states: { idle: { on: { left: 'left', right: 'right' } }, left: {}, right: {} } } as const
		const config = {
			kind: 'composition',
			id: 'root',
			defs: { branch },
			members: { a: 'branch', b: 'branch' },
			events: { z: [{ member: 'a', event: 'left' }], a: [{ member: 'b', event: 'left' }], m: [{ member: 'a', event: 'right' }], n: [{ member: 'b', event: 'right' }] },
		} as const
		equivalent(config)
		const d = valid(factorized(config))
		expect([...getDeadEndStates(d)])
			.toHaveLength(4)
		expect(d.diagnostics.filter(x => x.path.length === 0 && x.code === 'DEAD_END_STATE'))
			.toHaveLength(4)
	})

	it('preserves optional skip, forwarding and original route indices', () => {
		const once = { kind: 'fsm', id: 'once', initial: 'idle', states: { idle: { on: { finish: 'done' } }, done: { type: 'final' } }, emits: { completed: { target: 'done' } } } as const
		const config = {
			kind: 'composition',
			id: 'root',
			defs: { bit, once },
			members: { source: 'bit', sink: 'once', other: 'once' },
			events: { pulse: [{ member: 'source', event: 'flip' }], finish: [{ member: 'sink', event: 'finish' }], other: [{ member: 'other', event: 'finish' }] },
			routes: [{ from: { member: 'other', signal: 'completed' }, to: [{ member: 'other', event: 'finish', optional: true }] }, { from: { member: 'source', signal: 'pulse' }, to: [{ member: 'sink', event: 'finish', optional: true }] }],
			emits: { forwarded: { member: 'source', signal: 'pulse' } },
		} as const
		equivalent(config)
		const d = valid(factorized(config))
		const result = transition(d, { source: 'off', sink: 'done', other: 'idle' }, 'pulse')!
		expect(result.signals)
			.toEqual(['forwarded'])
		expect(result.trace[1]?.skipped[0]?.routeIndex)
			.toBe(1)
		const required = { ...config, routes: [config.routes[0], { ...config.routes[1], to: [{ member: 'sink', event: 'finish' }] }] }
		equivalent(required)
		expect(factorized(required).diagnostics.at(-1)?.code)
			.toBe('ROUTE_EVENT_UNAVAILABLE')
	})

	it('selects the globally shortest, lexical error across different groups', () => {
		const config = {
			...independent(4),
			events: { z: [{ member: '0', event: 'next' }], a: [{ member: '2', event: 'next' }] },
			routes: [
				{ from: { member: '0', signal: 'pulse' }, to: [{ member: '1', event: 'next' }, { member: '1', event: 'next' }] },
				{ from: { member: '2', signal: 'pulse' }, to: [{ member: '3', event: 'next' }, { member: '3', event: 'next' }] },
			],
		} as const
		equivalent(config)
		expect(factorized(config).diagnostics.at(-1)?.counterexample?.events)
			.toEqual(['a'])
	})

	it('falls back for a final gate or entirely coupled event graph', () => {
		const done = { kind: 'fsm', id: 'done', initial: 'done', states: { done: { type: 'final' } } } as const
		const finalGate = { kind: 'composition', id: 'root', defs: { bit, done }, members: { a: 'bit', b: 'done' }, events: { flip: [{ member: 'a', event: 'flip' }] }, finalMembers: ['b'] } as const
		equivalent(finalGate)
		expect([...getReachableStates(valid(factorized(finalGate)))])
			.toHaveLength(1)
		const coupled = { ...independent(4), events: { all: Array.from({ length: 4 }, (_, i) => ({ member: String(i), event: 'next' })) } }
		equivalent(coupled)
		expect(factorized(coupled).statistics.materializedSnapshots)
			.toBe(defineLifecycle(coupled).statistics.materializedSnapshots)
	})

	it('shares all budgets across declarations and factors', () => {
		const config = independent(4)
		const result = valid(factorized(config))
		const { materializedSnapshots, exploredTransitions, dataNodes, work, maxMacrostepWork } = result.statistics
		const exact = { maxSnapshots: materializedSnapshots, maxTransitions: exploredTransitions, maxDataNodes: dataNodes, maxWork: work, maxMacrostepWork, maxDepth: 6 }
		expect(factorized(config, { validation: exact }).statistics)
			.toEqual(result.statistics)
		for (const [limit, value] of Object.entries(exact)) {
			const incomplete = factorized(config, { validation: { ...exact, [limit]: value - 1 } })
			expect(incomplete.valid)
				.toBe(false)
			expect(incomplete.statistics.status)
				.toBe('partial')
			expect(incomplete.diagnostics.at(-1)?.severity)
				.toBe('incomplete')
			expect(() => assertValidLifecycle(incomplete))
				.toThrow()
		}
	})

	it('does not bypass validation of unused or lexically resolved declarations', () => {
		const invalid = { kind: 'fsm', id: 'unused', initial: 'missing', states: { idle: {} } } as const
		const config = { ...independent(3), defs: { ...independent(3).defs, unused: invalid } }
		equivalent(config)
		expect(factorized(config).valid)
			.toBe(false)
		const lexical = {
			kind: 'composition',
			id: 'lexical',
			defs: {
				leaf: bit,
				shared: { kind: 'composition', id: 'shared', members: { member: 'leaf' }, events: { next: [{ member: 'member', event: 'flip' }] }, emits: { pulse: { member: 'member', signal: 'pulse' } } },
				wrapper: { kind: 'composition', id: 'wrapper', defs: { leaf: { kind: 'fsm', id: 'shadow', initial: 'idle', states: { idle: { on: { flip: 'idle' } } } } }, members: { local: 'leaf', inherited: 'shared' }, events: { local: [{ member: 'local', event: 'flip' }], inherited: [{ member: 'inherited', event: 'next' }] } },
			},
			members: { a: 'wrapper', b: 'shared' },
			events: { local: [{ member: 'a', event: 'local' }], inherited: [{ member: 'a', event: 'inherited' }], b: [{ member: 'b', event: 'next' }] },
		} as const
		equivalent(lexical)
	})

	it('accepts reserved and empty member/event keys without aliasing', () => {
		const keys = ['', '__proto__', 'constructor', '雪']
		const config = {
			kind: 'composition',
			id: 'root',
			defs: { bit },
			members: Object.fromEntries(keys.map(key => [key, 'bit'])),
			events: Object.fromEntries(keys.map(key => [key, [{ member: key, event: 'flip' }]])),
		} as const
		equivalent(config)
	})

	it('matches an independent bit-vector oracle, including BFS order, on generated public masks', () => {
		fc.assert(fc.property(fc.array(fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean()), { minLength: 1, maxLength: 6 })
			.filter(masks => masks.every(mask => mask.some(Boolean))), (masks) => {
			const members = ['a', 'b', 'c', 'd']
			const events = Object.fromEntries(masks.map((mask, i) => [String(i), members.flatMap((member, j) => mask[j] ? [{ member, event: 'flip' }] : [])]))
			const config = { kind: 'composition', id: 'root', defs: { bit }, members: Object.fromEntries(members.map(m => [m, 'bit'])), events } as const
			const d = valid(factorized(config))
			const reachable = new Set([0])
			for (const value of reachable) {
				for (const mask of masks)
					reachable.add(value ^ mask.reduce((n, active, i) => n | (active ? 1 << i : 0), 0))
			}
			const encode = (s: LifecycleSnapshot) => members.reduce((value, m, i) => value | (s[m] === 'on' ? 1 << i : 0), 0)
			expect([...getReachableStates(d)].map(encode))
				.toEqual([...reachable])
			equivalent(config)
		}), { seed: 20261201, numRuns: 200 })
	})

	it('matches full BFS on generated state-dependent, partially independent routes', () => {
		fc.assert(fc.property(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.integer({ min: 2, max: 4 }), (route, optional, reverse, duplicate, k) => {
			const c = independent(3, k)
			const routes = route ? [{ from: { member: '0', signal: 'pulse' }, to: [{ member: '1', event: 'next', optional }, ...(duplicate ? [{ member: '1', event: 'next' }] : [])] }] : []
			if (reverse)
				routes.push({ from: { member: '1', signal: 'pulse' }, to: [{ member: '0', event: 'next', optional }] })
			equivalent({ ...c, routes, emits: { pulse: { member: '0', signal: 'pulse' } } })
		}), { seed: 20261202, numRuns: 100 })
	})

	it('counts eager dead-end output against the candidate physical snapshot limit', () => {
		const branch = { kind: 'fsm', id: 'branch', initial: 'idle', states: { idle: { on: { left: 'left', right: 'right' } }, left: {}, right: {} } } as const
		const config = {
			kind: 'composition',
			id: 'root',
			defs: { branch },
			members: { a: 'branch', b: 'branch' },
			events: { al: [{ member: 'a', event: 'left' }], ar: [{ member: 'a', event: 'right' }], bl: [{ member: 'b', event: 'left' }], br: [{ member: 'b', event: 'right' }] },
		} as const
		const d = valid(factorized(config))
		// Three declaration entries, six factor entries and four eager
		// diagnostic snapshots. Logical root count is independently 9.
		expect(d.statistics.materializedSnapshots)
			.toBe(13)
		expect(getReachableStateCount(d))
			.toBe(9n)
		const partial = factorized(config, { validation: { maxSnapshots: 12 } })
		expect(partial.valid)
			.toBe(false)
		expect(partial.diagnostics.at(-1)?.severity)
			.toBe('incomplete')
		expect(partial.diagnostics.filter(x => x.path.length === 0 && x.code === 'DEAD_END_STATE'))
			.toEqual([])
	})

	it('matches full BFS on generated partial FSMs with availability-dependent routes', () => {
		const row = fc.tuple(fc.constantFrom(null, 's0', 's1', 's2'), fc.constantFrom(null, 's0', 's1', 's2'))
		fc.assert(fc.property(fc.tuple(row, row, row), fc.tuple(row, row, row), fc.boolean(), fc.boolean(), (a, b, optional, reverse) => {
			function model(id: string, table: typeof a): FSMConfig {
				const states = Object.fromEntries(table.map((r, i) => [`s${i}`, { on: Object.fromEntries(r.flatMap((t, j) => t === null ? [] : [[j ? 'y' : 'x', t]])) }]))
				states.s0!.on.x = 's1'
				return { kind: 'fsm', id, initial: 's0', states, emits: { pulse: { event: 'x' } } }
			}
			const events = Object.fromEntries(['a', 'b', 'c'].flatMap(member => ['x', 'y'].filter(e => e === 'x' || (member === 'a' ? a : b).some(r => r[1] !== null))
				.map(event => [member + event, [{ member, event }]])))
			const config: CompositionConfig = {
				kind: 'composition',
				id: 'root',
				defs: { a: model('a', a), b: model('b', b) },
				members: { a: 'a', b: 'b', c: 'b' },
				events,
				routes: [{ from: { member: 'a', signal: 'pulse' }, to: [{ member: 'b', event: 'x', optional }] }, ...(reverse ? [{ from: { member: 'b', signal: 'pulse' }, to: [{ member: 'a', event: 'x', optional }] }] : [])],
				emits: { pulse: { member: 'a', signal: 'pulse' } },
			}
			equivalent(config)
		}), { seed: 20261203, numRuns: 150 })
	})

	it('preserves repeated nested signal conflicts and their full failure frames', () => {
		const task = { kind: 'fsm', id: 'task', initial: 'a', states: { a: { on: { next: 'b' } }, b: { on: { next: 'done' } }, done: { type: 'final' } }, emits: { pulse: { event: 'next' } } } as const
		const config = {
			kind: 'composition',
			id: 'root',
			defs: { bit, task, chain: { kind: 'composition', id: 'chain', members: { task: 'task' }, events: { run: [{ member: 'task', event: 'next' }] }, routes: [{ from: { member: 'task', signal: 'pulse' }, to: [{ member: 'task', event: 'next', optional: true }] }], emits: { pulse: { member: 'task', signal: 'pulse' } } } },
			members: { chain: 'chain', sink: 'bit', other: 'bit' },
			events: { run: [{ member: 'chain', event: 'run' }], other: [{ member: 'other', event: 'flip' }] },
			routes: [{ from: { member: 'chain', signal: 'pulse' }, to: [{ member: 'sink', event: 'flip' }] }],
		} as const
		equivalent(config)
		const error = factorized(config).diagnostics.at(-1)
		expect(error?.code)
			.toBe('INPUT_CONFLICT')
		expect(error?.counterexample?.failure.related)
			.toHaveLength(2)
	})

	it('retains BFS witness order when the largest event precedes a smaller suffix', () => {
		const sequence = { kind: 'fsm', id: 'sequence', initial: 'idle', states: { idle: { on: { first: 'middle' } }, middle: { on: { second: 'done' } }, done: { type: 'final' } } } as const
		const config = {
			kind: 'composition',
			id: 'root',
			defs: { sequence },
			members: { a: 'sequence', b: 'sequence' },
			events: { 'z': [{ member: 'a', event: 'first' }], '': [{ member: 'a', event: 'second' }], 'm': [{ member: 'b', event: 'first' }], 'n': [{ member: 'b', event: 'second' }] },
		} as const
		equivalent(config)
		expect([...getReachableStates(valid(factorized(config)))].at(-1))
			.toEqual({ a: 'done', b: 'done' })
	})

	it('chooses explicit indices for small products and factors larger ones automatically', () => {
		const small = independent(8)
		const large = independent(9)
		const a = valid(defineLifecycle(small))
		const b = valid(defineLifecycle(large))
		expect(getReachableStateCount(a))
			.toBe(256n)
		expect(a.statistics.materializedSnapshots)
			.toBe(258)
		expect(getReachableStateCount(b))
			.toBe(512n)
		expect(b.statistics.materializedSnapshots)
			.toBe(20)
		expect(getInitialState(b))
			.toBe(transition(b, getInitialState(b), '0')?.transition.source)
		expect(Object.keys(b.statistics)).not.toContain('reachableSnapshots')
		expect(() => getReachableStateCount({ ...b }))
			.toThrow()
		expect([...getReachableStates(b)])
			.toEqual([...getReachableStates(valid(explicit(large)))])
	})

	it('reports cardinality beyond Number.MAX_SAFE_INTEGER without enumeration', () => {
		const d = valid(defineLifecycle(independent(24, 5)))
		expect(getReachableStateCount(d))
			.toBe(59604644775390625n)
		expect(d.statistics.materializedSnapshots)
			.toBe(125)
		const initial = getInitialState(d)
		const states = getReachableStates(d)
		const iterator = states[Symbol.iterator]()
		expect(iterator.next().value)
			.toEqual(initial)
		const runtime = createLifecycleRuntime(d)
		runtime.send('23')
		expect(runtime.currentState)
			.toMatchObject({ 23: 's1' })
		runtime.destroy()
	})

	it('keeps large dormant products explicit when there is no independent public behavior', () => {
		const wide = independent(16, 5)
		const frozen = { ...wide, events: {} }
		const one = { ...wide, events: { only: [{ member: '0', event: 'next' }] } }
		const two = { ...wide, events: { first: [{ member: '0', event: 'next' }], second: [{ member: '1', event: 'next' }] } }
		for (const [config, count] of [[frozen, 1], [one, 5], [two, 25]] as const) {
			const d = valid(defineLifecycle(config))
			expect(getReachableStateCount(d))
				.toBe(BigInt(count))
			expect(d.statistics.materializedSnapshots)
				.toBe(count + 5)
			expect(d.diagnostics)
				.toEqual(explicit(config).diagnostics)
		}
	})

	it.each([
		{ words: [['e', 'f', 'i'], ['h', 'g', 'b'], ['c', 'd', 'a']], offset: 28, expected: ['031', '220', '310', '130', '203'] },
		{ words: [['c', 'g', 'a'], ['h', 'e', 'b'], ['d', 'i', 'f']], offset: 10, expected: ['201', '111', '102', '300', '210'] },
	])('orders three independent predecessor trees by the complete shortest witness ($offset)', ({ words, offset, expected }) => {
		const keys = ['a', 'b', 'c']
		const sequence = {
			kind: 'fsm',
			id: 'sequence',
			initial: 's0',
			states: { s0: { on: { first: 's1' } }, s1: { on: { second: 's2' } }, s2: { on: { third: 's3' } }, s3: { type: 'final' } },
		} as const
		const config: CompositionConfig = {
			kind: 'composition',
			id: 'root',
			defs: { sequence },
			members: Object.fromEntries(keys.map(key => [key, 'sequence'])),
			events: Object.fromEntries(words.flatMap((word, i) => word.map((event, j) => [event, [{ member: keys[i]!, event: ['first', 'second', 'third'][j]! }]]))),
		}
		const d = valid(factorized(config))
		const alphabet = words.flatMap((word, i) => word.map((event, j) => ({ event, member: i, from: j })))
			.sort((a, b) => a.event < b.event ? -1 : 1)
		// Independent BFS: advance only the addressed chain at the matching
		// position. The two fixtures distinguish retaining only the first or last
		// event from retaining the largest event of the whole witness.
		const seen = new Set(['000'])
		for (const state of seen) {
			for (const { member, from } of alphabet) {
				if (Number(state[member]) !== from)
					continue
				const next = [...state]
				next[member] = String(from + 1)
				seen.add(next.join(''))
			}
		}
		const actual = [...getReachableStates(d)].map(s => keys.map(k => String(s[k])
			.slice(1))
			.join(''))
		expect(actual)
			.toEqual([...seen])
		expect(actual.slice(offset, offset + expected.length))
			.toEqual(expected)
		expect(getReachableStateCount(d))
			.toBe(64n)
	})

	it('selects shorter failures before lexically earlier longer witnesses', () => {
		const delayed = {
			kind: 'fsm',
			id: 'delayed',
			initial: 'idle',
			states: { idle: { on: { prepare: 'armed' } }, armed: { on: { trigger: 'done' } }, done: { type: 'final' } },
			emits: { pulse: { event: 'trigger' } },
		} as const
		const config: CompositionConfig = {
			kind: 'composition',
			id: 'root',
			defs: { bit, delayed },
			members: { a: 'delayed', b: 'bit', c: 'bit', d: 'bit' },
			events: { a: [{ member: 'a', event: 'prepare' }], b: [{ member: 'a', event: 'trigger' }], z: [{ member: 'c', event: 'flip' }] },
			routes: [
				{ from: { member: 'a', signal: 'pulse' }, to: [{ member: 'b', event: 'flip' }, { member: 'b', event: 'flip' }] },
				{ from: { member: 'c', signal: 'pulse' }, to: [{ member: 'd', event: 'flip' }, { member: 'd', event: 'flip' }] },
			],
		}
		equivalent(config)
		expect(factorized(config).diagnostics.at(-1)?.counterexample?.events)
			.toEqual(['z'])
		// Reorder the member keys: the shortest failure is now found first.
		// A later group's longer (but lexical-first) witness must not replace it.
		const reversed: CompositionConfig = {
			...config,
			members: { a: 'bit', b: 'bit', c: 'delayed', d: 'bit' },
			events: { a: [{ member: 'c', event: 'prepare' }], b: [{ member: 'c', event: 'trigger' }], z: [{ member: 'a', event: 'flip' }] },
			routes: [
				{ from: { member: 'c', signal: 'pulse' }, to: [{ member: 'd', event: 'flip' }, { member: 'd', event: 'flip' }] },
				{ from: { member: 'a', signal: 'pulse' }, to: [{ member: 'b', event: 'flip' }, { member: 'b', event: 'flip' }] },
			],
		}
		equivalent(reversed)
		expect(factorized(reversed).diagnostics.at(-1)?.counterexample?.events)
			.toEqual(['z'])
	})

	it('compares complete witness suffixes after shared prefixes', () => {
		expect(compareWitness(['a', 'z'], ['a', 'b']))
			.toBeGreaterThan(0)
		expect(compareWitness(['a', 'b'], ['a', 'z']))
			.toBeLessThan(0)
		expect(compareWitness(['a', 'z'], ['a', 'z']))
			.toBe(0)
		expect(compareWitness(['z'], ['a', 'a']))
			.toBeLessThan(0)
		expect(compareWitness(['a', 'a'], ['z']))
			.toBeGreaterThan(0)
	})
})
