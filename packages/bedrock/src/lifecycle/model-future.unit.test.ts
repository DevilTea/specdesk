import type { LifecycleAssertion, LifecycleConfig, SnapshotPredicate } from './config'
import type { ValidLifecycleDefinition } from './model-definition'
import Ajv from 'ajv'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import schema from '../../schemas/lifecycle.json'
import { analyzeTestPlanImpact, assertValidLifecycle, compareLifecycleAssertions, compareLifecycleBehavior, defineLifecycle, generateTestPlan, getEnabledEvents, getInitialState, getObservables, ObservableBudgetError, transition, verifyLifecycleAssertions } from './index'
import { EngineBudget } from './model-budget'
import { compileConfig } from './model-compiler'
import { getVerifiedModel } from './model-definition'
import { readObservables } from './model-predicates'

function valid(config: LifecycleConfig): ValidLifecycleDefinition {
	const d = defineLifecycle(config)
	assertValidLifecycle(d)
	return d
}
const state = (is: string, member?: string): SnapshotPredicate => member === undefined ? { kind: 'state', is } : { kind: 'state', is, member }
const observed = (name: string, member?: string): SnapshotPredicate => member === undefined ? { kind: 'observable', name } : { kind: 'observable', name, member }
const task = {
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: { idle: { on: { start: 'running' } }, running: { on: { finish: 'done', error: 'stuck', loop: 'running' } }, done: { type: 'final' }, stuck: {} },
	observables: { done: state('done'), working: state('running') },
} as const satisfies LifecycleConfig
const bit = { kind: 'fsm', id: 'bit', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } }, observables: { on: state('on') } } as const satisfies LifecycleConfig
function result(config: LifecycleConfig, assertion: LifecycleAssertion) {
	return verifyLifecycleAssertions(valid({ ...config, assertions: { test: assertion } })).results[0]!
}
function independent(names: string[], leaf: LifecycleConfig = bit) {
	return { kind: 'composition', id: 'root', defs: { leaf }, members: Object.fromEntries(names.map(m => [m, 'leaf'])), events: Object.fromEntries(names.map(m => [m, [{ member: m, event: 'flip' }]])) } as const satisfies LifecycleConfig
}
describe('future snapshot obligations', () => {
	it('distinguishes possible recovery from bounded guaranteed response', () => {
		expect(result(task, { kind: 'recoverability', assert: { kind: 'final' } }))
			.toMatchObject({ status: 'fail', witness: { events: ['start', 'error'], snapshot: { task: 'stuck' }, minimumSteps: null } })
		expect(result(task, { kind: 'recoverability', when: observed('working'), assert: observed('done') }))
			.toMatchObject({ status: 'pass', applicability: 'matched', maximumSteps: 1 })
		expect(result(task, { kind: 'recoverability', when: state('running'), assert: state('done'), within: 0 }))
			.toMatchObject({ status: 'fail', witness: { events: ['start'], minimumSteps: 1 } })
		expect(result(task, { kind: 'response', when: state('running'), assert: state('done'), within: 3 }))
			.toMatchObject({ status: 'fail', witness: { events: ['start'], continuation: ['error'], target: { task: 'stuck' }, reason: 'dead-end' } })
		const loop = { ...task, states: { ...task.states, running: { on: { finish: 'done', loop: 'running' } } } } as const satisfies LifecycleConfig
		expect(result(loop, { kind: 'response', when: state('running'), assert: state('done'), within: 3 }))
			.toMatchObject({ status: 'fail', witness: { events: ['start'], continuation: ['loop', 'loop', 'loop'], reason: 'deadline' } })
		const acyclic = { ...task, states: { ...task.states, running: { on: { finish: 'done' } } } } as const satisfies LifecycleConfig
		expect(result(acyclic, { kind: 'response', assert: state('done'), within: 2 }))
			.toMatchObject({ status: 'pass', maximumSteps: 2 })
		expect(result(acyclic, { kind: 'response', when: state('done'), assert: state('done'), within: 0 }))
			.toMatchObject({ status: 'pass', maximumSteps: 0 })
		expect(result(acyclic, { kind: 'recoverability', when: state('stuck'), assert: state('done') }))
			.toMatchObject({ status: 'pass', applicability: 'none', maximumSteps: null })
		expect(result(task, { kind: 'response', when: state('running'), assert: state('done'), within: 0 }))
			.toMatchObject({ status: 'fail', witness: { events: ['start'], continuation: [], target: { task: 'running' }, reason: 'deadline' } })
	})
	it('counts all independent macrosteps, including finite delays and cycles', () => {
		const finite = { kind: 'fsm', id: 'finite', initial: 's0', states: { s0: { on: { flip: 's1' } }, s1: { on: { flip: 's2' } }, s2: { type: 'final' } } } as const satisfies LifecycleConfig
		const c = independent(['a', 'b', 'c'], finite)
		expect(result(c, { kind: 'response', assert: state('s2', 'a'), within: 6 }))
			.toMatchObject({ status: 'pass', maximumSteps: 6 })
		expect(result(c, { kind: 'response', assert: state('s2', 'a'), within: 5 }))
			.toMatchObject({ status: 'fail', witness: { events: [], continuation: ['b', 'b', 'c', 'c', 'a'], reason: 'deadline' } })
		expect(result(c, { kind: 'recoverability', assert: state('s2', 'a'), within: 2 }))
			.toMatchObject({ status: 'pass', maximumSteps: 2 })
		const wide = independent(Array.from({ length: 16 }, (_, i) => `m${i}`))
		const d = valid({ ...wide, observables: { goal: observed('on', 'm0') }, assertions: {
			recover: { kind: 'recoverability', assert: observed('goal'), within: 1 },
			response: { kind: 'response', assert: observed('goal'), within: 4 },
		} })
		const r = verifyLifecycleAssertions(d, { analysis: { maxSnapshots: 34 } })
		expect(r)
			.toMatchObject({ status: 'fail', statistics: { exploredSnapshots: 34 }, results: [{ status: 'pass', maximumSteps: 1 }, { status: 'fail', witness: { events: [], continuation: ['m1', 'm1', 'm1', 'm1'], reason: 'deadline' } }] })
	})
	it('retains required route closure and respects root final gates', () => {
		const leaf = { kind: 'fsm', id: 'leaf', initial: 'idle', states: { idle: { on: { run: 'done' } }, done: { type: 'final' } }, emits: { done: { target: 'done' } } } as const
		const c = { kind: 'composition', id: 'root', defs: { leaf }, members: { a: 'leaf', b: 'leaf', c: 'leaf' }, events: { run: [{ member: 'a', event: 'run' }], other: [{ member: 'c', event: 'run' }] }, routes: [{ from: { member: 'a', signal: 'done' }, to: [{ member: 'b', event: 'run' }] }] } as const satisfies LifecycleConfig
		expect(result(c, { kind: 'recoverability', assert: { kind: 'final', member: 'b' }, within: 1 }))
			.toMatchObject({ status: 'pass', maximumSteps: 1 })
		expect(result(c, { kind: 'response', assert: { kind: 'final', member: 'b' }, within: 2 }))
			.toMatchObject({ status: 'pass', maximumSteps: 2 })
		const gated = { ...c, finalMembers: ['c'] } as const satisfies LifecycleConfig
		expect(result(gated, { kind: 'recoverability', assert: { kind: 'final', member: 'b' } }))
			.toMatchObject({ status: 'fail', witness: { events: ['other'], minimumSteps: null } })
		expect(result(gated, { kind: 'response', assert: { kind: 'final', member: 'b' }, within: 2 }))
			.toMatchObject({ status: 'fail', witness: { events: [], continuation: ['other'], reason: 'dead-end' } })
	})
	it('uses shared limits and returns frozen JSON-compatible counterexamples', () => {
		const d = valid({ ...task, assertions: { a: { kind: 'recoverability', assert: state('done') }, b: { kind: 'response', assert: state('done'), within: 4 } } })
		const full = verifyLifecycleAssertions(d)
		expect(full.status)
			.toBe('fail')
		expect(JSON.parse(JSON.stringify(full)))
			.toEqual(full)
		const last = full.results[1]!
		if (last.status !== 'fail')
			throw new Error('Expected response failure.')
		const second = last.witness!
		expect(Object.isFrozen(second))
			.toBe(true)
		expect(Object.isFrozen(second.events))
			.toBe(true)
		if ('continuation' in second) {
			expect(Object.isFrozen(second.continuation))
				.toBe(true)
		}
		for (const key of ['maxWork', 'maxSnapshots', 'maxTransitions'] as const) {
			expect(verifyLifecycleAssertions(d, { analysis: { [key]: 0 } }).status)
				.toBe('incomplete')
		}
		const caps = { maxWork: full.statistics.work, maxSnapshots: full.statistics.exploredSnapshots, maxTransitions: full.statistics.exploredTransitions }
		expect(verifyLifecycleAssertions(d, { analysis: caps }))
			.toEqual(full)
		for (const [key, n] of Object.entries(caps)) {
			const partial = verifyLifecycleAssertions(d, { analysis: { ...caps, [key]: n - 1 } })
			expect(partial.results[1]!.status)
				.toBe('incomplete')
		}
		const huge = valid({ ...task, states: { ...task.states, running: { on: { loop: 'running', finish: 'done' } } }, assertions: { test: { kind: 'response', when: state('running'), assert: state('done'), within: Number.MAX_SAFE_INTEGER } } })
		expect(verifyLifecycleAssertions(huge, { analysis: { maxWork: 200 } }).status)
			.toBe('incomplete')
	})
	it('matches independent forward searches and bounded path recursion on 240 generated tables', () => {
		fc.assert(fc.property(fc.array(fc.integer({ min: -1, max: 3 }), { minLength: 12, maxLength: 12 }), fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 4 }), (values, goal, selected, bound) => {
			const names = ['s0', 's1', 's2', 's3']
			const events = ['a', 'b', 'c']
			const table = names.map((_, i) => values.slice(i * 3, i * 3 + 3))
			const states = Object.fromEntries(names.map((name, i) => [name, { on: Object.fromEntries(events.flatMap((event, j) => table[i]![j]! < 0 ? [] : [[event, names[table[i]![j]!]!]])) }]))
			const reachable = new Map<number, string[]>([[0, []]])
			for (const [s, path] of reachable) {
				for (const [j, next] of table[s]!.entries()) {
					if (next >= 0 && !reachable.has(next))
						reachable.set(next, [...path, events[j]!])
				}
			}
			const candidates = [...reachable].filter(([s]) => selected === 4 || s === selected)
			function distance(start: number) {
				const q = new Map([[start, 0]])
				for (const [s, n] of q) {
					if (s === goal)
						return n
					for (const next of table[s]!) {
						if (next >= 0 && !q.has(next))
							q.set(next, n + 1)
					}
				}
				return Infinity
			}
			function allPaths(s: number, n: number): boolean {
				if (s === goal)
					return true
				const successors = table[s]!.filter(x => x >= 0)
				return n > 0 && successors.length > 0 && successors.every(x => allPaths(x, n - 1))
			}
			const when = selected === 4 ? {} : { when: state(names[selected]!) }
			const assert = state(names[goal]!)
			const config = { kind: 'fsm', id: 'oracle', initial: 's0', states } as const satisfies LifecycleConfig
			for (const [a, predicate] of [
				[{ kind: 'recoverability', ...when, assert }, (s: number) => distance(s) < Infinity],
				[{ kind: 'recoverability', ...when, assert, within: bound }, (s: number) => distance(s) <= bound],
				[{ kind: 'response', ...when, assert, within: bound }, (s: number) => allPaths(s, bound)],
			] as const) {
				const r = result(config, a)
				const failure = candidates.find(([s]) => !predicate(s))
				expect(r.status)
					.toBe(failure ? 'fail' : 'pass')
				if (failure && r.status === 'fail') {
					expect(r.witness)
						.toMatchObject({ events: failure[1], snapshot: { oracle: names[failure[0]] } })
					if (a.kind === 'response' && r.witness && 'continuation' in r.witness) {
						let s = failure[0]
						expect(s).not.toBe(goal)
						for (const event of r.witness.continuation) {
							s = table[s]![events.indexOf(event)]!
							expect(s)
								.toBeGreaterThanOrEqual(0)
							expect(s).not.toBe(goal)
						}
						expect(r.witness.continuation.length === bound || table[s]!.every(n => n < 0))
							.toBe(true)
					}
				}
				else if (r.status === 'pass') {
					expect(r.applicability)
						.toBe(candidates.length ? 'matched' : 'none')
					if (a.kind === 'recoverability') {
						expect(r.maximumSteps)
							.toBe(candidates.length ? Math.max(...candidates.map(([s]) => distance(s))) : null)
					}
				}
			}
		}), { seed: 20261201, numRuns: 240 })
	})
	it('matches an independent full-product bounded-path oracle for 200 generated independent compositions', () => {
		fc.assert(fc.property(fc.array(fc.integer({ min: -1, max: 2 }), { minLength: 18, maxLength: 18 }), fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 6 }), (values, when, goal, within) => {
			const members = ['a', 'b', 'c']
			const table = members.map((_, i) => [0, 1, 2].map(j => values.slice(i * 6 + j * 2, i * 6 + j * 2 + 2)))
			const defs = Object.fromEntries(members.map((m, i) => [m, { kind: 'fsm' as const, id: m, initial: '0', states: Object.fromEntries([0, 1, 2].map(s => [String(s), { on: Object.fromEntries(table[i]![s]!.flatMap((t, j) => t < 0 ? [] : [[String(j), String(t)]])) }])) }]))
			const events = Object.fromEntries(members.flatMap((m, i) => [0, 1].flatMap(j => table[i]!.some(row => row[j]! >= 0) ? [[m + j, [{ member: m, event: String(j) }]]] : [])))
			const c = { kind: 'composition', id: 'root', defs, members: { a: 'a', b: 'b', c: 'c' }, events } as const satisfies LifecycleConfig
			const d = valid({ ...c, assertions: { test: { kind: 'response', when: state(String(when), 'a'), assert: state(String(goal), 'a'), within } } })
			function successors(s: number[]) {
				return members.flatMap((m, i) => table[i]![s[i]!]!.flatMap((t, j) => {
					if (t < 0)
						return []
					const target = [...s]
					target[i] = t
					return [{ event: m + j, target }]
				}))
			}
			const entries = new Map([['0,0,0', { s: [0, 0, 0], events: [] as string[] }]])
			for (const { s, events } of entries.values()) {
				for (const e of successors(s)) {
					if (!entries.has(e.target.join(',')))
						entries.set(e.target.join(','), { s: e.target, events: [...events, e.event] })
				}
			}
			function allPaths(s: number[], n: number): boolean {
				if (s[0] === goal)
					return true
				const next = successors(s)
				return n > 0 && next.length > 0 && next.every(e => allPaths(e.target, n - 1))
			}
			const candidates = [...entries.values()].filter(e => e.s[0] === when)
			const bad = candidates.find(e => !allPaths(e.s, within))
			const r = verifyLifecycleAssertions(d).results[0]!
			expect(r.status)
				.toBe(bad ? 'fail' : 'pass')
			if (bad && r.status === 'fail') {
				expect(r.witness)
					.toMatchObject({ events: bad.events })
				if (!r.witness || !('continuation' in r.witness))
					throw new Error('Expected response counterexample.')
				let s = getInitialState(d)
				for (const e of r.witness.events)
					s = transition(d, s, e)!.transition.target
				expect(s)
					.toEqual(r.witness.snapshot)
				expect(s.a).not.toBe(String(goal))
				for (const e of r.witness.continuation) {
					s = transition(d, s, e)!.transition.target
					expect(s.a).not.toBe(String(goal))
				}
				expect(s)
					.toEqual(r.witness.target)
				expect(r.witness.continuation.length === within || !getEnabledEvents(d, s).length)
					.toBe(true)
			}
			else if (r.status === 'pass') {
				expect(r.applicability)
					.toBe(candidates.length ? 'matched' : 'none')
				expect(r.maximumSteps)
					.toBe(candidates.length
						? Array.from({ length: within + 1 }, (_, i) => i)
								.find(n => candidates.every(({ s }) => allPaths(s, n)))
						: null)
			}
		}), { seed: 20261202, numRuns: 200 })
	})
})

describe('composable observables', () => {
	it('reads typed immutable local values through lexical nested declarations and reused instances', () => {
		const inner = { kind: 'composition', id: 'inner', members: { task: 'bit' }, events: { flip: [{ member: 'task', event: 'flip' }] }, observables: { on: observed('on', 'task') } } as const satisfies LifecycleConfig
		const root = { kind: 'composition', id: 'root', defs: { bit, inner }, members: { a: 'inner', b: 'inner' }, events: { a: [{ member: 'a', event: 'flip' }], b: [{ member: 'b', event: 'flip' }] }, observables: Object.fromEntries([['', observed('on', 'a')], ['__proto__', observed('on', 'b')], ['constructor', { kind: 'all', of: [observed('on', 'a'), observed('on', 'b')] }]]) } as const satisfies LifecycleConfig
		const d = valid(root)
		const initial = getInitialState(d)
		expect(getObservables(d, initial))
			.toEqual(Object.fromEntries([['', false], ['__proto__', false], ['constructor', false]]))
		const next = transition(d, initial, 'a')!.transition.target
		expect(getObservables(d, JSON.parse(JSON.stringify(next))))
			.toEqual(Object.fromEntries([['', true], ['__proto__', false], ['constructor', false]]))
		const both = transition(d, next, 'b')!.transition.target
		expect(getObservables(d, both))
			.toEqual(Object.fromEntries([['', true], ['__proto__', true], ['constructor', true]]))
		expect(Object.isFrozen(getObservables(d, both)))
			.toBe(true)
		expect(() => getObservables({ ...d }, initial))
			.toThrow('Expected a valid definition')
		expect(() => getObservables(d, {}))
			.toThrow('Expected a complete plain-data snapshot')
		const only = valid({ ...task, states: { ...task.states, running: { on: { finish: 'done' } } } })
		expect(() => getObservables(only, { task: 'stuck' }))
			.toThrow('Snapshot is not reachable')
	})
	it('validates structure and all lexical refs including unused declarations', () => {
		const validate = new Ajv({ ownProperties: true })
			.compile(schema)
		for (const [obs, accepted] of [[{}, true], [null, false], [[], false], [{ ok: state('off') }, true], [{ ok: { kind: 'signal', signal: 'x' } }, false], [{ ok: { kind: 'observable', name: 2 } }, false], [{ ok: { kind: 'observable', name: 'x', member: false } }, false], [{ ok: { kind: 'observable', name: 'x', extra: true } }, false]] as const) {
			const input = { ...bit, observables: obs }
			const c = compileConfig(input)
			expect(c.compiled || c.phase === 'references')
				.toBe(accepted)
			expect(validate(input))
				.toBe(accepted)
		}
		for (const value of [observed('on'), observed('missing', 'a'), state('off', 'missing'), { kind: 'all', of: [state('off', 'a'), observed('missing', 'a')] }]) {
			const input = { ...independent(['a', 'b']), observables: { invalid: value } }
			expect(defineLifecycle(input).diagnostics.some(d => d.code === 'INVALID_OBSERVABLE'))
				.toBe(true)
		}
		const c = independent(['a', 'b'])
		expect(defineLifecycle({ ...c, defs: { ...c.defs, unused: { ...bit, observables: { invalid: observed('on') } } } }).diagnostics)
			.toContainEqual(expect.objectContaining({ code: 'INVALID_OBSERVABLE', path: ['defs', 'unused', 'observables', 'invalid'] }))
		expect(defineLifecycle({ ...bit, assertions: { bad: { kind: 'invariant', assert: observed('missing') } } }).diagnostics.some(d => d.code === 'INVALID_ASSERTION'))
			.toBe(true)
		for (const kind of ['recoverability', 'response']) {
			for (const within of [-1, 0.5, '3', null, Number.MAX_SAFE_INTEGER + 1]) {
				const input = { ...bit, assertions: { test: { kind, assert: state('on'), within } } }
				expect(validate(input))
					.toBe(false)
				expect(compileConfig(input))
					.toMatchObject({ compiled: false, phase: 'structure' })
			}
		}
		const missing = { ...bit, assertions: { test: { kind: 'response', assert: state('on') } } }
		expect(validate(missing))
			.toBe(false)
		expect(compileConfig(missing))
			.toMatchObject({ compiled: false, phase: 'structure' })
	})
	it('uses memoization across repeated child references within one observation', () => {
		const defs: Record<string, LifecycleConfig> = { base: { kind: 'fsm', id: 'base', initial: 'on', states: { on: {} }, observables: { ok: state('on') } } }
		let prior = 'base'
		for (let i = 0; i < 16; i++) {
			const id = `level${i}`
			defs[id] = { kind: 'composition', id, members: { child: prior }, observables: { ok: { kind: 'all', of: [observed('ok', 'child'), observed('ok', 'child')] } } }
			prior = id
		}
		const d = valid({ kind: 'composition', id: 'root', defs, members: { child: prior }, observables: { ok: observed('ok', 'child') } })
		const budget = new EngineBudget(100)
		expect(readObservables(getVerifiedModel(d).model, getInitialState(d), budget))
			.toEqual({ ok: true })
		expect(budget.used)
			.toBeLessThan(100)
	})
	it('returns explicit budget failure for a deep observation and preserves incomplete test material', () => {
		const defs: Record<string, LifecycleConfig> = { base: { kind: 'fsm', id: 'base', initial: 'off', states: { off: { on: { start: 'on' } }, on: {} }, observables: { ok: state('on') } } }
		let prior = 'base'
		for (let i = 0; i < 7; i++) {
			const id = `level${i}`
			defs[id] = { kind: 'composition', id, members: { child: prior }, events: { start: [{ member: 'child', event: 'start' }] }, observables: { ok: { kind: 'any', of: [{ kind: 'enabled', event: 'start' }, observed('ok', 'child')] } } }
			prior = id
		}
		const d = defineLifecycle({ kind: 'composition', id: 'root', defs, members: { child: prior }, events: { start: [{ member: 'child', event: 'start' }] }, observables: { ok: { kind: 'any', of: [{ kind: 'enabled', event: 'start' }, observed('ok', 'child')] } } }, { validation: { maxDepth: 14 } })
		assertValidLifecycle(d)
		const initial = getInitialState(d)
		expect(getObservables(d, initial))
			.toEqual({ ok: true })
		const next = transition(d, initial, 'start')!.transition.target
		expect(() => getObservables(d, next))
			.toThrow(ObservableBudgetError)
		expect(generateTestPlan(d))
			.toMatchObject({ status: 'incomplete', reason: 'depth', initial: { observables: { ok: true } } })
		expect(compareLifecycleBehavior(d, d))
			.toMatchObject({ status: 'incomplete', reason: 'depth' })
	})
	it('supports observable predicates in existing assertions and full plan v2 steps', () => {
		const d = valid({ ...bit, assertions: {
			a: { kind: 'invariant', when: observed('on'), assert: state('on') },
			b: { kind: 'transition', when: { kind: 'not', of: observed('on') }, assert: observed('on') },
			c: { kind: 'reachability', assert: observed('on') },
		} })
		expect(verifyLifecycleAssertions(d).status)
			.toBe('pass')
		const p = generateTestPlan(d)
		expect(p.formatVersion)
			.toBe(2)
		expect(p.initial.observables)
			.toEqual({ on: false })
		expect(p.scopes[0]!.cases[1]!.steps[0]!.observables)
			.toEqual({ on: true })
		expect(p.scopes[0]!.cases[2]!.steps[1]!.observables)
			.toEqual({ on: false })
		const edited = valid({ ...bit, observables: { on: state('off') } })
		expect(analyzeTestPlanImpact(d, edited, p))
			.toMatchObject({ status: 'complete', unchanged: 0, changed: expect.arrayContaining([expect.objectContaining({ reason: 'initial', expected: { snapshot: { bit: 'off' }, enabled: ['flip'], observables: { on: false } }, actual: { snapshot: { bit: 'off' }, enabled: ['flip'], observables: { on: true } } })]) })
		const stopped = generateTestPlan(d, { analysis: { maxWork: 0 } })
		expect(stopped)
			.toMatchObject({ status: 'incomplete', initial: { observables: { on: false } } })
	})
	it('compares named behavior with hidden state pairs and explicit observable alignment', () => {
		const a = valid({ kind: 'fsm', id: 'root', initial: 'a', states: { a: { on: { next: 'a' } } }, observables: { ready: state('a') } })
		const b = valid({ kind: 'fsm', id: 'root', initial: 'a', states: { a: { on: { next: 'b' } }, b: { on: { next: 'c' } }, c: {} }, observables: { ready: { kind: 'any', of: [state('a'), state('b'), state('c')] } } })
		expect(compareLifecycleBehavior(a, b, { projection: 'observables' }))
			.toMatchObject({ status: 'different', projection: 'observables', witness: { events: ['next', 'next'], fields: ['enabled', 'deadEnd'] } })
		const renamed = valid({ kind: 'fsm', id: 'root', initial: 'renamed', states: { renamed: { on: { next: 'renamed' } } }, observables: { ready: state('renamed') } })
		expect(compareLifecycleBehavior(a, renamed))
			.toMatchObject({ status: 'different', witness: { events: [], fields: ['snapshot'] } })
		expect(compareLifecycleBehavior(a, renamed, { projection: 'observables' }))
			.toMatchObject({ status: 'same' })
		const noExports = valid({ ...a.data, observables: {} })
		expect(compareLifecycleBehavior(a, noExports, { projection: 'observables' }))
			.toMatchObject({ status: 'unaligned', reason: 'observable-interface', interfaces: { observables: { removed: ['ready'], added: [] } } })
		expect(compareLifecycleBehavior(noExports, noExports, { projection: 'observables' }))
			.toMatchObject({ status: 'unaligned', reason: 'observable-interface' })
		expect(compareLifecycleBehavior(a, b, { projection: 'observables', analysis: { maxSnapshots: 1 } }))
			.toMatchObject({ status: 'incomplete', reason: 'snapshots' })
		expect(() => compareLifecycleBehavior(a, b, { projection: 'bad' as 'full' }))
			.toThrow('Unknown behavior projection')
	})
	it('joins cross-group observable dependencies before full comparison', () => {
		const c = independent(['a', 'b', 'c'])
		const a = valid({ ...c, observables: { both: { kind: 'all', of: [observed('on', 'a'), observed('on', 'b')] } } })
		const b = valid({ ...c, observables: { both: { kind: 'all', of: [observed('on', 'a'), observed('on', 'c')] } } })
		expect(compareLifecycleBehavior(a, b))
			.toMatchObject({ status: 'different', witness: { events: ['a', 'b'], fields: ['observables'], before: { observables: { both: true } }, after: { observables: { both: false } } } })
		expect(compareLifecycleBehavior(a, b, { projection: 'observables' }))
			.toMatchObject({ status: 'different', witness: { events: ['a', 'b'], fields: ['observables'] } })
		const wide = independent(Array.from({ length: 16 }, (_, i) => `m${i}`))
		const d = valid({ ...wide, observables: { on: observed('on', 'm0') } })
		expect(compareLifecycleBehavior(d, d, { analysis: { maxSnapshots: 32 } }))
			.toMatchObject({ status: 'same', statistics: { exploredSnapshots: 32 } })
	})
	it('compares new assertion proof outcomes separately from expressions', () => {
		const a = valid({ ...task, assertions: { test: { kind: 'recoverability', when: observed('working'), assert: observed('done') } } })
		const b = valid({ ...task, observables: { ...task.observables, done: state('idle') }, assertions: a.data.assertions! })
		expect(compareLifecycleAssertions(a, b))
			.toMatchObject({ status: 'complete', changes: [{ expression: 'same', outcome: 'changed', before: { status: 'pass', maximumSteps: 1 }, after: { status: 'fail', witness: { minimumSteps: null } } }] })
	})
})

describe('future-state and observation boundary regressions', () => {
	it('retains the full target when replaying omitted delays followed by relevant events', () => {
		const finite = { kind: 'fsm', id: 'finite', initial: 's0', states: { s0: { on: { flip: 's1' } }, s1: { on: { flip: 's2' } }, s2: { type: 'final' } } } as const satisfies LifecycleConfig
		const c = independent(['a', 'b', 'c'], finite)
		expect(result(c, { kind: 'response', assert: state('s2', 'a'), within: 5 }))
			.toMatchObject({ status: 'fail', witness: { events: [], snapshot: { a: 's0', b: 's0', c: 's0' }, continuation: ['b', 'b', 'c', 'c', 'a'], target: { a: 's1', b: 's2', c: 's2' }, reason: 'deadline' } })
		const branching = { ...finite, states: { ...finite.states, s0: { on: { flip: 's1', early: 's2' } } } } as const satisfies LifecycleConfig
		const d = { ...independent(['a', 'b'], branching), events: { a: [{ member: 'a', event: 'flip' }], b: [{ member: 'b', event: 'flip' }], bEarly: [{ member: 'b', event: 'early' }] } } as const satisfies LifecycleConfig
		expect(result(d, { kind: 'response', assert: state('s2', 'a'), within: 3 }))
			.toMatchObject({ status: 'fail', witness: { continuation: ['b', 'b', 'a'], target: { a: 's1', b: 's2' } } })
	})
	it('treats root dead-end observation as a global dependency', () => {
		const finite = { kind: 'fsm', id: 'finite', initial: 'idle', states: { idle: { on: { flip: 'done' } }, done: { type: 'final' } } } as const satisfies LifecycleConfig
		const c = independent(['a', 'b'], finite)
		const a = valid({ ...c, observables: { stopped: { kind: 'deadEnd' } } })
		const b = valid({ ...c, observables: { stopped: { kind: 'all', of: [state('done', 'a'), state('idle', 'a')] } } })
		expect(compareLifecycleBehavior(a, b))
			.toMatchObject({ status: 'different', witness: { events: ['a', 'b'], fields: ['observables'], before: { observables: { stopped: true } }, after: { observables: { stopped: false } } } })
		expect(compareLifecycleBehavior(a, b, { analysis: { maxSnapshots: 2 } }))
			.toMatchObject({ status: 'incomplete', reason: 'snapshots' })
	})
	it('joins root enabled-event dependencies across revisions', () => {
		const c = independent(['a', 'b', 'c'])
		const off = (event: string): SnapshotPredicate => ({ kind: 'not', of: { kind: 'enabled', event } })
		const finite = { kind: 'fsm', id: 'finite', initial: 'idle', states: { idle: { on: { flip: 'done' } }, done: { type: 'final' } } } as const satisfies LifecycleConfig
		const root = { ...c, defs: { leaf: finite } }
		const a = valid({ ...root, observables: { ready: { kind: 'all', of: [off('a'), off('b')] } } })
		const b = valid({ ...root, observables: { ready: { kind: 'all', of: [off('a'), off('c')] } } })
		expect(compareLifecycleBehavior(a, b))
			.toMatchObject({ status: 'different', witness: { events: ['a', 'b'], fields: ['observables'] } })
	})
	it('reports observable interface changes without guessing renamed exports', () => {
		const c = independent(['a', 'b'])
		const a = valid({ ...c, observables: { common: observed('on', 'a'), old: observed('on', 'b') } })
		const b = valid({ ...c, observables: { common: observed('on', 'a'), next: observed('on', 'b') } })
		expect(compareLifecycleBehavior(a, b, { projection: 'observables' }))
			.toMatchObject({ status: 'unaligned', reason: 'observable-interface', interfaces: { observables: { added: ['next'], removed: ['old'] } } })
		const missing = valid(c)
		expect(compareLifecycleBehavior(a, missing))
			.toMatchObject({ status: 'different', witness: { events: [], fields: ['observables'] }, interfaces: { observables: { added: [], removed: ['common', 'old'] } } })
	})
	it('keeps independently reused FSM instances distinct in a memoized query', () => {
		const c = independent(['a', 'b'])
		const d = valid({ ...c, observables: { first: observed('on', 'a'), second: observed('on', 'b'), again: observed('on', 'a') } })
		const next = transition(d, getInitialState(d), 'a')!.transition.target
		expect(getObservables(d, next))
			.toEqual({ first: true, second: false, again: true })
		const expensive: SnapshotPredicate = { kind: 'all', of: Array.from({ length: 20 }, () => state('off')) }
		const repeat = valid({ ...c, defs: { leaf: { ...bit, observables: { on: expensive } } }, observables: { repeated: { kind: 'all', of: Array.from({ length: 10 }, () => observed('on', 'a')) } } })
		expect(readObservables(getVerifiedModel(repeat).model, getInitialState(repeat), new EngineBudget(40)))
			.toEqual({ repeated: true })
	})
	it('rejects malformed future predicates, edge-only goals and preserves exact diagnostics', () => {
		const goal = state('on')
		const validate = new Ajv({ ownProperties: true })
			.compile(schema)
		for (const kind of ['recoverability', 'response']) {
			for (const fields of [{ assert: null }, { assert: { kind: 'signal', signal: 'pulse' } }, { when: null, assert: goal }, { when: { kind: 'unchanged' }, assert: goal }, { assert: { kind: 'observable', name: 'on', extra: true } }]) {
				const input = { ...bit, assertions: { test: { kind, within: 2, ...fields } } }
				expect(validate(input))
					.toBe(false)
				expect(compileConfig(input))
					.toMatchObject({ compiled: false, phase: 'structure', diagnostics: [{ code: 'INVALID_ASSERTION', path: ['assertions', 'test'], message: 'Invalid assertion or predicate structure.' }] })
			}
		}
		expect(compileConfig({ ...bit, observables: null }))
			.toMatchObject({ compiled: false, phase: 'structure', diagnostics: [{ code: 'INVALID_OBSERVABLE', path: ['observables'], message: 'Expected an observable map.' }] })
		expect(compileConfig({ ...bit, observables: { z: null, a: { kind: 'unchanged' } } }))
			.toMatchObject({ compiled: false, phase: 'structure', diagnostics: [{ code: 'INVALID_OBSERVABLE', path: ['observables', 'a'], message: 'Invalid observable predicate structure.' }, { code: 'INVALID_OBSERVABLE', path: ['observables', 'z'], message: 'Invalid observable predicate structure.' }] })
		const c = independent(['a', 'b'])
		expect(compileConfig({ ...c, observables: { z: observed('on'), a: observed('missing', 'a') } }))
			.toMatchObject({ compiled: false, phase: 'references', diagnostics: [{ code: 'INVALID_OBSERVABLE', path: ['observables', 'a', 'name'], message: 'Unknown observable.' }, { code: 'INVALID_OBSERVABLE', path: ['observables', 'z'], message: 'Observable declarations may only reference direct child observables.' }] })
	})
})
