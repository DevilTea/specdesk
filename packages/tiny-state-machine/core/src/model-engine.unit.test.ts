import type { CompositionConfig, Config, FSMConfig, Route } from './config'
import type { CompiledModel } from './model-compiler'
import type { Evaluation, Snapshot, TransitionResult } from './model-engine'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { compileConfig } from './model-compiler'
import { enabledEvents, EngineBudget, EngineBudgetExceeded, evaluateTransition, initialSnapshot, isFinalSnapshot, snapshotKey } from './model-engine'

function compile(config: Config): CompiledModel {
	const compilation = compileConfig(config)
	expect(compilation.diagnostics)
		.toEqual([])
	if (!compilation.compiled)
		throw new Error('Fixture must compile.')
	return compilation.root
}

function budget(maxWork = 1_000_000, maxDepth = 128) {
	return new EngineBudget(maxWork, maxDepth)
}

function initial(model: CompiledModel) {
	return initialSnapshot(model, budget())
}

function evaluate(model: CompiledModel, snapshot: Snapshot, event: string) {
	return evaluateTransition(model, snapshot, event, budget())
}

function success(outcome: Evaluation): TransitionResult {
	expect(outcome.status)
		.toBe('success')
	if (outcome.status !== 'success')
		throw new Error('Expected successful macrostep.')
	return outcome.result
}

function failure(outcome: Evaluation) {
	expect(outcome.status)
		.toBe('error')
	if (outcome.status !== 'error')
		throw new Error('Expected behavioral error.')
	return outcome.failure
}

const download = {
	kind: 'fsm',
	id: 'download',
	initial: 'idle',
	states: {
		idle: { on: { start: 'loading' } },
		loading: { on: { finish: 'done', repeat: 'loading' } },
		done: { type: 'final' },
	},
	emits: {
		finished: { source: 'loading', event: 'finish', target: 'done' },
		repeated: { event: 'repeat' },
		alsoRepeated: { source: 'loading', target: 'loading' },
	},
} as const satisfies FSMConfig

const processor = {
	kind: 'fsm',
	id: 'processor',
	initial: 'idle',
	states: { idle: { on: { start: 'processing' } }, processing: { on: { finish: 'done' } }, done: { type: 'final' } },
} as const satisfies FSMConfig

const pipeline = {
	kind: 'composition',
	id: 'pipeline',
	members: { file: 'download', worker: 'processor' },
	events: {
		start: [{ member: 'file', event: 'start' }],
		finishDownload: [{ member: 'file', event: 'finish' }],
		finishProcessing: [{ member: 'worker', event: 'finish' }],
	},
	routes: [{ from: { member: 'file', signal: 'finished' }, to: [{ member: 'worker', event: 'start' }] }],
	emits: { downloaded: { member: 'file', signal: 'finished' }, completed: { final: true } },
	finalMembers: ['file', 'worker'],
} as const satisfies CompositionConfig

describe('pure FSM and recursive composition', () => {
	it('wraps a standalone FSM snapshot, preserves self-transitions and emits all matching signals', () => {
		const model = compile(download)
		const state = initial(model)
		expect(state)
			.toEqual({ download: 'idle' })
		expect(Object.isFrozen(state))
			.toBe(true)
		expect(enabledEvents(model, state, budget()))
			.toEqual(['start'])
		expect(isFinalSnapshot(model, state, budget()))
			.toBe(false)
		expect(evaluate(model, state, 'finish'))
			.toEqual({ status: 'unavailable' })
		expect(evaluate(model, state, 'missing'))
			.toEqual({ status: 'unavailable' })
		const started = success(evaluate(model, state, 'start'))
		expect(started)
			.toEqual({ transition: { source: { download: 'idle' }, event: 'start', target: { download: 'loading' } }, signals: [], trace: [] })
		expect(enabledEvents(model, started.transition.target, budget()))
			.toEqual(['finish', 'repeat'])
		const repeated = success(evaluate(model, started.transition.target, 'repeat'))
		expect(repeated)
			.toEqual({ transition: { source: { download: 'loading' }, event: 'repeat', target: { download: 'loading' } }, signals: ['alsoRepeated', 'repeated'], trace: [] })
		const finished = success(evaluate(model, repeated.transition.target, 'finish'))
		expect(finished.signals)
			.toEqual(['finished'])
		expect(finished.transition.target)
			.toEqual({ download: 'done' })
		expect(isFinalSnapshot(model, finished.transition.target, budget()))
			.toBe(true)
		expect(enabledEvents(model, finished.transition.target, budget()))
			.toEqual([])
		expect(evaluate(model, finished.transition.target, 'repeat'))
			.toEqual({ status: 'unavailable' })
		expect(state)
			.toEqual({ download: 'idle' })
		for (const value of [finished, finished.transition, finished.transition.source, finished.transition.target, finished.signals, finished.trace]) {
			expect(Object.isFrozen(value))
				.toBe(true)
		}
	})

	it('executes the specification pipeline without exposing intermediate snapshots to the parent', () => {
		const model = compile({
			kind: 'composition',
			id: 'application',
			defs: { download, processor, pipeline },
			members: { foreground: 'pipeline', background: 'pipeline' },
			events: {
				startAll: [{ member: 'foreground', event: 'start' }, { member: 'background', event: 'start' }],
				finishForegroundDownload: [{ member: 'foreground', event: 'finishDownload' }],
				finishForegroundProcessing: [{ member: 'foreground', event: 'finishProcessing' }],
				finishBackgroundDownload: [{ member: 'background', event: 'finishDownload' }],
				finishBackgroundProcessing: [{ member: 'background', event: 'finishProcessing' }],
			},
			emits: { foregroundCompleted: { member: 'foreground', signal: 'completed' }, completed: { final: true } },
			finalMembers: ['foreground', 'background'],
		})
		const state = initial(model)
		expect(state)
			.toEqual({ foreground: { file: 'idle', worker: 'idle' }, background: { file: 'idle', worker: 'idle' } })
		const start = success(evaluate(model, state, 'startAll'))
		expect(Object.keys(start.trace[0]!.transitions))
			.toEqual(['background', 'foreground'])
		expect(start.transition.target)
			.toEqual({ foreground: { file: 'loading', worker: 'idle' }, background: { file: 'loading', worker: 'idle' } })
		const downloaded = success(evaluate(model, start.transition.target, 'finishForegroundDownload'))
		expect(downloaded.trace)
			.toHaveLength(1)
		const child = downloaded.trace[0]!.transitions.foreground!
		expect(child.signals)
			.toEqual(['downloaded'])
		expect(child.trace)
			.toEqual([
				{ transitions: { file: { transition: { source: { download: 'loading' }, event: 'finish', target: { download: 'done' } }, signals: ['finished'], trace: [] } }, skipped: [] },
				{ transitions: { worker: { transition: { source: { processor: 'idle' }, event: 'start', target: { processor: 'processing' } }, signals: [], trace: [] } }, skipped: [] },
			])
		expect(downloaded.transition.target)
			.toEqual({ foreground: { file: 'done', worker: 'processing' }, background: { file: 'loading', worker: 'idle' } })
		expect(downloaded.signals)
			.toEqual([])
		const fg = success(evaluate(model, downloaded.transition.target, 'finishForegroundProcessing'))
		expect(fg.signals)
			.toEqual(['foregroundCompleted'])
		expect(isFinalSnapshot(model, fg.transition.target, budget()))
			.toBe(false)
		const bgDownload = success(evaluate(model, fg.transition.target, 'finishBackgroundDownload'))
		const bg = success(evaluate(model, bgDownload.transition.target, 'finishBackgroundProcessing'))
		expect(bg.signals)
			.toEqual(['completed'])
		expect(isFinalSnapshot(model, bg.transition.target, budget()))
			.toBe(true)
		expect(enabledEvents(model, bg.transition.target, budget()))
			.toEqual([])
		expect(evaluate(model, bg.transition.target, 'startAll'))
			.toEqual({ status: 'unavailable' })
		expect(state)
			.toEqual({ foreground: { file: 'idle', worker: 'idle' }, background: { file: 'idle', worker: 'idle' } })
		for (const value of [start.transition.target, start.transition.target.foreground, downloaded.trace[0], downloaded.trace[0]!.transitions, child.trace[0], child.trace[0]!.skipped]) {
			expect(Object.isFrozen(value))
				.toBe(true)
		}
	})

	it('distinguishes initial final, dead end and a composition without completion contract', () => {
		const final = { kind: 'fsm', id: 'final', initial: 'done', states: { done: { type: 'final' } } } as const
		const dead = { kind: 'fsm', id: 'dead', initial: 'idle', states: { idle: {} } } as const
		const config = { kind: 'composition', id: 'root', defs: { final, dead }, members: { x: 'final', y: 'dead' } } as const
		const completed = compile({ ...config, finalMembers: ['x'], emits: { complete: { final: true } } })
		const incomplete = compile(config)
		expect(initial(completed))
			.toEqual({ x: 'done', y: 'idle' })
		expect(isFinalSnapshot(completed, initial(completed), budget()))
			.toBe(true)
		expect(isFinalSnapshot(incomplete, initial(incomplete), budget()))
			.toBe(false)
		expect(enabledEvents(incomplete, initial(incomplete), budget()))
			.toEqual([])
		expect(evaluate(completed, initial(completed), 'anything'))
			.toEqual({ status: 'unavailable' })
	})

	it('safely represents reserved and empty member/state/event/signal keys', () => {
		const config = JSON.parse('{"kind":"composition","id":"root","defs":{"constructor":{"kind":"fsm","id":"__proto__","initial":"","states":{"":{"on":{"__proto__":"constructor"}},"constructor":{"type":"final"}},"emits":{"":{"event":"__proto__"}}}},"members":{"__proto__":"constructor","":"constructor"},"events":{"":[{"member":"__proto__","event":"__proto__"}]},"emits":{"__proto__":{"member":"__proto__","signal":""}}}') as Config
		const model = compile(config)
		const state = initial(model)
		expect(Object.hasOwn(state, '__proto__'))
			.toBe(true)
		expect(Reflect.get(state, '__proto__'))
			.toBe('')
		const result = success(evaluate(model, state, ''))
		expect(Object.hasOwn(result.transition.target, '__proto__'))
			.toBe(true)
		expect(Reflect.get(result.transition.target, '__proto__'))
			.toBe('constructor')
		expect(result.transition.target[''])
			.toBe('')
		expect(result.signals)
			.toEqual(['__proto__'])
		expect(Object.hasOwn(result.trace[0]!.transitions, '__proto__'))
			.toBe(true)
		expect(Object.hasOwn((Reflect.get(result.trace[0]!.transitions, '__proto__') as TransitionResult).transition.target, '__proto__'))
			.toBe(true)
	})
})

const switcher = {
	kind: 'fsm',
	id: 'switch',
	initial: 'off',
	states: { off: { on: { on: 'on', flip: 'on', stay: 'off' } }, on: { on: { off: 'off', flip: 'off', stay: 'on' } } },
	emits: { on: { event: 'on' }, off: { event: 'off' }, flip: { event: 'flip' }, stay: { event: 'stay' } },
} as const satisfies FSMConfig

function pair(routes: readonly Route[], events: CompositionConfig['events'] = { go: [{ member: 'a', event: 'on' }, { member: 'b', event: 'on' }] }) {
	return compile({ kind: 'composition', id: 'pair', defs: { switcher }, members: { a: 'switcher', b: 'switcher' }, events, routes, emits: { aOn: { member: 'a', signal: 'on' }, bOn: { member: 'b', signal: 'on' }, bOff: { member: 'b', signal: 'off' } } })
}

describe('batch scheduling', () => {
	it('requires every public destination to be enabled; duplicates are not silently deduplicated', () => {
		const model = pair([], { go: [{ member: 'a', event: 'on' }, { member: 'b', event: 'off' }], duplicate: [{ member: 'a', event: 'on' }, { member: 'a', event: 'on' }] })
		const state = initial(model)
		expect(enabledEvents(model, state, budget()))
			.toEqual(['duplicate'])
		expect(evaluate(model, state, 'go'))
			.toEqual({ status: 'unavailable' })
		const conflict = failure(evaluate(model, state, 'duplicate'))
		expect(conflict.code)
			.toBe('INPUT_CONFLICT')
		expect(conflict.related.map(input => input.origin))
			.toEqual([{ kind: 'event', destinationIndex: 0 }, { kind: 'event', destinationIndex: 1 }])
		expect(conflict.frames[0]!.trace)
			.toEqual([])
		expect(conflict.frames[0]!.working)
			.toEqual(state)
	})

	it('evaluates a subsequent batch against the merged state and rejects required failure atomically', () => {
		const model = pair([{ from: { member: 'a', signal: 'on' }, to: [{ member: 'b', event: 'on' }] }])
		const state = initial(model)
		const outcome = evaluate(model, state, 'go')
		expect(outcome).not.toHaveProperty('result')
		const invalid = failure(outcome)
		expect(invalid.code)
			.toBe('ROUTE_EVENT_UNAVAILABLE')
		expect(invalid.frames[0])
			.toMatchObject({ event: 'go', source: { a: 'off', b: 'off' }, working: { a: 'on', b: 'on' }, memberPath: [], modelPath: [] })
		expect(invalid.frames[0]!.trace)
			.toHaveLength(1)
		expect(invalid.related)
			.toEqual([{ member: 'b', event: 'on', optional: false, origin: { kind: 'route', from: { member: 'a', signal: 'on' }, routeIndex: 0, destinationIndex: 0 } }])
		expect(state)
			.toEqual({ a: 'off', b: 'off' })
	})

	it('skips an unavailable optional destination before conflict detection', () => {
		const model = pair([{ from: { member: 'a', signal: 'on' }, to: [{ member: 'b', event: 'on', optional: true }, { member: 'b', event: 'off' }] }])
		const result = success(evaluate(model, initial(model), 'go'))
		expect(result.transition.target)
			.toEqual({ a: 'on', b: 'off' })
		expect(result.signals)
			.toEqual(['aOn', 'bOn', 'bOff'])
		expect(result.trace)
			.toHaveLength(2)
		expect(result.trace[1])
			.toEqual({
				transitions: { b: { transition: { source: { switch: 'on' }, event: 'off', target: { switch: 'off' } }, signals: ['off'], trace: [] } },
				skipped: [{ from: { member: 'a', signal: 'on' }, to: { member: 'b', event: 'on' }, reason: 'unavailable', routeIndex: 0, destinationIndex: 0 }],
			})
		expect(Object.isFrozen(result.trace[1]!.skipped[0]))
			.toBe(true)
		expect(Object.isFrozen(result.trace[1]!.skipped[0]!.to))
			.toBe(true)
	})

	it('records an all-skipped batch without inventing transitions or signals', () => {
		const model = pair([{ from: { member: 'a', signal: 'on' }, to: [{ member: 'b', event: 'on', optional: true }] }])
		const result = success(evaluate(model, initial(model), 'go'))
		expect(result.transition.target)
			.toEqual({ a: 'on', b: 'on' })
		expect(result.signals)
			.toEqual(['aOn', 'bOn'])
		expect(result.trace[1]!.transitions)
			.toEqual({})
		expect(result.trace[1]!.skipped)
			.toHaveLength(1)
	})

	it('conflicts when two enabled inputs target the same member, including identical events and optional enabled events', () => {
		for (const destinations of [
			[{ member: 'b', event: 'off' }, { member: 'b', event: 'off' }],
			[{ member: 'b', event: 'off', optional: true }, { member: 'b', event: 'flip' }],
		]) {
			const model = pair([{ from: { member: 'a', signal: 'on' }, to: destinations }])
			const result = failure(evaluate(model, initial(model), 'go'))
			expect(result.code)
				.toBe('INPUT_CONFLICT')
			expect(result.related)
				.toHaveLength(2)
			expect(result.frames[0]!.working)
				.toEqual({ a: 'on', b: 'on' })
			expect(result.frames[0]!.trace)
				.toHaveLength(1)
		}
	})

	it('reports required unavailable before a simultaneous active conflict', () => {
		const model = pair([{ from: { member: 'a', signal: 'on' }, to: [{ member: 'b', event: 'off' }, { member: 'b', event: 'flip' }, { member: 'b', event: 'on' }] }])
		const result = failure(evaluate(model, initial(model), 'go'))
		expect(result.code)
			.toBe('ROUTE_EVENT_UNAVAILABLE')
		expect(result.related.map(input => input.event))
			.toEqual(['on'])
	})

	it('does not use declaration order to prioritize or sort time-separated signals', () => {
		const first = pair([], { go: [{ member: 'a', event: 'on' }, { member: 'b', event: 'on' }] })
		const second = pair([], { go: [{ member: 'b', event: 'on' }, { member: 'a', event: 'on' }] })
		expect(success(evaluate(first, initial(first), 'go')))
			.toEqual(success(evaluate(second, initial(second), 'go')))
		const routed = pair([{ from: { member: 'a', signal: 'on' }, to: [{ member: 'b', event: 'off' }] }])
		expect(success(evaluate(routed, initial(routed), 'go')).signals)
			.toEqual(['aOn', 'bOn', 'bOff'])
	})
})

const sequence = {
	kind: 'fsm',
	id: 'sequence',
	initial: 'zero',
	states: { zero: { on: { next: 'one' } }, one: { on: { next: 'two' } }, two: { type: 'final' } },
	emits: { tick: { event: 'next' } },
} as const satisfies FSMConfig

const child = {
	kind: 'composition',
	id: 'child',
	members: { seq: 'sequence' },
	events: { run: [{ member: 'seq', event: 'next' }] },
	routes: [{ from: { member: 'seq', signal: 'tick' }, to: [{ member: 'seq', event: 'next', optional: true }] }],
	emits: { tick: { member: 'seq', signal: 'tick' }, done: { final: true } },
	finalMembers: ['seq'],
} as const satisfies CompositionConfig

describe('nested signals and completion', () => {
	it('preserves signal multiplicity through a complete child macrostep and closes the final child', () => {
		const model = compile({ kind: 'composition', id: 'root', defs: { sequence, child }, members: { child: 'child' }, events: { run: [{ member: 'child', event: 'run' }] }, emits: { tick: { member: 'child', signal: 'tick' }, done: { member: 'child', signal: 'done' } } })
		const result = success(evaluate(model, initial(model), 'run'))
		expect(result.signals)
			.toEqual(['done', 'tick', 'tick'])
		expect(result.trace)
			.toHaveLength(1)
		const nested = result.trace[0]!.transitions.child!
		expect(nested.signals)
			.toEqual(['tick', 'tick', 'done'])
		expect(nested.trace)
			.toHaveLength(3)
		expect(nested.trace[2]!.skipped)
			.toHaveLength(1)
		expect(nested.transition.target)
			.toEqual({ seq: 'two' })
		expect(isFinalSnapshot(model, result.transition.target, budget()))
			.toBe(false)
		expect(enabledEvents(model, result.transition.target, budget()))
			.toEqual([])
	})

	it('routes repeated child signals into a parent conflict without serializing or deduplicating', () => {
		const model = compile({
			kind: 'composition',
			id: 'root',
			defs: { sequence, child, switcher },
			members: { child: 'child', sink: 'switcher' },
			events: { run: [{ member: 'child', event: 'run' }] },
			routes: [{ from: { member: 'child', signal: 'tick' }, to: [{ member: 'sink', event: 'flip' }] }],
		})
		const result = failure(evaluate(model, initial(model), 'run'))
		expect(result.code)
			.toBe('INPUT_CONFLICT')
		expect(result.related)
			.toHaveLength(2)
		expect(result.related[0])
			.toEqual(result.related[1])
		expect(result.frames[0]!.trace[0]!.transitions.child!.signals)
			.toEqual(['tick', 'tick', 'done'])
	})

	it('drains routes after completion conditions become satisfied before emitting final', () => {
		const model = compile({
			kind: 'composition',
			id: 'root',
			defs: { sequence, switcher },
			members: { seq: 'sequence', aux: 'switcher' },
			events: { next: [{ member: 'seq', event: 'next' }], toggle: [{ member: 'aux', event: 'flip' }] },
			routes: [{ from: { member: 'seq', signal: 'tick' }, to: [{ member: 'aux', event: 'flip' }] }],
			emits: { done: { final: true }, aux: { member: 'aux', signal: 'flip' } },
			finalMembers: ['seq'],
		})
		const one = success(evaluate(model, initial(model), 'next'))
		expect(one.signals)
			.toEqual(['aux'])
		const two = success(evaluate(model, one.transition.target, 'next'))
		expect(two.transition.target)
			.toEqual({ aux: 'off', seq: 'two' })
		expect(two.trace)
			.toHaveLength(2)
		expect(two.signals)
			.toEqual(['aux', 'done'])
		expect(isFinalSnapshot(model, two.transition.target, budget()))
			.toBe(true)
		expect(evaluate(model, two.transition.target, 'toggle'))
			.toEqual({ status: 'unavailable' })
	})

	it('propagates nested behavioral errors with declaration and member paths and partial traces', () => {
		const broken = { ...child, routes: [{ from: { member: 'seq', signal: 'tick' }, to: [{ member: 'seq', event: 'next' }] }] } as const
		const model = compile({
			kind: 'composition',
			id: 'root',
			defs: { sequence, broken },
			members: { foreground: 'broken' },
			events: { run: [{ member: 'foreground', event: 'run' }] },
		})
		const result = failure(evaluate(model, initial(model), 'run'))
		expect(result.code)
			.toBe('ROUTE_EVENT_UNAVAILABLE')
		expect(result.frames.map(frame => [frame.modelPath, frame.memberPath, frame.trace.length]))
			.toEqual([[[], [], 0], [['defs', 'broken'], ['foreground'], 2]])
		expect(result.frames[1]!.working)
			.toEqual({ seq: 'two' })
		expect(result.frames[1]!.pending)
			.toEqual(result.related)
	})
})

describe('recurrence and work limits', () => {
	it('does not confuse unchanged state with recurrence if the pending event changes', () => {
		const model = compile({
			kind: 'composition',
			id: 'root',
			defs: { leaf: { kind: 'fsm', id: 'leaf', initial: 'idle', states: { idle: { on: { first: 'idle', second: 'idle' } } }, emits: { next: { event: 'first' } } } },
			members: { leaf: 'leaf' },
			events: { run: [{ member: 'leaf', event: 'first' }] },
			routes: [{ from: { member: 'leaf', signal: 'next' }, to: [{ member: 'leaf', event: 'second' }] }],
		})
		const state = initial(model)
		const result = success(evaluate(model, state, 'run'))
		expect(result.transition.target)
			.toEqual(state)
		expect(result.trace.map(step => step.transitions.leaf!.transition.event))
			.toEqual(['first', 'second'])
	})

	it('detects recurrence of the complete state and pending multiset, ignoring route origin', () => {
		const model = pair([{ from: { member: 'a', signal: 'stay' }, to: [{ member: 'a', event: 'stay' }] }], { loop: [{ member: 'a', event: 'stay' }] })
		const state = initial(model)
		const result = failure(evaluate(model, state, 'loop'))
		expect(result.code)
			.toBe('NONTERMINATING_MACROSTEP')
		expect(result.cycleStart)
			.toBe(0)
		expect(result.frames[0]!.trace)
			.toHaveLength(1)
		expect(result.frames[0]!.pending[0]!.origin)
			.toEqual({ kind: 'route', from: { member: 'a', signal: 'stay' }, routeIndex: 0, destinationIndex: 0 })
		expect(result.frames[0]!.working)
			.toEqual(state)
		expect(evaluateTransition(model, state, 'loop', budget(1)))
			.toEqual({ status: 'incomplete', limit: 'work' })
	})

	it('accounts for work across calls and bounds expansion depth', () => {
		const model = compile(download)
		const exact = budget(1)
		expect(initialSnapshot(model, exact))
			.toEqual({ download: 'idle' })
		expect(exact.used)
			.toBe(1)
		expect(() => initialSnapshot(model, exact))
			.toThrow(EngineBudgetExceeded)
		expect(evaluateTransition(model, initial(model), 'start', exact))
			.toEqual({ status: 'incomplete', limit: 'work' })
		const nested = pair([])
		expect(() => initialSnapshot(nested, budget(100, 0)))
			.toThrow('Engine depth budget exhausted.')
		expect(evaluateTransition(nested, initial(nested), 'go', budget(100, 0)))
			.toEqual({ status: 'incomplete', limit: 'depth' })
		expect(() => enabledEvents(nested, initial(nested), budget(0)))
			.toThrow(EngineBudgetExceeded)
		for (const [work, depth] of [[-1, 0], [1.5, 0], [Infinity, 0], [1, -1], [1, 1.5], [1, 129]]) {
			expect(() => new EngineBudget(work!, depth!))
				.toThrow(RangeError)
		}
	})
})

type Member = 'a' | 'b'
type LocalEvent = 'on' | 'off' | 'flip' | 'stay'
interface OracleInput { member: Member, event: LocalEvent, optional: boolean }
interface OracleRoute { from: { member: Member, signal: LocalEvent }, to: readonly OracleInput[] }
type OracleState = Record<Member, 'off' | 'on'>

// Deliberately independent of the compiler, engine state representation,
// transition lookup, canonicalization, trace construction and scheduler helpers.
function oracle(source: OracleState, inputs: readonly OracleInput[], routes: readonly OracleRoute[]) {
	const available = (state: OracleState, input: OracleInput) =>
		input.event === 'flip' || input.event === 'stay' || (input.event === 'on' ? state[input.member] === 'off' : state[input.member] === 'on')
	if (!inputs.every(input => available(source, input)))
		return { status: 'unavailable' } as const
	const state = { ...source }
	let pending = [...inputs]
	const seen = new Set<string>()
	const signals: string[] = []
	const steps: { members: Member[], skipped: number }[] = []
	while (pending.length > 0) {
		const counts = new Map<string, number>()
		for (const input of pending) {
			const key = [input.member, input.event, input.optional].join(':')
			counts.set(key, (counts.get(key) ?? 0) + 1)
		}
		const key = JSON.stringify([state.a, state.b, [...counts].sort()])
		if (seen.has(key))
			return { status: 'error', code: 'NONTERMINATING_MACROSTEP' } as const
		seen.add(key)
		if (pending.some(input => !input.optional && !available(state, input)))
			return { status: 'error', code: 'ROUTE_EVENT_UNAVAILABLE' } as const
		const active = pending.filter(input => available(state, input))
		if (active.filter(input => input.member === 'a').length > 1 || active.filter(input => input.member === 'b').length > 1)
			return { status: 'error', code: 'INPUT_CONFLICT' } as const
		const batch: string[] = []
		const next: OracleInput[] = []
		for (const input of active) {
			if (input.event === 'on')
				state[input.member] = 'on'
			else if (input.event === 'off')
				state[input.member] = 'off'
			else if (input.event === 'flip')
				state[input.member] = state[input.member] === 'on' ? 'off' : 'on'
			batch.push(`${input.member}:${input.event}`)
			for (const route of routes) {
				if (route.from.member === input.member && route.from.signal === input.event)
					next.push(...route.to)
			}
		}
		signals.push(...batch.sort())
		steps.push({ members: active.map(input => input.member)
			.sort(), skipped: pending.length - active.length })
		pending = next
	}
	return { status: 'success', state, signals, steps } as const
}

describe('independent bounded reference model', () => {
	it('agrees for generated routing graphs, all four snapshots and generated external batches', () => {
		const member = fc.constantFrom<Member>('a', 'b')
		const event = fc.constantFrom<LocalEvent>('on', 'off', 'flip', 'stay')
		const destination = fc.record({ member, event, optional: fc.boolean() })
		const route = fc.record({ from: fc.record({ member, signal: event }), to: fc.array(destination, { minLength: 1, maxLength: 3 }) })
		const external = fc.array(fc.record({ member, event }), { minLength: 1, maxLength: 3 })
		fc.assert(fc.property(fc.array(route, { maxLength: 6 }), external, (routes, inputs) => {
			const model = compile({
				kind: 'composition',
				id: 'pair',
				defs: { switcher },
				members: { a: 'switcher', b: 'switcher' },
				events: { go: inputs },
				routes,
				emits: Object.fromEntries((['a', 'b'] as const).flatMap(member => (['on', 'off', 'flip', 'stay'] as const).map(signal => [`${member}:${signal}`, { member, signal }]))),
			})
			for (const a of ['off', 'on'] as const) {
				for (const b of ['off', 'on'] as const) {
					const source = Object.freeze({ a, b })
					const expected = oracle(source, inputs.map(input => ({ ...input, optional: false })), routes)
					const actual = evaluate(model, source, 'go')
					expect(actual.status)
						.toBe(expected.status)
					if (expected.status === 'error') {
						expect(failure(actual).code)
							.toBe(expected.code)
					}
					else if (expected.status === 'success') {
						const result = success(actual)
						expect(result.transition)
							.toEqual({ source, event: 'go', target: expected.state })
						expect(result.signals)
							.toEqual(expected.signals)
						expect(result.trace.map(step => ({ members: Object.keys(step.transitions), skipped: step.skipped.length })))
							.toEqual(expected.steps)
					}
					expect(source)
						.toEqual({ a, b })
				}
			}
		}), { seed: 20261130, numRuns: 300 })
	})
})

it('canonicalizes arbitrary own-key order and bounds recursive key construction', () => {
	const a = JSON.parse('{"x.y":"s","__proto__":{"":"x"},"2":"z","10":"a"}') as Snapshot
	const b = JSON.parse('{"10":"a","2":"z","__proto__":{"":"x"},"x.y":"s"}') as Snapshot
	const c = JSON.parse('{"x":{"y":"s"},"__proto__":{"":"x"},"2":"z","10":"a"}') as Snapshot
	expect(snapshotKey(a, budget()))
		.toBe(snapshotKey(b, budget()))
	expect(snapshotKey(a, budget())).not.toBe(snapshotKey(c, budget()))
	expect(snapshotKey({ a: 'b' }, budget())).not.toBe(snapshotKey({ a: { b: '' } }, budget()))
	expect(() => snapshotKey(a, budget(100, 1)))
		.toThrow('Engine depth budget exhausted.')
	expect(() => snapshotKey(a, budget(100, 2))).not.toThrow()
})

it('enforces depth during final and enabled-event inspection independently of snapshot construction', () => {
	const model = compile({
		kind: 'composition',
		id: 'root',
		defs: { download },
		members: { child: 'download' },
		events: { start: [{ member: 'child', event: 'start' }] },
		finalMembers: ['child'],
	})
	const state = initial(model)
	expect(() => isFinalSnapshot(model, state, budget(100, 0)))
		.toThrow('Engine depth budget exhausted.')
	expect(() => enabledEvents(model, state, budget(100, 0)))
		.toThrow('Engine depth budget exhausted.')
	expect(isFinalSnapshot(model, state, budget(100, 1)))
		.toBe(false)
	expect(enabledEvents(model, state, budget(100, 1)))
		.toEqual(['start'])
})
