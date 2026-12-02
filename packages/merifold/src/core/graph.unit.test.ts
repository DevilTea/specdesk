import type { FSMConfig } from './index'
import * as fc from 'fast-check'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { assertValidDefinition, createRuntime, define, getDeadEndStates, getDeclaredStates, getDeclaredTransitions, getEnabledEvents, getFinalStates, getReachableStates, getUnreachableStates, transition } from './index'

const graph = define({
	kind: 'fsm',
	id: 'workflow',
	initial: 'idle',
	states: {
		idle: { on: { start: 'running', stall: 'stuck' } },
		running: { on: { stop: 'idle', retry: 'running', finish: 'done' } },
		done: { type: 'final' },
		stuck: {},
		orphan: { on: { go: 'done' } },
		unused: { type: 'final', on: {} },
	},
})
assertValidDefinition(graph)

describe('pure graph operations', () => {
	it('returns ordered states, local events, exact edges and explicit finals', () => {
		expect(getDeclaredStates(graph))
			.toEqual(['done', 'idle', 'orphan', 'running', 'stuck', 'unused'])
		expect(getEnabledEvents(graph, { workflow: 'running' }))
			.toEqual(['finish', 'retry', 'stop'])
		expect(getEnabledEvents(graph, { workflow: 'done' }))
			.toEqual([])
		expect(getDeclaredTransitions(graph))
			.toEqual([
				{ source: 'idle', event: 'stall', target: 'stuck' },
				{ source: 'idle', event: 'start', target: 'running' },
				{ source: 'orphan', event: 'go', target: 'done' },
				{ source: 'running', event: 'finish', target: 'done' },
				{ source: 'running', event: 'retry', target: 'running' },
				{ source: 'running', event: 'stop', target: 'idle' },
			])
		expect([...getFinalStates(graph)])
			.toEqual([{ workflow: 'done' }])
		expect([...getDeadEndStates(graph)])
			.toEqual([{ workflow: 'stuck' }])
		expectTypeOf(getEnabledEvents(graph, { workflow: 'running' }))
			.toEqualTypeOf<readonly ('start' | 'stall' | 'stop' | 'retry' | 'finish' | 'go')[]>()
		expectTypeOf(getDeclaredStates(graph))
			.toEqualTypeOf<readonly ('idle' | 'running' | 'done' | 'stuck' | 'orphan' | 'unused')[]>()
		const _edges = getDeclaredTransitions(graph)
		expectTypeOf<Extract<(typeof _edges)[number], { source: 'idle', event: 'start' }>['target']>()
			.toEqualTypeOf<'running'>()
	})

	it('handles cycles, self-transitions and isolated nodes without treating unreachable states as valid snapshots', () => {
		expect([...getReachableStates(graph)].map(s => s.workflow))
			.toEqual(['idle', 'stuck', 'running', 'done'])
		expect(getUnreachableStates(graph))
			.toEqual(['orphan', 'unused'])
		for (const state of ['orphan', 'unused']) {
			expect(() => getEnabledEvents(graph, { workflow: state }))
				.toThrow(expect.objectContaining({ code: 'UNREACHABLE_SNAPSHOT' }))
			expect(() => transition(graph, { workflow: state }, 'go'))
				.toThrow(expect.objectContaining({ code: 'UNREACHABLE_SNAPSHOT' }))
		}
	})

	it('resolves transitions without mutating definition or a running instance', () => {
		const snapshot = JSON.stringify(graph)
		const machine = createRuntime(graph)
		expect(transition(graph, { workflow: 'idle' }, 'start')?.transition.target.workflow)
			.toBe('running')
		expect(transition(graph, { workflow: 'running' }, 'retry')?.transition.target.workflow)
			.toBe('running')
		expect(transition(graph, { workflow: 'done' }, 'start')?.transition.target.workflow)
			.toBeUndefined()
		expect(transition(graph, { workflow: 'idle' }, 'finish')?.transition.target.workflow)
			.toBeUndefined()
		expect(transition(graph, { workflow: 'idle' }, 'toString')?.transition.target.workflow)
			.toBeUndefined()
		expect(machine.currentState.workflow)
			.toBe('idle')
		expect(JSON.stringify(graph))
			.toBe(snapshot)
	})

	it('rejects untrusted definitions and unknown source states', () => {
		const invalid = define({ kind: 'fsm', id: 'workflow', initial: 'a', states: { a: { on: { go: 'missing' } } } })
		for (const inspect of [() => getDeclaredStates(invalid as never), () => getDeclaredTransitions(invalid as never), () => getFinalStates(invalid as never), () => getDeadEndStates(invalid as never), () => getReachableStates(invalid as never), () => getUnreachableStates(invalid as never)]) {
			expect(inspect)
				.toThrow('Expected a valid definition produced by define().')
		}
		for (const inspect of [
			() => getEnabledEvents(graph, { workflow: 'unknown' }),
			() => transition(graph, { workflow: 'unknown' }, 'start'),
		]) {
			expect(inspect)
				.toThrow(expect.objectContaining({ code: 'UNKNOWN_STATE' }))
		}
	})

	it('agrees with an independent edge-list and fixed-point reachability oracle', () => {
		const key = fc.oneof(fc.string({ maxLength: 6 }), fc.constantFrom('', '__proto__', 'constructor', 'prototype', 'toString'))
		const generated = fc.uniqueArray(key, { minLength: 1, maxLength: 7 })
			.chain(keys =>
				fc.array(fc.record({
					final: fc.boolean(),
					edges: fc.uniqueArray(fc.tuple(key, fc.constantFrom(...keys)), { selector: ([event]) => event, maxLength: 5 }),
				}), { minLength: keys.length, maxLength: keys.length })
					.chain(nodes =>
						fc.constantFrom(...keys)
							.map(initial => ({ keys, nodes, initial }))))
		fc.assert(fc.property(generated, ({ keys, nodes, initial }) => {
			const edges = keys.flatMap((source, i) => nodes[i]!.final ? [] : nodes[i]!.edges.map(([event, target]) => ({ source, event, target })))
			const config: FSMConfig = {
				kind: 'fsm',
				id: 'workflow',
				initial,
				states: Object.fromEntries(keys.map((key, i) => [key, nodes[i]!.final ? { type: 'final' } : { on: Object.fromEntries(nodes[i]!.edges) }])),
			}
			const definition = define(config)
			assertValidDefinition(definition)
			// Fixed point over an independently generated edge list, not the library traversal.
			const reachable = new Set([initial])
			for (let i = 0; i < keys.length; i++) {
				for (const edge of edges) {
					if (reachable.has(edge.source))
						reachable.add(edge.target)
				}
			}
			expect(new Set(getDeclaredStates(definition)))
				.toEqual(new Set(keys))
			expect(new Set(getDeclaredTransitions(definition)
				.map(edge => JSON.stringify(edge))))
				.toEqual(new Set(edges.map(edge => JSON.stringify(edge))))
			expect(new Set([...getReachableStates(definition)].map(s => s.workflow)))
				.toEqual(reachable)
			expect(new Set(getUnreachableStates(definition)))
				.toEqual(new Set(keys.filter(key => !reachable.has(key))))
			expect(new Set([...getFinalStates(definition)].map(s => s.workflow)))
				.toEqual(new Set(keys.filter((key, i) => reachable.has(key) && nodes[i]!.final)))
			expect(new Set([...getDeadEndStates(definition)].map(s => s.workflow)))
				.toEqual(new Set(keys.filter((key, i) => reachable.has(key) && !nodes[i]!.final && nodes[i]!.edges.length === 0)))
			for (const source of reachable) {
				const outgoing = edges.filter(edge => edge.source === source)
				expect(new Set(getEnabledEvents(definition, { workflow: source })))
					.toEqual(new Set(outgoing.map(edge => edge.event)))
				for (const edge of outgoing) {
					expect(transition(definition, { workflow: source }, edge.event)?.transition.target.workflow)
						.toBe(edge.target)
				}
			}
		}), { seed: 20261126, numRuns: 200 })
	})
})
