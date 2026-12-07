import type { CompositionConfig, FSMConfig, LifecycleConfig } from './config'
import type { LifecycleDefinition, LifecycleValidationLimits, ValidLifecycleDefinition } from './model-definition'
import type { LifecycleSnapshot } from './model-engine'
import * as fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { EngineBudget, EngineBudgetExceeded } from './model-budget'
import { compileConfig } from './model-compiler'
import { assertValidLifecycle, defineLifecycle, getVerifiedModel } from './model-definition'
import { evaluateTransition, initialSnapshot } from './model-engine'
import { getDeadEndStates, getDeclaredStates, getDeclaredTransitions, getEnabledEvents, getFinalStates, getInitialState, getReachableStates, getReachableTransitions, getUnreachableStates, isFinalState, LifecycleSnapshotError, transition } from './model-graph'

function valid<C extends LifecycleConfig>(definition: LifecycleDefinition<C>): ValidLifecycleDefinition<C> {
	expect(definition.valid)
		.toBe(true)
	assertValidLifecycle(definition)
	return definition
}

const leaf = {
	kind: 'fsm',
	id: 'leaf',
	initial: 'idle',
	states: {
		idle: { on: { start: 'working' } },
		working: { on: { finish: 'done', repeat: 'working' } },
		done: { type: 'final' },
		dead: { on: { impossible: 'dead' } },
	},
	emits: { started: { event: 'start' }, finished: { target: 'done' }, impossible: { event: 'impossible' } },
} as const satisfies FSMConfig

const switcher = {
	kind: 'fsm',
	id: 'switch',
	initial: 'off',
	states: { off: { on: { on: 'on', flip: 'on', stay: 'off' } }, on: { on: { off: 'off', flip: 'off', stay: 'on' } } },
	emits: { on: { event: 'on' }, flip: { event: 'flip' }, stay: { event: 'stay' } },
} as const satisfies FSMConfig

const synchronized = {
	kind: 'composition',
	id: 'root',
	defs: { switcher },
	members: { a: 'switcher', b: 'switcher' },
	events: { toggle: [{ member: 'a', event: 'flip' }, { member: 'b', event: 'flip' }] },
} as const satisfies CompositionConfig

function warningCodes(definition: LifecycleDefinition) {
	return definition.diagnostics.map(d => [d.code, d.severity, d.path])
}

describe('verified model identity and graph contracts', () => {
	it('verifies every reachable FSM edge while preserving declared unreachable states', () => {
		const definition = valid(defineLifecycle(leaf))
		expect(definition.data)
			.toEqual(leaf)
		expect(definition.data).not.toBe(leaf)
		expect(definition.statistics)
			.toMatchObject({ status: 'complete', compiledModels: 1, verifiedModels: 1, materializedSnapshots: 3, exploredTransitions: 3 })
		expect(warningCodes(definition))
			.toEqual([
				['NEVER_ENABLED_EVENT', 'warning', ['states']],
				['UNREACHABLE_STATE', 'warning', ['states', 'dead']],
			])
		const initial = getInitialState(definition)
		expect(initial)
			.toEqual({ leaf: 'idle' })
		expect(getEnabledEvents(definition, initial))
			.toEqual(['start'])
		expect(getEnabledEvents(definition, { leaf: 'working' }))
			.toEqual(['finish', 'repeat'])
		expect(isFinalState(definition, { leaf: 'done' }))
			.toBe(true)
		expect(isFinalState(definition, initial))
			.toBe(false)
		expect(transition(definition, initial, 'finish'))
			.toBeUndefined()
		expect(transition(definition, initial, 'unknown'))
			.toBeUndefined()
		const result = transition(definition, initial, 'start')!
		expect(result)
			.toEqual({ transition: { source: { leaf: 'idle' }, event: 'start', target: { leaf: 'working' } }, signals: ['started'], trace: [] })
		expect(transition(definition, { leaf: 'working' }, 'repeat')?.transition.target)
			.toEqual({ leaf: 'working' })
		expect([...getReachableStates(definition)])
			.toEqual([{ leaf: 'idle' }, { leaf: 'working' }, { leaf: 'done' }])
		expect([...getFinalStates(definition)])
			.toEqual([{ leaf: 'done' }])
		expect([...getDeadEndStates(definition)])
			.toEqual([])
		const iterable = getReachableTransitions(definition)
		expect([...iterable].map(r => r.transition.event))
			.toEqual(['start', 'finish', 'repeat'])
		expect([...iterable])
			.toEqual([...iterable])
		expect(getDeclaredStates(definition))
			.toEqual(['dead', 'done', 'idle', 'working'])
		expect(getDeclaredTransitions(definition))
			.toEqual([
				{ source: 'dead', event: 'impossible', target: 'dead' },
				{ source: 'idle', event: 'start', target: 'working' },
				{ source: 'working', event: 'finish', target: 'done' },
				{ source: 'working', event: 'repeat', target: 'working' },
			])
		expect(getUnreachableStates(definition))
			.toEqual(['dead'])
		for (const value of [definition, definition.data, definition.data.states, definition.statistics, definition.diagnostics, initial, getEnabledEvents(definition, initial), getDeclaredStates(definition), getDeclaredTransitions(definition), getDeclaredTransitions(definition)[0], getUnreachableStates(definition)]) {
			expect(Object.isFrozen(value))
				.toBe(true)
		}
	})

	it('accepts equivalent JSON snapshots and never retains mutable caller input', () => {
		const definition = valid(defineLifecycle(synchronized))
		expect(definition.diagnostics)
			.toEqual([])
		const caller = { b: 'off', a: 'off' }
		const result = transition(definition, caller, 'toggle')!
		expect(result.transition.source)
			.toEqual({ a: 'off', b: 'off' })
		expect(result.transition.source).not.toBe(caller)
		expect(result.transition.source)
			.toBe(getInitialState(definition))
		caller.a = 'on'
		expect(result.transition.source)
			.toEqual({ a: 'off', b: 'off' })
		expect(getEnabledEvents(definition, Object.assign(Object.create(null), { a: 'on', b: 'on' })))
			.toEqual(['toggle'])
		expect([...getReachableStates(definition)])
			.toEqual([{ a: 'off', b: 'off' }, { a: 'on', b: 'on' }])
		expect([...getReachableTransitions(definition)].map(r => r.transition.target))
			.toEqual([{ a: 'on', b: 'on' }, { a: 'off', b: 'off' }])
		expect(definition.statistics)
			.toMatchObject({ compiledModels: 2, verifiedModels: 2, materializedSnapshots: 4, exploredTransitions: 8 })
		for (const query of [getDeclaredStates, getDeclaredTransitions, getUnreachableStates]) {
			expect(() => query(definition))
				.toThrow('Declared structure analysis requires an FSM definition.')
		}
	})

	it('rejects malformed, unknown and unreachable snapshots distinctly across pure queries', () => {
		const definition = valid(defineLifecycle(synchronized))
		const accessor = vi.fn(() => 'off')
		const hidden = Object.defineProperty({ a: 'off' }, 'b', { value: 'off' })
		const withAccessor = Object.defineProperty({ a: 'off' }, 'b', { enumerable: true, get: accessor })
		const cases = [
			[null, 'INVALID_SNAPSHOT'],
			[['off', 'off'], 'INVALID_SNAPSHOT'],
			[{ a: 'off' }, 'INVALID_SNAPSHOT'],
			[{ a: 'off', b: 'off', extra: 1 }, 'INVALID_SNAPSHOT'],
			[{ a: 'off', other: 'off' }, 'INVALID_SNAPSHOT'],
			[{ a: 0, b: 'off' }, 'INVALID_SNAPSHOT'],
			[{ a: 'missing', b: 'off' }, 'UNKNOWN_STATE'],
			[{ a: 'on', b: 'off' }, 'UNREACHABLE_SNAPSHOT'],
			[Object.create({ a: 'off', b: 'off' }), 'INVALID_SNAPSHOT'],
			[Object.assign(Object.create({ marker: true }), { a: 'off', b: 'off' }), 'INVALID_SNAPSHOT'],
			[hidden, 'INVALID_SNAPSHOT'],
			[withAccessor, 'INVALID_SNAPSHOT'],
			[{ a: 'off', b: 'off', [Symbol('hidden')]: 1 }, 'INVALID_SNAPSHOT'],
			[new Proxy({}, { ownKeys() { throw new Error('trap') } }), 'INVALID_SNAPSHOT'],
		] as const
		for (const [snapshot, code] of cases) {
			for (const query of [
				() => transition(definition, snapshot, 'missing'),
				() => getEnabledEvents(definition, snapshot),
				() => isFinalState(definition, snapshot),
			]) {
				expect(query)
					.toThrow(LifecycleSnapshotError)
				expect(query)
					.toThrow(expect.objectContaining({ code, message: expect.stringMatching(/\S/) }))
			}
		}
		expect(accessor).not.toHaveBeenCalled()
		const standalone = valid(defineLifecycle(leaf))
		expect(() => transition(standalone, { leaf: 'dead' }, 'impossible'))
			.toThrow(expect.objectContaining({ code: 'UNREACHABLE_SNAPSHOT', path: [] }))
		expect(() => getEnabledEvents(standalone, { leaf: 'unknown' }))
			.toThrow(expect.objectContaining({ code: 'UNKNOWN_STATE', path: ['leaf'] }))
		expect(() => getEnabledEvents(standalone, { other: 'idle' }))
			.toThrow(expect.objectContaining({ code: 'INVALID_SNAPSHOT', path: ['leaf'] }))
	})

	it('rejects invalid, copied, deserialized and legacy configs before lazy iteration', () => {
		const genuine = valid(defineLifecycle(leaf))
		const bad = defineLifecycle({ ...leaf, initial: 'missing' })
		for (const fake of [bad, { ...genuine }, JSON.parse(JSON.stringify(genuine)), { initial: 'a', states: { a: {} } }, null]) {
			expect(() => getVerifiedModel(fake))
				.toThrow('Expected a valid definition produced by define().')
			for (const query of [getInitialState, getReachableStates, getReachableTransitions, getFinalStates, getDeadEndStates, getDeclaredStates, getDeclaredTransitions, getUnreachableStates]) {
				expect(() => query(fake as ValidLifecycleDefinition))
					.toThrow()
			}
		}
		expect(genuine.valid)
			.toBe(true)
	})

	it('normalizes nested and reserved keys structurally, without dot paths or inherited values', () => {
		const config = JSON.parse('{"kind":"composition","id":"root","defs":{"leaf":{"kind":"fsm","id":"__proto__","initial":"","states":{"":{"on":{"go":"constructor"}},"constructor":{}}},"inner":{"kind":"composition","id":"inner","members":{"b":"leaf"},"events":{"go":[{"member":"b","event":"go"}]}}},"members":{"__proto__":"leaf","a.b":"leaf","a":"inner"},"events":{"go":[{"member":"a","event":"go"},{"member":"__proto__","event":"go"}]}}') as LifecycleConfig
		const definition = valid(defineLifecycle(config))
		const state = JSON.parse('{"a.b":"","a":{"b":""},"__proto__":""}')
		const result = transition(definition, state, 'go')!
		expect(result.transition.target)
			.toEqual(JSON.parse('{"a":{"b":"constructor"},"a.b":"","__proto__":"constructor"}'))
		expect(() => transition(definition, JSON.parse('{"a.b":"","a":{"b":""},"__proto__":"constructor"}'), 'go'))
			.toThrow(expect.objectContaining({ code: 'UNREACHABLE_SNAPSHOT' }))
		expect(() => getEnabledEvents(definition, JSON.parse('{"a.b":"","a":{"b":5},"__proto__":""}')))
			.toThrow(expect.objectContaining({ code: 'INVALID_SNAPSHOT', path: ['a', 'b'] }))
		expect(Object.isFrozen(result.transition.target.a))
			.toBe(true)
	})
})

describe('behavioral validation and counterexamples', () => {
	it('finds a shortest model-local sequence to a required route failure', () => {
		const broken = {
			kind: 'composition',
			id: 'broken',
			defs: { leaf, switcher },
			members: { task: 'leaf', sink: 'switcher' },
			events: {
				prepare: [{ member: 'task', event: 'start' }],
				finish: [{ member: 'task', event: 'finish' }],
				detour: [{ member: 'sink', event: 'flip' }],
				repeat: [{ member: 'task', event: 'repeat' }],
			},
			routes: [{ from: { member: 'task', signal: 'finished' }, to: [{ member: 'sink', event: 'off' }] }],
		} as const satisfies CompositionConfig
		const definition = defineLifecycle(broken)
		expect(definition.valid)
			.toBe(false)
		expect(definition.data)
			.toBe(broken)
		const diagnostic = definition.diagnostics.find(d => d.severity === 'error')!
		expect(diagnostic.message)
			.toMatch(/\S/)
		expect(Object.isFrozen(diagnostic.path))
			.toBe(true)
		expect(diagnostic)
			.toMatchObject({ code: 'ROUTE_EVENT_UNAVAILABLE', path: ['routes', '0', 'to', '0'], counterexample: { modelPath: [], events: ['prepare', 'finish'] } })
		const counterexample = diagnostic.counterexample!
		const compiled = compileConfig(broken)
		if (!compiled.compiled)
			throw new Error('Fixture must compile.')
		let state = initialSnapshot(compiled.root, new EngineBudget(10000))
		for (const event of counterexample.events.slice(0, -1)) {
			const outcome = evaluateTransition(compiled.root, state, event, new EngineBudget(10000))
			if (outcome.status !== 'success')
				throw new Error('Expected a successful prefix.')
			state = outcome.result.transition.target
		}
		const outcome = evaluateTransition(compiled.root, state, counterexample.events.at(-1)!, new EngineBudget(10000))
		expect(outcome)
			.toEqual({ status: 'error', failure: counterexample.failure })
		expect(counterexample.failure.frames[0])
			.toMatchObject({ source: { sink: 'off', task: 'working' }, working: { sink: 'off', task: 'done' } })
		expect(counterexample.failure.frames[0]!.trace)
			.toHaveLength(1)
		expect(Object.isFrozen(counterexample.events))
			.toBe(true)
		expect(Object.isFrozen(counterexample))
			.toBe(true)
		expect(definition.statistics.status)
			.toBe('partial')
		expect(() => assertValidLifecycle(definition))
			.toThrow()
	})

	it('rejects reachable conflicts, including duplicate external destinations', () => {
		const result = defineLifecycle({ ...synchronized, events: { duplicate: [{ member: 'a', event: 'flip' }, { member: 'a', event: 'flip' }] } })
		expect(result.valid)
			.toBe(false)
		expect(result.diagnostics.find(d => d.severity === 'error'))
			.toMatchObject({
				code: 'INPUT_CONFLICT',
				path: ['events', 'duplicate'],
				counterexample: { events: ['duplicate'], failure: { related: [{ member: 'a', event: 'flip' }, { member: 'a', event: 'flip' }] } },
			})
	})

	it('distinguishes a proved nonterminating macrostep from insufficient budget', () => {
		const looping = {
			...synchronized,
			events: { run: [{ member: 'a', event: 'stay' }] },
			routes: [{ from: { member: 'a', signal: 'stay' }, to: [{ member: 'a', event: 'stay' }] }],
		} as const
		const result = defineLifecycle(looping)
		expect(result.valid)
			.toBe(false)
		expect(result.diagnostics.find(d => d.severity === 'error'))
			.toMatchObject({
				code: 'NONTERMINATING_MACROSTEP',
				path: ['routes', '0', 'to', '0'],
				counterexample: { events: ['run'], failure: { cycleStart: 0, frames: [{ working: { a: 'off', b: 'off' }, pending: [{ member: 'a', event: 'stay' }] }] } },
			})
		const incomplete = defineLifecycle(looping, { validation: { maxMacrostepWork: 10 } })
		expect(incomplete.valid)
			.toBe(false)
		expect(incomplete.diagnostics.filter(d => d.severity !== 'warning'))
			.toEqual([expect.objectContaining({ code: 'VALIDATION_BUDGET_EXCEEDED', severity: 'incomplete', message: expect.stringContaining('macrostep') })])
		expect(incomplete.diagnostics.some(d => d.counterexample))
			.toBe(false)
	})

	it('independently rejects an unused declaration with behavior invalid outside the parent interface', () => {
		const broken = {
			kind: 'composition',
			id: 'broken',
			members: { a: 'switcher' },
			events: { cancel: [{ member: 'a', event: 'on' }] },
			routes: [{ from: { member: 'a', signal: 'on' }, to: [{ member: 'a', event: 'on' }] }],
		} as const
		const result = defineLifecycle({ ...synchronized, defs: { switcher, broken } })
		expect(result.valid)
			.toBe(false)
		expect(result.diagnostics.find(d => d.severity === 'error'))
			.toMatchObject({
				code: 'ROUTE_EVENT_UNAVAILABLE',
				path: ['defs', 'broken', 'routes', '0', 'to', '0'],
				counterexample: { modelPath: ['defs', 'broken'], events: ['cancel'] },
			})
		expect(result.statistics.compiledModels)
			.toBe(3)
		expect(result.statistics.verifiedModels)
			.toBe(2)
	})

	it('does not reject routing that is structurally valid but never triggered on reachable paths', () => {
		const model = {
			kind: 'composition',
			id: 'root',
			defs: { leaf, switcher },
			members: { task: 'leaf', sink: 'switcher' },
			events: { start: [{ member: 'task', event: 'start' }], impossible: [{ member: 'task', event: 'impossible' }] },
			routes: [
				{ from: { member: 'task', signal: 'impossible' }, to: [{ member: 'sink', event: 'off' }] },
				{ from: { member: 'task', signal: 'started' }, to: [{ member: 'sink', event: 'off', optional: true }, { member: 'sink', event: 'on', optional: true }] },
			],
		} as const
		const definition = valid(defineLifecycle(model))
		expect(warningCodes(definition))
			.toEqual(expect.arrayContaining([
				['NEVER_ENABLED_EVENT', 'warning', ['events', 'impossible']],
				['UNTRIGGERED_ROUTE', 'warning', ['routes', '0']],
				['OPTIONAL_ROUTE_NEVER_DELIVERED', 'warning', ['routes', '1', 'to', '0']],
			]))
		expect(definition.diagnostics.some(d => d.code === 'OPTIONAL_ROUTE_NEVER_DELIVERED' && d.path.at(-1) === '1'))
			.toBe(false)
		expect(transition(definition, getInitialState(definition), 'start')?.transition.target)
			.toEqual({ sink: 'on', task: 'working' })
	})

	it('does not warn when an optional route is skipped on one reachable path but delivered on another', () => {
		const model = {
			...synchronized,
			events: { pulse: [{ member: 'a', event: 'stay' }], enable: [{ member: 'b', event: 'on' }] },
			routes: [{ from: { member: 'a', signal: 'stay' }, to: [{ member: 'b', event: 'off', optional: true }] }],
		} as const
		const definition = valid(defineLifecycle(model))
		expect(definition.diagnostics.some(d => d.code === 'OPTIONAL_ROUTE_NEVER_DELIVERED' || d.code === 'UNTRIGGERED_ROUTE'))
			.toBe(false)
		const first = transition(definition, getInitialState(definition), 'pulse')!
		expect(first.trace[1]?.skipped)
			.toHaveLength(1)
		const enabled = transition(definition, first.transition.target, 'enable')!
		const delivered = transition(definition, enabled.transition.target, 'pulse')!
		expect(delivered.trace[1]?.skipped)
			.toEqual([])
		expect(delivered.transition.target)
			.toEqual({ a: 'off', b: 'off' })
	})

	it('charges recursive engine work across a macrostep including dispatches, signal scans, canonical keys and skips', () => {
		const config = {
			...synchronized,
			events: { go: [{ member: 'a', event: 'on' }] },
			routes: [
				{ from: { member: 'a', signal: 'on' }, to: [{ member: 'b', event: 'on' }] },
				{ from: { member: 'b', signal: 'on' }, to: [{ member: 'b', event: 'on', optional: true }] },
			],
			emits: { aOn: { member: 'a', signal: 'on' }, bOn: { member: 'b', signal: 'on' } },
		} as const
		const compiled = compileConfig(config)
		if (!compiled.compiled)
			throw new Error('Fixture must compile.')
		const initial = initialSnapshot(compiled.root, new EngineBudget(100))
		// work 單位是內部的計算契約，不是經過的時間：
		// 準備 5 + 第一批 21 + 第二批 21 + 略過的批次 9 + 最後檢查 1。
		const exact = new EngineBudget(57)
		const result = evaluateTransition(compiled.root, initial, 'go', exact)
		expect(result.status)
			.toBe('success')
		expect(exact.used)
			.toBe(57)
		expect(evaluateTransition(compiled.root, initial, 'go', new EngineBudget(56)))
			.toEqual({ status: 'incomplete', limit: 'work' })
		const shared = new EngineBudget(100)
		expect(evaluateTransition(compiled.root, initial, 'go', shared.macrostep(56)))
			.toEqual({ status: 'incomplete', limit: 'macrostep' })
		expect(shared.used)
			.toBe(56)
		const unexpected = new Error('unexpected failure')
		const broken = new EngineBudget(100)
		vi.spyOn(broken, 'consume')
			.mockImplementation(() => { throw unexpected })
		expect(() => evaluateTransition(compiled.root, initial, 'go', broken))
			.toThrow(unexpected)
	})

	it('reports unreachable final, non-final dead ends and unused declarations without blocking execution', () => {
		const unused = { kind: 'fsm', id: 'unused', initial: 'x', states: { x: {} } } as const
		const noFinish = { kind: 'fsm', id: 'noFinish', initial: 'idle', states: { idle: {}, done: { type: 'final' } } } as const
		const config = {
			kind: 'composition',
			id: 'root',
			defs: { unused, noFinish },
			members: { x: 'noFinish' },
			finalMembers: ['x'],
		} as const
		const definition = valid(defineLifecycle(config))
		expect(warningCodes(definition))
			.toEqual(expect.arrayContaining([
				['DEAD_END_STATE', 'warning', []],
				['UNREACHABLE_FINAL', 'warning', []],
				['UNREACHABLE_STATE', 'warning', ['defs', 'noFinish', 'states', 'done']],
				['UNUSED_DEFINITION', 'warning', ['defs', 'unused']],
			]))
		expect(definition.diagnostics.filter(d => d.code === 'UNUSED_DEFINITION')
			.map(d => d.path))
			.toEqual([['defs', 'unused']])
		expect(definition.diagnostics.find(d => d.code === 'DEAD_END_STATE' && d.path.length === 0)?.snapshot)
			.toEqual({ x: 'idle' })
		expect([...getDeadEndStates(definition)])
			.toEqual([{ x: 'idle' }])
		expect([...getFinalStates(definition)])
			.toEqual([])
		expect(definition.statistics)
			.toMatchObject({ verifiedModels: 3, materializedSnapshots: 3, exploredTransitions: 0 })
		const final = valid(defineLifecycle({ ...noFinish, initial: 'done' }))
		expect([...getFinalStates(final)])
			.toEqual([{ noFinish: 'done' }])
		expect([...getDeadEndStates(final)])
			.toEqual([])
		expect(final.diagnostics.some(d => d.code === 'UNREACHABLE_FINAL' || d.code === 'DEAD_END_STATE'))
			.toBe(false)
	})
})

describe('shared validation budget and statistics', () => {
	it('records actual partial compilation statistics for invalid input without a reachable index', () => {
		const input = { ...leaf, id: '' }
		const result = defineLifecycle(input)
		expect(result.valid)
			.toBe(false)
		expect(result.data)
			.toBe(input)
		expect(result.statistics)
			.toMatchObject({ status: 'partial', compiledModels: 0, verifiedModels: 0, materializedSnapshots: 0, exploredTransitions: 0, maxMacrostepWork: 0 })
		expect(result.statistics.dataNodes)
			.toBeGreaterThan(0)
		expect(result.statistics.work)
			.toBeGreaterThanOrEqual(result.statistics.dataNodes)
		expect(result.diagnostics[0]?.code)
			.toBe('INVALID_ID')
		expect(Object.isFrozen(result.statistics))
			.toBe(true)
		expect(Object.isFrozen(result.diagnostics))
			.toBe(true)
	})

	it('reports compilation budget exhaustion in structure and reference phases', () => {
		const baseline = compileConfig(synchronized)
		expect(baseline.compiled)
			.toBe(true)
		for (const [phase, maxWork] of [['structure', baseline.dataNodes], ['references', baseline.dataNodes * 2]] as const) {
			const budget = new EngineBudget(maxWork)
			const result = compileConfig(synchronized, budget)
			expect(result)
				.toMatchObject({ compiled: false, phase, dataNodes: baseline.dataNodes })
			expect(result.diagnostics)
				.toEqual([expect.objectContaining({ code: 'VALIDATION_BUDGET_EXCEEDED', severity: 'incomplete', path: [], message: expect.stringContaining('work') })])
			expect(budget.used)
				.toBe(maxWork)
			const definition = defineLifecycle(synchronized, { validation: { maxWork } })
			expect(definition.valid)
				.toBe(false)
			expect(definition.statistics)
				.toMatchObject({ status: 'partial', compiledModels: 0, verifiedModels: 0, materializedSnapshots: 0, work: maxWork })
		}
	})

	it('succeeds at exact measured limits and cannot reset counters for each model or transition', () => {
		const baseline = valid(defineLifecycle(synchronized))
		const { work, dataNodes, materializedSnapshots, exploredTransitions, maxMacrostepWork } = baseline.statistics
		const exact = { maxWork: work, maxDataNodes: dataNodes, maxSnapshots: materializedSnapshots, maxTransitions: exploredTransitions, maxMacrostepWork }
		expect(valid(defineLifecycle(synchronized, { validation: exact })).statistics)
			.toEqual(baseline.statistics)
		for (const [key, value] of Object.entries(exact) as [keyof typeof exact, number][]) {
			const result = defineLifecycle(synchronized, { validation: { ...exact, [key]: value - 1 } })
			expect(result.valid)
				.toBe(false)
			expect(result.statistics.status)
				.toBe('partial')
			expect(result.diagnostics.filter(d => d.severity !== 'warning'))
				.toEqual([expect.objectContaining({ code: 'VALIDATION_BUDGET_EXCEEDED', severity: 'incomplete' })])
			expect(() => getVerifiedModel(result))
				.toThrow()
		}
		// 每個模型單獨都放得下，合起來就放不下。
		expect(valid(defineLifecycle(switcher, { validation: { maxSnapshots: 2 } })).statistics.materializedSnapshots)
			.toBe(2)
		const partial = defineLifecycle(synchronized, { validation: { maxSnapshots: 2 } })
		expect(partial.statistics)
			.toMatchObject({ verifiedModels: 1, materializedSnapshots: 2, exploredTransitions: 6 })
		expect(partial.diagnostics.at(-1))
			.toMatchObject({ severity: 'incomplete', path: [], message: expect.stringContaining('snapshots') })
		expect(partial.diagnostics.some(d => d.code === 'NEVER_ENABLED_EVENT'))
			.toBe(false)
	})

	it.each([
		[{ maxWork: 0 }, 'work'],
		[{ maxWork: 2 }, 'work'],
		[{ maxDataNodes: 1 }, 'snapshot'],
		[{ maxDepth: 0 }, 'snapshot'],
		[{ maxSnapshots: 0 }, 'snapshots'],
		[{ maxTransitions: 0 }, 'transitions'],
		[{ maxMacrostepWork: 0 }, 'macrostep'],
	] as const)('reports incomplete, never valid, for limit %#', (validation, message) => {
		const result = defineLifecycle(synchronized, { validation })
		expect(result.valid)
			.toBe(false)
		expect(result.statistics.status)
			.toBe('partial')
		expect(result.diagnostics.at(-1))
			.toMatchObject({ code: 'VALIDATION_BUDGET_EXCEEDED', severity: 'incomplete', message: expect.stringContaining(message) })
	})

	it('limits expanded recursive member depth even when the raw config tree is shallow', () => {
		const defs: Record<string, LifecycleConfig> = { leaf: switcher }
		for (let i = 0; i < 12; i++)
			defs[String(i)] = { kind: 'composition', id: String(i), members: { next: i === 0 ? 'leaf' : String(i - 1) } }
		const config = { kind: 'composition', id: 'root', defs, members: { next: '11' } } as const
		const result = defineLifecycle(config, { validation: { maxDepth: 7 } })
		expect(result.valid)
			.toBe(false)
		expect(result.diagnostics.at(-1))
			.toMatchObject({ severity: 'incomplete', message: expect.stringContaining('depth') })
		expect(result.statistics.compiledModels)
			.toBe(14)
		expect(result.statistics.verifiedModels)
			.toBeLessThan(14)
		expect(valid(defineLifecycle(config)).statistics.verifiedModels)
			.toBe(14)
	})

	it('rejects invalid option values without treating a programming error as model invalidity', () => {
		for (const validation of [{ maxWork: -1 }, { maxSnapshots: 1.2 }, { maxTransitions: Infinity }, { maxDepth: 129 }, { maxDataNodes: NaN }, { maxMacrostepWork: -1 }] satisfies Partial<LifecycleValidationLimits>[]) {
			expect(() => defineLifecycle(leaf, { validation }))
				.toThrow(RangeError)
		}
	})

	it('charges scoped macrosteps to the parent and distinguishes local from global limits', () => {
		const global = new EngineBudget(5, 2)
		global.consume(1)
		const first = global.macrostep(2)
		first.consume(2)
		expect([global.used, first.used])
			.toEqual([3, 2])
		expect(() => first.consume())
			.toThrow(expect.objectContaining({ limit: 'macrostep' }))
		expect([global.used, first.used])
			.toEqual([3, 2])
		const second = global.macrostep(3)
		second.consume(2)
		expect([global.used, second.used])
			.toEqual([5, 2])
		expect(() => second.consume())
			.toThrow(expect.objectContaining({ limit: 'work' }))
		expect(second.used)
			.toBe(2)
		expect(() => second.checkDepth(2)).not.toThrow()
		expect(() => second.checkDepth(3))
			.toThrow(EngineBudgetExceeded)
	})
})

describe('independent graph reachability properties', () => {
	it('matches an independently enumerated FSM state/edge table, including unreachable edges', () => {
		const stateKeys = ['a', 'b', 'c', 'd'] as const
		const eventKeys = ['go', 'back'] as const
		const target = fc.option(fc.constantFrom(...stateKeys), { nil: null })
		fc.assert(fc.property(fc.array(fc.tuple(target, target), { minLength: 4, maxLength: 4 }), fc.constantFrom(...stateKeys), (table, initial) => {
			const states = Object.fromEntries(stateKeys.map((key, i) => [key, { on: Object.fromEntries(eventKeys.flatMap((event, j) => table[i]![j] === null ? [] : [[event, table[i]![j]!]])) }]))
			const definition = valid(defineLifecycle({ kind: 'fsm', id: 'f', initial, states }))
			const reachable = new Set([initial])
			const edges: { source: string, event: string, target: string }[] = []
			for (const source of reachable) {
				for (const event of [...eventKeys].sort()) {
					const destination = table[stateKeys.indexOf(source)]![eventKeys.indexOf(event)]
					if (destination !== null) {
						reachable.add(destination!)
						edges.push({ source, event, target: destination! })
					}
				}
			}
			expect([...getReachableStates(definition)].map(s => s.f))
				.toEqual([...reachable])
			expect([...getReachableTransitions(definition)].map(r => ({ source: r.transition.source.f, event: r.transition.event, target: r.transition.target.f })))
				.toEqual(edges)
			expect(getUnreachableStates(definition))
				.toEqual(stateKeys.filter(s => !reachable.has(s)))
			expect(definition.statistics.materializedSnapshots)
				.toBe(reachable.size)
			expect(definition.statistics.exploredTransitions)
				.toBe(edges.length)
		}), { seed: 20261130, numRuns: 300 })
	})

	it('matches all reachable bit states of small generated synchronized compositions', () => {
		fc.assert(fc.property(fc.array(fc.tuple(fc.boolean(), fc.boolean(), fc.boolean()), { minLength: 1, maxLength: 5 })
			.filter(masks => masks.every(mask => mask.some(Boolean))), (masks) => {
			const members = { a: 'switcher', b: 'switcher', c: 'switcher' } as const
			const events = Object.fromEntries(masks.map((mask, i) => [String(i), Object.keys(members)
				.flatMap((member, bit) => mask[bit] ? [{ member, event: 'flip' }] : [])]))
			const definition = valid(defineLifecycle({ kind: 'composition', id: 'root', defs: { switcher }, members, events }))
			const reachable = new Set([0])
			for (const value of reachable) {
				for (const mask of masks)
					reachable.add(value ^ mask.reduce((bits, set, bit) => bits | (set ? 1 << bit : 0), 0))
			}
			const toBits = (snapshot: LifecycleSnapshot) => Object.keys(members)
				.reduce((bits, key, bit) => bits | (snapshot[key] === 'on' ? 1 << bit : 0), 0)
			expect([...getReachableStates(definition)].map(toBits))
				.toEqual([...reachable])
			expect([...getReachableTransitions(definition)])
				.toHaveLength(reachable.size * masks.length)
			expect(definition.statistics.materializedSnapshots)
				.toBe(reachable.size + 2)
		}), { seed: 20261130, numRuns: 200 })
	})
})

describe('integration audit regressions', () => {
	it('counts every repeated forwarded signal and every skipped optional delivery', () => {
		const task = {
			kind: 'fsm',
			id: 'task',
			initial: 'a',
			states: { a: { on: { next: 'b' } }, b: { on: { next: 'done' } }, done: { type: 'final' } },
			emits: { pulse: { event: 'next' } },
		} as const
		const config = {
			kind: 'composition',
			id: 'root',
			defs: {
				task,
				chain: {
					kind: 'composition',
					id: 'chain',
					members: { task: 'task' },
					events: { run: [{ member: 'task', event: 'next' }] },
					routes: [{ from: { member: 'task', signal: 'pulse' }, to: [{ member: 'task', event: 'next', optional: true }] }],
					emits: { pulse: { member: 'task', signal: 'pulse' } },
				},
				sink: { ...task, id: 'sink', initial: 'done' },
			},
			members: { chain: 'chain', sink: 'sink' },
			events: { run: [{ member: 'chain', event: 'run' }] },
			routes: [{ from: { member: 'chain', signal: 'pulse' }, to: [{ member: 'sink', event: 'next', optional: true }] }],
			emits: { pulse: { member: 'chain', signal: 'pulse' } },
		} as const satisfies CompositionConfig
		const definition = valid(defineLifecycle(config))
		const result = transition(definition, getInitialState(definition), 'run')!
		expect(result.signals)
			.toEqual(['pulse', 'pulse'])
		expect(result.trace)
			.toHaveLength(2)
		expect(result.trace[1])
			.toEqual({
				transitions: {},
				skipped: Array.from({ length: 2 }, () => ({
					from: { member: 'chain', signal: 'pulse' },
					to: { member: 'sink', event: 'next' },
					reason: 'unavailable',
					routeIndex: 0,
					destinationIndex: 0,
				})),
			})
		expect(definition.diagnostics.filter(d => d.code === 'OPTIONAL_ROUTE_NEVER_DELIVERED'))
			.toEqual([
				{ code: 'OPTIONAL_ROUTE_NEVER_DELIVERED', severity: 'warning', path: ['routes', '0', 'to', '0'], message: 'Optional destination is always unavailable when triggered.' },
			])
		expect(definition.diagnostics.filter(d => d.code === 'DEAD_END_STATE')
			.every(d => Object.hasOwn(d, 'snapshot')))
			.toBe(true)
		expect(definition.diagnostics.filter(d => d.code !== 'DEAD_END_STATE')
			.every(d => !Object.hasOwn(d, 'snapshot')))
			.toBe(true)
		expect(definition.diagnostics.every(d => d.message.length > 0))
			.toBe(true)
	})

	it('accounts for a nested declaration exhausting the shared snapshot budget at its own path', () => {
		const result = defineLifecycle(synchronized, { validation: { maxSnapshots: 1 } })
		expect(result.valid)
			.toBe(false)
		expect(result.diagnostics)
			.toEqual([expect.objectContaining({
				code: 'VALIDATION_BUDGET_EXCEEDED',
				severity: 'incomplete',
				path: ['defs', 'switcher'],
				message: 'Validation snapshots budget exhausted.',
			})])
		expect(result.statistics)
			.toMatchObject({ materializedSnapshots: 1, verifiedModels: 0, status: 'partial' })
	})

	it('reports nonempty messages for exact contract violations and invalid limits', () => {
		const invalid = defineLifecycle({ ...synchronized, events: { conflict: [{ member: 'a', event: 'flip' }, { member: 'a', event: 'flip' }] } })
		expect(invalid.diagnostics.at(-1))
			.toMatchObject({ code: 'INPUT_CONFLICT', message: 'Multiple enabled events target the same member in one batch.' })
		const cycle = defineLifecycle({
			...synchronized,
			events: { run: [{ member: 'a', event: 'stay' }] },
			routes: [{ from: { member: 'a', signal: 'stay' }, to: [{ member: 'a', event: 'stay' }] }],
		})
		expect(cycle.diagnostics.at(-1))
			.toMatchObject({ code: 'NONTERMINATING_MACROSTEP', message: 'A complete semantic configuration recurs before the macrostep terminates.' })
		expect(() => defineLifecycle(leaf, { validation: { maxWork: -1 } }))
			.toThrow('Invalid validation limit: maxWork.')
		expect(() => defineLifecycle(leaf, { validation: { maxDepth: 129 } }))
			.toThrow('Validation depth must not exceed 128.')
	})

	it('charges compilation, reachable exploration and warnings to the same deterministic ledger', () => {
		// 一個 FSM、一個狀態、一條自我邊、沒有 signal。獨立計算：
		// 8 個資料節點 * 2；收集 1；解析掃描 1；DFS 2；
		// 編譯分派 1 + 狀態 1 + 邊遮罩 8；初始 1；
		// 發現 key 2 + enabled 1 + final 1；BFS 1；
		// 求值 2 + 既有目標的 key 2；warning 掃描 3；
		// 走訪用到的宣告 1 + 宣告掃描 1 = 45。
		const model = { kind: 'fsm', id: 'x', initial: 's', states: { s: { on: { go: 's' } } } } as const
		const result = valid(defineLifecycle(model))
		expect(result.statistics)
			.toMatchObject({ dataNodes: 8, compiledModels: 1, verifiedModels: 1, materializedSnapshots: 1, exploredTransitions: 1, maxMacrostepWork: 2, work: 45 })
		expect(defineLifecycle(model, { validation: { maxWork: 45 } }).valid)
			.toBe(true)
		const incomplete = defineLifecycle(model, { validation: { maxWork: 44 } })
		expect(incomplete.valid)
			.toBe(false)
		expect(incomplete.diagnostics.at(-1)?.severity)
			.toBe('incomplete')
	})
})

it('matches an independent nested DAG oracle over every reachable snapshot and public event', () => {
	type Bit = 0 | 1
	type Mode = 'flip' | 'on' | 'off'
	const bitLeaf = {
		kind: 'fsm',
		id: 'bit',
		initial: '0',
		states: {
			0: { on: { flip: '1', on: '1' } },
			1: { on: { flip: '0', off: '0' } },
		},
		emits: { pulse: { event: 'flip' } },
	} as const satisfies FSMConfig
	const layerArbitrary = fc.record({ mode: fc.constantFrom<Mode>('flip', 'on', 'off'), optional: fc.boolean() })
	fc.assert(fc.property(fc.array(layerArbitrary, { minLength: 1, maxLength: 3 }), (layers) => {
		// 宣告共用一個 bit 模型。每個巢狀 composition 轉發
		// 內層的 pulse，把它路由到自己的同層成員，並轉發內層所有的 flip。
		const defs: Record<string, LifecycleConfig> = { bit: bitLeaf }
		for (const [i, layer] of layers.entries()) {
			const events: Record<string, readonly { member: string, event: string }[]> = {
				step: [{ member: 'inner', event: i === 0 ? 'flip' : 'step' }],
				[`flip${i}`]: [{ member: 'peer', event: 'flip' }],
			}
			for (let j = 0; j < i; j++)
				events[`flip${j}`] = [{ member: 'inner', event: `flip${j}` }]
			defs[`layer${i}`] = {
				kind: 'composition',
				id: `layer${i}`,
				members: { inner: i === 0 ? 'bit' : `layer${i - 1}`, peer: 'bit' },
				events,
				routes: [{ from: { member: 'inner', signal: 'pulse' }, to: [{ member: 'peer', event: layer.mode, optional: layer.optional }] }],
				emits: { pulse: { member: 'inner', signal: 'pulse' } },
			}
		}
		const outer = defs[`layer${layers.length - 1}`]! as CompositionConfig
		// The root is the outermost declaration, not a wrapper with extra public behavior.
		const rootDefs = Object.fromEntries(Object.entries(defs)
			.filter(([key]) => key !== `layer${layers.length - 1}`))
		const config = { ...outer, defs: rootDefs }
		const definition = defineLifecycle(config)

		// Independent bit-vector oracle: recursively routed "step" toggles the
		// innermost bit and visits peers from inside out. Explicit flipN changes
		// exactly one peer. No engine, compiler or graph helper builds expectations.
		const initial = Array.from<Bit>({ length: layers.length + 1 })
			.fill(0)
		function snapshot(bits: readonly Bit[]): LifecycleSnapshot {
			let node: string | LifecycleSnapshot = String(bits[0])
			for (let i = 0; i < layers.length; i++)
				node = { inner: node, peer: String(bits[i + 1]) }
			return node as LifecycleSnapshot
		}
		const events = [...layers.map((_, i) => `flip${i}`), 'step']
		function next(bits: readonly Bit[], event: string): Bit[] | undefined {
			const target = [...bits]
			if (event !== 'step') {
				const i = Number(event.slice(4)) + 1
				target[i] = target[i] === 0 ? 1 : 0
				return target
			}
			target[0] = target[0] === 0 ? 1 : 0
			for (const [i, layer] of layers.entries()) {
				const peer = i + 1
				const before = bits[peer]
				if (layer.mode === 'flip') {
					target[peer] = before === 0 ? 1 : 0
				}
				else {
					const desired = layer.mode === 'on' ? 1 : 0
					if (before !== desired)
						target[peer] = desired
					else if (!layer.optional)
						return undefined
				}
			}
			return target
		}
		const queue = [initial]
		const seen = new Set([initial.join('')])
		let invalid = false
		for (const bits of queue) {
			for (const event of events) {
				const target = next(bits, event)
				if (!target) {
					invalid = true
					continue
				}
				const key = target.join('')
				if (!seen.has(key)) {
					seen.add(key)
					queue.push(target)
				}
			}
		}
		expect(definition.valid)
			.toBe(!invalid)
		if (invalid) {
			expect(definition.diagnostics.some(d => d.code === 'ROUTE_EVENT_UNAVAILABLE' && d.severity === 'error'))
				.toBe(true)
			return
		}
		assertValidLifecycle(definition)
		expect(new Set([...getReachableStates(definition)].map(s => JSON.stringify(s))))
			.toEqual(new Set(queue.map(bits => JSON.stringify(snapshot(bits)))))
		for (const bits of queue) {
			const source = snapshot(bits)
			expect(getEnabledEvents(definition, source))
				.toEqual(events)
			expect(isFinalState(definition, source))
				.toBe(false)
			for (const event of events) {
				const actual = transition(definition, source, event)!
				expect(actual.transition)
					.toEqual({ source, event, target: snapshot(next(bits, event)!) })
				expect(actual.signals)
					.toEqual(event === 'step' ? ['pulse'] : [])
			}
		}
	}), { seed: 20261130, numRuns: 100 })
})
