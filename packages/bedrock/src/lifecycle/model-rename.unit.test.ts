import type { CompositionConfig, FSMConfig, LifecycleConfig } from './config'
import type { DeepReadonly } from './model-definition'
import type { Rename, RenameResult } from './model-rename'
import { readFileSync } from 'node:fs'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { analyzeTestPlanImpact, assertValidLifecycle, compareLifecycleBehavior, defineLifecycle, generateTestPlan, renameLifecycleConfig } from './index'

/** 名稱會改變，所以為了測試好寫，結果只對照輸入的結構做型別檢查。 */
function renamed<C extends LifecycleConfig>(input: C, renames: readonly Rename[]) {
	const result = renameLifecycleConfig(input, renames)
	if (!result.ok)
		throw new Error(`Expected a successful rename: ${JSON.stringify(result.diagnostics)}`)
	return { ...result, config: result.config as DeepReadonly<C> }
}

function failed(result: RenameResult) {
	expect(result.ok)
		.toBe(false)
	if (result.ok)
		throw new Error('Expected a failed rename.')
	expect(result)
		.not
		.toHaveProperty('config')
	return result.diagnostics.map(d => ({ code: d.code, severity: d.severity, path: d.path, message: d.message }))
}

function deepFreeze<T>(value: T): T {
	if (typeof value === 'object' && value !== null) {
		for (const child of Object.values(value))
			deepFreeze(child)
		Object.freeze(value)
	}
	return value
}

const fixture = (name: string): LifecycleConfig => JSON.parse(readFileSync(new URL(`./fixtures/specdesk-lifecycle/${name}.json`, import.meta.url), 'utf8'))

const door = {
	kind: 'fsm',
	id: 'door',
	title: 'kept: open',
	initial: 'closed',
	states: {
		closed: { on: { open: 'open', knock: 'closed' }, note: 'closed' },
		open: { on: { close: 'closed', lock: 'locked' } },
		locked: { type: 'final' },
	},
	emits: { opened: { source: 'closed', event: 'open', target: 'open' }, shut: { target: 'closed' } },
	observables: { isOpen: { kind: 'state', is: 'open' } },
	assertions: {
		canOpen: { kind: 'reachability', assert: { kind: 'all', of: [{ kind: 'state', is: 'open' }, { kind: 'enabled', event: 'lock' }] } },
		opens: { kind: 'transition', event: 'open', when: { kind: 'state', is: 'closed' }, assert: { kind: 'signal', signal: 'opened' } },
	},
} as const satisfies FSMConfig

describe('renameConfig', () => {
	it('renames an FSM state and every lexical reference while preserving metadata and key order', () => {
		const result = renamed(door, [{ kind: 'state', from: 'open', to: 'ajar' }])
		expect(result.config)
			.toEqual({
				...door,
				states: {
					closed: { on: { open: 'ajar', knock: 'closed' }, note: 'closed' },
					ajar: { on: { close: 'closed', lock: 'locked' } },
					locked: { type: 'final' },
				},
				emits: { opened: { source: 'closed', event: 'open', target: 'ajar' }, shut: { target: 'closed' } },
				observables: { isOpen: { kind: 'state', is: 'ajar' } },
				assertions: {
					canOpen: { kind: 'reachability', assert: { kind: 'all', of: [{ kind: 'state', is: 'ajar' }, { kind: 'enabled', event: 'lock' }] } },
					opens: door.assertions.opens,
				},
			})
		// The event named `open` and metadata strings equal to `open` are not state references.
		expect(Object.keys(result.config.states))
			.toEqual(['closed', 'ajar', 'locked'])
		expect(result.changes)
			.toEqual([
				{ path: ['states', 'closed', 'on', 'open'], before: 'open', after: 'ajar' },
				{ path: ['states', 'ajar'], before: 'open', after: 'ajar' },
				{ path: ['emits', 'opened', 'target'], before: 'open', after: 'ajar' },
				{ path: ['observables', 'isOpen', 'is'], before: 'open', after: 'ajar' },
				{ path: ['assertions', 'canOpen', 'assert', 'of', '0', 'is'], before: 'open', after: 'ajar' },
			])
		expect(Object.isFrozen((result.config.states as Record<string, object>).ajar))
			.toBe(true)
		expect(Object.isFrozen(result.changes[0]!.path))
			.toBe(true)
		expect(JSON.parse(JSON.stringify(result)))
			.toEqual(result)
	})

	it('renames FSM events, signals and initial references', () => {
		const result = renamed(door, [
			{ kind: 'event', from: 'open', to: 'push' },
			{ kind: 'signal', from: 'opened', to: 'pushed' },
			{ kind: 'state', from: 'closed', to: 'shut' },
		])
		expect(result.config)
			.toMatchObject({
				initial: 'shut',
				states: { shut: { on: { push: 'open', knock: 'shut' }, note: 'closed' }, open: { on: { close: 'shut', lock: 'locked' } } },
				emits: { pushed: { source: 'shut', event: 'push', target: 'open' }, shut: { target: 'shut' } },
				assertions: { opens: { kind: 'transition', event: 'push', when: { kind: 'state', is: 'shut' }, assert: { kind: 'signal', signal: 'pushed' } } },
			})
		// The signal key `shut` is a different namespace from the state `closed` renamed to `shut`.
		expect(Object.keys(result.config.emits!))
			.toEqual(['pushed', 'shut'])
		assertValidLifecycle(defineLifecycle(result.config as LifecycleConfig))
	})

	const bit = {
		kind: 'fsm',
		id: 'bit',
		initial: 'off',
		states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } },
		emits: { pulse: { event: 'flip' } },
		observables: { lit: { kind: 'state', is: 'on' } },
		assertions: { pulses: { kind: 'transition', event: 'flip', assert: { kind: 'not', of: { kind: 'not', of: { kind: 'signal', signal: 'pulse' } } } } },
	} as const satisfies FSMConfig
	const panel = {
		kind: 'composition',
		id: 'panel',
		defs: { bit },
		members: { a: 'bit', b: 'bit' },
		events: { flip: [{ member: 'a', event: 'flip' }], both: [{ member: 'a', event: 'flip' }, { member: 'b', event: 'flip' }] },
		routes: [{ from: { member: 'a', signal: 'pulse' }, to: [{ member: 'b', event: 'flip', optional: true }] }],
		emits: { pulse: { member: 'b', signal: 'pulse' } },
		observables: { aLit: { kind: 'observable', member: 'a', name: 'lit' }, linked: { kind: 'implies', if: { kind: 'state', member: 'b', is: 'on' }, then: { kind: 'observable', member: 'a', name: 'lit' } } },
		assertions: {
			states: { kind: 'invariant', assert: { kind: 'any', of: [{ kind: 'state', member: 'a', is: 'on' }, { kind: 'state', member: 'b', is: 'off' }, { kind: 'enabled', member: 'b', event: 'flip' }, { kind: 'enabled', event: 'flip' }] } },
			quiet: { kind: 'transition', event: 'flip', assert: { kind: 'not', of: { kind: 'unchanged', member: 'b' } } },
		},
	} as const satisfies CompositionConfig

	it('follows member references into a shared declaration without touching same-named parent names', () => {
		const result = renamed(panel, [
			{ kind: 'event', path: ['defs', 'bit'], from: 'flip', to: 'toggle' },
			{ kind: 'state', path: ['defs', 'bit'], from: 'on', to: 'high' },
			{ kind: 'signal', path: ['defs', 'bit'], from: 'pulse', to: 'tick' },
			{ kind: 'observable', path: ['defs', 'bit'], from: 'lit', to: 'shining' },
		])
		expect(result.config)
			.toEqual({
				...panel,
				defs: {
					bit: {
						...bit,
						states: { off: { on: { toggle: 'high' } }, high: { on: { toggle: 'off' } } },
						emits: { tick: { event: 'toggle' } },
						observables: { shining: { kind: 'state', is: 'high' } },
						assertions: { pulses: { kind: 'transition', event: 'toggle', assert: { kind: 'not', of: { kind: 'not', of: { kind: 'signal', signal: 'tick' } } } } },
					},
				},
				// The parent's own public event `flip` and signal `pulse` keep their names.
				events: { flip: [{ member: 'a', event: 'toggle' }], both: [{ member: 'a', event: 'toggle' }, { member: 'b', event: 'toggle' }] },
				routes: [{ from: { member: 'a', signal: 'tick' }, to: [{ member: 'b', event: 'toggle', optional: true }] }],
				emits: { pulse: { member: 'b', signal: 'tick' } },
				observables: { aLit: { kind: 'observable', member: 'a', name: 'shining' }, linked: { kind: 'implies', if: { kind: 'state', member: 'b', is: 'high' }, then: { kind: 'observable', member: 'a', name: 'shining' } } },
				assertions: {
					states: { kind: 'invariant', assert: { kind: 'any', of: [{ kind: 'state', member: 'a', is: 'high' }, { kind: 'state', member: 'b', is: 'off' }, { kind: 'enabled', member: 'b', event: 'toggle' }, { kind: 'enabled', event: 'flip' }] } },
					quiet: panel.assertions.quiet,
				},
			})
		expect(result.changes.map(c => `${c.path.join('/')}: ${c.before} -> ${c.after}`))
			.toEqual([
				'defs/bit/states/off/on/toggle: flip -> toggle',
				'defs/bit/states/off/on/toggle: on -> high',
				'defs/bit/states/high: on -> high',
				'defs/bit/states/high/on/toggle: flip -> toggle',
				'defs/bit/emits/tick: pulse -> tick',
				'defs/bit/emits/tick/event: flip -> toggle',
				'defs/bit/observables/shining: lit -> shining',
				'defs/bit/observables/shining/is: on -> high',
				'defs/bit/assertions/pulses/event: flip -> toggle',
				'defs/bit/assertions/pulses/assert/of/of/signal: pulse -> tick',
				'events/flip/0/event: flip -> toggle',
				'events/both/0/event: flip -> toggle',
				'events/both/1/event: flip -> toggle',
				'routes/0/from/signal: pulse -> tick',
				'routes/0/to/0/event: flip -> toggle',
				'emits/pulse/signal: pulse -> tick',
				'observables/aLit/name: lit -> shining',
				'observables/linked/if/is: on -> high',
				'observables/linked/then/name: lit -> shining',
				'assertions/states/assert/of/0/is: on -> high',
				'assertions/states/assert/of/2/event: flip -> toggle',
			])
	})

	it('renames composition public events and signals without touching member references', () => {
		const result = renamed(panel, [{ kind: 'event', from: 'flip', to: 'flipA' }, { kind: 'signal', from: 'pulse', to: 'out' }])
		expect(result.config)
			.toEqual({
				...panel,
				events: { flipA: panel.events.flip, both: panel.events.both },
				emits: { out: panel.emits.pulse },
				assertions: {
					states: { kind: 'invariant', assert: { kind: 'any', of: [...panel.assertions.states.assert.of.slice(0, 3), { kind: 'enabled', event: 'flipA' }] } },
					quiet: { ...panel.assertions.quiet, event: 'flipA' },
				},
			})
	})

	it('renames members in every composition field', () => {
		const final = {
			kind: 'composition',
			id: 'pair',
			defs: { door },
			members: { front: 'door', back: 'door' },
			events: { open: [{ member: 'front', event: 'open' }] },
			routes: [{ from: { member: 'front', signal: 'opened' }, to: [{ member: 'back', event: 'open' }] }],
			emits: { opened: { member: 'front', signal: 'opened' }, done: { final: true } },
			finalMembers: ['front', 'back'],
			observables: { frontOpen: { kind: 'observable', member: 'front', name: 'isOpen' } },
			assertions: { still: { kind: 'transition', assert: { kind: 'all', of: [{ kind: 'unchanged', member: 'back' }, { kind: 'final', member: 'front' }, { kind: 'deadEnd', member: 'front' }] } } },
		} as const satisfies CompositionConfig
		const result = renamed(final, [{ kind: 'member', from: 'front', to: 'main' }, { kind: 'member', from: 'back', to: 'front' }])
		expect(result.config)
			.toEqual({
				...final,
				members: { main: 'door', front: 'door' },
				events: { open: [{ member: 'main', event: 'open' }] },
				routes: [{ from: { member: 'main', signal: 'opened' }, to: [{ member: 'front', event: 'open' }] }],
				emits: { opened: { member: 'main', signal: 'opened' }, done: { final: true } },
				finalMembers: ['main', 'front'],
				observables: { frontOpen: { kind: 'observable', member: 'main', name: 'isOpen' } },
				assertions: { still: { kind: 'transition', assert: { kind: 'all', of: [{ kind: 'unchanged', member: 'front' }, { kind: 'final', member: 'main' }, { kind: 'deadEnd', member: 'main' }] } } },
			})
		expect(result.changes.map(c => c.path.join('/')))
			.toEqual(['members/main', 'members/front', 'events/open/0/member', 'routes/0/from/member', 'routes/0/to/0/member', 'emits/opened/member', 'finalMembers/0', 'finalMembers/1', 'observables/frontOpen/member', 'assertions/still/assert/of/0/member', 'assertions/still/assert/of/1/member', 'assertions/still/assert/of/2/member'])
		assertValidLifecycle(defineLifecycle(result.config as LifecycleConfig))
	})

	it('only rewrites references that resolve to the renamed lexical declaration', () => {
		const inner = { ...bit, states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } }
		const shadowing = {
			kind: 'composition',
			id: 'outer',
			defs: {
				bit,
				group: { kind: 'composition', id: 'group', defs: { bit: inner }, members: { x: 'bit' }, events: { go: [{ member: 'x', event: 'flip' }] } },
			},
			members: { y: 'bit', g: 'group' },
			events: { go: [{ member: 'y', event: 'flip' }, { member: 'g', event: 'go' }] },
		} as const satisfies CompositionConfig
		const result = renamed(shadowing, [{ kind: 'event', path: ['defs', 'group', 'defs', 'bit'], from: 'flip', to: 'swap' }])
		expect(result.config.events)
			.toEqual(shadowing.events)
		expect(result.config.defs!.bit)
			.toEqual(bit)
		expect(result.config.defs!.group)
			.toEqual({ ...shadowing.defs.group, defs: { bit: { ...inner, states: { off: { on: { swap: 'on' } }, on: { on: { swap: 'off' } } }, emits: { pulse: { event: 'swap' } }, assertions: { pulses: { ...bit.assertions.pulses, event: 'swap' } } } }, events: { go: [{ member: 'x', event: 'swap' }] } })
	})

	it('applies renames simultaneously, so swaps succeed and reserved-looking keys stay own data', () => {
		const result = renamed(door, [{ kind: 'state', from: 'open', to: 'closed' }, { kind: 'state', from: 'closed', to: '__proto__' }])
		expect(Object.keys(result.config.states))
			.toEqual(['__proto__', 'closed', 'locked'])
		expect(Object.hasOwn(result.config.states, '__proto__'))
			.toBe(true)
		expect(result.config.initial)
			.toBe('__proto__')
		expect(result.config.states.closed)
			.toEqual({ on: { close: '__proto__', lock: 'locked' } })
		assertValidLifecycle(defineLifecycle(result.config as LifecycleConfig))
	})

	it('treats a rename to the same name as a no-op', () => {
		const result = renamed(door, [{ kind: 'state', from: 'open', to: 'open' }])
		expect(result.config)
			.toEqual(door)
		expect(result.changes)
			.toEqual([])
	})

	it('rejects invalid renames atomically with addressed diagnostics', () => {
		const error = (path: string[], message: string) => ({ code: 'INVALID_RENAME', severity: 'error', path, message })
		const collision = 'Renamed state collides with another state of the declaration.'
		expect(failed(renameLifecycleConfig(door, [{ kind: 'state', from: 'open', to: 'closed' }])))
			.toEqual([error(['renames', '0', 'to'], collision)])
		expect(failed(renameLifecycleConfig(door, [{ kind: 'state', from: 'open', to: 'x' }, { kind: 'state', from: 'closed', to: 'x' }])))
			.toEqual([error(['renames', '0', 'to'], collision), error(['renames', '1', 'to'], collision)])
		// Every colliding entry is reported exactly once.
		expect(failed(renameLifecycleConfig(door, [{ kind: 'state', from: 'open', to: 'x' }, { kind: 'state', from: 'closed', to: 'x' }, { kind: 'state', from: 'locked', to: 'x' }])))
			.toEqual([0, 1, 2].map(i => error(['renames', String(i), 'to'], collision)))
		expect(failed(renameLifecycleConfig(door, [{ kind: 'state', from: 'ghost', to: 'x' }, { kind: 'event', from: 'closed', to: 'x' }])))
			.toEqual([error(['renames', '0', 'from'], 'Unknown state of the declaration.'), error(['renames', '1', 'from'], 'Unknown event of the declaration.')])
		expect(failed(renameLifecycleConfig(door, [{ kind: 'state', from: 'open', to: 'a' }, { kind: 'state', from: 'open', to: 'b' }])))
			.toEqual([error(['renames', '1', 'from'], 'Duplicate rename of this state.')])
		expect(failed(renameLifecycleConfig(door, [{ kind: 'member', from: 'open', to: 'x' }])))
			.toEqual([error(['renames', '0', 'kind'], 'A fsm declaration has no member names.')])
		expect(failed(renameLifecycleConfig(panel, [{ kind: 'state', from: 'on', to: 'x' }])))
			.toEqual([error(['renames', '0', 'kind'], 'A composition declaration has no state names.')])
		expect(failed(renameLifecycleConfig(panel, [{ kind: 'state', path: ['defs', 'nope'], from: 'on', to: 'x' }])))
			.toEqual([error(['renames', '0', 'path'], 'Expected the path of a declared model.')])
		for (const malformed of [null, { kind: 'def', from: 'a', to: 'b' }, { kind: 'state', from: 'open' }, { kind: 'state', from: 'open', to: 1 }, { kind: 'state', from: 'open', to: 'x', extra: true }, { kind: 'state', path: 'states', from: 'open', to: 'x' }, { kind: 'state', path: [1], from: 'open', to: 'x' }, { kind: 'state', path: ['defs', 1], from: 'open', to: 'x' }, { kind: 'state', from: 1, to: 'x' }]) {
			expect(failed(renameLifecycleConfig(door, [malformed as never])))
				.toEqual([error(['renames', '0'], 'Expected { kind, path?, from, to } with a supported kind.')])
		}
		expect(failed(renameLifecycleConfig(door, 'open' as never)))
			.toEqual([error(['renames'], 'Expected an array of renames.')])
		// Renames are snapshotted like Config data before any field is read.
		let reads = 0
		const accessor = { kind: 'state', from: 'open', get to() {
			return reads++ === 0 ? 'x' : 'closed'
		} }
		const inherited = Object.assign(Object.create({ to: 'x' }), { kind: 'state', from: 'open' })
		const plain = 'Expected plain JSON-compatible rename data.'
		expect(failed(renameLifecycleConfig(door, [accessor as never])))
			.toEqual([error(['renames', '0', 'to'], plain)])
		expect(reads)
			.toBe(0)
		expect(failed(renameLifecycleConfig(door, [inherited])))
			.toEqual([error(['renames', '0'], plain)])
		expect(failed(renameLifecycleConfig(door, [{ kind: 'state', path: Array.from<string>({ length: 200_000 })
			.fill('defs'), from: 'open', to: 'x' }])))
			.toEqual([{ code: 'VALIDATION_BUDGET_EXCEEDED', severity: 'incomplete', path: ['renames', '0', 'path'], message: 'Configuration snapshot budget exhausted.' }])
	})

	it('reports configuration errors before considering renames', () => {
		expect(failed(renameLifecycleConfig({ ...door, initial: 'missing' }, [{ kind: 'state', from: 'open', to: 'x' }])))
			.toEqual([{ code: 'UNKNOWN_INITIAL_STATE', severity: 'error', path: ['initial'], message: 'Unknown initial state.' }])
		expect(failed(renameLifecycleConfig(() => door, [])))
			.toEqual([{ code: 'INVALID_DATA', severity: 'error', path: [], message: 'Expected inspectable JSON-compatible data.' }])
	})

	it('does not mutate its input and stays within the shared work budget', () => {
		const input = deepFreeze(structuredClone(panel))
		const renames = deepFreeze([{ kind: 'state', path: ['defs', 'bit'], from: 'on', to: 'high' }] as const)
		const result = renamed(input, renames)
		expect(input)
			.toEqual(panel)
		let work = 0
		while (!renameLifecycleConfig(panel, renames, { validation: { maxWork: work } }).ok)
			work++
		for (const cap of [0, Math.floor(work / 2), work - 1]) {
			expect(failed(renameLifecycleConfig(panel, renames, { validation: { maxWork: cap } })))
				.toEqual([{ code: 'VALIDATION_BUDGET_EXCEEDED', severity: 'incomplete', path: [], message: 'Engine work budget exhausted.' }])
		}
		// Each rename entry is charged: with the minimum work for a valid rename, many entries exhaust the budget.
		expect(failed(renameLifecycleConfig(panel, Array.from({ length: work }, () => null as never), { validation: { maxWork: work } })))
			.toEqual([{ code: 'VALIDATION_BUDGET_EXCEEDED', severity: 'incomplete', path: [], message: 'Engine work budget exhausted.' }])
		const minimal = renameLifecycleConfig(panel, renames, { validation: { maxWork: work } })
		expect(minimal)
			.toEqual(result)
		expect(minimal.ok && Object.isFrozen(minimal.config.kind === 'composition' && minimal.config.defs!.bit))
			.toBe(true)
		expect(() => renameLifecycleConfig(panel, renames, { validation: { maxWork: -1 } }))
			.toThrow(RangeError)
	})

	it('makes a rename-only revision compare as the same behavior (SpecDesk C2 fixture)', () => {
		const before = fixture('rename-before')
		const after = defineLifecycle(fixture('rename-after'))
		assertValidLifecycle(after)
		const original = defineLifecycle(before)
		assertValidLifecycle(original)
		// Baseline without the rename: the state name change is reported as behavior.
		expect(compareLifecycleBehavior(original, after).status)
			.toBe('different')
		const result = renamed(before, [{ kind: 'state', path: ['defs', 'mergeAttempt'], from: 'unknown', to: 'outcomePending' }])
		expect(result.changes.map(change => change.path.join('/')))
			.toContain('observables/outcomeUnknown/of/0/is')
		const aligned = defineLifecycle(result.config as LifecycleConfig)
		assertValidLifecycle(aligned)
		expect(compareLifecycleBehavior(aligned, after).status)
			.toBe('same')
		const plan = generateTestPlan(aligned, { compact: true })
		const impact = analyzeTestPlanImpact(aligned, after, plan)
		expect({ status: impact.status, unchanged: impact.unchanged, changed: impact.changed.length, notAnalyzed: impact.notAnalyzed })
			.toEqual({ status: 'complete', unchanged: 160, changed: 0, notAnalyzed: 0 })
	})

	it('renames every name of every declaration and restores the original (independent enumeration)', () => {
		const leaf = {
			kind: 'fsm',
			id: 'leaf',
			initial: 's0',
			states: { s0: { on: { go: 's1' } }, s1: { type: 'final' } },
			emits: { done: { target: 's1' } },
			observables: { at1: { kind: 'state', is: 's1' } },
			assertions: {
				own: { kind: 'invariant', assert: { kind: 'any', of: [{ kind: 'observable', name: 'at1' }, { kind: 'not', of: { kind: 'final' } }, { kind: 'deadEnd' }, { kind: 'enabled', event: 'go' }, { kind: 'state', is: 's0' }] } },
				fires: { kind: 'transition', event: 'go', assert: { kind: 'signal', signal: 'done' } },
			},
		} as const satisfies FSMConfig
		const nested = {
			kind: 'composition',
			id: 'root',
			defs: {
				leaf,
				// `x: 'leaf'` resolves to the outer declaration.
				inner: { kind: 'composition', id: 'inner', members: { x: 'leaf' }, events: { start: [{ member: 'x', event: 'go' }] }, emits: { fin: { member: 'x', signal: 'done' }, end: { final: true } }, finalMembers: ['x'], observables: { xAt: { kind: 'observable', member: 'x', name: 'at1' } }, assertions: { reach: { kind: 'reachability', assert: { kind: 'final', member: 'x' } } } },
				// `y: 'leaf'` resolves to the shadowing local declaration.
				local: { kind: 'composition', id: 'local', defs: { leaf: { kind: 'fsm', id: 'shadow', initial: 'q', states: { q: { on: { go: 'q' } } } } }, members: { y: 'leaf' }, events: { go: [{ member: 'y', event: 'go' }] } },
			},
			members: { a: 'inner', b: 'leaf', c: 'local' },
			events: { start: [{ member: 'a', event: 'start' }], poke: [{ member: 'c', event: 'go' }] },
			routes: [{ from: { member: 'a', signal: 'fin' }, to: [{ member: 'b', event: 'go', optional: true }] }],
			emits: { aDone: { member: 'a', signal: 'end' } },
			observables: { aX: { kind: 'observable', member: 'a', name: 'xAt' } },
			assertions: { step: { kind: 'transition', event: 'start', assert: { kind: 'all', of: [{ kind: 'unchanged', member: 'c' }, { kind: 'enabled', member: 'a', event: 'start' }, { kind: 'state', member: 'b', is: 's0' }] } } },
		} as const satisfies CompositionConfig
		/** Enumerates declared names from raw Config, independently of the compiler. */
		function declared(config: LifecycleConfig, path: string[] = []): Rename[] {
			const own = (kind: Rename['kind'], names: Iterable<string>) => [...new Set(names)].map(from => ({ kind, path, from, to: `${kind}|${path.join('/')}|${from}` }))
			const shared = [...own('signal', Object.keys(config.emits ?? {})), ...own('observable', Object.keys(config.observables ?? {}))]
			if (config.kind === 'fsm') {
				return [...own('state', Object.keys(config.states)), ...own('event', Object.values(config.states)
					.flatMap(s => Object.keys(s.on ?? {}))), ...shared]
			}
			return [...own('member', Object.keys(config.members)), ...own('event', Object.keys(config.events ?? {})), ...shared, ...Object.entries(config.defs ?? {})
				.flatMap(([key, def]) => declared(def, [...path, 'defs', key]))]
		}
		for (const config of [nested, fixture('rename-before'), fixture('rename-after'), fixture('member-before'), fixture('member-after')] as LifecycleConfig[]) {
			assertValidLifecycle(defineLifecycle(config))
			const renames = declared(config)
			const forward = renamed(config, renames)
			expect(forward.changes.length)
				.toBeGreaterThanOrEqual(renames.length)
			assertValidLifecycle(defineLifecycle(forward.config as LifecycleConfig))
			const back = renamed(forward.config as LifecycleConfig, renames.map(r => ({ ...r, from: r.to, to: r.from })))
			expect(back.config)
				.toEqual(config)
		}
	})

	it('round-trips arbitrary injective state renames and preserves every edge (independent edge list)', () => {
		const key = fc.oneof(fc.string({ maxLength: 4 }), fc.constantFrom('', '__proto__', 'constructor', 'toString'))
		const generated = fc.uniqueArray(key, { minLength: 1, maxLength: 6 })
			.chain(keys => fc.tuple(
				fc.constant(keys),
				fc.array(fc.uniqueArray(fc.tuple(key, fc.constantFrom(...keys)), { selector: ([event]) => event, maxLength: 4 }), { minLength: keys.length, maxLength: keys.length }),
				fc.constantFrom(...keys),
				fc.shuffledSubarray(keys, { minLength: keys.length, maxLength: keys.length }),
				fc.uniqueArray(fc.string({ maxLength: 3 }), { minLength: keys.length, maxLength: keys.length }),
				fc.boolean(),
			))
		fc.assert(fc.property(generated, ([keys, edges, initial, permutation, fresh, swap]) => {
			const config: FSMConfig = { kind: 'fsm', id: 'g', initial, states: Object.fromEntries(keys.map((k, i) => [k, { on: Object.fromEntries(edges[i]!) }])) }
			const target = swap ? permutation : fresh.map(name => `#${name}`)
			const map = new Map(keys.map((k, i) => [k, target[i]!]))
			const forward = renamed(config, keys.map(k => ({ kind: 'state', from: k, to: map.get(k)! })))
			expect(forward.config.initial)
				.toBe(map.get(initial))
			const expected = keys.flatMap((k, i) => edges[i]!.map(([event, to]) => JSON.stringify([map.get(k), event, map.get(to)])))
			const actual = Object.entries(forward.config.states)
				.flatMap(([k, s]) => Object.entries(s.on ?? {})
					.map(([event, to]) => JSON.stringify([k, event, to])))
			expect(actual.sort())
				.toEqual(expected.sort())
			const back = renamed(forward.config, keys.map(k => ({ kind: 'state', from: map.get(k)!, to: k })))
			// Content round-trips. Key order may not: JavaScript orders integer-like keys first in each step.
			expect(back.config)
				.toEqual(config)
		}), { seed: 20261202, numRuns: 300 })
	})
})
