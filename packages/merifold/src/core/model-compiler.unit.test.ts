import type { CompositionConfig, FSMConfig } from './config'
import type { CompilationResult, CompiledComposition } from './model-compiler'
import Ajv from 'ajv'
import * as fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import schema from '../../schema.json'
import { assertValidDefinition, createRuntime } from './index'
import { EngineBudget } from './model-budget'
import { compileConfig } from './model-compiler'

const download = {
	kind: 'fsm',
	id: 'download',
	initial: 'idle',
	states: {
		idle: { on: { start: 'loading' } },
		loading: { on: { finish: 'done', repeat: 'loading' } },
		done: { type: 'final' },
	},
	emits: { completed: { source: 'loading', event: 'finish', target: 'done' }, repeated: { event: 'repeat' } },
} as const satisfies FSMConfig

const pipeline = {
	kind: 'composition',
	id: 'pipeline',
	members: { image: 'download', video: 'download' },
	events: { start: [{ member: 'image', event: 'start' }], finish: [{ member: 'image', event: 'finish' }] },
	routes: [{ from: { member: 'image', signal: 'completed' }, to: [{ member: 'video', event: 'start', optional: true }] }],
	emits: { imageCompleted: { member: 'image', signal: 'completed' }, completed: { final: true } },
	finalMembers: ['image', 'video'],
} as const satisfies CompositionConfig

const app = {
	kind: 'composition',
	id: 'app',
	defs: { pipeline, download },
	members: { foreground: 'pipeline', background: 'pipeline' },
	events: { start: [{ member: 'foreground', event: 'start' }, { member: 'background', event: 'start' }] },
	emits: { completed: { member: 'foreground', signal: 'completed' } },
} as const satisfies CompositionConfig

function success(input: unknown): Extract<CompilationResult, { compiled: true }> {
	const result = compileConfig(input)
	expect(result.diagnostics)
		.toEqual([])
	if (!result.compiled)
		throw new Error('Expected compiled model.')
	return result
}

function composition(result: Extract<CompilationResult, { compiled: true }>): CompiledComposition {
	if (result.root.kind !== 'composition')
		throw new Error('Expected composition.')
	return result.root
}

describe('model compilation', () => {
	it('compiles FSM public events, signal selectors, initial and final metadata', () => {
		const result = success(download)
		expect(result.root.kind)
			.toBe('fsm')
		if (result.root.kind !== 'fsm')
			throw new Error('Expected FSM.')
		expect(result.root.id)
			.toBe('download')
		expect(result.root.initial)
			.toBe('idle')
		expect([...result.root.eventNames])
			.toEqual(['start', 'finish', 'repeat'])
		expect([...result.root.signalNames])
			.toEqual(['completed', 'repeated'])
		expect(result.root.states.get('done'))
			.toEqual({ final: true, transitions: new Map() })
		expect(result.root.states.get('loading')?.transitions.get('repeat'))
			.toBe('loading')
		expect(result.root.emits.get('completed'))
			.toEqual(download.emits.completed)
		expect(result.root.hasFinal)
			.toBe(true)
		expect(result.models)
			.toEqual([result.root])
	})

	it('compiles nested forward references and reuses a model by declaration identity', () => {
		const result = success(app)
		const root = composition(result)
		const foreground = root.members.get('foreground')
		expect(root.members.get('background'))
			.toBe(foreground)
		if (foreground?.kind !== 'composition')
			throw new Error('Expected pipeline.')
		expect(foreground.members.get('image'))
			.toBe(foreground.members.get('video'))
		expect(foreground.members.get('image')?.id)
			.toBe('download')
		expect(foreground.path)
			.toEqual(['defs', 'pipeline'])
		expect(foreground.finalMembers)
			.toEqual(['image', 'video'])
		expect(foreground.routes)
			.toEqual(pipeline.routes)
		expect(foreground.events.get('finish'))
			.toEqual(pipeline.events.finish)
		expect(foreground.emits.get('completed'))
			.toEqual({ final: true })
		expect(root.hasFinal)
			.toBe(false)
		expect(root.finalMembers)
			.toBeUndefined()
		expect(result.models.map(model => model.id))
			.toEqual(['download', 'pipeline', 'app'])
		// Structural compilation is not an executable definition.
		expect(result).not.toHaveProperty('valid')
		expect(() => assertValidDefinition(result as never))
			.toThrow()
		expect(() => createRuntime({ valid: true, data: result.data, diagnostics: [] } as never))
			.toThrow()
	})

	it('resolves the declaration scope, not the scope of the referencing member', () => {
		const shared = { kind: 'composition', id: 'shared', members: { item: 'leaf' } } as const
		const root = composition(success({
			kind: 'composition',
			id: 'root',
			defs: {
				shared,
				host: { kind: 'composition', id: 'host', defs: { leaf: { ...download, id: 'shadow' } }, members: { local: 'leaf', inherited: 'shared' } },
				leaf: download,
			},
			members: { host: 'host', shared: 'shared' },
		}))
		const host = root.members.get('host')
		if (host?.kind !== 'composition')
			throw new Error('Expected host.')
		expect(host.members.get('local')?.id)
			.toBe('shadow')
		const inherited = host.members.get('inherited')
		expect(inherited)
			.toBe(root.members.get('shared'))
		if (inherited?.kind !== 'composition')
			throw new Error('Expected shared.')
		expect(inherited.members.get('item')?.id)
			.toBe('download')
		expect(inherited.members.get('item')?.path)
			.toEqual(['defs', 'leaf'])
	})

	it('resolves shared raw configs separately at different declaration positions', () => {
		const reused = { kind: 'composition', id: 'same', members: { item: 'leaf' } }
		const makeHost = (id: string) => ({ kind: 'composition', id, defs: { reused, leaf: { ...download, id } }, members: { reused: 'reused' } })
		const root = composition(success({ kind: 'composition', id: 'root', defs: { a: makeHost('a'), b: makeHost('b') }, members: { a: 'a', b: 'b' } }))
		const get = (key: string) => {
			const host = root.members.get(key) as CompiledComposition
			return host.members.get('reused') as CompiledComposition
		}
		expect(get('a')).not.toBe(get('b'))
		expect(get('a').members.get('item')?.id)
			.toBe('a')
		expect(get('b').members.get('item')?.id)
			.toBe('b')
	})

	it('keeps all raw configuration data frozen, including metadata and special keys', () => {
		const input = JSON.parse('{"kind":"composition","id":"root","defs":{"__proto__":{"kind":"fsm","id":"constructor","initial":"","states":{"":{"on":{"__proto__":"constructor"}},"constructor":{"type":"final"}},"emits":{"":{"event":"__proto__"}}}},"members":{"":"__proto__","constructor":"__proto__"},"events":{"":[{"member":"","event":"__proto__"}]},"emits":{"__proto__":{"member":"","signal":""}},"metadata":{"nested":[1]}}')
		const result = success(input)
		expect(result.data)
			.toEqual(input)
		expect(result.data).not.toBe(input)
		const root = composition(result)
		expect([...root.members.keys()])
			.toEqual(['', 'constructor'])
		expect(root.eventNames.has(''))
			.toBe(true)
		expect(root.signalNames.has('__proto__'))
			.toBe(true)
		expect(Object.hasOwn((result.data as CompositionConfig).defs!, '__proto__'))
			.toBe(true)
		input.metadata.nested[0] = 99
		expect(result.data.metadata)
			.toEqual({ nested: [1] })
		expect(Object.isFrozen(result.data))
			.toBe(true)
		expect(Object.isFrozen(result.data.metadata))
			.toBe(true)
		expect(Object.isFrozen((result.data.metadata as { nested: unknown }).nested))
			.toBe(true)
	})

	it('allows no completion, no events and unmatched reachability while preserving declared edges', () => {
		const leaf = { kind: 'fsm', id: 'leaf', initial: 'idle', states: { idle: {}, other: { on: { loop: 'other' } } }, emits: { loop: { source: 'other' } } }
		const result = success({ kind: 'composition', id: 'root', defs: { leaf }, members: { leaf: 'leaf' }, events: {}, emits: {}, routes: [] })
		const root = composition(result)
		expect(root.events.size)
			.toBe(0)
		expect(root.emits.size)
			.toBe(0)
		expect(root.hasFinal)
			.toBe(false)
		expect(root.members.get('leaf')?.eventNames.has('loop'))
			.toBe(true)
	})

	it('does not deduplicate structurally legal repeated destinations', () => {
		const target = { member: 'file', event: 'start' }
		const root = composition(success({
			kind: 'composition',
			id: 'root',
			defs: { download },
			members: { file: 'download' },
			events: { start: [target, target] },
			routes: [{ from: { member: 'file', signal: 'completed' }, to: [{ ...target, optional: false }, { ...target, optional: true }] }],
		}))
		expect(root.events.get('start'))
			.toHaveLength(2)
		expect(root.routes[0]?.to)
			.toEqual([{ ...target, optional: false }, { ...target, optional: true }])
	})
})

describe('fSM signal selector index', () => {
	it('matches every non-empty combination exactly, including empty keys and aliases', () => {
		const selectors = {
			source: { source: '' },
			event: { event: '' },
			target: { target: 'a' },
			sourceEvent: { source: '', event: '' },
			sourceTarget: { source: '', target: 'a' },
			eventTarget: { event: '', target: 'a' },
			all: { source: '', event: '', target: 'a' },
			alias: { source: '', event: '', target: 'a' },
		}
		const fsm = { kind: 'fsm', id: 'f', initial: '', states: { '': { on: { '': 'a' } }, 'a': {} }, emits: selectors }
		const result = success(fsm)
		expect(result.root.signalNames.size)
			.toBe(8)
		const invalid = compileConfig({ ...fsm, emits: { ...selectors, invalid: { source: 'a', event: '' }, invalidAlias: { source: 'a', event: '' } } })
		expect(invalid.diagnostics.map(d => [d.code, d.path]))
			.toEqual([
				['UNMATCHED_SIGNAL_FILTER', ['emits', 'invalid']],
				['UNMATCHED_SIGNAL_FILTER', ['emits', 'invalidAlias']],
			])
	})

	it('agrees with an independent naive selector matcher on generated models', () => {
		const state = fc.constantFrom('', 'a', 'b')
		const event = fc.constantFrom('', 'go', '__proto__')
		const filter = fc.record({
			source: fc.oneof(state, fc.constant('missing')),
			event: fc.oneof(event, fc.constant('missing')),
			target: fc.oneof(state, fc.constant('missing')),
		}, { requiredKeys: [] })
			.filter(value => Object.keys(value).length > 0)
		const on = fc.dictionary(event, state, { maxKeys: 3 })
		fc.assert(fc.property(on, on, on, fc.array(filter, { minLength: 1, maxLength: 8 }), (first, second, third, filters) => {
			const states = { '': { on: first }, 'a': { on: second }, 'b': { on: third } }
			const emits = Object.fromEntries(filters.map((selector, i) => [String(i), selector]))
			const edges = Object.entries(states)
				.flatMap(([source, config]) => Object.entries(config.on)
					.map(([event, target]) => ({ source, event, target })))
			const expected = Object.entries(emits)
				.filter(([, selector]) => !edges.some(edge => Object.entries(selector)
					.every(([key, value]) => edge[key as keyof typeof edge] === value)))
				.map(([signal]) => signal)
				.sort()
			const result = compileConfig({ kind: 'fsm', id: 'f', initial: '', states, emits })
			expect(result.diagnostics.map(d => d.path[1])
				.sort())
				.toEqual(expected)
			expect(result.compiled)
				.toBe(expected.length === 0)
		}), { seed: 20261130, numRuns: 500 })
	})
})

describe('rejection boundaries', () => {
	it.each([
		[{ ...download, initial: 'missing' }, 'UNKNOWN_INITIAL_STATE', ['initial']],
		[{ ...download, states: { idle: { on: { go: 'missing' } } }, emits: {} }, 'UNKNOWN_TRANSITION_TARGET', ['states', 'idle', 'on', 'go']],
		[{ ...download, emits: { impossible: { source: 'idle', target: 'done' } } }, 'UNMATCHED_SIGNAL_FILTER', ['emits', 'impossible']],
		[{ ...app, members: { missing: 'absent' } }, 'UNKNOWN_DEFINITION', ['members', 'missing']],
		[{ ...app, events: { start: [{ member: 'foreground.image', event: 'start' }] } }, 'UNKNOWN_MEMBER', ['events', 'start', '0', 'member']],
		[{ ...app, events: { start: [{ member: 'foreground', event: 'missing' }] } }, 'UNKNOWN_EVENT', ['events', 'start', '0', 'event']],
		[{ ...app, emits: { missing: { member: 'foreground', signal: 'missing' } } }, 'UNKNOWN_SIGNAL', ['emits', 'missing', 'signal']],
		[{ ...app, emits: { completed: { final: true } } }, 'INVALID_FINAL_CONTRACT', ['emits', 'completed']],
		[{ ...app, finalMembers: ['missing'] }, 'UNKNOWN_MEMBER', ['finalMembers', '0']],
		[{ ...app, defs: { ...app.defs, unused: { ...download, initial: 'missing' } } }, 'UNKNOWN_INITIAL_STATE', ['defs', 'unused', 'initial']],
		[{ ...app, routes: [{ from: { member: 'foreground', signal: 'bad' }, to: [{ member: 'background', event: 'start' }] }] }, 'UNKNOWN_SIGNAL', ['routes', '0', 'from', 'signal']],
		[{ ...app, routes: [{ from: { member: 'foreground', signal: 'completed' }, to: [{ member: 'background', event: 'bad', optional: true }] }] }, 'UNKNOWN_EVENT', ['routes', '0', 'to', '0', 'event']],
		[{ ...app, defs: { ...app.defs, empty: { kind: 'fsm', id: 'empty', initial: 'idle', states: { idle: {} } } }, members: { ...app.members, empty: 'empty' }, finalMembers: ['empty'] }, 'INVALID_FINAL_CONTRACT', ['finalMembers', '0']],
	] as const)('reports reference errors %#', (input, code, path) => {
		const result = compileConfig(input)
		expect(result.compiled)
			.toBe(false)
		expect(result.data)
			.toBe(input)
		expect(result.diagnostics)
			.toEqual(expect.arrayContaining([expect.objectContaining({ code, path, severity: 'error', message: expect.stringMatching(/\S/) })]))
		expect(Object.isFrozen(result.diagnostics))
			.toBe(true)
		for (const diagnostic of result.diagnostics) {
			expect(Object.isFrozen(diagnostic))
				.toBe(true)
			expect(Object.isFrozen(diagnostic.path))
				.toBe(true)
		}
	})

	it('rejects missing outer bindings, direct cycles and indirect cycles, including unused declarations', () => {
		const comp = (key: string) => ({ kind: 'composition', id: key, members: { next: key } })
		for (const [defs, code, path] of [
			[{ a: comp('absent') }, 'UNKNOWN_DEFINITION', ['defs', 'a', 'members', 'next']],
			[{ a: comp('a') }, 'DEFINITION_CYCLE', ['defs', 'a', 'members', 'next']],
			[{ a: comp('b'), b: comp('a') }, 'DEFINITION_CYCLE', ['defs', 'b', 'members', 'next']],
		] as const) {
			const result = compileConfig({ kind: 'composition', id: 'root', defs: { ...defs, download }, members: { leaf: 'download' } })
			expect(result.compiled)
				.toBe(false)
			expect(result.diagnostics)
				.toEqual(expect.arrayContaining([expect.objectContaining({ code, path, message: expect.stringMatching(/\S/) })]))
		}
	})

	it('rejects non-JSON data without executing accessors', () => {
		const getter = vi.fn(() => 1)
		const cyclic: Record<string, unknown> = {}
		cyclic.self = cyclic
		const sparse = Array.from({ length: 2 })
		delete sparse[0]
		const hidden = Object.defineProperty({}, 'x', { value: 1 })
		const accessor = Object.defineProperty({}, 'x', { enumerable: true, get: getter })
		for (const value of [undefined, Number.NaN, Infinity, 1n, Symbol('x'), () => {}, new Date(), new Map(), cyclic, sparse, Object.assign([], { x: 1 }), hidden, accessor, Object.defineProperty({}, Symbol('x'), { value: 1 }), new Proxy({}, {
			ownKeys() {
				throw new Error('trap')
			},
		})]) {
			const input = { ...download, meta: value }
			const result = compileConfig(input)
			expect(result.compiled)
				.toBe(false)
			expect(result.data)
				.toBe(input)
			expect(result.diagnostics[0]?.code)
				.toBe('INVALID_DATA')
		}
		expect(getter).not.toHaveBeenCalled()
		expect(success(Object.assign(Object.create(null), download)).root.id)
			.toBe('download')
	})

	it('reports budget exhaustion as incomplete instead of a model error', () => {
		let metadata: unknown = 0
		for (let i = 0; i < 130; i++)
			metadata = { metadata }
		const result = compileConfig({ ...download, metadata })
		expect(result.compiled)
			.toBe(false)
		expect(result.diagnostics)
			.toEqual([expect.objectContaining({ code: 'VALIDATION_BUDGET_EXCEEDED', severity: 'incomplete', message: expect.stringMatching(/\S/) })])
		const wide = compileConfig({ ...download, metadata: Array.from({ length: 100_001 })
			.fill(0) })
		expect(wide.diagnostics[0]?.severity)
			.toBe('incomplete')
	})
})

describe('diagnostic contracts and ordering', () => {
	it.each([
		[null, 'INVALID_CONFIG', []],
		[{ ...download, kind: 'wrong' }, 'INVALID_CONFIG', ['kind']],
		[{ ...download, id: '' }, 'INVALID_ID', ['id']],
		[{ ...download, id: 1 }, 'INVALID_ID', ['id']],
		[{ ...download, initial: 1 }, 'INVALID_INITIAL', ['initial']],
		[{ ...download, states: {} }, 'INVALID_STATES', ['states']],
		[{ ...download, states: { idle: null } }, 'INVALID_STATE', ['states', 'idle']],
		[{ ...download, states: { idle: { type: 'wrong' } } }, 'INVALID_STATE_TYPE', ['states', 'idle', 'type']],
		[{ ...download, states: { idle: { on: { go: 1 } } } }, 'INVALID_TRANSITIONS', ['states', 'idle', 'on']],
		[{ ...download, states: { idle: { type: 'final', on: { go: 'idle' } } } }, 'FINAL_STATE_HAS_TRANSITIONS', ['states', 'idle', 'on']],
		[{ ...download, emits: { bad: { source: 'idle', target: 1 } } }, 'INVALID_CONFIG', ['emits', 'bad']],
		[{ ...download, emits: 1 }, 'INVALID_CONFIG', ['emits']],
		[{ ...download, defs: {} }, 'INVALID_CONFIG', ['defs']],
		[{ ...download, events: {} }, 'INVALID_CONFIG', ['events']],
		[{ ...download, routes: [] }, 'INVALID_CONFIG', ['routes']],
		[{ ...download, finalMembers: [] }, 'INVALID_CONFIG', ['finalMembers']],
		[{ ...app, states: {} }, 'INVALID_CONFIG', ['states']],
		[{ ...app, defs: null }, 'INVALID_CONFIG', ['defs']],
		[{ ...app, defs: { invalid: { ...download, id: '' } } }, 'INVALID_ID', ['defs', 'invalid', 'id']],
		[{ ...app, defs: { invalid: { ...download, states: { idle: { type: 'nested' } } } } }, 'INVALID_STATE_TYPE', ['defs', 'invalid', 'states', 'idle', 'type']],
		[{ ...app, members: {} }, 'INVALID_CONFIG', ['members']],
		[{ ...app, events: [] }, 'INVALID_CONFIG', ['events']],
		[{ ...app, events: { bad: [{ member: 1, event: 'start' }] } }, 'INVALID_CONFIG', ['events', 'bad']],
		[{ ...app, events: { bad: [{ member: 'foreground', event: 1 }] } }, 'INVALID_CONFIG', ['events', 'bad']],
		[{ ...app, events: { bad: [{ member: 'foreground', event: 'start' }, { member: 'background', event: 1 }] } }, 'INVALID_CONFIG', ['events', 'bad']],
		[{ ...app, routes: {} }, 'INVALID_CONFIG', ['routes']],
		[{ ...app, routes: [{ from: { member: 1, signal: 'completed' }, to: [{ member: 'background', event: 'start' }] }] }, 'INVALID_CONFIG', ['routes', '0']],
		[{ ...app, routes: [{ from: { member: 'foreground', signal: 1 }, to: [{ member: 'background', event: 'start' }] }] }, 'INVALID_CONFIG', ['routes', '0']],
		[{ ...app, routes: [{ from: { member: 'foreground', signal: 'completed' }, to: [{ member: 'background', event: 'start' }, { member: 'foreground', event: 1 }] }] }, 'INVALID_CONFIG', ['routes', '0']],
		[{ ...app, finalMembers: ['foreground', 1] }, 'INVALID_CONFIG', ['finalMembers']],
		[{ ...app, emits: [] }, 'INVALID_CONFIG', ['emits']],
		[{ ...app, emits: { invalid: { final: true, member: 'foreground' } } }, 'INVALID_CONFIG', ['emits', 'invalid']],
	] as const)('locates structural rejection %#', (input, code, path) => {
		const result = compileConfig(input)
		expect(result)
			.toMatchObject({ compiled: false, phase: 'structure', data: input })
		expect(result.diagnostics)
			.toEqual([expect.objectContaining({ code, path, severity: 'error', message: expect.stringMatching(/\S/) })])
	})

	it('locates data errors at the actual nested property and distinguishes array holes', () => {
		const nonEnumerable = Object.defineProperty({}, 'hidden', { value: 1 })
		const extraAndHole = Array.from({ length: 2 })
			.fill(1)
		delete extraAndHole[0]
		Object.assign(extraAndHole, { extra: 1 })
		for (const [meta, path] of [
			[{ nested: undefined }, ['metadata', 'nested']],
			[{ nested: nonEnumerable }, ['metadata', 'nested', 'hidden']],
			[{ nested: extraAndHole }, ['metadata', 'nested']],
		] as const) {
			const result = compileConfig({ ...download, metadata: meta })
			expect(result)
				.toMatchObject({ compiled: false, phase: 'data' })
			expect(result.diagnostics)
				.toEqual([expect.objectContaining({ code: 'INVALID_DATA', path, severity: 'error', message: expect.stringMatching(/\S/) })])
		}
		const valid = success({ ...download, metadata: [true, false, null, 1.5, 'text'] })
		expect(valid.data.metadata)
			.toEqual([true, false, null, 1.5, 'text'])
	})

	it('preserves sorted keys, valid empty collections and raw declaration order independently', () => {
		const states = { z: { on: { z: 'z', 2: 'z', a: 'z', 10: 'z' } }, a: {} }
		const model = { kind: 'fsm', id: 'root', initial: 'z', states, emits: { z: { source: 'z' }, a: { source: 'z' } } }
		const result = success(model)
		if (result.root.kind !== 'fsm')
			throw new Error('Expected FSM.')
		expect([...result.root.states.keys()])
			.toEqual(['a', 'z'])
		expect([...result.root.states.get('z')!.transitions.keys()])
			.toEqual(['10', '2', 'a', 'z'])
		expect([...result.root.eventNames])
			.toEqual(['10', '2', 'a', 'z'])
		expect([...result.root.signalNames])
			.toEqual(['a', 'z'])
		expect(Object.keys((result.data as FSMConfig).states))
			.toEqual(['z', 'a'])
		const root = composition(success({ ...app, members: { z: 'pipeline', a: 'pipeline' }, events: {}, emits: {}, routes: [] }))
		expect([...root.members.keys()])
			.toEqual(['a', 'z'])
		expect(root.members.get('a')?.hasFinal)
			.toBe(true)
	})

	it('stops reference errors before constructing an invalid compiled graph', () => {
		const input = { ...app, members: { bad: 'not-defined' }, events: { start: [{ member: 'bad', event: 'start' }] }, emits: {} }
		const result = compileConfig(input)
		expect(result)
			.toMatchObject({ compiled: false, phase: 'references' })
		expect(result.diagnostics)
			.toEqual([expect.objectContaining({ code: 'UNKNOWN_DEFINITION', path: ['members', 'bad'], message: expect.stringMatching(/\S/) })])
	})
})

describe('recursive JSON schema parity', () => {
	const validate = new Ajv({ ownProperties: true })
		.compile(schema)
	function matchesStructure(input: unknown) {
		const result = compileConfig(input)
		const accepted = result.compiled || result.phase === 'references'
		expect(accepted)
			.toBe(validate(input))
		if (result.compiled) {
			expect(result.data)
				.toEqual(input)
		}
	}

	it.each([
		download,
		pipeline,
		app,
		{ ...download, id: '' },
		{ ...download, kind: 'unknown' },
		{ ...download, kind: 'composition' },
		{ ...download, states: {} },
		{ ...download, states: [] },
		{ ...download, states: { idle: { type: 'final', on: { start: 'idle' } } } },
		{ ...download, emits: { bad: {} } },
		{ ...download, emits: { bad: { target: 0 } } },
		{ ...download, emits: { bad: { target: 'done', typo: true } } },
		{ ...download, members: {} },
		{ ...app, members: {} },
		{ ...app, initial: 'idle' },
		{ ...app, defs: { child: { ...download, id: '' } } },
		{ ...app, events: { start: [] } },
		{ ...app, events: { start: [{ member: 'foreground', event: 'start', optional: true }] } },
		{ ...app, events: { start: [{ member: 'foreground' }] } },
		{ ...app, routes: [{ from: { member: 'foreground', signal: 'completed' }, to: [] }] },
		{ ...app, routes: [{ from: { member: 'foreground', signal: 'completed', typo: true }, to: [{ member: 'foreground', event: 'start' }] }] },
		{ ...app, routes: [{ from: { member: 'foreground', signal: 'completed' }, to: [{ member: 'foreground', event: 'start', optional: 'yes' }] }] },
		{ ...app, emits: { bad: { final: true, member: 'foreground', signal: 'completed' } } },
		{ ...app, emits: { bad: { final: false } } },
		{ ...app, finalMembers: [] },
		{ ...app, finalMembers: ['foreground', 'foreground'] },
		{ ...app, defs: null },
		{ ...app, routes: {} },
		{ ...app, events: null },
		{ ...app, emits: [] },
		{ ...download, initial: 1 },
		{ ...download, states: { idle: { on: [] } } },
		{ ...download, states: { idle: { type: 'nested' } } },
		{ ...download, states: { idle: { on: { go: 1 } } } },
		null,
		[],
		{},
	])('agrees on targeted structure %#', matchesStructure)

	it('agrees with generated JSON, FSMs and recursively nested compositions', () => {
		const key = fc.oneof(fc.string({ maxLength: 6 }), fc.constantFrom('', '__proto__', 'constructor', '10', '2'))
		const state = fc.oneof(fc.jsonValue(), fc.constant({}), fc.record({ on: fc.dictionary(key, fc.oneof(key, fc.jsonValue())) }), fc.constant({ type: 'final', on: {} }))
		const fsm = fc.record({ kind: fc.constant('fsm'), id: fc.oneof(key, fc.jsonValue()), initial: fc.oneof(key, fc.jsonValue()), states: fc.oneof(fc.dictionary(key, state), fc.jsonValue()), emits: fc.oneof(fc.jsonValue(), fc.dictionary(key, fc.record({ target: key }))) }, { requiredKeys: ['kind', 'id', 'initial', 'states'] })
		const memberEvent = fc.record({ member: key, event: key })
		const memberSignal = fc.record({ member: key, signal: key })
		const comp = (child: fc.Arbitrary<unknown>) => fc.record({
			kind: fc.constant('composition'),
			id: fc.oneof(key, fc.jsonValue()),
			defs: fc.dictionary(key, child, { maxKeys: 3 }),
			members: fc.oneof(fc.dictionary(key, key), fc.jsonValue()),
			events: fc.oneof(fc.dictionary(key, fc.array(memberEvent, { maxLength: 3 })), fc.jsonValue()),
			routes: fc.oneof(fc.array(fc.record({ from: memberSignal, to: fc.array(memberEvent, { maxLength: 3 }) }), { maxLength: 3 }), fc.jsonValue()),
			emits: fc.oneof(fc.dictionary(key, fc.oneof(memberSignal, fc.constant({ final: true }))), fc.jsonValue()),
			finalMembers: fc.oneof(fc.array(key, { maxLength: 3 }), fc.jsonValue()),
		}, { requiredKeys: ['kind', 'id', 'members'] })
		fc.assert(fc.property(fc.oneof(fc.jsonValue(), fsm, comp(fsm), comp(fc.oneof(fsm, comp(fsm)))), matchesStructure), { seed: 20261130, numRuns: 1000 })
	})
})

it('rejects array subclasses, sparse arrays with substitute keys, and reports the exact snapshot budget boundary', () => {
	class ExoticArray extends Array<number> {}
	const exotic = new ExoticArray(1, 2)
	const sparse = Array.from({ length: 2 })
		.fill(0)
	delete sparse[1]
	Object.assign(sparse, { 2: 0 })
	const trailingHole = [0]
	trailingHole.length = 2
	for (const meta of [exotic, sparse, trailingHole]) {
		expect(compileConfig({ ...download, meta }).diagnostics[0])
			.toMatchObject({ code: 'INVALID_DATA', path: ['meta'] })
	}
	const input = { ...download, meta: [1, 2] }
	const result = success(input)
	expect(compileConfig(input, new EngineBudget(100000), result.dataNodes).compiled)
		.toBe(true)
	const limited = compileConfig(input, new EngineBudget(100000), result.dataNodes - 1)
	expect(limited.diagnostics[0])
		.toMatchObject({ code: 'VALIDATION_BUDGET_EXCEEDED', severity: 'incomplete', path: ['meta'] })
})
