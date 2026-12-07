import type { CompositionConfig, FSMConfig, LifecycleConfig } from './config'
import type { ValidLifecycleDefinition } from './model-definition'
import type { BehaviorDiffOptions, TestPlanImpactOptions } from './model-diff'
import { readFileSync } from 'node:fs'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { analyzeTestPlanImpact, assertValidLifecycle, compareLifecycleBehavior, defineLifecycle, generateTestPlan } from './index'

function valid(config: LifecycleConfig): ValidLifecycleDefinition {
	const d = defineLifecycle(config)
	assertValidLifecycle(d)
	return d
}
const fixture = (name: string): LifecycleConfig => JSON.parse(readFileSync(new URL(`./fixtures/specdesk-lifecycle/${name}.json`, import.meta.url), 'utf8'))

const door = {
	kind: 'fsm',
	id: 'door',
	initial: 'closed',
	states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } },
	emits: { opened: { event: 'open' } },
	observables: { isOpen: { kind: 'state', is: 'opened' } },
} as const satisfies FSMConfig
const bit = {
	kind: 'fsm',
	id: 'bit',
	initial: 'off',
	states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } },
	emits: { pulse: { event: 'flip' } },
	observables: { lit: { kind: 'state', is: 'on' } },
} as const satisfies FSMConfig
const lock = {
	kind: 'fsm',
	id: 'lock',
	initial: 'locked',
	states: { locked: { on: { unlock: 'unlocked' } }, unlocked: {} },
} as const satisfies FSMConfig
const house = {
	kind: 'composition',
	id: 'house',
	defs: { door, bit, lock },
	members: { door: 'door' },
	events: { open: [{ member: 'door', event: 'open' }], close: [{ member: 'door', event: 'close' }] },
	emits: { opened: { member: 'door', signal: 'opened' } },
	observables: { doorOpen: { kind: 'observable', member: 'door', name: 'isOpen' } },
} as const satisfies CompositionConfig
/** Adds an independent member with its own event, signal and observable. */
const withLight = {
	...house,
	members: { door: 'door', light: 'bit' },
	events: { ...house.events, toggle: [{ member: 'light', event: 'flip' }] },
	emits: { ...house.emits, flash: { member: 'light', signal: 'pulse' } },
	observables: { ...house.observables, lit: { kind: 'observable', member: 'light', name: 'lit' } },
} as const satisfies CompositionConfig
/** Opening also needs a one-shot lock, so a second open is impossible. */
const withLock = {
	...house,
	members: { door: 'door', lock: 'lock' },
	events: { ...house.events, open: [{ member: 'door', event: 'open' }, { member: 'lock', event: 'unlock' }] },
} as const satisfies CompositionConfig
/** An existing event also drives the new member and its newly exported signal. */
const withEcho = {
	...withLight,
	events: { ...withLight.events, open: [{ member: 'door', event: 'open' }, { member: 'light', event: 'flip' }] },
} as const satisfies CompositionConfig
/** Each open advances a hidden two-step counter; the third open is impossible. */
const counter = { kind: 'fsm', id: 'counter', initial: 'zero', states: { zero: { on: { tick: 'one' } }, one: { on: { tick: 'two' } }, two: {} } } as const satisfies FSMConfig
const withCounter = {
	...house,
	defs: { ...house.defs, counter },
	members: { door: 'door', count: 'counter' },
	events: { ...house.events, open: [{ member: 'door', event: 'open' }, { member: 'count', event: 'tick' }] },
} as const satisfies CompositionConfig
const project = { alignment: 'project' } as const

describe('projected behavior alignment', () => {
	it('keeps exact alignment as the default and accepts an added member under projection', () => {
		const before = valid(house)
		const after = valid(withLight)
		expect(compareLifecycleBehavior(before, after))
			.toMatchObject({ alignment: 'exact', status: 'unaligned', reason: 'snapshot-shape' })
		const result = compareLifecycleBehavior(before, after, project)
		expect(result)
			.toMatchObject({ projection: 'full', alignment: 'project', status: 'same', structuralChanged: true })
		expect(result.interfaces)
			.toEqual({ events: { added: ['toggle'], removed: [] }, signals: { added: ['flash'], removed: [] }, observables: { added: ['lit'], removed: [] }, finalContractChanged: false })
		// Hidden effects of existing events on the added member are not differences.
		expect(compareLifecycleBehavior(before, valid(withEcho), project).status)
			.toBe('same')
		expect(JSON.parse(JSON.stringify(result)))
			.toEqual(result)
	})

	it('reports the shortest projected difference when an added member gates an existing event', () => {
		const result = compareLifecycleBehavior(valid(house), valid(withLock), project)
		expect(result)
			.toMatchObject({ status: 'different' })
		if (result.status !== 'different')
			return
		expect(result.witness)
			.toEqual({
				events: ['open', 'close'],
				before: { snapshot: { door: 'closed' }, enabled: ['open'], observables: { doorOpen: false }, final: false, deadEnd: false },
				// The projected observation omits the added lock member.
				after: { snapshot: { door: 'closed' }, enabled: [], observables: { doorOpen: false }, final: false, deadEnd: true },
				fields: ['enabled', 'deadEnd'],
				signals: { before: [], after: [] },
			})
	})

	it('distinguishes hidden after states behind the same before snapshot', () => {
		// A BFS keyed only by before snapshots would stop at the second closed door.
		const result = compareLifecycleBehavior(valid(house), valid(withCounter), project)
		expect(result.status === 'different' && [result.witness.events, result.witness.fields, result.witness.after.snapshot])
			.toEqual([['open', 'close', 'open', 'close'], ['enabled', 'deadEnd'], { door: 'closed' }])
	})

	it('treats removed events and exports as differences, not hidden names', () => {
		const noClose = { ...withLight, events: { open: house.events.open, toggle: withLight.events.toggle } } as const satisfies CompositionConfig
		const removedEvent = compareLifecycleBehavior(valid(house), valid(noClose), project)
		expect(removedEvent.status === 'different' && [removedEvent.witness.events, removedEvent.witness.fields])
			.toEqual([['open'], ['enabled', 'deadEnd']])
		const noSignal = { ...withLight, emits: { flash: withLight.emits.flash } } as const satisfies CompositionConfig
		const removedSignal = compareLifecycleBehavior(valid(house), valid(noSignal), project)
		expect(removedSignal.status === 'different' && [removedSignal.witness.events, removedSignal.witness.fields, removedSignal.witness.signals])
			.toEqual([['open'], ['signals'], { before: ['opened'], after: [] }])
		const noExport = { ...withLight, observables: { lit: withLight.observables.lit } } as const satisfies CompositionConfig
		const removedExport = compareLifecycleBehavior(valid(house), valid(noExport), project)
		expect(removedExport.status === 'different' && removedExport.witness)
			.toMatchObject({ events: [], fields: ['observables'], before: { observables: { doorOpen: false } } })
		expect(removedExport.status === 'different' && Object.keys(removedExport.witness.after.observables))
			.toEqual([])
	})

	it('projects nested compositions and still rejects missing or reshaped paths', () => {
		const room = { kind: 'composition', id: 'room', members: { door: 'door' }, events: { open: [{ member: 'door', event: 'open' }], close: [{ member: 'door', event: 'close' }] } } as const satisfies CompositionConfig
		const building = { kind: 'composition', id: 'building', defs: { door, bit, room }, members: { room: 'room' }, events: { open: [{ member: 'room', event: 'open' }], close: [{ member: 'room', event: 'close' }] } } as const satisfies CompositionConfig
		const lit = { ...building, defs: { ...building.defs, room: { ...room, members: { door: 'door', light: 'bit' } } } } as const satisfies CompositionConfig
		expect(compareLifecycleBehavior(valid(building), valid(lit), project).status)
			.toBe('same')
		expect(compareLifecycleBehavior(valid(building), valid(lit)).status)
			.toBe('unaligned')
		// Projection never drops before paths or changes a leaf into a composition.
		expect(compareLifecycleBehavior(valid(withLight), valid(house), project))
			.toMatchObject({ status: 'unaligned', reason: 'snapshot-shape' })
		const reshaped = { ...building, members: { room: 'door' }, events: { open: [{ member: 'room', event: 'open' }], close: [{ member: 'room', event: 'close' }] } } as const satisfies CompositionConfig
		expect(compareLifecycleBehavior(valid(building), valid(reshaped), project))
			.toMatchObject({ status: 'unaligned', reason: 'snapshot-shape' })
		expect(compareLifecycleBehavior(valid(house), valid({ ...withLight, id: 'other' }), project))
			.toMatchObject({ status: 'unaligned', reason: 'root-id' })
	})

	it('matches exact comparison for identical shapes, including FSM roots', () => {
		const changedDoor = { ...door, states: { ...door.states, opened: { on: { close: 'opened' } } } } as const satisfies FSMConfig
		const exact = compareLifecycleBehavior(valid(door), valid(changedDoor))
		const projected = compareLifecycleBehavior(valid(door), valid(changedDoor), project)
		expect({ ...projected, alignment: 'exact', statistics: exact.statistics })
			.toEqual(exact)
		const lockedHouse = valid({ ...house, events: { ...house.events, close: [{ member: 'door', event: 'open' }] } })
		const a = compareLifecycleBehavior(valid(house), lockedHouse)
		const b = compareLifecycleBehavior(valid(house), lockedHouse, project)
		expect(a.status)
			.toBe('different')
		// Same conclusion and witness; projected exploration may cost more than partition scoping.
		expect({ ...b, alignment: 'exact', statistics: a.statistics })
			.toEqual(a)
	})

	it('composes with the observables projection', () => {
		const result = compareLifecycleBehavior(valid(house), valid(withLock), { projection: 'observables', alignment: 'project' })
		expect(result)
			.toMatchObject({ projection: 'observables', alignment: 'project', status: 'different' })
		expect(result.status === 'different' && [result.witness.events, result.witness.fields])
			.toEqual([['open', 'close'], ['enabled', 'deadEnd']])
	})

	it('requires shape containment and hides added exports under the observables projection too', () => {
		const options = { projection: 'observables', alignment: 'project' } as const
		const roomy = { ...house, defs: { ...house.defs, room: { kind: 'composition', id: 'room', members: { light: 'bit' } } }, members: { door: 'door', room: 'room' } } as const satisfies CompositionConfig
		const roomless = { ...roomy, members: { door: 'door' } } as const satisfies CompositionConfig
		expect(compareLifecycleBehavior(valid(roomy), valid(roomless), options))
			.toMatchObject({ status: 'unaligned', reason: 'snapshot-shape' })
		// Exact observables projection still allows different internal shapes.
		expect(compareLifecycleBehavior(valid(roomy), valid(roomless), { projection: 'observables' }).status)
			.toBe('same')
		const extra = { ...withLight, observables: { ...withLight.observables, extra: { kind: 'state', member: 'light', is: 'on' } } } as const satisfies CompositionConfig
		expect(compareLifecycleBehavior(valid(house), valid(extra), options))
			.toMatchObject({ projection: 'observables', alignment: 'project', status: 'same' })
		expect(compareLifecycleBehavior(valid(house), valid(extra), { projection: 'observables' }))
			.toMatchObject({ status: 'unaligned', reason: 'observable-interface' })
		const renamedExport = { ...withLight, observables: { lit: withLight.observables.lit, opened: house.observables.doorOpen } } as const satisfies CompositionConfig
		const removed = compareLifecycleBehavior(valid(house), valid(renamedExport), options)
		expect(removed.status === 'different' && [removed.witness.events, removed.witness.fields, removed.witness.after.observables])
			.toEqual([[], ['observables'], {}])
		expect(compareLifecycleBehavior(valid({ ...door, observables: {} }), valid(door), options))
			.toMatchObject({ status: 'unaligned', reason: 'observable-interface' })
	})

	it('rejects unknown alignments', () => {
		const a = valid(house)
		expect(() => compareLifecycleBehavior(a, a, { alignment: 'loose' } as unknown as BehaviorDiffOptions))
			.toThrow(new TypeError('Unknown behavior alignment.'))
		expect(() => analyzeTestPlanImpact(a, a, generateTestPlan(a), { alignment: 'loose' } as unknown as TestPlanImpactOptions))
			.toThrow(new TypeError('Unknown behavior alignment.'))
	})

	it('projects prior plan expectations onto the after revision', () => {
		const before = valid(house)
		const plan = generateTestPlan(before, { includeDisabled: true, compact: true })
		expect(analyzeTestPlanImpact(before, valid(withLight), plan))
			.toMatchObject({ alignment: 'exact', status: 'unaligned', reason: 'snapshot-shape', notAnalyzed: plan.planned.cases })
		expect(analyzeTestPlanImpact(before, valid(withEcho), plan, project))
			.toMatchObject({ alignment: 'project', status: 'complete', unchanged: plan.planned.cases, changed: [], notAnalyzed: 0 })
		const gated = analyzeTestPlanImpact(before, valid(withLock), plan, project)
		expect(gated)
			.toMatchObject({ status: 'complete', notAnalyzed: 0 })
		expect(gated.changed.map(c => [c.case, c.step, c.reason, plan.scopes[c.scope]!.cases[c.case]!.events.join(' ')]))
			.toEqual([[1, 1, 'step', 'open close']])
		// Actual observations are projected: no lock member, and only before-declared events.
		expect(gated.changed[0]!.actual)
			.toEqual({ event: 'close', source: { door: 'opened' }, accepted: true, snapshot: { door: 'closed' }, enabled: [], observables: { doorOpen: false }, signals: [] })
		expect(gated.unchanged)
			.toBe(plan.planned.cases - 1)
		const noClose = valid({ ...withLight, events: { open: house.events.open, toggle: withLight.events.toggle } })
		const removed = analyzeTestPlanImpact(before, noClose, plan, project)
		expect(removed.changed.map(c => [plan.scopes[c.scope]!.cases[c.case]!.events.join(' '), c.step, c.reason]))
			.toEqual(removed.changed.map(c => [plan.scopes[c.scope]!.cases[c.case]!.events.join(' '), c.step, plan.scopes[c.scope]!.cases[c.case]!.steps[c.step]!.event === 'close' ? 'event-removed' : 'step']))
		expect(removed.changed.filter(c => c.reason === 'event-removed').length)
			.toBeGreaterThan(0)
		expect(removed.unchanged + removed.changed.length)
			.toBe(plan.planned.cases)
	})

	it('charges projection work and never turns a limit into a conclusion', () => {
		const before = valid(house)
		const after = valid(withEcho)
		const plan = generateTestPlan(before, { includeDisabled: true, compact: true })
		for (const run of [(maxWork?: number) => compareLifecycleBehavior(before, after, { ...project, analysis: maxWork === undefined ? {} : { maxWork } }), (maxWork?: number) => analyzeTestPlanImpact(before, after, plan, { ...project, analysis: maxWork === undefined ? {} : { maxWork } })]) {
			const full = run()
			expect(['same', 'complete'])
				.toContain(full.status)
			const limit = full.statistics.work
			for (let maxWork = 0; maxWork < limit; maxWork++) {
				const partial = run(maxWork)
				expect(partial.status)
					.toBe('incomplete')
				expect(partial.statistics.work)
					.toBeLessThanOrEqual(maxWork)
			}
			expect(run(limit))
				.toEqual(full)
		}
		for (const [key, reason] of [['maxSnapshots', 'snapshots'], ['maxTransitions', 'transitions']] as const) {
			const behavior = compareLifecycleBehavior(before, after, { ...project, analysis: { [key]: 1 } })
			expect(behavior)
				.toMatchObject({ status: 'incomplete', reason })
			const impact = analyzeTestPlanImpact(before, after, plan, { ...project, analysis: { [key]: 1 } })
			expect(impact)
				.toMatchObject({ status: 'incomplete', reason })
			expect(impact.unchanged + impact.changed.length + impact.notAnalyzed)
				.toBe(plan.planned.cases)
		}
	})

	it('aligns the SpecDesk change set after adding a member (C3 fixture)', () => {
		const before = valid(fixture('member-before'))
		const after = valid(fixture('member-after'))
		const plan = generateTestPlan(before, { compact: true })
		// Baseline: exact alignment cannot compare an added member.
		expect(analyzeTestPlanImpact(before, after, plan))
			.toMatchObject({ status: 'unaligned', reason: 'snapshot-shape', notAnalyzed: 68 })
		expect(compareLifecycleBehavior(before, after, project).status)
			.toBe('same')
		expect(analyzeTestPlanImpact(before, after, plan, project))
			.toMatchObject({ status: 'complete', unchanged: 68, changed: [], notAnalyzed: 0 })
	})

	it('treats any independent added member as a conservative extension (property)', () => {
		const key = fc.string({ minLength: 1, maxLength: 3 })
		const machine = fc.uniqueArray(key, { minLength: 1, maxLength: 4 })
			.chain(states => fc.tuple(
				fc.constant(states),
				fc.array(fc.uniqueArray(fc.tuple(fc.constantFrom('a', 'b', 'c'), fc.constantFrom(...states)), { selector: ([event]) => event, maxLength: 3 }), { minLength: states.length, maxLength: states.length }),
			))
			.map(([states, edges]): FSMConfig => ({ kind: 'fsm', id: 'm', initial: states[0]!, states: Object.fromEntries(states.map((s, i) => [s, { on: Object.fromEntries(edges[i]!) }])) }))
		const events = (m: FSMConfig, member: string, prefix: string) => Object.fromEntries([...new Set(Object.values(m.states)
			.flatMap(s => Object.keys(s.on ?? {})))].map(e => [`${prefix}${e}`, [{ member, event: e }]]))
		fc.assert(fc.property(machine, machine, (core, extra) => {
			const base: CompositionConfig = { kind: 'composition', id: 'root', defs: { core, extra: { ...extra, id: 'x' } }, members: { m: 'core' }, events: events(core, 'm', '') }
			const extended: CompositionConfig = { ...base, members: { m: 'core', x: 'extra' }, events: { ...base.events, ...events(extra, 'x', 'x.') } }
			const before = defineLifecycle(base)
			const after = defineLifecycle(extended)
			if (!before.valid || !after.valid)
				return
			expect(compareLifecycleBehavior(before, after, project).status)
				.toBe('same')
			const plan = generateTestPlan(before, { includeDisabled: true, compact: true })
			expect(analyzeTestPlanImpact(before, after, plan, project))
				.toMatchObject({ status: 'complete', unchanged: plan.planned.cases })
		}), { seed: 20261203, numRuns: 150 })
	})
})
