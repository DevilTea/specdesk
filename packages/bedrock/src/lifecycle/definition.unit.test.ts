import type { FSMConfig, LifecycleDefinition, LifecycleDiagnosticCode, ValidLifecycleDefinition } from './index'
import Ajv from 'ajv'
import * as fc from 'fast-check'
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import schema from '../../schemas/lifecycle.json'
import { assertValidLifecycle, createLifecycleRuntime, defineLifecycle, getDeclaredStates, getDeclaredTransitions, getEnabledEvents, getReachableStates, transition } from './index'

const config = {
	kind: 'fsm',
	id: 'workflow',
	initial: 'idle',
	states: {
		idle: { on: { start: 'done' } },
		done: { type: 'final' },
	},
} as const

describe('definition boundary', () => {
	it('preserves literal types and exposes only validated, deeply readonly snapshots', () => {
		const definition = defineLifecycle(config)
		expectTypeOf(definition)
			.toEqualTypeOf<LifecycleDefinition<typeof config>>()
		const invalidUses = () => {
			// @ts-expect-error definition must be narrowed
			createLifecycleRuntime(definition)
			// @ts-expect-error definition must be narrowed
			getDeclaredStates(definition)
			// @ts-expect-error a structurally identical object lacks the private brand
			const forged: ValidLifecycleDefinition<typeof config> = { valid: true, data: config, diagnostics: [], statistics: definition.statistics }
			return forged
		}
		expectTypeOf(invalidUses)
			.toBeFunction()
		assertValidLifecycle(definition)
		expect(definition.valid)
			.toBe(true)
		expect(definition.diagnostics)
			.toEqual([])
		expect(definition.data)
			.toEqual(config)
		expect(definition.data).not.toBe(config)
		expectTypeOf(definition.data.states.idle.on.start)
			.toEqualTypeOf<'done'>()
		const a = createLifecycleRuntime(definition)
		const b = createLifecycleRuntime(definition)
		a.send('start')
		expect(a.currentState.workflow)
			.toBe('done')
		expect(b.currentState.workflow)
			.toBe('idle')
		expectTypeOf(a.send)
			.parameter(0)
			.toEqualTypeOf<'start'>()
		const mutate = () => {
			// @ts-expect-error immutable snapshot
			definition.data.initial = 'idle'
			// @ts-expect-error immutable snapshot
			definition.data.states.idle.on.start = 'done'
		}
		expectTypeOf(mutate)
			.toBeFunction()
	})

	it('snapshots mutable inputs and metadata, shares graph safely across destroyed instances', () => {
		const input = {
			kind: 'fsm',
			id: 'test',
			initial: 'a' as 'a' | 'b',
			states: { a: { on: { go: 'b' as 'a' | 'b' } }, b: {} },
			metadata: { labels: ['first', 'second'], nested: { value: 3 } },
		} satisfies FSMConfig & { metadata: object }
		const definition = defineLifecycle(input)
		assertValidLifecycle(definition)
		const a = createLifecycleRuntime(definition)
		const b = createLifecycleRuntime(definition)
		input.initial = 'b'
		input.states.a.on.go = 'a'
		input.metadata.labels[0] = 'changed'
		input.metadata.nested.value = 8
		expect(definition.data.initial)
			.toBe('a')
		expect(definition.data.states.a.on.go)
			.toBe('b')
		expect(definition.data.metadata)
			.toEqual({ labels: ['first', 'second'], nested: { value: 3 } })
		for (const object of [definition, definition.diagnostics, definition.data, definition.data.states, definition.data.states.a, definition.data.states.a.on, definition.data.metadata, definition.data.metadata.labels, definition.data.metadata.nested]) {
			expect(Object.isFrozen(object))
				.toBe(true)
		}
		a.destroy()
		b.send('go')
		expect(b.currentState.test)
			.toBe('b')
		b.destroy()
		expect(getDeclaredTransitions(definition))
			.toEqual([{ source: 'a', event: 'go', target: 'b' }])
		expect(createLifecycleRuntime(definition).currentState.test)
			.toBe('a')
		const edges = getDeclaredTransitions(definition)
		expect(Reflect.set(edges, 'length', 0))
			.toBe(false)
		expect(getDeclaredTransitions(definition))
			.toHaveLength(1)
		expect(transition(definition, { test: 'a' }, 'go')?.transition.target.test)
			.toBe('b')
	})

	it('rejects invalid and forged definitions at every consumption boundary', () => {
		const invalid = defineLifecycle({ kind: 'fsm', id: 'test', initial: 'missing', states: {} })
		const valid = defineLifecycle(config)
		assertValidLifecycle(valid)
		for (const value of [undefined, null, 42, config, invalid, { valid: true, data: config, diagnostics: [] }, { ...valid }, JSON.parse(JSON.stringify(valid))]) {
			for (const consume of [
				() => assertValidLifecycle(value as never),
				() => createLifecycleRuntime(value as never),
				() => getDeclaredStates(value as never),
				() => getEnabledEvents(value as never, { workflow: 'idle' }),
				() => getDeclaredTransitions(value as never),
				() => transition(value as never, { workflow: 'idle' }, 'start'),
				() => getReachableStates(value as never),
			]) {
				expect(consume)
					.toThrow('Expected a valid definition produced by define().')
			}
		}
	})

	it('keeps all reserved own keys and rejects explicit undefined fields', () => {
		const input: unknown = JSON.parse('{"kind":"fsm","id":"workflow","initial":"__proto__","states":{"__proto__":{"on":{"constructor":"prototype"}},"prototype":{"on":{"__proto__":""}},"":{"on":{"":"constructor"}},"constructor":{"type":"final"}}}')
		const definition = defineLifecycle(input)
		assertValidLifecycle(definition)
		expect(Object.keys((definition.data as FSMConfig).states))
			.toEqual(['__proto__', 'prototype', '', 'constructor'])
		expect(getDeclaredStates(definition as ValidLifecycleDefinition<FSMConfig>))
			.toEqual(['', '__proto__', 'constructor', 'prototype'])
		const machine = createLifecycleRuntime(definition)
		for (const event of ['constructor', '__proto__', ''])
			machine.send(event)
		expect(machine.currentState)
			.toEqual({ workflow: 'constructor' })
		const optional = defineLifecycle({ kind: 'fsm', id: 'workflow', initial: '', states: { '': { on: undefined, type: undefined }, 'end': { type: 'final', on: {} } } })
		expect(optional.valid)
			.toBe(false)
		expect(optional.diagnostics[0])
			.toMatchObject({ code: 'INVALID_DATA', path: ['states', '', 'on'] })
	})

	it('reports stable codes, precise paths, and immutable diagnostics without throwing or editing input', () => {
		const input = JSON.parse('{"kind":"fsm","id":1,"initial":"missing","states":{"a":{"on":{"bad":"missing","__proto__":1}},"b":{"type":"final","on":{"go":"a"}},"constructor":null,"broken":{"on":[]},"wrong":{"type":"nested"}}}')
		const before = JSON.stringify(input)
		const definition = defineLifecycle(input)
		expect(definition.valid)
			.toBe(false)
		expect(definition.data)
			.toBe(input)
		expect(definition.diagnostics.map(({ code, path }) => [code, path]))
			.toEqual([
				['INVALID_ID', ['id']],
				['INVALID_TRANSITIONS', ['states', 'a', 'on']],
				['FINAL_STATE_HAS_TRANSITIONS', ['states', 'b', 'on']],
				['INVALID_TRANSITIONS', ['states', 'broken', 'on']],
				['INVALID_STATE', ['states', 'constructor']],
				['INVALID_STATE_TYPE', ['states', 'wrong', 'type']],
			])
		expect(definition.diagnostics[1])
			.toEqual({ code: 'INVALID_TRANSITIONS', path: ['states', 'a', 'on'], severity: 'error', message: 'Expected an event-to-state map.' })
		expect(Object.isFrozen(definition))
			.toBe(true)
		expect(Object.isFrozen(definition.diagnostics))
			.toBe(true)
		for (const diagnostic of definition.diagnostics) {
			expect(Object.isFrozen(diagnostic))
				.toBe(true)
			expect(Object.isFrozen(diagnostic.path))
				.toBe(true)
		}
		expect(JSON.stringify(input))
			.toBe(before)
	})

	it.each<[unknown, LifecycleDiagnosticCode]>([
		[null, 'INVALID_CONFIG'],
		[[], 'INVALID_CONFIG'],
		[undefined, 'INVALID_DATA'],
		[{ kind: 'fsm', id: 'test', initial: 1, states: {} }, 'INVALID_INITIAL'],
		[{ kind: 'fsm', id: 'test', initial: 'a', states: [] }, 'INVALID_STATES'],
		[{ kind: 'fsm', id: 'test', initial: 'a' }, 'INVALID_STATES'],
		[{ kind: 'fsm', id: 'test', initial: 'a', states: { a: [] } }, 'INVALID_STATE'],
		[{ kind: 'fsm', id: 'test', initial: 'toString', states: { a: {} } }, 'UNKNOWN_INITIAL_STATE'],
		[{ kind: 'fsm', id: 'test', initial: 'a', states: { a: { on: { go: 'constructor' } } } }, 'UNKNOWN_TRANSITION_TARGET'],
		[{ kind: 'fsm', id: 'test', initial: 'a', states: Object.defineProperty({ a: { on: { go: 'hidden' } } }, 'hidden', { value: {} }) }, 'INVALID_DATA'],
	])('rejects malformed configuration %#', (input, code) => {
		const result = defineLifecycle(input)
		expect(result.valid)
			.toBe(false)
		expect(result.diagnostics.map(d => d.code))
			.toContain(code)
	})

	it('does not execute accessors or trust exotic, cyclic or non-JSON data', () => {
		const getter = vi.fn(() => 'idle')
		const accessor = Object.defineProperty({ states: config.states }, 'initial', { enumerable: true, get: getter })
		const cyclic: Record<string, unknown> = { ...config }
		cyclic.self = cyclic
		const hidden = Object.create({ initial: 'idle', states: config.states })
		const sparse = Array.from({ length: 2 })
		delete sparse[0]
		const extra = Object.assign([], { extra: 1 })
		for (const input of [
			accessor,
			cyclic,
			hidden,
			{ ...config, meta: new Date() },
			{ ...config, meta: new Map() },
			{ ...config, meta: () => {} },
			{ ...config, meta: Symbol('x') },
			{ ...config, meta: 1n },
			{ ...config, meta: Number.POSITIVE_INFINITY },
			{ ...config, meta: sparse },
			{ ...config, meta: extra },
			{ ...config, [Symbol('x')]: 1 },
			new Proxy(config, { ownKeys() { throw new Error('trap') } }),
		]) {
			const result = defineLifecycle(input)
			expect(result.valid)
				.toBe(false)
			expect(result.diagnostics[0]?.code)
				.toBe('INVALID_DATA')
		}
		expect(getter).not.toHaveBeenCalled()
		const result = defineLifecycle(Object.assign(Object.create(null), config))
		expect(result.valid)
			.toBe(true)
	})

	it('accepts cycles in the graph, unreachable states, non-final dead ends and no final states', () => {
		const result = defineLifecycle({ kind: 'fsm', id: 'test', initial: 'a', states: { a: { on: { loop: 'a' } }, b: {} } })
		expect(result.valid)
			.toBe(true)
		expect(result.diagnostics)
			.toEqual([expect.objectContaining({ code: 'UNREACHABLE_STATE', severity: 'warning', path: ['states', 'b'] })])
	})
})

describe('portable JSON schema contract', () => {
	const validate = new Ajv({ ownProperties: true })
		.compile(schema)
	function matchesStructure(input: unknown) {
		const result = defineLifecycle(input)
		const structuralErrors = result.diagnostics.filter(d => d.severity === 'error' && d.code !== 'UNKNOWN_INITIAL_STATE' && d.code !== 'UNKNOWN_TRANSITION_TARGET')
		expect(structuralErrors.length === 0)
			.toBe(validate(input))
		if (result.valid) {
			expect(result.data)
				.toEqual(input)
		}
	}

	it('agrees with Ajv on generated JSON and targeted structural mutations', () => {
		const key = fc.oneof(fc.string({ maxLength: 6 }), fc.constantFrom('', '__proto__', 'prototype', 'constructor', 'toString'))
		const state = fc.oneof(
			fc.jsonValue(),
			fc.record({ type: fc.constant('final'), on: fc.dictionary(key, fc.jsonValue()) }),
			fc.record({ on: fc.dictionary(key, fc.oneof(key, fc.jsonValue())) }),
			fc.constant({ type: 'final', on: {} }),
			fc.constant({}),
		)
		const configs = fc.record({ kind: fc.constant('fsm'), initial: fc.oneof(key, fc.jsonValue()), states: fc.oneof(fc.dictionary(key, state), fc.jsonValue()), id: fc.oneof(key, fc.jsonValue()) }, { requiredKeys: ['kind', 'initial', 'states', 'id'] })
		fc.assert(fc.property(fc.oneof(fc.jsonValue(), configs), matchesStructure), { seed: 20261126, numRuns: 500 })
	})

	it('explicitly distinguishes structural acceptance from cross-reference errors', () => {
		for (const input of [
			{ kind: 'fsm', id: 'test', initial: 'missing', states: { a: {} } },
			{ kind: 'fsm', id: 'test', initial: 'a', states: { a: { on: { go: 'missing' } } } },
		]) {
			expect(validate(input))
				.toBe(true)
			expect(defineLifecycle(input).valid)
				.toBe(false)
		}
		for (const input of [
			config,
			JSON.parse('{"kind":"fsm","id":"workflow","initial":"__proto__","states":{"__proto__":{"on":{"constructor":"prototype"}},"prototype":{"type":"final"}}}'),
			{ kind: 'fsm', id: 'test', initial: 'a', states: { a: { type: 'final', on: {} } } },
			{ kind: 'fsm', id: 'test', initial: 'a', states: { a: { type: 'final', on: { go: 'a' } } } },
			{ kind: 'fsm', id: 'test', initial: 'a', states: { a: { on: [] } } },
			{ kind: 'fsm', id: 'test', initial: 'a', states: { a: { on: { go: 1 } } } },
			{ kind: 'fsm', id: 'test', initial: 'a', states: { a: { type: 'nested' } } },
		])
			matchesStructure(input)
	})
})
